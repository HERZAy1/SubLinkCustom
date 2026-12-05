/**
 * 「获取记录」存储层：容量裁剪、访客聚合、按 profile 隔离、落盘不含 token 明文，
 * 以及坏文件的自我修复。
 */
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FetchHit } from '../../src/shared/types';
import { silentLogger } from '../../src/server/logger';
import { FetchLogStore } from '../../src/server/store/fetch-log';
import { shortHash } from '../../src/server/util/ids';

let dataDir: string;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-fetch-log-'));
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

const PROFILE_A = 'prf_a';
const PROFILE_B = 'prf_b';
/** 一条「绝不能出现在数据文件里」的订阅 token（运行时生成，避免被当成写死的密钥）。 */
const TOKEN = randomBytes(18).toString('base64url');

function makeHit(overrides: Partial<FetchHit> = {}): FetchHit {
  return {
    id: `fetch_${Math.random().toString(36).slice(2, 10)}`,
    profileId: PROFILE_A,
    at: '2026-12-05T08:00:00.000Z',
    result: 'ok',
    ip: '192.0.2.10',
    ipSource: 'socket',
    ua: 'clash.meta/v1.19.0',
    client: 'mihomo',
    browser: false,
    withSession: false,
    durationMs: 12,
    bytes: 2048,
    tokenFp: shortHash(TOKEN, 8),
    ...overrides,
  };
}

async function openStore(opts: { maxHits?: number; maxVisitors?: number } = {}): Promise<FetchLogStore> {
  const store = FetchLogStore.create({
    filePath: path.join(dataDir, 'fetch-log.json'),
    logger: silentLogger(),
    maxHits: opts.maxHits ?? 2000,
    maxVisitors: opts.maxVisitors ?? 1000,
  });
  await store.init();
  return store;
}

describe('FetchLogStore — 容量与淘汰', () => {
  it('keeps only the newest entries when the window overflows', async () => {
    const store = await openStore({ maxHits: 3 });
    for (let index = 0; index < 5; index += 1) {
      await store.record(
        makeHit({
          id: `fetch_${index}`,
          at: `2026-12-05T0${index}:00:00.000Z`,
          ip: `192.0.2.${10 + index}`,
        }),
      );
    }
    const view = store.list(PROFILE_A, 100);
    // 最旧的两条被淘汰，留下最新的三条，且按时间倒序。
    expect(view.hits.map((hit) => hit.id)).toEqual(['fetch_4', 'fetch_3', 'fetch_2']);
    expect(view.stats.total).toBe(3);
    expect(view.stats.uniqueIps).toBe(3);
  });

  it('evicts the oldest visitor rows by lastAt', async () => {
    const store = await openStore({ maxVisitors: 2 });
    await store.record(makeHit({ ip: '192.0.2.11', at: '2026-12-05T01:00:00.000Z' }));
    await store.record(makeHit({ ip: '192.0.2.12', at: '2026-12-05T02:00:00.000Z' }));
    await store.record(makeHit({ ip: '192.0.2.13', at: '2026-12-05T03:00:00.000Z' }));
    const view = store.list(PROFILE_A, 100);
    expect(view.visitors.map((visitor) => visitor.ip)).toEqual(['192.0.2.13', '192.0.2.12']);
    expect(view.stats.visitors).toBe(2);
  });
});

describe('FetchLogStore — 访客聚合', () => {
  it('merges the same ip + client + ua into one row and counts every fetch', async () => {
    const store = await openStore();
    await store.record(makeHit({ at: '2026-12-05T01:00:00.000Z', result: 'ok' }));
    await store.record(
      makeHit({
        at: '2026-12-05T02:00:00.000Z',
        result: 'unchanged',
        bytes: 0,
        acceptLanguage: 'zh-CN',
      }),
    );

    const view = store.list(PROFILE_A, 100);
    expect(view.visitors).toHaveLength(1);
    expect(view.visitors[0]).toMatchObject({
      ip: '192.0.2.10',
      client: 'mihomo',
      count: 2,
      firstAt: '2026-12-05T01:00:00.000Z',
      lastAt: '2026-12-05T02:00:00.000Z',
      lastResult: 'unchanged',
      acceptLanguage: 'zh-CN',
    });
    // 原始记录仍然两条：聚合不吞掉流水。
    expect(view.hits).toHaveLength(2);
  });

  it('splits rows when the UA (or client) changes', async () => {
    const store = await openStore();
    await store.record(makeHit({ at: '2026-12-05T01:00:00.000Z' }));
    await store.record(
      makeHit({
        at: '2026-12-05T02:00:00.000Z',
        ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0',
        client: '浏览器',
        browser: true,
      }),
    );

    const view = store.list(PROFILE_A, 100);
    expect(view.visitors).toHaveLength(2);
    // 按最近一次倒序：浏览器那条在最前。
    expect(view.visitors[0]?.client).toBe('浏览器');
    expect(view.visitors[0]?.browser).toBe(true);
    expect(view.stats.browserHits).toBe(1);
    expect(view.stats.clients).toHaveLength(2);
  });
});

describe('FetchLogStore — 按 profile 隔离', () => {
  it('only reports the requested profile and clears just that one', async () => {
    const store = await openStore();
    await store.record(makeHit({ at: '2026-12-05T01:00:00.000Z' }));
    await store.record(
      makeHit({ profileId: PROFILE_B, ip: '198.51.100.7', at: '2026-12-05T02:00:00.000Z' }),
    );

    expect(store.list(PROFILE_B, 100).hits).toHaveLength(1);
    expect(store.list(PROFILE_B, 100).visitors[0]?.ip).toBe('198.51.100.7');
    expect(store.list(PROFILE_A, 100).hits).toHaveLength(1);

    await store.clear(PROFILE_A);
    expect(store.list(PROFILE_A, 100).hits).toEqual([]);
    expect(store.list(PROFILE_A, 100).visitors).toEqual([]);
    expect(store.list(PROFILE_A, 100).stats.total).toBe(0);
    // 兄弟 profile 一条都不能少。
    expect(store.list(PROFILE_B, 100).hits).toHaveLength(1);
  });

  it('survives a reload from disk', async () => {
    const store = await openStore();
    await store.record(makeHit());
    const restored = await openStore();
    expect(restored.list(PROFILE_A, 100).hits).toHaveLength(1);
    expect(restored.list(PROFILE_A, 100).visitors).toHaveLength(1);
  });
});

describe('FetchLogStore — 查询', () => {
  async function seed(): Promise<FetchLogStore> {
    const store = await openStore();
    await store.record(
      makeHit({ id: 'fetch_1', at: '2026-12-05T01:00:00.000Z', ip: '192.0.2.10' }),
    );
    // 同一 IP + 同一客户端 + 同一 UA：合并成一个访客，count 累加。
    await store.record(
      makeHit({ id: 'fetch_2', at: '2026-12-05T03:00:00.000Z', ip: '192.0.2.10' }),
    );
    await store.record(
      makeHit({
        id: 'fetch_3',
        at: '2026-12-05T02:00:00.000Z',
        ip: '203.0.113.9',
        result: 'unchanged',
        bytes: 0,
        browser: true,
        client: '浏览器',
        ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0',
      }),
    );
    return store;
  }

  it('sorts hits newest first and honours the limit', async () => {
    const store = await seed();
    const view = store.list(PROFILE_A, 2);
    expect(view.hits.map((hit) => hit.id)).toEqual(['fetch_2', 'fetch_3']);
    expect(view.stats.total).toBe(3);
  });

  it('computes the dashboard numbers from the retained window', async () => {
    const store = await seed();
    const view = store.list(PROFILE_A, 100);
    expect(view.stats).toMatchObject({
      total: 3,
      delivered: 2,
      uniqueIps: 2,
      visitors: 2,
      browserHits: 1,
      lastAt: '2026-12-05T03:00:00.000Z',
    });
    expect(view.stats.clients).toEqual([
      { client: 'mihomo', count: 2 },
      { client: '浏览器', count: 1 },
    ]);
  });

  it('counts only the last 24 hours as recent', async () => {
    const store = await openStore();
    const now = Date.now();
    await store.record(makeHit({ at: new Date(now - 60_000).toISOString() }));
    await store.record(makeHit({ at: new Date(now - 3 * 86_400_000).toISOString() }));
    const view = store.list(PROFILE_A, 100);
    expect(view.stats.total).toBe(2);
    expect(view.stats.last24h).toBe(1);
  });

  it('caps the visitor list at 200 rows', async () => {
    const store = await openStore({ maxVisitors: 1000 });
    for (let index = 0; index < 205; index += 1) {
      await store.record(
        makeHit({
          ip: `192.0.2.${index % 200}`,
          ua: `client-${index}`,
          client: `客户端${index}`,
          at: new Date(Date.parse('2026-12-05T00:00:00.000Z') + index * 60_000).toISOString(),
        }),
      );
    }
    const view = store.list(PROFILE_A, 10);
    expect(view.stats.visitors).toBe(205);
    expect(view.visitors).toHaveLength(200);
    // 按 lastAt 倒序 ⇒ 最后写入的那条在最前。
    expect(view.visitors[0]?.client).toBe('客户端204');
  });
});

describe('FetchLogStore — 落盘与坏文件', () => {
  it('never persists the subscription token, only its fingerprint', async () => {
    const store = await openStore();
    const fingerprint = shortHash(TOKEN, 8);
    await store.record(makeHit({ tokenFp: fingerprint }));
    const raw = await fs.readFile(path.join(dataDir, 'fetch-log.json'), 'utf8');
    expect(raw).toContain(fingerprint);
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain('/sub/');
  });

  it('starts empty after an unparsable file and keeps a backup', async () => {
    await fs.writeFile(path.join(dataDir, 'fetch-log.json'), '{ not json', 'utf8');
    const store = await openStore();
    expect(store.list(PROFILE_A, 100).hits).toEqual([]);
    const files = await fs.readdir(dataDir);
    expect(files.some((file) => file.includes('.bak'))).toBe(true);
  });

  it('drops rows with missing or invalid fields instead of crashing', async () => {
    const file = path.join(dataDir, 'fetch-log.json');
    // 手改过的文件：坏行（类型不对、缺字段）必须整行丢弃，而不是让 store 崩掉。
    const brokenResult = { ...makeHit({ id: 'fetch_bad_result' }), result: 'weird' };
    const brokenSource = { ...makeHit({ id: 'fetch_bad_ip_source' }), ipSource: 'proxy-header' };
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        hits: [{ id: 'broken' }, makeHit({ id: 'fetch_ok' }), brokenResult, brokenSource],
        visitors: [
          // 缺少 firstAt/lastAt/count：整行丢弃，不让半条记录进内存。
          { profileId: PROFILE_A, ip: '192.0.2.10', client: 'mihomo', browser: false },
        ],
      }),
      'utf8',
    );
    const store = await openStore();
    const view = store.list(PROFILE_A, 100);
    expect(view.hits.map((hit) => hit.id)).toEqual(['fetch_ok']);
    expect(view.visitors).toEqual([]);
  });

  it('trims rows on load when the configured limits shrank', async () => {
    const file = path.join(dataDir, 'fetch-log.json');
    const hits = Array.from({ length: 4 }, (_, index) =>
      makeHit({ id: `fetch_${index}`, at: `2026-12-05T0${index}:00:00.000Z` }),
    );
    await fs.writeFile(file, JSON.stringify({ version: 1, hits, visitors: [] }), 'utf8');
    const store = await openStore({ maxHits: 2 });
    expect(store.list(PROFILE_A, 100).hits.map((hit) => hit.id)).toEqual(['fetch_3', 'fetch_2']);
  });
});
