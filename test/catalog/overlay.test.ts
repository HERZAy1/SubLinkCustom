/**
 * 规则集人工条目（overlay）在 catalog 层的行为：CRUD、与上游快照的合并、重启后仍在、
 * 校验失败、`.mrs` 抑制，以及「同步不覆盖人工条目」。全程用临时数据目录 + 打桩 fetcher，
 * 不访问网络。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCatalog } from '../../src/server/catalog/index.js';
import { CUSTOM_LIMITS } from '../../src/server/catalog/custom.js';
import { OverlayError } from '../../src/server/catalog/overlay.js';
import { mrsSupported } from '../../src/server/catalog/mrs.js';
import { parsePayloadDocument } from '../../src/server/catalog/normalize.js';
import type { RuleCatalog } from '../../src/server/contracts.js';
import { silentLogger } from '../../src/server/logger.js';
import {
  FakeFetcher,
  classicalDoc,
  makeTempDir,
  payloadDoc,
  primaryUrl,
  removeDir,
  testSet,
  writeManifest,
} from './helpers.js';

const DOM_SET = testSet({
  key: 'loyalsoldier/dom',
  source: 'loyalsoldier',
  delivery: 'yaml-domain',
  upstreamPath: 'dom.txt',
});
const DOM_URL = primaryUrl('loyalsoldier', 'dom.txt');
const DOM_BODY = payloadDoc(['+.example.com', 'example.net']);

const CLASSICAL_SET = testSet({
  key: 'blackmatrix7/YouTube',
  source: 'blackmatrix7',
  delivery: 'yaml-classical',
  upstreamPath: 'rule/Clash/YouTube/YouTube.yaml',
});
const CLASSICAL_URL = primaryUrl('blackmatrix7', 'rule/Clash/YouTube/YouTube.yaml');
const CLASSICAL_BODY = classicalDoc(['DOMAIN-SUFFIX,youtube.com', 'IP-CIDR,10.0.0.0/8,no-resolve']);

const CIDR_SET = testSet({
  key: 'loyalsoldier/cidr',
  source: 'loyalsoldier',
  delivery: 'yaml-ipcidr',
  upstreamPath: 'cidr.txt',
});
const CIDR_URL = primaryUrl('loyalsoldier', 'cidr.txt');
const CIDR_BODY = payloadDoc(['1.2.3.0/24']);

const MRS_SET = testSet({
  key: 'meta-rules/geosite-youtube',
  source: 'meta-rules',
  delivery: 'mrs',
  upstreamPath: 'geo/geosite/youtube.mrs',
  behavior: 'domain',
});
const MRS_URL = primaryUrl('meta-rules', 'geo/geosite/youtube.mrs');

const openDirs: string[] = [];

beforeEach(() => {
  // The sync engine logs a summary line; keep the test output readable.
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

function makeFetcher(): FakeFetcher {
  const fetcher = new FakeFetcher();
  fetcher.set(DOM_URL, { body: DOM_BODY });
  fetcher.set(CLASSICAL_URL, { body: CLASSICAL_BODY });
  fetcher.set(CIDR_URL, { body: CIDR_BODY });
  fetcher.set(MRS_URL, { bytes: new TextEncoder().encode('mrs-binary-demo') });
  return fetcher;
}

async function setup(synced = true): Promise<Harness> {
  const dir = await makeTempDir();
  openDirs.push(dir);
  const manifestPath = await writeManifest(dir, [DOM_SET, CLASSICAL_SET, CIDR_SET, MRS_SET]);
  const dataDir = path.join(dir, 'data');
  const fetcher = makeFetcher();
  const catalog = createCatalog({ dataDir, manifestPath, fetcher, logger: silentLogger() });
  await catalog.init();
  if (synced) await catalog.sync();
  return { catalog, fetcher, dir, dataDir, manifestPath };
}

interface OverlayFile {
  version: number;
  items: { key: string; entries: string[]; createdAt: string; updatedAt: string }[];
}

async function readOverlayFile(dataDir: string): Promise<OverlayFile> {
  return JSON.parse(
    await fs.readFile(path.join(dataDir, 'ruleset-overlays.json'), 'utf8'),
  ) as OverlayFile;
}

/** Run a write that must fail and return the typed, human-readable error. */
async function invalidOverlay(catalog: RuleCatalog, entries: unknown): Promise<OverlayError> {
  const error = await catalog
    .setOverlay('loyalsoldier/dom', entries as string[])
    .catch((err: unknown) => err);
  expect(error).toBeInstanceOf(OverlayError);
  return error as OverlayError;
}

/* ------------------------------------------------------------------ */
/* CRUD 与合并                                                         */
/* ------------------------------------------------------------------ */

describe('ruleset overlays: CRUD and payload merge', () => {
  it('stores manual entries and merges them into the served payload', async () => {
    const { catalog, dataDir } = await setup();
    expect(catalog.get('loyalsoldier/dom')?.overlayCount).toBeUndefined();
    const before = await catalog.payload('loyalsoldier/dom');
    expect(before?.delivery).toBe('yaml-domain');

    const view = await catalog.setOverlay('loyalsoldier/dom', [
      'DOMAIN-SUFFIX,X.AI',
      '',
      '# 注释行不进入规则集',
      'IP-CIDR,1.2.3.0/24,no-resolve',
      'GEOSITE,telegram',
    ]);
    expect(view.key).toBe('loyalsoldier/dom');
    // 去空行注释、域名取值小写、保序：任意合法规则行都能加（不只是域名）。
    expect(view.entries).toEqual([
      'DOMAIN-SUFFIX,x.ai',
      'IP-CIDR,1.2.3.0/24,no-resolve',
      'GEOSITE,telegram',
    ]);
    expect(Number.isNaN(Date.parse(view.updatedAt ?? ''))).toBe(false);

    expect(catalog.get('loyalsoldier/dom')?.overlayCount).toBe(3);
    // `list()` 是 `/api/catalog` 的数据源，徽标数字必须一致。
    expect(catalog.list().find((set) => set.key === 'loyalsoldier/dom')?.overlayCount).toBe(3);

    const merged = await catalog.payload('loyalsoldier/dom');
    // `yaml-domain` 的裸域名先按 mihomo 语义改写成规则行，人工条目追加在末尾。
    expect(merged?.delivery).toBe('yaml-classical');
    expect(merged?.binary).toBe(false);
    expect(parsePayloadDocument(merged?.body ?? '')).toEqual([
      'DOMAIN-SUFFIX,example.com',
      'DOMAIN,example.net',
      'DOMAIN-SUFFIX,x.ai',
      'IP-CIDR,1.2.3.0/24,no-resolve',
      'GEOSITE,telegram',
    ]);
    expect(merged?.entryCount).toBe(5);
    expect(merged?.bytes).toBe(Buffer.byteLength(merged?.body ?? '', 'utf8'));
    expect(merged?.sha).toMatch(/^[0-9a-f]{64}$/);
    // sha 变化 ⇒ provider 的 ETag 跟着变，客户端才会重新拉取。
    expect(merged?.sha).not.toBe(before?.sha);

    const file = await readOverlayFile(dataDir);
    expect(file.version).toBe(1);
    expect(file.items).toHaveLength(1);
    expect(file.items[0]).toMatchObject({
      key: 'loyalsoldier/dom',
      entries: view.entries,
    });
    expect(file.items[0]?.createdAt).toBe(file.items[0]?.updatedAt);

    expect(await catalog.overlay('loyalsoldier/dom')).toEqual(view);
  });

  it('converts CIDR lists into rule lines before appending manual entries', async () => {
    const { catalog } = await setup();
    await catalog.setOverlay('loyalsoldier/cidr', ['DOMAIN-SUFFIX,x.ai']);

    const payload = await catalog.payload('loyalsoldier/cidr');
    expect(payload?.delivery).toBe('yaml-classical');
    expect(parsePayloadDocument(payload?.body ?? '')).toEqual([
      'IP-CIDR,1.2.3.0/24,no-resolve',
      'DOMAIN-SUFFIX,x.ai',
    ]);
  });

  it('appends to classical lists and drops an entry the upstream already has', async () => {
    const { catalog } = await setup();
    await catalog.setOverlay('blackmatrix7/YouTube', [
      'DOMAIN-SUFFIX,youtube.com',
      'DOMAIN,yt.example',
    ]);

    const payload = await catalog.payload('blackmatrix7/YouTube');
    expect(payload?.delivery).toBe('yaml-classical');
    // 精确行去重：上游已有的 `DOMAIN-SUFFIX,youtube.com` 不会被写第二遍。
    expect(parsePayloadDocument(payload?.body ?? '')).toEqual([
      'DOMAIN-SUFFIX,youtube.com',
      'IP-CIDR,10.0.0.0/8,no-resolve',
      'DOMAIN,yt.example',
    ]);
    expect(payload?.entryCount).toBe(3);
    // 徽标按用户真正写入的行数算，不按合并后的去重结果。
    expect(catalog.get('blackmatrix7/YouTube')?.overlayCount).toBe(2);
  });

  it('replaces entries on the next PUT and clears them with an empty array', async () => {
    const { catalog, dataDir } = await setup();
    const first = await catalog.setOverlay('loyalsoldier/dom', ['DOMAIN,a.ai']);
    const firstFile = await readOverlayFile(dataDir);
    const createdAt = firstFile.items[0]?.createdAt;

    const second = await catalog.setOverlay('loyalsoldier/dom', ['DOMAIN,b.ai']);
    expect(second.entries).toEqual(['DOMAIN,b.ai']);
    expect(Date.parse(second.updatedAt ?? '')).toBeGreaterThan(Date.parse(first.updatedAt ?? ''));

    const file = await readOverlayFile(dataDir);
    expect(file.items).toHaveLength(1);
    expect(file.items[0]?.createdAt).toBe(createdAt);
    expect(file.items[0]?.updatedAt).toBe(second.updatedAt);
    expect(file.items[0]?.entries).toEqual(['DOMAIN,b.ai']);

    // 空数组 = 清除：整条记录删掉，不留空壳。
    expect(await catalog.setOverlay('loyalsoldier/dom', [])).toEqual({
      key: 'loyalsoldier/dom',
      entries: [],
    });
    expect((await readOverlayFile(dataDir)).items).toEqual([]);
    expect(catalog.get('loyalsoldier/dom')?.overlayCount).toBeUndefined();
    expect(await catalog.overlay('loyalsoldier/dom')).toEqual({
      key: 'loyalsoldier/dom',
      entries: [],
    });
    // 清空后回到上游原样交付（`yaml-domain`，没有改写）。
    const payload = await catalog.payload('loyalsoldier/dom');
    expect(payload?.delivery).toBe('yaml-domain');
    expect(parsePayloadDocument(payload?.body ?? '')).toEqual(['+.example.com', 'example.net']);
  });

  it('keeps manual entries across a restart', async () => {
    const harness = await setup();
    const saved = await harness.catalog.setOverlay('loyalsoldier/dom', [
      'DOMAIN-SUFFIX,persisted.ai',
      '# 注释',
    ]);

    const reopened = createCatalog({
      dataDir: harness.dataDir,
      manifestPath: harness.manifestPath,
      fetcher: makeFetcher(),
      logger: silentLogger(),
    });
    await reopened.init();

    expect(await reopened.overlay('loyalsoldier/dom')).toEqual(saved);
    expect(reopened.get('loyalsoldier/dom')?.overlayCount).toBe(1);
    const payload = await reopened.payload('loyalsoldier/dom');
    expect(parsePayloadDocument(payload?.body ?? '')).toContain('DOMAIN-SUFFIX,persisted.ai');
  });

  it('treats a missing or corrupt overlay file as "no manual entries"', async () => {
    const harness = await setup();
    const overlayPath = path.join(harness.dataDir, 'ruleset-overlays.json');
    await expect(fs.stat(overlayPath)).rejects.toThrow();
    expect(harness.catalog.get('loyalsoldier/dom')?.overlayCount).toBeUndefined();

    await fs.writeFile(overlayPath, '{ not json', 'utf8');
    const reopened = createCatalog({
      dataDir: harness.dataDir,
      manifestPath: harness.manifestPath,
      fetcher: makeFetcher(),
      logger: silentLogger(),
    });
    await expect(reopened.init()).resolves.toBeUndefined();
    expect(reopened.get('loyalsoldier/dom')?.overlayCount).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

describe('ruleset overlays: validation', () => {
  it('shares the custom-ruleset entry rules (type whitelist, no target, limits)', async () => {
    const { catalog, dataDir } = await setup();
    const cases: { entries: unknown; detail: string }[] = [
      { entries: ['URL-REGEX,^https://ads\\.example'], detail: '规则类型不支持' },
      { entries: ['DOMAIN-SUFFIX,x.ai,我的分组'], detail: '第三段' },
      { entries: ['MATCH,DIRECT'], detail: 'MATCH' },
      { entries: ['not-a-rule'], detail: '格式无效' },
      { entries: ['DOMAIN-SUFFIX'], detail: '缺少取值' },
      { entries: [`DOMAIN,${'a'.repeat(CUSTOM_LIMITS.lineChars)}`], detail: '超长' },
      {
        entries: Array.from({ length: CUSTOM_LIMITS.entries + 1 }, (_, index) => `DOMAIN,h${index}.example`),
        detail: '最多 2000 行',
      },
      {
        // 1500 行 × ~95 bytes ≈ 142 KB：行数与单行长度都合规，只有总字节超了。
        entries: Array.from({ length: 1500 }, (_, index) => `DOMAIN-SUFFIX,${index}${'a'.repeat(80)}.ai`),
        detail: '128 KB',
      },
      { entries: ['# only comments', '   ', ''], detail: '不能为空' },
      { entries: 'not-an-array', detail: '字符串数组' },
    ];

    for (const item of cases) {
      const error = await invalidOverlay(catalog, item.entries);
      expect(error.code).toBe('invalid');
      expect(error.message, String(item.detail)).toContain(item.detail);
      expect(error.message).toMatch(/[\u4e00-\u9fa5]/);
    }

    // 失败的写入没有落盘。
    await expect(fs.stat(path.join(dataDir, 'ruleset-overlays.json'))).rejects.toThrow();
    expect(catalog.get('loyalsoldier/dom')?.overlayCount).toBeUndefined();
  });

  it('refuses unknown keys and custom rulesets', async () => {
    const { catalog } = await setup();

    const unknown = await catalog
      .setOverlay('nope/nope', ['DOMAIN,a.ai'])
      .catch((err: unknown) => err);
    expect(unknown).toBeInstanceOf(OverlayError);
    expect((unknown as OverlayError).code).toBe('not_found');
    expect((unknown as OverlayError).message).toContain('不存在');

    const custom = await catalog.createCustom({ name: 'Patch', entries: ['DOMAIN,x.ai'] });
    const error = await catalog
      .setOverlay(custom.key, ['DOMAIN,y.ai'])
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(OverlayError);
    expect((error as OverlayError).code).toBe('invalid');
    expect((error as OverlayError).message).toContain('自定义规则集');
    expect(await catalog.overlay(custom.key)).toEqual({ key: custom.key, entries: [] });
  });
});

/* ------------------------------------------------------------------ */
/* 与同步的关系                                                        */
/* ------------------------------------------------------------------ */

describe('ruleset overlays: sync isolation', () => {
  it('keeps manual entries when the upstream list is re-synced', async () => {
    const harness = await setup();
    const saved = await harness.catalog.setOverlay('loyalsoldier/dom', [
      'DOMAIN-SUFFIX,safe.ai',
    ]);
    const overlayPath = path.join(harness.dataDir, 'ruleset-overlays.json');
    const before = await fs.readFile(overlayPath, 'utf8');

    // 上游换了一份内容：同步会重写 rules/ 与 catalog-state.json，但绝不碰 overlay 文件。
    harness.fetcher.set(DOM_URL, { body: payloadDoc(['+.fresh.example']) });
    const report = await harness.catalog.sync();
    expect(report.updated).toBe(1);
    expect(report.failed).toBe(0);

    expect(await fs.readFile(overlayPath, 'utf8')).toBe(before);
    expect(await harness.catalog.overlay('loyalsoldier/dom')).toEqual(saved);
    expect(harness.catalog.get('loyalsoldier/dom')?.overlayCount).toBe(1);

    const payload = await harness.catalog.payload('loyalsoldier/dom');
    expect(parsePayloadDocument(payload?.body ?? '')).toEqual([
      'DOMAIN-SUFFIX,fresh.example',
      'DOMAIN-SUFFIX,safe.ai',
    ]);
  });

  it.skipIf(!mrsSupported())('drops the derived .mrs snapshot while manual entries exist', async () => {
    // ~360 KB 规范化 YAML，高于 `MRS_COMPACT_MIN_BYTES`，同步会额外生成 `.mrs` 快照。
    const big = Array.from({ length: 14_000 }, (_, index) => `+.ad-${index}.tracker${index % 97}.example`);
    const dir = await makeTempDir();
    openDirs.push(dir);
    const manifestPath = await writeManifest(dir, [DOM_SET]);
    const dataDir = path.join(dir, 'data');
    const fetcher = new FakeFetcher();
    fetcher.set(DOM_URL, { body: payloadDoc(big) });
    const catalog = createCatalog({ dataDir, manifestPath, fetcher, logger: silentLogger() });
    await catalog.init();
    await catalog.sync();
    expect(await catalog.mrsPayload('loyalsoldier/dom')).toBeDefined();

    await catalog.setOverlay('loyalsoldier/dom', ['DOMAIN-SUFFIX,manual.example']);
    // `.mrs` 里没有人工条目：交付回落到 YAML。
    expect(await catalog.mrsPayload('loyalsoldier/dom')).toBeUndefined();
    const payload = await catalog.payload('loyalsoldier/dom');
    expect(payload?.delivery).toBe('yaml-classical');
    expect(payload?.entryCount).toBe(big.length + 1);
    expect(parsePayloadDocument(payload?.body ?? '').at(-1)).toBe('DOMAIN-SUFFIX,manual.example');

    // 清除人工条目后 `.mrs` 交付恢复。
    await catalog.setOverlay('loyalsoldier/dom', []);
    expect(await catalog.mrsPayload('loyalsoldier/dom')).toBeDefined();
  });

  it('keeps an upstream binary .mrs ruleset binary and still accepts manual entries', async () => {
    const { catalog } = await setup();
    const before = await catalog.payload('meta-rules/geosite-youtube');
    expect(before?.binary).toBe(true);
    expect(before?.delivery).toBe('mrs');

    await catalog.setOverlay('meta-rules/geosite-youtube', ['DOMAIN-SUFFIX,yt.example']);
    expect(catalog.get('meta-rules/geosite-youtube')?.overlayCount).toBe(1);

    // 二进制载荷无法合并：原样交付，人工条目由渲染层紧跟在 provider 规则之后内联。
    const after = await catalog.payload('meta-rules/geosite-youtube');
    expect(after?.binary).toBe(true);
    expect(after?.delivery).toBe('mrs');
    expect(after?.sha).toBe(before?.sha);
    expect(await catalog.mrsPayload('meta-rules/geosite-youtube')).toBeUndefined();
  });
});
