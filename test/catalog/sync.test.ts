import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCatalog } from '../../src/server/catalog/index.js';
import { MRS_COMPACT_MIN_BYTES, mrsSupported } from '../../src/server/catalog/mrs.js';
import { safeKey } from '../../src/server/catalog/store.js';
import type { ManifestSet } from '../../src/server/catalog/manifest.js';
import type { RuleCatalog } from '../../src/server/contracts.js';
import { BUILTIN_LOCAL_SETS } from '../../src/shared/builtin-sets.js';
import {
  ConditionalFakeFetcher,
  FakeFetcher,
  classicalDoc,
  makeTempDir,
  payloadDoc,
  primaryUrl,
  removeDir,
  testSet,
  writeManifest,
} from './helpers.js';

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

const MRS_BYTES = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x68, 0x9c, 0xf0, 0x01, 0x02, 0x03, 0xff]);

const SETS = {
  dom: testSet({ key: 'loyalsoldier/dom', source: 'loyalsoldier', delivery: 'yaml-domain', upstreamPath: 'dom.txt' }),
  cidr: testSet({ key: 'loyalsoldier/cidr', source: 'loyalsoldier', delivery: 'yaml-ipcidr', upstreamPath: 'cidr.txt' }),
  mrs: testSet({
    key: 'meta-rules/geo',
    source: 'meta-rules',
    delivery: 'mrs',
    behavior: 'domain',
    upstreamPath: 'geo/geosite/demo.mrs',
  }),
  app: testSet({
    key: 'blackmatrix7/App',
    source: 'blackmatrix7',
    delivery: 'yaml-classical',
    upstreamPath: 'rule/Clash/App/App.yaml',
  }),
} satisfies Record<string, ManifestSet>;

const URLS = {
  dom: primaryUrl('loyalsoldier', 'dom.txt'),
  cidr: primaryUrl('loyalsoldier', 'cidr.txt'),
  mrs: primaryUrl('meta-rules', 'geo/geosite/demo.mrs'),
  app: primaryUrl('blackmatrix7', 'rule/Clash/App/App.yaml'),
};

/**
 * `catalog.list()` also carries the built-in sets (`builtin/*`) — declared in code with a
 * literal payload, so they have no upstream and are never synced.
 */
const LISTED_KEYS = Object.values(SETS).length + BUILTIN_LOCAL_SETS.length;

const DOM_BODY = payloadDoc(['+.example.com', 'example.org']);
const CIDR_BODY = payloadDoc(['1.0.0.0/24', '2001:db8::/32']);
const APP_BODY = classicalDoc(['DOMAIN-SUFFIX,Example.COM', 'URL-REGEX,^https://ads']);

/** Pre-wire a fetcher with a healthy response for every fixture set. */
function healthyFetcher<T extends FakeFetcher>(fetcher: T): T {
  fetcher.set(URLS.dom, { body: DOM_BODY, headers: { etag: 'W/"dom-1"' } });
  fetcher.set(URLS.cidr, { body: CIDR_BODY, headers: { etag: 'W/"cidr-1"' } });
  fetcher.set(URLS.mrs, { bytes: MRS_BYTES, headers: { etag: 'W/"mrs-1"' } });
  fetcher.set(URLS.app, { body: APP_BODY, headers: { etag: 'W/"app-1"' } });
  return fetcher;
}

const openDirs: string[] = [];

// The sync engine logs a warning per failed key + a summary line; keep test output clean.
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(openDirs.splice(0).map((dir) => removeDir(dir)));
});

interface Harness {
  catalog: RuleCatalog;
  dir: string;
  dataDir: string;
  manifestPath: string;
}

async function setup(
  fetcher: FakeFetcher,
  sets: ManifestSet[] = Object.values(SETS),
): Promise<Harness> {
  const dir = await makeTempDir();
  openDirs.push(dir);
  const manifestPath = await writeManifest(dir, sets);
  const dataDir = path.join(dir, 'data');
  const catalog = createCatalog({ dataDir, manifestPath, fetcher });
  await catalog.init();
  return { catalog, dir, dataDir, manifestPath };
}

function reportCounts(report: { total: number; updated: number; unchanged: number; failed: number }): Record<string, number> {
  return {
    total: report.total,
    updated: report.updated,
    unchanged: report.unchanged,
    failed: report.failed,
  };
}

/* ------------------------------------------------------------------ */
/* tests                                                               */
/* ------------------------------------------------------------------ */

describe('catalog sync: happy path', () => {
  it('downloads, normalizes and persists every delivery', async () => {
    const harness = await setup(healthyFetcher(new FakeFetcher()));

    const report = await harness.catalog.sync();
    expect(reportCounts(report)).toEqual({ total: 4, updated: 4, unchanged: 0, failed: 0 });
    expect(report.entries.map((entry) => entry.status)).toEqual(['updated', 'updated', 'updated', 'updated']);
    expect(report.entries.every((entry) => typeof entry.ms === 'number')).toBe(true);
    expect(Date.parse(report.finishedAt)).toBeGreaterThanOrEqual(Date.parse(report.startedAt));

    const rulesDir = path.join(harness.dataDir, 'rules');
    const files = (await fs.readdir(rulesDir)).sort();
    expect(files).toEqual([
      'blackmatrix7__App.yaml',
      'loyalsoldier__cidr.yaml',
      'loyalsoldier__dom.yaml',
      'meta-rules__geo.mrs',
    ]);

    const stateRaw = await fs.readFile(path.join(harness.dataDir, 'catalog-state.json'), 'utf8');
    const state = JSON.parse(stateRaw) as { version: number; entries: Record<string, { sha: string; entryCount: number }> };
    expect(state.version).toBe(1);
    expect(Object.keys(state.entries).sort()).toEqual([
      'blackmatrix7/App',
      'loyalsoldier/cidr',
      'loyalsoldier/dom',
      'meta-rules/geo',
    ]);
    expect(state.entries['loyalsoldier/dom']?.entryCount).toBe(2);
    expect(state.entries['loyalsoldier/dom']?.sha).toMatch(/^[0-9a-f]{64}$/);

    // No temp files left behind by the atomic writes.
    expect(files.some((name) => name.includes('.tmp'))).toBe(false);
  });

  it('serves payloads and merged metadata through the RuleCatalog interface', async () => {
    const harness = await setup(healthyFetcher(new FakeFetcher()));
    await harness.catalog.sync();

    const dom = await harness.catalog.payload('loyalsoldier/dom');
    expect(dom).toBeDefined();
    expect(dom?.delivery).toBe('yaml-domain');
    expect(dom?.binary).toBe(false);
    expect(dom?.entryCount).toBe(2);
    expect(dom?.sha).toMatch(/^[0-9a-f]{64}$/);
    expect(dom?.bytes).toBeGreaterThan(0);
    expect(dom?.body).toContain('+.example.com');

    const mrs = await harness.catalog.payload('meta-rules/geo');
    expect(mrs?.binary).toBe(true);
    expect(mrs?.delivery).toBe('mrs');
    expect(mrs?.entryCount).toBe(0);
    expect(Buffer.from(mrs?.body ?? '', 'base64')).toEqual(Buffer.from(MRS_BYTES));

    const app = await harness.catalog.payload('blackmatrix7/App');
    expect(app?.entryCount).toBe(1);
    expect(app?.body).toContain('DOMAIN-SUFFIX,example.com');
    expect(app?.body).not.toContain('URL-REGEX');

    expect(await harness.catalog.payload('loyalsoldier/unknown')).toBeUndefined();

    const meta = harness.catalog.get('loyalsoldier/dom');
    expect(meta?.entryCount).toBe(2);
    expect(meta?.sha).toBe(dom?.sha);
    expect(meta?.fetchedAt).toBeTruthy();
    expect(meta?.upstreamUpdatedAt).toBeUndefined();

    expect(harness.catalog.list()).toHaveLength(LISTED_KEYS);
    // 内置规则集也总是 ready：载荷由字面量表合成，不依赖任何一次同步。
    expect([...harness.catalog.ready()].sort()).toEqual(
      [
        'blackmatrix7/App',
        'loyalsoldier/cidr',
        'loyalsoldier/dom',
        'meta-rules/geo',
        ...BUILTIN_LOCAL_SETS.map((set) => set.key),
      ].sort(),
    );
  });

  it('records the upstream `# UPDATED:` header in metadata', async () => {
    const harness = await setup(healthyFetcher(new FakeFetcher()));
    await harness.catalog.sync();
    expect(harness.catalog.get('blackmatrix7/App')?.upstreamUpdatedAt).toBe('2025-06-06');
  });

  it('persists state so a fresh instance needs no network', async () => {
    const harness = await setup(healthyFetcher(new FakeFetcher()));
    await harness.catalog.sync();

    const offline = new FakeFetcher();
    const second = createCatalog({
      dataDir: harness.dataDir,
      manifestPath: harness.manifestPath,
      fetcher: offline,
    });
    await second.init();

    expect(second.list()).toHaveLength(LISTED_KEYS);
    expect(second.get('loyalsoldier/dom')?.entryCount).toBe(2);
    const payload = await second.payload('loyalsoldier/dom');
    expect(payload?.body).toContain('+.example.com');
    expect(offline.calls).toHaveLength(0);
  });

  it('remembers the last sync report', async () => {
    const harness = await setup(healthyFetcher(new FakeFetcher()));
    expect(harness.catalog.lastSync()).toBeUndefined();
    const report = await harness.catalog.sync();
    expect(harness.catalog.lastSync()).toBe(report);
  });
});

describe('catalog sync: change detection', () => {
  it('short-circuits on 304 when the fetcher supports conditional requests', async () => {
    const fetcher = healthyFetcher(new ConditionalFakeFetcher());
    const harness = await setup(fetcher);

    const first = await harness.catalog.sync();
    expect(first.updated).toBe(4);

    fetcher.calls.length = 0;
    const second = await harness.catalog.sync();

    expect(reportCounts(second)).toEqual({ total: 4, updated: 0, unchanged: 4, failed: 0 });
    const conditionalCalls = fetcher.calls.filter((call) => call.kind === 'text-conditional');
    expect(conditionalCalls).toHaveLength(3); // three YAML sets, the mrs one is binary
    expect(conditionalCalls[0]?.conditional?.ifNoneMatch).toMatch(/^W\//);
    expect(fetcher.calls.some((call) => call.kind === 'bytes-conditional')).toBe(true);
  });

  it('falls back to content sha when the fetcher cannot send If-None-Match', async () => {
    const fetcher = healthyFetcher(new FakeFetcher());
    const harness = await setup(fetcher);

    await harness.catalog.sync();
    fetcher.calls.length = 0;
    const second = await harness.catalog.sync();

    expect(reportCounts(second)).toEqual({ total: 4, updated: 0, unchanged: 4, failed: 0 });
    expect(fetcher.calls.every((call) => call.kind === 'text' || call.kind === 'bytes')).toBe(true);
  });

  it('reports `updated` when the upstream content changes', async () => {
    const fetcher = healthyFetcher(new FakeFetcher());
    const harness = await setup(fetcher);
    await harness.catalog.sync();

    fetcher.set(URLS.dom, { body: payloadDoc(['+.example.com', 'example.org', 'new.example']) });
    const report = await harness.catalog.sync();

    expect(report.updated).toBe(1);
    expect(report.unchanged).toBe(3);
    expect((await harness.catalog.payload('loyalsoldier/dom'))?.entryCount).toBe(3);
  });

  it('force ignores etags and rewrites the snapshot', async () => {
    const fetcher = healthyFetcher(new ConditionalFakeFetcher());
    const harness = await setup(fetcher);
    await harness.catalog.sync();

    fetcher.calls.length = 0;
    const report = await harness.catalog.sync({ force: true });

    expect(reportCounts(report)).toEqual({ total: 4, updated: 4, unchanged: 0, failed: 0 });
    expect(fetcher.calls.some((call) => call.kind === 'text-conditional')).toBe(false);
  });
});

describe('catalog sync: failures', () => {
  it('isolates a failing key and keeps the rest of the run going', async () => {
    const fetcher = healthyFetcher(new FakeFetcher());
    fetcher.routes.delete(URLS.cidr); // answers 404 everywhere
    const harness = await setup(fetcher);

    const report = await harness.catalog.sync();

    expect(reportCounts(report)).toEqual({ total: 4, updated: 3, unchanged: 0, failed: 1 });
    const failed = report.entries.find((entry) => entry.key === 'loyalsoldier/cidr');
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toContain('HTTP 404');
    expect(failed?.error).not.toContain('?'); // no query strings leak into errors
    expect(harness.catalog.ready()).not.toContain('loyalsoldier/cidr');
    // The healthy sets are still persisted, plus the built-in ones (always ready).
    expect(harness.catalog.ready()).toHaveLength(3 + BUILTIN_LOCAL_SETS.length);
  });

  it('keeps the previous snapshot when a later sync fails', async () => {
    const fetcher = healthyFetcher(new FakeFetcher());
    const harness = await setup(fetcher);
    await harness.catalog.sync();
    const before = await harness.catalog.payload('loyalsoldier/dom');

    fetcher.set(URLS.dom, new Error('socket hang up'));
    const report = await harness.catalog.sync({ keys: ['loyalsoldier/dom'] });

    expect(report.failed).toBe(1);
    expect(report.entries[0]?.error).toContain('socket hang up');
    const after = await harness.catalog.payload('loyalsoldier/dom');
    expect(after?.body).toBe(before?.body);
    expect(after?.sha).toBe(before?.sha);
  });

  it('refuses to overwrite a snapshot with an empty payload', async () => {
    const fetcher = healthyFetcher(new FakeFetcher());
    const harness = await setup(fetcher);
    await harness.catalog.sync();

    fetcher.set(URLS.dom, { body: payloadDoc(['has space', 'also bad']) });
    const report = await harness.catalog.sync({ keys: ['loyalsoldier/dom'] });

    expect(report.failed).toBe(1);
    expect(report.entries[0]?.error).toContain('empty');
    expect((await harness.catalog.payload('loyalsoldier/dom'))?.entryCount).toBe(2);
  });

  it('reports missing manifests and invalid manifests from init()', async () => {
    const dir = await makeTempDir();
    openDirs.push(dir);
    const missing = createCatalog({
      dataDir: path.join(dir, 'data'),
      manifestPath: path.join(dir, 'nope.json'),
      fetcher: new FakeFetcher(),
    });
    await expect(missing.init()).rejects.toThrow(/manifest not found/);

    const badPath = path.join(dir, 'bad.json');
    await fs.writeFile(badPath, '{"version": 1, "sets": [{"key": "nope"}]}', 'utf8');
    const broken = createCatalog({
      dataDir: path.join(dir, 'data2'),
      manifestPath: badPath,
      fetcher: new FakeFetcher(),
    });
    await expect(broken.init()).rejects.toThrow(/invalid catalog manifest/);
  });

  it('skips keys that are not part of the manifest', async () => {
    const harness = await setup(healthyFetcher(new FakeFetcher()));
    const report = await harness.catalog.sync({ keys: ['loyalsoldier/dom', 'does/not-exist'] });

    expect(report.total).toBe(2);
    expect(report.updated).toBe(1);
    const skipped = report.entries.find((entry) => entry.key === 'does/not-exist');
    expect(skipped?.status).toBe('skipped');
  });
});

describe('catalog sync: scheduling', () => {
  it('never runs more than four fetches at once', async () => {
    const sets: ManifestSet[] = Array.from({ length: 10 }, (_, index) =>
      testSet({
        key: `loyalsoldier/file-${index}`,
        source: 'loyalsoldier',
        delivery: 'yaml-domain',
        upstreamPath: `file-${index}.txt`,
      }),
    );
    const fetcher = new FakeFetcher();
    fetcher.latencyMs = 15;
    for (let index = 0; index < 10; index += 1) {
      fetcher.set(primaryUrl('loyalsoldier', `file-${index}.txt`), { body: payloadDoc([`host-${index}.example`]) });
    }

    const harness = await setup(fetcher, sets);
    const report = await harness.catalog.sync();

    expect(report.updated).toBe(10);
    expect(fetcher.maxActive).toBeGreaterThan(1); // actually parallel
    expect(fetcher.maxActive).toBeLessThanOrEqual(4); // but capped at four
  });

  it('init is safe to call twice', async () => {
    const harness = await setup(healthyFetcher(new FakeFetcher()));
    await harness.catalog.init();
    await harness.catalog.init();
    expect(harness.catalog.list()).toHaveLength(LISTED_KEYS);
  });

  it('serializes overlapping sync runs instead of interleaving them', async () => {
    const fetcher = healthyFetcher(new FakeFetcher());
    fetcher.latencyMs = 5;
    const harness = await setup(fetcher);

    const [first, second] = await Promise.all([harness.catalog.sync(), harness.catalog.sync()]);

    expect(first.updated).toBe(4);
    expect(first.failed).toBe(0);
    // The second run starts after the first one finished, so it sees the fresh snapshots.
    expect(second.updated).toBe(0);
    expect(second.unchanged).toBe(4);
    expect(harness.catalog.list()).toHaveLength(LISTED_KEYS);

    const state = JSON.parse(
      await fs.readFile(path.join(harness.dataDir, 'catalog-state.json'), 'utf8'),
    ) as { entries: Record<string, { sha: string }> };
    expect(Object.keys(state.entries)).toHaveLength(4);
  });

  it('uses the file-name-safe key on disk', () => {
    expect(safeKey('blackmatrix7/YouTube')).toBe('blackmatrix7__YouTube');
    expect(safeKey('meta-rules/geosite-geolocation-not-cn')).toBe('meta-rules__geosite-geolocation-not-cn');
    expect(safeKey('a!b@c/d')).toBe('a__b__c__d');
  });
});

/* ------------------------------------------------------------------ */
/* mrs compaction                                                      */
/* ------------------------------------------------------------------ */

describe('catalog sync: mrs twin for big domain lists', () => {
  it.skipIf(!mrsSupported())('keeps an .mrs snapshot next to the yaml payload', async () => {
    // ~360 KB of normalized YAML, above MRS_COMPACT_MIN_BYTES (256 KB).
    const big = Array.from({ length: 14_000 }, (_, index) => `+.ad-${index}.tracker${index % 97}.example`);
    const body = payloadDoc(big);
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(MRS_COMPACT_MIN_BYTES);

    const fetcher = new FakeFetcher();
    fetcher.set(URLS.dom, { body, headers: { etag: 'W/"dom-big"' } });
    const harness = await setup(fetcher, [SETS.dom]);

    const report = await harness.catalog.sync();
    expect(report.updated).toBe(1);

    const files = (await fs.readdir(path.join(harness.dataDir, 'rules'))).sort();
    expect(files).toEqual(['loyalsoldier__dom.mrs', 'loyalsoldier__dom.yaml']);

    const meta = harness.catalog.get('loyalsoldier/dom');
    expect(meta?.entryCount).toBe(big.length);
    expect(meta?.bytes ?? 0).toBeGreaterThan(MRS_COMPACT_MIN_BYTES);
    // zstd over the LOUDS trie is far smaller than the YAML it replaces.
    expect(meta?.mrsBytes).toBeGreaterThan(0);
    expect(meta?.mrsBytes ?? Infinity).toBeLessThan((meta?.bytes ?? 0) / 2);

    const compacted = await harness.catalog.mrsPayload('loyalsoldier/dom');
    expect(compacted?.binary).toBe(true);
    expect(compacted?.delivery).toBe('mrs');
    expect(compacted?.bytes).toBe(meta?.mrsBytes);
    expect(compacted?.entryCount).toBe(big.length);

    // The YAML snapshot is still there for `inline` profiles.
    const source = await harness.catalog.payload('loyalsoldier/dom');
    expect(source?.binary).toBe(false);
    expect(source?.body).toContain('+.ad-0.tracker0.example');

    // A second run must not rewrite anything.
    const second = await harness.catalog.sync();
    expect(second.unchanged).toBe(1);
    expect((await fs.readdir(path.join(harness.dataDir, 'rules'))).sort()).toEqual(files);
  });

  it.skipIf(!mrsSupported())('leaves small lists and non-domain payloads alone', async () => {
    const harness = await setup(healthyFetcher(new FakeFetcher()));
    await harness.catalog.sync();

    const files = (await fs.readdir(path.join(harness.dataDir, 'rules'))).sort();
    expect(files.some((name) => name.endsWith('.mrs') && name.startsWith('loyalsoldier'))).toBe(false);
    expect(harness.catalog.get('loyalsoldier/dom')?.mrsBytes).toBeUndefined();
    expect(harness.catalog.get('loyalsoldier/cidr')?.mrsBytes).toBeUndefined();
    expect(await harness.catalog.mrsPayload('loyalsoldier/dom')).toBeUndefined();
  });

  it.skipIf(!mrsSupported())('rebuilds a missing snapshot on a 304 answer', async () => {
    const big = Array.from({ length: 14_000 }, (_, index) => `+.ad-${index}.tracker${index % 97}.example`);
    const fetcher = new ConditionalFakeFetcher();
    fetcher.set(URLS.dom, { body: payloadDoc(big), headers: { etag: 'W/"dom-big"' } });
    const harness = await setup(fetcher, [SETS.dom]);
    await harness.catalog.sync();

    // Simulate a snapshot written by an older release: payload on disk, no `.mrs` twin.
    const mrsPath = path.join(harness.dataDir, 'rules', 'loyalsoldier__dom.mrs');
    const statePath = path.join(harness.dataDir, 'catalog-state.json');
    expect((await fs.stat(mrsPath)).isFile()).toBe(true);
    await fs.rm(mrsPath);
    const state = JSON.parse(await fs.readFile(statePath, 'utf8')) as {
      entries: Record<string, { mrsBytes?: number }>;
    };
    const entry = state.entries['loyalsoldier/dom'];
    if (entry) delete entry.mrsBytes;
    await fs.writeFile(statePath, JSON.stringify(state, null, 2));

    const reopened = createCatalog({ dataDir: harness.dataDir, manifestPath: harness.manifestPath, fetcher });
    await reopened.init();
    const report = await reopened.sync();
    expect(report.unchanged).toBe(1);
    expect((await fs.stat(mrsPath)).isFile()).toBe(true);
    expect(reopened.get('loyalsoldier/dom')?.mrsBytes).toBeGreaterThan(0);
    expect(await reopened.mrsPayload('loyalsoldier/dom')).toBeDefined();
  });
});
