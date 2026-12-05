/**
 * 内置规则集（`builtin/*`）在 catalog 层的行为。
 *
 * 它们没有上游、不进同步，但载荷由字面量表即时合成，因此在目录、预览、provider 端点和
 * 人工条目上和普通规则集没有区别。全程临时数据目录 + 打桩 fetcher。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCatalog } from '../../src/server/catalog/index.js';
import { builtinSetMeta } from '../../src/server/catalog/builtin.js';
import { manifestSetToMeta, parseManifest } from '../../src/server/catalog/manifest.js';
import { parsePayloadDocument } from '../../src/server/catalog/normalize.js';
import type { RuleCatalog } from '../../src/server/contracts.js';
import { silentLogger } from '../../src/server/logger.js';
import { findBaseKeys } from '../../src/server/render/rules.js';
import { BUILTIN_LOCAL_SETS, builtinLocalSet } from '../../src/shared/builtin-sets.js';
import {
  FakeFetcher,
  makeTempDir,
  payloadDoc,
  primaryUrl,
  removeDir,
  testSet,
  writeManifest,
} from './helpers.js';

const UPSTREAM = testSet({
  key: 'loyalsoldier/dom',
  source: 'loyalsoldier',
  delivery: 'yaml-domain',
  upstreamPath: 'dom.txt',
});
const UPSTREAM_URL = primaryUrl('loyalsoldier', 'dom.txt');

const BUILTIN_KEYS = BUILTIN_LOCAL_SETS.map((set) => set.key);
const MS_CN = builtinLocalSet('builtin/microsoft-cn');
const APPLE_CN = builtinLocalSet('builtin/apple-cn');

const openDirs: string[] = [];

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(openDirs.splice(0).map((dir) => removeDir(dir)));
});

interface Harness {
  catalog: RuleCatalog;
  fetcher: FakeFetcher;
  dir: string;
  dataDir: string;
  manifestPath: string;
}

async function setup(): Promise<Harness> {
  const dir = await makeTempDir();
  openDirs.push(dir);
  const manifestPath = await writeManifest(dir, [UPSTREAM]);
  const dataDir = path.join(dir, 'data');
  const fetcher = new FakeFetcher();
  fetcher.set(UPSTREAM_URL, { body: payloadDoc(['+.example.com']) });
  const catalog = createCatalog({ dataDir, manifestPath, fetcher, logger: silentLogger() });
  await catalog.init();
  return { catalog, fetcher, dir, dataDir, manifestPath };
}

describe('builtin sets in the catalog', () => {
  it('lists them as first-class catalog entries with exact metadata', async () => {
    const { catalog } = await setup();

    for (const builtin of BUILTIN_LOCAL_SETS) {
      const meta = catalog.get(builtin.key);
      expect(meta, builtin.key).toBeDefined();
      expect(meta?.source).toBe('builtin');
      expect(meta?.name).toBe(builtin.name);
      expect(meta?.category).toBe(builtin.category);
      // 条数是精确的（表里有多少就是多少），不再是客户端数据的估计值。
      expect(meta?.entryCount).toBe(builtin.entries.length);
      expect(meta?.delivery).toBe('yaml-domain');
      expect(meta?.kind).toBe('domain');
      // 载荷真实存在，所以大小和 sha 都有值；但没有上游文件、没有同步时间。
      expect(meta?.bytes).toBeGreaterThan(0);
      expect(meta?.sha).toBeTruthy();
      expect(meta?.upstreamPath).toBe('');
      expect(meta?.fetchedAt).toBeUndefined();
      expect(meta?.upstreamUpdatedAt).toBeUndefined();
    }

    // 上游目录 + 内置规则集，自定义的排在最后（这里没有）。
    expect(catalog.list().map((meta) => meta.key)).toEqual([UPSTREAM.key, ...BUILTIN_KEYS]);
  });

  it('serves a synthesized yaml-domain payload with one suffix per entry', async () => {
    const { catalog } = await setup();

    for (const builtin of [MS_CN, APPLE_CN]) {
      if (!builtin) throw new Error('missing built-in fixture');
      const payload = await catalog.payload(builtin.key);
      expect(payload, builtin.key).toBeDefined();
      expect(payload?.delivery).toBe('yaml-domain');
      expect(payload?.binary).toBe(false);
      expect(payload?.entryCount).toBe(builtin.entries.length);
      expect(payload?.sha).toBe(builtinSetMeta(builtin).sha);
      // 正文就是这张表：每个后缀一行，`+.` 前缀（= 域名及其子域）。
      expect(parsePayloadDocument(payload?.body ?? '')).toEqual(
        builtin.entries.map((entry) => `+.${entry}`),
      );
      // 没有 `.mrs` 快照：正文只有几十行，直接交付 YAML。
      expect(await catalog.mrsPayload(builtin.key)).toBeUndefined();
    }
  });

  it('counts them as ready so provider mode can point a RULE-SET at them', async () => {
    const { catalog } = await setup();
    await catalog.sync();

    expect([...catalog.ready()].sort()).toEqual([UPSTREAM.key, ...BUILTIN_KEYS].sort());
  });

  it('never fetches them, even when the sync is asked for them explicitly', async () => {
    const { catalog, fetcher } = await setup();
    await catalog.sync();
    expect(fetcher.calls).toHaveLength(1);
    expect(fetcher.calls[0]?.url).toBe(UPSTREAM_URL);

    fetcher.calls.length = 0;
    const report = await catalog.sync({ keys: [...BUILTIN_KEYS], force: true });

    expect(report.total).toBe(BUILTIN_KEYS.length);
    expect(report.updated).toBe(0);
    expect(report.failed).toBe(0);
    // 每个内置规则集都被跳过（没有上游可拉）：一表一项，不管表里现在有几张。
    expect(report.entries.map((entry) => entry.status)).toEqual(BUILTIN_KEYS.map(() => 'skipped'));
    expect(fetcher.calls).toHaveLength(0);
    // A whole-catalog run does not touch them either.
    await catalog.sync();
    expect(fetcher.calls).toHaveLength(1);
  });
});

describe('builtin sets and manual entries (人工条目)', () => {
  it('accepts overlays and merges them into the synthesized payload', async () => {
    const { catalog } = await setup();
    const key = 'builtin/microsoft-cn';

    const view = await catalog.setOverlay(key, ['DOMAIN-SUFFIX,office.cn', 'IP-CIDR,1.2.3.0/24']);
    expect(view.entries).toEqual(['DOMAIN-SUFFIX,office.cn', 'IP-CIDR,1.2.3.0/24']);
    expect(await catalog.overlay(key)).toMatchObject({
      key,
      entries: ['DOMAIN-SUFFIX,office.cn', 'IP-CIDR,1.2.3.0/24'],
    });
    // 徽标数据来自重建后的索引。
    expect(catalog.get(key)?.overlayCount).toBe(2);

    const payload = await catalog.payload(key);
    // 合并后的正文是完整规则行，因此按 `yaml-classical` 交付（`behavior` 必须跟着变）。
    expect(payload?.delivery).toBe('yaml-classical');
    expect(payload?.entryCount).toBe((MS_CN?.entries.length ?? 0) + 2);
    const entries = parsePayloadDocument(payload?.body ?? '');
    expect(entries.slice(0, 3)).toEqual([
      'DOMAIN-SUFFIX,aadrm.cn',
      'DOMAIN-SUFFIX,apihub-internal.cn',
      'DOMAIN-SUFFIX,appserviceenvironment.cn',
    ]);
    expect(entries.slice(-2)).toEqual(['DOMAIN-SUFFIX,office.cn', 'IP-CIDR,1.2.3.0/24']);
  });

  it('clears the overlay and falls back to the plain payload', async () => {
    const { catalog } = await setup();
    const key = 'builtin/apple-cn';

    await catalog.setOverlay(key, ['DOMAIN-SUFFIX,x.ai']);
    await catalog.setOverlay(key, []);

    expect(await catalog.overlay(key)).toEqual({ key, entries: [] });
    expect(catalog.get(key)?.overlayCount).toBeUndefined();
    const payload = await catalog.payload(key);
    expect(payload?.delivery).toBe('yaml-domain');
    expect(payload?.entryCount).toBe(APPLE_CN?.entries.length ?? 0);
    expect(payload?.body).not.toContain('x.ai');
  });

  it('keeps manual entries across a restart', async () => {
    const { catalog, dataDir, manifestPath } = await setup();
    await catalog.setOverlay('builtin/apple-cn', ['DOMAIN-SUFFIX,x.ai']);

    const reopened = createCatalog({
      dataDir,
      manifestPath,
      fetcher: new FakeFetcher(),
      logger: silentLogger(),
    });
    await reopened.init();

    expect(reopened.get('builtin/apple-cn')?.overlayCount).toBe(1);
    expect((await reopened.payload('builtin/apple-cn'))?.body).toContain('DOMAIN-SUFFIX,x.ai');
  });
});

describe('builtin sets vs the shipped manifest', () => {
  it('keeps them out of catalog/catalog.json and leaves the base layer untouched', async () => {
    const url = new URL('../../catalog/catalog.json', import.meta.url);
    const manifest = parseManifest(JSON.parse(await fs.readFile(fileURLToPath(url), 'utf8')));
    const upstream = manifest.sets.map(manifestSetToMeta);

    // 内置规则集只活在代码里：清单里出现同名 key（或者列进 builtin 来源）就会和表打架。
    expect(manifest.sets.some((set) => set.source === 'builtin')).toBe(false);
    const shipped = new Set(upstream.map((meta) => meta.key));
    for (const key of BUILTIN_KEYS) expect(shipped.has(key), key).toBe(false);

    // 新增一块内置规则集不能改变基础层（private / ads / cn IP）的选择。
    expect(
      findBaseKeys([...upstream, ...BUILTIN_LOCAL_SETS.map((set) => builtinSetMeta(set))]),
    ).toEqual(findBaseKeys(upstream));
  });
});
