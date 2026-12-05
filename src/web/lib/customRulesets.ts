/**
 * Custom ruleset helpers: everything the rules library shows and edits for
 * `source === 'custom'` entries.
 *
 * Custom sets are ordinary catalog entries, so they live in the same grid as the upstream
 * ones — `isCustomRuleSet` decides where the「自定义」badge and the 编辑 / 删除 actions go.
 * The server owns the storage, this module only decides how the textarea is parsed and which
 * payload the editor sends. Keeping it pure keeps the editor and its tests honest.
 */
import type { RuleCategory, RuleSetMeta } from '@shared/types';
import type { CreateCustomRulesetInput, UpdateCustomRulesetInput } from './api';
import { formatCount, parseDateish } from './format';
import { CATEGORY_LABELS, CATEGORY_ORDER } from './labels';

/** Source tag of every user-authored ruleset (`SOURCE_LABELS.custom` is「自定义」). */
export const CUSTOM_SOURCE = 'custom' as const;

/** Category preselected by the editor; the user can change it before saving. */
export const CUSTOM_DEFAULT_CATEGORY: RuleCategory = 'ai';

/** UI-side cap for the name field — the server rejects names longer than this (80). */
export const CUSTOM_NAME_MAX = 80;

/**
 * The catalog only exposes entries through `GET /api/catalog/:key/preview`, whose `limit`
 * is capped at 500 server-side. The editor loads that much for prefill and warns when the
 * set is bigger (saving replaces the whole set with what the textarea holds).
 */
export const CUSTOM_EDIT_PREVIEW_LIMIT = 500;

/** Placeholder of the rules textarea — one mihomo rule per line. */
export const CUSTOM_ENTRIES_PLACEHOLDER = [
  'DOMAIN-SUFFIX,x.ai',
  'DOMAIN-KEYWORD,openai',
  'IP-CIDR,10.0.0.0/8,no-resolve',
].join('\n');

/** Hint under the rules textarea. */
export const CUSTOM_ENTRIES_HINT = '每行一条 mihomo 规则；空行会被忽略，重复行只保留第一条。';

export function isCustomRuleSet(set: RuleSetMeta): boolean {
  return set.source === CUSTOM_SOURCE;
}

/** Last edit time the catalog knows about (custom sets carry `fetchedAt` as their write time). */
export function customRuleSetUpdatedAt(set: RuleSetMeta): string | undefined {
  return set.fetchedAt ?? set.upstreamUpdatedAt;
}

function updatedAtMs(set: RuleSetMeta): number {
  const date = parseDateish(customRuleSetUpdatedAt(set));
  return date ? date.getTime() : 0;
}

/** Only the user-authored rulesets, most recently edited first. */
export function customRuleSets(sets: readonly RuleSetMeta[]): RuleSetMeta[] {
  return sets
    .filter(isCustomRuleSet)
    .sort((a, b) => updatedAtMs(b) - updatedAtMs(a) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

/**
 * Parse the textarea into catalog entries: trim every line, drop blanks, drop duplicate
 * lines (first occurrence wins) while keeping the typed order.
 */
export function ruleEntryLines(text: string): string[] {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    entries.push(line);
  }
  return entries;
}

export interface RuleEntryStats {
  /** Non-empty lines the user typed (before de-duplication). */
  lines: number;
  /** Entries that will actually be sent. */
  entries: number;
}

/** Live counter under the textarea. */
export function ruleEntryStats(text: string): RuleEntryStats {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  return { lines, entries: ruleEntryLines(text).length };
}

/** `N 条规则` — shared by the section rows and the editor counter. */
export function ruleEntryCountLabel(count: number): string {
  return `${formatCount(count)} 条规则`;
}

/** Draft held by the editor form (the textarea stays one string until submit). */
export interface CustomRulesetDraft {
  name: string;
  category: RuleCategory;
  entriesText: string;
}

export function emptyCustomRulesetDraft(): CustomRulesetDraft {
  return { name: '', category: CUSTOM_DEFAULT_CATEGORY, entriesText: '' };
}

/** Prefill for editing: existing metadata + one entry per line. */
export function customRulesetDraftFrom(
  set: RuleSetMeta,
  entries: readonly string[],
): CustomRulesetDraft {
  return { name: set.name, category: set.category, entriesText: entries.join('\n') };
}

export interface CustomRulesetFieldErrors {
  name?: string;
  entries?: string;
}

/**
 * Client-side checks. The server validates again and its Chinese message wins (shown in
 * the dialog), so these only cover what the dialog can decide on its own.
 */
export function validateCustomRulesetDraft(draft: CustomRulesetDraft): CustomRulesetFieldErrors {
  const errors: CustomRulesetFieldErrors = {};
  if (!draft.name.trim()) errors.name = '请填写规则集名称';
  if (ruleEntryLines(draft.entriesText).length === 0) errors.entries = '请至少填写一条规则，每行一条';
  return errors;
}

export function hasCustomRulesetErrors(errors: CustomRulesetFieldErrors): boolean {
  return errors.name !== undefined || errors.entries !== undefined;
}

/** Body of `POST /api/catalog/custom`. */
export function buildCustomRulesetCreateInput(
  draft: CustomRulesetDraft,
): CreateCustomRulesetInput {
  return {
    name: draft.name.trim(),
    category: draft.category,
    entries: ruleEntryLines(draft.entriesText),
  };
}

/**
 * Body of `PUT /api/catalog/custom/:key`. Every field is optional on the wire, but the
 * editor always sends the whole form so a cleared category or entry list reaches the
 * server instead of silently keeping the old value.
 */
export function buildCustomRulesetUpdateInput(
  draft: CustomRulesetDraft,
): UpdateCustomRulesetInput {
  return buildCustomRulesetCreateInput(draft);
}

export interface CustomCategoryOption {
  value: RuleCategory;
  label: string;
}

/** Category choices of the editor select, in catalog order. */
export function customCategoryOptions(): CustomCategoryOption[] {
  return CATEGORY_ORDER.map((key) => ({ value: key, label: CATEGORY_LABELS[key] }));
}

/** Wording of the second-step delete confirmation (the page owns the dialog itself). */
export interface CustomRulesetDeletePrompt {
  title: string;
  message: string;
  hint: string;
  confirmLabel: string;
  danger: boolean;
}

/**
 * Deleting a custom ruleset cannot be undone and the groups that reference it lose those
 * rules, so the page always asks once more with this text.
 */
export function customRulesetDeletePrompt(set: RuleSetMeta): CustomRulesetDeletePrompt {
  return {
    title: '删除自定义规则集',
    message: `确定删除自定义规则集「${set.name}」吗？`,
    hint: '删除后无法恢复；已引用它的应用组会失去这部分规则。',
    confirmLabel: '删除',
    danger: true,
  };
}
