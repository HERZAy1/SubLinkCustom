/**
 * Custom-ruleset helpers: which catalog entries count as user-authored, how the textarea
 * becomes `entries`, and which payload the editor sends. The rules library now lists these
 * sets in the normal ruleset grid (no separate block), so `customRuleSets` only backs the
 * "most recently edited first" ordering and stays covered here.
 * Pure functions, so they run in the node test env like the other web tests.
 */
import { describe, expect, it } from 'vitest';
import type { RuleSetMeta } from '../../src/shared/types';
import {
  CUSTOM_DEFAULT_CATEGORY,
  buildCustomRulesetCreateInput,
  buildCustomRulesetUpdateInput,
  customCategoryOptions,
  customRuleSetUpdatedAt,
  customRuleSets,
  customRulesetDeletePrompt,
  customRulesetDraftFrom,
  emptyCustomRulesetDraft,
  hasCustomRulesetErrors,
  isCustomRuleSet,
  ruleEntryCountLabel,
  ruleEntryLines,
  ruleEntryStats,
  validateCustomRulesetDraft,
} from '../../src/web/lib/customRulesets';
import { CATEGORY_LABELS, CATEGORY_ORDER } from '../../src/web/lib/labels';

function set(partial: Partial<RuleSetMeta> & Pick<RuleSetMeta, 'key'>): RuleSetMeta {
  return {
    name: partial.key,
    source: 'custom',
    category: 'ai',
    upstreamPath: `custom/${partial.key}.txt`,
    delivery: 'yaml-classical',
    kind: 'classical',
    entryCount: 2,
    fetchedAt: '2026-11-26T00:00:00.000Z',
    ...partial,
  };
}

const OLD = set({
  key: 'custom/old',
  name: '旧列表',
  fetchedAt: '2026-11-20T08:00:00.000Z',
  entryCount: 1,
});
const NEW = set({
  key: 'custom/new',
  name: '新列表',
  category: 'dev',
  fetchedAt: '2026-11-27T09:30:00.000Z',
  entryCount: 5,
});
const UPSTREAM = set({ key: 'blackmatrix7/YouTube', name: 'YouTube', source: 'blackmatrix7' });

describe('isCustomRuleSet', () => {
  it('matches only the user-authored source', () => {
    expect(isCustomRuleSet(NEW)).toBe(true);
    expect(isCustomRuleSet(UPSTREAM)).toBe(false);
  });
});

describe('customRuleSets', () => {
  it('lists only the custom entries, most recently edited first', () => {
    expect(customRuleSets([OLD, UPSTREAM, NEW])).toEqual([NEW, OLD]);
  });

  it('is empty when the catalog has no custom entries', () => {
    expect(customRuleSets([UPSTREAM])).toEqual([]);
    expect(customRuleSets([])).toEqual([]);
  });
});

describe('customRuleSetUpdatedAt', () => {
  it('uses the local write time, then the upstream timestamp', () => {
    expect(customRuleSetUpdatedAt(NEW)).toBe('2026-11-27T09:30:00.000Z');
    expect(
      customRuleSetUpdatedAt(
        set({ key: 'custom/upstream', fetchedAt: undefined, upstreamUpdatedAt: '2026-11-25' }),
      ),
    ).toBe('2026-11-25');
  });

  it('is undefined when the catalog knows no timestamp', () => {
    expect(customRuleSetUpdatedAt(set({ key: 'custom/none', fetchedAt: undefined }))).toBeUndefined();
  });
});

describe('ruleEntryLines', () => {
  it('trims lines, drops blanks and de-duplicates while keeping the typed order', () => {
    expect(
      ruleEntryLines(
        'DOMAIN-SUFFIX,x.ai\n\n  DOMAIN-KEYWORD,openai  \r\nDOMAIN-SUFFIX,x.ai\n   \nIP-CIDR,10.0.0.0/8,no-resolve',
      ),
    ).toEqual(['DOMAIN-SUFFIX,x.ai', 'DOMAIN-KEYWORD,openai', 'IP-CIDR,10.0.0.0/8,no-resolve']);
  });

  it('is empty for blank input', () => {
    expect(ruleEntryLines('')).toEqual([]);
    expect(ruleEntryLines('  \n\t\n')).toEqual([]);
  });
});

describe('ruleEntryStats', () => {
  it('counts typed lines and the de-duplicated entries the editor will send', () => {
    expect(ruleEntryStats('a\n\nb\na\n')).toEqual({ lines: 3, entries: 2 });
    expect(ruleEntryStats('')).toEqual({ lines: 0, entries: 0 });
  });
});

describe('editor draft and payloads', () => {
  const draft = {
    name: '  我的 AI  ',
    category: 'ai' as const,
    entriesText: 'DOMAIN-SUFFIX,x.ai\n\nDOMAIN-SUFFIX,x.ai\nDOMAIN-KEYWORD,openai',
  };

  it('starts a new draft on the default category', () => {
    expect(emptyCustomRulesetDraft()).toEqual({
      name: '',
      category: CUSTOM_DEFAULT_CATEGORY,
      entriesText: '',
    });
    expect(CUSTOM_DEFAULT_CATEGORY).toBe('ai');
  });

  it('prefills the edit draft from metadata plus one entry per line', () => {
    expect(customRulesetDraftFrom(NEW, ['DOMAIN-SUFFIX,x.ai', 'DOMAIN-KEYWORD,openai'])).toEqual({
      name: '新列表',
      category: 'dev',
      entriesText: 'DOMAIN-SUFFIX,x.ai\nDOMAIN-KEYWORD,openai',
    });
  });

  it('builds the POST body with a trimmed name and the parsed entries', () => {
    expect(buildCustomRulesetCreateInput(draft)).toEqual({
      name: '我的 AI',
      category: 'ai',
      entries: ['DOMAIN-SUFFIX,x.ai', 'DOMAIN-KEYWORD,openai'],
    });
  });

  it('builds the PUT body with the whole form so cleared fields reach the server', () => {
    expect(buildCustomRulesetUpdateInput({ ...draft, category: 'dev' })).toEqual({
      name: '我的 AI',
      category: 'dev',
      entries: ['DOMAIN-SUFFIX,x.ai', 'DOMAIN-KEYWORD,openai'],
    });
  });

  it('keeps the chosen category', () => {
    expect(buildCustomRulesetCreateInput({ ...draft, category: 'streaming' }).category).toBe(
      'streaming',
    );
  });
});

describe('validateCustomRulesetDraft', () => {
  it('requires a name and at least one rule line', () => {
    const errors = validateCustomRulesetDraft(emptyCustomRulesetDraft());
    expect(errors.name).toBe('请填写规则集名称');
    expect(errors.entries).toBe('请至少填写一条规则，每行一条');
    expect(hasCustomRulesetErrors(errors)).toBe(true);
  });

  it('rejects a whitespace-only name and blank lines only', () => {
    const errors = validateCustomRulesetDraft({
      name: '   ',
      category: 'ai',
      entriesText: '\n  \n',
    });
    expect(hasCustomRulesetErrors(errors)).toBe(true);
  });

  it('accepts a filled draft', () => {
    const errors = validateCustomRulesetDraft({
      name: '我的 AI',
      category: 'ai',
      entriesText: 'DOMAIN-SUFFIX,x.ai',
    });
    expect(errors).toEqual({});
    expect(hasCustomRulesetErrors(errors)).toBe(false);
  });
});

describe('labels and options', () => {
  it('labels a rule count for the list rows', () => {
    expect(ruleEntryCountLabel(3)).toBe('3 条规则');
    expect(ruleEntryCountLabel(0)).toBe('0 条规则');
  });

  it('offers every category in catalog order with the shared labels', () => {
    const options = customCategoryOptions();
    expect(options.map((option) => option.value)).toEqual([...CATEGORY_ORDER]);
    expect(options.map((option) => option.label)).toEqual(
      CATEGORY_ORDER.map((key) => CATEGORY_LABELS[key]),
    );
    expect(options.some((option) => option.value === CUSTOM_DEFAULT_CATEGORY)).toBe(true);
  });
});

describe('customRulesetDeletePrompt', () => {
  it('names the set, warns about the loss and asks for a destructive confirm', () => {
    const prompt = customRulesetDeletePrompt(NEW);
    expect(prompt.title).toBe('删除自定义规则集');
    expect(prompt.message).toContain('「新列表」');
    expect(prompt.message).toContain('删除');
    expect(prompt.hint).toContain('无法恢复');
    expect(prompt.hint).toContain('应用组');
    expect(prompt.confirmLabel).toBe('删除');
    expect(prompt.danger).toBe(true);
  });

  it('quotes the exact set being deleted', () => {
    expect(customRulesetDeletePrompt(OLD).message).toContain('「旧列表」');
    expect(customRulesetDeletePrompt(OLD).message).not.toContain('新列表');
  });
});
