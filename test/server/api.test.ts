/**
 * End-to-end API tests over the real Hono app: auth, subscription lifecycle, catalog,
 * profiles, preview and the public subscription endpoints.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app';
import { loadConfig } from '../../src/server/config';
import type { FetchedBytes, FetchedText, SubFetcher } from '../../src/server/contracts';
import { silentLogger } from '../../src/server/logger';
import { createStore, SourceCipher } from '../../src/server/store';
import type { PreviewResponse, SubscriptionNodesResponse, SubscriptionView } from '../../src/shared/types';
import { BUILTIN_LOCAL_SETS } from '../../src/shared/builtin-sets';
import { CORE_GROUP_NAMES } from '../../src/shared/constants';
import { builtinSetMeta } from '../../src/server/catalog/builtin';
import { appMeta, baseMeta, createFakeCatalog } from './fixtures';

const FIXTURE = fsSync.readFileSync(
  fileURLToPath(new URL('../../fixtures/airport-sample.yaml', import.meta.url)),
  'utf8',
);
const PASSWORD = 'passwd123';
const SECRET = 'test-secret-0123456789abcdef';
const SUB_URL = 'https://airport.example.com/api/v1/client/subscribe?token=topsecret-token';
/** Same airport, but the "unlimited plan" flavour: `expire=0` instead of a date. */
const UNLIMITED_SUB_URL = `${SUB_URL}&plan=unlimited`;

let dataDir: string;
let app: Hono;
let cookie = '';
let subscriptionId = '';
let profileId = '';
let profileToken = '';

function fakeFetcher(): SubFetcher {
  return {
    async fetchText(url: string, ua?: string): Promise<FetchedText> {
      const unlimited = url.includes('plan=unlimited');
      return {
        status: 200,
        url,
        headers: {
          'content-type': 'text/yaml',
          'subscription-userinfo': unlimited
            ? 'upload=1; download=2; total=10; expire=0'
            : 'upload=1; download=2; total=10; expire=1900000000',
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

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { ...(cookie ? { cookie } : {}), ...extra };
}

async function login(password: string = PASSWORD): Promise<Response> {
  return app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

function captureCookie(response: Response): string {
  const raw = response.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-api-'));
  const staticDir = path.join(dataDir, 'public');
  await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><div id="root">SLC</div>', 'utf8');
  await fs.writeFile(path.join(staticDir, 'assets', 'app.js'), 'console.log("slc");', 'utf8');
  const config = loadConfig(
    {
      PORT: '18080',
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
  const store = createStore({ dataDir, cipher, logger: silentLogger() });
  await store.init();
  const catalog = createFakeCatalog(
    [...baseMeta(), ...appMeta(), ...BUILTIN_LOCAL_SETS.map(builtinSetMeta)],
    {
      payloads: true,
      lastSync: true,
      mrsKeys: ['blackmatrix7/YouTube'],
    },
  );
  await catalog.init();
  app = createApp({
    config,
    logger: silentLogger(),
    store,
    catalog,
    fetcher: fakeFetcher(),
    cipher,
  });
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('auth', () => {
  it('reports unauthenticated state', async () => {
    const response = await app.request('/api/auth/me');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ authenticated: false });
  });

  it('rejects protected routes without a cookie', async () => {
    const response = await app.request('/api/subscriptions');
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'unauthorized' });
  });

  it('rejects a wrong password with 401', async () => {
    const response = await login('nope');
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'invalid_password' });
  });

  it('logs in with 204 + HttpOnly cookie', async () => {
    const response = await login();
    expect(response.status).toBe(204);
    const rawCookie = response.headers.get('set-cookie') ?? '';
    expect(rawCookie).toContain('slc_session=');
    expect(rawCookie.toLowerCase()).toContain('httponly');
    cookie = captureCookie(response);
    expect(cookie.startsWith('slc_session=')).toBe(true);

    const me = await app.request('/api/auth/me', { headers: headers() });
    expect(await me.json()).toEqual({ authenticated: true });
  });

  it('exposes an unauthenticated health check', async () => {
    const response = await app.request('/healthz');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, version: '0.5.6' });
  });
});

describe('subscriptions', () => {
  it('creates a subscription, fetches and parses it immediately', async () => {
    const response = await app.request('/api/subscriptions', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ label: 'smoke', url: SUB_URL }),
    });
    expect(response.status).toBe(200);
    const view = (await response.json()) as SubscriptionView;
    expect(view.status).toBe('ok');
    expect(view.proxyCount).toBe(88);
    expect(view.sourceKind).toBe('url');
    expect(view.hasHosts).toBe(true);
    expect(view.userinfo).toEqual({ upload: 1, download: 2, total: 10, expire: 1900000000 });
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain('topsecret-token');
    expect(view.sourceHint).toBe('https://airport.example.com/***');
    subscriptionId = view.id;
  });

  it('returns errors as data instead of failing the request', async () => {
    const response = await app.request('/api/subscriptions', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ label: 'bad', content: 'not a subscription' }),
    });
    expect(response.status).toBe(200);
    const view = (await response.json()) as SubscriptionView;
    expect(view.status).toBe('error');
    expect(view.lastError).toBeTruthy();
    await app.request(`/api/subscriptions/${view.id}`, { method: 'DELETE', headers: headers() });
  });

  it('validates the request body', async () => {
    const response = await app.request('/api/subscriptions', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ label: '', url: 'ftp://nope' }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_body' });
  });

  it('lists subscriptions as a bare array', async () => {
    const response = await app.request('/api/subscriptions', { headers: headers() });
    const list = (await response.json()) as SubscriptionView[];
    expect(Array.isArray(list)).toBe(true);
    expect(list.map((item) => item.id)).toContain(subscriptionId);
  });

  it('lists the upstream nodes exactly as the airport sent them', async () => {
    const response = await app.request(`/api/subscriptions/${subscriptionId}/nodes`, {
      headers: headers(),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as SubscriptionNodesResponse;
    expect(body.id).toBe(subscriptionId);
    // 一条订阅对应一次抓取结果：数量与 proxyCount 一致，顺序就是机场给的顺序。
    expect(body.nodes).toHaveLength(88);
    expect(body.nodes[0]).toMatchObject({ type: 'ss', subscription: 'smoke' });
    expect(body.nodes[0]?.name).toBe('🇭🇰 香港实验性 IEPL 专线 1');
    expect(body.nodes[0]?.features).toEqual(['OBFS']);
    expect(new Set(body.nodes.map((node) => node.name)).size).toBe(88);
    // 查看节点只给名字 / 协议 / 技术栈：地址、端口、口令一概不出网。
    expect(JSON.stringify(body)).not.toContain('airport.example');
    expect(body.nodes[0]).not.toHaveProperty('server');
    expect(body.nodes[0]).not.toHaveProperty('port');
    expect(body.nodes[0]).not.toHaveProperty('password');
  });

  it('answers 404 for the nodes of an unknown subscription', async () => {
    const response = await app.request('/api/subscriptions/sub_nope/nodes', { headers: headers() });
    expect(response.status).toBe(404);
  });

  it('patches the label', async () => {
    const response = await app.request(`/api/subscriptions/${subscriptionId}`, {
      method: 'PATCH',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ label: 'renamed' }),
    });
    expect(response.status).toBe(200);
    const view = (await response.json()) as SubscriptionView;
    expect(view.label).toBe('renamed');
    // 启用/停用开关已彻底移除：字段与 PATCH 入口都不在了。
    expect(view).not.toHaveProperty('enabled');
    // 老页面若还发 `{enabled}`，PATCH 只会忽略它，不会把字段写回存储。
    const ignored = await app.request(`/api/subscriptions/${subscriptionId}`, {
      method: 'PATCH',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ enabled: false }),
    });
    expect(ignored.status).toBe(200);
    expect((await ignored.json()) as SubscriptionView).not.toHaveProperty('enabled');
  });

  it('refreshes a subscription', async () => {
    const response = await app.request(`/api/subscriptions/${subscriptionId}/refresh`, {
      method: 'POST',
      headers: headers(),
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as SubscriptionView).proxyCount).toBe(88);
  });

  it('keeps an unlimited plan unlimited instead of reporting 1970', async () => {
    const created = await app.request('/api/subscriptions', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ label: '不限时机场', url: UNLIMITED_SUB_URL }),
    });
    expect(created.status).toBe(200);
    const view = (await created.json()) as SubscriptionView;
    expect(view.status).toBe('ok');
    // The airport's sentinel is stored raw so the UI can label it 「不限时」…
    expect(view.userinfo).toEqual({ upload: 1, download: 2, total: 10, expire: 0 });

    // …but it never reaches a client: a profile with only this subscription has no expire.
    const profileResponse = await app.request('/api/profiles', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ name: '不限时配置', subscriptionIds: [view.id], groups: [] }),
    });
    expect(profileResponse.status).toBe(200);
    const profile = (await profileResponse.json()) as { id: string; token: string };
    const served = await app.request(`/sub/${profile.token}`);
    expect(served.status).toBe(200);
    const userinfoHeader = served.headers.get('subscription-userinfo') ?? '';
    expect(userinfoHeader).toContain('upload=1');
    expect(userinfoHeader).not.toContain('expire=');

    await app.request(`/api/profiles/${profile.id}`, { method: 'DELETE', headers: headers() });
    await app.request(`/api/subscriptions/${view.id}`, { method: 'DELETE', headers: headers() });
  });

  it('exposes and updates the auto refresh switch', async () => {
    const initial = await app.request('/api/subscriptions', { headers: headers() });
    const before = ((await initial.json()) as SubscriptionView[]).find(
      (item) => item.id === subscriptionId,
    );
    // Older rows (and every new one) default to off, 360 minutes.
    expect(before?.autoRefresh).toEqual({ enabled: false, intervalMinutes: 360 });
    expect(before?.nextRefreshAt).toBeUndefined();

    const enabled = await app.request(`/api/subscriptions/${subscriptionId}`, {
      method: 'PATCH',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ autoRefresh: { enabled: true, intervalMinutes: 15 } }),
    });
    expect(enabled.status).toBe(200);
    const on = (await enabled.json()) as SubscriptionView;
    expect(on.autoRefresh).toEqual({ enabled: true, intervalMinutes: 15 });
    // Scheduled from the last attempt (a manual refresh also counts), not from "now".
    const nextAt = Date.parse(on.nextRefreshAt ?? '');
    expect(Number.isNaN(nextAt)).toBe(false);
    expect(nextAt).toBe(Date.parse(on.lastFetchAt ?? '') + 15 * 60_000);

    // A partial patch keeps the other half of the choice.
    const intervalOnly = await app.request(`/api/subscriptions/${subscriptionId}`, {
      method: 'PATCH',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ autoRefresh: { intervalMinutes: 30 } }),
    });
    expect(((await intervalOnly.json()) as SubscriptionView).autoRefresh).toEqual({
      enabled: true,
      intervalMinutes: 30,
    });

    const disabled = await app.request(`/api/subscriptions/${subscriptionId}`, {
      method: 'PATCH',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ autoRefresh: { enabled: false } }),
    });
    const off = (await disabled.json()) as SubscriptionView;
    expect(off.autoRefresh.enabled).toBe(false);
    expect(off.nextRefreshAt).toBeUndefined();
  });

  it('rejects an out-of-range auto refresh interval', async () => {
    for (const intervalMinutes of [1, 1441, 7.5]) {
      const response = await app.request(`/api/subscriptions/${subscriptionId}`, {
        method: 'PATCH',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ autoRefresh: { enabled: true, intervalMinutes } }),
      });
      expect(response.status, `intervalMinutes=${intervalMinutes}`).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_body' });
    }
  });

  it('refuses auto refresh for pasted content', async () => {
    const created = await app.request('/api/subscriptions', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ label: '粘贴的', content: 'proxies: []' }),
    });
    const view = (await created.json()) as SubscriptionView;
    const response = await app.request(`/api/subscriptions/${view.id}`, {
      method: 'PATCH',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ autoRefresh: { enabled: true } }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_auto_refresh' });
    // Turning it off (the default) stays allowed.
    const off = await app.request(`/api/subscriptions/${view.id}`, {
      method: 'PATCH',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ autoRefresh: { enabled: false } }),
    });
    expect(off.status).toBe(200);
    await app.request(`/api/subscriptions/${view.id}`, { method: 'DELETE', headers: headers() });
  });

  it('404s for unknown ids', async () => {
    const refresh = await app.request('/api/subscriptions/unknown/refresh', {
      method: 'POST',
      headers: headers(),
    });
    expect(refresh.status).toBe(404);
    const patch = await app.request('/api/subscriptions/unknown', {
      method: 'PATCH',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ label: 'nope' }),
    });
    expect(patch.status).toBe(404);
  });
});

describe('catalog', () => {
  it('lists sets with aggregated categories and sources', async () => {
    const response = await app.request('/api/catalog', { headers: headers() });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = (await response.json()) as {
      sets: { key: string; source: string; entryCount: number }[];
      categories: { key: string; count: number }[];
      sources: { key: string; count: number }[];
      lastSync?: unknown;
    };
    // 3 base + 3 app rulesets + the built-in sets (the two CN halves and Muse).
    expect(body.sets).toHaveLength(6 + BUILTIN_LOCAL_SETS.length);
    expect(body.categories.find((entry) => entry.key === 'base')?.count).toBe(3);
    expect(body.sources.find((entry) => entry.key === 'loyalsoldier')?.count).toBe(3);
    expect(body.sources.find((entry) => entry.key === 'builtin')?.count).toBe(BUILTIN_LOCAL_SETS.length);
    // 厂商拆分的大陆半边：内置规则集，条数是精确值，但没有上游更新时间（也不会被同步）。
    for (const builtin of BUILTIN_LOCAL_SETS) {
      const listed = body.sets.find((entry) => entry.key === builtin.key);
      expect(listed?.source).toBe('builtin');
      expect(listed?.entryCount).toBe(builtin.entries.length);
    }
    expect(body.lastSync).toBeTruthy();
  });

  it('runs a sync and returns the report', async () => {
    const response = await app.request('/api/catalog/sync', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ keys: ['blackmatrix7/YouTube'] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ total: 0, failed: 0 });
  });

  it('previews ruleset entries', async () => {
    const response = await app.request(
      `/api/catalog/${encodeURIComponent('blackmatrix7/YouTube')}/preview?limit=2`,
      { headers: headers() },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { entries: string[]; entryCount: number; delivery: string };
    expect(body.delivery).toBe('yaml-domain');
    expect(body.entries).toEqual(['+.youtube.com', 'googlevideo.com']);
    expect(body.entryCount).toBe(183);
  });

  it('previews a built-in set from its synthesized payload', async () => {
    const response = await app.request(
      `/api/catalog/${encodeURIComponent('builtin/microsoft-cn')}/preview?limit=3`,
      { headers: headers() },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      entries: string[];
      delivery: string;
      entryCount: number;
      synced: boolean;
      warnings: string[];
    };
    // 有真实载荷：不再是「尚未同步」，也不需要同步。
    expect(body.synced).toBe(true);
    expect(body.delivery).toBe('yaml-domain');
    expect(body.entryCount).toBe(104);
    expect(body.entries).toEqual(['+.aadrm.cn', '+.apihub-internal.cn', '+.appserviceenvironment.cn']);
    expect(body.warnings).toEqual([]);
  });

  it('exposes manual entries for a built-in set like for any other ruleset', async () => {
    const response = await app.request(
      `/api/catalog/${encodeURIComponent('builtin/apple-cn')}/overlay`,
      { headers: headers() },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ key: 'builtin/apple-cn', entries: [] });
  });

  it('404s for unknown keys', async () => {
    const response = await app.request(`/api/catalog/${encodeURIComponent('nope/x')}/preview`, {
      headers: headers(),
    });
    expect(response.status).toBe(404);
  });
});

describe('static assets', () => {
  it('serves index.html without caching', async () => {
    const response = await app.request('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toContain('SLC');
  });

  it('serves hashed assets with a long cache', async () => {
    const response = await app.request('/assets/app.js');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(response.headers.get('cache-control')).toContain('immutable');
  });

  it('falls back to index.html for SPA routes', async () => {
    const response = await app.request('/profiles/prf_123');
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('SLC');
  });

  it('never falls back to the SPA for unknown API routes', async () => {
    const response = await app.request('/api/nope', { headers: headers() });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'not_found' });
  });

  it('blocks path traversal', async () => {
    const response = await app.request('/..%2F..%2Fpackage.json');
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('SLC');
  });
});

describe('profiles', () => {
  const youtubeGroup = {
    id: 'g-yt',
    name: '📺 YouTube',
    rulesetKeys: ['blackmatrix7/YouTube'],
    target: 'main',
    enabled: true,
    order: 10,
    includeIp: false,
  };

  it('creates a profile with defaults', async () => {
    const response = await app.request('/api/profiles', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'smoke', groups: [youtubeGroup] }),
    });
    expect(response.status).toBe(200);
    const view = (await response.json()) as {
      id: string;
      token: string;
      subscriptionUrl: string;
      ruleCount: number;
      providerCount: number;
      config: { groups: unknown[] };
    };
    expect(view.id).toBeTruthy();
    expect(view.token.length).toBeGreaterThan(20);
    expect(view.subscriptionUrl).toBe(`http://127.0.0.1:18080/sub/${view.token}`);
    expect(view.ruleCount).toBeGreaterThan(0);
    expect(view.providerCount).toBe(1);
    expect(view.config.groups).toHaveLength(1);
    profileId = view.id;
    profileToken = view.token;
  });

  it('lists profiles', async () => {
    const response = await app.request('/api/profiles', { headers: headers() });
    const list = (await response.json()) as { id: string; subscriptionUrl: string }[];
    expect(list.map((item) => item.id)).toContain(profileId);
    expect(list[0]?.subscriptionUrl).toContain('/sub/');
  });

  it('updates a profile with the flat body form', async () => {
    const response = await app.request(`/api/profiles/${profileId}`, {
      method: 'PUT',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        groups: [
          youtubeGroup,
          {
            id: 'g-tg',
            name: 'Telegram',
            rulesetKeys: ['blackmatrix7/Telegram'],
            target: 'main',
            enabled: true,
            order: 20,
            includeIp: false,
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const view = (await response.json()) as { config: { groups: unknown[] } };
    expect(view.config.groups).toHaveLength(2);
  });

  it('updates a profile with the wrapped config body form', async () => {
    const response = await app.request(`/api/profiles/${profileId}`, {
      method: 'PUT',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ name: 'smoke-renamed', config: { options: { mode: 'inline' } } }),
    });
    expect(response.status).toBe(200);
    const view = (await response.json()) as {
      name: string;
      config: { name: string; options: { mode: string } };
    };
    expect(view.name).toBe('smoke-renamed');
    expect(view.config.options.mode).toBe('inline');

    const revert = await app.request(`/api/profiles/${profileId}`, {
      method: 'PUT',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ config: { options: { mode: 'provider' } } }),
    });
    const reverted = (await revert.json()) as { config: { options: { mode: string } } };
    expect(reverted.config.options.mode).toBe('provider');
  });

  it('emits per-subscription pairs and a single proxy group per App', async () => {
    const response = await app.request(`/sub/${profileToken}`);
    expect(response.status).toBe(200);
    const doc = parseYaml(await response.text()) as {
      'proxy-groups'?: { name: string; type: string; proxies?: string[]; use?: string[] }[];
    };
    const groups = doc['proxy-groups'] ?? [];
    const names = groups.map((entry) => entry.name);
    // The seeded subscription label is `renamed` (see the PATCH test above); no option
    // is needed for per-subscription groups any more.
    expect(names).toContain('renamed');
    expect(names).toContain('renamed Auto');
    // Default options: no global url-test group, so nothing may reference it.
    expect(names).not.toContain(CORE_GROUP_NAMES.auto);
    // One row per App: the rules target that name and every egress choice lives inside it.
    expect(names).toContain('📺 YouTube');
    expect(names).toContain('Telegram');
    expect(names.filter((name) => name.startsWith('📺 YouTube '))).toEqual([]);
    expect(names).not.toContain('📺 YouTube 自动选择');
    expect(groups.find((entry) => entry.name === 'renamed')?.proxies).toEqual([
      'renamed Auto',
    ]);
    expect(groups.find((entry) => entry.name === 'renamed Auto')?.type).toBe('url-test');
    expect(groups.find((entry) => entry.name === 'renamed Auto')?.use).toEqual(['renamed']);
    const youtube = groups.find((entry) => entry.name === '📺 YouTube');
    expect(youtube?.type).toBe('select');
    expect(youtube?.proxies).toEqual(
      expect.arrayContaining([CORE_GROUP_NAMES.main, 'renamed', 'renamed Auto']),
    );
    expect(youtube?.proxies).not.toContain(CORE_GROUP_NAMES.auto);
    const main = groups.find((entry) => entry.name === CORE_GROUP_NAMES.main);
    expect(main?.proxies).toContain('renamed');
  });

  it('accepts sub: / subauto: as an App-group default and pre-selects the pair', async () => {
    const preview = async (target: string): Promise<Response> =>
      app.request(`/api/profiles/${profileId}/preview`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ config: { groups: [{ ...youtubeGroup, target }] } }),
      });
    const firstGroupOf = async (target: string): Promise<string | undefined> => {
      const response = await preview(target);
      expect(response.status, target).toBe(200);
      const body = (await response.json()) as PreviewResponse;
      const doc = parseYaml(body.yaml) as { 'proxy-groups'?: { name: string; proxies?: string[] }[] };
      return doc['proxy-groups']?.find((entry) => entry.name === '📺 YouTube')?.proxies?.[0];
    };

    // `sub:` pins the subscription select group, `subauto:` its url-test sibling.
    expect(await firstGroupOf(`sub:${subscriptionId}`)).toBe('renamed');
    expect(await firstGroupOf(`subauto:${subscriptionId}`)).toBe('renamed Auto');

    // Anything outside the accepted kinds is still rejected by the schema.
    expect((await preview('bogus:1')).status).toBe(400);
  });

  it('accepts REJECT as an App-group default so ad groups can block traffic', async () => {
    type ParsedGroup = { name: string; type: string; proxies?: string[]; use?: string[] };
    const before = (await (await app.request('/api/profiles', { headers: headers() })).json()) as {
      id: string;
      config: { groups: { id: string; name: string; target: string }[] };
    }[];
    const current = before.find((item) => item.id === profileId);
    expect(current).toBeDefined();
    const originalGroups = current?.config.groups ?? [];
    const blocking = originalGroups.map((group, index) =>
      index === 0 ? { ...group, target: 'reject' } : group,
    );
    const restore = async () => {
      await app.request(`/api/profiles/${profileId}`, {
        method: 'PUT',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ config: { groups: originalGroups } }),
      });
    };
    try {
      const put = await app.request(`/api/profiles/${profileId}`, {
        method: 'PUT',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ config: { groups: blocking } }),
      });
      expect(put.status).toBe(200);

      const doc = parseYaml(await (await app.request(`/sub/${profileToken}`)).text()) as {
        'proxy-groups'?: ParsedGroup[];
        rules?: string[];
      };
      const selectName = originalGroups[0]?.name ?? '';
      const select = doc['proxy-groups']?.find((entry) => entry.name === selectName);
      expect(select?.proxies?.[0]).toBe('REJECT');
      expect(select?.proxies).toContain('DIRECT');
      // The rules must still target that select group — REJECT is the default entry.
      expect(doc.rules?.some((line) => line.startsWith('RULE-SET,') && line.endsWith(`,${selectName}`))).toBe(true);

      const preview = await app.request(`/api/profiles/${profileId}/preview`, {
        method: 'POST',
        headers: headers(),
      });
      const body = (await preview.json()) as PreviewResponse;
      expect(body.groups.find((item) => item.name === originalGroups[0]?.name)?.defaultPolicy).toBe('REJECT');
    } finally {
      // Restore the stored groups even if an assertion above fails, so later tests keep
      // their fixture.
      await restore();
    }
  });

  it('exposes the builtin base ruleset keys (ads) on the catalog response', async () => {
    const response = await app.request('/api/catalog', { headers: headers() });
    const body = (await response.json()) as { baseKeys?: { private?: string; ads?: string; cnIp?: string } };
    expect(body.baseKeys).toBeDefined();
    expect(body.baseKeys?.private).toBe('loyalsoldier/private');
    expect(body.baseKeys?.ads).toBe('loyalsoldier/reject');
    expect(body.baseKeys?.cnIp).toBe('loyalsoldier/cncidr');
  });

  it('accepts and strips the removed perSubscriptionGroups option', async () => {
    // A legacy client may still send the old key: it must not break the PUT, and it
    // must not survive into the stored config.
    const response = await app.request(`/api/profiles/${profileId}`, {
      method: 'PUT',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ config: { options: { perSubscriptionGroups: true } } }),
    });
    expect(response.status).toBe(200);
    const view = (await response.json()) as {
      config: { options: Record<string, unknown> };
    };
    expect(view.config.options).not.toHaveProperty('perSubscriptionGroups');
    // The explicit rebuild keeps the rest of the options intact.
    expect(view.config.options.mode).toBe('provider');
    expect(view.config.options.udp).toBe('inherit');
    expect(view.config.options.adBlock).toBe(true);
  });

  it('maps a legacy boolean udp option onto the explicit policy', async () => {
    // Old clients send `true`/`false`; the API must translate instead of rejecting or
    // storing a boolean that the renderer no longer understands.
    const setUdp = async (udp: unknown): Promise<unknown> => {
      const response = await app.request(`/api/profiles/${profileId}`, {
        method: 'PUT',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ config: { options: { udp } } }),
      });
      expect(response.status).toBe(200);
      const view = (await response.json()) as { config: { options: { udp: unknown } } };
      return view.config.options.udp;
    };
    expect(await setUdp(true)).toBe('on');
    expect(await setUdp(false)).toBe('off');
    expect(await setUdp('inherit')).toBe('inherit');
  });

  it('previews without persisting', async () => {
    const before = await app.request('/api/profiles', { headers: headers() });
    const beforeList = (await before.json()) as unknown[];
    const response = await app.request(`/api/profiles/${profileId}/preview`, {
      method: 'POST',
      headers: headers(),
    });
    expect(response.status).toBe(200);
    const preview = (await response.json()) as PreviewResponse;
    const doc = parseYaml(preview.yaml) as { rules?: string[]; 'rule-providers'?: Record<string, unknown> };
    expect(preview.ruleCount).toBeGreaterThan(2);
    expect(preview.groups.map((group) => group.name)).toContain('📺 YouTube');
    // The preview reports the planned policy names, not the stored target.
    expect(preview.groups[0]).toMatchObject({
      id: 'g-yt',
      name: '📺 YouTube',
      policy: '📺 YouTube',
      defaultPolicy: CORE_GROUP_NAMES.main,
    });
    expect(preview.groups[0]?.ruleCount).toBeGreaterThan(0);
    expect(preview.duplicatesRemoved).toBe(0);
    expect(preview.conflicts).toEqual([]);
    // The drawer renders a node list instead of the raw YAML: name / protocol / stack,
    // never the address or port. In provider mode the nodes travel via the provider, so
    // ask for a self-contained render and compare with `proxies:`.
    expect(preview.nodes.length).toBeGreaterThan(0);
    expect(preview.nodes[0]).toMatchObject({ subscription: expect.any(String), type: expect.any(String) });
    expect(Array.isArray(preview.nodes[0]?.features)).toBe(true);
    expect(preview.nodes[0]).not.toHaveProperty('server');
    expect(preview.nodes[0]).not.toHaveProperty('port');
    const localPreview = (await (
      await app.request(`/api/profiles/${profileId}/preview`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ config: { options: { mode: 'local' } } }),
      })
    ).json()) as PreviewResponse;
    const localNodes = (parseYaml(localPreview.yaml) as { proxies?: { name: string }[] }).proxies ?? [];
    expect(localNodes.length).toBeGreaterThan(0);
    expect(localPreview.nodes.map((node) => node.name)).toEqual(localNodes.map((node) => node.name));
    expect(doc.rules?.at(-1)).toBe('MATCH,🐟 漏网之鱼');
    expect(doc['rule-providers']).toBeTruthy();
    const after = await app.request('/api/profiles', { headers: headers() });
    expect(((await after.json()) as unknown[]).length).toBe(beforeList.length);
  });

  it('deletes a profile together with its app groups, leaving other profiles untouched', async () => {
    // 应用组 live inside the profile document (one JSON file holds every profile), so deleting
    // a profile must take its groups with it — and must not touch a sibling's groups.
    const createProfile = async (name: string, groups: unknown[]): Promise<string> => {
      const response = await app.request('/api/profiles', {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ name, groups }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { id: string }).id;
    };
    const doomed = await createProfile('doomed', [
      youtubeGroup,
      { ...youtubeGroup, id: 'g-tg', name: 'Telegram', order: 20 },
    ]);
    const keeper = await createProfile('keeper', [{ ...youtubeGroup, id: 'g-netflix', name: 'Netflix' }]);

    const removed = await app.request(`/api/profiles/${doomed}`, {
      method: 'DELETE',
      headers: headers(),
    });
    expect(removed.status).toBe(204);

    const list = (await (await app.request('/api/profiles', { headers: headers() })).json()) as {
      id: string;
      config: { groups: { name: string; rulesetKeys: string[] }[] };
    }[];
    expect(list.map((item) => item.id)).not.toContain(doomed);
    const survivor = list.find((item) => item.id === keeper);
    // Every group of the deleted profile is gone with it; the sibling keeps its own.
    expect(survivor?.config.groups.map((group) => group.name)).toEqual(['Netflix']);
    expect(survivor?.config.groups[0]?.rulesetKeys).toEqual(['blackmatrix7/YouTube']);

    // Leave the profile list as the later deletion test expects it.
    const cleanup = await app.request(`/api/profiles/${keeper}`, {
      method: 'DELETE',
      headers: headers(),
    });
    expect(cleanup.status).toBe(204);
  });
});

describe('public subscription endpoints', () => {
  it('serves the subscription YAML with headers', async () => {
    const response = await app.request(`/sub/${profileToken}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/yaml; charset=utf-8');
    expect(response.headers.get('profile-update-interval')).toBe('24');
    expect(response.headers.get('subscription-userinfo')).toBe(
      'upload=1; download=2; total=10; expire=1900000000',
    );
    expect(response.headers.get('content-disposition')).toContain('attachment; filename=');
    const etag = response.headers.get('etag');
    expect(etag).toBeTruthy();

    const doc = parseYaml(await response.text()) as { rules?: string[]; 'proxy-groups'?: unknown[] };
    expect(doc['proxy-groups']?.length).toBeGreaterThan(0);
    expect(doc.rules?.at(-1)).toBe('MATCH,🐟 漏网之鱼');

    const cached = await app.request(`/sub/${profileToken}`, {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(cached.status).toBe(304);
  });

  it('404s unknown tokens', async () => {
    const response = await app.request('/sub/does-not-exist');
    expect(response.status).toBe(404);
  });

  it('serves one subscription as a proxy-provider document', async () => {
    const response = await app.request(`/p/${profileToken}/${subscriptionId}`);
    expect(response.status).toBe(200);
    const doc = parseYaml(await response.text()) as { proxies: { name: string; udp?: boolean }[] };
    expect(doc.proxies).toHaveLength(88);
    expect(doc.proxies[0]?.name.startsWith('renamed · ')).toBe(true);
    // Default policy is inherit: the fixture airport declares `udp: false` on every node,
    // so the provider document must keep that value instead of forcing it either way.
    expect(doc.proxies.every((node) => node.udp === false)).toBe(true);
  });

  it('refuses providers for subscriptions the profile does not use', async () => {
    const response = await app.request(`/p/${profileToken}/sub_other`);
    expect(response.status).toBe(404);
  });

  it('serves rule payloads by catalog key', async () => {
    const response = await app.request(`/r/${profileToken}/${encodeURIComponent('blackmatrix7/YouTube')}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/yaml; charset=utf-8');
    expect(await response.text()).toContain('youtube.com');
  });

  it('serves the compacted .mrs snapshot when the path asks for it', async () => {
    const response = await app.request(`/r/${profileToken}/${encodeURIComponent('blackmatrix7/YouTube')}.mrs`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('etag')).toBe('"mrs-blackmatrix7/YouTube"');
    expect(await response.text()).toBe('mrs-demo');
  });

  it('404s rules the profile does not reference', async () => {
    const response = await app.request(`/r/${profileToken}/${encodeURIComponent('blackmatrix7/Netflix')}`);
    expect(response.status).toBe(404);
  });

  it('rotates the token and invalidates the old URL', async () => {
    const response = await app.request(`/api/profiles/${profileId}/rotate-token`, {
      method: 'POST',
      headers: headers(),
    });
    expect(response.status).toBe(200);
    const view = (await response.json()) as { token: string };
    expect(view.token).not.toBe(profileToken);
    const oldUrl = await app.request(`/sub/${profileToken}`);
    expect(oldUrl.status).toBe(404);
    profileToken = view.token;
    const newUrl = await app.request(`/sub/${profileToken}`);
    expect(newUrl.status).toBe(200);
  });

  it('deletes profiles and subscriptions', async () => {
    const deleteProfile = await app.request(`/api/profiles/${profileId}`, {
      method: 'DELETE',
      headers: headers(),
    });
    expect(deleteProfile.status).toBe(204);
    const deleteSubscription = await app.request(`/api/subscriptions/${subscriptionId}`, {
      method: 'DELETE',
      headers: headers(),
    });
    expect(deleteSubscription.status).toBe(204);

    const profiles = (await (await app.request('/api/profiles', { headers: headers() })).json()) as unknown[];
    const subscriptions = (await (
      await app.request('/api/subscriptions', { headers: headers() })
    ).json()) as unknown[];
    expect(profiles).toHaveLength(0);
    expect(subscriptions).toHaveLength(0);
  });

  it('logs out by clearing the cookie', async () => {
    const response = await app.request('/api/auth/logout', { method: 'POST', headers: headers() });
    expect(response.status).toBe(204);
    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('slc_session=');
    expect(setCookie).toContain('Max-Age=0');
  });
});
