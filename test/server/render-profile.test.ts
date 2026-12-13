/**
 * Profile renderer tests: the generated document must parse back as YAML, expose
 * the required headers/fields, produce the planned proxy groups, and — most
 * importantly — never reference a group name it did not emit (mihomo rejects such
 * a profile outright).
 */
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { CORE_GROUP_NAMES, DEFAULT_OPTIONS, DEFAULT_REGIONS } from '../../src/shared/constants';
import { appGroupName, autoGroupName, selectGroupName } from '../../src/shared/groups';
import type {
  GroupTarget,
  ProfileGroup,
  ProfileOptions,
  ProxyNode,
  RegionGroupConfig,
  RenderInput,
  RenderSubscription,
  RulePayload,
  RuleSetMeta,
} from '../../src/shared/types';
import { renderProfile, type RenderExtras } from '../../src/server/render/profile';
import { renderProviderDocument } from '../../src/server/render/provider';
import { appMeta, baseMeta, makeProfile, payloadFor, ruleSetMeta } from './fixtures';

const SETS: RuleSetMeta[] = [...baseMeta(), ...appMeta()];
const CATALOG = new Map(SETS.map((meta) => [meta.key, meta]));

const MAIN_NAME = CORE_GROUP_NAMES.main;
const AUTO_NAME = CORE_GROUP_NAMES.auto;
const FINAL_NAME = CORE_GROUP_NAMES.final;

const NODES: ProxyNode[] = [
  { name: '香港01', type: 'ss', server: '1.1.1.1', port: 8388, cipher: 'aes-128-gcm', password: 'x' },
  { name: '日本01', type: 'trojan', server: '2.2.2.2', port: 443, password: 'y', sni: 'jp.example.com' },
];
const SECOND_NODES: ProxyNode[] = [
  { name: '新加坡01', type: 'ss', server: '3.3.3.3', port: 8388, cipher: 'aes-128-gcm', password: 'z' },
];

/** Region groups the renderer emits for the default region list. */
const ENABLED_REGION_NAMES = DEFAULT_REGIONS.filter(
  (region) => region.enabled && region.filter !== '',
).map((region) => region.name);

function group(
  partial: Partial<ProfileGroup> & Pick<ProfileGroup, 'id' | 'name' | 'rulesetKeys'>,
): ProfileGroup {
  return { target: 'main', enabled: true, order: 10, includeIp: false, ...partial };
}

const GROUPS: ProfileGroup[] = [
  group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], order: 10 }),
  group({ id: 'g-tg', name: 'Telegram', rulesetKeys: ['blackmatrix7/Telegram'], order: 20 }),
];

function sub(id: string, label: string, proxies: ProxyNode[] = NODES): RenderSubscription {
  return { id, label, proxies };
}

const DEFAULT_SUBSCRIPTION: RenderSubscription = {
  ...sub('sub_1', '机场A'),
  hosts: { 'node.example.com': 'edge.example.net' },
  userinfo: { upload: 100, download: 200, total: 1000, expire: 1900000000 },
};

interface InputOverrides {
  groups?: ProfileGroup[];
  options?: Partial<ProfileOptions>;
  subscriptions?: RenderSubscription[];
  regions?: RegionGroupConfig[];
}

function makeInput(overrides: InputOverrides = {}): RenderInput {
  const groups = overrides.groups ?? GROUPS;
  const subscriptions = overrides.subscriptions ?? [DEFAULT_SUBSCRIPTION];
  const profile = makeProfile({
    subscriptionIds: subscriptions.map((item) => item.id),
    groups,
    options: { ...DEFAULT_OPTIONS, ...(overrides.options ?? {}) },
    ...(overrides.regions ? { regions: overrides.regions } : {}),
  });
  return {
    profile,
    subscriptions,
    catalog: CATALOG,
    baseUrl: 'http://127.0.0.1:8080',
  };
}

interface ParsedGroup {
  name: string;
  type: string;
  proxies?: string[];
  use?: string[];
  url?: string;
  interval?: number;
  tolerance?: number;
  filter?: string;
}

interface ParsedProfile {
  'mixed-port'?: number;
  mode?: string;
  ipv6?: boolean;
  dns?: Record<string, unknown>;
  hosts?: Record<string, string>;
  sniffer?: { sniff?: Record<string, { ports?: unknown[] }> };
  'proxy-providers'?: Record<string, { url?: string; interval?: number; override?: { udp?: boolean } }>;
  'proxy-groups'?: ParsedGroup[];
  'rule-providers'?: Record<string, { url?: string; behavior?: string; format?: string; type?: string }>;
  rules?: string[];
  proxies?: ProxyNode[];
}

interface Rendered {
  result: ReturnType<typeof renderProfile>;
  doc: ParsedProfile;
}

function render(input: RenderInput, extras?: RenderExtras): Rendered {
  const result = renderProfile(input, extras);
  const doc = parseYaml(result.body) as ParsedProfile;
  expect(doc).toBeTruthy();
  return { result, doc };
}

function groupNames(doc: ParsedProfile): string[] {
  return (doc['proxy-groups'] ?? []).map((entry) => entry.name);
}

function groupsByName(doc: ParsedProfile): Map<string, ParsedGroup> {
  return new Map((doc['proxy-groups'] ?? []).map((entry) => [entry.name, entry]));
}

function groupOf(doc: ParsedProfile, name: string): ParsedGroup {
  const found = groupsByName(doc).get(name);
  expect(found, `proxy-group ${name}`).toBeDefined();
  return found as ParsedGroup;
}

/* ------------------------- integrity invariant -------------------------- */

/**
 * mihomo rejects the whole document when a proxy group or a rule points at a name
 * that does not exist, so every emitted reference must resolve. Kept as a helper so
 * every render shape (thin/inline, with/without nodes) can be checked the same way.
 */
function assertPolicyIntegrity(doc: ParsedProfile): void {
  const groups = doc['proxy-groups'] ?? [];
  const names = groups.map((entry) => entry.name);
  expect(new Set(names).size, 'proxy-group names must be unique').toBe(names.length);

  const inlineNodes = new Set((doc.proxies ?? []).map((node) => node.name));
  const providerKeys = new Set(Object.keys(doc['proxy-providers'] ?? {}));
  const builtin = new Set(['DIRECT', 'REJECT', 'PASS']);
  const knownGroups = new Set(names);
  const resolves = (entry: string): boolean =>
    knownGroups.has(entry) || builtin.has(entry) || inlineNodes.has(entry) || providerKeys.has(entry);

  for (const entry of groups) {
    const members = [...(entry.proxies ?? []), ...(entry.use ?? [])];
    expect(members.length, `group ${entry.name} must not be empty`).toBeGreaterThan(0);
    for (const member of members) {
      expect(resolves(member), `group ${entry.name} references missing ${member}`).toBe(true);
    }
  }

  for (const line of doc.rules ?? []) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(',').map((part) => part.trim());
    const type = (parts[0] ?? '').toUpperCase();
    let target: string | undefined;
    if (type === 'MATCH') target = parts[1];
    else if (type === 'RULE-SET') target = parts[2];
    else {
      const last = parts[parts.length - 1];
      target = last?.toLowerCase() === 'no-resolve' ? parts[parts.length - 2] : last;
    }
    if (target === undefined || target === '') continue;
    expect(
      knownGroups.has(target) || builtin.has(target),
      `rule "${trimmed}" targets missing group ${target}`,
    ).toBe(true);
  }
}

/* ------------------------------ provider mode --------------------------- */

describe('renderProfile — provider mode', () => {
  const input = makeInput();
  const { result, doc } = render(input);

  it('emits the base template fields', () => {
    expect(doc['mixed-port']).toBe(7890);
    expect(doc.mode).toBe('rule');
    expect(doc.ipv6).toBe(false);
    expect((doc as Record<string, unknown>)['allow-lan']).toBe(false);
    expect((doc as Record<string, unknown>)['unified-delay']).toBe(true);
    expect((doc as Record<string, unknown>)['tcp-concurrent']).toBe(true);
    expect((doc as Record<string, unknown>)['find-process-mode']).toBe('strict');
    expect((doc as Record<string, unknown>)['external-controller']).toBe('127.0.0.1:9090');
    expect((doc as Record<string, unknown>).profile).toEqual({ 'store-selected': true, 'store-fake-ip': true });
  });

  it('uses direct IP nameservers for proxy-server-nameserver (never 127.0.0.1)', () => {
    const proxyNs = doc.dns?.['proxy-server-nameserver'] as string[];
    expect(proxyNs).toBeDefined();
    expect(proxyNs.some((server) => server.includes('127.0.0.1'))).toBe(false);
    expect(proxyNs.some((server) => server.includes('223.5.5.5'))).toBe(true);
    expect(doc.dns?.['enhanced-mode']).toBe('fake-ip');
    expect(doc.dns?.['fake-ip-range']).toBe('198.18.0.0/15');
  });

  it('routes DNS upstream connections through the rule list so the overseas DoH is reachable', () => {
    // Without respect-rules mihomo dials 1.1.1.1:443 / 8.8.8.8:443 directly, which never answers
    // on a CN line — the whole geolocation-!cn policy would then be dead weight.
    expect(doc.dns?.['respect-rules']).toBe(true);
    // respect-rules needs a bootstrap resolver for the node host names, otherwise chicken-and-egg.
    expect(doc.dns?.['proxy-server-nameserver']).toBeDefined();
  });

  it('resolves geolocation-!cn through overseas DoH and CN hosts through domestic DoH', () => {
    const policy = doc.dns?.['nameserver-policy'] as Record<string, string[]>;
    const overseas = ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'];
    const domestic = ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'];
    expect(policy).toBeDefined();
    expect(policy['geosite:geolocation-!cn']).toEqual(overseas);
    expect(policy['geosite:cn']).toEqual(domestic);
    // `geosite:cn` is curated, so bare `.cn` hosts need their own entry, and local names must
    // never be answered by an overseas resolver.
    expect(policy['+.cn']).toEqual(domestic);
    expect(policy['geosite:private']).toEqual(domestic);
    // Overseas entries are IP-form so that no bootstrap lookup is needed for them.
    for (const server of policy['geosite:geolocation-!cn']!) {
      expect(server).toMatch(/^https:\/\/\d+\.\d+\.\d+\.\d+\//);
    }
    // Unmatched hosts must not fall back to a CN resolver: that is the leak itself.
    expect(doc.dns?.nameserver).toEqual(overseas);
    expect(doc.dns?.['default-nameserver']).toEqual(['223.5.5.5', '119.29.29.29']);
  });

  it('merges subscription hosts into hosts and fake-ip-filter', () => {
    expect(doc.hosts?.['node.example.com']).toBe('edge.example.net');
    const filter = doc.dns?.['fake-ip-filter'] as string[];
    expect(filter).toContain('node.example.com');
  });

  it('keeps node-domain rewrites, drops legacy IP pins and reports them', () => {
    const { result, doc } = render(makeInput({
      subscriptions: [
        {
          ...sub('sub_1', '机场A', NODES),
          hosts: {
            // SNI rewrite for a node address — the only kind that still does something.
            'edge-a1.airport.example': 'edge-a3.airport.example',
            // Direct-era luggage: Google pinned to its mainland edge.
            'mtalk.google.com': '108.177.125.188',
            'services.googleapis.cn': '74.125.203.94',
          },
        },
      ],
    }));
    expect(doc.hosts).toEqual({ 'edge-a1.airport.example': 'edge-a3.airport.example' });
    const filter = doc.dns?.['fake-ip-filter'] as string[];
    expect(filter).toContain('edge-a1.airport.example');
    expect(filter).not.toContain('mtalk.google.com');
    const warning = result.warnings.find((entry) => entry.includes('已忽略'));
    expect(warning).toContain('mtalk.google.com');
    expect(warning).toContain('services.googleapis.cn');
    expect(warning).not.toContain('edge-a1.airport.example');
  });

  it('keeps an IP pin when the pinned name really is a node server', () => {
    const nodes: ProxyNode[] = [
      { name: '香港01', type: 'ss', server: 'hk1.airport.example', port: 8388, cipher: 'aes-128-gcm', password: 'x' },
    ];
    const { doc, result } = render(makeInput({
      subscriptions: [{ ...sub('sub_1', '机场A', nodes), hosts: { 'hk1.airport.example': '1.2.3.4' } }],
    }));
    expect(doc.hosts?.['hk1.airport.example']).toBe('1.2.3.4');
    expect(result.warnings.some((entry) => entry.includes('已忽略'))).toBe(false);
  });

  it('sniffs TLS/HTTP/QUIC with the fixed port ranges', () => {
    expect(doc.sniffer?.sniff?.TLS?.ports).toEqual([443]);
    expect(doc.sniffer?.sniff?.HTTP?.ports).toEqual(['80', '8080-8880']);
    expect(doc.sniffer?.sniff?.QUIC?.ports).toEqual([443]);
  });

  it('creates one proxy-provider per subscription, pointing at /p/:token/:subId', () => {
    const providers = Object.values(doc['proxy-providers'] ?? {});
    expect(providers).toHaveLength(1);
    expect(providers[0]?.url).toBe('http://127.0.0.1:8080/p/token-abcdefghijklmnop/sub_1');
    expect(providers[0]?.interval).toBe(3600);
    // Default policy is inherit: no `override` at all, the airport's own udp wins.
    expect(providers[0]?.override).toBeUndefined();
  });

  it('wires proxy-groups in the documented order', () => {
    expect(groupNames(doc)).toEqual([
      MAIN_NAME,
      selectGroupName('机场A'),
      autoGroupName('机场A'),
      ...ENABLED_REGION_NAMES,
      appGroupName('📺 YouTube'),
      appGroupName('Telegram'),
      FINAL_NAME,
    ]);

    const main = groupOf(doc, MAIN_NAME);
    expect(main.type).toBe('select');
    expect(main.proxies).toEqual([
      selectGroupName('机场A'),
      ...ENABLED_REGION_NAMES,
      'DIRECT',
    ]);

    // autoGroup is off by default: the global url-test group does not exist at all.
    expect(groupNames(doc)).not.toContain(AUTO_NAME);

    expect(groupOf(doc, FINAL_NAME).proxies).toEqual([MAIN_NAME, 'DIRECT']);
  });

  it('gives every App group one select group carrying all of its egress choices', () => {
    const youtube = groupOf(doc, appGroupName('📺 YouTube'));
    expect(youtube.type).toBe('select');
    expect(youtube.proxies?.[0]).toBe(MAIN_NAME);
    // One row per App: the global choice and every subscription (select **and** auto).
    expect(youtube.proxies).not.toContain(AUTO_NAME);
    expect(youtube.proxies).toContain(selectGroupName('机场A'));
    expect(youtube.proxies).toContain(autoGroupName('机场A'));
    // No per-App 自动选择 group any more.
    expect(groupNames(doc)).not.toContain('📺 YouTube 自动选择');

    expect(doc.rules).toContain('RULE-SET,youtube,📺 YouTube');
    expect(doc.rules).toContain('RULE-SET,telegram,Telegram');
  });

  it('reports one RenderGroupStat per enabled App group with policy and defaultPolicy', () => {
    expect(result.groups).toEqual([
      {
        id: 'g-yt',
        name: '📺 YouTube',
        policy: '📺 YouTube',
        defaultPolicy: MAIN_NAME,
        ruleCount: 1,
      },
      {
        id: 'g-tg',
        name: 'Telegram',
        policy: 'Telegram',
        defaultPolicy: MAIN_NAME,
        ruleCount: 1,
      },
    ]);
  });

  it('exposes rule-providers only for the rulesets it uses', () => {
    const providers = doc['rule-providers'] ?? {};
    expect(Object.keys(providers).sort()).toEqual(
      ['cncidr', 'private', 'reject', 'telegram', 'youtube'].sort(),
    );
    for (const [name, provider] of Object.entries(providers)) {
      expect(provider.type).toBe('http');
      expect(provider.url).toBe(`http://127.0.0.1:8080/r/token-abcdefghijklmnop/${name === 'private' ? 'loyalsoldier/private' : name === 'reject' ? 'loyalsoldier/reject' : name === 'cncidr' ? 'loyalsoldier/cncidr' : name === 'youtube' ? 'blackmatrix7/YouTube' : 'blackmatrix7/Telegram'}`);
      expect(provider.format).toBe('yaml');
    }
    expect(providers.reject?.behavior).toBe('classical');
    expect(providers.youtube?.behavior).toBe('domain');
  });

  it('keeps rules consistent with the rule count and ends with MATCH', () => {
    expect(doc.rules).toHaveLength(result.ruleCount);
    expect(doc.rules?.[doc.rules.length - 1]).toBe(`MATCH,${FINAL_NAME}`);
    for (const line of doc.rules ?? []) {
      if (!line.startsWith('RULE-SET,')) continue;
      const providerName = line.split(',')[1] ?? '';
      expect(doc['rule-providers']?.[providerName]).toBeDefined();
    }
    assertPolicyIntegrity(doc);
  });

  it('reports merged userinfo and a rule count', () => {
    expect(result.userinfo).toEqual({ upload: 100, download: 200, total: 1000, expire: 1900000000 });
    expect(result.contentType).toBe('text/yaml; charset=utf-8');
    expect(result.duplicatesRemoved).toBe(0);
    expect(result.conflicts).toEqual([]);
  });

  it('keeps provider names unique', () => {
    const providerNames = Object.keys(doc['rule-providers'] ?? {});
    expect(new Set(providerNames).size).toBe(providerNames.length);
  });
});

/* --------------------------- degraded / inline -------------------------- */

describe('renderProfile — degraded and inline modes', () => {
  it('degrades unsynced rulesets to comments and warnings', () => {
    const input = makeInput();
    const result = renderProfile(input, { readyKeys: new Set<string>() });
    const doc = parseYaml(result.body) as ParsedProfile;
    expect(result.warnings.some((warning) => warning.includes('尚未同步'))).toBe(true);
    expect(result.body).toContain('# RULE-SET');
    expect(doc['rule-providers']).toBeUndefined();
    expect(doc.rules).toEqual(['GEOIP,CN,DIRECT,no-resolve', `MATCH,${FINAL_NAME}`]);
  });

  it('inlines proxies and payloads in inline mode', () => {
    const input = makeInput({ options: { mode: 'inline', autoGroup: true } });
    const payloads = new Map<string, RulePayload>(SETS.map((meta) => [meta.key, payloadFor(meta)]));
    const { result, doc } = render(input, { payloads });

    expect(doc['proxy-providers']).toBeUndefined();
    expect(doc['rule-providers']).toBeUndefined();
    expect(doc.proxies).toHaveLength(2);
    expect(doc.proxies?.map((node) => node.name)).toEqual(['机场A · 香港01', '机场A · 日本01']);
    // inherit (the default) touches nothing: these nodes declare no udp, so none is emitted.
    expect(doc.proxies?.every((node) => node.udp === undefined)).toBe(true);

    // v2ray-style domain entries must be translated, not pasted after DOMAIN-SUFFIX:
    // `+.a.com` is a suffix, `a.com` is exact, a bare label is a TLD-style suffix.
    expect(doc.rules).toContain('DOMAIN-SUFFIX,youtube.com,📺 YouTube');
    expect(doc.rules).toContain('DOMAIN,googlevideo.com,📺 YouTube');
    expect(doc.rules).toContain('DOMAIN-SUFFIX,yt3,📺 YouTube');
    expect(doc.rules).toContain('DOMAIN,example.org,Telegram');
    expect(doc.rules?.[doc.rules.length - 1]).toBe(`MATCH,${FINAL_NAME}`);

    const auto = groupOf(doc, AUTO_NAME);
    expect(auto.use).toBeUndefined();
    expect(auto.proxies).toEqual(['机场A · 香港01', '机场A · 日本01']);
    expect(result.providerMap.size).toBe(0);
    assertPolicyIntegrity(doc);
  });

  it('skips mrs rulesets during inline rendering with a warning', () => {
    const mrsMeta = ruleSetMeta({
      key: 'meta-rules/geosite-youtube',
      name: 'youtube-mrs',
      source: 'meta-rules',
      delivery: 'mrs',
      behavior: 'domain',
      kind: 'domain',
    });
    const catalog = new Map<string, RuleSetMeta>([...CATALOG, [mrsMeta.key, mrsMeta]]);
    const groups = [group({ id: 'g-mrs', name: 'MRS组', rulesetKeys: [mrsMeta.key] })];
    const profile = makeProfile({ groups, options: { ...DEFAULT_OPTIONS, mode: 'inline' } });
    const payloads = new Map<string, RulePayload>([
      [mrsMeta.key, { ...payloadFor(mrsMeta), binary: true, body: Buffer.from('mrs').toString('base64') }],
    ]);
    const result = renderProfile(
      { profile, subscriptions: [], catalog, baseUrl: 'http://127.0.0.1:8080' },
      { payloads },
    );
    expect(result.warnings.some((warning) => warning.includes('mrs'))).toBe(true);
    expect(result.body).toContain('# mrs');
    const doc = parseYaml(result.body) as ParsedProfile;
    expect(doc.rules?.some((line) => line.includes('MRS组'))).toBe(false);
  });
});

/* ------------------------- per-subscription pairs ----------------------- */

describe('renderProfile — per-subscription groups are always emitted', () => {
  const input = makeInput({
    subscriptions: [sub('sub_1', '机场A'), sub('sub_2', '机场B', SECOND_NODES)],
  });

  it('emits a select + url-test pair per subscription in thin mode', () => {
    const { result, doc } = render(input);
    // The pair is named after the subscription itself: `机场A` / `机场A Auto`.
    // autoGroup is off by default, so the pairs come right after the main selector.
    expect(groupNames(doc).slice(0, 5)).toEqual([
      MAIN_NAME,
      '机场A',
      '机场A Auto',
      '机场B',
      '机场B Auto',
    ]);

    expect(groupOf(doc, MAIN_NAME).proxies?.slice(0, 2)).toEqual([
      '机场A',
      '机场B',
    ]);

    const select = groupOf(doc, '机场A');
    expect(select.type).toBe('select');
    expect(select.proxies).toEqual(['机场A Auto']);
    expect(select.use).toEqual(['sub-sub1']);

    const auto = groupOf(doc, '机场A Auto');
    expect(auto.type).toBe('url-test');
    expect(auto.use).toEqual(['sub-sub1']);
    expect(auto.proxies).toBeUndefined();

    // Every App group can egress through one airport without touching the global choice.
    const youtube = groupOf(doc, '📺 YouTube');
    expect(youtube.proxies?.slice(0, 5)).toEqual([
      MAIN_NAME,
      '机场A',
      '机场A Auto',
      '机场B',
      '机场B Auto',
    ]);
    expect(youtube.proxies).toContain('机场B Auto');
    expect(result.groups.map((entry) => entry.name)).toEqual(['📺 YouTube', 'Telegram']);
  });

  it('lists node names instead of providers in inline mode', () => {
    const { doc } = render(makeInput({
      options: { mode: 'inline' },
      subscriptions: [sub('sub_1', '机场A'), sub('sub_2', '机场B', SECOND_NODES)],
    }));
    const select = groupOf(doc, '机场A');
    expect(select.use).toBeUndefined();
    expect(select.proxies).toEqual(['机场A Auto', '机场A · 香港01', '机场A · 日本01']);

    const auto = groupOf(doc, '机场A Auto');
    expect(auto.use).toBeUndefined();
    expect(auto.proxies).toEqual(['机场A · 香港01', '机场A · 日本01']);
  });

  it('follows profile.config.subscriptionIds order, not the input array order', () => {
    const subscriptions = [sub('sub_1', '机场A'), sub('sub_2', '机场B', SECOND_NODES)];
    const reordered = makeInput({ subscriptions });
    reordered.profile.config.subscriptionIds = ['sub_2', 'sub_1'];
    const { doc } = render(reordered);
    expect(groupNames(doc).slice(1, 5)).toEqual([
      '机场B',
      '机场B Auto',
      '机场A',
      '机场A Auto',
    ]);
  });

  it('skips subscriptions without nodes and warns', () => {
    const { result, doc } = render(makeInput({
      subscriptions: [
        sub('sub_1', '机场A'),
        sub('sub_2', '机场B', SECOND_NODES),
        { id: 'sub_3', label: '空机场', proxies: [] },
      ],
    }));
    const names = groupNames(doc);
    expect(names).not.toContain('空机场');
    expect(result.warnings).toContain('订阅「空机场」没有节点，未生成它的「空机场」/「空机场 Auto」组');
    expect(groupOf(doc, MAIN_NAME).proxies).not.toContain('空机场');
  });

  it('flattens control characters in a label so the YAML stays valid', () => {
    const { doc } = render(makeInput({
      subscriptions: [{ id: 'sub_1', label: '机场 A\nB', proxies: NODES }],
    }));
    const names = groupNames(doc);
    expect(names).toContain('机场 A B');
    expect(names).toContain('机场 A B Auto');
    expect(names.every((name) => !/[\r\n]/.test(name))).toBe(true);
  });
});

/* --------------------------- optional auto group ------------------------ */

describe('renderProfile — optional global auto group', () => {
  it('emits no auto group by default and references it nowhere', () => {
    const { result, doc } = render(makeInput());
    expect(groupNames(doc)).not.toContain(AUTO_NAME);
    // No group may name it as a member — mihomo rejects a reference to a missing group.
    for (const entry of doc['proxy-groups'] ?? []) {
      expect(entry.proxies ?? [], `group ${entry.name}`).not.toContain(AUTO_NAME);
      expect(entry.use ?? [], `group ${entry.name}`).not.toContain(AUTO_NAME);
    }
    // The selector is the airport pair + the enabled regions + DIRECT, nothing else.
    expect(groupOf(doc, MAIN_NAME).proxies).toEqual([
      selectGroupName('机场A'),
      ...ENABLED_REGION_NAMES,
      'DIRECT',
    ]);
    expect(result.warnings.some((warning) => warning.includes('自动选择'))).toBe(false);
    assertPolicyIntegrity(doc);
  });

  it('lists the auto group first inside Proxies when enabled', () => {
    const { doc } = render(makeInput({ options: { autoGroup: true } }));
    expect(groupNames(doc)).toEqual([
      MAIN_NAME,
      AUTO_NAME,
      selectGroupName('机场A'),
      autoGroupName('机场A'),
      ...ENABLED_REGION_NAMES,
      appGroupName('📺 YouTube'),
      appGroupName('Telegram'),
      FINAL_NAME,
    ]);

    const main = groupOf(doc, MAIN_NAME);
    expect(main.proxies?.[0]).toBe(AUTO_NAME);

    const auto = groupOf(doc, AUTO_NAME);
    expect(auto.type).toBe('url-test');
    expect(auto.use).toHaveLength(1);
    expect(auto.url).toBe('https://www.gstatic.com/generate_204');
    expect(auto.interval).toBe(300);
    expect(auto.tolerance).toBe(50);
    // Every App group offers it again, right after Proxies.
    const youtube = groupOf(doc, appGroupName('📺 YouTube'));
    expect(youtube.proxies?.slice(0, 2)).toEqual([MAIN_NAME, AUTO_NAME]);
    assertPolicyIntegrity(doc);
  });

  it('keeps the per-airport pair untouched by the switch', () => {
    for (const autoGroup of [false, true]) {
      const { doc } = render(makeInput({ options: { autoGroup } }));
      expect(groupOf(doc, selectGroupName('机场A')).proxies).toEqual([autoGroupName('机场A')]);
      const auto = groupOf(doc, autoGroupName('机场A'));
      expect(auto.type).toBe('url-test');
      expect(auto.use).toEqual(['sub-sub1']);
    }
  });

  it('renders the renamed main group in the YAML body', () => {
    const { result } = render(makeInput());
    // Pins the rename: `CORE_GROUP_NAMES.main` is plain ASCII `Proxies`, no emoji/space.
    expect(MAIN_NAME).toBe('Proxies');
    expect(result.body).toContain(`- name: ${MAIN_NAME}`);
  });
});

/* ------------------------------ App targets ----------------------------- */

describe('renderProfile — App group 默认出口 (target)', () => {
  function targetInput(
    target: GroupTarget,
    extraGroups: ProfileGroup[] = [],
    options: Partial<ProfileOptions> = {},
  ): RenderInput {
    return makeInput({
      options,
      groups: [
        group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], target, order: 10 }),
        ...extraGroups,
      ],
    });
  }

  it(`main pre-selects ${MAIN_NAME}`, () => {
    const { doc } = render(targetInput('main'));
    const select = groupOf(doc, '📺 YouTube');
    expect(select.proxies?.[0]).toBe(MAIN_NAME);
    // The global auto group is off by default, so it is not one of the choices.
    expect(select.proxies).not.toContain(AUTO_NAME);
  });

  it(`auto pre-selects the global ${AUTO_NAME} only when it is enabled`, () => {
    const { result, doc } = render(targetInput('auto', [], { autoGroup: true }));
    const select = groupOf(doc, '📺 YouTube');
    expect(select.proxies?.[0]).toBe(AUTO_NAME);
    // No duplicate entries when the default is also part of the standard list.
    expect(select.proxies?.filter((name) => name === AUTO_NAME)).toHaveLength(1);
    expect(result.groups[0]?.defaultPolicy).toBe(AUTO_NAME);
  });

  it('falls back to Proxies with a warning when auto is disabled', () => {
    const { result, doc } = render(targetInput('auto'));
    const select = groupOf(doc, '📺 YouTube');
    expect(select.proxies?.[0]).toBe(MAIN_NAME);
    expect(select.proxies).not.toContain(AUTO_NAME);
    expect(result.groups[0]?.defaultPolicy).toBe(MAIN_NAME);
    expect(result.warnings).toContain(
      `分组「📺 YouTube」的默认出口「${AUTO_NAME}」未启用，已改为 ${MAIN_NAME}`,
    );
  });

  it('direct pre-selects DIRECT', () => {
    const { result, doc } = render(targetInput('direct'));
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe('DIRECT');
    expect(result.groups[0]?.defaultPolicy).toBe('DIRECT');
  });

  it('reject pre-selects the REJECT policy without breaking the selector', () => {
    const { result, doc } = render(targetInput('reject'));
    const select = groupOf(doc, '📺 YouTube');
    expect(select.proxies?.[0]).toBe('REJECT');
    expect(select.proxies?.filter((name) => name === 'REJECT')).toHaveLength(1);
    // The App stays switchable from the client: proxies and DIRECT remain selectable.
    expect(select.proxies).toContain(MAIN_NAME);
    expect(select.proxies).toContain('DIRECT');
    expect(result.groups[0]?.defaultPolicy).toBe('REJECT');
    // The blocking chain itself: the rules must still point at the group's select group.
    expect(doc.rules).toContain('RULE-SET,youtube,📺 YouTube');
    // REJECT is a per-App choice, not a global one.
    expect(groupOf(doc, MAIN_NAME).proxies).not.toContain('REJECT');
  });

  it('offers REJECT to every App group, not only to blocking ones', () => {
    const { doc } = render(targetInput('main'));
    const select = groupOf(doc, '📺 YouTube');
    expect(select.proxies).toContain('REJECT');
    expect(select.proxies?.[0]).toBe(MAIN_NAME);
  });

  it('region:hk pre-selects the Hong Kong group', () => {
    const { result, doc } = render(targetInput('region:hk'));
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe('🇭🇰 香港');
    expect(groupOf(doc, '🇭🇰 香港').type).toBe('url-test');
    expect(result.groups[0]?.defaultPolicy).toBe('🇭🇰 香港');
  });

  it('falls back to MAIN when the region group is not enabled', () => {
    const regions = DEFAULT_REGIONS.map((region) =>
      region.key === 'kr' ? { ...region, enabled: false } : { ...region },
    );
    const input = makeInput({
      regions,
      groups: [group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], target: 'region:kr' })],
    });
    const { result, doc } = render(input);
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe(MAIN_NAME);
    expect(result.warnings).toContain(
      `分组「📺 YouTube」的默认出口地区组不可用（未启用或没有节点），已改为 ${MAIN_NAME}`,
    );
  });

  it('sub:<id> pre-selects that subscription’s select group', () => {
    const input = makeInput({
      subscriptions: [sub('sub_1', '机场A'), sub('sub_2', '机场B', SECOND_NODES)],
      groups: [
        group({
          id: 'g-yt',
          name: '📺 YouTube',
          rulesetKeys: ['blackmatrix7/YouTube'],
          target: 'sub:sub_2',
          order: 10,
        }),
      ],
    });
    const { result, doc } = render(input);
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe(selectGroupName('机场B'));
    expect(result.groups[0]?.defaultPolicy).toBe(selectGroupName('机场B'));
    // 只是引用那份订阅的 select 组，不复制它自己的默认值。
    expect(groupOf(doc, selectGroupName('机场B')).proxies?.[0]).toBe(autoGroupName('机场B'));
    assertPolicyIntegrity(doc);
  });

  it('subauto:<id> pre-selects that subscription’s url-test group', () => {
    const input = makeInput({
      subscriptions: [sub('sub_1', '机场A'), sub('sub_2', '机场B', SECOND_NODES)],
      groups: [
        group({
          id: 'g-yt',
          name: '📺 YouTube',
          rulesetKeys: ['blackmatrix7/YouTube'],
          target: 'subauto:sub_1',
          order: 10,
        }),
      ],
    });
    const { result, doc } = render(input);
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe(autoGroupName('机场A'));
    expect(result.groups[0]?.defaultPolicy).toBe(autoGroupName('机场A'));
    // 默认出口只在组内出现一次：它本来就在标准候选列表里。
    expect(
      groupOf(doc, '📺 YouTube').proxies?.filter((name) => name === autoGroupName('机场A')),
    ).toHaveLength(1);
    assertPolicyIntegrity(doc);
  });

  it('follows the pair names after a collision renamed them', () => {
    const input = makeInput({
      groups: [
        group({
          id: 'g-yt',
          name: '📺 YouTube',
          rulesetKeys: ['blackmatrix7/YouTube'],
          target: 'subauto:sub_1',
          order: 10,
        }),
        // 应用组先占住了「机场A」这个名字，订阅的那一对被改成「机场A 2」/「机场A Auto 2」。
        group({ id: 'g-air', name: '机场A', rulesetKeys: [], order: 20 }),
      ],
    });
    const { doc } = render(input);
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe('机场A Auto 2');
    assertPolicyIntegrity(doc);
  });

  it('falls back to Proxies with a warning when the subscription is gone', () => {
    const { result, doc } = render(targetInput('sub:sub_missing'));
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe(MAIN_NAME);
    expect(result.groups[0]?.defaultPolicy).toBe(MAIN_NAME);
    expect(result.warnings).toContain(
      `分组「📺 YouTube」的默认出口订阅不存在或没有节点，已改为 ${MAIN_NAME}`,
    );
  });

  it('falls back to Proxies when the subscription has no nodes', () => {
    const input = makeInput({
      subscriptions: [sub('sub_1', '机场A'), { id: 'sub_2', label: '空机场', proxies: [] }],
      groups: [
        group({
          id: 'g-yt',
          name: '📺 YouTube',
          rulesetKeys: ['blackmatrix7/YouTube'],
          target: 'subauto:sub_2',
          order: 10,
        }),
      ],
    });
    const { result, doc } = render(input);
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe(MAIN_NAME);
    // 没有节点的订阅根本不会生成那一对组，默认出口只能回落到 Proxies。
    expect(groupNames(doc)).not.toContain('空机场 Auto');
    expect(result.warnings).toContain(
      `分组「📺 YouTube」的默认出口订阅不存在或没有节点，已改为 ${MAIN_NAME}`,
    );
    assertPolicyIntegrity(doc);
  });

  it('group:<id> pre-selects the sibling App’s select group', () => {
    const input = targetInput('group:g-tg', [
      group({ id: 'g-tg', name: 'Telegram', rulesetKeys: ['blackmatrix7/Telegram'], order: 20 }),
    ]);
    const { result, doc } = render(input);
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe('Telegram');
    expect(result.groups[0]?.defaultPolicy).toBe('Telegram');
    // The immediate target stays a reference, not a copy of Telegram's own default.
    expect(groupOf(doc, 'Telegram').proxies?.[0]).toBe(MAIN_NAME);
  });

  it('falls back to MAIN when the referenced group does not exist', () => {
    const { result, doc } = render(targetInput('group:missing'));
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe(MAIN_NAME);
    expect(result.warnings).toContain(
      `分组「📺 YouTube」的默认出口分组不存在，已改为 ${MAIN_NAME}`,
    );
  });

  it('breaks group cycles (A→B→A) with a warning instead of nesting groups', () => {
    const input = makeInput({
      groups: [
        group({
          id: 'g-yt',
          name: '📺 YouTube',
          rulesetKeys: ['blackmatrix7/YouTube'],
          target: 'group:g-tg',
          order: 10,
        }),
        group({
          id: 'g-tg',
          name: 'Telegram',
          rulesetKeys: ['blackmatrix7/Telegram'],
          target: 'group:g-yt',
          order: 20,
        }),
      ],
    });
    const { result, doc } = render(input);
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe(MAIN_NAME);
    expect(groupOf(doc, 'Telegram').proxies?.[0]).toBe(MAIN_NAME);
    // No circular nesting: neither select group points at the other one's select name.
    expect(groupOf(doc, '📺 YouTube').proxies).not.toContain('Telegram');
    expect(groupOf(doc, 'Telegram').proxies).not.toContain('📺 YouTube');
    expect(result.warnings).toContain(`分组「📺 YouTube」的默认出口形成环，已改为 ${MAIN_NAME}`);
    expect(result.warnings).toContain(`分组「Telegram」的默认出口形成环，已改为 ${MAIN_NAME}`);
  });

  it('keeps a non-cyclic group chain working', () => {
    const input = makeInput({
      groups: [
        group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], target: 'group:g-tg', order: 10 }),
        group({ id: 'g-tg', name: 'Telegram', rulesetKeys: ['blackmatrix7/Telegram'], target: 'main', order: 20 }),
      ],
    });
    const { result } = render(input);
    expect(result.warnings.some((warning) => warning.includes('形成环'))).toBe(false);
    expect(result.groups[0]?.defaultPolicy).toBe('Telegram');
  });
});

/* ------------------------------- collisions ----------------------------- */

describe('renderProfile — group name collisions', () => {
  it('suffixes a duplicated App group name and keeps rules on the planned names', () => {
    const input = makeInput({
      groups: [
        group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], order: 10 }),
        group({ id: 'g-yt2', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/Telegram'], order: 30 }),
      ],
    });
    const { result, doc } = render(input);
    const names = groupNames(doc);
    expect(names).toContain('📺 YouTube');
    expect(names).toContain('📺 YouTube 2');
    expect(result.warnings).toContain(
      '应用组「📺 YouTube」的代理组名「📺 YouTube」已被占用，改用「📺 YouTube 2」',
    );

    expect(groupOf(doc, '📺 YouTube 2').proxies?.[0]).toBe(MAIN_NAME);
    expect(result.groups.find((entry) => entry.id === 'g-yt2')?.policy).toBe('📺 YouTube 2');
    expect(doc.rules).toContain('RULE-SET,youtube,📺 YouTube');
    expect(doc.rules).toContain('RULE-SET,youtube-2,📺 YouTube 2');
    assertPolicyIntegrity(doc);
  });

  it('renames the subscription pair when an App group owns its select name', () => {
    const input = makeInput({
      groups: [
        ...GROUPS,
        // A sub's select group is named after the sub itself, so an App group called
        // "机场A" would shadow it; the App group claims the name first.
        group({ id: 'g-air', name: '机场A', rulesetKeys: [], order: 30 }),
      ],
    });
    const { result, doc } = render(input);
    const names = groupNames(doc);
    expect(names).toContain('机场A');
    expect(names).toContain('机场A 2');
    expect(names).toContain('机场A Auto 2');
    expect(result.warnings).toContain('订阅分组名「机场A」已被占用，改用「机场A 2」');
    expect(groupOf(doc, '机场A 2').proxies).toEqual(['机场A Auto 2']);
    expect(result.groups.find((entry) => entry.id === 'g-air')?.policy).toBe('机场A');
    assertPolicyIntegrity(doc);
  });

  it('renames a subscription whose pair collides with an App group name', () => {
    const input = makeInput({
      groups: [
        ...GROUPS,
        // An App group named "机场A Auto" would shadow the sub's url-test sibling.
        group({ id: 'g-air', name: '机场A Auto', rulesetKeys: [], order: 30 }),
      ],
    });
    const { result, doc } = render(input);
    const names = groupNames(doc);
    expect(names).toContain('机场A Auto');
    expect(names).toContain('机场A 2');
    expect(names).toContain('机场A Auto 2');
    expect(result.warnings).toContain('订阅分组名「机场A」已被占用，改用「机场A 2」');
    expect(groupOf(doc, '机场A 2').proxies).toEqual(['机场A Auto 2']);
    expect(result.groups.find((entry) => entry.id === 'g-air')?.policy).toBe('机场A Auto');
    assertPolicyIntegrity(doc);
  });

  it('renames an App group that would shadow a core group name', () => {
    const input = makeInput({
      groups: [group({ id: 'g-proxies', name: MAIN_NAME, rulesetKeys: ['blackmatrix7/YouTube'] })],
    });
    const { result, doc } = render(input);
    expect(groupOf(doc, MAIN_NAME).type).toBe('select');
    expect(result.groups[0]?.policy).toBe(`${MAIN_NAME} 2`);
    expect(result.warnings).toContain(
      `应用组「${MAIN_NAME}」的代理组名「${MAIN_NAME}」已被占用，改用「${MAIN_NAME} 2」`,
    );
    assertPolicyIntegrity(doc);
  });
});

/* ----------------------------- region groups ---------------------------- */

describe('renderProfile — region groups carry their own nodes', () => {
  const HK = '🇭🇰 香港';
  const JP = '🇯🇵 日本';
  const SG = '🇸🇬 新加坡';

  it('selects the matching nodes itself in local mode instead of relying on filter', () => {
    const { doc } = render(makeInput({ options: { mode: 'local' } }));
    const hk = groupOf(doc, HK);
    expect(hk.type).toBe('url-test');
    expect(hk.proxies).toEqual(['机场A · 香港01']);
    // The choice is already made: nothing is left for mihomo to filter (it would skip it).
    expect(hk.filter).toBeUndefined();
    expect(hk.use).toBeUndefined();
    expect(groupOf(doc, JP).proxies).toEqual(['机场A · 日本01']);

    // A region without a matching node emits no group at all — no empty groups, no dead rows.
    expect(groupNames(doc)).not.toContain(SG);
    expect(groupNames(doc)).not.toContain('🇹🇼 台湾');
    expect(groupNames(doc)).not.toContain('🇺🇸 美国');

    // Selectors only offer the region groups that actually exist.
    expect(groupOf(doc, MAIN_NAME).proxies).toEqual([selectGroupName('机场A'), HK, JP, 'DIRECT']);
    expect(groupOf(doc, appGroupName('📺 YouTube')).proxies).toContain(HK);
    assertPolicyIntegrity(doc);
  });

  it('does the same in inline mode', () => {
    const { doc } = render(makeInput({ options: { mode: 'inline' } }));
    expect(groupOf(doc, HK).proxies).toEqual(['机场A · 香港01']);
    expect(groupOf(doc, JP).proxies).toEqual(['机场A · 日本01']);
    expect(groupOf(doc, HK).filter).toBeUndefined();
    assertPolicyIntegrity(doc);
  });

  it('merges the matches of every subscription, in pool order', () => {
    const { doc } = render(makeInput({
      options: { mode: 'local' },
      subscriptions: [sub('sub_1', '机场A'), sub('sub_2', '机场B', SECOND_NODES)],
    }));
    expect(groupOf(doc, SG).proxies).toEqual(['机场B · 新加坡01']);
    expect(groupOf(doc, HK).proxies).toEqual(['机场A · 香港01']);
    // Still a url-test group over its own nodes: it keeps probing and picks the fastest one.
    expect(groupOf(doc, HK).interval).toBe(300);
    expect(groupOf(doc, HK).tolerance).toBe(50);
  });

  it('matches region codes in any case, the way the built-in filters are written', () => {
    const proxies: ProxyNode[] = [
      { name: 'hk-01', type: 'ss', server: '1.1.1.1', port: 8388, cipher: 'aes-128-gcm', password: 'x' },
      { name: 'JP02', type: 'ss', server: '2.2.2.2', port: 8388, cipher: 'aes-128-gcm', password: 'x' },
      { name: '专线A', type: 'ss', server: '3.3.3.3', port: 8388, cipher: 'aes-128-gcm', password: 'x' },
    ];
    const { doc } = render(makeInput({
      options: { mode: 'local' },
      subscriptions: [sub('sub_1', '机场A', proxies)],
    }));
    expect(groupOf(doc, HK).proxies).toEqual(['机场A · hk-01']);
    expect(groupOf(doc, JP).proxies).toEqual(['机场A · JP02']);
    // A node whose name carries no region keyword belongs to no region group at all.
    for (const name of [HK, JP]) {
      expect(groupOf(doc, name).proxies).not.toContain('机场A · 专线A');
    }
    expect(groupNames(doc)).not.toContain(SG);
  });

  it('skips a region whose filter is not a valid regex and warns', () => {
    const regions = DEFAULT_REGIONS.map((region) =>
      region.key === 'hk' ? { ...region, filter: '香港(' } : { ...region },
    );
    const { result, doc } = render(makeInput({ options: { mode: 'local' }, regions }));
    expect(groupNames(doc)).not.toContain(HK);
    expect(result.warnings.some((warning) => warning.includes('筛选正则无效'))).toBe(true);
    assertPolicyIntegrity(doc);
  });

  it('hands the pattern to mihomo in provider mode, now case-insensitively', () => {
    const { doc } = render(makeInput());
    const hk = groupOf(doc, HK);
    // Thin mode keeps the nodes in a provider, so mihomo does the filtering itself.
    expect(hk.proxies).toBeUndefined();
    expect(hk.use).toEqual(['sub-sub1']);
    expect(hk.filter).toBe(`(?i)${DEFAULT_REGIONS.find((region) => region.key === 'hk')?.filter ?? ''}`);
  });
});

/* ------------------------------ empty pool ------------------------------ */

describe('renderProfile — empty subscription pool', () => {
  it('keeps Proxies with only DIRECT and emits no auto group', () => {
    const input: RenderInput = {
      profile: makeProfile({ subscriptionIds: [], groups: GROUPS, options: { ...DEFAULT_OPTIONS } }),
      subscriptions: [],
      catalog: CATALOG,
      baseUrl: 'http://127.0.0.1:8080',
    };
    const { result, doc } = render(input);
    // A `[DIRECT]` selector is a legal profile, so autoGroup off needs no fallback warning.
    expect(groupOf(doc, MAIN_NAME).proxies).toEqual(['DIRECT']);
    expect(groupNames(doc)).not.toContain(AUTO_NAME);
    expect(result.warnings).not.toContain('没有可用节点，自动选择组退化为 DIRECT');
    expect(doc['proxy-providers']).toBeUndefined();

    // Region and subscription groups are skipped, and no App group may reference them.
    expect(groupNames(doc)).not.toContain('🇭🇰 香港');
    // REJECT stays available even without nodes: blocking an App needs no proxy.
    expect(groupOf(doc, '📺 YouTube').proxies).toEqual([MAIN_NAME, 'REJECT', 'DIRECT']);
    assertPolicyIntegrity(doc);
  });

  it('still degrades the auto group to DIRECT when it is enabled', () => {
    const input: RenderInput = {
      profile: makeProfile({
        subscriptionIds: [],
        groups: GROUPS,
        options: { ...DEFAULT_OPTIONS, autoGroup: true },
      }),
      subscriptions: [],
      catalog: CATALOG,
      baseUrl: 'http://127.0.0.1:8080',
    };
    const { result, doc } = render(input);
    expect(groupOf(doc, MAIN_NAME).proxies).toEqual([AUTO_NAME, 'DIRECT']);
    const auto = groupOf(doc, AUTO_NAME);
    expect(auto.proxies).toEqual(['DIRECT']);
    expect(auto.use).toBeUndefined();
    expect(result.warnings).toContain('没有可用节点，自动选择组退化为 DIRECT');
    expect(groupOf(doc, '📺 YouTube').proxies).toEqual([MAIN_NAME, AUTO_NAME, 'REJECT', 'DIRECT']);
    assertPolicyIntegrity(doc);
  });

  it('does not reference region groups when there are no nodes', () => {
    const input = makeInput({
      regions: DEFAULT_REGIONS.map((region) => ({ ...region, enabled: true })),
      groups: [group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], target: 'region:hk' })],
      subscriptions: [],
    });
    const { result, doc } = render(input);
    expect(groupOf(doc, '📺 YouTube').proxies?.[0]).toBe(MAIN_NAME);
    expect(result.warnings).toContain(
      `分组「📺 YouTube」的默认出口地区组不可用（未启用或没有节点），已改为 ${MAIN_NAME}`,
    );
    assertPolicyIntegrity(doc);
  });
});

/* ----------------------------- rule reports ----------------------------- */

describe('renderProfile — duplicate and conflict reporting', () => {
  it('surfaces dedupe counters and conflicts from the rule builder', () => {
    const input = makeInput({
      groups: [
        group({ id: 'g-yt', name: '📺 YouTube', rulesetKeys: ['blackmatrix7/YouTube'], order: 10 }),
        group({ id: 'g-media', name: '流媒体', rulesetKeys: ['blackmatrix7/YouTube'], order: 20 }),
      ],
    });
    const { result } = render(input);
    expect(result.duplicatesRemoved).toBe(1);
    expect(result.conflicts).toEqual([
      { type: 'RULE-SET', value: 'blackmatrix7/YouTube', groups: ['📺 YouTube', '流媒体'] },
    ]);
    // Both groups still report their own select group, even though one rule survives.
    expect(result.groups.map((entry) => entry.policy)).toEqual(['📺 YouTube', '流媒体']);
    expect(result.groups.map((entry) => entry.ruleCount)).toEqual([1, 0]);
  });

  it('excludes disabled App groups from the stats and from proxy-groups', () => {
    const input = makeInput({
      groups: [
        ...GROUPS,
        group({ id: 'g-off', name: '关闭组', rulesetKeys: ['blackmatrix7/YouTube'], enabled: false }),
      ],
    });
    const { result, doc } = render(input);
    expect(result.groups.map((entry) => entry.id)).toEqual(['g-yt', 'g-tg']);
    expect(groupNames(doc)).not.toContain('关闭组');
  });
});

/* --------------------------- policy integrity --------------------------- */

describe('renderProfile — policy integrity invariant', () => {
  const allPayloads = new Map(SETS.map((meta) => [meta.key, payloadFor(meta)]));

  function mixedTargetInput(): RenderInput {
    return makeInput({
      subscriptions: [sub('sub_1', '机场A'), sub('sub_2', '机场B', SECOND_NODES)],
      groups: [
        group({ id: 'g-main', name: '主组', rulesetKeys: ['blackmatrix7/YouTube'], target: 'main', order: 10 }),
        group({ id: 'g-auto', name: '自动组', rulesetKeys: ['blackmatrix7/Telegram'], target: 'auto', order: 20 }),
        group({ id: 'g-direct', name: '直连组', rulesetKeys: [], target: 'direct', order: 30 }),
        group({ id: 'g-region', name: '地区组', rulesetKeys: [], target: 'region:hk', order: 40 }),
        group({ id: 'g-link', name: '链接组', rulesetKeys: [], target: 'group:g-main', order: 50 }),
        group({
          id: 'g-block',
          name: '广告拦截',
          rulesetKeys: ['blackmatrix7/Netflix'],
          target: 'reject',
          includeIp: true,
          order: 60,
        }),
      ],
    });
  }

  const cases: { name: string; input: RenderInput; extras?: RenderExtras }[] = [
    { name: 'thin with nodes', input: makeInput() },
    { name: 'thin with the auto group enabled', input: makeInput({ options: { autoGroup: true } }) },
    { name: 'thin without nodes', input: makeInput({ subscriptions: [] }) },
    {
      name: 'inline with nodes',
      input: makeInput({ options: { mode: 'inline' } }),
      extras: { payloads: allPayloads },
    },
    {
      name: 'inline without nodes',
      input: makeInput({ subscriptions: [], options: { mode: 'inline' } }),
      extras: { payloads: new Map<string, RulePayload>() },
    },
    {
      name: 'thin with mixed targets and two subscriptions',
      input: mixedTargetInput(),
    },
    {
      name: 'inline with mixed targets and two subscriptions',
      input: { ...mixedTargetInput(), profile: makeProfile({
        subscriptionIds: ['sub_1', 'sub_2'],
        groups: mixedTargetInput().profile.config.groups,
        options: { ...DEFAULT_OPTIONS, mode: 'inline' },
      }) },
      extras: { payloads: allPayloads },
    },
  ];

  for (const testCase of cases) {
    it(`resolves every group and rule reference (${testCase.name})`, () => {
      const { doc, result } = render(testCase.input, testCase.extras);
      assertPolicyIntegrity(doc);
      expect(result.ruleCount).toBeGreaterThan(0);
    });
  }
});

/* ------------------------------- udp policy ------------------------------ */

/** Upstream nodes covering all three states the policy must preserve: true / false / unset. */
const UDP_NODES: ProxyNode[] = [
  { name: '开启', type: 'ss', server: '4.4.4.4', port: 8388, cipher: 'aes-128-gcm', password: 'a', udp: true },
  { name: '关闭', type: 'ss', server: '5.5.5.5', port: 8388, cipher: 'aes-128-gcm', password: 'b', udp: false },
  { name: '缺省', type: 'ss', server: '6.6.6.6', port: 8388, cipher: 'aes-128-gcm', password: 'c' },
];

function udpInput(options: Partial<ProfileOptions>): RenderInput {
  return makeInput({
    options,
    subscriptions: [{ id: 'sub_1', label: '机场A', proxies: UDP_NODES }],
  });
}

describe('renderProfile — udp policy', () => {
  it('leaves every upstream udp value untouched in inherit mode', () => {
    const { doc } = render(udpInput({ mode: 'inline', udp: 'inherit' }));
    const nodes = new Map((doc.proxies ?? []).map((node) => [node.name, node]));
    expect(nodes.get('机场A · 开启')?.udp).toBe(true);
    expect(nodes.get('机场A · 关闭')?.udp).toBe(false);
    // No field upstream means no field downstream: "missing" is part of the contract.
    expect(nodes.get('机场A · 缺省')).not.toHaveProperty('udp');
  });

  it('forces udp on for every node when the policy is on', () => {
    const { doc } = render(udpInput({ mode: 'inline', udp: 'on' }));
    expect(doc.proxies?.map((node) => node.udp)).toEqual([true, true, true]);
  });

  it('forces udp off for every node when the policy is off', () => {
    const { doc } = render(udpInput({ mode: 'inline', udp: 'off' }));
    expect(doc.proxies?.map((node) => node.udp)).toEqual([false, false, false]);
  });

  it('adds a proxy-provider override only for explicit policies', () => {
    const provider = (options: Partial<ProfileOptions>) =>
      Object.values(render(makeInput({ options, subscriptions: [sub('sub_1', '机场A', UDP_NODES)] })).doc['proxy-providers'] ?? {})[0];

    // inherit must not invent an override — that is the whole point of the change.
    expect(provider({})).not.toHaveProperty('override');
    expect(provider({ udp: 'on' })?.override).toEqual({ udp: true });
    expect(provider({ udp: 'off' })?.override).toEqual({ udp: false });
  });
});

/* ------------------------------ overrides ------------------------------- */

describe('renderProfile — custom overrides', () => {
  it('merges config.overrides into the document', () => {
    const input = makeInput();
    const withOverrides = {
      ...input,
      profile: {
        ...input.profile,
        config: {
          ...input.profile.config,
          overrides: { 'mixed-port': 7897, 'log-level': 'debug' },
        },
      },
    };
    const doc = parseYaml(renderProfile(withOverrides).body) as ParsedProfile;
    expect(doc['mixed-port']).toBe(7897);
    expect((doc as Record<string, unknown>)['log-level']).toBe('debug');
  });
});

/* --------------------------- provider document -------------------------- */

describe('renderProviderDocument', () => {
  it('prefixes node names and keeps the upstream udp untouched in inherit mode', () => {
    const body = renderProviderDocument({
      label: '机场A',
      proxies: UDP_NODES,
      options: { ...DEFAULT_OPTIONS, udp: 'inherit' },
    });
    const parsed = parseYaml(body) as { proxies: ProxyNode[] };
    expect(parsed.proxies.map((node) => node.name)).toEqual(['机场A · 开启', '机场A · 关闭', '机场A · 缺省']);
    expect(parsed.proxies.map((node) => node.udp)).toEqual([true, false, undefined]);
    expect(parsed.proxies[2]).not.toHaveProperty('udp');
    expect(parsed.proxies[0]?.server).toBe('4.4.4.4');
  });

  it('forces udp on or off when the policy says so', () => {
    const on = parseYaml(
      renderProviderDocument({
        label: '机场A',
        proxies: NODES,
        options: { ...DEFAULT_OPTIONS, udp: 'on' },
      }),
    ) as { proxies: ProxyNode[] };
    expect(on.proxies.every((node) => node.udp === true)).toBe(true);

    const off = parseYaml(
      renderProviderDocument({
        label: '机场A',
        proxies: UDP_NODES,
        options: { ...DEFAULT_OPTIONS, udp: 'off' },
      }),
    ) as { proxies: ProxyNode[] };
    expect(off.proxies.every((node) => node.udp === false)).toBe(true);
  });

  it('handles empty subscriptions', () => {
    const body = renderProviderDocument({ label: '空', proxies: [], options: DEFAULT_OPTIONS });
    expect(parseYaml(body)).toEqual({ proxies: [] });
  });
});

/* --------------------------- node flow formatting ------------------------ */

/**
 * 合并订阅要求「一个节点一行」：外层 `proxies:` 仍是 block 序列（每项 `  - {…}`），
 * 节点及其嵌套选项是 flow。这里只断言格式——字段、值、顺序必须与上游完全一致，
 * 所以每个用例都同时用 `parseYaml` 回读校验。
 */
describe('renderProfile — node flow formatting', () => {
  // 字段顺序照抄上游对象：渲染层不排序，逐字对齐目标格式。
  const FLOW_NODES: ProxyNode[] = [
    {
      name: '🇸🇬 新加坡标准 IEPL 专线 1',
      server: '7d0a2gz8-7a0c.aws-agent.net',
      port: 11032,
      type: 'ss',
      cipher: 'aes-128-gcm',
      password: 'Sj10bnYDe7w6V29E',
      plugin: 'obfs',
      'plugin-opts': { mode: 'http', host: 'a19e5c2c58.m.ctrip.com' },
      udp: false,
    },
    {
      name: '🇯🇵 日本 ws 1',
      type: 'vmess',
      server: 'jp1.example.com',
      port: 443,
      uuid: 'b831381d-6324-4d53-ad4f-8cda48b30811',
      alterId: 0,
      cipher: 'auto',
      tls: true,
      network: 'ws',
      'ws-opts': { path: '/ws', headers: { Host: 'jp1.example.com' } },
      udp: true,
    },
    {
      name: '🇭🇰 香港 reality 1',
      type: 'trojan',
      server: 'hk1.example.com',
      port: 443,
      password: 'trojanPwd',
      network: 'ws',
      'reality-opts': { 'public-key': 'jNXHt1yRo0vDuchQlIP6Z0ZvjT3KtzVI-T4E7RoLJS0', 'short-id': '0123' },
    },
  ];

  function inlineBody(proxies: ProxyNode[]): string {
    return renderProfile(makeInput({ options: { mode: 'inline' }, subscriptions: [sub('sub_1', '机场A', proxies)] }))
      .body;
  }

  function parsedNodes(body: string): ProxyNode[] {
    return (parseYaml(body) as ParsedProfile).proxies ?? [];
  }

  /** The one rendered line for the node of `type`, failing loudly when it is missing. */
  function nodeLine(body: string, type: string): string {
    const line = body
      .split('\n')
      .find((candidate) => candidate.startsWith('  - {name: ') && candidate.includes(`, type: ${type}, `));
    expect(line, `节点 ${type} 应恰好渲染成一行 flow map`).toBeDefined();
    return line ?? '';
  }

  /** Lines of one top-level section — the other sections stay block style and have `- name:` lines. */
  function sectionLines(body: string, key: string): string[] {
    const lines = body.split('\n');
    const start = lines.findIndex((line) => line === `${key}:`);
    expect(start, `${key} 段`).toBeGreaterThanOrEqual(0);
    const end = lines.findIndex((line, index) => index > start && /^\S/.test(line));
    return lines.slice(start + 1, end === -1 ? lines.length : end);
  }

  function proxiesSection(body: string): string[] {
    return sectionLines(body, 'proxies');
  }

  it('renders every node on exactly one line, keeping the outer sequence block', () => {
    const body = inlineBody(FLOW_NODES);
    const lines = body.split('\n');
    const section = proxiesSection(body);

    // 一个节点恰好一行，且整段没有别的行（无折行、无空行）。
    expect(section).toHaveLength(FLOW_NODES.length);
    expect(section.every((line) => line.startsWith('  - {name: ') && line.endsWith('}'))).toBe(true);
    // 旧的 block 风格（`-` 换行，字段另起一行）在节点段里必须彻底消失。
    expect(section.some((line) => line.startsWith('  - name:'))).toBe(false);

    // 外层序列仍是 block，其它段落沿用原来的 block 风格。
    expect(body).toContain('\nproxies:\n');
    expect(body).toContain('\nproxy-groups:\n  - name: ');
    const rulesStart = lines.findIndex((line) => line === 'rules:');
    const rulesLines = lines.slice(rulesStart + 1);
    expect(rulesLines.every((line) => line === '' || line.startsWith('  - ') || line.startsWith('  # '))).toBe(
      true,
    );

    // 逐字锁定目标格式（name 按现有逻辑带上订阅前缀）。
    expect(nodeLine(body, 'ss')).toBe(
      '  - {name: 机场A · 🇸🇬 新加坡标准 IEPL 专线 1, server: 7d0a2gz8-7a0c.aws-agent.net, port: 11032, type: ss, cipher: aes-128-gcm, password: Sj10bnYDe7w6V29E, plugin: obfs, plugin-opts: {mode: http, host: a19e5c2c58.m.ctrip.com}, udp: false}',
    );
  });

  it('keeps long node lines unfoldable, even with 120 nodes', () => {
    const many: ProxyNode[] = Array.from({ length: 120 }, (_, index) => ({
      name: `🇭🇰 香港专线 ${index + 1}`,
      type: 'ss',
      server: `hk${index + 1}.example.com`,
      port: 10000 + index,
      cipher: 'aes-128-gcm',
      password: `password-${index}-0123456789abcdef`,
      'plugin-opts': { mode: 'http', host: 'a19e5c2c58.m.ctrip.com' },
      udp: true,
    }));
    const body = inlineBody(many);
    const section = proxiesSection(body);

    expect(section).toHaveLength(many.length);
    expect(section.every((line) => line.length > 80 && line.endsWith('}'))).toBe(true);
    expect(parsedNodes(body)).toHaveLength(many.length);
  });

  it('renders nested option objects as flow on the same line', () => {
    const body = inlineBody(FLOW_NODES);

    expect(nodeLine(body, 'ss')).toContain(
      'plugin-opts: {mode: http, host: a19e5c2c58.m.ctrip.com}',
    );
    expect(nodeLine(body, 'vmess')).toContain(
      'ws-opts: {path: /ws, headers: {Host: jp1.example.com}}',
    );
    expect(nodeLine(body, 'trojan')).toContain('reality-opts: {public-key: ');
  });

  it('quotes only when YAML requires it and round-trips every value', () => {
    const tricky: ProxyNode[] = [
      {
        name: '香港, 01: 专线 #1',
        type: 'ss',
        server: 'p,q.example.com',
        port: 8388,
        cipher: 'aes-128-gcm',
        password: 'p,a:ss #wd',
      },
      {
        name: '🇸🇬 新加坡专线',
        type: 'ss',
        server: 'sg.example.com',
        port: 8388,
        cipher: 'aes-128-gcm',
        password: 'plainPwd',
        'plugin-opts': { mode: 'http', host: 'a,b.example.com' },
        'short-id': '0123',
      },
    ];
    const body = inlineBody(tricky);
    const lines = body.split('\n');

    // 逗号、`: `、`#`、形似数字的字符串必须加引号，否则回读会变值。
    expect(lines.some((line) => line.includes('name: "机场A · 香港, 01: 专线 #1"'))).toBe(true);
    expect(lines.some((line) => line.includes('server: "p,q.example.com"'))).toBe(true);
    expect(lines.some((line) => line.includes('password: "p,a:ss #wd"'))).toBe(true);
    expect(lines.some((line) => line.includes('short-id: "0123"'))).toBe(true);
    // 中文与 emoji 不需要引号。
    expect(lines.some((line) => line.includes('name: 机场A · 🇸🇬 新加坡专线, '))).toBe(true);

    // 回读后与输入节点深相等（name 只多了订阅前缀）。
    expect(parsedNodes(body)).toEqual(tricky.map((node) => ({ ...node, name: `机场A · ${node.name}` })));
  });

  it('keeps numbers and booleans typed', () => {
    const body = inlineBody(FLOW_NODES);
    const [ss, vmess] = parsedNodes(body);

    expect(ss?.port).toBe(11032);
    expect(typeof ss?.port).toBe('number');
    expect(ss?.udp).toBe(false);
    expect(typeof ss?.udp).toBe('boolean');
    expect(vmess?.alterId).toBe(0);
    expect(typeof vmess?.alterId).toBe('number');
    expect(vmess?.udp).toBe(true);
    // 类型没有被引号改成字符串。
    expect(body).toContain('port: 11032');
    expect(body).toContain('udp: false');
    expect(body).not.toContain("port: '11032'");
    expect(body).not.toContain('port: "11032"');
  });

  it('renders an empty node list as proxies: []', () => {
    const body = inlineBody([]);

    expect(body).toContain('\nproxies: []\n');
    expect(parsedNodes(body)).toEqual([]);
  });

  it('does not emit anchors or aliases for a nested object shared by two nodes', () => {
    const shared = { mode: 'http', host: 'shared.example.com' };
    const nodes: ProxyNode[] = [
      { name: 'A', type: 'ss', server: 'a.example.com', port: 1, cipher: 'aes-128-gcm', password: 'p', 'plugin-opts': shared },
      { name: 'B', type: 'ss', server: 'b.example.com', port: 2, cipher: 'aes-128-gcm', password: 'p', 'plugin-opts': shared },
    ];
    const body = inlineBody(nodes);

    // `aliasDuplicateObjects: false` 的语义要保留：不产出锚点/别名。
    expect(body).not.toMatch(/[&*]id\d{3}/);
    expect(parsedNodes(body).map((node) => node['plugin-opts'])).toEqual([shared, shared]);
  });

  /**
   * 已知边界（不是 bug，也不改值）：值里带换行符时，YAML 的 flow 上下文无法用单行表示，
   * 该节点会退化成跨行的 flow map —— 仍是合法 YAML、回读值不变，但不再满足「一节点一行」。
   * 线上实测节点的字段不含控制字符，所以只是理论边界；需求要求「仅格式化、不动值」，
   * 因此这里把行为钉住：将来若有人为了「一行」去清洗值，这条用例会失败。
   */
  it('keeps YAML valid when a value contains a newline (known one-line limitation)', () => {
    const nodes: ProxyNode[] = [
      {
        name: 'a\nb',
        type: 'ss',
        server: 'nl.example.com',
        port: 8388,
        cipher: 'aes-128-gcm',
        password: 'p',
      },
    ];
    const body = inlineBody(nodes);
    const section = proxiesSection(body);

    // 1) 值不被改写：回读后与输入节点深相等（name 只多订阅前缀）。
    expect(parsedNodes(body)).toEqual(nodes.map((node) => ({ ...node, name: `机场A · ${node.name}` })));

    // 2) 显式记录限制：该节点不是一行 —— 没有 `  - {name: …}` 这样的整行，
    //    flow map 从 `  - {` 起跨了多行。
    expect(section.some((line) => line.startsWith('  - {name: '))).toBe(false);
    expect(section[0]?.startsWith('  - {')).toBe(true);
    expect(section.length).toBeGreaterThan(nodes.length);
    expect(section.some((line) => line.endsWith('}'))).toBe(true);

    // 3) 其余段落仍是 block：proxy-groups / rules 段不含 flow 花括号。
    expect(sectionLines(body, 'proxy-groups').some((line) => line.includes('{'))).toBe(false);
    expect(sectionLines(body, 'rules').some((line) => line.includes('{'))).toBe(false);
  });
});
