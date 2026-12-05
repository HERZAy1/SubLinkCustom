/**
 * Rule assembly tests: ordering, IP filtering, dedupe, conflict reporting and the
 * rule → proxy-group target mapping.
 */
import { describe, expect, it } from 'vitest';
import { CORE_GROUP_NAMES, DEFAULT_OPTIONS } from '../../src/shared/constants';
import { selectGroupName } from '../../src/shared/groups';
import type { ProfileGroup, RuleSetMeta } from '../../src/shared/types';
import { buildRules, catalogViewFromMap, collectUsedKeys, findBaseKeys, type CatalogView } from '../../src/server/render/rules';
import { appMeta, baseMeta, makeProfile } from './fixtures';

const SETS: RuleSetMeta[] = [...baseMeta(), ...appMeta()];

function catalogView(sets: RuleSetMeta[] = SETS): CatalogView {
  const map = new Map(sets.map((meta) => [meta.key, meta]));
  return { list: () => [...map.values()], get: (key) => map.get(key) };
}

function group(partial: Partial<ProfileGroup> & Pick<ProfileGroup, 'id' | 'name' | 'rulesetKeys'>): ProfileGroup {
  return {
    target: 'main',
    enabled: true,
    order: 10,
    includeIp: false,
    ...partial,
  };
}

/** The map the renderer hands over: group id → the emitted App-group name. */
function targetsFor(groups: ProfileGroup[]): Map<string, string> {
  return new Map(groups.map((item) => [item.id, selectGroupName(item.name)]));
}

function build(groups: ProfileGroup[], options: Partial<typeof DEFAULT_OPTIONS> = {}) {
  const profile = makeProfile({ groups, options: { ...DEFAULT_OPTIONS, ...options } });
  return buildRules({
    profile,
    catalog: catalogViewFromMap(new Map(SETS.map((meta) => [meta.key, meta]))),
    groupTargets: targetsFor(groups),
  });
}

describe('findBaseKeys', () => {
  it('locates private / ads / cn cidr sets', () => {
    expect(findBaseKeys(SETS)).toEqual({
      private: 'loyalsoldier/private',
      ads: 'loyalsoldier/reject',
      cnIp: 'loyalsoldier/cncidr',
    });
  });
});

describe('buildRules ordering', () => {
  const groups = [
    group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], order: 10 }),
    group({ id: 'g-tg', name: 'Telegram', rulesetKeys: ['blackmatrix7/Telegram'], order: 20 }),
    group({ id: 'g-nf', name: 'Netflix', rulesetKeys: ['blackmatrix7/Netflix'], order: 30 }),
  ];
  const output = build(groups);

  it('emits private → ads → groups → cncidr in order, without a GEOIP rule', () => {
    expect(output.rules.map((rule) => rule.line)).toEqual([
      'RULE-SET,private,DIRECT',
      'RULE-SET,reject,REJECT',
      'RULE-SET,youtube,📺 YouTube',
      'RULE-SET,telegram,Telegram',
      'RULE-SET,cncidr,DIRECT',
    ]);
    // GEOIP needs geoip.metadb; the CN-IP ruleset replaces it and keeps a fallback.
    expect(output.fallbacks.get('cncidr')).toBe('GEOIP,CN,DIRECT,no-resolve');
  });

  it('points every App-group rule at its planned select group', () => {
    expect(output.rules.find((rule) => rule.groupId === 'g-yt')?.line).toBe(
      'RULE-SET,youtube,📺 YouTube',
    );
    // The display name stays the App group name, unaffected by the policy name.
    expect(output.rules.find((rule) => rule.groupId === 'g-yt')?.groupName).toBe('📺 YouTube');
  });

  it(`falls back to ${CORE_GROUP_NAMES.main} when a group has no planned target`, () => {
    const profile = makeProfile({ groups });
    const untargeted = buildRules({
      profile,
      catalog: catalogViewFromMap(new Map(SETS.map((meta) => [meta.key, meta]))),
      groupTargets: new Map(),
    });
    expect(untargeted.rules.map((rule) => rule.line)).toContain(
      `RULE-SET,youtube,${CORE_GROUP_NAMES.main}`,
    );
    expect(untargeted.rules.map((rule) => rule.line)).toContain(
      `RULE-SET,telegram,${CORE_GROUP_NAMES.main}`,
    );
  });

  it('falls back to GEOIP when the catalog has no CN-IP ruleset', () => {
    const noCn = buildRules({
      profile: makeProfile({ groups: [] }),
      catalog: catalogViewFromMap(new Map(appMeta().map((meta) => [meta.key, meta]))),
      groupTargets: new Map(),
    });
    expect(noCn.rules.map((rule) => rule.line)).toContain('GEOIP,CN,DIRECT,no-resolve');
  });

  it('skips ip-only rulesets unless the group opts into IP', () => {
    expect(output.warnings.some((warning) => warning.includes('blackmatrix7/Netflix'))).toBe(true);
    expect([...output.providers.values()]).not.toContain('blackmatrix7/Netflix');
  });

  it('maps providers to catalog keys with stable slugs', () => {
    expect(output.providers.get('youtube')).toBe('blackmatrix7/YouTube');
    expect(output.providers.get('telegram')).toBe('blackmatrix7/Telegram');
    expect(output.providers.get('private')).toBe('loyalsoldier/private');
    expect(output.providers.get('reject')).toBe('loyalsoldier/reject');
    expect(output.providers.get('cncidr')).toBe('loyalsoldier/cncidr');
  });

  it('counts rules per group', () => {
    expect(output.perGroup.get('g-yt')).toBe(1);
    expect(output.perGroup.get('g-tg')).toBe(1);
    expect(output.perGroup.get('g-nf')).toBeUndefined();
  });

  it('includes ip rules when includeIp is enabled', () => {
    const withIp = build([group({ id: 'g-nf', name: 'Netflix', rulesetKeys: ['blackmatrix7/Netflix'], includeIp: true })]);
    expect(withIp.rules.some((rule) => rule.line === 'RULE-SET,netflix,Netflix')).toBe(true);
    expect(withIp.providers.get('netflix')).toBe('blackmatrix7/Netflix');
  });

  it('drops cncidr when dropIp is set', () => {
    const dropped = build([], { dropIp: true });
    expect(dropped.rules.map((rule) => rule.line)).toEqual(['RULE-SET,private,DIRECT', 'RULE-SET,reject,REJECT']);
    expect(dropped.warnings.some((warning) => warning.includes('dropIp'))).toBe(true);
    expect(dropped.fallbacks.has('cncidr')).toBe(false);
  });

  it('honours adBlock=false', () => {
    const noAds = build([], { adBlock: false });
    expect(noAds.rules.some((rule) => rule.line.includes('REJECT'))).toBe(false);
  });
});

describe('dedupe and conflicts', () => {
  const groups = [
    group({ id: 'a', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], order: 1 }),
    group({ id: 'b', name: '流媒体', rulesetKeys: ['blackmatrix7/YouTube'], order: 2 }),
  ];

  it('reports a conflict when two groups reference the same ruleset', () => {
    const output = build(groups);
    expect(output.conflicts).toEqual([
      { type: 'RULE-SET', value: 'blackmatrix7/YouTube', groups: ['📺 YouTube', '流媒体'] },
    ]);
    expect(output.duplicatesRemoved).toBe(1);
    expect(output.rules.filter((rule) => rule.line === 'RULE-SET,youtube,📺 YouTube')).toHaveLength(1);
  });

  it('keeps both rules when dedupe is disabled', () => {
    const output = build(groups, { dedupe: false });
    expect(output.rules.some((rule) => rule.line === 'RULE-SET,youtube,📺 YouTube')).toBe(true);
    expect(output.duplicatesRemoved).toBe(0);
    expect(output.conflicts).toHaveLength(1);
  });

  it('counts duplicates inside one group as duplicates only', () => {
    const output = build([group({ id: 'a', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube', 'blackmatrix7/YouTube'] })]);
    expect(output.duplicatesRemoved).toBe(1);
    expect(output.conflicts).toHaveLength(0);
    expect(output.rules.filter((rule) => rule.line.startsWith('RULE-SET,youtube'))).toHaveLength(1);
  });

  it('gives colliding group slugs unique provider names', () => {
    const output = build([
      group({ id: 'a', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], order: 1 }),
      group({ id: 'b', name: 'youtube', rulesetKeys: ['blackmatrix7/Telegram'], order: 2 }),
    ]);
    const names = [...output.providers.keys()];
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain('youtube');
    expect(names).toContain('youtube-2');
  });
});

describe('custom rules', () => {
  it('keeps valid custom rules and warns about invalid ones', () => {
    const output = build([], {
      customRules: [
        `DOMAIN-SUFFIX,example.com,${CORE_GROUP_NAMES.main}`,
        'BOGUS-TYPE,value,DIRECT',
        `MATCH,${CORE_GROUP_NAMES.main}`,
        'DOMAIN-SUFFIX',
      ],
    });
    const custom = output.rules.filter((rule) => rule.origin === 'custom');
    expect(custom.map((rule) => rule.line)).toEqual([
      `DOMAIN-SUFFIX,example.com,${CORE_GROUP_NAMES.main}`,
    ]);
    expect(output.warnings.some((warning) => warning.includes('BOGUS-TYPE'))).toBe(true);
    expect(output.warnings.some((warning) => warning.includes('MATCH'))).toBe(true);
  });

  it('places custom rules before every group rule', () => {
    const output = build([group({ id: 'a', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'] })], {
      customRules: ['DOMAIN,special.example.com,DIRECT'],
    });
    const lines = output.rules.map((rule) => rule.line);
    expect(lines.indexOf('DOMAIN,special.example.com,DIRECT')).toBeLessThan(
      lines.indexOf('RULE-SET,youtube,📺 YouTube'),
    );
  });
});

describe('catalog gaps', () => {
  it('warns about unknown ruleset keys instead of failing', () => {
    const output = build([group({ id: 'a', name: 'Unknown', rulesetKeys: ['missing/Key'] })]);
    expect(output.warnings.some((warning) => warning.includes('missing/Key'))).toBe(true);
    expect(output.rules.some((rule) => rule.line.includes('missing/Key'))).toBe(false);
  });

  it('collects only keys the profile actually references', () => {
    const profile = makeProfile({
      groups: [group({ id: 'a', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube', 'missing/Key'] })],
    });
    const used = collectUsedKeys(profile, catalogView());
    expect([...used].sort()).toEqual(
      ['blackmatrix7/YouTube', 'loyalsoldier/cncidr', 'loyalsoldier/private', 'loyalsoldier/reject'].sort(),
    );
  });
});
