/**
 * 安全配置的 HTTP 层端到端测试：三态登录、会话指纹换口令即踢线、「仅动态码」的
 * 全局严格限流、强制 HTTP 基本认证（含订阅端点豁免），以及 `/api/security` 的
 * REST 接口。
 *
 * 与 `api.test.ts` / `auth-hardening.test.ts` 同一套 fixture 写法：`createApp` +
 * 临时 `DATA_DIR`，安全配置仓库显式注入（测试里要直接摆设备/模式/基本认证）。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app';
import {
  createAuthRoutes,
  createStrictLoginLimiter,
  requireAuth,
  type StrictLoginLimiter,
} from '../../src/server/auth';
import { loadConfig, type AppConfig } from '../../src/server/config';
import { silentLogger } from '../../src/server/logger';
import { createSecurityStore, type SecurityStore } from '../../src/server/security/store';
import { totpCode } from '../../src/server/security/totp';
import { createStore, SourceCipher } from '../../src/server/store';
import { toHttpError } from '../../src/server/util/http';
import type {
  CreateTotpDeviceResponse,
  LoginModeResponse,
  SecurityView,
} from '../../src/shared/security';
import { createFakeCatalog } from './fixtures';

const SECRET = 'test-secret-0123456789abcdef';
/** 环境变量口径的口令（满足口令策略，且不是内置默认值）。 */
const ENV_PASSWORD = 'env-password-123456';
const NEW_PASSWORD = 'brand-new-password-42';
const BASIC_USERNAME = 'sublink-admin';
const BASIC_PASSWORD = 'basic-auth-password-42';

let dataDir: string;
let config: AppConfig;
let security: SecurityStore;
let app: Hono;

async function boot(): Promise<void> {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-security-routes-'));
  config = loadConfig(
    {
      PORT: '18082',
      DATA_DIR: dataDir,
      DIST_DIR: path.join(dataDir, 'public'),
      APP_PASSWORD: ENV_PASSWORD,
      APP_SECRET: SECRET,
      SYNC_ON_START: 'false',
    },
    dataDir,
  );
  const cipher = new SourceCipher(config.secret);
  const store = createStore({ dataDir, cipher, logger: silentLogger() });
  await store.init();
  security = createSecurityStore({ dataDir, cipher, logger: silentLogger(), config });
  await security.init();
  app = createApp({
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
    security,
  });
}

beforeEach(boot);

afterEach(async () => {
  // 动态码命中时仓库会异步落盘 `lastUsedAt`：Windows 上可能与清理撞车（ENOTEMPTY），
  // 所以给 rm 留几次重试。
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/* -------------------------------------------------------------------------- */
/* helpers                                                                     */
/* -------------------------------------------------------------------------- */

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'content-type': 'application/json', ...extra };
}

async function postJson(
  target: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  targetApp: Hono = app,
): Promise<Response> {
  return targetApp.request(target, {
    method: 'POST',
    headers: jsonHeaders(headers),
    body: JSON.stringify(body),
  });
}

async function login(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  targetApp: Hono = app,
): Promise<Response> {
  return postJson('/api/auth/login', body, headers, targetApp);
}

/** `name=value` 部分，可以直接塞进请求头。 */
function captureCookie(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const raw = headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

/** 默认「仅口令」模式下拿一条合法会话。 */
async function loginAsOwner(): Promise<string> {
  const response = await login({ password: ENV_PASSWORD });
  expect(response.status).toBe(204);
  return captureCookie(response);
}

/** 直接摆一台已确认设备（登录用例只关心登录，不关心添加流程）。 */
async function addConfirmedDevice(label = '手机'): Promise<string> {
  const created = await security.createDevice(label);
  await security.confirmDevice(created.device.id, totpCode(created.secret));
  return created.secret;
}

/** 「仅动态码」的前置条件：一台已确认设备 + 基本认证 + 模式切换。 */
async function enableTotpMode(): Promise<string> {
  const secret = await addConfirmedDevice();
  await security.setBasicAuth({ enabled: true, username: BASIC_USERNAME, password: BASIC_PASSWORD });
  await security.setLoginMode('totp');
  return secret;
}

/** 一个确定不是当前动态码的 6 位码（避免 1e-6 的碰撞让用例偶发失败）。 */
function wrongCodeFor(secret: string): string {
  return totpCode(secret) === '000000' ? '000001' : '000000';
}

function basicHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

/** 只挂 auth 的最小应用：`createApp` 没法注入限流器与假时钟。 */
function createStrictApp(
  strictLimiter: StrictLoginLimiter,
  appConfig: AppConfig = config,
): Hono {
  const strictApp = new Hono();
  strictApp.use('/api/*', requireAuth(security, appConfig));
  strictApp.route(
    '/api/auth',
    createAuthRoutes({ config: appConfig, logger: silentLogger(), security, strictLimiter }),
  );
  strictApp.onError((error, c) => {
    const httpError = toHttpError(error);
    const body: Record<string, string> = { error: httpError.code };
    if (httpError.detail) body.detail = httpError.detail;
    return c.json(body, httpError.status as ContentfulStatusCode);
  });
  return strictApp;
}

/* -------------------------------------------------------------------------- */
/* 1. 登录方式探针                                                              */
/* -------------------------------------------------------------------------- */

describe('GET /api/auth/mode', () => {
  it('匿名可读，默认是「仅口令」且不需要基本认证', async () => {
    const response = await app.request('/api/auth/mode');
    expect(response.status).toBe(200);
    const body = (await response.json()) as LoginModeResponse;
    expect(body).toEqual({
      mode: 'password',
      needsPassword: true,
      needsCode: false,
      basicAuthRequired: false,
    });
  });

  it('「仅动态码」模式：只要动态码、basicAuthRequired 为真，且探针本身也受基本认证保护', async () => {
    await enableTotpMode();
    // 该模式全站要 Basic（探针不例外）。
    expect((await app.request('/api/auth/mode')).status).toBe(401);
    const authorization = basicHeader(BASIC_USERNAME, BASIC_PASSWORD);
    const response = await app.request('/api/auth/mode', { headers: { authorization } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      mode: 'totp',
      needsPassword: false,
      needsCode: true,
      basicAuthRequired: true,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* 2. 口令 + 动态码                                                            */
/* -------------------------------------------------------------------------- */

describe('「口令 + 动态码」登录', () => {
  let secret = '';

  beforeEach(async () => {
    secret = await addConfirmedDevice();
    await security.setLoginMode('password+totp');
  });

  it('缺动态码 → 401 invalid_credentials', async () => {
    const response = await login({ password: ENV_PASSWORD });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'invalid_credentials' });
  });

  it('口令错（动态码对）→ 401 invalid_credentials', async () => {
    const response = await login({ password: 'wrong-password', code: totpCode(secret) });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'invalid_credentials' });
  });

  it('动态码错（口令对）→ 401 invalid_credentials（不区分是哪一项错）', async () => {
    const response = await login({ password: ENV_PASSWORD, code: wrongCodeFor(secret) });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'invalid_credentials' });
  });

  it('两者都正确 → 204 + 会话 cookie', async () => {
    const response = await login({ password: ENV_PASSWORD, code: totpCode(secret) });
    expect(response.status).toBe(204);
    expect(captureCookie(response).startsWith('slc_session=')).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. 仅动态码 + 严格全局限流                                                    */
/* -------------------------------------------------------------------------- */

describe('「仅动态码」登录与严格全局限流', () => {
  let secret = '';

  beforeEach(async () => {
    secret = await enableTotpMode();
  });

  it('只给口令 → 401 invalid_code；正确码 204；第 3 次提交 429，60 秒后恢复', async () => {
    let nowMs = 1_000_000;
    const strictLimiter = createStrictLoginLimiter({ now: () => nowMs });
    const strictApp = createStrictApp(strictLimiter);

    // 该模式只认动态码：给口令等于没给码。
    const passwordOnly = await login({ password: ENV_PASSWORD }, {}, strictApp);
    expect(passwordOnly.status).toBe(401);
    expect(await passwordOnly.json()).toMatchObject({ error: 'invalid_code' });

    const success = await login({ code: totpCode(secret) }, {}, strictApp);
    expect(success.status).toBe(204);

    // 2 次 / 分钟的全局窗口已经用完：第 3 次直接 429（成功也算一次提交）。
    const blocked = await login({ code: totpCode(secret) }, {}, strictApp);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('60');
    expect(await blocked.json()).toEqual({
      error: 'too_many_attempts',
      detail: '该实例只允许每分钟 2 次登录提交，请 60 秒后重试',
    });

    // 假时钟走完 60 秒窗口后恢复。
    nowMs += 60_000;
    const recovered = await login({ code: totpCode(secret) }, {}, strictApp);
    expect(recovered.status).toBe(204);
  });

  it('不分 IP：换来源也共用同一个全局窗口', async () => {
    const trusted = loadConfig(
      {
        PORT: '18082',
        DATA_DIR: dataDir,
        DIST_DIR: path.join(dataDir, 'public'),
        APP_PASSWORD: ENV_PASSWORD,
        APP_SECRET: SECRET,
        SYNC_ON_START: 'false',
        TRUST_PROXY: '1',
      },
      dataDir,
    );
    const trustedApp = createStrictApp(createStrictLoginLimiter(), trusted);

    expect((await login({ code: totpCode(secret) }, { 'x-forwarded-for': '198.51.100.1' }, trustedApp)).status).toBe(204);
    expect((await login({ code: totpCode(secret) }, { 'x-forwarded-for': '198.51.100.2' }, trustedApp)).status).toBe(204);
    // 第 3 个来源一样被全局限流挡住（窗口不分 IP）。
    const blocked = await login({ code: totpCode(secret) }, { 'x-forwarded-for': '198.51.100.3' }, trustedApp);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ error: 'too_many_attempts' });
  });

  it('真实应用里同样生效（createApp 已经接上默认严格限流）', async () => {
    const authorization = basicHeader(BASIC_USERNAME, BASIC_PASSWORD);
    expect((await login({ code: totpCode(secret) }, { authorization })).status).toBe(204);
    expect((await login({ code: totpCode(secret) }, { authorization })).status).toBe(204);
    const blocked = await login({ code: totpCode(secret) }, { authorization });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).not.toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* 4. 强制 HTTP 基本认证                                                        */
/* -------------------------------------------------------------------------- */

describe('强制 HTTP 基本认证（仅动态码模式）', () => {
  let secret = '';

  beforeEach(async () => {
    secret = await enableTotpMode();
  });

  it('无 Authorization → 401 + www-authenticate（并带安全响应头）', async () => {
    const response = await app.request('/api/security');
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      'Basic realm="SubLinkCustom", charset="UTF-8"',
    );
    expect(await response.json()).toEqual({
      error: 'basic_auth_required',
      detail: '需要 HTTP 基本认证',
    });
    // 基本认证挂在 securityHeaders 之后：401 也必须带安全头。
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('正确 Basic + 会话 → 200；登录接口同样受基本认证保护', async () => {
    const authorization = basicHeader(BASIC_USERNAME, BASIC_PASSWORD);
    const loginResponse = await login({ code: totpCode(secret) }, { authorization });
    expect(loginResponse.status).toBe(204);
    const cookie = captureCookie(loginResponse);

    const response = await app.request('/api/security', {
      headers: { authorization, cookie },
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as SecurityView).loginMode).toBe('totp');
  });

  it('错误 Basic 连续 5 次后 429（按 IP 限流，且锁定后正确凭据也进不来）', async () => {
    const wrong = basicHeader(BASIC_USERNAME, 'wrong-basic-password');
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await app.request('/healthz', { headers: { authorization: wrong } });
      expect(response.status, `第 ${attempt} 次`).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(
        'Basic realm="SubLinkCustom", charset="UTF-8"',
      );
    }
    const fifth = await app.request('/healthz', { headers: { authorization: wrong } });
    expect(fifth.status).toBe(429);
    expect(Number(fifth.headers.get('retry-after'))).toBeGreaterThan(0);

    const correct = basicHeader(BASIC_USERNAME, BASIC_PASSWORD);
    const blocked = await app.request('/healthz', { headers: { authorization: correct } });
    expect(blocked.status).toBe(429);
  });

  it('/sub、/p、/r 豁免（订阅客户端发不出 Basic：404 而不是 401）', async () => {
    const token = 'token-abcdefghijklmnop';
    const targets = [
      `/sub/${token}`,
      `/p/${token}/sub_1`,
      `/r/${token}/blackmatrix7/YouTube`,
    ];
    for (const target of targets) {
      const response = await app.request(target);
      expect(response.status, target).toBe(404);
      expect(response.headers.get('www-authenticate'), target).toBeNull();
    }
  });

  it('非豁免路径（静态资源）同样要求基本认证', async () => {
    const response = await app.request('/assets/app.js');
    expect(response.status).toBe(401);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. 安全配置接口                                                              */
/* -------------------------------------------------------------------------- */

describe('安全配置接口 /api/security', () => {
  it('默认视图：仅口令、口令来自环境变量、没有设备', async () => {
    const cookie = await loginAsOwner();
    const response = await app.request('/api/security', { headers: { cookie } });
    expect(response.status).toBe(200);
    const view = (await response.json()) as SecurityView;
    expect(view.loginMode).toBe('password');
    expect(view.passwordSource).toBe('env');
    expect(view.devices).toEqual([]);
    expect(view.basicAuth).toEqual({ enabled: false });
  });

  it('前置条件不满足时 PUT /mode 422，detail 是中文原因', async () => {
    const cookie = await loginAsOwner();
    const response = await app.request('/api/security/mode', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ mode: 'password+totp' }),
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string; detail?: string };
    expect(body.error).toBe('mode_not_ready');
    expect(body.detail).toContain('TOTP 设备');
    expect(security.state().loginMode).toBe('password');
  });

  it('添加设备 → 确认 → 切「口令 + 动态码」；删除最后一台设备被 422 拦住', async () => {
    const cookie = await loginAsOwner();

    // 添加：明文密钥与 otpauth 链接只在创建时返回一次。
    const created = await app.request('/api/security/totp/devices', {
      method: 'POST',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ label: ' 手机 ' }),
    });
    expect(created.status).toBe(201);
    const device = (await created.json()) as CreateTotpDeviceResponse;
    expect(device.device.label).toBe('手机');
    expect(device.device.confirmed).toBe(false);
    expect(device.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(device.otpauthUri).toContain('otpauth://totp/');

    // 确认（用现算的真实动态码）。
    const confirmed = await app.request(
      `/api/security/totp/devices/${device.device.id}/confirm`,
      {
        method: 'POST',
        headers: jsonHeaders({ cookie }),
        body: JSON.stringify({ code: totpCode(device.secret) }),
      },
    );
    expect(confirmed.status).toBe(200);
    const confirmedView = (await confirmed.json()) as SecurityView;
    expect(confirmedView.devices[0]?.confirmed).toBe(true);
    expect(JSON.stringify(confirmedView)).not.toContain(device.secret);

    // 切换模式：现在前置条件齐了。
    const switched = await app.request('/api/security/mode', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ mode: 'password+totp' }),
    });
    expect(switched.status).toBe(200);
    expect(((await switched.json()) as SecurityView).loginMode).toBe('password+totp');

    // 删最后一台已确认设备 = 立刻把自己锁在门外。
    const blocked = await app.request(`/api/security/totp/devices/${device.device.id}`, {
      method: 'DELETE',
      headers: jsonHeaders({ cookie }),
    });
    expect(blocked.status).toBe(422);
    const body = (await blocked.json()) as { error: string; detail?: string };
    expect(body.error).toBe('last_device_required');
    expect(body.detail).toContain('锁在门外');
    expect(security.view().devices).toHaveLength(1);
  });

  it('基本认证可开可关；「仅动态码」模式下删最后一台设备同样 422', async () => {
    const cookie = await loginAsOwner();

    // 先加并确认一台设备。
    const created = await app.request('/api/security/totp/devices', {
      method: 'POST',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ label: '备用机' }),
    });
    const device = (await created.json()) as CreateTotpDeviceResponse;
    await app.request(`/api/security/totp/devices/${device.device.id}/confirm`, {
      method: 'POST',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ code: totpCode(device.secret) }),
    });

    // 缺基本认证时不能切「仅动态码」。
    const blockedMode = await app.request('/api/security/mode', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ mode: 'totp' }),
    });
    expect(blockedMode.status).toBe(422);
    expect(((await blockedMode.json()) as { detail: string }).detail).toContain('基本认证');

    // 配置基本认证 → 切模式成功。
    const basic = await app.request('/api/security/basic-auth', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ enabled: true, username: BASIC_USERNAME, password: BASIC_PASSWORD }),
    });
    expect(basic.status).toBe(200);
    expect(((await basic.json()) as SecurityView).basicAuth).toEqual({
      enabled: true,
      username: BASIC_USERNAME,
    });

    const switched = await app.request('/api/security/mode', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ mode: 'totp' }),
    });
    expect(switched.status).toBe(200);

    // 切到「仅动态码」后接口本身也要 Basic。
    const guarded = await app.request(`/api/security/totp/devices/${device.device.id}`, {
      method: 'DELETE',
      headers: jsonHeaders({ cookie }),
    });
    expect(guarded.status).toBe(401);
    expect(guarded.headers.get('www-authenticate')).not.toBeNull();

    const authorization = basicHeader(BASIC_USERNAME, BASIC_PASSWORD);
    const blocked = await app.request(`/api/security/totp/devices/${device.device.id}`, {
      method: 'DELETE',
      headers: jsonHeaders({ cookie, authorization }),
    });
    expect(blocked.status).toBe(422);
    expect(((await blocked.json()) as { error: string }).error).toBe('last_device_required');
  });

  it('两台设备时删掉其中一台照常成功：只拦「最后一台已确认设备」', async () => {
    const cookie = await loginAsOwner();
    const addDevice = async (label: string): Promise<CreateTotpDeviceResponse> => {
      const created = await app.request('/api/security/totp/devices', {
        method: 'POST',
        headers: jsonHeaders({ cookie }),
        body: JSON.stringify({ label }),
      });
      const device = (await created.json()) as CreateTotpDeviceResponse;
      await app.request(`/api/security/totp/devices/${device.device.id}/confirm`, {
        method: 'POST',
        headers: jsonHeaders({ cookie }),
        body: JSON.stringify({ code: totpCode(device.secret) }),
      });
      return device;
    };

    const first = await addDevice('主力机');
    const second = await addDevice('备用机');
    await app.request('/api/security/mode', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ mode: 'password+totp' }),
    });

    const removed = await app.request(`/api/security/totp/devices/${first.device.id}`, {
      method: 'DELETE',
      headers: jsonHeaders({ cookie }),
    });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as SecurityView).devices).toHaveLength(1);

    const last = await app.request(`/api/security/totp/devices/${second.device.id}`, {
      method: 'DELETE',
      headers: jsonHeaders({ cookie }),
    });
    expect(last.status).toBe(422);
    expect(((await last.json()) as { error: string }).error).toBe('last_device_required');
  });

  it('接口错误原样透出：确认码错 → 422 invalid_code（中文 detail）', async () => {
    const cookie = await loginAsOwner();
    const created = await app.request('/api/security/totp/devices', {
      method: 'POST',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ label: '手机' }),
    });
    const device = (await created.json()) as CreateTotpDeviceResponse;
    const response = await app.request(
      `/api/security/totp/devices/${device.device.id}/confirm`,
      {
        method: 'POST',
        headers: jsonHeaders({ cookie }),
        body: JSON.stringify({ code: wrongCodeFor(device.secret) }),
      },
    );
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string; detail?: string };
    expect(body.error).toBe('invalid_code');
    expect(body.detail).toContain('动态码');
  });
});

/* -------------------------------------------------------------------------- */
/* 6. 改口令                                                                    */
/* -------------------------------------------------------------------------- */

describe('改口令', () => {
  it('当前口令错 → 403；成功后旧会话立即失效、新口令可登录', async () => {
    const cookie = await loginAsOwner();

    const wrong = await app.request('/api/security/password', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ currentPassword: 'wrong-current-password', newPassword: NEW_PASSWORD }),
    });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toMatchObject({ error: 'invalid_current_password' });

    const changed = await app.request('/api/security/password', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ currentPassword: ENV_PASSWORD, newPassword: NEW_PASSWORD }),
    });
    expect(changed.status).toBe(204);

    // 会话密钥来自安全配置指纹：改口令后旧 cookie 当场失效。
    const stale = await app.request('/api/security', { headers: { cookie } });
    expect(stale.status).toBe(401);
    expect(await stale.json()).toMatchObject({ error: 'unauthorized' });

    // 旧口令不再可用，新口令登录拿到新会话。
    expect((await login({ password: ENV_PASSWORD })).status).toBe(401);
    const fresh = await login({ password: NEW_PASSWORD });
    expect(fresh.status).toBe(204);
    const me = await app.request('/api/auth/me', { headers: { cookie: captureCookie(fresh) } });
    expect(await me.json()).toEqual({ authenticated: true });
  });

  it('新口令不合策略 → 422 weak_password，旧会话仍可用', async () => {
    const cookie = await loginAsOwner();
    const response = await app.request('/api/security/password', {
      method: 'PUT',
      headers: jsonHeaders({ cookie }),
      body: JSON.stringify({ currentPassword: ENV_PASSWORD, newPassword: 'short' }),
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string; detail?: string };
    expect(body.error).toBe('weak_password');
    expect(body.detail).toContain('12');
    expect((await app.request('/api/security', { headers: { cookie } })).status).toBe(200);
  });
});
