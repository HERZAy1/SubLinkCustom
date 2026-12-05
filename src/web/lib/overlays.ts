/**
 * Ruleset overlays: the「人工条目」a user appends to an upstream-synced ruleset.
 *
 * The server keeps the manual lines next to the mirrored payload
 * (`GET /api/catalog/:key/overlay`, `PUT /api/catalog/:key/overlay`) and merges them into the
 * preview / provider output; upstream updates replace the synced payload only, so these
 * lines survive. This module holds the pure decisions shared by the card badge, the editor
 * dialog and the preview: which sets may carry an overlay, how the badge reads, how the
 * textarea becomes a payload, and how the merged preview is split for display.
 *
 * Custom rulesets (`source === 'custom'`) are authored by the user already — they get no
 * overlay entry point at all. Built-in sets (`builtin/*`) do: their payload is a real list,
 * so a manual entry is merged into it exactly like on an upstream set.
 */
import type { RuleSetMeta } from '@shared/types';
import { isCustomRuleSet, ruleEntryLines, ruleEntryStats } from './customRulesets';
import { formatCount } from './format';

/** Placeholder of the overlay textarea — any valid mihomo rule line is accepted. */
export const OVERLAY_ENTRIES_PLACEHOLDER = [
  'DOMAIN-SUFFIX,x.ai',
  'IP-CIDR,1.2.3.0/24',
  'DOMAIN-KEYWORD,openai',
].join('\n');

/** Hint under the overlay textarea. */
export const OVERLAY_ENTRIES_HINT =
  '每行一条合法规则，例如 DOMAIN-SUFFIX,x.ai 或 IP-CIDR,1.2.3.0/24；' +
  '空行会被忽略，重复行只保留第一条。这些条目追加在上游规则之后，上游更新时不会被覆盖。';

/** Explanation shown above an empty editor. */
export const OVERLAY_EMPTY_HINT =
  '这个规则集还没有人工条目。保存后会追加在上游规则之后，上游再更新也会保留。';

/** A custom ruleset is user-authored end to end, so it has no overlay of its own. */
export function canEditOverlay(set: RuleSetMeta): boolean {
  return !isCustomRuleSet(set);
}

/**
 * Manual-entry count of one catalog set, normalised to `0`.
 *
 * `overlayCount` is optional in the catalog contract: the field is absent while a ruleset has
 * no manual entries, and a malformed value must never leak into the badge.
 */
export function overlayCountOf(set: RuleSetMeta): number {
  const count = set.overlayCount;
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
}

/** Card badge text, e.g.「人工 +2」. */
export function overlayBadgeLabel(count: number): string {
  return `人工 +${formatCount(count > 0 ? Math.trunc(count) : 0)}`;
}

/** Card badge tooltip. */
export function overlayBadgeTitle(name: string, count: number): string {
  return `「${name}」有 ${formatCount(count)} 条你手动追加的规则；上游更新不会覆盖，可在预览里查看`;
}

/** Dialog title: the ruleset name plus the full catalog key, as the request path needs it. */
export function overlayModalTitle(set: Pick<RuleSetMeta, 'name' | 'key'>): string {
  return `人工条目 · ${set.name}（${set.key}）`;
}

/** Prefill of the editor textarea: one stored entry per line. */
export function overlayEntriesToText(entries: readonly string[]): string {
  return entries.join('\n');
}

/**
 * Body of `PUT /api/catalog/:key/overlay`. The server replaces the whole list, and an empty
 * array clears it — so the dialog always sends exactly what the textarea holds.
 */
export function buildOverlayPayload(text: string): { entries: string[] } {
  return { entries: ruleEntryLines(text) };
}

/** Live counter wording (「共 2 行 · 将保存 2 条人工条目」). */
export function overlayCountLabel(text: string): string {
  const stats = ruleEntryStats(text);
  return stats.entries === stats.lines
    ? `共 ${stats.lines} 行 · 将保存 ${stats.entries} 条人工条目`
    : `共 ${stats.lines} 行 · 去重后 ${stats.entries} 条人工条目`;
}

export interface OverlayPreviewSplit {
  /** Manual lines, in the order the overlay stores them. */
  manual: string[];
  /** Upstream lines: the merged preview minus the manual ones, in preview order. */
  upstream: string[];
}

/**
 * `GET /api/catalog/:key/preview` returns the merged list (`entries`) plus the manual slice
 * (`overlayEntries`). Split them so the dialog can show the manual lines on their own.
 */
export function splitPreviewEntries(
  entries: readonly string[],
  overlayEntries: readonly string[] = [],
): OverlayPreviewSplit {
  const manual = [...new Set(overlayEntries.filter((entry) => entry.trim().length > 0))];
  if (manual.length === 0) return { manual: [], upstream: [...entries] };
  const manualSet = new Set(manual);
  return { manual, upstream: entries.filter((entry) => !manualSet.has(entry)) };
}

export type OverlaySaveMode = 'save' | 'clear';

/** Wording of the second-step「清空全部人工条目」confirmation (rendered inside the dialog). */
export interface OverlayClearPrompt {
  title: string;
  message: string;
  hint: string;
  confirmLabel: string;
  danger: boolean;
}

export function overlayClearPrompt(
  set: Pick<RuleSetMeta, 'name' | 'key'>,
): OverlayClearPrompt {
  return {
    title: '清空全部人工条目',
    message: `确定清空规则集「${set.name}」的全部人工条目吗？`,
    hint: '清空后这些条目会立即从这个规则集里消失，上游规则不受影响；此操作无法撤销。',
    confirmLabel: '确认清空',
    danger: true,
  };
}

/** Toast after a successful save. */
export function overlaySavedMessage(name: string, count: number): string {
  return `已为「${name}」保存 ${formatCount(count)} 条人工条目`;
}

/** Toast after a successful clear (`removed` is the count the catalog reported before it). */
export function overlayClearedMessage(name: string, removed: number): string {
  return removed > 0
    ? `已清空「${name}」的 ${formatCount(removed)} 条人工条目`
    : `「${name}」已没有人工条目`;
}
