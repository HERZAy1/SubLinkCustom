/**
 * 「登录记录」存储层：容量裁剪、访客聚合、清空、查询排序与统计、落盘不含会话 token，
 * 以及坏文件的自我修复。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LoginHit } from '../../src/shared/types';
import { silentLogger } from '../../src/server/logger';
import { LoginLogStore } from '../../src/server/store/login-log';
import { shortHash } from '../../src/server/util/ids';

let dataDir: string;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-login-log-'));
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

/** 一条「绝不能出现在数据文件里」的会话 token（运行时生成，避免被当成写死的密钥）。 */
const SESSION_TOKEN = randomBytes(24).toString('base64url');
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function makeHit(overrides: Partial<LoginHit> = {}): LoginHit {
  return {
    id: `login_${Math.random().toString(36).slice(2, 10)}`,
    at: '2026-12-05T08:00:00.000Z',
    mode: 'password',
    ip: '192.0.2.10',
    ipSource: 'socket',
    ua: CHROME_UA,
    client: '浏览器',
    platform: 'Windows 10/11',
    basicAuthUsed: false,
    sessionFp: shortHash(SESSION_TOKEN, 8),
    ...overrides,
  };
}

async function openStore(opts: { maxHits?: number; maxVisitors?: number } = {}): Promise<LoginLogStore> {
  const store = LoginLogStore.create({
    filePath: path.join(dataDir, 'login-log.json'),
    logger: silentLogger(),
    maxHits: opts.maxHits ?? 1000,
    maxVisitors: opts.maxVisitors ?? 500,
  });
  await store.init();
  return store;
}

describe('LoginLogStore — 容量与淘汰', () => {
  it('keeps only the newest entries when the window overflows', async () => {
    const store = await openStore({ maxHits: 3 });
    for (let index = 0; index < 5; index += 1) {
      await store.record(
        makeHit({
          id: `login_${index}`,
          at: `2026-12-05T0${index}:00:00.000Z`,
          ip: `192.0.2.${10 + index}`,
        }),
      );
    }
    const view = store.list(100);
    // 最旧的两条被淘汰，留下最新的三条，且按时间倒序。
    expect(view.hits.map((hit) => hit.id)).toEqual(['login_4', 'login_3', 'login_2']);
    expect(view.stats.total).toBe(3);
    expect(view.stats.uniqueIps).toBe(3);
  });

  it('evicts the oldest visitor rows by lastAt', async () => {
    const store = await openStore({ maxVisitors: 2 });
    await store.record(makeHit({ ip: '192.0.2.11', at: '2026-12-05T01:00:00.000Z' }));
    await store.record(makeHit({ ip: '192.0.2.12', at: '2026-12-05T02:00:00.000Z' }));
    await store.record(makeHit({ ip: '192.0.2.13', at: '2026-12-05T03:00:00.000Z' }));
    const view = store.list(100);
    expect(view.visitors.map((visitor) => visitor.ip)).toEqual(['192.0.2.13', '192.0.2.12']);
    expect(view.stats.visitors).toBe(2);
  });
});

describe('LoginLogStore — 访客聚合', () => {
  it('merges the same ip + client + platform into one row and counts every login', async () => {
    const store = await openStore();
    await store.record(makeHit({ at: '2026-12-05T01:00:00.000Z', ua: 'Chrome/130.0.0.0' }));
    await store.record(makeHit({ at: '2026-12-05T02:00:00.000Z', mode: 'password+totp' }));

    const view = store.list(100);
    expect(view.visitors).toHaveLength(1);
    expect(view.visitors[0]).toMatchObject({
      ip: '192.0.2.10',
      client: '浏览器',
      platform: 'Windows 10/11',
      count: 2,
      firstAt: '2026-12-05T01:00:00.000Z',
      lastAt: '2026-12-05T02:00:00.000Z',
      // UA 取最近一次：客户端升级后最后看到的才是当前在用的那个。
      ua: CHROME_UA,
    });
    // 原始记录仍然两条：聚合不吞掉流水。
    expect(view.hits).toHaveLength(2);
  });

  it('splits rows when the platform changes (同一个 IP 换系统算两位访客)', async () => {
    const store = await openStore();
    await store.record(makeHit({ at: '2026-12-05T01:00:00.000Z' }));
    await store.record(
      makeHit({
        at: '2026-12-05T02:00:00.000Z',
        ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15',
        platform: 'macOS',
      }),
    );

    const view = store.list(100);
    expect(view.visitors).toHaveLength(2);
    // 按最近一次倒序：macOS 那条在最前。
    expect(view.visitors[0]?.platform).toBe('macOS');
    // 每个系统各一次；顺序按次数、再按名字，这里只核对计数。
    expect(new Map(view.stats.platforms.map((entry) => [entry.platform, entry.count]))).toEqual(
      new Map([
        ['Windows 10/11', 1],
        ['macOS', 1],
      ]),
    );
  });

  it('keeps an unknown-platform visitor without inventing a value', async () => {
    const store = await openStore();
    await store.record(makeHit({ ua: undefined, platform: undefined, client: '未知客户端' }));
    const view = store.list(100);
    expect(view.visitors[0]?.platform).toBeUndefined();
    expect(view.stats.platforms).toEqual([]);
  });
});

describe('LoginLogStore — 查询与统计', () => {
  it('sorts hits newest first and honours the limit', async () => {
    const store = await openStore();
    await store.record(makeHit({ id: 'login_1', at: '2026-12-05T01:00:00.000Z' }));
    await store.record(makeHit({ id: 'login_3', at: '2026-12-05T03:00:00.000Z' }));
    await store.record(makeHit({ id: 'login_2', at: '2026-12-05T02:00:00.000Z' }));

    const view = store.list(2);
    expect(view.hits.map((hit) => hit.id)).toEqual(['login_3', 'login_2']);
    // 统计始终按保留窗口算，不受 limit 影响。
    expect(view.stats.total).toBe(3);
    expect(view.stats.lastAt).toBe('2026-12-05T03:00:00.000Z');
  });

  it('counts modes and platforms, and only the last 24 hours as recent', async () => {
    const store = await openStore();
    const now = Date.now();
    await store.record(makeHit({ at: new Date(now - 60_000).toISOString(), mode: 'password' }));
    await store.record(makeHit({ at: new Date(now - 120_000).toISOString(), mode: 'totp' }));
    await store.record(makeHit({ at: new Date(now - 180_000).toISOString(), mode: 'totp' }));
    await store.record(
      makeHit({ at: new Date(now - 3 * 86_400_000).toISOString(), mode: 'password', platform: 'Linux' }),
    );

    const view = store.list(100);
    expect(view.stats).toMatchObject({ total: 4, uniqueIps: 1, visitors: 2, last24h: 3 });
    // 次数倒序；次数相同时按登录方式的固定顺序（password → password+totp → totp）。
    expect(view.stats.modes).toEqual([
      { mode: 'password', count: 2 },
      { mode: 'totp', count: 2 },
    ]);
    expect(view.stats.platforms).toEqual([
      { platform: 'Windows 10/11', count: 3 },
      { platform: 'Linux', count: 1 },
    ]);
  });

  it('passes the current session fingerprint through untouched', async () => {
    const store = await openStore();
    await store.record(makeHit());
    expect(store.list(10).currentSessionFp).toBeUndefined();
    expect(store.list(10, 'abcdef12').currentSessionFp).toBe('abcdef12');
  });

  it('clears every hit and visitor', async () => {
    const store = await openStore();
    await store.record(makeHit());
    await store.record(makeHit({ at: '2026-12-05T09:00:00.000Z' }));
    expect(store.list(100).stats.total).toBe(2);

    await store.clear();
    const view = store.list(100);
    expect(view.stats.total).toBe(0);
    expect(view.hits).toEqual([]);
    expect(view.visitors).toEqual([]);
    expect(view.stats.modes).toEqual([]);
    expect(view.stats.lastAt).toBeUndefined();
  });
});

describe('LoginLogStore — 落盘与坏文件', () => {
  it('never persists the session token, only its fingerprint', async () => {
    const store = await openStore();
    const fingerprint = shortHash(SESSION_TOKEN, 8);
    await store.record(makeHit({ sessionFp: fingerprint }));
    const raw = await fs.readFile(path.join(dataDir, 'login-log.json'), 'utf8');
    expect(raw).toContain(fingerprint);
    expect(raw).not.toContain(SESSION_TOKEN);
  });

  it('survives a reload from disk', async () => {
    const store = await openStore();
    await store.record(makeHit());
    const restored = await openStore();
    expect(restored.list(100).hits).toHaveLength(1);
    expect(restored.list(100).visitors).toHaveLength(1);
  });

  it('starts empty after an unparsable file and keeps a backup', async () => {
    await fs.writeFile(path.join(dataDir, 'login-log.json'), '{ not json', 'utf8');
    const store = await openStore();
    expect(store.list(100).hits).toEqual([]);
    const files = await fs.readdir(dataDir);
    expect(files.some((file) => file.includes('.bak'))).toBe(true);
  });

  it('drops rows with missing or invalid fields instead of crashing', async () => {
    const file = path.join(dataDir, 'login-log.json');
    // 手改过的文件：坏行（类型不对、缺字段）必须整行丢弃，而不是让 store 崩掉。
    const brokenMode = { ...makeHit({ id: 'login_bad_mode' }), mode: 'email' };
    const brokenSource = { ...makeHit({ id: 'login_bad_ip_source' }), ipSource: 'proxy-header' };
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        hits: [{ id: 'broken' }, makeHit({ id: 'login_ok' }), brokenMode, brokenSource],
        visitors: [{ ip: '192.0.2.10', client: '浏览器' }],
      }),
      'utf8',
    );
    const store = await openStore();
    const view = store.list(100);
    expect(view.hits.map((hit) => hit.id)).toEqual(['login_ok']);
    expect(view.visitors).toEqual([]);
  });

  it('trims rows on load when the configured limits shrank', async () => {
    const file = path.join(dataDir, 'login-log.json');
    const hits = Array.from({ length: 4 }, (_, index) =>
      makeHit({ id: `login_${index}`, at: `2026-12-05T0${index}:00:00.000Z` }),
    );
    await fs.writeFile(file, JSON.stringify({ version: 1, hits, visitors: [] }), 'utf8');
    const store = await openStore({ maxHits: 2 });
    expect(store.list(100).hits.map((hit) => hit.id)).toEqual(['login_3', 'login_2']);
  });
});
