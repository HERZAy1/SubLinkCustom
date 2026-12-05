/**
 * Web-side group helpers: the ad/block ruleset heuristic and the hint state used by the
 * catalog panel and the profile editor. Pure functions, so they run in the node test env.
 */
import { describe, expect, it } from 'vitest';
import { CORE_GROUP_NAMES, DEFAULT_REGIONS } from '../../src/shared/constants';
import { autoGroupName, selectGroupName } from '../../src/shared/groups';
import type { GroupTarget, ProfileGroup, RegionGroupConfig, RuleSetMeta } from '../../src/shared/types';
import {
  blockHintState,
  buildTargetOptions,
  coreTargetOptions,
  groupHasBlockRulesets,
  looksLikeBlockRuleset,
  targetLabel,
  withStoredTarget,
  type TargetOption,
  type TargetOptionInput,
  type TargetSubscription,
} from '../../src/web/lib/groups';

function set(partial: Pick<RuleSetMeta, 'key' | 'name'>): RuleSetMeta {
  return {
    source: 'blackmatrix7',
    category: 'other',
    upstreamPath: partial.key,
    delivery: 'yaml-domain',
    kind: 'domain',
    entryCount: 10,
    ...partial,
  };
}

const ADS_ALL = set({ key: 'meta-rules/geosite-category-ads-all', name: '广告拦截全量（geosite）' });
const REJECT = set({ key: 'loyalsoldier/reject', name: '广告与追踪拦截' });
const YOUTUBE = set({ key: 'blackmatrix7/YouTube', name: 'YouTube' });
const THREADS = set({ key: 'blackmatrix7/Threads', name: 'Threads' });
const SETS = [ADS_ALL, REJECT, YOUTUBE, THREADS];

describe('coreTargetOptions', () => {
  it('offers exactly 跟随全局 / 直连 / 阻断', () => {
    const options = coreTargetOptions();
    expect(options.map((option) => option.value)).toEqual(['main', 'direct', 'reject']);
    expect(options.map((option) => option.label)).toEqual([
      CORE_GROUP_NAMES.main,
      'DIRECT',
      'REJECT（阻断）',
    ]);
  });

  it('no longer offers the global auto group nor a group link', () => {
    const labels = coreTargetOptions().map((option) => option.label);
    expect(labels).not.toContain(CORE_GROUP_NAMES.auto);
    expect(labels.some((label) => label.startsWith('🔗'))).toBe(false);
    // The legacy `auto` / `group:<id>` values are no longer in the picker at all.
    expect(coreTargetOptions().map((option) => option.value)).not.toContain('auto');
  });

  it('labels the main target after the rename', () => {
    expect(coreTargetOptions()[0]?.label).toBe('Proxies');
    expect(CORE_GROUP_NAMES.main).toBe('Proxies');
  });
});

describe('buildTargetOptions', () => {
  const REGIONS: RegionGroupConfig[] = [
    { key: 'hk', name: '🇭🇰 香港', filter: 'HK', enabled: true },
    { key: 'jp', name: '🇯🇵 日本', filter: 'JP', enabled: false },
  ];
  const KITTY: TargetSubscription = { id: 'sub-kitty', label: '机场A', proxyCount: 12 };
  const FLOWER: TargetSubscription = { id: 'sub-flower', label: 'Flower', proxyCount: 3 };
  const input = (subscriptions: TargetSubscription[] = [KITTY]): TargetOptionInput => ({
    regions: REGIONS,
    subscriptions,
  });

  it('lists main, direct, reject, regions, then one select+auto pair per subscription', () => {
    // Fixed order: the core three, the regions, then every subscription pair
    // (select first, its Auto sibling second) in `subscriptionIds` order.
    expect(buildTargetOptions(input([KITTY, FLOWER])).map((option) => option.value)).toEqual([
      'main',
      'direct',
      'reject',
      'region:hk',
      'region:jp',
      `sub:${KITTY.id}`,
      `subauto:${KITTY.id}`,
      `sub:${FLOWER.id}`,
      `subauto:${FLOWER.id}`,
    ]);
  });

  it('labels the pairs with the generated group names', () => {
    const options = buildTargetOptions(input([KITTY]));
    expect(options.map((option) => option.label)).toEqual([
      'Proxies',
      'DIRECT',
      'REJECT（阻断）',
      '🇭🇰 香港',
      '🇯🇵 日本（未启用）',
      '机场A',
      '机场A Auto',
    ]);
    // The labels must be exactly what the renderer emits for the pair.
    expect(options[5]?.label).toBe(selectGroupName('机场A'));
    expect(options[6]?.label).toBe(autoGroupName('机场A'));
    expect(options[6]?.label).toBe('机场A Auto');
  });

  it('suffixes （无节点）on a subscription without nodes', () => {
    const options = buildTargetOptions(input([{ ...FLOWER, proxyCount: 0 }]));
    expect(options.slice(-2).map((option) => option.label)).toEqual([
      'Flower（无节点）',
      'Flower Auto（无节点）',
    ]);
  });

  it('keeps a disabled region listed so a stored target never blanks', () => {
    const options = buildTargetOptions(input());
    expect(options.map((option) => option.value)).toContain('region:jp');
    expect(options.map((option) => option.value)).not.toContain('region:tw');
  });

  it('offers no group links even when App groups exist', () => {
    const options = buildTargetOptions(input());
    expect(options.some((option) => option.value.startsWith('group:'))).toBe(false);
  });

  it('builds the full list of a 2-subscription profile with the default regions', () => {
    const options = buildTargetOptions({ regions: DEFAULT_REGIONS, subscriptions: [KITTY, FLOWER] });
    expect(options.map((option) => `${option.value} → ${option.label}`)).toEqual([
      'main → Proxies',
      'direct → DIRECT',
      'reject → REJECT（阻断）',
      'region:hk → 🇭🇰 香港',
      'region:tw → 🇨🇳 台湾',
      'region:jp → 🇯🇵 日本',
      'region:sg → 🇸🇬 新加坡',
      'region:us → 🇺🇸 美国',
      'region:kr → 🇰🇷 韩国（未启用）',
      `sub:${KITTY.id} → 机场A`,
      `subauto:${KITTY.id} → 机场A Auto`,
      `sub:${FLOWER.id} → Flower`,
      `subauto:${FLOWER.id} → Flower Auto`,
    ]);
  });
});

describe('withStoredTarget', () => {
  const OPTIONS: TargetOption[] = [
    { value: 'main', label: 'Proxies' },
    { value: 'direct', label: 'DIRECT' },
  ];

  it('returns the list untouched when the target is still offered', () => {
    expect(withStoredTarget(OPTIONS, 'direct', 'DIRECT').map((option) => option.value)).toEqual([
      'main',
      'direct',
    ]);
    expect(withStoredTarget(OPTIONS, 'direct', 'DIRECT')).toEqual(OPTIONS);
  });

  it('prepends a legacy value as 「当前值」 so the select never renders blank', () => {
    const options = withStoredTarget(OPTIONS, 'group:g-1', '🔗 YouTube');
    expect(options[0]).toEqual({ value: 'group:g-1', label: '🔗 YouTube（当前值）' });
    expect(options.map((option) => option.value)).toEqual(['group:g-1', 'main', 'direct']);
  });

  it('works for the legacy global auto target too', () => {
    const options = withStoredTarget(OPTIONS, 'auto', '♻️ 自动选择（未启用，实际走 Proxies）');
    expect(options[0]?.value).toBe('auto');
    expect(options[0]?.label).toContain('（当前值）');
  });

  it('does not mutate the input list', () => {
    const before = [...OPTIONS];
    withStoredTarget(OPTIONS, 'auto', 'x');
    expect(OPTIONS).toEqual(before);
  });
});

describe('targetLabel', () => {
  const GROUPS: ProfileGroup[] = [
    {
      id: 'g-1',
      name: 'YouTube',
      rulesetKeys: [],
      target: 'main',
      enabled: true,
      order: 10,
      includeIp: false,
    },
  ];
  const REGIONS: RegionGroupConfig[] = [{ key: 'hk', name: '🇭🇰 香港', filter: 'HK', enabled: true }];
  const KITTY: TargetSubscription = { id: 'sub-kitty', label: '机场A', proxyCount: 12 };
  const label = (target: GroupTarget, subscriptions: TargetSubscription[] = [KITTY]): string =>
    targetLabel(target, { groups: GROUPS, regions: REGIONS, subscriptions });

  it('names the core and region targets', () => {
    expect(label('main')).toBe(CORE_GROUP_NAMES.main);
    expect(label('direct')).toBe('DIRECT');
    expect(label('reject')).toBe('REJECT（阻断）');
    expect(label('region:hk')).toBe('🇭🇰 香港');
    expect(label('region:tw')).toBe('地区组 tw');
  });

  it('labels a subscription select / auto target with the generated name', () => {
    expect(label('sub:sub-kitty', [KITTY, { id: 'sub-flower', label: 'Flower', proxyCount: 0 }])).toBe(
      selectGroupName('机场A'),
    );
    expect(label('subauto:sub-kitty')).toBe('机场A Auto');
    expect(label('subauto:sub-kitty')).toBe(autoGroupName('机场A'));
    // No nodes → same 「（无节点）」 hint as the option list.
    expect(
      label('subauto:sub-flower', [{ id: 'sub-flower', label: 'Flower', proxyCount: 0 }]),
    ).toBe('Flower Auto（无节点）');
    // Deleted / not merged subscription: the value has no group behind it.
    expect(label('sub:sub-gone')).toBe('未知订阅');
  });

  it('keeps the legacy auto and group-link wording', () => {
    expect(label('auto')).toContain('未启用');
    expect(label('auto')).toBe(`${CORE_GROUP_NAMES.auto}（未启用，实际走 ${CORE_GROUP_NAMES.main}）`);
    expect(label('group:g-1')).toBe('🔗 YouTube');
    expect(label('group:g-missing')).toBe('未知分组');
  });
});

describe('looksLikeBlockRuleset', () => {
  it('matches the catalog ad/tracker lists', () => {
    expect(looksLikeBlockRuleset(ADS_ALL)).toBe(true);
    expect(looksLikeBlockRuleset(REJECT)).toBe(true);
  });

  it('does not match names that merely contain the letters "ads"', () => {
    expect(looksLikeBlockRuleset(THREADS)).toBe(false);
    expect(looksLikeBlockRuleset(YOUTUBE)).toBe(false);
  });
});

describe('groupHasBlockRulesets', () => {
  it('detects one block ruleset among normal ones', () => {
    expect(groupHasBlockRulesets([REJECT.key, YOUTUBE.key], SETS)).toBe(true);
    expect(groupHasBlockRulesets([YOUTUBE.key, THREADS.key], SETS)).toBe(false);
    expect(groupHasBlockRulesets([], SETS)).toBe(false);
  });
});

describe('blockHintState', () => {
  const group = (keys: string[], target: 'main' | 'reject' | 'direct' = 'main', enabled = true) => ({
    rulesetKeys: keys,
    target,
    enabled,
  });

  it('nags when a block ruleset is not covered by the base ads layer', () => {
    expect(
      blockHintState(group([REJECT.key, YOUTUBE.key]), SETS, { adsKey: ADS_ALL.key, adBlock: true }),
    ).toBe('uncovered');
  });

  it('stays quiet when the base ad layer already rejects the same ruleset', () => {
    expect(
      blockHintState(group([ADS_ALL.key]), SETS, { adsKey: ADS_ALL.key, adBlock: true }),
    ).toBe('covered');
  });

  it('nags again when the global ad layer is off', () => {
    expect(
      blockHintState(group([ADS_ALL.key]), SETS, { adsKey: ADS_ALL.key, adBlock: false }),
    ).toBe('uncovered');
  });

  it('is silent for groups that already reject, are disabled, or have no block rulesets', () => {
    expect(
      blockHintState(group([REJECT.key], 'reject'), SETS, { adsKey: ADS_ALL.key, adBlock: true }),
    ).toBe('none');
    expect(
      blockHintState(group([REJECT.key], 'main', false), SETS, { adsKey: ADS_ALL.key, adBlock: true }),
    ).toBe('none');
    expect(
      blockHintState(group([YOUTUBE.key, THREADS.key]), SETS, { adsKey: ADS_ALL.key, adBlock: true }),
    ).toBe('none');
  });

  it('treats an unknown base ads key as not covering anything', () => {
    expect(blockHintState(group([ADS_ALL.key]), SETS, { adBlock: true })).toBe('uncovered');
  });
});
