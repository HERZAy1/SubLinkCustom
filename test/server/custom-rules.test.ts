/**
 * End-to-end HTTP tests for custom rulesets: the `/api/catalog/custom` CRUD contract, the
 * catalog listing counters, the preview endpoint, and both render paths (provider mode
 * serves the payload through `/r/<token>/custom%2F<slug>`, local mode inlines it).
 *
 * Uses the real `createCatalog` over a temp data directory; the only stand-in is the
 * fetcher used to create the airport subscription fixture.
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
import { createCatalog } from '../../src/server/catalog/index';
import { loadConfig } from '../../src/server/config';
import type { FetchedBytes, FetchedText, SubFetcher } from '../../src/server/contracts';
import { silentLogger } from '../../src/server/logger';
import { createStore, SourceCipher } from '../../src/server/store';
import { BUILTIN_LOCAL_SETS } from '../../src/shared/builtin-sets';
import type { CatalogResponse, PreviewResponse, RuleSetMeta } from '../../src/shared/types';
import { FakeFetcher, testSet, writeManifest } from '../catalog/helpers';

const FIXTURE = fsSync.readFileSync(
  fileURLToPath(new URL('../../fixtures/airport-sample.yaml', import.meta.url)),
  'utf8',
);

const PASSWORD = 'passwd123';
const SECRET = 'test-secret-0123456789abcdef';

let rootDir: string;
let app: Hono;
let cookie = '';
let subscriptionId = '';
let customKey = '';
let profileId = '';
let profileToken = '';

function fakeFetcher(): SubFetcher {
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

beforeAll(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-custom-api-'));
  const staticDir = path.join(rootDir, 'public');
  await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><div id="root">SLC</div>', 'utf8');

  const dataDir = path.join(rootDir, 'data');
  const manifestPath = await writeManifest(rootDir, [
    testSet({
      key: 'loyalsoldier/private',
      source: 'loyalsoldier',
      delivery: 'yaml-domain',
      upstreamPath: 'private.txt',
      category: 'base',
    }),
  ]);
  const config = loadConfig(
    {
      PORT: '18081',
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
    fetcher: new FakeFetcher(),
    logger: silentLogger(),
  });
  await catalog.init();
  app = createApp({
    config,
    logger: silentLogger(),
    store,
    catalog,
    fetcher: fakeFetcher(),
    cipher,
  });
  cookie = await login();

  // One airport subscription so the profile has real nodes to point at.
  const created = await app.request('/api/subscriptions', {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ label: '机场A', content: FIXTURE }),
  });
  expect(created.status).toBe(200);
  subscriptionId = ((await created.json()) as { id: string }).id;
});

afterAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* CRUD over HTTP                                                      */
/* ------------------------------------------------------------------ */

describe('custom rulesets API: CRUD', () => {
  it('creates one, and the catalog listing/counters include it', async () => {
    const response = await app.request('/api/catalog/custom', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        name: 'X Patch',
        category: 'ai',
        entries: ['DOMAIN-SUFFIX,x.ai', '# 注释', ''],
      }),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { set: RuleSetMeta };
    customKey = body.set.key;

    expect(customKey).toBe('custom/x-patch');
    expect(body.set).toMatchObject({
      key: 'custom/x-patch',
      name: 'X Patch',
      source: 'custom',
      category: 'ai',
      upstreamPath: '',
      delivery: 'yaml-classical',
      behavior: 'classical',
      kind: 'domain',
      entryCount: 1,
    });

    const listing = await getCatalog();
    const custom = listing.sets.find((set) => set.key === customKey);
    expect(custom).toBeDefined();
    expect(custom?.source).toBe('custom');
    // Aggregated counters must count custom entries too.
    expect(listing.sources.find((entry) => entry.key === 'custom')?.count).toBe(1);
    expect(listing.sources.find((entry) => entry.key === 'custom')?.label).toBe('自定义');
    // `ai` 分类里除了这个自定义规则集，还有内置的 Muse（`builtin/muse`）。
    expect(listing.categories.find((entry) => entry.key === 'ai')?.count).toBe(
      1 + BUILTIN_LOCAL_SETS.filter((set) => set.category === 'ai').length,
    );
  });

  it('previews the stored entries for a custom key', async () => {
    const response = await app.request(
      `/api/catalog/${encodeURIComponent(customKey)}/preview?limit=5`,
      { headers: headers() },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      entries: string[];
      entryCount: number;
      delivery: string;
      synced: boolean;
    };
    expect(body.delivery).toBe('yaml-classical');
    expect(body.entries).toEqual(['DOMAIN-SUFFIX,x.ai']);
    expect(body.entryCount).toBe(1);
    expect(body.synced).toBe(true);
  });

  it('rejects invalid input with a readable Chinese 400', async () => {
    const cases: { body: Record<string, unknown>; detail: string }[] = [
      { body: { name: 'Bad', entries: ['URL-REGEX,^https://ads'] }, detail: '规则类型不支持' },
      { body: { name: 'Empty', entries: [] }, detail: '规则条目不能为空' },
      { body: { name: 'Target', entries: ['DOMAIN-SUFFIX,x.ai,我的分组'] }, detail: '第三段' },
      { body: { name: '', entries: ['DOMAIN,x.ai'] }, detail: '规则集名称不能为空' },
    ];
    for (const item of cases) {
      const response = await app.request('/api/catalog/custom', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify(item.body),
      });
      expect(response.status, JSON.stringify(item.body)).toBe(400);
      const error = (await response.json()) as { error: string; detail?: string };
      expect(error.detail ?? '').toContain(item.detail);
      expect(error.detail ?? '').toMatch(/[\u4e00-\u9fa5]/);
    }
    // Nothing from the failed attempts was persisted.
    const listing = await getCatalog();
    expect(listing.sets.filter((set) => set.source === 'custom')).toHaveLength(1);
  });

  it('updates in place and keeps the key', async () => {
    const before = (await getCatalog()).sets.find((set) => set.key === customKey);
    const response = await app.request(`/api/catalog/custom/${encodeURIComponent(customKey)}`, {
      method: 'PUT',
      headers: jsonHeaders(),
      body: JSON.stringify({
        name: 'X Patch 2',
        entries: ['DOMAIN-SUFFIX,y.ai', 'DOMAIN-SUFFIX,y.ai'],
      }),
    });
    expect(response.status).toBe(200);
    const { set } = (await response.json()) as { set: RuleSetMeta };
    expect(set.key).toBe(customKey);
    expect(set.name).toBe('X Patch 2');
    expect(set.category).toBe('ai'); // untouched by a partial patch
    expect(set.entryCount).toBe(1);
    expect(Date.parse(set.fetchedAt ?? '')).toBeGreaterThan(Date.parse(before?.fetchedAt ?? ''));

    const listing = await getCatalog();
    expect(listing.sets.find((item) => item.key === customKey)?.name).toBe('X Patch 2');

    const preview = await app.request(
      `/api/catalog/${encodeURIComponent(customKey)}/preview`,
      { headers: headers() },
    );
    expect(((await preview.json()) as { entries: string[] }).entries).toEqual(['DOMAIN-SUFFIX,y.ai']);
  });

  it('404s for unknown custom keys', async () => {
    const preview = await app.request(`/api/catalog/${encodeURIComponent('custom/nope')}/preview`, {
      headers: headers(),
    });
    expect(preview.status).toBe(404);
    const put = await app.request('/api/catalog/custom/custom%2Fnope', {
      method: 'PUT',
      headers: jsonHeaders(),
      body: JSON.stringify({ name: 'nope' }),
    });
    expect(put.status).toBe(404);
    const del = await app.request('/api/catalog/custom/custom%2Fnope', {
      method: 'DELETE',
      headers: headers(),
    });
    expect(del.status).toBe(404);
  });
});

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

describe('custom rulesets API: rendering', () => {
  beforeAll(async () => {
    const created = await app.request('/api/profiles', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        name: '自定义规则配置',
        subscriptionIds: [subscriptionId],
        groups: [
          {
            id: 'g-patch',
            name: 'X Patch',
            rulesetKeys: [customKey],
            target: 'main',
            enabled: true,
            order: 10,
            includeIp: false,
          },
        ],
      }),
    });
    expect(created.status).toBe(200);
    const view = (await created.json()) as { id: string; token: string };
    profileId = view.id;
    profileToken = view.token;
  });

  it('provider mode emits a rule-provider whose URL serves the custom payload', async () => {
    const response = await app.request(`/sub/${profileToken}`);
    expect(response.status).toBe(200);
    const doc = parseYaml(await response.text()) as {
      rules?: string[];
      'rule-providers'?: Record<string, { behavior?: string; format?: string; url?: string }>;
    };

    // The App group points at `RULE-SET,<provider>,X Patch`…
    expect(doc.rules?.some((line) => line.startsWith('RULE-SET,'))).toBe(true);
    const ruleLine = doc.rules?.find((line) => line.endsWith(',X Patch'));
    expect(ruleLine).toBeDefined();
    const providerName = ruleLine?.split(',')[1] ?? '';
    expect(providerName).not.toBe('');

    // …and the provider carries the classical behavior plus the encoded custom key.
    const provider = doc['rule-providers']?.[providerName];
    expect(provider).toBeDefined();
    expect(provider?.behavior).toBe('classical');
    expect(provider?.format).toBe('yaml');
    expect(provider?.url).toContain(`/r/${profileToken}/custom/x-patch`);

    // `/r/<token>/custom%2F<slug>` (the documented URL shape) answers with the payload.
    const encoded = await app.request(`/r/${profileToken}/custom%2Fx-patch`);
    expect(encoded.status).toBe(200);
    expect(encoded.headers.get('content-type')).toBe('text/yaml; charset=utf-8');
    expect(await encoded.text()).toContain('DOMAIN-SUFFIX,y.ai');

    // The un-encoded path the renderer emits works too.
    const plain = await app.request(`/r/${profileToken}/custom/x-patch`);
    expect(plain.status).toBe(200);
    expect(await plain.text()).toContain('DOMAIN-SUFFIX,y.ai');
  });

  it('local mode inlines the custom rules instead of referencing a provider', async () => {
    const response = await app.request(`/api/profiles/${profileId}/preview`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ config: { options: { mode: 'local' } } }),
    });
    expect(response.status).toBe(200);
    const preview = (await response.json()) as PreviewResponse;
    const doc = parseYaml(preview.yaml) as {
      rules?: string[];
      'rule-providers'?: Record<string, unknown>;
    };

    // The small custom list is expanded inline, targeting the App group.
    expect(doc.rules).toContain('DOMAIN-SUFFIX,y.ai,X Patch');
    expect(doc['rule-providers']?.['x-patch']).toBeUndefined();
  });

  it('deletes the custom ruleset and the listing drops it', async () => {
    const response = await app.request(`/api/catalog/custom/${encodeURIComponent(customKey)}`, {
      method: 'DELETE',
      headers: headers(),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });

    const listing = await getCatalog();
    expect(listing.sets.find((set) => set.key === customKey)).toBeUndefined();
    expect(listing.sources.find((entry) => entry.key === 'custom')?.count).toBe(0);

    const preview = await app.request(
      `/api/catalog/${encodeURIComponent(customKey)}/preview`,
      { headers: headers() },
    );
    expect(preview.status).toBe(404);

    const again = await app.request(`/api/catalog/custom/${encodeURIComponent(customKey)}`, {
      method: 'DELETE',
      headers: headers(),
    });
    expect(again.status).toBe(404);
  });
});
