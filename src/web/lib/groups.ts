/** Profile-group helpers: target options, generated proxy-group names, ordering, validation. */
import { CORE_GROUP_NAMES } from '@shared/constants';
import { appGroupName, autoGroupName, selectGroupName } from '@shared/groups';
import type { GroupTarget, ProfileGroup, RegionGroupConfig, RuleSetMeta } from '@shared/types';
import { newId } from './ids';

export interface TargetOption {
  value: GroupTarget;
  label: string;
}

/** One subscription of the profile, as the 默认选择 picker sees it. */
export interface TargetSubscription {
  id: string;
  label: string;
  /** 0 means the airport returned nothing: its pair is not generated, so say so. */
  proxyCount: number;
}

/** Everything the 默认选择 list depends on; both come straight from the profile draft. */
export interface TargetOptionInput {
  regions: readonly RegionGroupConfig[];
  /** 按 `ProfileConfig.subscriptionIds` 的顺序；每份订阅成对出现（select 在前、Auto 在后）。 */
  subscriptions: readonly TargetSubscription[];
}

/**
 * Core targets injected by the generator: 跟随全局 / 直连 / 阻断。The global
 * `♻️ 自动选择` is not a default-exit choice any more (the renderer still resolves the
 * legacy `auto` value, but the picker no longer offers it).
 */
export function coreTargetOptions(): TargetOption[] {
  return [
    { value: 'main', label: CORE_GROUP_NAMES.main },
    { value: 'direct', label: 'DIRECT' },
    // Ad/tracker groups want the connection refused, not proxied or sent direct.
    { value: 'reject', label: 'REJECT（阻断）' },
  ];
}

/** The single proxy group one App group generates — its rules target and its menu row. */
export function groupProxyName(group: Pick<ProfileGroup, 'name'>): string {
  return appGroupName(group.name);
}

/**
 * Heuristic for "this ruleset exists to block ads/trackers": its key or display name
 * mentions reject/ads/adblock/广告/拦截. Used only for UI hints (the generated profile
 * is not affected), e.g. pre-selecting REJECT for a new ad group.
 */
const BLOCK_RULESET_PATTERN = /reject|adblock|adguard|广告|拦截|(^|[-_/])ads?([-_/]|$)/i;

export function looksLikeBlockRuleset(set: Pick<RuleSetMeta, 'key' | 'name'>): boolean {
  return BLOCK_RULESET_PATTERN.test(`${set.key} ${set.name}`);
}

/**
 * True when at least one of the group's rulesets looks like an ad/tracker list. A group
 * like that should default to REJECT; if it points anywhere else the ads are not blocked.
 */
export function groupHasBlockRulesets(keys: readonly string[], sets: readonly RuleSetMeta[]): boolean {
  if (keys.length === 0) return false;
  const blockKeys = new Set(sets.filter(looksLikeBlockRuleset).map((set) => set.key));
  return keys.some((key) => blockKeys.has(key));
}

/** What the "ad rulesets are not blocked" hint should say for one group. */
export type BlockHintState = 'none' | 'uncovered' | 'covered';

export interface BlockHintContext {
  /** Base ads ruleset key the renderer always rejects when `adBlock` is on. */
  adsKey?: string;
  adBlock: boolean;
}

/**
 * `covered`: every block ruleset of the group equals the base `ads` key, so the global
 * `RULE-SET,<ads>,REJECT` layer already handles it (the group's own copy is deduped).
 * `uncovered`: at least one block ruleset is not covered by that base layer, so the
 * group's traffic is not blocked unless the group itself defaults to REJECT.
 */
export function blockHintState(
  group: Pick<ProfileGroup, 'rulesetKeys' | 'enabled' | 'target'>,
  sets: readonly RuleSetMeta[],
  ctx: BlockHintContext,
): BlockHintState {
  if (!group.enabled || group.target === 'reject') return 'none';
  const blockKeys = new Set(sets.filter(looksLikeBlockRuleset).map((set) => set.key));
  const ownBlockKeys = group.rulesetKeys.filter((key) => blockKeys.has(key));
  if (ownBlockKeys.length === 0) return 'none';
  const uncovered = ownBlockKeys.filter((key) => key !== ctx.adsKey);
  if (ctx.adBlock && ctx.adsKey !== undefined && uncovered.length === 0) return 'covered';
  return 'uncovered';
}

/** 地区组：禁用的也照样列出（带后缀），存量 target 才不会显示空白。 */
function regionTargetOptions(regions: readonly RegionGroupConfig[]): TargetOption[] {
  return regions.map((region) => ({
    value: `region:${region.key}`,
    label: region.enabled ? region.name : `${region.name}（未启用）`,
  }));
}

/**
 * 一份订阅的 select + Auto 两个出口。名字一律走 `selectGroupName()` / `autoGroupName()`，
 * 和客户端菜单里看到的组名一字不差；没有节点时补「（无节点）」，提示该组不会被生成。
 */
function subscriptionTargetOptions(subscription: TargetSubscription): TargetOption[] {
  const empty = subscription.proxyCount === 0 ? '（无节点）' : '';
  return [
    {
      value: `sub:${subscription.id}`,
      label: `${selectGroupName(subscription.label)}${empty}`,
    },
    {
      value: `subauto:${subscription.id}`,
      label: `${autoGroupName(subscription.label)}${empty}`,
    },
  ];
}

/**
 * buildTargetOptions: Proxies / DIRECT / REJECT → 地区组 → 每份订阅的「订阅名」与「订阅名 Auto」。
 * 顺序固定，订阅按 `subscriptionIds` 排（select 在前、Auto 在后）。互链（`group:`）和全局
 * `♻️ 自动选择`（`auto`）不再提供，但渲染器仍解析这两个旧值。
 */
export function buildTargetOptions(input: TargetOptionInput): TargetOption[] {
  return [
    ...coreTargetOptions(),
    ...regionTargetOptions(input.regions),
    ...input.subscriptions.flatMap(subscriptionTargetOptions),
  ];
}

/** targetLabel: human label for a stored target, tolerant of renamed/deleted groups. */
export function targetLabel(
  target: GroupTarget,
  input: {
    groups: readonly ProfileGroup[];
    regions: readonly RegionGroupConfig[];
    subscriptions: readonly TargetSubscription[];
  },
): string {
  if (target === 'main') return CORE_GROUP_NAMES.main;
  if (target === 'auto') {
    // 旧值：下拉里已经没有它了。渲染器只在全局自动选择组开启时才认它，这里按未启用说明，
    // 免得把不存在的组名当成实际出口。
    return `${CORE_GROUP_NAMES.auto}（未启用，实际走 ${CORE_GROUP_NAMES.main}）`;
  }
  if (target === 'direct') return 'DIRECT';
  if (target === 'reject') return 'REJECT（阻断）';
  if (target.startsWith('region:')) {
    const key = target.slice('region:'.length);
    const region = input.regions.find((item) => item.key === key);
    return region ? region.name : `地区组 ${key}`;
  }
  if (target.startsWith('sub:') || target.startsWith('subauto:')) {
    const isAuto = target.startsWith('subauto:');
    const subscriptionId = target.slice(isAuto ? 'subauto:'.length : 'sub:'.length);
    const subscription = input.subscriptions.find((item) => item.id === subscriptionId);
    if (!subscription) return '未知订阅';
    const name = isAuto ? autoGroupName(subscription.label) : selectGroupName(subscription.label);
    return subscription.proxyCount === 0 ? `${name}（无节点）` : name;
  }
  const groupId = target.slice('group:'.length);
  const group = input.groups.find((item) => item.id === groupId);
  return group ? `🔗 ${group.name}` : '未知分组';
}

/**
 * 存量值兜底：`target` 不在候选列表里时（旧的 `auto` / `group:`，或订阅已被移除），
 * 把「当前值」补成第一项，下拉永远不会显示空白。
 */
export function withStoredTarget(
  options: readonly TargetOption[],
  target: GroupTarget,
  label: string,
): TargetOption[] {
  const list = [...options];
  if (list.some((option) => option.value === target)) return list;
  return [{ value: target, label: `${label}（当前值）` }, ...list];
}

export function nextGroupOrder(groups: ProfileGroup[]): number {
  const max = groups.reduce((acc, group) => Math.max(acc, group.order), 0);
  return max + 10;
}

export function sortGroups(groups: ProfileGroup[]): ProfileGroup[] {
  return [...groups].sort((a, b) => a.order - b.order);
}

/** Renumber `order` to 10/20/30… after any reorder so the backend sees a stable sequence. */
export function renumberGroups(groups: ProfileGroup[]): ProfileGroup[] {
  return groups.map((group, index) => ({ ...group, order: (index + 1) * 10 }));
}

/** duplicateGroupNames: trimmed, case-insensitive duplicates (only these break the save). */
export function duplicateGroupNames(groups: ProfileGroup[]): Set<string> {
  const counts = new Map<string, number>();
  for (const group of groups) {
    const key = group.name.trim().toLowerCase();
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) duplicates.add(key);
  }
  return duplicates;
}

export function groupNameError(group: ProfileGroup, duplicates: Set<string>): string | undefined {
  const name = group.name.trim();
  if (!name) return '组名不能为空';
  if (duplicates.has(name.toLowerCase())) return '组名不能重复';
  return undefined;
}

/** createGroup: derives a fresh app group with the next order slot. */
export function createGroup(input: {
  name: string;
  rulesetKeys: string[];
  target?: GroupTarget;
  includeIp?: boolean;
  order: number;
}): ProfileGroup {
  return {
    id: newId('group'),
    name: input.name,
    rulesetKeys: [...input.rulesetKeys],
    target: input.target ?? 'main',
    enabled: true,
    order: input.order,
    includeIp: input.includeIp ?? false,
  };
}

/** moveGroup: swap two adjacent groups and renumber; returns the original array when at an edge. */
export function moveGroup(groups: ProfileGroup[], groupId: string, direction: -1 | 1): ProfileGroup[] {
  const sorted = sortGroups(groups);
  const index = sorted.findIndex((group) => group.id === groupId);
  const targetIndex = index + direction;
  if (index < 0 || targetIndex < 0 || targetIndex >= sorted.length) return groups;
  const moved = sorted[index];
  const swapped = sorted[targetIndex];
  if (!moved || !swapped) return groups;
  sorted[index] = swapped;
  sorted[targetIndex] = moved;
  return renumberGroups(sorted);
}
