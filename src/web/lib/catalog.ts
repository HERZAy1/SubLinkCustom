/**
 * Catalog display helpers: which entries the rules library hides by default and how to label
 * a ruleset that reports no rule count.
 *
 * Why this exists: `.mrs` rulesets are binary (mihomo stores a compressed domain trie), so
 * the sync layer can only record `entryCount = 0` — the same value as "no rules at all".
 * Their cards used to read「已同步」without a count, which looks like an empty list, so the
 * library now hides "countless" entries by default and explains them with one click.
 *
 * The built-in sets (`builtin/*`) are the other exception: they are never synced, so the card
 * must not read「未同步」— but their count is exact (the list is part of this code base), so it
 * is shown like a synced set's count.
 */
import type { RuleSetMeta } from '@shared/types';
import { builtinLocalSet, isBuiltinLocalKey } from '@shared/builtin-sets';
import { formatBytes, formatCount } from './format';

/** Tooltip for the toggle in both entry points (library filter row + ruleset picker). */
export const MRS_CHIP_TITLE =
  'MetaCubeX 的 mrs 是二进制规则集，不携带条数（并不是空集）。默认隐藏，点一下显示。';

/** One-liner shown while the count-less rulesets are visible. */
export const MRS_SHORT_HINT = 'mrs 二进制不携带条数，但对客户端照样整份生效';

/** Longer explanation for the preview dialog. */
export const MRS_DETAIL_HINT =
  'mrs 是 mihomo 的二进制规则集（压缩后的域名集合），文件里不携带条数，也无法逐条列出；' +
  '客户端会整份下发并正常匹配，所以「条目未知」不等于空规则集。';

/**
 * Short footer line of a built-in ruleset card. It replaces the sync/upstream date slot:
 * these lists are never fetched, so any date there would be a lie.
 */
export const BUILTIN_LOCAL_NOTE = '内置域名清单';

/**
 * A rule set declared in this code base (`builtin/*`, see `@shared/builtin-sets`). It has a
 * synthesized payload but no sync run and no upstream date, so the library must not count it
 * as「未同步」.
 */
export function isBuiltinLocalRuleSet(set: Pick<RuleSetMeta, 'key'>): boolean {
  return isBuiltinLocalKey(set.key);
}

/**
 * Tooltip for the rule count of a built-in ruleset. The CN halves explain their `GeoSite.dat`
 * origin; a curated list (e.g. `builtin/muse`) carries its own `origin` sentence instead, so the
 * card never claims a `.cn` snapshot it does not have.
 */
export function builtinCountHint(set: RuleSetMeta): string {
  const origin = builtinLocalSet(set.key)?.origin;
  if (origin !== undefined) {
    return `本地内置规则集：${formatCount(set.entryCount)} 条，${origin}；不参与同步，也没有上游日期`;
  }
  return (
    `本地内置规则集：${formatCount(set.entryCount)} 条大陆域名（*.cn）随本服务一起发布，` +
    '取自客户端 GeoSite.dat 的同名记录；不参与同步，也没有上游日期'
  );
}

/**
 * A synced ruleset whose payload reports no usable rule count.
 *
 * Unsynced rulesets also carry `entryCount = 0`, but they are actionable (「未同步」) and
 * stay visible; a plain-text list that normalizes to zero entries is rejected during sync,
 * so in practice this means the binary `.mrs` sets.
 */
export function isCountlessRuleSet(set: RuleSetMeta): boolean {
  return set.fetchedAt !== undefined && set.entryCount <= 0;
}

/** True when the entry count is unknown by format (binary mrs), not genuinely zero. */
export function countIsUnknown(set: RuleSetMeta): boolean {
  return set.delivery === 'mrs';
}

/** Tooltip for a 「条目未知」 badge / picker row. */
export function countlessHint(set: RuleSetMeta): string {
  return countIsUnknown(set)
    ? `mrs 二进制规则集不携带条数（文件 ${formatBytes(set.bytes)}），客户端照样整份生效`
    : '已同步，但上游列表没有任何规则条目';
}

/**
 * Badge text for one ruleset's rule count. The five states are shared by the catalog card
 * and the picker; keep them in one place so both entry points cannot drift.
 *
 * A built-in set is never synced (`fetchedAt` stays empty) but must not read「未同步」: its
 * count is exact, so it reads like a synced set.
 */
export function ruleCountLabel(set: RuleSetMeta): string {
  if (isBuiltinLocalRuleSet(set)) return `${formatCount(set.entryCount)} 条`;
  if (set.fetchedAt === undefined) return '未同步';
  if (set.entryCount > 0) return `${formatCount(set.entryCount)} 条`;
  return countIsUnknown(set) ? '条目未知' : '0 条';
}

export interface CountlessFilter {
  /** Show the countless rulesets; the library defaults to hiding them. */
  showCountless: boolean;
  /** Keys that stay visible even when countless (rulesets already picked in this editor). */
  keepKeys?: Iterable<string>;
  /** Include `hidden: true` catalog entries (off by default: beta / duplicated lists). */
  includeHidden?: boolean;
}

/** Filter a catalog list for display, keeping the catalog order. */
export function visibleRuleSets(
  sets: readonly RuleSetMeta[],
  filter: CountlessFilter,
): RuleSetMeta[] {
  const keep = new Set(filter.keepKeys ?? []);
  return sets.filter((set) => {
    if (set.hidden === true && filter.includeHidden !== true) return false;
    if (filter.showCountless) return true;
    return !isCountlessRuleSet(set) || keep.has(set.key);
  });
}

/** Every countless (synced, no count) ruleset a user can actually see in the catalog. */
export function countlessRuleSets(sets: readonly RuleSetMeta[]): RuleSetMeta[] {
  return sets.filter((set) => set.hidden !== true && isCountlessRuleSet(set));
}
