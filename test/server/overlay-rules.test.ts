/**
 * 规则集人工条目（overlay）的端到端用例：`/api/catalog/:key/overlay` 契约、`/api/catalog`
 * 的 `overlayCount`、preview 的合并结果，以及三种输出模式下的渲染位置：
 *
 *  - provider：`/r/<token>/<key>` 直接返回合并后的 YAML（人工条目在正文末尾）；
 *  - local：被折叠成 `GEOSITE,code` 的规则集，人工条目紧跟其后逐条内联；
 *  - inline：展开结果 + 人工条目，且不重复输出。
 *
 * 用真实的 `createCatalog` 跑在临时数据目录上，唯一的替身是同步用的 `FakeFetcher`。
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app';
import { createCatalog } from '../../src/server/catalog/index';
import { loadConfig } from '../../src/server/config';
import type { FetchedBytes, FetchedText, SubFetcher } from '../../src/server/contracts';
import { silentLogger } from '../../src/server/logger';
import { createStore, SourceCipher } from '../../src/server/store';
import type { CatalogResponse, PreviewResponse, RuleSetMeta } from '../../src/shared/types';
import {
  FakeFetcher,
  classicalDoc,
  payloadDoc,
  primaryUrl,
  testSet,
  writeManifest,
} from '../catalog/helpers';

const FIXTURE = fsSync.readFileSync(
  fileURLToPath(new URL('../../fixtures/airport-sample.yaml', import.meta.url)),
  'utf8',
);

const PASSWORD = 'passwd123';
const SECRET = 'test-secret-0123456789abcdef';

const YOUTUBE = testSet({
  key: 'blackmatrix7/YouTube',
  name: 'YouTube',
  source: 'blackmatrix7',
  category: 'streaming',
  delivery: 'yaml-classical',
  upstreamPath: 'rule/Clash/YouTube/YouTube.yaml',
});
const EMBY = testSet({
  key: 'blackmatrix7/Emby',
  name: 'Emby',
  source: 'blackmatrix7',
  category: 'streaming',
  delivery: 'yaml-classical',
  upstreamPath: 'rule/Clash/Emby/Emby.yaml',
});
const PROXY = testSet({
  key: 'loyalsoldier/proxy',
  name: '海外代理域名',
  source: 'loyalsoldier',
  category: 'base',
  delivery: 'yaml-domain',
  upstreamPath: 'proxy.txt',
});
/** 上游就是二进制 `.mrs`：载荷无法合并人工条目，只能靠渲染层内联。 */
const MRS = testSet({
  key: 'meta-rules/geosite-youtube',
  name: 'YouTube（geosite）',
  source: 'meta-rules',
  category: 'streaming',
  delivery: 'mrs',
  upstreamPath: 'geo/geosite/youtube.mrs',
  behavior: 'domain',
});
/** 故意没有 fetcher 路由：永远同步不上，用来验证「尚未同步也有人工条目」。 */
const TEAMS = testSet({
  key: 'blackmatrix7/Teams',
  name: 'Microsoft Teams',
  source: 'blackmatrix7',
  category: 'office',
  delivery: 'yaml-classical',
  upstreamPath: 'rule/Clash/Teams/Teams.yaml',
});

let rootDir: string;
let dataDir: string;
let app: Hono;
let cookie = '';
let subscriptionId = '';
let profileId = '';
let profileToken = '';

function subscriptionFetcher(): SubFetcher {
  return {
    async fetchText(url: string, ua?: string): Promise<FetchedText> {
      return {
        status: 200,
        url,
        headers: { 'content-type': 'text/yaml' },
        body: FIXTURE,
        ua: ua ?? 'clash.meta',
      };
    },
    async fetchBytes(url: string, ua?: string): Promise<FetchedBytes> {
      return { status: 200, url, headers: {}, bytes: new Uint8Array([1, 2, 3]), ua: ua ?? 'clash.meta' };
    },
  };
}

function catalogFetcher(): FakeFetcher {
  const fetcher = new FakeFetcher();
  fetcher.set(primaryUrl('blackmatrix7', YOUTUBE.upstreamPath), {
    body: classicalDoc(['DOMAIN-SUFFIX,youtube.com', 'DOMAIN-KEYWORD,youtube']),
  });
  fetcher.set(primaryUrl('blackmatrix7', EMBY.upstreamPath), {
    body: classicalDoc(['DOMAIN-SUFFIX,emby.example']),
  });
  fetcher.set(primaryUrl('loyalsoldier', PROXY.upstreamPath), {
    body: payloadDoc(['+.openai.com', 'claude.ai']),
  });
  fetcher.set(primaryUrl('meta-rules', MRS.upstreamPath), {
    bytes: new TextEncoder().encode('mrs-binary-demo'),
  });
  return fetcher;
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { ...(cookie ? { cookie } : {}), ...extra };
}

function jsonHeaders(): Record<string, string> {
  return headers({ 'content-type': 'application/json' });
}

async function login(): Promise<string> {
  const response = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(response.status).toBe(204);
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function getCatalog(): Promise<CatalogResponse> {
  const response = await app.request('/api/catalog', { headers: headers() });
  expect(response.status).toBe(200);
  return (await response.json()) as CatalogResponse;
}

interface OverlayBody {
  key: string;
  entries: string[];
  updatedAt?: string;
}

async function getOverlay(key: string): Promise<{ status: number; body: OverlayBody }> {
  const response = await app.request(`/api/catalog/${encodeURIComponent(key)}/overlay`, {
    headers: headers(),
  });
  return { status: response.status, body: (await response.json()) as OverlayBody };
}

async function putOverlay(
  key: string,
  entries: unknown,
): Promise<{ status: number; body: OverlayBody & { error?: string; detail?: string } }> {
  const response = await app.request(`/api/catalog/${encodeURIComponent(key)}/overlay`, {
    method: 'PUT',
    headers: jsonHeaders(),
    body: JSON.stringify({ entries }),
  });
  return { status: response.status, body: (await response.json()) as OverlayBody & { error?: string; detail?: string } };
}

interface Doc {
  rules?: string[];
  'rule-providers'?: Record<string, { url?: string; behavior?: string; format?: string }>;
  'geodata-mode'?: boolean;
}

/** 同一份配置的预览，只换输出模式（预览不落库）。 */
async function renderMode(mode: 'provider' | 'inline' | 'local'): Promise<{ doc: Doc; preview: PreviewResponse }> {
  const response = await app.request(`/api/profiles/${profileId}/preview`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ config: { options: { mode } } }),
  });
  expect(response.status).toBe(200);
  const preview = (await response.json()) as PreviewResponse;
  return { doc: parseYaml(preview.yaml) as Doc, preview };
}

async function readOverlayFile(): Promise<{
  version: number;
  items: { key: string; entries: string[]; createdAt: string; updatedAt: string }[];
}> {
  return JSON.parse(
    await fs.readFile(path.join(dataDir, 'ruleset-overlays.json'), 'utf8'),
  ) as { version: number; items: { key: string; entries: string[]; createdAt: string; updatedAt: string }[] };
}

beforeAll(async () => {
  // 同步会打印一行汇总；保持测试输出干净。
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-overlay-api-'));
  const staticDir = path.join(rootDir, 'public');
  await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><div id="root">SLC</div>', 'utf8');

  dataDir = path.join(rootDir, 'data');
  const manifestPath = await writeManifest(rootDir, [YOUTUBE, EMBY, PROXY, MRS, TEAMS]);
  const config = loadConfig(
    {
      PORT: '18082',
      DATA_DIR: dataDir,
      DIST_DIR: staticDir,
      APP_PASSWORD: PASSWORD,
      APP_SECRET: SECRET,
      CATALOG_MANIFEST: manifestPath,
      SYNC_ON_START: 'false',
      LOG_LEVEL: 'error',
    },
    rootDir,
  );
  const cipher = new SourceCipher(SECRET);
  const store = createStore({ dataDir, cipher, logger: silentLogger() });
  await store.init();
  const catalog = createCatalog({
    dataDir,
    manifestPath,
    fetcher: catalogFetcher(),
    logger: silentLogger(),
  });
  await catalog.init();
  // Teams 没有路由，同步必定失败：它保持「尚未同步」，正是后面要验证的场景。
  await catalog.sync();
  app = createApp({
    config,
    logger: silentLogger(),
    store,
    catalog,
    fetcher: subscriptionFetcher(),
    cipher,
  });
  cookie = await login();

  const created = await app.request('/api/subscriptions', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ label: '机场A', content: FIXTURE }),
  });
  expect(created.status).toBe(200);
  subscriptionId = ((await created.json()) as { id: string }).id;

  const profile = await app.request('/api/profiles', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({
      name: '人工条目配置',
      subscriptionIds: [subscriptionId],
      groups: [
        { id: 'g-yt', name: 'YouTube', rulesetKeys: [YOUTUBE.key], target: 'main', enabled: true, order: 10, includeIp: false },
        { id: 'g-emby', name: 'Emby', rulesetKeys: [EMBY.key], target: 'main', enabled: true, order: 20, includeIp: false },
        { id: 'g-teams', name: 'Teams', rulesetKeys: [TEAMS.key], target: 'main', enabled: true, order: 30, includeIp: false },
        { id: 'g-proxy', name: 'Proxy', rulesetKeys: [PROXY.key], target: 'main', enabled: true, order: 40, includeIp: false },
        { id: 'g-mrs', name: 'Geosite YouTube', rulesetKeys: [MRS.key], target: 'main', enabled: true, order: 50, includeIp: false },
      ],
    }),
  });
  expect(profile.status).toBe(200);
  const view = (await profile.json()) as { id: string; token: string };
  profileId = view.id;
  profileToken = view.token;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await fs.rm(rootDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 接口契约                                                            */
/* ------------------------------------------------------------------ */

describe('ruleset overlays API: contract', () => {
  it('returns an empty entry list before anything was added', async () => {
    const { status, body } = await getOverlay(YOUTUBE.key);
    expect(status).toBe(200);
    expect(body).toEqual({ key: YOUTUBE.key, entries: [] });
  });

  it('stores any legal rule line and exposes overlayCount in the listing', async () => {
    const { status, body } = await putOverlay(YOUTUBE.key, [
      'DOMAIN-SUFFIX,Manual.example',
      'IP-CIDR,203.0.113.0/24,no-resolve',
      'GEOSITE,telegram',
      '# 注释行被丢弃',
      'DOMAIN-SUFFIX,manual.example',
    ]);
    expect(status).toBe(200);
    expect(body.key).toBe(YOUTUBE.key);
    // 去重 + 规范化后：3 条（注释/重复行去掉，域名取值小写）。
    expect(body.entries).toEqual([
      'DOMAIN-SUFFIX,manual.example',
      'IP-CIDR,203.0.113.0/24,no-resolve',
      'GEOSITE,telegram',
    ]);
    expect(Number.isNaN(Date.parse(body.updatedAt ?? ''))).toBe(false);

    const listing = await getCatalog();
    const set = listing.sets.find((item) => item.key === YOUTUBE.key);
    expect(set?.overlayCount).toBe(3);

    expect(await getOverlay(YOUTUBE.key)).toMatchObject({ status: 200, body: { entries: body.entries } });

    const file = await readOverlayFile();
    expect(file.version).toBe(1);
    expect(file.items).toHaveLength(1);
    expect(file.items[0]).toMatchObject({ key: YOUTUBE.key, entries: body.entries });
  });

  it('rejects invalid entries, unknown keys and custom rulesets with Chinese messages', async () => {
    const invalid = await putOverlay(YOUTUBE.key, ['URL-REGEX,^https://ads\\.example']);
    expect(invalid.status).toBe(400);
    expect(invalid.body.detail ?? '').toContain('规则类型不支持');
    expect(invalid.body.detail ?? '').toMatch(/[\u4e00-\u9fa5]/);

    const withTarget = await putOverlay(YOUTUBE.key, ['DOMAIN-SUFFIX,x.ai,我的分组']);
    expect(withTarget.status).toBe(400);
    expect(withTarget.body.detail ?? '').toContain('第三段');

    // 校验失败不会破坏已有的人工条目。
    expect((await getOverlay(YOUTUBE.key)).body.entries).toHaveLength(3);

    const unknown = await putOverlay('nope/nope', ['DOMAIN,a.ai']);
    expect(unknown.status).toBe(404);
    expect(unknown.body.detail ?? '').toContain('不存在');

    const created = await app.request('/api/catalog/custom', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ name: 'Patch', entries: ['DOMAIN,patch.example'] }),
    });
    expect(created.status).toBe(201);
    const customKey = ((await created.json()) as { set: RuleSetMeta }).set.key;
    const custom = await putOverlay(customKey, ['DOMAIN,a.ai']);
    expect(custom.status).toBe(400);
    expect(custom.body.detail ?? '').toContain('自定义规则集');
    expect((await getOverlay(customKey)).status).toBe(400);
  });

  it('clears every entry and drops the record with an empty array', async () => {
    const cleared = await putOverlay(EMBY.key, []);
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ key: EMBY.key, entries: [] });

    await putOverlay(EMBY.key, ['DOMAIN-SUFFIX,emby-manual.example']);
    expect((await getOverlay(EMBY.key)).body.entries).toEqual(['DOMAIN-SUFFIX,emby-manual.example']);

    const again = await putOverlay(EMBY.key, []);
    expect(again.body).toEqual({ key: EMBY.key, entries: [] });
    const file = await readOverlayFile();
    expect(file.items.some((item) => item.key === EMBY.key)).toBe(false);
    expect((await getCatalog()).sets.find((set) => set.key === EMBY.key)?.overlayCount).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* preview 与 provider 载荷                                            */
/* ------------------------------------------------------------------ */

describe('ruleset overlays API: preview and payload', () => {
  it('previews "upstream + manual" merged entries and reports overlayEntries', async () => {
    await putOverlay(YOUTUBE.key, [
      'DOMAIN-SUFFIX,manual.example',
      'IP-CIDR,203.0.113.0/24,no-resolve',
    ]);
    const response = await app.request(
      `/api/catalog/${encodeURIComponent(YOUTUBE.key)}/preview?limit=50`,
      { headers: headers() },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      entries: string[];
      overlayEntries: string[];
      entryCount: number;
      delivery: string;
      synced: boolean;
    };
    expect(body.synced).toBe(true);
    expect(body.delivery).toBe('yaml-classical');
    expect(body.entries).toEqual([
      'DOMAIN-SUFFIX,youtube.com',
      'DOMAIN-KEYWORD,youtube',
      'DOMAIN-SUFFIX,manual.example',
      'IP-CIDR,203.0.113.0/24,no-resolve',
    ]);
    expect(body.overlayEntries).toEqual([
      'DOMAIN-SUFFIX,manual.example',
      'IP-CIDR,203.0.113.0/24,no-resolve',
    ]);
    expect(body.entryCount).toBe(4);

    // limit 语义不变：只截断展示的 entries，`overlayEntries` 仍然是完整的人工条目。
    const limited = await app.request(
      `/api/catalog/${encodeURIComponent(YOUTUBE.key)}/preview?limit=1`,
      { headers: headers() },
    );
    const short = (await limited.json()) as { entries: string[]; overlayEntries: string[] };
    expect(short.entries).toEqual(['DOMAIN-SUFFIX,youtube.com']);
    expect(short.overlayEntries).toHaveLength(2);
  });

  it('serves the merged payload through /r/<token>/<key> with a sha-based ETag', async () => {
    await putOverlay(YOUTUBE.key, ['DOMAIN-SUFFIX,manual.example']);
    const path1 = `/r/${profileToken}/blackmatrix7%2FYouTube`;
    const first = await app.request(path1);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('text/yaml; charset=utf-8');
    const firstBody = await first.text();
    expect(firstBody).toContain('DOMAIN-SUFFIX,manual.example');
    expect(firstBody).toContain('DOMAIN-SUFFIX,youtube.com');
    const firstEtag = first.headers.get('etag');

    // 再追加一条：sha 变、ETag 变，客户端会重新拉取。
    await putOverlay(YOUTUBE.key, ['DOMAIN-SUFFIX,manual.example', 'DOMAIN,new.example']);
    const second = await app.request(path1);
    expect(second.status).toBe(200);
    expect(second.headers.get('etag')).not.toBe(firstEtag);
    expect(await second.text()).toContain('DOMAIN,new.example');

    // 未编码的路径同样可用（渲染器写进 rule-provider 的就是这种形态）。
    const plain = await app.request(`/r/${profileToken}/blackmatrix7/YouTube`);
    expect(plain.status).toBe(200);
    expect(await plain.text()).toContain('DOMAIN,new.example');
  });

  it('serves a yaml-domain ruleset with manual entries as classical YAML (no .mrs)', async () => {
    await putOverlay(PROXY.key, ['DOMAIN-SUFFIX,manual-proxy.example']);
    const response = await app.request(`/sub/${profileToken}`);
    expect(response.status).toBe(200);
    const doc = parseYaml(await response.text()) as Doc;
    const providers = doc['rule-providers'] ?? {};
    const entry = Object.entries(providers).find(([, provider]) =>
      provider.url?.endsWith(`/${PROXY.key}`),
    );
    expect(entry).toBeDefined();
    // 人工条目是完整规则行：载荷必须以 classical 交付，否则域名会被当成字面量匹配。
    expect(entry?.[1].behavior).toBe('classical');
    expect(entry?.[1].format).toBe('yaml');
    expect(entry?.[1].url ?? '').not.toMatch(/\.mrs$/);

    const payload = await app.request(`/r/${profileToken}/loyalsoldier%2Fproxy`);
    expect(payload.status).toBe(200);
    const body = await payload.text();
    // 裸域名先被改写成规则行，人工条目追加在末尾。
    expect(body).toContain('DOMAIN-SUFFIX,openai.com');
    expect(body).toContain('DOMAIN,claude.ai');
    expect(body).toContain('DOMAIN-SUFFIX,manual-proxy.example');
  });

  it('inlines manual entries right after a binary .mrs rule-provider line', async () => {
    await putOverlay(MRS.key, ['DOMAIN-SUFFIX,mrs-manual.example']);
    const response = await app.request(`/sub/${profileToken}`);
    expect(response.status).toBe(200);
    const doc = parseYaml(await response.text()) as Doc;

    const entry = Object.entries(doc['rule-providers'] ?? {}).find(([, provider]) =>
      provider.url?.endsWith(`/${MRS.key}`),
    );
    expect(entry).toBeDefined();
    // 上游 mrs 自带 behavior，URL 不带 `.mrs` 后缀；人工条目进不了二进制载荷。
    expect(entry?.[1].behavior).toBe('domain');
    expect(entry?.[1].format).toBe('mrs');
    expect(entry?.[1].url ?? '').not.toMatch(/\.mrs$/);

    const rules = doc.rules ?? [];
    const index = rules.findIndex(
      (line) => line.startsWith('RULE-SET,') && line.endsWith(',Geosite YouTube'),
    );
    expect(index).toBeGreaterThanOrEqual(0);
    // 人工条目紧跟 provider 规则，目标同为该组。
    expect(rules[index + 1]).toBe('DOMAIN-SUFFIX,mrs-manual.example,Geosite YouTube');
  });
});

/* ------------------------------------------------------------------ */
/* 渲染：local / inline                                                */
/* ------------------------------------------------------------------ */

describe('ruleset overlays API: rendering', () => {
  it('local mode inlines manual entries right after the folded GEOSITE line', async () => {
    await putOverlay(YOUTUBE.key, [
      'DOMAIN-SUFFIX,manual.example',
      'IP-CIDR,203.0.113.0/24,no-resolve',
    ]);
    const { doc } = await renderMode('local');
    const rules = doc.rules ?? [];

    const folded = rules.indexOf('GEOSITE,youtube,YouTube');
    expect(folded).toBeGreaterThanOrEqual(0);
    expect(rules[folded + 1]).toBe('DOMAIN-SUFFIX,manual.example,YouTube');
    expect(rules[folded + 2]).toBe('IP-CIDR,203.0.113.0/24,YouTube,no-resolve');
    // 折叠 key 没有变成 rule-provider。
    expect(rules.some((line) => line.startsWith('RULE-SET,'))).toBe(false);
  });

  it('local mode expands an unfolded ruleset and appends the manual entries', async () => {
    await putOverlay(EMBY.key, ['DOMAIN-SUFFIX,emby-manual.example']);
    const { doc } = await renderMode('local');
    const rules = doc.rules ?? [];

    // Emby 没有本地库代码、体积又小：照旧内联展开，人工条目跟在展开结果之后。
    const upstream = rules.indexOf('DOMAIN-SUFFIX,emby.example,Emby');
    expect(upstream).toBeGreaterThanOrEqual(0);
    expect(rules[upstream + 1]).toBe('DOMAIN-SUFFIX,emby-manual.example,Emby');
    expect(rules.filter((line) => line === 'DOMAIN-SUFFIX,emby-manual.example,Emby')).toHaveLength(1);
  });

  it('inline mode does not duplicate manual entries the merged payload already carries', async () => {
    await putOverlay(YOUTUBE.key, ['DOMAIN-SUFFIX,manual.example']);
    const { doc } = await renderMode('inline');
    const rules = doc.rules ?? [];

    expect(rules).toContain('DOMAIN-SUFFIX,youtube.com,YouTube');
    expect(rules.filter((line) => line === 'DOMAIN-SUFFIX,manual.example,YouTube')).toHaveLength(1);
    // 全内联模式没有任何 rule-provider。
    expect(doc['rule-providers']).toBeUndefined();
  });

  it('still emits manual entries for a ruleset that was never synced', async () => {
    await putOverlay(TEAMS.key, ['DOMAIN-SUFFIX,teams.example']);
    const { doc, preview } = await renderMode('local');
    const rules = doc.rules ?? [];

    // 没有上游快照：告警语义不变，但用户刚加的行必须出现。
    expect(preview.warnings.some((line) => line.includes('尚未同步'))).toBe(true);
    expect(rules).toContain('DOMAIN-SUFFIX,teams.example,Teams');
    expect(doc['rule-providers']?.['teams']).toBeUndefined();
  });

  it('skips a manual entry that duplicates the folded geo code', async () => {
    // YouTube 本身已折叠成 GEOSITE,youtube；人工条目再来一条同样的 GEOSITE 要被去重。
    await putOverlay(YOUTUBE.key, ['GEOSITE,youtube']);
    const { doc } = await renderMode('local');
    const rules = doc.rules ?? [];
    expect(rules.filter((line) => line === 'GEOSITE,youtube,YouTube')).toHaveLength(1);
  });

  it('drops manual entries from the output once they are cleared', async () => {
    await putOverlay(YOUTUBE.key, []);
    await putOverlay(EMBY.key, []);
    const { doc } = await renderMode('local');
    const rules = doc.rules ?? [];
    expect(rules).toContain('GEOSITE,youtube,YouTube');
    expect(rules).not.toContain('DOMAIN-SUFFIX,manual.example,YouTube');
    expect(rules).not.toContain('DOMAIN-SUFFIX,emby-manual.example,Emby');
  });
});
