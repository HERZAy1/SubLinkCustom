/**
 * `PUT /api/subscriptions/:id/source` (换源) over the real Hono app: uploading a YAML
 * payload, switching to a URL (and back), the 422 pre-check that must never wipe the
 * live nodes, body validation, UA handling and the auto-refresh convergence.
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
import type { FetchedBytes, FetchedText, SubFetcher } from '../../src/server/contracts';
import { silentLogger } from '../../src/server/logger';
import { createStore, SourceCipher, type DataStore } from '../../src/server/store';
import type { Subscription, SubscriptionView } from '../../src/shared/types';
import { createFakeCatalog } from './fixtures';

const FIXTURE = fsSync.readFileSync(
  fileURLToPath(new URL('../../fixtures/airport-sample.yaml', import.meta.url)),
  'utf8',
);
/** The sample airport has 88 parsable nodes (mirrors `api.test.ts`). */
const FIXTURE_NODES = 88;
const PASSWORD = 'passwd123';
const SECRET = 'test-secret-0123456789abcdef';
const SUB_URL = 'https://airport.example.com/api/v1/client/subscribe?token=topsecret-token';
const MASKED_URL = 'https://airport.example.com/***';
/** One node, deliberately different from the fixture: tells the two sources apart. */
const OTHER_AIRPORT = [
  'proxies:',
  '  - {name: 旧来源节点, server: old.example.com, port: 443, type: trojan, password: REDACTED}',
  'proxy-groups: []',
].join('\n');

let dataDir: string;
let app: Hono;
let store: DataStore;
let cipher: SourceCipher;
let cookie = '';
const fetchCalls: string[] = [];

function fakeFetcher(): SubFetcher {
  return {
    async fetchText(url: string, ua?: string): Promise<FetchedText> {
      fetchCalls.push(url);
      return {
        status: 200,
        url,
        headers: { 'content-type': 'text/yaml' },
        body: FIXTURE,
        ua: ua ?? 'clash.meta',
      };
    },
    async fetchBytes(url: string): Promise<FetchedBytes> {
      return { status: 200, url, headers: {}, bytes: new Uint8Array([1, 2, 3]), ua: 'clash.meta' };
    },
  };
}

function headers(): Record<string, string> {
  return { ...(cookie ? { cookie } : {}), 'content-type': 'application/json' };
}

async function post(body: unknown): Promise<SubscriptionView> {
  const response = await app.request('/api/subscriptions', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as SubscriptionView;
}

async function replaceSource(id: string, body: unknown): Promise<Response> {
  return app.request(`/api/subscriptions/${id}/source`, {
    method: 'PUT',
    headers: headers(),
    body: JSON.stringify(body),
  });
}

async function replaceSourceOk(id: string, body: unknown): Promise<SubscriptionView> {
  const response = await replaceSource(id, body);
  expect(response.status).toBe(200);
  return (await response.json()) as SubscriptionView;
}

/** The row exactly as persisted (sourceEnc included) — the API view hides it. */
function storedRow(id: string): Subscription {
  const row = store.subscriptions.get(id);
  if (!row) throw new Error(`订阅不存在: ${id}`);
  return row;
}

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-source-'));
  const config = loadConfig(
    {
      DATA_DIR: dataDir,
      APP_PASSWORD: PASSWORD,
      APP_SECRET: SECRET,
      SYNC_ON_START: 'false',
    },
    dataDir,
  );
  cipher = new SourceCipher(SECRET);
  store = createStore({ dataDir, cipher, logger: silentLogger() });
  await store.init();
  const catalog = createFakeCatalog([]);
  await catalog.init();
  app = createApp({
    config,
    logger: silentLogger(),
    store,
    catalog,
    fetcher: fakeFetcher(),
    cipher,
  });

  const login = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('PUT /api/subscriptions/:id/source — 上传 YAML', () => {
  it('replaces a pasted source with the uploaded file and re-parses it', async () => {
    const created = await post({ label: '粘贴的机场', content: OTHER_AIRPORT });
    expect(created.sourceKind).toBe('paste');
    expect(created.proxyCount).toBe(1);

    const updated = await replaceSourceOk(created.id, {
      content: FIXTURE,
      fileName: 'airport-2024.yaml',
    });
    expect(updated.sourceKind).toBe('paste');
    expect(updated.status).toBe('ok');
    expect(updated.proxyCount).toBe(FIXTURE_NODES);
    expect(updated.sourceHint).toBe(`上传文件（airport-2024.yaml · ${FIXTURE.length} 字符）`);

    // GET reads the same row back.
    const list = (await (
      await app.request('/api/subscriptions', { headers: headers() })
    ).json()) as SubscriptionView[];
    expect(list.find((item) => item.id === created.id)?.sourceHint).toBe(updated.sourceHint);
  });

  it('stores the payload encrypted, never as readable YAML on disk', async () => {
    const created = await post({ label: '落盘检查', content: OTHER_AIRPORT });
    await replaceSourceOk(created.id, { content: FIXTURE, fileName: 'airport-2024.yaml' });

    const raw = await fs.readFile(path.join(dataDir, 'subscriptions.json'), 'utf8');
    // The source document itself must not survive in clear text; only the ciphertext does.
    expect(raw).not.toContain('proxy-groups: []');
    expect(raw).not.toContain('mixed-port');
    expect(raw).not.toContain('port: 7890');

    const row = storedRow(created.id);
    expect(row.sourceEnc).not.toContain('proxies:');
    expect(cipher.decrypt(row.sourceEnc)).toBe(FIXTURE);
  });
});

describe('PUT /api/subscriptions/:id/source — 换来源方向', () => {
  it('converges auto refresh to off when a URL row becomes pasted content', async () => {
    const created = await post({ label: '自动更新的机场', url: SUB_URL });
    expect(created.sourceKind).toBe('url');

    const enabled = await app.request(`/api/subscriptions/${created.id}`, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ autoRefresh: { enabled: true, intervalMinutes: 30 } }),
    });
    expect(((await enabled.json()) as SubscriptionView).autoRefresh).toEqual({
      enabled: true,
      intervalMinutes: 30,
    });

    const updated = await replaceSourceOk(created.id, {
      content: FIXTURE,
      fileName: 'airport-2024.yaml',
    });
    expect(updated.sourceKind).toBe('paste');
    // No address to fetch anymore: the switch is forced off, the interval is kept.
    expect(updated.autoRefresh).toEqual({ enabled: false, intervalMinutes: 30 });
    expect(updated.nextRefreshAt).toBeUndefined();

    const list = (await (
      await app.request('/api/subscriptions', { headers: headers() })
    ).json()) as SubscriptionView[];
    expect(list.find((item) => item.id === created.id)?.autoRefresh.enabled).toBe(false);
  });

  it('switches pasted content to a URL and pulls the nodes from it', async () => {
    const created = await post({ label: '改回链接', content: OTHER_AIRPORT });
    const before = fetchCalls.length;

    const updated = await replaceSourceOk(created.id, { url: SUB_URL });
    expect(updated.sourceKind).toBe('url');
    expect(updated.sourceHint).toBe(MASKED_URL);
    expect(updated.proxyCount).toBe(FIXTURE_NODES);
    expect(fetchCalls.length).toBe(before + 1);

    // The new link is encrypted like any other source.
    const row = storedRow(created.id);
    expect(row.sourceKind).toBe('url');
    expect(cipher.decrypt(row.sourceEnc)).toBe(SUB_URL);
    expect(row.sourceHint).not.toContain('topsecret');
  });
});

describe('PUT /api/subscriptions/:id/source — 校验', () => {
  it('rejects a payload with no parsable node and leaves the row untouched', async () => {
    const created = await post({ label: '线上机场', content: FIXTURE });
    const before = storedRow(created.id);

    const response = await replaceSource(created.id, { content: 'not a subscription at all' });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string; detail?: string };
    expect(body.error).toBe('no_proxies');
    expect(body.detail).toContain('未从内容中解析到节点：');
    expect(body.detail).toContain('无法识别的订阅格式');

    const after = storedRow(created.id);
    expect(after.sourceEnc).toBe(before.sourceEnc);
    expect(after.proxyCount).toBe(FIXTURE_NODES);
    expect(after.sourceHint).toBe(before.sourceHint);
    expect(after.updatedAt).toBe(before.updatedAt);
  });

  it('rejects url + content, neither, and a non-http URL with 400', async () => {
    const created = await post({ label: '参数校验', content: OTHER_AIRPORT });
    for (const body of [
      { url: SUB_URL, content: FIXTURE },
      { label: '只有标签' },
      { url: 'ftp://airport.example.com/sub' },
    ]) {
      const response = await replaceSource(created.id, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(['invalid_body', 'invalid_url']).toContain(payload.error);
    }
    // The failed attempts left the row alone.
    expect(storedRow(created.id).sourceHint).toBe(`粘贴内容（${OTHER_AIRPORT.length} 字符）`);
  });

  it('404s for an unknown id', async () => {
    const response = await replaceSource('unknown', { content: FIXTURE });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'not_found' });
  });
});

describe('PUT /api/subscriptions/:id/source — UA', () => {
  it('keeps the stored UA when the body omits it, and clears it with an empty string', async () => {
    const created = await post({ label: 'UA 机场', content: OTHER_AIRPORT, ua: 'clash.meta' });
    expect(storedRow(created.id).ua).toBe('clash.meta');

    await replaceSourceOk(created.id, { content: FIXTURE, fileName: 'a.yaml' });
    expect(storedRow(created.id).ua).toBe('clash.meta');

    await replaceSourceOk(created.id, { content: FIXTURE, fileName: 'a.yaml', ua: 'sing-box' });
    expect(storedRow(created.id).ua).toBe('sing-box');

    await replaceSourceOk(created.id, { content: FIXTURE, fileName: 'a.yaml', ua: '' });
    expect(storedRow(created.id).ua).toBeUndefined();
  });

  it('updates the label only when one is sent', async () => {
    const created = await post({ label: '旧标签', content: OTHER_AIRPORT });
    const renamed = await replaceSourceOk(created.id, { label: '新标签', content: FIXTURE });
    expect(renamed.label).toBe('新标签');

    const kept = await replaceSourceOk(created.id, { content: OTHER_AIRPORT });
    expect(kept.label).toBe('新标签');
  });
});

/* ------------------------------------------------------------------ */
/* 并发：换源时必须等掉正在解析旧来源的刷新                           */
/* ------------------------------------------------------------------ */

describe('PUT /api/subscriptions/:id/source — 与刷新并发', () => {
  let raceDir: string;
  let raceApp: Hono;
  let raceStore: DataStore;
  let raceCookie = '';
  /** One resolver per fetch that is currently blocked inside `fetchText`. */
  const gates: (() => void)[] = [];

  function raceHeaders(): Record<string, string> {
    return { cookie: raceCookie, 'content-type': 'application/json' };
  }

  async function waitForGate(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (gates.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error('fetch 未在预期时间内开始');
  }

  beforeAll(async () => {
    raceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-source-race-'));
    const config = loadConfig(
      { DATA_DIR: raceDir, APP_PASSWORD: PASSWORD, APP_SECRET: SECRET, SYNC_ON_START: 'false' },
      raceDir,
    );
    const raceCipher = new SourceCipher(SECRET);
    raceStore = createStore({ dataDir: raceDir, cipher: raceCipher, logger: silentLogger() });
    await raceStore.init();
    const catalog = createFakeCatalog([]);
    await catalog.init();
    const fetcher: SubFetcher = {
      async fetchText(url: string, ua?: string): Promise<FetchedText> {
        await new Promise<void>((resolve) => gates.push(resolve));
        return {
          status: 200,
          url,
          headers: { 'content-type': 'text/yaml' },
          body: OTHER_AIRPORT,
          ua: ua ?? 'clash.meta',
        };
      },
      async fetchBytes(url: string): Promise<FetchedBytes> {
        return { status: 200, url, headers: {}, bytes: new Uint8Array([1]), ua: 'clash.meta' };
      },
    };
    raceApp = createApp({
      config,
      logger: silentLogger(),
      store: raceStore,
      catalog,
      fetcher,
      cipher: raceCipher,
    });
    const login = await raceApp.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    raceCookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  });

  afterAll(async () => {
    await fs.rm(raceDir, { recursive: true, force: true });
  });

  it('waits for the old refresh and ends up on the new source', async () => {
    const seeded: Subscription = {
      id: 'sub_swap_race',
      label: '旧链接机场',
      sourceKind: 'url',
      sourceEnc: new SourceCipher(SECRET).encrypt(SUB_URL),
      sourceHint: MASKED_URL,
      createdAt: new Date('2026-11-26T00:00:00Z').toISOString(),
      updatedAt: new Date('2026-11-26T00:00:00Z').toISOString(),
      status: 'ok',
      proxyCount: 0,
    };
    await raceStore.subscriptions.put(seeded);

    // A refresh of the OLD url is running and blocked inside fetchText.
    const refreshing = raceApp.request(`/api/subscriptions/${seeded.id}/refresh`, {
      method: 'POST',
      headers: raceHeaders(),
    });
    await waitForGate();

    // The source is replaced while that refresh is still fetching.
    const replacing = raceApp.request(`/api/subscriptions/${seeded.id}/source`, {
      method: 'PUT',
      headers: raceHeaders(),
      body: JSON.stringify({ content: FIXTURE, fileName: 'airport-2024.yaml' }),
    });
    // 换源在旧刷新落盘前不能写行（`waitForRefresh` 挡住了），否则旧结果会盖上来。
    for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(raceStore.subscriptions.get(seeded.id)?.sourceKind).toBe('url');

    gates[0]?.();
    const [refreshResponse, replaceResponse] = await Promise.all([refreshing, replacing]);
    expect(refreshResponse.status).toBe(200);
    expect(replaceResponse.status).toBe(200);

    // The old refresh produced the OTHER_AIRPORT (1 node); the final row must be the
    // uploaded fixture (88 nodes) and keep the paste source.
    const updated = (await replaceResponse.json()) as SubscriptionView;
    expect(updated.sourceKind).toBe('paste');
    expect(updated.proxyCount).toBe(FIXTURE_NODES);
    expect(updated.sourceHint).toContain('airport-2024.yaml');

    const stored = raceStore.subscriptions.get(seeded.id);
    expect(stored?.sourceKind).toBe('paste');
    expect(stored?.proxyCount).toBe(FIXTURE_NODES);
    expect(stored?.sourceHint).toContain('airport-2024.yaml');
  });
});

