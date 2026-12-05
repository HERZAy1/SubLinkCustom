/**
 * 「登录记录」端到端：口令登录成功记一条，失败 / 429 / 探针都不记；「仅动态码」模式记
 * `mode: 'totp'` 与 `basicAuthUsed`；来源 IP 的信任策略与 `clientIp` 一致；Referer 落盘
 * 前脱敏；读写接口都要求登录态；清空之后回到空态；写日志失败不影响登录。
 *
 * 与 `api.test.ts` / `fetch-log-routes.test.ts` 同一套 fixture 写法：真实 Hono app +
 * 临时 `DATA_DIR`，安全配置仓库显式注入（测试里要直接摆 TOTP 设备/模式）。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import { loadConfig, type AppConfig } from '../../src/server/config';
import type {
  FetchedBytes,
  FetchedText,
  LoginLogRepository,
  SubFetcher,
} from '../../src/server/contracts';
import { silentLogger } from '../../src/server/logger';
import { createSecurityStore, type SecurityStore } from '../../src/server/security/store';
import { totpCode } from '../../src/server/security/totp';
import { createStore, SourceCipher } from '../../src/server/store';
import type { DataStore } from '../../src/server/store';
import { shortHash } from '../../src/server/util/ids';
import type { LoginLogView } from '../../src/shared/types';
import { createFakeCatalog } from './fixtures';

const ENV_PASSWORD = 'env-password-123456';
/** 故意错的口令（与任何真实口令无关）。 */
const WRONG_PASSWORD = 'wrong-password';
const SECRET = 'test-secret-0123456789abcdef';
const BASIC_USERNAME = 'sublink-admin';
const BASIC_PASSWORD = 'basic-auth-password-42';
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** 一次性的「订阅 token」（运行时生成，绝不写死成字面量）。 */
const SUB_TOKEN = randomBytes(18).toString('base64url');

const FETCHER: SubFetcher = {
  async fetchText(): Promise<FetchedText> {
    throw new Error('这些用例不联网');
  },
  async fetchBytes(): Promise<FetchedBytes> {
    throw new Error('这些用例不联网');
  },
};

let dataDir: string;
let config: AppConfig;
let security: SecurityStore;
let store: DataStore;
let app: Hono;
/** 与 `app` 共享 store / security，但 `trustProxy: true`（模拟反代部署）。 */
let trustedApp: Hono;

async function boot(): Promise<void> {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-login-log-routes-'));
  const staticDir = path.join(dataDir, 'public');
  await fs.mkdir(staticDir, { recursive: true });
  config = loadConfig(
    {
      PORT: '18084',
      DATA_DIR: dataDir,
      DIST_DIR: staticDir,
      APP_PASSWORD: ENV_PASSWORD,
      APP_SECRET: SECRET,
      SYNC_ON_START: 'false',
    },
    dataDir,
  );
  const cipher = new SourceCipher(SECRET);
  store = createStore({ dataDir, cipher, logger: silentLogger(), loginLogMax: 200, loginLogVisitorsMax: 200 });
  await store.init();
  security = createSecurityStore({ dataDir, cipher, logger: silentLogger(), config });
  await security.init();
  const deps = {
    config,
    logger: silentLogger(),
    store,
    catalog: createFakeCatalog([]),
    fetcher: FETCHER,
    cipher,
    security,
  };
  app = createApp(deps);
  trustedApp = createApp({ ...deps, config: { ...config, trustProxy: true } });
}

beforeEach(boot);

afterEach(async () => {
  // 动态码命中时安全仓库会异步落盘 `lastUsedAt`：Windows 上可能与清理撞车（ENOTEMPTY）。
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/* -------------------------------------------------------------------------- */
/* helpers                                                                     */
/* -------------------------------------------------------------------------- */

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'content-type': 'application/json', ...extra };
}

async function login(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  targetApp: Hono = app,
): Promise<Response> {
  return targetApp.request('/api/auth/login', {
    method: 'POST',
    headers: jsonHeaders(headers),
    body: JSON.stringify(body),
  });
}

/** `name=value` 部分（可以直接塞进请求头）与 token 本身。 */
function sessionOf(response: Response): { cookie: string; token: string } {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const raw = headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie') ?? '';
  const pair = raw.split(';')[0] ?? '';
  return { cookie: pair, token: pair.slice(pair.indexOf('=') + 1) };
}

async function loginAsOwner(headers: Record<string, string> = {}): Promise<{ cookie: string; token: string }> {
  const response = await login({ password: ENV_PASSWORD }, headers);
  expect(response.status).toBe(204);
  return sessionOf(response);
}

async function readLogins(
  cookie: string,
  query = '',
  extraHeaders: Record<string, string> = {},
  targetApp: Hono = app,
): Promise<LoginLogView> {
  const response = await targetApp.request(`/api/security/logins${query}`, {
    headers: { cookie, ...extraHeaders },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as LoginLogView;
}

/** 会话 token 的 `iat` 是秒级：等过一秒再登录，签发的才是另一个会话。 */
function nextSecond(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 1100 - (Date.now() % 1000));
  });
}

/**
 * 直接摆一台已确认设备 + 基本认证，再切到「仅动态码」。
 * 返回设备密钥与可直接用的 `Authorization` 头（该模式下所有 `/api/*` 都要 Basic）。
 */
async function enableTotpMode(): Promise<{ secret: string; authorization: string }> {
  const created = await security.createDevice('手机');
  await security.confirmDevice(created.device.id, totpCode(created.secret));
  await security.setBasicAuth({ enabled: true, username: BASIC_USERNAME, password: BASIC_PASSWORD });
  await security.setLoginMode('totp');
  return {
    secret: created.secret,
    authorization: `Basic ${Buffer.from(`${BASIC_USERNAME}:${BASIC_PASSWORD}`, 'utf8').toString('base64')}`,
  };
}

/* -------------------------------------------------------------------------- */
/* 1. 只记成功                                                                  */
/* -------------------------------------------------------------------------- */

describe('登录成功记一条', () => {
  it('records ip / ipSource / client / ua / sessionFp for a password login', async () => {
    const session = await loginAsOwner({ 'user-agent': CHROME_UA });

    const view = await readLogins(session.cookie);
    expect(view.stats.total).toBe(1);
    expect(view.visitors).toHaveLength(1);
    const hit = view.hits[0]!;
    expect(hit).toMatchObject({
      mode: 'password',
      ip: 'unknown',
      ipSource: 'socket',
      ua: CHROME_UA,
      client: '浏览器',
      platform: 'Windows 10/11',
      basicAuthUsed: false,
    });
    // 会话只留 8 位指纹，且与当前请求的会话指纹一致。
    expect(hit.sessionFp).toHaveLength(8);
    expect(hit.sessionFp).toBe(shortHash(session.token, 8));
    expect(view.currentSessionFp).toBe(hit.sessionFp);
    // 访客聚合同步出现一条。
    expect(view.visitors[0]).toMatchObject({
      ip: 'unknown',
      client: '浏览器',
      platform: 'Windows 10/11',
      count: 1,
    });
    // 落盘里绝不能出现会话 token 或口令。
    const raw = await fs.readFile(path.join(dataDir, 'login-log.json'), 'utf8');
    expect(raw).not.toContain(session.token);
    expect(raw).not.toContain(ENV_PASSWORD);
  });

  it('keeps the request headers that help identify the browser', async () => {
    const session = await loginAsOwner({
      'user-agent': CHROME_UA,
      'accept-language': 'zh-CN,zh;q=0.9',
      'sec-ch-ua': '"Chromium";v="131"',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'navigate',
    });
    const hit = (await readLogins(session.cookie)).hits[0]!;
    expect(hit).toMatchObject({
      acceptLanguage: 'zh-CN,zh;q=0.9',
      clientHints: '"Chromium";v="131"',
      secFetchSite: 'same-origin',
      secFetchMode: 'navigate',
    });
  });

  it('does not record failed attempts, rate limiting or the public mode probe', async () => {
    // 5 次错误口令 + 第 6 次被限流，全部不该进「登录记录」。
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await login({ password: WRONG_PASSWORD })).status).toBe(401);
    }
    const blocked = await login({ password: WRONG_PASSWORD });
    expect(blocked.status).toBe(429);
    // 登录页的公开探针同样不记。
    const probe = await app.request('/api/auth/mode');
    expect(probe.status).toBe(200);

    expect(store.loginLog.list(10).stats.total).toBe(0);
    expect(store.loginLog.list(10).visitors).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. 三种登录方式                                                              */
/* -------------------------------------------------------------------------- */

describe('登录方式', () => {
  it('records mode=password+totp for a password + code login', async () => {
    const created = await security.createDevice('主力机');
    await security.confirmDevice(created.device.id, totpCode(created.secret));
    await security.setLoginMode('password+totp');

    const response = await login({ password: ENV_PASSWORD, code: totpCode(created.secret) });
    expect(response.status).toBe(204);
    const hit = (await readLogins(sessionOf(response).cookie)).hits[0]!;
    expect(hit.mode).toBe('password+totp');
    expect(hit.basicAuthUsed).toBe(false);
    expect((await readLogins(sessionOf(response).cookie)).stats.modes).toEqual([
      { mode: 'password+totp', count: 1 },
    ]);
  });

  it('records mode=totp and basicAuthUsed in 「仅动态码」', async () => {
    const { secret, authorization } = await enableTotpMode();

    const response = await login({ code: totpCode(secret) }, { authorization });
    expect(response.status).toBe(204);
    const session = sessionOf(response);

    // 该模式下所有 `/api/*`（含读记录）都要过基本认证。
    const view = await readLogins(session.cookie, '', { authorization });
    expect(view.stats.total).toBe(1);
    expect(view.hits[0]).toMatchObject({ mode: 'totp', basicAuthUsed: true });
  });
});

/* -------------------------------------------------------------------------- */
/* 3. 来源 IP 与 Referer                                                        */
/* -------------------------------------------------------------------------- */

describe('来源 IP 的信任策略', () => {
  it('ignores a forged x-forwarded-for when TRUST_PROXY is off', async () => {
    const session = await loginAsOwner({ 'x-forwarded-for': '198.51.100.7', 'x-real-ip': '203.0.113.9' });
    const hit = (await readLogins(session.cookie)).hits[0]!;
    // 没有可信代理时一律用连接地址（app.request 里没有 socket ⇒ unknown）。
    expect(hit).toMatchObject({ ip: 'unknown', ipSource: 'socket' });
    expect(hit.forwardedFor).toBeUndefined();
  });

  it('trusts the forwarded chain when TRUST_PROXY is on', async () => {
    const response = await login(
      { password: ENV_PASSWORD },
      { 'x-forwarded-for': '198.51.100.7, 203.0.113.9' },
      trustedApp,
    );
    expect(response.status).toBe(204);
    const hit = (await readLogins(sessionOf(response).cookie)).hits[0]!;
    expect(hit).toMatchObject({
      ip: '198.51.100.7',
      ipSource: 'x-forwarded-for',
      forwardedFor: '198.51.100.7, 203.0.113.9',
    });
  });

  it('masks a Referer that itself carries a subscription link', async () => {
    const session = await loginAsOwner({
      referer: `http://127.0.0.1/sub/${SUB_TOKEN}?from=chat#top`,
    });
    const hit = (await readLogins(session.cookie)).hits[0]!;
    expect(hit.referer).toBe('http://127.0.0.1/sub/***');
    const raw = await fs.readFile(path.join(dataDir, 'login-log.json'), 'utf8');
    expect(raw).not.toContain(SUB_TOKEN);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. 读写接口                                                                  */
/* -------------------------------------------------------------------------- */

describe('/api/security/logins', () => {
  it('requires a session for both reading and clearing', async () => {
    expect((await app.request('/api/security/logins')).status).toBe(401);
    const removed = await app.request('/api/security/logins', { method: 'DELETE' });
    expect(removed.status).toBe(401);
  });

  it('rejects an out-of-range limit', async () => {
    const session = await loginAsOwner();
    for (const limit of ['0', '501', 'abc']) {
      const response = await app.request(`/api/security/logins?limit=${limit}`, {
        headers: { cookie: session.cookie },
      });
      expect(response.status, `limit=${limit}`).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_query' });
    }
  });

  it('honours limit and only the newest hit carries the current session', async () => {
    const first = await loginAsOwner();
    await nextSecond();
    const second = await loginAsOwner();

    const all = await readLogins(second.cookie);
    expect(all.stats.total).toBe(2);
    expect(all.hits[0]?.sessionFp).toBe(shortHash(second.token, 8));
    expect(all.currentSessionFp).toBe(shortHash(second.token, 8));
    // 旧会话那一条不再被标成「本次会话」。
    expect(all.hits[1]?.sessionFp).toBe(shortHash(first.token, 8));
    expect(all.hits[1]?.sessionFp).not.toBe(all.currentSessionFp);

    const limited = await readLogins(second.cookie, '?limit=1');
    expect(limited.hits).toHaveLength(1);
    expect(limited.hits[0]?.id).toBe(all.hits[0]?.id);
    // 统计始终按保留窗口算，不受 limit 影响。
    expect(limited.stats.total).toBe(2);
  });

  it('clears every hit and visitor', async () => {
    const session = await loginAsOwner();
    expect((await readLogins(session.cookie)).stats.total).toBe(1);

    const removed = await app.request('/api/security/logins', {
      method: 'DELETE',
      headers: { cookie: session.cookie },
    });
    expect(removed.status).toBe(204);

    const view = await readLogins(session.cookie);
    expect(view.stats.total).toBe(0);
    expect(view.hits).toEqual([]);
    expect(view.visitors).toEqual([]);
    // 清空之后新登录照常记（不会把表永久封住）。
    await loginAsOwner();
    expect((await readLogins(session.cookie)).stats.total).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. 记录失败不影响登录                                                        */
/* -------------------------------------------------------------------------- */

describe('记录失败不影响登录', () => {
  it('still answers 204 when the log write throws', async () => {
    const failingLog: LoginLogRepository = {
      record: async () => {
        throw new Error('模拟磁盘写入失败');
      },
      list: (limit, currentSessionFp) => store.loginLog.list(limit, currentSessionFp),
      clear: () => store.loginLog.clear(),
    };
    const failingApp = createApp({
      config,
      logger: silentLogger(),
      store: { ...store, loginLog: failingLog },
      catalog: createFakeCatalog([]),
      fetcher: FETCHER,
      cipher: new SourceCipher(SECRET),
      security,
    });

    const response = await login({ password: ENV_PASSWORD }, {}, failingApp);
    expect(response.status).toBe(204);
    expect(sessionOf(response).token.length).toBeGreaterThan(0);
    // 写失败 ⇒ 什么都没落盘，但登录照样成功。
    expect(store.loginLog.list(10).stats.total).toBe(0);
  });
});
