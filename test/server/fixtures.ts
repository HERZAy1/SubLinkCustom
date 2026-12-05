/**
 * Test helpers: fake catalogs, profiles and payloads that mirror the real
 * `RuleCatalog` / `Profile` contracts without touching the network.
 */
import type { RuleCatalog } from '../../src/server/contracts';
import type {
  Profile,
  ProfileConfig,
  RulePayload,
  RuleSetMeta,
  Subscription,
} from '../../src/shared/types';
import { newProfileConfig } from '../../src/shared/constants';
import { builtinLocalSet } from '../../src/shared/builtin-sets';
import { builtinSetPayload } from '../../src/server/catalog/builtin';

export function ruleSetMeta(
  partial: Partial<RuleSetMeta> & Pick<RuleSetMeta, 'key' | 'name'>,
): RuleSetMeta {
  return {
    source: 'blackmatrix7',
    category: 'other',
    upstreamPath: `rule/Clash/${partial.name}/${partial.name}.yaml`,
    delivery: 'yaml-domain',
    kind: 'domain',
    entryCount: 10,
    ...partial,
  };
}

export function baseMeta(): RuleSetMeta[] {
  return [
    ruleSetMeta({
      key: 'loyalsoldier/private',
      name: 'private',
      source: 'loyalsoldier',
      category: 'base',
      delivery: 'yaml-domain',
      kind: 'domain',
    }),
    ruleSetMeta({
      key: 'loyalsoldier/reject',
      name: 'reject',
      source: 'loyalsoldier',
      category: 'base',
      delivery: 'yaml-classical',
      kind: 'classical',
    }),
    ruleSetMeta({
      key: 'loyalsoldier/cncidr',
      name: 'cncidr',
      source: 'loyalsoldier',
      category: 'base',
      delivery: 'yaml-ipcidr',
      kind: 'ipcidr',
      behavior: 'ipcidr',
      entryCount: 900,
    }),
  ];
}

export function appMeta(): RuleSetMeta[] {
  return [
    ruleSetMeta({
      key: 'blackmatrix7/YouTube',
      name: 'YouTube',
      category: 'streaming',
      delivery: 'yaml-domain',
      kind: 'domain',
      entryCount: 183,
    }),
    ruleSetMeta({
      key: 'blackmatrix7/Telegram',
      name: 'Telegram',
      category: 'social',
      delivery: 'yaml-classical',
      kind: 'classical',
      entryCount: 42,
    }),
    ruleSetMeta({
      key: 'blackmatrix7/Netflix',
      name: 'Netflix',
      category: 'streaming',
      delivery: 'yaml-ipcidr',
      kind: 'ipcidr',
      behavior: 'ipcidr',
      entryCount: 1115,
    }),
  ];
}

export function payloadFor(meta: RuleSetMeta): RulePayload {
  // 内置规则集（`builtin/*`）的载荷由字面量表合成：假目录照抄真实目录的交付形态，
  // 否则「provider 模式为它发一个真实 rule-provider」这类断言就只是自说自话。
  const builtin = builtinLocalSet(meta.key);
  if (builtin) return builtinSetPayload(builtin);
  // Domain payloads mirror the real v2ray-style lists: `+.` suffix, exact host, bare TLD.
  const body =
    meta.delivery === 'yaml-classical'
      ? 'payload:\n  - "DOMAIN,example.org"\n  - "IP-CIDR,10.1.2.3/32,no-resolve"\n'
      : meta.kind === 'ipcidr'
        ? 'payload:\n  - 1.2.3.0/24\n  - 5.6.7.0/24\n'
        : 'payload:\n  - +.youtube.com\n  - googlevideo.com\n  - yt3\n';
  return {
    key: meta.key,
    delivery: meta.delivery,
    body,
    binary: false,
    entryCount: meta.entryCount,
    sha: `sha-${meta.key}`,
    bytes: body.length,
    fetchedAt: new Date('2026-11-26T00:00:00Z').toISOString(),
  };
}

export interface FakeCatalogOptions {
  payloads?: boolean;
  lastSync?: boolean;
  /** Keys that also expose an `.mrs` snapshot (`/r/:token/:key.mrs`). */
  mrsKeys?: string[];
}

export function createFakeCatalog(
  sets: RuleSetMeta[],
  options: FakeCatalogOptions = {},
): RuleCatalog {
  const map = new Map(sets.map((meta) => [meta.key, meta]));
  const payloads = new Map<string, RulePayload>();
  if (options.payloads) {
    for (const meta of sets) payloads.set(meta.key, payloadFor(meta));
  }
  const mrsKeys = new Set(options.mrsKeys ?? []);
  return {
    init: async () => undefined,
    list: () => [...map.values()],
    get: (key: string) => map.get(key),
    payload: async (key: string) => payloads.get(key),
    mrsPayload: async (key: string) => {
      if (!mrsKeys.has(key)) return undefined;
      return {
        key,
        delivery: 'mrs',
        body: Buffer.from('mrs-demo').toString('base64'),
        binary: true,
        entryCount: 1,
        sha: `mrs-${key}`,
        bytes: 8,
        fetchedAt: '2026-11-26T00:00:00.000Z',
      };
    },
    ready: () => [...payloads.keys()],
    sync: async () => ({
      startedAt: new Date('2026-11-26T00:00:00Z').toISOString(),
      finishedAt: new Date('2026-11-26T00:00:10Z').toISOString(),
      total: 0,
      updated: 0,
      unchanged: 0,
      failed: 0,
      entries: [],
    }),
    lastSync: () =>
      options.lastSync
        ? {
            startedAt: new Date('2026-11-26T00:00:00Z').toISOString(),
            finishedAt: new Date('2026-11-26T00:00:10Z').toISOString(),
            total: 1,
            updated: 1,
            unchanged: 0,
            failed: 0,
            entries: [{ key: 'blackmatrix7/YouTube', status: 'updated', entryCount: 183, ms: 12 }],
          }
        : undefined,
    // The fake catalog is read-only: custom ruleset tests use the real `createCatalog`.
    createCustom: async () => {
      throw new Error('fake catalog is read-only');
    },
    updateCustom: async () => {
      throw new Error('fake catalog is read-only');
    },
    deleteCustom: async () => false,
    // 人工条目由 `RenderExtras.overlayEntries` 直接喂给渲染器，这个假目录永远没有存量。
    overlay: async (key: string) => ({ key, entries: [] }),
    setOverlay: async () => {
      throw new Error('fake catalog is read-only');
    },
  };
}

export function makeProfile(overrides: Partial<ProfileConfig> = {}, id = 'prf_test'): Profile {
  const base = newProfileConfig('测试配置', []);
  const config: ProfileConfig = {
    ...base,
    ...overrides,
    options: { ...base.options, ...(overrides.options ?? {}) },
    regions: overrides.regions ?? base.regions,
    groups: overrides.groups ?? base.groups,
  };
  return {
    id,
    name: config.name,
    token: 'token-abcdefghijklmnop',
    config,
    createdAt: new Date('2026-11-26T00:00:00Z').toISOString(),
    updatedAt: new Date('2026-11-26T00:00:00Z').toISOString(),
  };
}

export function makeSubscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 'sub_1',
    label: '机场A',
    sourceKind: 'paste',
    sourceEnc: 'v1.iv.tag.data',
    sourceHint: 'https://example.com/***',
    createdAt: new Date('2026-11-26T00:00:00Z').toISOString(),
    updatedAt: new Date('2026-11-26T00:00:00Z').toISOString(),
    lastFetchAt: new Date('2026-11-26T00:00:00Z').toISOString(),
    status: 'ok',
    proxyCount: 1,
    proxies: [{ name: '香港01', type: 'ss', server: '1.1.1.1', port: 8388, cipher: 'aes-128-gcm', password: 'x' }],
    hosts: { 'node.example.com': 'edge.example.net' },
    userinfo: { upload: 100, download: 200, total: 1000, expire: 1900000000 },
    ...overrides,
  };
}
