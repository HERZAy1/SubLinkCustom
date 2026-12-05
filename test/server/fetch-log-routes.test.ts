/**
 * 「获取记录」端到端：`/sub/:token` 的成功响应（200 / 304）落一条记录，
 * 404 不记；来源 IP 的头信任策略与 `clientIp` 一致；读写接口都要求登录态；
 * 写日志失败不影响订阅交付。
 *
 * 与 `api.test.ts` 一样用真实 Hono app + 临时 DATA_DIR + 假 fetcher，不碰网络。
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app';
import { loadConfig } from '../../src/server/config';
import type { FetchedBytes, FetchedText, FetchLogRepository, SubFetcher } from '../../src/server/contracts';
import { silentLogger } from '../../src/server/logger';
import { createStore, SourceCipher } from '../../src/server/store';
import type { DataStore } from '../../src/server/store';
import type { FetchLogView } from '../../src/shared/types';
import { shortHash } from '../../src/server/util/ids';
import { appMeta, baseMeta, createFakeCatalog } from './fixtures';

const FIXTURE = fsSync.readFileSync(
  fileURLToPath(new URL('../../fixtures/airport-sample.yaml', import.meta.url)),
  'utf8',
);
const PASSWORD = 'passwd123';
const SECRET = 'test-secret-0123456789abcdef';
const SUB_URL = 'https://airport.example.com/api/v1/client/subscribe?token=topsecret-token';
const CLASH_UA = 'clash.meta/v1.19.0';
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function fakeFetcher(): SubFetcher {
  return {
    async fetchText(url: string, ua?: string): Promise<FetchedText> {
      return {
        status: 200,
        url,
        headers: {
          'content-type': 'text/yaml',
          'subscription-userinfo': 'upload=1; download=2; total=10; expire=1900000000',
        },
        body: FIXTURE,
        ua: ua ?? 'clash.meta',
      };
    },
    async fetchBytes(url: string, ua?: string): Promise<FetchedBytes> {
      return { status: 200, url, headers: {}, bytes: new Uint8Array([1, 2, 3]), ua: ua ?? 'clash.meta' };
    },
  };
}

let dataDir: string;
let store: DataStore;
let app: Hono;
/** 与 `app` 共享 store，但 `trustProxy: true`（模拟反代部署）。 */
let trustedApp: Hono;
/** 与 `app` 共享 store，但记录写入必失败（模拟磁盘满 / 权限错）。 */
let failingApp: Hono;
let cookie = '';
let subscriptionId = '';
let profileId = '';
let profileToken = '';
let siblingId = '';
let siblingToken = '';

async function login(): Promise<string> {
  const response = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(response.status).toBe(204);
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function createProfile(name: string, subscriptionIds: string[]): Promise<{ id: string; token: string }> {
  const response = await app.request('/api/profiles', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name, subscriptionIds, groups: [] }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { id: string; token: string };
}

async function readFetches(id: string, query = ''): Promise<FetchLogView> {
  const response = await app.request(`/api/profiles/${id}/fetches${query}`, { headers: { cookie } });
  expect(response.status).toBe(200);
  return (await response.json()) as FetchLogView;
}

async function clearFetches(id: string): Promise<void> {
  const response = await app.request(`/api/profiles/${id}/fetches`, {
    method: 'DELETE',
    headers: { cookie },
  });
  expect(response.status).toBe(204);
}

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-fetch-log-routes-'));
  const staticDir = path.join(dataDir, 'public');
  await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><div id="root">SLC</div>', 'utf8');
  const config = loadConfig(
    {
      PORT: '18083',
      DATA_DIR: dataDir,
      DIST_DIR: staticDir,
      APP_PASSWORD: PASSWORD,
      APP_SECRET: SECRET,
      SYNC_ON_START: 'false',
      SYNC_INTERVAL_HOURS: '12',
    },
    dataDir,
  );
  const cipher = new SourceCipher(SECRET);
  store = createStore({ dataDir, cipher, logger: silentLogger(), fetchLogMax: 200, fetchLogVisitorsMax: 200 });
  await store.init();
  const catalog = createFakeCatalog([...baseMeta(), ...appMeta()], { payloads: true });
  await catalog.init();
  const deps = { config, logger: silentLogger(), store, catalog, fetcher: fakeFetcher(), cipher };
  app = createApp(deps);
  trustedApp = createApp({ ...deps, config: { ...config, trustProxy: true } });
  // 写必失败的仓库：只替换 `record`，读接口仍然走真实 store。
  const failingLog: FetchLogRepository = {
    record: async () => {
      throw new Error('模拟磁盘写入失败');
    },
    list: (id, limit) => store.fetchLog.list(id, limit),
    clear: (id) => store.fetchLog.clear(id),
  };
  failingApp = createApp({ ...deps, store: { ...store, fetchLog: failingLog } });

  cookie = await login();

  const subscription = await app.request('/api/subscriptions', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ label: '记录用例', url: SUB_URL }),
  });
  expect(subscription.status).toBe(200);
  subscriptionId = ((await subscription.json()) as { id: string }).id;

  const profile = await createProfile('获取记录用例', [subscriptionId]);
  profileId = profile.id;
  profileToken = profile.token;
  const sibling = await createProfile('兄弟配置', [subscriptionId]);
  siblingId = sibling.id;
  siblingToken = sibling.token;
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('/sub 记录命中', () => {
  it('records a 200 delivery with ip / ua / client / bytes', async () => {
    await clearFetches(profileId);
    const response = await app.request(`/sub/${profileToken}`, {
      headers: { 'user-agent': CLASH_UA, accept: 'application/octet-stream, */*' },
    });
    expect(response.status).toBe(200);
    const body = await response.text();

    const view = await readFetches(profileId);
    expect(view.stats.total).toBe(1);
    expect(view.hits[0]).toMatchObject({
      profileId,
      result: 'ok',
      ip: 'unknown',
      ipSource: 'socket',
      ua: CLASH_UA,
      client: 'mihomo',
      browser: false,
      withSession: false,
      bytes: Buffer.byteLength(body, 'utf8'),
    });
    expect(view.hits[0]?.tokenFp).toBe(shortHash(profileToken, 8));
    expect(view.hits[0]?.durationMs).toBeGreaterThanOrEqual(0);
    // 访客聚合同步出现一条。
    expect(view.visitors).toHaveLength(1);
    expect(view.visitors[0]).toMatchObject({ ip: 'unknown', client: 'mihomo', count: 1, lastResult: 'ok' });
  });

  it('never writes the subscription token to the data file', async () => {
    const raw = await fs.readFile(path.join(dataDir, 'fetch-log.json'), 'utf8');
    expect(raw).not.toContain(profileToken);
    expect(raw).toContain(shortHash(profileToken, 8));
  });

  it('records a 304 revalidation as unchanged with zero bytes', async () => {
    await clearFetches(profileId);
    const first = await app.request(`/sub/${profileToken}`, { headers: { 'user-agent': CLASH_UA } });
    const etag = first.headers.get('etag') ?? '';
    expect(etag).not.toBe('');

    const cached = await app.request(`/sub/${profileToken}`, {
      headers: { 'user-agent': CLASH_UA, 'if-none-match': etag },
    });
    expect(cached.status).toBe(304);

    const view = await readFetches(profileId);
    expect(view.hits).toHaveLength(2);
    expect(view.hits.map((hit) => hit.result).sort()).toEqual(['ok', 'unchanged']);
    // 304 没有交付字节；200 有。
    expect(view.hits.find((hit) => hit.result === 'unchanged')?.bytes).toBe(0);
    expect(view.hits.find((hit) => hit.result === 'ok')?.bytes).toBeGreaterThan(0);
    expect(view.stats).toMatchObject({ total: 2, delivered: 1 });
    // 两次拉取是同一个访客：聚合只累加次数，最近一次结果是 304。
    expect(view.visitors).toHaveLength(1);
    expect(view.visitors[0]).toMatchObject({ count: 2, lastResult: 'unchanged' });
  });

  it('does not record failed lookups or the other public endpoints', async () => {
    await clearFetches(profileId);
    const notFound = await app.request('/sub/does-not-exist');
    expect(notFound.status).toBe(404);
    const provider = await app.request(`/p/${profileToken}/${subscriptionId}`);
    expect(provider.status).toBe(200);
    // `/r` 交付的是规则载荷，不是分流配置本身：取到与否都不该落一条拉取记录。
    const ruleset = await app.request(`/r/${profileToken}/${encodeURIComponent('loyalsoldier/private')}`);
    expect(ruleset.status).toBe(200);

    expect((await readFetches(profileId)).stats.total).toBe(0);
  });

  it('marks a browser hit and carries Accept-Language / Referer', async () => {
    await clearFetches(profileId);
    const response = await app.request(`/sub/${profileToken}`, {
      headers: {
        'user-agent': CHROME_UA,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'zh-CN,zh;q=0.9',
        referer: 'https://panel.example.com/profiles',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'navigate',
      },
    });
    expect(response.status).toBe(200);

    const view = await readFetches(profileId);
    expect(view.hits[0]).toMatchObject({
      client: '浏览器',
      browser: true,
      acceptLanguage: 'zh-CN,zh;q=0.9',
      referer: 'https://panel.example.com/profiles',
      secFetchSite: 'same-origin',
      secFetchMode: 'navigate',
    });
    expect(view.stats.browserHits).toBe(1);
  });

  it('masks a Referer that itself carries a subscription link', async () => {
    await clearFetches(profileId);
    // 浏览器从含订阅地址的页面点开链接：Referer 里就带着 token，不能原样落盘。
    const response = await app.request(`/sub/${profileToken}`, {
      headers: {
        'user-agent': CHROME_UA,
        accept: 'text/html',
        referer: `http://127.0.0.1/sub/${profileToken}?from=chat#top`,
      },
    });
    expect(response.status).toBe(200);

    const view = await readFetches(profileId, '?limit=1');
    expect(view.hits[0]?.referer).toBe('http://127.0.0.1/sub/***');
    const raw = await fs.readFile(path.join(dataDir, 'fetch-log.json'), 'utf8');
    expect(raw).not.toContain(profileToken);
  });

  it('flags a fetch made with the admin session cookie', async () => {
    await clearFetches(profileId);
    const response = await app.request(`/sub/${profileToken}`, {
      headers: { cookie, 'user-agent': CHROME_UA, accept: 'text/html' },
    });
    expect(response.status).toBe(200);
    const view = await readFetches(profileId);
    expect(view.hits[0]?.withSession).toBe(true);
  });
});

describe('来源 IP 的信任策略', () => {
  it('ignores a forged x-forwarded-for when TRUST_PROXY is off', async () => {
    await clearFetches(profileId);
    const response = await app.request(`/sub/${profileToken}`, {
      headers: { 'x-forwarded-for': '198.51.100.7', 'x-real-ip': '203.0.113.9', 'user-agent': CLASH_UA },
    });
    expect(response.status).toBe(200);
    const view = await readFetches(profileId);
    // 没有可信代理时一律用连接地址（app.request 里没有 socket ⇒ unknown）。
    expect(view.hits[0]).toMatchObject({ ip: 'unknown', ipSource: 'socket' });
    expect(view.hits[0]?.forwardedFor).toBeUndefined();
  });

  it('trusts the forwarded chain when TRUST_PROXY is on', async () => {
    await clearFetches(profileId);
    const response = await trustedApp.request(`/sub/${profileToken}`, {
      headers: {
        'x-forwarded-for': '198.51.100.7, 203.0.113.9',
        'user-agent': CLASH_UA,
      },
    });
    expect(response.status).toBe(200);
    const view = await readFetches(profileId);
    expect(view.hits[0]).toMatchObject({
      ip: '198.51.100.7',
      ipSource: 'x-forwarded-for',
      forwardedFor: '198.51.100.7, 203.0.113.9',
    });
  });
});

describe('/api/profiles/:id/fetches', () => {
  it('requires a session', async () => {
    const response = await app.request(`/api/profiles/${profileId}/fetches`);
    expect(response.status).toBe(401);
    const removed = await app.request(`/api/profiles/${profileId}/fetches`, { method: 'DELETE' });
    expect(removed.status).toBe(401);
  });

  it('404s for unknown profiles', async () => {
    const read = await app.request('/api/profiles/prf_missing/fetches', { headers: { cookie } });
    expect(read.status).toBe(404);
    const removed = await app.request('/api/profiles/prf_missing/fetches', {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(removed.status).toBe(404);
  });

  it('rejects an out-of-range limit', async () => {
    for (const limit of ['0', '501', 'abc']) {
      const response = await app.request(`/api/profiles/${profileId}/fetches?limit=${limit}`, {
        headers: { cookie },
      });
      expect(response.status, `limit=${limit}`).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_query' });
    }
  });

  it('honours limit and defaults to the newest hits first', async () => {
    await clearFetches(profileId);
    for (let index = 0; index < 3; index += 1) {
      await app.request(`/sub/${profileToken}`, { headers: { 'user-agent': CLASH_UA } });
    }

    const all = await readFetches(profileId);
    expect(all.hits).toHaveLength(3);
    expect(all.stats.total).toBe(3);
    const limited = await readFetches(profileId, '?limit=1');
    expect(limited.hits).toHaveLength(1);
    expect(limited.hits[0]?.id).toBe(all.hits[0]?.id);
    // 统计始终按保留窗口算，不受 limit 影响。
    expect(limited.stats.total).toBe(3);
    // 默认 limit=100。
    expect((await readFetches(profileId, '?limit=100')).hits).toHaveLength(3);
  });

  it('clears only the requested profile', async () => {
    await app.request(`/sub/${siblingToken}`, { headers: { 'user-agent': CLASH_UA } });
    await app.request(`/sub/${profileToken}`, { headers: { 'user-agent': CLASH_UA } });
    expect((await readFetches(siblingId)).stats.total).toBe(1);

    await clearFetches(profileId);
    expect((await readFetches(profileId)).stats.total).toBe(0);
    expect((await readFetches(profileId)).visitors).toEqual([]);
    expect((await readFetches(siblingId)).stats.total).toBe(1);
  });

  it('drops the log together with a deleted profile', async () => {
    const doomed = await createProfile('待删除配置', [subscriptionId]);
    await app.request(`/sub/${doomed.token}`, { headers: { 'user-agent': CLASH_UA } });
    expect((await readFetches(doomed.id)).stats.total).toBe(1);

    const removed = await app.request(`/api/profiles/${doomed.id}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(removed.status).toBe(204);
    // 配置没了，它的审计流水也不该留在文件里（store 里查，接口已经是 404）。
    expect(store.fetchLog.list(doomed.id, 10).stats.total).toBe(0);
    expect(store.fetchLog.list(doomed.id, 10).visitors).toEqual([]);
  });
});

describe('记录失败不影响订阅', () => {
  it('still serves the YAML when the log write throws', async () => {
    const response = await failingApp.request(`/sub/${profileToken}`, {
      headers: { 'user-agent': CLASH_UA },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('proxy-groups');
    // 写失败 ⇒ 什么都没落盘，但接口照样 200。
    expect((await readFetches(profileId)).stats.total).toBe(0);
  });
});
