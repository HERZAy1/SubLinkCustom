/**
 * Rule assembly. Implements the order from design §4.4:
 * private → ads → custom → profile groups → cn CIDR → GEOIP,CN → (MATCH added by
 * the profile renderer). Also reports duplicates and cross-group conflicts.
 */
import type { Profile, ProfileGroup, RuleSetMeta } from '../../shared/types';
import { CORE_GROUP_NAMES, SUPPORTED_RULE_TYPES } from '../../shared/constants';
import type { BuildRuleInput, BuildRuleOutput, BuiltRule, RuleCatalog } from '../contracts';
import { asciiSlug, slugify, uniqueSlug } from './slug';

/**
 * Provider slug for one ruleset inside a group. Group names are usually Chinese
 * ("🛒 购物"), so fall back to the ruleset name (`Amazon`) instead of a hash.
 */
function providerBaseName(groupName: string, meta: RuleSetMeta): string {
  const ascii = asciiSlug(groupName);
  if (ascii.length >= 3) return ascii;
  const fromMeta = asciiSlug(meta.name);
  if (fromMeta !== '') return fromMeta;
  const tail = meta.key.split('/').pop() ?? '';
  const fromKey = asciiSlug(tail);
  return fromKey !== '' ? fromKey : slugify(groupName);
}

/**
 * Names of the core proxy groups. Re-exported from the shared constants so the
 * renderer, the rule builder and the web UI can never disagree on them.
 */
export const MAIN_GROUP = CORE_GROUP_NAMES.main;
export const AUTO_GROUP = CORE_GROUP_NAMES.auto;
export const FINAL_GROUP = CORE_GROUP_NAMES.final;

const BASE_PRIVATE_PROVIDER = 'private';
const BASE_ADS_PROVIDER = 'reject';
const BASE_CN_PROVIDER = 'cncidr';
const GEOIP_RULE = 'GEOIP,CN,DIRECT,no-resolve';
/** Minimal catalog surface the rule builder needs (satisfied by `RuleCatalog`). */
export interface CatalogView {
  list(): RuleSetMeta[];
  get(key: string): RuleSetMeta | undefined;
}

/** Adapter so a plain metadata map satisfies the `RuleCatalog` surface `buildRules` takes. */
export function catalogViewFromMap(map: ReadonlyMap<string, RuleSetMeta>): RuleCatalog {
  const now = (): string => new Date().toISOString();
  const readOnly = (): never => {
    throw new Error('this catalog view is read-only: custom rulesets must be edited on the server');
  };
  return {
    init: async (): Promise<void> => undefined,
    list: () => [...map.values()],
    get: (key: string) => map.get(key),
    payload: async () => undefined,
    mrsPayload: async () => undefined,
    ready: () => [...map.keys()],
    sync: async () => ({
      startedAt: now(),
      finishedAt: now(),
      total: 0,
      updated: 0,
      unchanged: 0,
      failed: 0,
      entries: [],
    }),
    lastSync: () => undefined,
    createCustom: async () => readOnly(),
    updateCustom: async () => readOnly(),
    deleteCustom: async () => readOnly(),
    // 这个适配器只用来跑 `buildRules`：人工条目由 `RenderExtras.overlayEntries` 提供，
    // 这里既读不到也不允许写。
    overlay: async (key: string) => ({ key, entries: [] }),
    setOverlay: async () => readOnly(),
  };
}

export interface BaseKeys {
  private?: string;
  ads?: string;
  cnIp?: string;
}

function pickKey(
  sets: readonly RuleSetMeta[],
  patterns: readonly RegExp[],
  predicate: (meta: RuleSetMeta) => boolean,
): string | undefined {
  const candidates = sets.filter(predicate);
  for (const pattern of patterns) {
    const found = candidates.find(
      (meta) => pattern.test(meta.key) || pattern.test(meta.name.toLowerCase()),
    );
    if (found) return found.key;
  }
  return undefined;
}

/**
 * Prefer a compact `mrs` ruleset over a multi-hundred-thousand-line text one:
 * a 5.8 MB / 204k domain reject list is painful on mobile clients, while the
 * equivalent geosite `.mrs` is ~8 KB.
 */
function preferCompact(sets: readonly RuleSetMeta[]): RuleSetMeta[] {
  return [...sets].sort((a, b) => {
    const score = (meta: RuleSetMeta): number => {
      let value = 0;
      if (meta.delivery === 'mrs') value += 4;
      if (meta.entryCount === 0) value += 1; // mrs sets report 0 (unknown) — no penalty
      if (meta.entryCount > 50000) value -= 10;
      if (meta.entryCount > 10000) value -= 3;
      return value;
    };
    return score(b) - score(a);
  });
}

/**
 * Locate the builtin base rulesets (private / ads / CN CIDR) in the catalog.
 *
 * Custom rulesets are excluded on purpose: they are user data with arbitrary names, and a
 * set the user called `private` / `reject` must never hijack the base layer of every
 * profile (it would silently re-order or shadow the real builtin base lists).
 */
export function findBaseKeys(sets: readonly RuleSetMeta[]): BaseKeys {
  const candidates = sets.filter((meta) => meta.source !== 'custom');
  const adsCandidates = preferCompact(
    candidates.filter(
      (meta) =>
        /(^|[/-])(reject|ads|adblock|ad)$/i.test(meta.key) ||
        /reject|ads|adblock|adguard/i.test(`${meta.key} ${meta.name}`),
    ),
  );
  const cnCandidates = preferCompact(
    candidates.filter(
      (meta) =>
        (meta.kind === 'ipcidr' || meta.delivery === 'yaml-ipcidr') &&
        /(^|[/-])(cncidr|cn|geoip-cn)$/i.test(meta.key),
    ),
  );
  return {
    private: pickKey(candidates, [/(^|[/-])(private|lancidr|lan)$/i, /private|lancidr/i], (meta) =>
      meta.category === 'base' || /private|lancidr/i.test(meta.key),
    ),
    ads: adsCandidates[0]?.key,
    cnIp: cnCandidates[0]?.key,
  };
}

/** Every catalog key a profile references (base keys included). */
export function collectUsedKeys(profile: Profile, catalog: CatalogView): Set<string> {
  const base = findBaseKeys(catalog.list());
  const keys = new Set<string>();
  for (const key of [base.private, base.ads, base.cnIp]) if (key) keys.add(key);
  for (const group of profile.config.groups) {
    if (!group.enabled) continue;
    for (const key of group.rulesetKeys) if (catalog.get(key)) keys.add(key);
  }
  return keys;
}

interface RuleEntry {
  line: string;
  groupId: string;
  groupName: string;
  origin: string;
  type: string;
  value: string;
}

interface Sink {
  rules: BuiltRule[];
  duplicatesRemoved: number;
  conflicts: { type: string; value: string; groups: string[] }[];
  perGroup: Map<string, number>;
  /** Returns true when the rule was kept (false = deduped away). */
  add(entry: RuleEntry): boolean;
}

function createSink(dedupe: boolean): Sink {
  const seen = new Map<string, { groupId: string; groupName: string }>();
  const sink: Sink = {
    rules: [],
    duplicatesRemoved: 0,
    conflicts: [],
    perGroup: new Map(),
    add(entry: RuleEntry): boolean {
      const identity = `${entry.type}|${entry.value.toLowerCase()}`;
      const prior = seen.get(identity);
      if (prior) {
        if (prior.groupId === entry.groupId) {
          if (dedupe) sink.duplicatesRemoved += 1;
          if (dedupe) return false;
        } else {
          sink.conflicts.push({
            type: entry.type,
            value: entry.value,
            groups: [prior.groupName, entry.groupName],
          });
          if (dedupe) sink.duplicatesRemoved += 1;
          if (dedupe) return false;
        }
      }
      seen.set(identity, { groupId: entry.groupId, groupName: entry.groupName });
      sink.rules.push({
        line: entry.line,
        groupId: entry.groupId,
        groupName: entry.groupName,
        origin: entry.origin,
      });
      sink.perGroup.set(entry.groupId, (sink.perGroup.get(entry.groupId) ?? 0) + 1);
      return true;
    },
  };
  return sink;
}

function shouldDropIp(meta: RuleSetMeta, group: ProfileGroup, dropIp: boolean): boolean {
  const isIpOnly = meta.kind === 'ipcidr' || meta.delivery === 'yaml-ipcidr';
  return isIpOnly && (dropIp || !group.includeIp);
}

function emitCustomRules(sink: Sink, customRules: readonly string[], warnings: string[]): void {
  for (const raw of customRules) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('//')) continue;
    const parts = line.split(',').map((part) => part.trim());
    const type = (parts[0] ?? '').toUpperCase();
    if (type === 'MATCH') {
      warnings.push(`自定义规则不能使用 MATCH，已跳过: ${line}`);
      continue;
    }
    if (!SUPPORTED_RULE_TYPES.has(type)) {
      warnings.push(`自定义规则类型不支持，已跳过: ${line}`);
      continue;
    }
    if (parts.length < 3) {
      warnings.push(`自定义规则格式无效，已跳过: ${line}`);
      continue;
    }
    sink.add({
      line,
      groupId: 'custom',
      groupName: '自定义规则',
      origin: 'custom',
      type,
      value: parts.slice(1, parts.length - 1).join(','),
    });
  }
}

function emitGroups(
  sink: Sink,
  input: BuildRuleInput,
  catalog: CatalogView,
  usedProviders: Set<string>,
  providers: Map<string, string>,
  warnings: string[],
): void {
  const { profile } = input;
  const groups = profile.config.groups
    .filter((group) => group.enabled)
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  for (const group of groups) {
    // The App group name stays the human label in warnings/conflicts; the rule itself
    // points at the planned App group name (MAIN when the planner skipped it).
    const displayName = group.name;
    const target = input.groupTargets.get(group.id) ?? MAIN_GROUP;
    let emitted = 0;
    for (const key of group.rulesetKeys) {
      const meta = catalog.get(key);
      if (!meta) {
        warnings.push(`规则集不存在，已跳过: ${key}（组 ${displayName}）`);
        continue;
      }
      // 本地内置规则集（`builtin/*`）有真实载荷（字面量表渲染而成），因此和上游规则集
      // 走完全相同的路径：provider / inline 模式发 `RULE-SET`，local 模式按需内联。
      if (shouldDropIp(meta, group, profile.config.options.dropIp)) {
        warnings.push(`已跳过纯 IP 规则集 ${key}（组 ${displayName} 未启用 includeIp）`);
        continue;
      }
      const providerName = uniqueSlug(providerBaseName(displayName, meta), usedProviders);
      const kept = sink.add({
        line: `RULE-SET,${providerName},${target}`,
        groupId: group.id,
        groupName: displayName,
        origin: key,
        type: 'RULE-SET',
        value: key,
      });
      if (kept) {
        providers.set(providerName, key);
        emitted += 1;
      }
    }
    if (emitted === 0) warnings.push(`组 ${displayName} 没有可用的规则集`);
  }
}

/** Build the ordered rule list plus the provider map for one profile. */
export function buildRules(input: BuildRuleInput): BuildRuleOutput {
  const catalog: CatalogView = input.catalog;
  const options = input.profile.config.options;
  const base = findBaseKeys(catalog.list());
  const warnings: string[] = [];
  const providers = new Map<string, string>();
  const usedProviders = new Set<string>([BASE_PRIVATE_PROVIDER, BASE_ADS_PROVIDER, BASE_CN_PROVIDER]);
  const sink = createSink(options.dedupe);

  if (catalog.list().length === 0) warnings.push('规则目录为空，未生成任何规则集引用');

  if (base.private && catalog.get(base.private)) {
    providers.set(BASE_PRIVATE_PROVIDER, base.private);
    sink.add({
      line: `RULE-SET,${BASE_PRIVATE_PROVIDER},DIRECT`,
      groupId: 'base:private',
      groupName: '私网直连',
      origin: base.private,
      type: 'RULE-SET',
      value: base.private,
    });
  }

  if (options.adBlock && base.ads && catalog.get(base.ads)) {
    providers.set(BASE_ADS_PROVIDER, base.ads);
    sink.add({
      line: `RULE-SET,${BASE_ADS_PROVIDER},REJECT`,
      groupId: 'base:ads',
      groupName: '广告拦截',
      origin: base.ads,
      type: 'RULE-SET',
      value: base.ads,
    });
  }

  emitCustomRules(sink, options.customRules, warnings);
  emitGroups(sink, input, catalog, usedProviders, providers, warnings);

  // Prefer an IP ruleset (`geoip-cn.mrs`, ~37 KB) over GEOIP: the latter makes mihomo
  // download geoip.metadb on first start and *fail the whole config* when that download
  // is blocked, which is exactly what happens on many client networks.
  const fallbacks = new Map<string, string>();
  if (base.cnIp && catalog.get(base.cnIp)) {
    if (options.dropIp) {
      warnings.push(`已跳过国内 CIDR 规则集 ${base.cnIp}（dropIp 已开启）`);
    } else {
      providers.set(BASE_CN_PROVIDER, base.cnIp);
      fallbacks.set(BASE_CN_PROVIDER, GEOIP_RULE);
      sink.add({
        line: `RULE-SET,${BASE_CN_PROVIDER},DIRECT`,
        groupId: 'base:cnip',
        groupName: '国内直连',
        origin: base.cnIp,
        type: 'RULE-SET',
        value: base.cnIp,
      });
    }
  } else {
    // No CN IP ruleset in the catalog at all — GEOIP is the only way to stay direct.
    sink.add({
      line: GEOIP_RULE,
      groupId: 'base:geoip',
      groupName: '国内直连',
      origin: 'geoip',
      type: 'GEOIP',
      value: 'CN',
    });
  }

  return {
    rules: sink.rules,
    providers,
    fallbacks,
    duplicatesRemoved: sink.duplicatesRemoved,
    conflicts: sink.conflicts,
    warnings,
    perGroup: sink.perGroup,
  };
}

/** Adapter so the renderer can feed a plain `RuleCatalog` into {@link buildRules}. */
export function catalogViewFromCatalog(catalog: RuleCatalog): CatalogView {
  return {
    list: () => catalog.list(),
    get: (key: string) => catalog.get(key),
  };
}
