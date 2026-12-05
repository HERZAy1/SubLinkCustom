/**
 * `.mrs` writer: the binary snapshot the catalog keeps for big domain lists.
 *
 * The fixture below is a real conversion produced by
 * `mihomo convert-ruleset domain yaml in.yaml out.mrs` (mihomo v1.19.34) for the same
 * pattern list, so the test pins our encoder to the decoder that actually reads it.
 */
import { describe, expect, it } from 'vitest';
import { zstdDecompressSync } from 'node:zlib';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_OPTIONS } from '../../src/shared/constants';
import type { ProfileGroup, RenderInput, RuleSetMeta } from '../../src/shared/types';
import { buildDomainMrs, mrsSupported, splitDomainPattern } from '../../src/server/catalog/mrs';
import { renderProfile } from '../../src/server/render/profile';
import { makeProfile, ruleSetMeta } from './fixtures';

/** Rows 1-6 are valid; the last three are exactly what mihomo warns about and skips. */
const FIXTURE_PATTERNS = [
  '+.example.com',
  'example.org',
  '.sub.example.net',
  '*.wild.io',
  'plain.tld',
  '+.example.com',
  'a..invalid',
  'trailing.dot.',
  'with/slash.com',
];

/** zstd-decompressed payload of mihomo's own `out.mrs` (magic + behavior + count + trie). */
const FIXTURE_INNER_BASE64 =
  'TVJTAQAAAAAAAAAABgAAAAAAAAAAAQAAAAAAAAABCEYSAAAAAAAAAAAAAAAAAqqqqqqqqqqgAGq1Wq1qqqoAAAAAAAAAO2RnbW90bHJvaWV0b2Mubi4uLmQubmVlbGVpbGxpbGFwcHdwbG1tLm1wYWEqYXh4eGVlZS4uK2J1cy4r';

const mrs = mrsSupported();

describe('mrs writer', () => {
  it.skipIf(!mrs)('reproduces mihomo byte-for-byte', () => {
    const built = buildDomainMrs(FIXTURE_PATTERNS);
    expect(built).toBeDefined();
    expect(built?.count).toBe(6);

    const inner = zstdDecompressSync(Buffer.from(built?.body ?? new Uint8Array()));
    expect(inner.toString('base64')).toBe(FIXTURE_INNER_BASE64);
    // sanity: mihomo's own header layout, so a mismatch would be readable in the failure
    expect([...inner.subarray(0, 4)]).toEqual([0x4d, 0x52, 0x53, 0x01]);
    expect(inner[4]).toBe(0); // behavior: domain
    expect(inner.readBigInt64BE(5)).toBe(6n); // count
    expect(inner.readBigInt64BE(13)).toBe(0n); // reserved "extra"
  });

  it.skipIf(!mrs)('drops every entry mihomo would reject and refuses to emit an empty set', () => {
    expect(buildDomainMrs([])).toBeUndefined();
    expect(buildDomainMrs(['a..b', 'trailing.', '/slash', ''])).toBeUndefined();
    // one duplicate counts twice, exactly like mihomo's Insert()
    expect(buildDomainMrs(['+.a.com', '+.a.com'])?.count).toBe(2);
  });

  it('parses patterns the way trie.ValidAndSplitDomain does', () => {
    expect(splitDomainPattern('+.Example.COM')).toEqual(['+', 'example', 'com']);
    expect(splitDomainPattern('example.com')).toEqual(['example', 'com']);
    expect(splitDomainPattern('.example.com')).toEqual(['', 'example', 'com']);
    expect(splitDomainPattern('*.example.com')).toEqual(['*', 'example', 'com']);
    expect(splitDomainPattern('localhost')).toEqual(['localhost']);
    for (const invalid of ['', 'a..b', 'a.com.', ' +.a.com', '+.a.com ', 'a+b.com', 'a*b.com', '+', 'a/b']) {
      expect(splitDomainPattern(invalid), invalid).toBeUndefined();
    }
  });
});

/* ------------------------- renderer wiring ------------------------- */

const BIG = ruleSetMeta({
  key: 'loyalsoldier/reject',
  name: '广告与追踪拦截',
  source: 'loyalsoldier',
  category: 'base',
  delivery: 'yaml-domain',
  kind: 'domain',
  entryCount: 203_998,
  bytes: 5_503_230,
  mrsBytes: 1_975_204,
});
const SMALL = ruleSetMeta({
  key: 'blackmatrix7/Teams',
  name: 'Microsoft Teams',
  source: 'blackmatrix7',
  delivery: 'yaml-domain',
  kind: 'domain',
  entryCount: 4,
  bytes: 160,
});
const TOKEN = 'token-abcdefghijklmnop';

const GROUPS: ProfileGroup[] = [
  { id: 'g-ads', name: '广告拦截', rulesetKeys: [BIG.key], target: 'reject', enabled: true, order: 10, includeIp: false },
  { id: 'g-teams', name: 'Teams', rulesetKeys: [SMALL.key], target: 'main', enabled: true, order: 20, includeIp: false },
];

function makeInput(catalog: Map<string, RuleSetMeta>): RenderInput {
  return {
    profile: makeProfile({
      subscriptionIds: ['sub_1'],
      groups: GROUPS,
      options: { ...DEFAULT_OPTIONS, mode: 'provider' },
    }),
    subscriptions: [{ id: 'sub_1', label: '机场A', proxies: [] }],
    catalog,
    baseUrl: 'http://127.0.0.1:8080',
  };
}

interface ProviderEntry {
  type: string;
  behavior: string;
  format: string;
  url: string;
  path: string;
  proxy?: string;
}

function providersOf(body: string): Record<string, ProviderEntry> {
  const doc = parseYaml(body) as { 'rule-providers'?: Record<string, ProviderEntry> };
  return doc['rule-providers'] ?? {};
}

describe('rule-providers with a compacted list', () => {
  const withSnapshot = new Map<string, RuleSetMeta>([
    [BIG.key, BIG],
    [SMALL.key, SMALL],
  ]);

  it('points at the .mrs twin and keeps small lists on yaml', () => {
    const rendered = renderProfile(makeInput(withSnapshot), { readyKeys: new Set([BIG.key, SMALL.key]) });
    const providers = providersOf(rendered.body);

    const ads = providers['reject'];
    expect(ads).toBeDefined();
    expect(ads?.format).toBe('mrs');
    expect(ads?.behavior).toBe('domain');
    expect(ads?.url).toBe(`http://127.0.0.1:8080/r/${TOKEN}/${BIG.key}.mrs`);
    expect(ads?.path).toBe('./rules/reject.mrs');
    // A LAN base URL must not be dialled through the tunnel.
    expect(ads?.proxy).toBe('DIRECT');

    const teams = Object.values(providers).find((entry) => entry.url.endsWith(`/${SMALL.key}`));
    expect(teams).toBeDefined();
    expect(teams?.format).toBe('yaml');
    expect(teams?.url).toBe(`http://127.0.0.1:8080/r/${TOKEN}/${SMALL.key}`);
  });

  it('leaves the yaml url alone when no snapshot exists', () => {
    const plainBig = ruleSetMeta({
      key: BIG.key,
      name: BIG.name,
      source: 'loyalsoldier',
      category: 'base',
      delivery: 'yaml-domain',
      kind: 'domain',
      entryCount: 203_998,
      bytes: 5_503_230,
    });
    const catalog = new Map<string, RuleSetMeta>([
      [BIG.key, plainBig],
      [SMALL.key, SMALL],
    ]);
    const rendered = renderProfile(makeInput(catalog), { readyKeys: new Set([BIG.key, SMALL.key]) });
    const ads = providersOf(rendered.body)['reject'];
    expect(ads?.format).toBe('yaml');
    expect(ads?.url).toBe(`http://127.0.0.1:8080/r/${TOKEN}/${BIG.key}`);
    expect(ads?.path).toBe('./rules/reject.yaml');
  });

  it('keeps the tunnel default for a public base URL', () => {
    const input: RenderInput = { ...makeInput(withSnapshot), baseUrl: 'https://sub.example.com' };
    const rendered = renderProfile(input, { readyKeys: new Set([BIG.key, SMALL.key]) });
    const ads = providersOf(rendered.body)['reject'];
    expect(ads?.proxy).toBeUndefined();
    expect(ads?.url).toBe(`https://sub.example.com/r/${TOKEN}/${BIG.key}.mrs`);
  });
});
