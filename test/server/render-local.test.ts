/**
 * `local` mode: nodes are embedded in the subscription and rules are answered by the
 * client's own geo databases. Only lists without a local code stay remote, and the
 * document must still be internally consistent (no dangling group / rule target).
 */
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { builtinLocalSet } from '../../src/shared/builtin-sets';
import { builtinSetMeta, builtinSetPayload } from '../../src/server/catalog/builtin';
import { CORE_GROUP_NAMES, DEFAULT_OPTIONS } from '../../src/shared/constants';
import { appGroupName } from '../../src/shared/groups';
import type {
  ProfileGroup,
  ProfileOptions,
  ProxyNode,
  RenderInput,
  RulePayload,
  RuleSetMeta,
} from '../../src/shared/types';
import { renderProfile } from '../../src/server/render/profile';
import { payloadKeysToEmbed } from '../../src/server/routes/helpers';
import { createFakeCatalog, makeProfile, payloadFor, ruleSetMeta } from './fixtures';

const NODES: ProxyNode[] = [
  { name: '香港01', type: 'ss', server: '1.1.1.1', port: 8388, cipher: 'aes-128-gcm', password: 'x' },
  { name: '日本01', type: 'trojan', server: '2.2.2.2', port: 443, password: 'y', sni: 'jp.example.com' },
];

const YOUTUBE = ruleSetMeta({
  key: 'blackmatrix7/YouTube',
  name: 'YouTube',
  category: 'streaming',
  delivery: 'yaml-classical',
  kind: 'classical',
  entryCount: 183,
  bytes: 5728,
});
const TEAMS = ruleSetMeta({
  key: 'blackmatrix7/Teams',
  name: 'Microsoft Teams',
  category: 'office',
  delivery: 'yaml-classical',
  kind: 'classical',
  entryCount: 4,
  bytes: 160,
});
const ADS = ruleSetMeta({
  key: 'meta-rules/geosite-category-ads-all',
  name: '广告拦截全量',
  source: 'meta-rules',
  category: 'base',
  upstreamPath: 'geo/geosite/category-ads-all.mrs',
  delivery: 'mrs',
  behavior: 'domain',
  kind: 'domain',
});
const PPIVATE = ruleSetMeta({
  key: 'loyalsoldier/private',
  name: 'private',
  source: 'loyalsoldier',
  category: 'base',
  delivery: 'yaml-domain',
  kind: 'domain',
  bytes: 3279,
});
const CNIP = ruleSetMeta({
  key: 'loyalsoldier/cncidr',
  name: '中国 IP',
  source: 'loyalsoldier',
  category: 'base',
  delivery: 'yaml-ipcidr',
  kind: 'ipcidr',
  behavior: 'ipcidr',
  entryCount: 9665,
  bytes: 37527,
});
/** 204k domains: no local equivalent, so it must stay a rule-provider. */
const BIG_REJECT = ruleSetMeta({
  key: 'loyalsoldier/reject',
  name: '广告与追踪拦截',
  source: 'loyalsoldier',
  delivery: 'yaml-domain',
  kind: 'domain',
  entryCount: 203_998,
  bytes: 5_500_000,
});

/** The overseas halves of a vendor split: the whole set, minus what the CN half took. */
const MICROSOFT = ruleSetMeta({
  key: 'blackmatrix7/Microsoft',
  name: 'Microsoft',
  category: 'cloud',
  delivery: 'yaml-classical',
  kind: 'classical',
  entryCount: 763,
  bytes: 24_000,
});
const APPLE = ruleSetMeta({
  key: 'blackmatrix7/Apple',
  name: 'Apple',
  delivery: 'yaml-classical',
  kind: 'classical',
  entryCount: 1668,
  bytes: 55_000,
});

/** Catalog metadata of one built-in set (`builtin/*`): a real payload, no upstream. */
function builtinMeta(key: string): RuleSetMeta {
  const set = builtinLocalSet(key);
  if (!set) throw new Error(`unknown built-in set: ${key}`);
  return builtinSetMeta(set);
}

/** The synthesized payload of one built-in set, i.e. what the server serves for it. */
function builtinPayload(key: string): RulePayload {
  const set = builtinLocalSet(key);
  if (!set) throw new Error(`unknown built-in set: ${key}`);
  return builtinSetPayload(set);
}

const MS_CN = builtinMeta('builtin/microsoft-cn');
const APPLE_CN = builtinMeta('builtin/apple-cn');
const MS_CN_PAYLOAD = builtinPayload('builtin/microsoft-cn');
const APPLE_CN_PAYLOAD = builtinPayload('builtin/apple-cn');

const SETS: RuleSetMeta[] = [PPIVATE, ADS, CNIP, YOUTUBE, TEAMS, BIG_REJECT, MICROSOFT, APPLE, MS_CN, APPLE_CN];
const CATALOG = new Map(SETS.map((meta) => [meta.key, meta]));

const GROUPS: ProfileGroup[] = [
  group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], order: 10 }),
  group({ id: 'g-ads', name: '广告拦截', rulesetKeys: ['loyalsoldier/reject'], target: 'reject', order: 20 }),
  group({ id: 'g-teams', name: 'Teams', rulesetKeys: ['blackmatrix7/Teams'], order: 30 }),
];

function group(
  partial: Partial<ProfileGroup> & Pick<ProfileGroup, 'id' | 'name' | 'rulesetKeys'>,
): ProfileGroup {
  return { target: 'main', enabled: true, order: 10, includeIp: false, ...partial };
}

interface Overrides {
  options?: Partial<ProfileOptions>;
  groups?: ProfileGroup[];
  payloads?: RulePayload[];
}

function makeInput(overrides: Overrides = {}): RenderInput {
  return {
    profile: makeProfile({
      subscriptionIds: ['sub_1'],
      groups: overrides.groups ?? GROUPS,
      options: { ...DEFAULT_OPTIONS, mode: 'local', ...(overrides.options ?? {}) },
    }),
    subscriptions: [{ id: 'sub_1', label: '机场A', proxies: NODES }],
    catalog: CATALOG,
    baseUrl: 'http://127.0.0.1:8080',
  };
}

interface Doc {
  proxies?: ProxyNode[];
  'proxy-providers'?: Record<string, unknown>;
  'proxy-groups'?: { name: string; proxies?: string[]; use?: string[] }[];
  'rule-providers'?: Record<string, { url?: string; format?: string; behavior?: string }>;
  'geodata-mode'?: boolean;
  rules?: string[];
}

function render(overrides: Overrides = {}): { body: string; doc: Doc; warnings: string[] } {
  const extras = overrides.payloads
    ? { payloads: new Map(overrides.payloads.map((payload) => [payload.key, payload])) }
    : {};
  const result = renderProfile(makeInput(overrides), extras);
  return { body: result.body, doc: parseYaml(result.body) as Doc, warnings: result.warnings };
}

function rulesOf(doc: Doc): string[] {
  return doc.rules ?? [];
}

describe('local mode', () => {
  it('embeds the node list instead of pointing at proxy-providers', () => {
    // The url-test group is opt-in, so turn it on: it is the thing that proves the pool
    // is inline (no `use:`), which is what this test is about.
    const { doc } = render({ options: { autoGroup: true } });
    expect(doc.proxies?.map((node) => node.name)).toEqual(['机场A · 香港01', '机场A · 日本01']);
    expect(doc['proxy-providers']).toBeUndefined();
    // The pool must be reachable by name from the auto group, i.e. it is really inline.
    const auto = (doc['proxy-groups'] ?? []).find((entry) => entry.name === CORE_GROUP_NAMES.auto);
    expect(auto?.use).toBeUndefined();
    expect(auto?.proxies).toContain('机场A · 香港01');
  });

  it('answers mapped rulesets from the client geo database', () => {
    const { doc } = render();
    const rules = rulesOf(doc);
    expect(rules).toContain(`GEOSITE,youtube,${appGroupName('📺 YouTube')}`);
    expect(rules).toContain('GEOSITE,private,DIRECT');
    expect(rules).toContain('GEOSITE,category-ads-all,REJECT');
    // cncidr is replaced by the built-in GEOIP list, so no 37 KB provider download.
    expect(rules).toContain('GEOIP,CN,DIRECT');
    expect(doc['geodata-mode']).toBe(true);
  });

  it('never asks the server for a ruleset that has a local code', () => {
    const { doc } = render({ payloads: [payloadFor(TEAMS)] });
    const providers = doc['rule-providers'] ?? {};
    // Everything here is answered by the client: YouTube, Teams (inlined), the 204k ads
    // list (approximated by `category-ads-all`), private, and CN IP.
    expect(Object.keys(providers)).toEqual([]);
    expect(doc['rule-providers']).toBeUndefined();
  });

  it('maps the oversized reject list to the client database and warns about the approximation', () => {
    const { doc, warnings } = render();
    const rules = rulesOf(doc);
    // Teams has no payload here and no code, so it may still fall back to a provider;
    // the ads list must not.
    expect(rules.some((line) => line.startsWith('RULE-SET,reject'))).toBe(false);
    expect(rules.filter((line) => line === 'GEOSITE,category-ads-all,REJECT')).toHaveLength(1);
    const warning = warnings.find((line) => line.includes('loyalsoldier/reject'));
    expect(warning).toContain('GEOSITE,category-ads-all');
    expect(warning).toContain('203998');
  });

  it('embeds small lists that have no code (Teams)', () => {
    const { doc } = render({ payloads: [payloadFor(TEAMS)] });
    const rules = rulesOf(doc);
    expect(rules).toContain(`DOMAIN,example.org,${appGroupName('Teams')}`);
    expect(rules.some((line) => line.startsWith('RULE-SET,' + appGroupName('Teams')))).toBe(false);
    expect(Object.keys(doc['rule-providers'] ?? {})).not.toContain(appGroupName('Teams'));
  });

  it('falls back to a rule-provider when the small list is not synced yet', () => {
    const { doc, warnings } = render();
    const rules = rulesOf(doc);
    expect(rules.some((line) => line.startsWith('RULE-SET,'))).toBe(true);
    expect(warnings.some((line) => line.includes('没有本地库对应且未同步'))).toBe(true);
  });

  it('keeps every rule target resolvable', () => {
    const { doc } = render();
    const names = new Set((doc['proxy-groups'] ?? []).map((entry) => entry.name));
    names.add('DIRECT');
    names.add('REJECT');
    names.add('PASS');
    for (const node of doc.proxies ?? []) names.add(node.name);
    for (const line of rulesOf(doc)) {
      const parts = line.split(',').map((part) => part.trim());
      if (parts[0] === 'MATCH') {
        expect(names.has(parts[1] ?? '')).toBe(true);
        continue;
      }
      const tail = parts[parts.length - 1];
      const target = tail === 'no-resolve' ? parts[parts.length - 2] : tail;
      if (parts[0] === 'RULE-SET' || parts[0] === 'GEOSITE' || parts[0] === 'GEOIP') {
        expect(names.has(target ?? ''), `unresolved target in ${line}`).toBe(true);
      }
    }
  });

  it('collapses two rulesets that resolve to the same geo code', () => {
    const geositeYoutube = ruleSetMeta({
      key: 'meta-rules/geosite-youtube',
      name: 'YouTube（geosite）',
      source: 'meta-rules',
      category: 'streaming',
      upstreamPath: 'geo/geosite/youtube.mrs',
      delivery: 'mrs',
      behavior: 'domain',
      kind: 'domain',
    });
    const groups = [
      group({
        id: 'g-yt',
        name: '📺 YouTube',
        rulesetKeys: ['blackmatrix7/YouTube', 'meta-rules/geosite-youtube'],
      }),
    ];
    const extras = {
      payloads: new Map<string, RulePayload>(),
    };
    const result = renderProfile(
      {
        profile: makeProfile({
          subscriptionIds: ['sub_1'],
          groups,
          options: { ...DEFAULT_OPTIONS, mode: 'local' },
        }),
        subscriptions: [{ id: 'sub_1', label: '机场A', proxies: NODES }],
        catalog: new Map([
          ...CATALOG,
          [geositeYoutube.key, geositeYoutube],
        ]),
        baseUrl: 'http://127.0.0.1:8080',
      },
      extras,
    );
    const doc = parseYaml(result.body) as Doc;
    const matches = rulesOf(doc).filter((line) => line === `GEOSITE,youtube,${appGroupName('📺 YouTube')}`);
    expect(matches).toHaveLength(1);
  });

  it('does not crash on a 200k-line list in inline mode (spread overflow)', () => {
    const lines = Array.from({ length: 100_000 }, (_, index) => `  - "DOMAIN,h${index}.example.com"`);
    const huge = ruleSetMeta({
      key: 'loyalsoldier/reject',
      name: '广告与追踪拦截',
      source: 'loyalsoldier',
      delivery: 'yaml-classical',
      kind: 'classical',
      entryCount: 100_000,
      bytes: 4_000_000,
    });
    const body = `payload:\n${lines.join('\n')}\n`;
    const payload: RulePayload = {
      key: huge.key,
      delivery: huge.delivery,
      body,
      binary: false,
      entryCount: 100_000,
      sha: 'sha-huge',
      bytes: body.length,
      fetchedAt: new Date('2026-11-26T00:00:00Z').toISOString(),
    };
    const input: RenderInput = {
      profile: makeProfile({
        subscriptionIds: ['sub_1'],
        groups: [group({ id: 'g-big', name: '大列表', rulesetKeys: [huge.key] })],
        options: { ...DEFAULT_OPTIONS, mode: 'inline' },
      }),
      subscriptions: [{ id: 'sub_1', label: '机场A', proxies: NODES }],
      catalog: new Map([[huge.key, huge]]),
      baseUrl: 'http://127.0.0.1:8080',
    };
    const result = renderProfile(input, { payloads: new Map([[huge.key, payload]]) });
    expect(result.ruleCount).toBeGreaterThan(100_000);
  });
});

describe('vendor split (厂商拆分) with the built-in CN halves', () => {
  /** One group per half: the mainland list first, the whole vendor set after it. */
  const VENDOR_GROUPS: ProfileGroup[] = [
    group({ id: 'g-ms-cn', name: 'Microsoft 中国', rulesetKeys: ['builtin/microsoft-cn'], order: 10 }),
    group({ id: 'g-ms', name: 'Microsoft', rulesetKeys: ['blackmatrix7/Microsoft'], order: 20 }),
    group({ id: 'g-apple-cn', name: 'Apple 中国', rulesetKeys: ['builtin/apple-cn'], order: 30 }),
    group({ id: 'g-apple', name: 'Apple', rulesetKeys: ['blackmatrix7/Apple'], order: 40 }),
  ];

  /** Rules that land in one group, in document order. */
  function rulesOfGroup(rules: readonly string[], groupName: string): string[] {
    const suffix = `,${appGroupName(groupName)}`;
    return rules.filter((line) => line.endsWith(suffix));
  }

  it('expands the mainland suffixes before the whole set, for both vendors', () => {
    const { doc, warnings } = render({
      groups: VENDOR_GROUPS,
      payloads: [MS_CN_PAYLOAD, APPLE_CN_PAYLOAD],
    });
    const rules = rulesOf(doc);

    // 大陆半边是 104 / 60 条 `DOMAIN-SUFFIX`（`*.cn` 后缀记录），排在整份集合之前。
    const msCn = rulesOfGroup(rules, 'Microsoft 中国');
    expect(msCn).toHaveLength(104);
    expect(msCn[0]).toBe(`DOMAIN-SUFFIX,aadrm.cn,${appGroupName('Microsoft 中国')}`);
    expect(msCn).toContain(`DOMAIN-SUFFIX,microsoft.com.cn,${appGroupName('Microsoft 中国')}`);
    expect(msCn).toContain(`DOMAIN-SUFFIX,office.com.cn,${appGroupName('Microsoft 中国')}`);

    const appleCn = rulesOfGroup(rules, 'Apple 中国');
    expect(appleCn).toHaveLength(60);
    expect(appleCn).toContain(`DOMAIN-SUFFIX,icloud.com.cn,${appGroupName('Apple 中国')}`);

    const wholeMs = `GEOSITE,microsoft,${appGroupName('Microsoft')}`;
    const wholeApple = `GEOSITE,apple,${appGroupName('Apple')}`;
    expect(rules).toContain(wholeMs);
    expect(rules).toContain(wholeApple);
    // 顺序就是「先摘掉大陆，剩下的都算海外」：否定属性 `@!cn` mihomo 不认。
    expect(rules.indexOf(msCn.at(-1) ?? '')).toBeLessThan(rules.indexOf(wholeMs));
    expect(rules.indexOf(appleCn.at(-1) ?? '')).toBeLessThan(rules.indexOf(wholeApple));
    // local 模式不告警：两块内置集有真实载荷，不是「没有本地库对应」。
    expect(warnings).toEqual([]);
  });

  it('lets one group carry the built-in set mixed with the upstream key, in ruleset order', () => {
    const groups = [
      group({
        id: 'g-ms',
        name: 'Microsoft',
        rulesetKeys: ['builtin/microsoft-cn', 'blackmatrix7/Microsoft'],
      }),
    ];
    const { doc } = render({ groups, payloads: [MS_CN_PAYLOAD] });
    const target = appGroupName('Microsoft');
    const rules = rulesOf(doc);
    const suffixes = rules.filter((line) => line.startsWith('DOMAIN-SUFFIX,'));

    expect(suffixes).toHaveLength(104);
    expect(suffixes).toContain(`DOMAIN-SUFFIX,microsoft.com.cn,${target}`);
    expect(rules.indexOf(suffixes.at(-1) ?? '')).toBeLessThan(
      rules.indexOf(`GEOSITE,microsoft,${target}`),
    );
  });

  it('serves a real rule-provider in provider mode instead of warning', () => {
    const { doc, warnings } = render({ groups: VENDOR_GROUPS, options: { mode: 'provider' } });
    const providers = doc['rule-providers'] ?? {};
    const found = Object.entries(providers).find(([, entry]) =>
      entry.url?.endsWith('builtin/microsoft-cn'),
    );
    expect(found).toBeDefined();
    const [providerName, entry] = found ?? ['', {}];
    // 普通域名规则集：`behavior: domain` + `format: yaml`，指向我们自己的 /r/ 端点。
    expect(entry.format).toBe('yaml');
    expect(entry.behavior).toBe('domain');
    expect(rulesOf(doc)).toContain(`RULE-SET,${providerName},${appGroupName('Microsoft 中国')}`);
    // 不再有「本地内置…当前模式已跳过」这类告警。
    expect(warnings.some((line) => line.includes('builtin/'))).toBe(false);
  });

  it('expands the mainland suffixes in inline mode too', () => {
    const groups = [
      group({ id: 'g-ms-cn', name: 'Microsoft 中国', rulesetKeys: ['builtin/microsoft-cn'] }),
    ];
    const { doc, warnings } = render({
      groups,
      options: { mode: 'inline' },
      payloads: [MS_CN_PAYLOAD],
    });
    const rules = rulesOf(doc);
    expect(rules.filter((line) => line.startsWith('DOMAIN-SUFFIX,'))).toHaveLength(104);
    expect(rules).toContain(`DOMAIN-SUFFIX,microsoft.com.cn,${appGroupName('Microsoft 中国')}`);
    expect(doc['rule-providers']).toBeUndefined();
    expect(warnings.some((line) => line.includes('builtin/'))).toBe(false);
  });

  it('embeds the built-in CN lists in local mode, so the split needs no server', () => {
    // 内置集没有 geo 代号、正文只有 ~3 KB：`local` 模式必须把它整份展开进订阅，
    // 否则「大陆先、海外后」的减法会退回成一次 provider 拉取。
    const groups = [
      group({ id: 'g-ms-cn', name: 'Microsoft 中国', rulesetKeys: ['builtin/microsoft-cn'] }),
    ];
    const profileFor = (mode: ProfileOptions['mode']) =>
      makeProfile({
        subscriptionIds: ['sub_1'],
        groups,
        options: { ...DEFAULT_OPTIONS, mode },
      });
    const catalog = createFakeCatalog(SETS, { payloads: true });

    expect(payloadKeysToEmbed(profileFor('local'), catalog)).toEqual(['builtin/microsoft-cn']);
    // provider 模式一个都不内联：它把内置集当普通 rule-provider 交付。
    expect(payloadKeysToEmbed(profileFor('provider'), catalog)).toEqual([]);
  });
});

describe('provider mode stays the default', () => {
  it('still emits proxy-providers and rule-providers', () => {
    const { doc } = render({ options: { mode: 'provider' } });
    expect(doc['proxy-providers']).toBeDefined();
    expect(doc.proxies).toBeUndefined();
    const providers = doc['rule-providers'] ?? {};
    // YouTube, Teams and the CN CIDR list are all downloaded in this mode.
    expect(Object.keys(providers).length).toBeGreaterThanOrEqual(3);
    expect(doc['geodata-mode']).toBeUndefined();
  });
});
