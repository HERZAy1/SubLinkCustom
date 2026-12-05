/**
 * Mihomo profile renderer: emits the whole client document (ports, dns, sniffer,
 * hosts, providers or inline nodes, proxy-groups, rule-providers, rules) from a
 * profile + its subscriptions + the catalog. Sync by design; payload availability
 * and payload bodies are injected through {@link RenderExtras}.
 */
import { Document, isCollection, isMap, isSeq, parse as parseYaml } from 'yaml';
import { CORE_GROUP_NAMES, SUPPORTED_RULE_TYPES } from '../../shared/constants';
import { filterHosts, type FilteredHosts } from '../../shared/hosts';
import { LOCAL_INLINE_MAX_BYTES, isCompactLocalCode, localRuleLabel, localRuleLine } from '../../shared/localize';
import { describeNodeFeatures } from '../../shared/node-features';
import type {
  PreviewNode,
  ProfileOptions,
  ProxyNode,
  RenderGroupStat,
  RenderInput,
  RenderResult,
  RenderSubscription,
  RulePayload,
  RuleSetMeta,
} from '../../shared/types';
import { mergeUserInfo } from '../util/userinfo';
import { DEFAULT_TEST_URL, planProxyGroups, type PlanSubscription } from './plan';
import { buildRules, catalogViewFromMap } from './rules';
import { asciiSlug, uniqueSlug } from './slug';

const COMMENT_MARKER = '__SLC_COMMENT__';
/** Domestic encrypted resolvers: reachable from CN networks and CDN-local for `.cn` hosts. */
const DOMESTIC_DOH = ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'];
// Bootstrap only: mihomo needs plain IPs to resolve the host name of a domain-form DoH
// server (`dns.alidns.com`). They are never used to answer a client query.
const DEFAULT_NAMESERVERS = ['223.5.5.5', '119.29.29.29'];
/**
 * Overseas encrypted resolvers.
 *
 * Both are IP-form on purpose: a `https://cloudflare-dns.com/...` entry would itself need a
 * bootstrap lookup, and this is the one list where a bootstrap failure breaks every foreign
 * domain instead of degrading one.
 *
 * They are only reachable *through the proxy*: plain TLS to `1.1.1.1:443` / `8.8.8.8:443` is
 * blocked on CN lines (measured: TCP connect fails, `context deadline exceeded` in mihomo's log),
 * so `dns.respect-rules` must stay `true` — see {@link buildDns}.
 */
const OVERSEAS_NAMESERVERS = ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'];
/**
 * Default resolvers, i.e. every host no policy entry claims. Kept overseas on purpose: a domestic
 * default means any domain outside `geosite:cn` / `geolocation-!cn` (long-tail CDN hostnames,
 * `*.ip-api.com`, …) is answered by a CN resolver — the exact leak the policy below exists to close.
 */
const DNS_NAMESERVERS = [...OVERSEAS_NAMESERVERS];
const DNS_NAMESERVER_POLICY: Record<string, string[]> = {
  // Local names must never leave the machine's line.
  'geosite:private': [...DOMESTIC_DOH],
  // Bare `.cn` too: `geosite:cn` is curated and does not cover every CN host, and a CN host
  // answered by Cloudflare gets a foreign CDN edge, which is slower on the direct route.
  '+.cn': [...DOMESTIC_DOH],
  'geosite:cn': [...DOMESTIC_DOH],
  'geosite:geolocation-!cn': [...OVERSEAS_NAMESERVERS],
};
// Never point this at ourselves (the airport template used 127.0.0.1:7874 and broke DNS).
const PROXY_SERVER_NAMESERVERS = ['https://223.5.5.5/dns-query', 'https://1.12.12.12/dns-query'];
const LOCAL_FAKE_IP_FILTER = [
  '*.lan',
  '*.local',
  '*.localdomain',
  '*.localhost',
  '*.home.arpa',
  '*.invalid',
  '*.test',
  'time.*.com',
  'ntp.*.com',
  '+.pool.ntp.org',
  'stun.*.*',
  '*.stun.playstation.net',
  'xbox.*.*.microsoft.com',
  '*.xboxlive.com',
  '+.msftconnecttest.com',
  '+.msftncsi.com',
  '*.battlenet.com.cn',
  '*.blizzard.com',
];

export interface RenderExtras {
  /** Payload keys that exist on disk; `undefined` means "assume ready". */
  readyKeys?: ReadonlySet<string>;
  /** Payload bodies, required for `mode: inline`. */
  payloads?: ReadonlyMap<string, RulePayload>;
  /**
   * 规则集 key -> 人工条目（`TYPE,value[,flag]`，来自 `/api/catalog/:key/overlay`）。
   *
   * provider 模式的载荷本身已经带上人工条目（`catalog.payload()` 会合并），渲染层只在
   * 「载荷交付不了它们」时才逐条内联：local 模式被折叠成 `GEOSITE`/`GEOIP` 的规则集、内联展开、
   * 上游二进制 `.mrs`，以及规则集尚未同步的情况。
   */
  overlayEntries?: ReadonlyMap<string, readonly string[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* ------------------------------- document ------------------------------- */

/* ------------------------------- hosts ---------------------------------- */

/**
 * Merge every subscription's `hosts:` map, dropping the legacy "pin a public domain to a
 * mainland IP" entries (see {@link filterHosts}). Dropped pins are reported in `warnings`
 * so the preview explains why an airport's `hosts` rewrite did not show up.
 */
function collectHosts(subscriptions: readonly RenderSubscription[]): FilteredHosts {
  const hosts: Record<string, string> = {};
  const dropped: string[] = [];
  for (const subscription of subscriptions) {
    const nodeServers = new Set(subscription.proxies.map((node) => node.server));
    const filtered = filterHosts(subscription.hosts, nodeServers);
    Object.assign(hosts, filtered.kept);
    for (const entry of filtered.dropped) dropped.push(`${entry}（${subscription.label}）`);
  }
  return { kept: hosts, dropped };
}

function buildDns(hostKeys: readonly string[]): Record<string, unknown> {
  return {
    enable: true,
    ipv6: false,
    'enhanced-mode': 'fake-ip',
    'fake-ip-range': '198.18.0.0/15',
    'use-hosts': true,
    // Mandatory for the overseas resolvers below: by default mihomo dials every upstream DNS
    // server itself (direct), which on a CN line means `1.1.1.1:443` / `8.8.8.8:443` never answer.
    // With `respect-rules` the dial follows the rule list: `1.1.1.1`/`8.8.8.8` fall through to
    // `MATCH` → proxy group (verified in mihomo's log: `[TCP] mihomo --> 1.1.1.1:443 match Match
    // using 🐟 漏网之鱼`), while the domestic DoH still resolves to a CN address and hits
    // `GEOIP,CN,DIRECT`. Requires `proxy-server-nameserver` (set below) to avoid the chicken-and-egg.
    'respect-rules': true,
    'default-nameserver': [...DEFAULT_NAMESERVERS],
    nameserver: [...DNS_NAMESERVERS],
    'nameserver-policy': Object.fromEntries(
      Object.entries(DNS_NAMESERVER_POLICY).map(([key, servers]) => [key, [...servers]]),
    ),
    'proxy-server-nameserver': [...PROXY_SERVER_NAMESERVERS],
    'fake-ip-filter': [...LOCAL_FAKE_IP_FILTER, ...hostKeys],
  };
}

function buildSniffer(): Record<string, unknown> {
  return {
    enable: true,
    'parse-pure-ip': false,
    sniff: {
      TLS: { ports: [443], 'override-destination': true },
      HTTP: { ports: ['80', '8080-8880'], 'override-destination': true },
      QUIC: { ports: [443] },
    },
  };
}

function buildTun(): Record<string, unknown> {
  return {
    enable: true,
    stack: 'mixed',
    'auto-route': true,
    'auto-detect-interface': true,
    'dns-hijack': ['any:53'],
  };
}

/* ------------------------------- nodes ---------------------------------- */

function prefixedNodeName(label: string, name: string): string {
  return `${label} · ${name}`;
}

/**
 * Resolve the three-state UDP policy into an optional override. `undefined` means "inherit":
 * the upstream node is emitted as-is (no `udp` written, no `override` on the provider), so the
 * airport keeps control of a field we have no business rewriting.
 */
function udpOverride(options: ProfileOptions): boolean | undefined {
  if (options.udp === 'inherit') return undefined;
  return options.udp === 'on';
}

interface InlinePool {
  nodes: ProxyNode[];
  /** subscription id -> node names exactly as they appear under `proxies:`. */
  bySubscription: Map<string, string[]>;
}

function buildInlineProxies(
  subscriptions: readonly RenderSubscription[],
  options: ProfileOptions,
): InlinePool {
  const used = new Set<string>();
  const nodes: ProxyNode[] = [];
  const bySubscription = new Map<string, string[]>();
  const udp = udpOverride(options);
  for (const subscription of subscriptions) {
    const names: string[] = [];
    for (const node of subscription.proxies) {
      const name = uniqueSlug(prefixedNodeName(subscription.label, node.name), used);
      nodes.push(udp === undefined ? { ...node, name } : { ...node, name, udp });
      names.push(name);
    }
    bySubscription.set(subscription.id, names);
  }
  return { nodes, bySubscription };
}

interface ProviderPool {
  entries: Record<string, unknown>;
  names: string[];
  /** subscription id -> proxy-provider key. */
  bySubscription: Map<string, string>;
}

function buildProxyProviders(
  input: RenderInput,
  subscriptions: readonly RenderSubscription[],
  options: ProfileOptions,
): ProviderPool {
  const entries: Record<string, unknown> = {};
  const bySubscription = new Map<string, string>();
  const used = new Set<string>();
  const udp = udpOverride(options);
  for (const subscription of subscriptions) {
    // "机场A" slugifies to "a"; fall back to the subscription id so provider keys and
    // local file names stay identifiable.
    const ascii = asciiSlug(subscription.label);
    const base =
      ascii.length >= 3
        ? ascii
        : `sub-${subscription.id.replace(/[^a-z0-9]/gi, '').slice(-6).toLowerCase()}`;
    const name = uniqueSlug(base, used);
    bySubscription.set(subscription.id, name);
    entries[name] = {
      type: 'http',
      url: `${input.baseUrl}/p/${input.profile.token}/${subscription.id}`,
      interval: 3600,
      path: `./providers/${name}.yaml`,
      'health-check': { enable: true, url: DEFAULT_TEST_URL, interval: 300 },
      ...(udp === undefined ? {} : { override: { udp } }),
    };
  }
  return { entries, names: Object.keys(entries), bySubscription };
}

/* -------------------------------- rules --------------------------------- */

function tryParseYaml(text: string): unknown {
  try {
    return parseYaml(text, { maxAliasCount: 100 }) as unknown;
  } catch {
    return undefined;
  }
}

/** Read payload entries from a materialized ruleset (YAML `payload:` or line list). */
export function extractPayloadEntries(body: string): string[] {
  const parsed = tryParseYaml(body);
  if (isRecord(parsed) && Array.isArray(parsed.payload)) {
    return parsed.payload.filter((item): item is string => typeof item === 'string');
  }
  if (Array.isArray(parsed)) {
    return parsed.filter((item): item is string => typeof item === 'string');
  }
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && !line.startsWith('payload:'))
    .map((line) => line.replace(/^-\s*/, '').replace(/^['"]|['"]$/g, ''))
    .filter((line) => line !== '');
}

function expandPayload(
  meta: RuleSetMeta,
  payload: RulePayload,
  target: string,
): { lines: string[]; error?: string } {
  if (payload.binary || meta.delivery === 'mrs') {
    return { lines: [], error: `mrs 规则集 ${meta.key} 无法内联` };
  }
  const entries = extractPayloadEntries(payload.body);
  // `payload.delivery`（而不是 manifest 的 delivery）才是正文形态的真相：合并了人工条目的
  // `yaml-domain` / `yaml-ipcidr` 规则集会被改写成完整规则行，按 `yaml-classical` 交付。
  if (payload.delivery === 'yaml-classical') {
    const lines: string[] = [];
    for (const entry of entries) {
      const parts = entry.split(',').map((part) => part.trim());
      const type = parts[0];
      const value = parts[1];
      if (!type || !value) continue;
      const noResolve = (parts[2] ?? '').toLowerCase() === 'no-resolve' ? ',no-resolve' : '';
      lines.push(`${type},${value},${target}${noResolve}`);
    }
    return { lines };
  }
  const lines: string[] = [];
  for (const entry of entries) {
    const line = payloadEntryToRule(meta, entry, target);
    if (line) lines.push(line);
  }
  return { lines };
}

/**
 * Translate a rule-provider entry into a standalone mihomo rule line.
 *
 * Domain providers keep v2ray-style syntax (`+.a.com` = suffix, `*.a.com` = wildcard,
 * `a.com` = exact), so a naive `DOMAIN-SUFFIX,<entry>` would emit invalid rules such as
 * `DOMAIN-SUFFIX,+.google.com`. IP providers need the v4/v6 rule type to differ.
 */
function payloadEntryToRule(meta: RuleSetMeta, entry: string, target: string): string | undefined {
  const value = entry.trim();
  if (value === '' || value.startsWith('#')) return undefined;
  const isIp = meta.kind === 'ipcidr' || meta.delivery === 'yaml-ipcidr';
  if (isIp) {
    const type = value.includes(':') ? 'IP-CIDR6' : 'IP-CIDR';
    return `${type},${value},${target},no-resolve`;
  }
  if (value.startsWith('+.')) return `DOMAIN-SUFFIX,${value.slice(2)},${target}`;
  if (value.startsWith('*.')) return `DOMAIN-WILDCARD,${value},${target}`;
  if (value.startsWith('.')) return `DOMAIN-SUFFIX,${value.slice(1)},${target}`;
  // A bare label (`google`) is a TLD-style suffix; a dotted value is an exact host.
  const type = value.includes('.') ? 'DOMAIN' : 'DOMAIN-SUFFIX';
  return `${type},${value},${target}`;
}

/* --------------------------- 规则集人工条目 --------------------------- */

/** 去重口径与 `buildRules` 的 sink 一致：类型大写、取值小写，`type|value`。 */
function ruleIdentity(line: string): string | undefined {
  const parts = line.split(',').map((part) => part.trim());
  const type = (parts[0] ?? '').toUpperCase();
  const value = (parts[1] ?? '').toLowerCase();
  if (type === '' || value === '') return undefined;
  return `${type}|${value}`;
}

function ruleIdentities(lines: readonly string[]): Set<string> {
  const identities = new Set<string>();
  for (const line of lines) {
    const identity = ruleIdentity(line);
    if (identity) identities.add(identity);
  }
  return identities;
}

/**
 * 把一条人工条目（`TYPE,value[,flag]`）变成指向当前组的规则行。
 *
 * 写入口（`catalog/overlay.ts`）已经校验过，这里只是防御：非法行直接跳过，一条脏数据不能
 * 破坏整份配置。尾部 flag（`no-resolve` / `src`）要排在目标分组之后：`TYPE,value,组,flag`。
 */
function overlayRuleLine(entry: string, target: string): string | undefined {
  const parts = entry.split(',').map((part) => part.trim());
  const type = (parts[0] ?? '').toUpperCase();
  const value = parts[1] ?? '';
  if (type === '' || value === '' || type === 'MATCH') return undefined;
  if (!SUPPORTED_RULE_TYPES.has(type)) return undefined;
  const flag = (parts[2] ?? '').toLowerCase();
  return flag === '' ? `${type},${value},${target}` : `${type},${value},${target},${flag}`;
}

/**
 * 逐条输出人工条目（指向当前组），跳过上游展开结果里已有的 `type|value`。
 *
 * `skip` 是该规则集这次已经写进 `rules:` 行的身份集合：合并过人工条目的载荷本来就带着它们，
 * 再输出一遍就是重复规则。
 */
function emitOverlayLines(
  lines: string[],
  entries: readonly string[] | undefined,
  target: string,
  skip: ReadonlySet<string>,
): void {
  if (!entries || entries.length === 0) return;
  const seen = new Set(skip);
  for (const entry of entries) {
    const line = overlayRuleLine(entry, target);
    if (!line) continue;
    const identity = ruleIdentity(line);
    if (identity) {
      if (seen.has(identity)) continue;
      seen.add(identity);
    }
    lines.push(line);
  }
}

interface AssembleResult {
  lines: string[];
  providers: Map<string, string>;
  /** True when at least one `GEOIP` rule reached the document (needs `geodata-mode: true`). */
  usesGeoIp: boolean;
}

function pushAll(target: string[], lines: readonly string[]): void {
  // Never spread: a 204k-entry ruleset blows the call stack (`push(...lines)`).
  for (const line of lines) target.push(line);
}

function assembleRules(
  input: RenderInput,
  built: ReturnType<typeof buildRules>,
  extras: RenderExtras,
  warnings: string[],
): AssembleResult {
  const mode = input.profile.config.options.mode;
  const inline = mode === 'inline';
  const local = mode === 'local';
  const providers = new Map<string, string>();
  const lines: string[] = [];
  // Two rulesets often map onto the same geo code (blackmatrix7/YouTube + geosite youtube),
  // and a repeated `GEOSITE,x,相同分组` line is pure duplication for the client.
  const emittedLocal = new Set<string>();
  /** Rulesets already reported as "approximated by the client geo database". */
  const emittedCompact = new Set<string>();
  let usesGeoIp = false;
  const ready = extras.readyKeys;

  for (const rule of built.rules) {
    if (!rule.line.startsWith('RULE-SET,')) {
      if (rule.line.startsWith('GEOIP,')) usesGeoIp = true;
      lines.push(rule.line);
      continue;
    }
    const parts = rule.line.split(',');
    const providerName = (parts[1] ?? '').trim();
    const target = (parts[2] ?? 'DIRECT').trim();
    const key = built.providers.get(providerName);
    if (!key) {
      warnings.push(`规则集引用丢失: ${rule.line}`);
      continue;
    }
    const meta = input.catalog.get(key);
    if (!meta) {
      warnings.push(`规则集 ${key} 不在目录中`);
      lines.push(`${COMMENT_MARKER}RULE-SET ${providerName} 缺失（${key}）`);
      continue;
    }
    const overlay = extras.overlayEntries?.get(key);

    // 1) Local mode: the client's own geo database answers this ruleset for free.
    if (local) {
      const localLine = localRuleLine(meta, target);
      if (localLine) {
        if (!emittedLocal.has(localLine)) {
          emittedLocal.add(localLine);
          if (localLine.startsWith('GEOIP,')) usesGeoIp = true;
          lines.push(localLine);
        }
        // 被折叠成 `GEOSITE,code`（或 GEOIP/IP-ASN）的规则集：人工条目逐条内联，紧跟在
        // 这一行之后、目标同为当前组。它们参与 `type|value` 去重，不会和折叠行重复。
        emitOverlayLines(lines, overlay, target, ruleIdentities([localLine]));
        // Approximate mappings shrink coverage on purpose (see `LocalCode.compact`): say so
        // once per ruleset, and point at the modes that keep the full list.
        if (isCompactLocalCode(meta) && !emittedCompact.has(key)) {
          emittedCompact.add(key);
          const upstream = meta.entryCount ? `${meta.entryCount} 条` : '上游列表';
          warnings.push(
            `规则集 ${key}（${upstream}）在本地库模式下用 ${localRuleLabel(meta)} 近似，` +
              `客户端内置列表更小、拦截会更宽松；需要完整列表请把输出模式改为「瘦配置」或「全内联」`,
          );
        }
        continue;
      }
    }

    // 2) Inline expansion: always in `inline` mode, only for small unmapped lists in
    //    `local` mode (they have no geo code but are a few hundred bytes).
    const smallEnough = (meta.bytes ?? Number.POSITIVE_INFINITY) <= LOCAL_INLINE_MAX_BYTES;
    if (inline || (local && smallEnough)) {
      const payload = extras.payloads?.get(key);
      if (payload) {
        const expanded = expandPayload(meta, payload, target);
        if (expanded.error) {
          warnings.push(expanded.error);
          lines.push(`${COMMENT_MARKER}${expanded.error}`);
        } else {
          pushAll(lines, expanded.lines);
        }
        // 合并过的载荷本来就带人工条目：这里只补它没带的，同一个 `type|value` 不重复输出。
        emitOverlayLines(lines, overlay, target, ruleIdentities(expanded.lines));
        continue;
      }
      if (inline) {
        const fallback = built.fallbacks.get(providerName);
        if (fallback) {
          warnings.push(`规则集 ${key} 尚未同步，已用 ${fallback} 兜底`);
          lines.push(fallback);
        } else {
          warnings.push(`规则集 ${key} 尚未同步，内联时已降级为注释`);
          lines.push(`${COMMENT_MARKER}RULE-SET ${key} 未同步`);
        }
        // 载荷不存在也照样输出人工条目（否则用户刚加的行会静默消失）。
        emitOverlayLines(lines, overlay, target, new Set());
        continue;
      }
      warnings.push(`规则集 ${key} 没有本地库对应且未同步，已回落到服务器提供`);
    }

    // 3) Remote rule-provider served by us.
    if (ready && !ready.has(key) && !inline) {
      const fallback = built.fallbacks.get(providerName);
      if (fallback) {
        warnings.push(`规则集 ${key} 尚未同步，已用 ${fallback} 兜底`);
        lines.push(fallback);
        emitOverlayLines(lines, overlay, target, new Set());
        continue;
      }
      warnings.push(`规则集 ${key} 尚未同步，已降级为注释`);
      lines.push(`${COMMENT_MARKER}RULE-SET ${providerName} 待同步（${key}）`);
      emitOverlayLines(lines, overlay, target, new Set());
      continue;
    }
    providers.set(providerName, key);
    lines.push(rule.line);
    // 上游是二进制 `.mrs` 时载荷里塞不进人工条目（`catalog.payload()` 是原始二进制），
    // 只能紧跟在 provider 规则之后逐条内联；合并成 classical 的 YAML 载荷已经自带它们。
    if (meta.delivery === 'mrs') emitOverlayLines(lines, overlay, target, new Set());
  }
  return { lines, providers, usesGeoIp };
}

/** `true` for URLs a client can only reach on its own network (LAN / loopback). */
function isLocalBaseUrl(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return false;
  }
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function buildRuleProviders(
  input: RenderInput,
  providers: ReadonlyMap<string, string>,
  allowMrs: boolean,
): Record<string, unknown> {
  const entries: Record<string, unknown> = {};
  // mihomo fetches providers *through* its own tunnel, so a LAN server would be dialled via
  // a proxy node and fail ("dial <group> (match Match/) mihomo --> 192.168.x.x"). Pinning the
  // fetch to DIRECT keeps local deployments working; public URLs keep the default.
  const localServer = isLocalBaseUrl(input.baseUrl);
  for (const [providerName, key] of providers) {
    const meta = input.catalog.get(key);
    if (!meta) continue;
    // 有 人工条目 的规则集不能交付 `.mrs` **快照**：`.mrs` 里没有这些行，
    // `catalog.mrsPayload()` 也会返回 `undefined`。合并后的 YAML 载荷是完整规则行，
    // behavior 必须是 `classical` —— 否则 `behavior: domain` 会把 `DOMAIN-SUFFIX,x.ai`
    // 当成一个域名去匹配，静默失效。上游本身就是 `.mrs` 的情况不同：载荷仍是那段二进制，
    // 人工条目由 `assembleRules` 紧跟 provider 规则逐条内联，这里照旧交付 mrs。
    const hasOverlay = (meta.overlayCount ?? 0) > 0;
    const upstreamMrs = meta.delivery === 'mrs';
    // Upstream `.mrs` sets are always binary; big normalized domain lists also get a
    // derived `.mrs` twin on the server (~1/3 of the bytes, no YAML parsing on the client).
    // `inline` profiles expand the YAML instead, so they must not ask for the twin.
    const isMrs =
      upstreamMrs || (!hasOverlay && allowMrs && meta.mrsBytes !== undefined);
    const behavior =
      hasOverlay && !upstreamMrs ? 'classical' : (meta.behavior ?? meta.kind);
    entries[providerName] = {
      type: 'http',
      behavior,
      format: isMrs ? 'mrs' : 'yaml',
      url: `${input.baseUrl}/r/${input.profile.token}/${key}${isMrs && meta.delivery !== 'mrs' ? '.mrs' : ''}`,
      interval: 86400,
      path: `./rules/${providerName}.${isMrs ? 'mrs' : 'yaml'}`,
      ...(localServer ? { proxy: 'DIRECT' } : {}),
    };
  }
  return entries;
}

/* ------------------------------- assemble ------------------------------- */

/**
 * Serialise the final document, with every inline node rendered as a single-line flow map.
 *
 * One node per line is the only goal here: the outer `proxies:` sequence stays block style
 * (setting `flow` on it would put the whole pool on one line), while each node — and every
 * collection nested inside it (`plugin-opts`, `ws-opts`, `reality-opts`, `headers`, …) — is
 * flow. Values are untouched: the emitter still quotes only when YAML requires it, and
 * numbers/booleans stay typed.
 */
function finalizeDocument(doc: Record<string, unknown>): string {
  const root = new Document(doc, { aliasDuplicateObjects: false });
  const seq = root.get('proxies', true);
  // `proxies` only exists when nodes are inlined; provider-mode documents skip this walk.
  if (isSeq(seq)) {
    const flowAll = (coll: unknown): void => {
      if (!isCollection(coll)) return;
      coll.flow = true;
      if (isSeq(coll)) coll.items.forEach(flowAll);
      else if (isMap(coll)) coll.items.forEach((pair) => flowAll(pair.value));
    };
    seq.items.forEach(flowAll);
  }
  const text = root.toString({ lineWidth: 0, flowCollectionPadding: false });
  return text
    .split('\n')
    .map((line) => {
      const match = /^(\s*)- ["']?__SLC_COMMENT__(.*?)["']?\s*$/.exec(line);
      if (!match) return line;
      return `${match[1] ?? ''}# ${match[2] ?? ''}`;
    })
    .join('\n');
}

/** Render one profile into a full mihomo document. */
export function renderProfile(input: RenderInput, extras: RenderExtras = {}): RenderResult {
  const { profile } = input;
  const options: ProfileOptions = profile.config.options;
  const inline = options.mode === 'inline';
  // `local` embeds the nodes as well — the whole point is a subscription that keeps
  // working when we are unreachable; only the rule list source differs.
  const inlineNodes = options.mode !== 'provider';

  // Pools first: the group planner needs to know whether there is anything to point at.
  const inlinePool = inlineNodes ? buildInlineProxies(input.subscriptions, options) : undefined;
  const providers: ProviderPool = inlineNodes
    ? { entries: {}, names: [], bySubscription: new Map<string, string>() }
    : buildProxyProviders(input, input.subscriptions, options);
  const members: PlanSubscription[] = input.subscriptions.map((subscription) => {
    const provider = providers.bySubscription.get(subscription.id);
    return {
      id: subscription.id,
      label: subscription.label,
      ...(provider ? { provider } : {}),
      nodes: inlinePool?.bySubscription.get(subscription.id) ?? [],
      nodeCount: subscription.proxies.length,
    };
  });
  const poolNames = inlinePool ? inlinePool.nodes.map((node) => node.name) : providers.names;
  const plan = planProxyGroups(profile, {
    inline: inlineNodes,
    poolNames,
    hasPool: poolNames.length > 0,
    subscriptions: members,
  });

  // The rules point at the names the planner actually emitted, so `rules:` and
  // `proxy-groups:` can never drift apart (mihomo rejects unknown targets).
  const built = buildRules({ profile, catalog: catalogViewFromMap(input.catalog), groupTargets: plan.targets });
  const warnings: string[] = [...built.warnings, ...plan.warnings];
  const assembled = assembleRules(input, built, extras, warnings);
  const collected = collectHosts(input.subscriptions);
  const hosts = collected.kept;
  if (collected.dropped.length > 0) {
    warnings.push(
      `已忽略 ${collected.dropped.length} 条指向固定 IP 的 hosts 改写：${collected.dropped.join('、')}` +
        '——订阅走代理后，这些「国内直连时代」钉死的 IP 只会把连接带到大陆边缘节点，让 CDN / 地区判定走偏；节点域名的改写照常保留',
    );
  }

  const doc: Record<string, unknown> = {
    'mixed-port': 7890,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    ipv6: false,
    'unified-delay': true,
    'tcp-concurrent': true,
  };
  if (options.processRules) doc['find-process-mode'] = 'strict';
  doc['external-controller'] = '127.0.0.1:9090';
  doc.profile = { 'store-selected': true, 'store-fake-ip': true };
  if (options.tun) doc.tun = buildTun();
  doc.dns = buildDns(Object.keys(hosts));
  if (Object.keys(hosts).length > 0) doc.hosts = hosts;
  doc.sniffer = buildSniffer();
  if (!inlineNodes && providers.names.length > 0) doc['proxy-providers'] = providers.entries;
  if (inlinePool) doc.proxies = inlinePool.nodes;
  doc['proxy-groups'] = plan.groups;
  if (!inline && assembled.providers.size > 0) {
    doc['rule-providers'] = buildRuleProviders(input, assembled.providers, true);
    if (options.mode === 'local') {
      warnings.push(
        `${assembled.providers.size} 个规则集没有本地库对应，仍由服务器提供：${[...assembled.providers.values()].join('、')}`,
      );
    }
  }
  // `geodata-mode: true` pins the `.dat` form of the geoip database. Clash Verge Rev and
  // FlClash both ship `geoip.dat`, so a GEOIP rule needs no download; the default (mmdb /
  // metadb) would make a client without that file fetch 8 MB before the config loads.
  if (options.mode === 'local' && assembled.usesGeoIp) doc['geodata-mode'] = true;

  const rules = [...assembled.lines, `MATCH,${CORE_GROUP_NAMES.final}`];
  doc.rules = rules;
  if (profile.config.overrides) Object.assign(doc, profile.config.overrides);

  const groups: RenderGroupStat[] = profile.config.groups
    .filter((group) => group.enabled)
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map((group) => ({
      id: group.id,
      name: group.name,
      policy: plan.targets.get(group.id) ?? CORE_GROUP_NAMES.main,
      defaultPolicy: plan.defaults.get(group.id) ?? CORE_GROUP_NAMES.main,
      ruleCount: built.perGroup.get(group.id) ?? 0,
    }));

  // Preview list: exactly the nodes the client ends up with — the emitted (`proxies:`)
  // ones in inline/local mode, the airport's own nodes when they travel via a provider.
  // Only names/types/capabilities leave the server: never the address, port or password.
  const nodeByName = new Map((inlinePool?.nodes ?? []).map((node) => [node.name, node]));
  const nodes: PreviewNode[] = input.subscriptions.flatMap((subscription) => {
    const toPreview = (node: ProxyNode): PreviewNode => ({
      name: node.name,
      type: node.type,
      subscription: subscription.label,
      features: describeNodeFeatures(node),
    });
    if (!inlinePool) return subscription.proxies.map(toPreview);
    return (inlinePool.bySubscription.get(subscription.id) ?? []).flatMap((name) => {
      const node = nodeByName.get(name);
      return node ? [toPreview(node)] : [];
    });
  });

  return {
    body: finalizeDocument(doc),
    contentType: 'text/yaml; charset=utf-8',
    userinfo: mergeUserInfo(input.subscriptions.map((subscription) => subscription.userinfo)),
    ruleCount: rules.length,
    providerMap: assembled.providers,
    groups,
    nodes,
    duplicatesRemoved: built.duplicatesRemoved,
    conflicts: built.conflicts,
    warnings: [...new Set(warnings)],
  };
}
