/**
 * 登录与会话加固：登录限流（IP + 全局、指数退避）、可信代理、改口令即踢线、
 * 12 小时滑动续期、公网 cookie 名，以及公网模式的启动体检。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import {
  createAuthRoutes,
  createLoginLimiter,
  createSessionToken,
  requireAuth,
  verifySessionToken,
  type LoginLimiter,
  type LoginLimiterOptions,
} from '../../src/server/auth';
import { clientIp, loadConfig, type AppConfig } from '../../src/server/config';
import { silentLogger } from '../../src/server/logger';
import { createSecurityStore, type SecurityStore } from '../../src/server/security/store';
import { createStore, SourceCipher } from '../../src/server/store';
import { toHttpError } from '../../src/server/util/http';
import { createFakeCatalog } from './fixtures';

const LOCAL_PASSWORD = 'passwd123';
const LOCAL_SECRET = 'test-secret-0123456789abcdef';
const PUBLIC_PASSWORD = 'public-horse-battery-42';
const PUBLIC_SECRET = 'public-secret-0123456789abcdef0123456789abcdef';
const PUBLIC_BASE_URL = 'https://slc.example.com';

let dataDir: string;
let localConfig: AppConfig;
let publicConfig: AppConfig;
let localApp: Hono;
let publicApp: Hono;

/** 按 api.test.ts 的写法从环境变量建配置：同一个临时 DATA_DIR，不碰真实数据。 */
function configFrom(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig(
    {
      PORT: '18081',
      DATA_DIR: dataDir,
      DIST_DIR: path.join(dataDir, 'public'),
      APP_PASSWORD: LOCAL_PASSWORD,
      APP_SECRET: LOCAL_SECRET,
      SYNC_ON_START: 'false',
      ...overrides,
    },
    dataDir,
  );
}

/**
 * 安全配置仓库：这些用例只覆盖口令模式（口令来自 `APP_PASSWORD`），空状态就够用，
 * 所以不必 `init()` 读盘 —— `init` 只负责加载 `security.json`。
 * 会话密钥来自它的 `sessionFingerprint()`，同一 config 下必然派生同一把密钥。
 */
function makeSecurity(config: AppConfig): SecurityStore {
  return createSecurityStore({
    dataDir: config.dataDir,
    cipher: new SourceCipher(config.secret),
    logger: silentLogger(),
    config,
  });
}

/** 真实应用（auth 路由 + 全局中间件），用来验证端到端行为。 */
function createRealApp(config: AppConfig): Hono {
  const cipher = new SourceCipher(config.secret);
  const store = createStore({ dataDir: config.dataDir, cipher, logger: silentLogger() });
  return createApp({
    config,
    logger: silentLogger(),
    store,
    catalog: createFakeCatalog([]),
    fetcher: {
      fetchText: async () => {
        throw new Error('这些用例不联网');
      },
      fetchBytes: async () => {
        throw new Error('这些用例不联网');
      },
    },
    cipher,
    security: makeSecurity(config),
  });
}

/**
 * 只挂 auth 的最小应用：`createApp` 没法注入限流器，假时钟只能走这里。
 * 中间件顺序与 `app.ts` 一致（先 requireAuth，再 auth 路由）。
 */
function createLimiterApp(
  config: AppConfig,
  options: LoginLimiterOptions = {},
): { app: Hono; limiter: LoginLimiter; advance(ms: number): void } {
  let nowMs = Date.now();
  const limiter = createLoginLimiter({ now: () => nowMs, ...options });
  const security = makeSecurity(config);
  const app = new Hono();
  app.use('/api/*', requireAuth(security, config));
  app.route(
    '/api/auth',
    createAuthRoutes({ config, logger: silentLogger(), security, loginLimiter: limiter }),
  );
  app.get('/api/ping', (c) => c.json({ ok: true }));
  app.onError((error, c) => {
    const httpError = toHttpError(error);
    const body: Record<string, string> = { error: httpError.code };
    if (httpError.detail) body.detail = httpError.detail;
    return c.json(body, httpError.status as ContentfulStatusCode);
  });
  return {
    app,
    limiter,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

async function login(
  app: Hono,
  password: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ password }),
  });
}

/** 一次响应里的全部 `set-cookie` 值（登出会下发两条）。 */
function setCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const raw = response.headers.get('set-cookie');
  return raw ? [raw] : [];
}

/** `name=value` 部分，可以直接塞进请求头。 */
function cookiePair(response: Response): string {
  return (setCookies(response)[0] ?? '').split(';')[0] ?? '';
}

/** 会话 token 里的 `exp`（秒级时间戳）。 */
function tokenExpiry(token: string): number {
  const encoded = token.split('.')[0] ?? '';
  return (JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { exp: number }).exp;
}

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-auth-'));
  await fs.mkdir(path.join(dataDir, 'public'), { recursive: true });
  localConfig = configFrom();
  publicConfig = configFrom({
    PUBLIC_BASE_URL: PUBLIC_BASE_URL,
    APP_PASSWORD: PUBLIC_PASSWORD,
    APP_SECRET: PUBLIC_SECRET,
  });
  localApp = createRealApp(localConfig);
  publicApp = createRealApp(publicConfig);
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('登录限流', () => {
  it('连续 5 次错误口令后第 6 次返回 429，并带 retry-after', async () => {
    const { app } = createLimiterApp(localConfig);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await login(app, 'wrong-password');
      expect(response.status, `第 ${attempt} 次失败应当是 401`).toBe(401);
      expect(await response.json()).toMatchObject({ error: 'invalid_password' });
    }
    const blocked = await login(app, 'wrong-password');
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({
      error: 'too_many_attempts',
      detail: '尝试过于频繁，请 900 秒后重试',
    });
    expect(blocked.headers.get('retry-after')).toBe('900');
    // 锁定期内口令就算对也照样 429。
    expect((await login(app, LOCAL_PASSWORD)).status).toBe(429);
  });

  it('注入时钟走完锁定期后放行', async () => {
    const { app, advance } = createLimiterApp(localConfig);
    for (let attempt = 1; attempt <= 5; attempt += 1) await login(app, 'wrong-password');
    expect((await login(app, 'wrong-password')).status).toBe(429);

    advance(15 * 60 * 1000 - 1000);
    const stillLocked = await login(app, LOCAL_PASSWORD);
    expect(stillLocked.status).toBe(429);
    expect(Number(stillLocked.headers.get('retry-after'))).toBeGreaterThan(0);

    advance(1000);
    const released = await login(app, LOCAL_PASSWORD);
    expect(released.status).toBe(204);
  });

  it('登录成功立即清零该 IP 的计数（4 次失败 + 1 次成功 + 4 次失败都不是 429）', async () => {
    const { app, limiter } = createLimiterApp(localConfig);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect((await login(app, 'wrong-password')).status).toBe(401);
    }
    expect((await login(app, LOCAL_PASSWORD)).status).toBe(204);
    expect(limiter.size()).toBe(0);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect((await login(app, 'wrong-password')).status, `成功后的第 ${attempt} 次`).toBe(401);
    }
    expect((await login(app, LOCAL_PASSWORD)).status).toBe(204);
  });

  it('一轮锁定过后再攒满 5 次失败：锁定时长翻倍，60 分钟封顶', async () => {
    const { app, advance } = createLimiterApp(localConfig);
    const lockOnce = async (): Promise<string> => {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        expect((await login(app, 'wrong-password')).status).toBe(401);
      }
      const blocked = await login(app, 'wrong-password');
      expect(blocked.status).toBe(429);
      return blocked.headers.get('retry-after') ?? '';
    };

    expect(await lockOnce()).toBe('900'); // 15 分钟
    advance(15 * 60 * 1000);
    expect(await lockOnce()).toBe('1800'); // 30 分钟
    advance(30 * 60 * 1000);
    expect(await lockOnce()).toBe('3600'); // 60 分钟
    advance(60 * 60 * 1000);
    expect(await lockOnce()).toBe('3600'); // 封顶
  });

  it('全局窗口：50 次失败后所有 IP 一起被挡（分布式撞库）', async () => {
    const trusted = configFrom({ TRUST_PROXY: '1' });
    const { app, advance } = createLimiterApp(trusted);
    for (let index = 0; index < 50; index += 1) {
      const response = await login(app, 'wrong-password', {
        'x-forwarded-for': `198.51.100.${index % 200}`,
      });
      expect(response.status, `第 ${index + 1} 次`).toBe(401);
    }
    const blocked = await login(app, 'wrong-password', { 'x-forwarded-for': '203.0.113.7' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('900');

    // 全局限流到点解除，新的 IP 恢复 401。
    advance(15 * 60 * 1000);
    expect((await login(app, 'wrong-password', { 'x-forwarded-for': '203.0.113.8' })).status).toBe(401);
  });

  it('默认（不信任转发头）模式下伪造 x-forwarded-for 换不到新桶', async () => {
    const { app } = createLimiterApp(localConfig);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await login(app, 'wrong-password', {
        'x-forwarded-for': `203.0.113.${attempt}`,
      });
      expect(response.status, `第 ${attempt} 次`).toBe(401);
    }
    // 每次换一个「IP」还是撞在同一个桶上（真实来源都是 unknown）。
    expect((await login(app, 'wrong-password', { 'x-forwarded-for': '203.0.113.99' })).status).toBe(429);
  });

  it('TRUST_PROXY=1 时按 x-forwarded-for 分桶', async () => {
    const trusted = configFrom({ TRUST_PROXY: '1' });
    const { app } = createLimiterApp(trusted);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await login(app, 'wrong-password', { 'x-forwarded-for': '198.51.100.10' })).status).toBe(401);
    }
    expect((await login(app, 'wrong-password', { 'x-forwarded-for': '198.51.100.10' })).status).toBe(429);
    // 另一个 IP 不受影响。
    expect((await login(app, 'wrong-password', { 'x-forwarded-for': '198.51.100.11' })).status).toBe(401);
  });

  it('内存表有上界：大量不同 IP 也不会无限增长', () => {
    const limiter = createLoginLimiter({ maxEntries: 100 });
    for (let index = 0; index < 500; index += 1) {
      limiter.recordFailure(`198.51.100.${index}`, 1_000_000 + index);
    }
    expect(limiter.size()).toBeLessThanOrEqual(100);
  });

  it('过期的 IP 条目会被惰性清理（不会一直留着）', () => {
    const limiter = createLoginLimiter({ now: () => 5_000_000 });
    limiter.recordFailure('198.51.100.1', 1_000_000);
    expect(limiter.size()).toBe(1);
    // 窗口滑完 + 锁定结束后再来一次写入：旧条目被清掉。
    limiter.recordFailure('198.51.100.2', 1_000_000 + 30 * 60 * 1000);
    expect(limiter.size()).toBe(1);
  });
});

describe('客户端 IP 与可信代理', () => {
  function ipApp(config: AppConfig): Hono {
    const app = new Hono();
    app.get('/ip', (c) => c.json({ ip: clientIp(c, config) }));
    return app;
  }

  it('不可信模式一律用连接信息（测试里没有 socket → unknown），不采信任何转发头', async () => {
    const config = localConfig;
    expect(config.trustProxy).toBe(false);
    const app = ipApp(config);
    const bare = (await (await app.request('/ip')).json()) as { ip: string };
    expect(bare.ip).toBe('unknown');
    const spoofed = (await (
      await app.request('/ip', {
        headers: {
          'x-forwarded-for': '1.2.3.4',
          'cf-connecting-ip': '5.6.7.8',
          'x-real-ip': '9.10.11.12',
        },
      })
    ).json()) as { ip: string };
    expect(spoofed.ip).toBe('unknown');
  });

  it('可信模式按 x-forwarded-for → cf-connecting-ip → x-real-ip 取值', async () => {
    const config = configFrom({ TRUST_PROXY: '1' });
    expect(config.trustProxy).toBe(true);
    const app = ipApp(config);
    const forwarded = (await (
      await app.request('/ip', {
        headers: {
          'x-forwarded-for': '1.2.3.4, 10.0.0.1',
          'cf-connecting-ip': '5.6.7.8',
          'x-real-ip': '9.10.11.12',
        },
      })
    ).json()) as { ip: string };
    expect(forwarded.ip).toBe('1.2.3.4');
    const cf = (await (
      await app.request('/ip', { headers: { 'cf-connecting-ip': '5.6.7.8', 'x-real-ip': '9.10.11.12' } })
    ).json()) as { ip: string };
    expect(cf.ip).toBe('5.6.7.8');
    const real = (await (await app.request('/ip', { headers: { 'x-real-ip': '9.10.11.12' } })).json()) as {
      ip: string;
    };
    expect(real.ip).toBe('9.10.11.12');
  });

  it('没有转发头时退回连接地址，并把 ::ffff: 前缀归一', async () => {
    const app = ipApp(localConfig);
    const response = await app.request(
      '/ip',
      {},
      { incoming: { socket: { remoteAddress: '::ffff:203.0.113.9' } } },
    );
    expect(((await response.json()) as { ip: string }).ip).toBe('203.0.113.9');
  });

  it('cookie 的 Secure 受同一个信任策略门控', async () => {
    const untrusted = createLimiterApp(localConfig).app;
    const untrustedLogin = await login(untrusted, LOCAL_PASSWORD, { 'x-forwarded-proto': 'https' });
    expect(untrustedLogin.status).toBe(204);
    expect((setCookies(untrustedLogin)[0] ?? '').toLowerCase()).not.toContain('secure');

    const trustedConfig = configFrom({ TRUST_PROXY: '1' });
    const trusted = createLimiterApp(trustedConfig).app;
    const httpsLogin = await login(trusted, LOCAL_PASSWORD, { 'x-forwarded-proto': 'https' });
    expect((setCookies(httpsLogin)[0] ?? '').toLowerCase()).toContain('secure');
    const httpLogin = await login(trusted, LOCAL_PASSWORD, { 'x-forwarded-proto': 'http' });
    expect((setCookies(httpLogin)[0] ?? '').toLowerCase()).not.toContain('secure');
  });
});

describe('会话撤销与 TTL', () => {
  it('改口令后旧会话立刻失效（同一 APP_SECRET 也不行）', async () => {
    const oldLogin = await login(localApp, LOCAL_PASSWORD);
    expect(oldLogin.status).toBe(204);
    const oldCookie = cookiePair(oldLogin);

    const rotated = configFrom({ APP_PASSWORD: 'a-brand-new-password-1' });
    const rotatedApp = createRealApp(rotated);
    const rejected = await rotatedApp.request('/api/auth/me', { headers: { cookie: oldCookie } });
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toEqual({ authenticated: false });

    // 「指纹 A」= 旧口令（同一个 APP_SECRET）派生的会话密钥。
    const oldConfig = configFrom({ APP_PASSWORD: LOCAL_PASSWORD });
    const oldSecurity = makeSecurity(oldConfig);
    const forgedOldToken = createSessionToken(oldSecurity, oldConfig, rotated.sessionTtlSeconds);
    // 指纹 A 下签发、验签都成立；指纹 B（新口令）下同一 token 直接失效。
    expect(verifySessionToken(oldSecurity, oldConfig, forgedOldToken)).toBe(true);
    expect(verifySessionToken(makeSecurity(rotated), rotated, forgedOldToken)).toBe(false);

    // 新口令签发的新会话照常可用。
    const freshLogin = await login(rotatedApp, 'a-brand-new-password-1');
    expect(freshLogin.status).toBe(204);
    const fresh = await rotatedApp.request('/api/auth/me', {
      headers: { cookie: cookiePair(freshLogin) },
    });
    expect(await fresh.json()).toEqual({ authenticated: true });
  });

  it('会话 TTL 是 12 小时（不是原来的 7 天）', async () => {
    expect(localConfig.sessionTtlSeconds).toBe(12 * 60 * 60);
    const security = makeSecurity(localConfig);
    const now = Date.now();
    const token = createSessionToken(security, localConfig, localConfig.sessionTtlSeconds, now);
    const issuedAt = Math.floor(now / 1000);
    expect(tokenExpiry(token) - issuedAt).toBe(12 * 60 * 60);
    expect(verifySessionToken(security, localConfig, token, now + 11.9 * 3600_000)).toBe(true);
    expect(verifySessionToken(security, localConfig, token, now + 12.1 * 3600_000)).toBe(false);
  });
});

describe('滑动续期', () => {
  it('过半的会话重新下发 cookie，刚签发的会话不重复下发', async () => {
    const { app } = createLimiterApp(localConfig);
    const ttlMs = localConfig.sessionTtlSeconds * 1000;

    const security = makeSecurity(localConfig);
    const fresh = createSessionToken(security, localConfig, localConfig.sessionTtlSeconds);
    const untouched = await app.request('/api/ping', { headers: { cookie: `slc_session=${fresh}` } });
    expect(untouched.status).toBe(200);
    expect(setCookies(untouched)).toEqual([]);

    // 签发于 7.5 小时前 → 只剩 4.5 小时，少于 TTL 的一半。
    const stale = createSessionToken(
      security,
      localConfig,
      localConfig.sessionTtlSeconds,
      Date.now() - 7.5 * 3600_000,
    );
    const renewed = await app.request('/api/ping', { headers: { cookie: `slc_session=${stale}` } });
    expect(renewed.status).toBe(200);
    const refreshed = setCookies(renewed);
    expect(refreshed).toHaveLength(1);
    const header = refreshed[0] ?? '';
    expect(header).toContain('slc_session=');
    expect(header).toContain(`Max-Age=${localConfig.sessionTtlSeconds}`);
    const issued = (header.split('slc_session=')[1] ?? '').split(';')[0] ?? '';
    expect(issued).not.toBe(stale);
    // 续期后重新计时 12 小时（不会越续越长，最多再满额一次）。
    expect(tokenExpiry(issued) * 1000 - Date.now()).toBeGreaterThan(ttlMs - 60_000);
  });
});

describe('公网模式的 cookie 与登出', () => {
  it('公网模式用 __Host-slc_session 且带 Secure', async () => {
    const response = await login(publicApp, PUBLIC_PASSWORD);
    expect(response.status).toBe(204);
    const raw = setCookies(response)[0] ?? '';
    expect(raw.startsWith('__Host-slc_session=')).toBe(true);
    expect(raw).toContain('Path=/');
    expect(raw.toLowerCase()).toContain('secure');
    expect(raw.toLowerCase()).toContain('httponly');
    expect(raw.toLowerCase()).not.toContain('domain=');
  });

  it('非公网模式仍是 slc_session 且不带 Secure（http 本机调试）', async () => {
    const response = await login(localApp, LOCAL_PASSWORD);
    expect(response.status).toBe(204);
    const raw = setCookies(response)[0] ?? '';
    expect(raw.startsWith('slc_session=')).toBe(true);
    expect(raw.toLowerCase()).not.toContain('secure');
  });

  it('登出同时清掉两种 cookie 名（防止升级后残留旧会话）', async () => {
    const response = await publicApp.request('/api/auth/logout', { method: 'POST' });
    expect(response.status).toBe(204);
    const all = setCookies(response).join('\n');
    expect(all).toContain('slc_session=');
    expect(all).toContain('__Host-slc_session=');
    expect(all.match(/Max-Age=0/g) ?? []).toHaveLength(2);
  });
});

describe('公网模式启动体检', () => {
  const base = {
    DATA_DIR: 'data',
    PUBLIC_BASE_URL: PUBLIC_BASE_URL,
  };

  function load(overrides: Record<string, string>): AppConfig {
    return loadConfig({ ...base, ...overrides }, dataDir);
  }

  it('内置默认口令直接拒绝启动，并说明怎么修', () => {
    expect(() => load({ APP_PASSWORD: 'passwd123', APP_SECRET: PUBLIC_SECRET })).toThrow(/passwd123/);
    expect(() => load({ APP_PASSWORD: 'passwd123', APP_SECRET: PUBLIC_SECRET })).toThrow(/修法/);
    expect(() => load({ APP_PASSWORD: 'passwd123', APP_SECRET: PUBLIC_SECRET })).toThrow(/APP_PASSWORD/);
  });

  it('口令短于 12 个字符拒绝启动', () => {
    expect(() => load({ APP_PASSWORD: 'short-pass', APP_SECRET: PUBLIC_SECRET })).toThrow(/APP_PASSWORD 只有 10 个字符/);
    expect(() => load({ APP_PASSWORD: 'short-pass', APP_SECRET: PUBLIC_SECRET })).toThrow(/修法/);
  });

  it('缺 APP_SECRET 拒绝启动', () => {
    expect(() => load({ APP_PASSWORD: PUBLIC_PASSWORD })).toThrow(/APP_SECRET 未设置/);
    expect(() => load({ APP_PASSWORD: PUBLIC_PASSWORD })).toThrow(/修法/);
  });

  it('APP_SECRET 短于 32 个字符拒绝启动', () => {
    expect(() => load({ APP_PASSWORD: PUBLIC_PASSWORD, APP_SECRET: 'x'.repeat(20) })).toThrow(
      /APP_SECRET 只有 20 个字符/,
    );
  });

  it('口令与密钥相同拒绝启动', () => {
    const same = 'a-very-long-shared-value-0123456789';
    expect(() => load({ APP_PASSWORD: same, APP_SECRET: same })).toThrow(/相同/);
  });

  it('合法的公网配置通过，并带上派生字段', () => {
    const config = load({ APP_PASSWORD: PUBLIC_PASSWORD, APP_SECRET: PUBLIC_SECRET });
    expect(config.publicMode).toBe(true);
    expect(config.publicModeReason).toBeTruthy();
    expect(config.cookieName).toBe('__Host-slc_session');
    expect(config.publicBaseUrl).toBe(PUBLIC_BASE_URL);
    expect(config.trustProxy).toBe(false);
  });

  it('非公网模式保持宽松：默认口令照样能启动', () => {
    const config = loadConfig({ APP_PASSWORD: 'passwd123', DATA_DIR: 'data' }, dataDir);
    expect(config.publicMode).toBe(false);
    expect(config.publicModeReason).toBeUndefined();
    expect(config.cookieName).toBe('slc_session');
    expect(config.secretGenerated).toBe(true);
  });

  it('设置页改过口令后，环境变量里残留的弱口令不再阻止公网模式启动', async () => {
    const styled = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-pubmode-'));
    // 只要 security.json 里有口令摘要，env 里的 APP_PASSWORD 就只是 reset 之后的兜底。
    await fs.writeFile(
      path.join(styled, 'security.json'),
      JSON.stringify({
        version: 1,
        loginMode: 'password',
        devices: [],
        password: { algo: 'scrypt', salt: 'c2FsdA==', hash: 'aGFzaA==', n: 16384, r: 8, p: 1, keylen: 64 },
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    try {
      const config = loadConfig(
        {
          PUBLIC_BASE_URL,
          APP_PASSWORD: 'passwd123',
          APP_SECRET: PUBLIC_SECRET,
          DATA_DIR: styled,
        },
        dataDir,
      );
      expect(config.publicMode).toBe(true);
    } finally {
      await fs.rm(styled, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('明文 http 的 PUBLIC_BASE_URL 不算公网模式（否则 __Host- cookie 在 http 下会被丢弃）', () => {    const config = loadConfig(
      { PUBLIC_BASE_URL: 'http://192.0.2.10:8080', APP_PASSWORD: 'passwd123', DATA_DIR: 'data' },
      dataDir,
    );
    expect(config.publicMode).toBe(false);
    expect(config.cookieName).toBe('slc_session');
  });

  it('PUBLIC_MODE=1 可以把明文 http 强制拉进公网模式', () => {
    expect(() =>
      loadConfig(
        {
          PUBLIC_BASE_URL: 'http://192.0.2.10:8080',
          PUBLIC_MODE: '1',
          APP_PASSWORD: 'passwd123',
          APP_SECRET: 'y'.repeat(32),
          DATA_DIR: 'data',
        },
        dataDir,
      ),
    ).toThrow(/passwd123/);
    const config = loadConfig(
      {
        PUBLIC_BASE_URL: 'http://192.0.2.10:8080',
        PUBLIC_MODE: '1',
        APP_PASSWORD: PUBLIC_PASSWORD,
        APP_SECRET: PUBLIC_SECRET,
        DATA_DIR: 'data',
      },
      dataDir,
    );
    expect(config.publicMode).toBe(true);
    expect(config.publicModeReason).toBe('PUBLIC_MODE=1');
    expect(config.cookieName).toBe('__Host-slc_session');
  });

  it('TRUST_PROXY 是 booleanish，默认关', () => {
    expect(loadConfig({}, dataDir).trustProxy).toBe(false);
    expect(loadConfig({ TRUST_PROXY: '1' }, dataDir).trustProxy).toBe(true);
    expect(loadConfig({ TRUST_PROXY: 'yes' }, dataDir).trustProxy).toBe(true);
    expect(loadConfig({ TRUST_PROXY: 'false' }, dataDir).trustProxy).toBe(false);
  });
});
