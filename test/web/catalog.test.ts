/**
 * Rules-library display helpers: which rulesets count as "no rule count", and how the grid
 * and the picker hide them by default.
 */
import { describe, expect, it } from 'vitest';
import type { RuleSetMeta } from '../../src/shared/types';
import {
  BUILTIN_LOCAL_NOTE,
  builtinCountHint,
  countlessHint,
  countlessRuleSets,
  countIsUnknown,
  isBuiltinLocalRuleSet,
  isCountlessRuleSet,
  ruleCountLabel,
  visibleRuleSets,
} from '../../src/web/lib/catalog';

function set(partial: Partial<RuleSetMeta> & Pick<RuleSetMeta, 'key'>): RuleSetMeta {
  return {
    name: partial.key,
    source: 'blackmatrix7',
    category: 'other',
    upstreamPath: partial.key,
    delivery: 'yaml-domain',
    kind: 'domain',
    entryCount: 10,
    fetchedAt: '2026-11-26T00:00:00.000Z',
    ...partial,
  };
}

const COUNTED = set({ key: 'blackmatrix7/YouTube', name: 'YouTube', entryCount: 120 });
const MRS = set({
  key: 'meta-rules/geosite-youtube',
  name: 'YouTube（geosite 每日更新）',
  source: 'meta-rules',
  delivery: 'mrs',
  entryCount: 0,
  bytes: 1400,
});
const UNSYNCED = set({ key: 'blackmatrix7/Netflix', name: 'Netflix', fetchedAt: undefined, entryCount: 0 });
// First boot: a mrs set that has never been synced keeps `entryCount = 0` as well.
const MRS_UNSYNCED = set({
  key: 'meta-rules/geoip-cn',
  name: 'CN IP（geoip）',
  source: 'meta-rules',
  delivery: 'mrs',
  fetchedAt: undefined,
  entryCount: 0,
});
const EMPTY = set({ key: 'custom/empty', name: '空列表', entryCount: 0 });
const HIDDEN = set({ key: 'blackmatrix7/Hidden', name: 'Beta 列表', hidden: true });
/** Built-in set: never synced (`fetchedAt` stays empty by design), but the count is exact. */
const BUILTIN = set({
  key: 'builtin/microsoft-cn',
  name: 'Microsoft 中国',
  source: 'builtin',
  upstreamPath: '',
  entryCount: 104,
  fetchedAt: undefined,
});

const SETS = [COUNTED, MRS, MRS_UNSYNCED, UNSYNCED, EMPTY];

describe('isCountlessRuleSet', () => {
  it('flags synced rulesets that report no usable count (mrs binaries, empty lists)', () => {
    expect(isCountlessRuleSet(MRS)).toBe(true);
    expect(isCountlessRuleSet(EMPTY)).toBe(true);
  });

  it('leaves counted and unsynced rulesets visible', () => {
    expect(isCountlessRuleSet(COUNTED)).toBe(false);
    // Unsynced entries are actionable (「未同步」), so they must not be hidden — even when the
    // format is mrs and the count is still 0 on first boot.
    expect(isCountlessRuleSet(UNSYNCED)).toBe(false);
    expect(isCountlessRuleSet(MRS_UNSYNCED)).toBe(false);
  });
});

describe('ruleCountLabel', () => {
  it('names the five badge states the card and the picker share', () => {
    expect(ruleCountLabel(COUNTED)).toBe('120 条');
    expect(ruleCountLabel(MRS)).toBe('条目未知');
    expect(ruleCountLabel(MRS_UNSYNCED)).toBe('未同步');
    // Defensive only: the sync layer rejects empty text payloads, so this never reaches the UI.
    expect(ruleCountLabel(EMPTY)).toBe('0 条');
  });

  it('shows a built-in set with its exact count, never as「未同步」', () => {
    // 条数是精确的（表就在代码里），所以和已同步的规则集写法一致，没有「约」。
    expect(ruleCountLabel(BUILTIN)).toBe('104 条');
    expect(BUILTIN_LOCAL_NOTE).toBe('内置域名清单');
    expect(builtinCountHint(BUILTIN)).toContain('104 条');
    expect(builtinCountHint(BUILTIN)).toContain('GeoSite.dat');
    // 它没有上游、也不会被同步，所以既不是「未同步」也不是「条目未知」。
    expect(isCountlessRuleSet(BUILTIN)).toBe(false);
    expect(visibleRuleSets([BUILTIN], { showCountless: false }).map((item) => item.key)).toEqual([
      BUILTIN.key,
    ]);
    expect(isBuiltinLocalRuleSet(BUILTIN)).toBe(true);
    expect(isBuiltinLocalRuleSet(COUNTED)).toBe(false);
  });

  it('describes a curated built-in list by its own origin, not as a .cn snapshot', () => {
    // `builtin/muse` 是人工整理的厂商清单，不是 GeoSite.dat 的 `*.cn` 记录；卡片提示不能照抄
    // 大陆半边的措辞（否则会谎称数据来自 GeoSite.dat）。
    const muse = set({
      key: 'builtin/muse',
      name: 'Muse',
      source: 'builtin',
      category: 'ai',
      upstreamPath: '',
      entryCount: 5,
      fetchedAt: undefined,
    });
    const hint = builtinCountHint(muse);
    expect(hint).toContain('5 条');
    expect(hint).toContain('muse.ai');
    expect(hint).toContain('不参与同步');
    expect(hint).not.toContain('GeoSite.dat');
    expect(ruleCountLabel(muse)).toBe('5 条');
    expect(isBuiltinLocalRuleSet(muse)).toBe(true);
  });
});

describe('countlessHint', () => {
  it('explains the binary format and the size for mrs sets', () => {
    expect(countIsUnknown(MRS)).toBe(true);
    expect(countlessHint(MRS)).toContain('1 KB');
    expect(countlessHint(MRS)).toContain('mrs');
  });

  it('describes a plain list that normalized to nothing', () => {
    expect(countIsUnknown(EMPTY)).toBe(false);
    expect(countlessHint(EMPTY)).toContain('没有任何规则');
  });
});

describe('visibleRuleSets', () => {
  it('hides countless rulesets by default', () => {
    expect(visibleRuleSets(SETS, { showCountless: false }).map((item) => item.key)).toEqual([
      COUNTED.key,
      MRS_UNSYNCED.key,
      UNSYNCED.key,
    ]);
  });

  it('shows everything when the toggle is on', () => {
    expect(visibleRuleSets(SETS, { showCountless: true })).toHaveLength(SETS.length);
  });

  it('always keeps keys that are already selected (pickers)', () => {
    const keys = visibleRuleSets(SETS, { showCountless: false, keepKeys: [MRS.key] }).map(
      (item) => item.key,
    );
    expect(keys).toContain(MRS.key);
    expect(keys).not.toContain(EMPTY.key);
  });

  it('drops `hidden` catalog entries unless asked for them', () => {
    const withHidden = [...SETS, HIDDEN];
    expect(visibleRuleSets(withHidden, { showCountless: true }).map((item) => item.key)).not.toContain(
      HIDDEN.key,
    );
    expect(
      visibleRuleSets(withHidden, { showCountless: true, includeHidden: true }).map((item) => item.key),
    ).toContain(HIDDEN.key);
  });
});

describe('countlessRuleSets', () => {
  it('collects exactly the hidden slice', () => {
    expect(countlessRuleSets(SETS).map((item) => item.key)).toEqual([MRS.key, EMPTY.key]);
    expect(countlessRuleSets([COUNTED, UNSYNCED, MRS_UNSYNCED])).toEqual([]);
  });

  it('ignores `hidden` catalog entries so the toggle count matches what can be shown', () => {
    expect(countlessRuleSets([...SETS, { ...HIDDEN, entryCount: 0 }]).map((item) => item.key)).toEqual([
      MRS.key,
      EMPTY.key,
    ]);
  });
});
