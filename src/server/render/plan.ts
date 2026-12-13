/**
 * Proxy-group planning: decides every `proxy-groups:` entry (and therefore every name
 * a rule may point at) before any YAML is produced.
 *
 * One App group = **one** `select` group named `<组名>`; rules point here. Everything a
 * user may want to pick for that App lives *inside* it, so the client shows a single row
 * per App instead of a `节点选择` / `自动选择` pair:
 *   `Proxies`, each subscription's `<订阅名>` + `<订阅名> Auto`, the enabled region groups,
 *   `REJECT`, `DIRECT` — with the group's target pre-selected. The global url-test
 *   `♻️ 自动选择` is optional (`options.autoGroup`, off by default): when off it is not
 *   emitted at all and no group may reference it.
 *
 * Every subscription still yields the same pair of groups, regardless of that switch:
 *   `<订阅名>`      — `select`, pre-selected by its own url-test sibling
 *   `<订阅名> Auto` — `url-test` over that subscription's nodes
 *
 * The renderer feeds {@link GroupPlan.targets} straight into the rule builder, so a
 * rule can never reference a group name that was not emitted: mihomo rejects the whole
 * profile in that case. Thinning is delegated to the caller, which passes providers
 * (thin mode) or prefixed node names (inline mode) as `poolNames`.
 */
import { CORE_GROUP_NAMES } from '../../shared/constants';
import { appGroupName, autoGroupName, selectGroupName } from '../../shared/groups';
import { caseInsensitiveFilter, regionNodeNames } from '../../shared/regions';
import type { Profile, ProfileGroup, RegionGroupConfig } from '../../shared/types';

/** Probe URL shared by every generated url-test group. */
export const DEFAULT_TEST_URL = 'https://www.gstatic.com/generate_204';

/**
 * Built-in mihomo policy that refuses the connection. Ad/tracker groups pre-select it
 * (`target: reject`), and every App-group selector lists it last so any App can be
 * blocked from the client menu without editing the profile.
 */
export const REJECT_POLICY = 'REJECT';

const GROUP_INTERVAL = 300;
const GROUP_TOLERANCE = 50;

/** One subscription's slice of the node pool, as the planner sees it. */
export interface PlanSubscription {
  id: string;
  label: string;
  /** Proxy-provider key (thin mode); the groups pull their nodes from it. */
  provider?: string;
  /** Prefixed node names (inline mode). */
  nodes: string[];
  /** Cached node count — a provider may exist while the airport returned nothing. */
  nodeCount: number;
}

export interface PlanContext {
  /** `true` for embedded nodes (`proxies:`), `false` for proxy providers (`use:`). */
  inline: boolean;
  /** Everything Auto/region/app-auto groups probe: provider keys or node names. */
  poolNames: readonly string[];
  hasPool: boolean;
  subscriptions: readonly PlanSubscription[];
}

export interface GroupPlan {
  /** `proxy-groups:` entries in document order. */
  groups: Record<string, unknown>[];
  /** Enabled App group id → the select group its rules point at. */
  targets: Map<string, string>;
  /** Enabled App group id → the entry pre-selected inside that select group (默认出口). */
  defaults: Map<string, string>;
  /** Per-subscription select names; MAIN offers them all. */
  subscriptionGroups: string[];
  warnings: string[];
}

/** Deduplicate while keeping the first occurrence — group entries must not repeat. */
function uniqueNames(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of entries) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    names.push(entry);
  }
  return names;
}

/** Enabled region that actually emits a group (a blank filter matches no node). */
function isEmittedRegion(region: RegionGroupConfig): boolean {
  return region.enabled && region.filter !== '';
}

interface GroupPair {
  select: string;
  auto: string;
  /** `true` when a suffix had to be appended because a name was already taken. */
  renamed: boolean;
}

/** Claim one group name, appending ` 2`, ` 3`… when it is already taken. */
function claimName(base: string, used: Set<string>): { name: string; renamed: boolean } {
  for (let index = 1; ; index += 1) {
    const name = index === 1 ? base : `${base} ${index}`;
    if (used.has(name)) continue;
    used.add(name);
    return { name, renamed: index > 1 };
  }
}

/**
 * Claim a subscription select/auto pair. When either derived name is taken, both get the
 * same ` 2`, ` 3`… suffix so the pair stays symmetric and the select group keeps pointing
 * at its own auto sibling (`claimName` semantics, applied to the whole pair).
 */
function claimPair(baseSelect: string, baseAuto: string, used: Set<string>): GroupPair {
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? '' : ` ${index}`;
    const select = `${baseSelect}${suffix}`;
    const auto = `${baseAuto}${suffix}`;
    if (used.has(select) || used.has(auto)) continue;
    used.add(select);
    used.add(auto);
    return { select, auto, renamed: index > 1 };
  }
}

/**
 * Default-edge graph of the enabled App groups: id → the enabled group its
 * `group:<id>` target points at. Every node has at most one outgoing edge.
 */
function defaultChainEdges(
  groups: readonly ProfileGroup[],
  planned: ReadonlySet<string>,
): Map<string, string> {
  const edges = new Map<string, string>();
  for (const group of groups) {
    if (!group.target.startsWith('group:')) continue;
    const referenceId = group.target.slice('group:'.length);
    if (planned.has(referenceId)) edges.set(group.id, referenceId);
  }
  return edges;
}

/**
 * Every App group whose default edge is part of a cycle (A→B→A). Those groups fall
 * back to MAIN, so no two select groups can nest into each other — mihomo aborts on
 * circular proxy groups. Broken chains are settled in one pass, O(n).
 */
function cyclicGroupIds(edges: ReadonlyMap<string, string>): Set<string> {
  const settled = new Set<string>();
  const cyclic = new Set<string>();
  for (const start of edges.keys()) {
    if (settled.has(start)) continue;
    const path: string[] = [];
    const position = new Map<string, number>();
    let current: string | undefined = start;
    while (current !== undefined && !settled.has(current)) {
      const seenAt = position.get(current);
      if (seenAt !== undefined) {
        for (let index = seenAt; index < path.length; index += 1) {
          const member = path[index];
          if (member !== undefined) cyclic.add(member);
        }
        break;
      }
      position.set(current, path.length);
      path.push(current);
      current = edges.get(current);
    }
    for (const member of path) settled.add(member);
  }
  return cyclic;
}

/** Build every proxy group plus the name maps rules and the preview need. */
export function planProxyGroups(profile: Profile, ctx: PlanContext): GroupPlan {
  const warnings: string[] = [];
  const targets = new Map<string, string>();
  const defaults = new Map<string, string>();
  const config = profile.config;
  // The global url-test group is opt-in; without it `Proxies` + the airport pairs are the
  // whole menu, so every reference to `♻️ 自动选择` has to disappear with the group.
  const autoGroup = config.options.autoGroup === true;
  const enabledGroups = config.groups
    .filter((group) => group.enabled)
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  // Region groups are the only place where a node name decides membership. mihomo applies a
  // group's `filter` to provider proxies only: a group listing nodes explicitly wraps them in
  // a "compatible" provider and the filter is skipped, so in embedded modes (`local` /
  // `inline`) the selection has to happen here or every region group would list the whole
  // pool. A region that matches no node emits no group at all — mihomo rejects empty groups.
  const regionNodes = new Map<string, string[]>();
  const emittedRegions: RegionGroupConfig[] = [];
  for (const region of config.regions) {
    if (!isEmittedRegion(region)) continue;
    if (!ctx.hasPool || !ctx.inline) {
      emittedRegions.push(region);
      continue;
    }
    const matched = regionNodeNames(region.filter, ctx.poolNames);
    if (matched === null) {
      warnings.push(`地区组「${region.name}」的筛选正则无效（${region.filter}），已跳过该组`);
      continue;
    }
    if (matched.length === 0) continue;
    regionNodes.set(region.key, matched);
    emittedRegions.push(region);
  }
  // Without nodes the region groups are skipped, so nothing may reference them.
  const regionNames = ctx.hasPool ? emittedRegions.map((region) => region.name) : [];

  // A duplicated group name makes mihomo reject the whole document, so generated
  // names are claimed against the core groups and the region groups first.
  const used = new Set<string>([CORE_GROUP_NAMES.main, CORE_GROUP_NAMES.final]);
  if (autoGroup) used.add(CORE_GROUP_NAMES.auto);
  if (ctx.hasPool) for (const name of regionNames) used.add(name);

  // App groups claim their names before any subscription: a renamed subscription is
  // cosmetic, while renaming an App group would hide the rules target from the user.
  // One name per App group — its rules target doubles as the client menu row.
  const appNames = new Map<string, string>();
  for (const group of enabledGroups) {
    const baseName = appGroupName(group.name);
    const claimed = claimName(baseName, used);
    if (claimed.renamed) {
      warnings.push(`应用组「${group.name}」的代理组名「${baseName}」已被占用，改用「${claimed.name}」`);
    }
    appNames.set(group.id, claimed.name);
    targets.set(group.id, claimed.name);
  }

  const subscriptionOrder = new Map(config.subscriptionIds.map((id, index) => [id, index]));
  const subscriptions = [...ctx.subscriptions].sort(
    (a, b) =>
      (subscriptionOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (subscriptionOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
  const subscriptionPairs: { subscription: PlanSubscription; pair: GroupPair }[] = [];
  const subscriptionGroups: string[] = [];
  for (const subscription of subscriptions) {
    // A provider entry exists even for an airport that returned no nodes; an empty
    // group is useless and MAIN must not offer it.
    if (subscription.nodeCount === 0) {
      warnings.push(
        `订阅「${subscription.label}」没有节点，未生成它的「${selectGroupName(subscription.label, '订阅')}」/「${autoGroupName(subscription.label, '订阅')}」组`,
      );
      continue;
    }
    const hasSource = ctx.inline
      ? subscription.nodes.length > 0
      : (subscription.provider ?? '') !== '';
    if (!hasSource) {
      // Defensive: thin mode without a provider key has nothing to point the pair at.
      warnings.push(
        `订阅「${subscription.label}」没有节点，未生成它的「${selectGroupName(subscription.label, '订阅')}」/「${autoGroupName(subscription.label, '订阅')}」组`,
      );
      continue;
    }
    const baseSelect = selectGroupName(subscription.label, '订阅');
    const pair = claimPair(baseSelect, autoGroupName(subscription.label, '订阅'), used);
    if (pair.renamed) {
      warnings.push(`订阅分组名「${baseSelect}」已被占用，改用「${pair.select}」`);
    }
    subscriptionPairs.push({ subscription, pair });
    subscriptionGroups.push(pair.select);
  }
  /** Every subscription's select **and** auto name — App groups offer both per airport. */
  const subscriptionEntries = subscriptionPairs.flatMap(({ pair }) => [pair.select, pair.auto]);
  /** Subscription id → its claimed pair, so `sub:<id>` / `subauto:<id>` resolve real names. */
  const pairBySubscriptionId = new Map(
    subscriptionPairs.map(({ subscription, pair }) => [subscription.id, pair]),
  );

  const planned = new Set(enabledGroups.map((group) => group.id));
  const cyclic = cyclicGroupIds(defaultChainEdges(enabledGroups, planned));

  /**
   * Resolve a group's 默认出口 to a name that is guaranteed to exist. `auto` is the global
   * `♻️ 自动选择` url-test group — only present when the option is on, otherwise the edge
   * falls back to `Proxies` with a warning; `sub:<id>` / `subauto:<id>` pin one subscription's
   * select / url-test group (a deleted, disabled or node-less subscription falls back to
   * MAIN with a warning); `group:<id>` points at the referenced App group itself, so a chain
   * keeps nesting one level deep; a chain that closes on itself falls back to MAIN.
   */
  const resolveDefault = (group: ProfileGroup): string => {
    const target = group.target;
    if (target === 'main') return CORE_GROUP_NAMES.main;
    if (target === 'auto') {
      if (autoGroup) return CORE_GROUP_NAMES.auto;
      warnings.push(
        `分组「${group.name}」的默认出口「${CORE_GROUP_NAMES.auto}」未启用，已改为 ${CORE_GROUP_NAMES.main}`,
      );
      return CORE_GROUP_NAMES.main;
    }
    if (target === 'direct') return 'DIRECT';
    // Block the App: mihomo rejects the connection (fake-ip clients resolve it to the
    // reject address), which is what ad/tracker rulesets want. Kept inside the select
    // group so the user can still unblock that App from the client menu.
    if (target === 'reject') return REJECT_POLICY;
    if (target.startsWith('region:')) {
      const key = target.slice('region:'.length);
      const region = emittedRegions.find((item) => item.key === key);
      if (ctx.hasPool && region) return region.name;
      warnings.push(
        `分组「${group.name}」的默认出口地区组不可用（未启用或没有节点），已改为 ${CORE_GROUP_NAMES.main}`,
      );
      return CORE_GROUP_NAMES.main;
    }
    // 订阅的 select / url-test 组。取的是 claimPair 之后的名字，所以即使因为重名被加了
    // ` 2` 后缀，默认出口也跟着一起走。
    if (target.startsWith('sub:') || target.startsWith('subauto:')) {
      const isAuto = target.startsWith('subauto:');
      const subscriptionId = target.slice(isAuto ? 'subauto:'.length : 'sub:'.length);
      const pair = pairBySubscriptionId.get(subscriptionId);
      if (!pair) {
        warnings.push(
          `分组「${group.name}」的默认出口订阅不存在或没有节点，已改为 ${CORE_GROUP_NAMES.main}`,
        );
        return CORE_GROUP_NAMES.main;
      }
      return isAuto ? pair.auto : pair.select;
    }
    if (target.startsWith('group:')) {
      const referenceId = target.slice('group:'.length);
      const reference = appNames.get(referenceId);
      if (!reference) {
        warnings.push(`分组「${group.name}」的默认出口分组不存在，已改为 ${CORE_GROUP_NAMES.main}`);
        return CORE_GROUP_NAMES.main;
      }
      if (cyclic.has(group.id)) {
        warnings.push(`分组「${group.name}」的默认出口形成环，已改为 ${CORE_GROUP_NAMES.main}`);
        return CORE_GROUP_NAMES.main;
      }
      return reference;
    }
    // Unknown/legacy target: keep the profile valid instead of failing the render.
    warnings.push(`分组「${group.name}」的默认出口无效，已改为 ${CORE_GROUP_NAMES.main}`);
    return CORE_GROUP_NAMES.main;
  };

  for (const group of enabledGroups) defaults.set(group.id, resolveDefault(group));

  const mode: 'use' | 'proxies' = ctx.inline ? 'proxies' : 'use';
  const groups: Record<string, unknown>[] = [];

  groups.push({
    name: CORE_GROUP_NAMES.main,
    type: 'select',
    proxies: uniqueNames([
      ...(autoGroup ? [CORE_GROUP_NAMES.auto] : []),
      ...subscriptionGroups,
      ...regionNames,
      'DIRECT',
    ]),
  });
  if (autoGroup) {
    if (ctx.hasPool) {
      groups.push({
        name: CORE_GROUP_NAMES.auto,
        type: 'url-test',
        [mode]: [...ctx.poolNames],
        url: DEFAULT_TEST_URL,
        interval: GROUP_INTERVAL,
        tolerance: GROUP_TOLERANCE,
      });
    } else {
      // An empty `use:`/`proxies:` list makes mihomo reject the whole profile.
      warnings.push('没有可用节点，自动选择组退化为 DIRECT');
      groups.push({
        name: CORE_GROUP_NAMES.auto,
        type: 'url-test',
        proxies: ['DIRECT'],
        url: DEFAULT_TEST_URL,
        interval: GROUP_INTERVAL,
        tolerance: GROUP_TOLERANCE,
      });
    }
  }

  for (const { subscription, pair } of subscriptionPairs) {
    if (!ctx.inline && subscription.provider) {
      // Thin mode: the provider carries the nodes, the select group defaults to its
      // own url-test sibling. mihomo appends provider nodes after static entries.
      groups.push(
        { name: pair.select, type: 'select', proxies: [pair.auto], use: [subscription.provider] },
        {
          name: pair.auto,
          type: 'url-test',
          use: [subscription.provider],
          url: DEFAULT_TEST_URL,
          interval: GROUP_INTERVAL,
          tolerance: GROUP_TOLERANCE,
        },
      );
      continue;
    }
    groups.push(
      { name: pair.select, type: 'select', proxies: [pair.auto, ...subscription.nodes] },
      {
        name: pair.auto,
        type: 'url-test',
        proxies: [...subscription.nodes],
        url: DEFAULT_TEST_URL,
        interval: GROUP_INTERVAL,
        tolerance: GROUP_TOLERANCE,
      },
    );
  }

  if (ctx.hasPool) {
    for (const region of emittedRegions) {
      const nodes = regionNodes.get(region.key);
      groups.push({
        name: region.name,
        type: 'url-test',
        // Embedded modes ship the selection itself (see the note where `regionNodes` is
        // filled); provider mode hands the pattern to mihomo, which applies it for us.
        ...(nodes
          ? { proxies: [...nodes] }
          : { [mode]: [...ctx.poolNames], filter: caseInsensitiveFilter(region.filter) }),
        url: region.testUrl ?? DEFAULT_TEST_URL,
        interval: GROUP_INTERVAL,
        tolerance: GROUP_TOLERANCE,
      });
    }
  }

  for (const group of enabledGroups) {
    const name = appNames.get(group.id);
    if (!name) continue;
    groups.push({
      name,
      type: 'select',
      // One row per App. Everything a user may want to pick lives inside this group:
      // follow the global choice, pin one airport (both its select group and its own
      // url-test), plus region groups and the two built-ins. The opt-in auto tester is
      // listed right after `Proxies`.
      proxies: uniqueNames([
        defaults.get(group.id) ?? CORE_GROUP_NAMES.main,
        CORE_GROUP_NAMES.main,
        ...(autoGroup ? [CORE_GROUP_NAMES.auto] : []),
        ...subscriptionEntries,
        ...regionNames,
        // Always offered last: any App can be blocked straight from the client menu,
        // and an ad/tracker group pre-selects it via `target: reject`.
        REJECT_POLICY,
        'DIRECT',
      ]),
    });
  }

  groups.push({
    name: CORE_GROUP_NAMES.final,
    type: 'select',
    proxies: [CORE_GROUP_NAMES.main, 'DIRECT'],
  });

  return { groups, targets, defaults, subscriptionGroups, warnings };
}
