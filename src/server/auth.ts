/**
 * 单用户登录：三态（仅口令 / 口令 + 动态码 / 仅动态码）、HMAC 会话 cookie
 * （12 小时、过半自动续期）、登录限流（per-IP + global；「仅动态码」模式改用
 * 全局限流）以及守护 `/api/*` 的中间件。
 *
 * 会话密钥（v3）= `APP_SECRET` + `SecurityStore.sessionFingerprint()`：指纹只随
 * 「当前生效的口令」变化 —— 设置页改口令、环境变量 `APP_PASSWORD` 变化都会换掉
 * 指纹，所有已登录会话当场失效，不需要任何额外的撤销表。
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { CookieOptions } from 'hono/utils/cookie';
import { z } from 'zod';
import { APP_DEFAULTS } from '../shared/constants';
import {
  STRICT_TOTP_LIMIT,
  loginModeInfo,
  requiresBasicAuth,
  type LoginMode,
  type LoginModeResponse,
} from '../shared/security';
import type { LoginHit } from '../shared/types';
import { clientAddress, clientIp, isSecureRequest, type AppConfig } from './config';
import type { Logger } from './logger';
import type { SecurityStore } from './security/store';
import type { DataStore } from './store';
import { describeClient, describePlatform, headerText } from './util/client-info';
import { HttpError, parseJsonBody } from './util/http';
import { newLoginHitId, shortHash } from './util/ids';
import { maskReferer } from './util/urls';

interface SessionPayload {
  sub: 'admin';
  iat: number;
  exp: number;
}

/**
 * 登录请求体：字段全部可选，按当前登录方式取用（`password` 模式只要口令，
 * `totp` 模式只要动态码，`password+totp` 两个都要）。长度上限先挡住放大攻击。
 */
const loginSchema = z.object({
  password: z.string().max(512).optional(),
  code: z.string().max(16).optional(),
});

type LoginBody = z.infer<typeof loginSchema>;

/**
 * 会话签名密钥（v3）：`APP_SECRET` + 安全配置指纹。
 *
 * 指纹（`sessionFingerprint()`）内部已是 `sha256('slc:session:v3:' + 口令材料)` 的
 * hex：设置页改口令、环境变量 `APP_PASSWORD` 变化都会换掉它，于是密钥变、所有已登录
 * 会话当场失效（不需要撤销表）。
 *
 * `APP_SECRET` 仍然参与派生（v2 就带着它），有两个理由：
 *   1. 指纹的可预测性来自 `security.json` 里的口令摘要 —— 只有指纹当密钥时，能读到
 *      备份文件的人就能离线算出指纹并伪造会话；混入 APP_SECRET 后还差一把密钥；
 *   2. APP_SECRET 换了会话也应当一起失效（等价于换锁）。
 */
function sessionKey(security: SecurityStore, config: AppConfig): Buffer {
  return createHash('sha256')
    .update(`slc:session:v3:${config.secret}:${security.sessionFingerprint()}`, 'utf8')
    .digest();
}

/** 解出载荷（不验签；只在验签通过后读 `iat`/`exp`）。任何畸形输入都返回 undefined。 */
function readSessionPayload(token: string | undefined): SessionPayload | undefined {
  if (!token) return undefined;
  const separator = token.lastIndexOf('.');
  if (separator <= 0) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(token.slice(0, separator), 'base64url').toString('utf8'),
    ) as SessionPayload;
    if (typeof payload.exp !== 'number' || typeof payload.iat !== 'number') return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

/** Create a signed session token `base64url(payload).hmac`. */
export function createSessionToken(
  security: SecurityStore,
  config: AppConfig,
  ttlSeconds: number,
  nowMs: number = Date.now(),
): string {
  const issuedAt = Math.floor(nowMs / 1000);
  const payload: SessionPayload = { sub: 'admin', iat: issuedAt, exp: issuedAt + ttlSeconds };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', sessionKey(security, config))
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

/** Verify signature and expiry; any malformed token is simply invalid. */
export function verifySessionToken(
  security: SecurityStore,
  config: AppConfig,
  token: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!token) return false;
  const separator = token.lastIndexOf('.');
  if (separator <= 0) return false;
  const encoded = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expected = createHmac('sha256', sessionKey(security, config))
    .update(encoded)
    .digest('base64url');
  const givenBuffer = Buffer.from(signature, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (givenBuffer.length !== expectedBuffer.length) return false;
  if (!timingSafeEqual(givenBuffer, expectedBuffer)) return false;
  const payload = readSessionPayload(token);
  if (!payload) return false;
  return payload.exp * 1000 > nowMs;
}

/* -------------------------------------------------------------------------- */
/* 登录限流                                                                     */
/* -------------------------------------------------------------------------- */

export interface LoginLimiterOptions {
  /** 注入时钟（毫秒时间戳），默认 `Date.now`；各方法也可显式传 `nowMs`。 */
  now?: () => number;
  /** 单个 IP 在窗口内的失败次数上限。 */
  perIpLimit?: number;
  perIpWindowMs?: number;
  /** 所有 IP 合计的失败次数上限，用于挡住分布式撞库。 */
  globalLimit?: number;
  globalWindowMs?: number;
  /** 第一次锁定的时长；每再失败一次翻倍，封顶 `lockMaxMs`。 */
  lockBaseMs?: number;
  lockMaxMs?: number;
  /** 内存表条目上限，超了按写入顺序淘汰最旧的（防止被刷爆内存）。 */
  maxEntries?: number;
}

export interface LoginVerdict {
  locked: boolean;
  /** 剩余锁定秒数（向上取整，直接用作 `retry-after`）；未锁定时为 0。 */
  retryAfterSeconds: number;
}

export interface LoginLimiter {
  /** 只看状态，不记一次失败。 */
  inspect(ip: string, nowMs?: number): LoginVerdict;
  /** 记一次失败，返回记账之后的状态（刚触发锁定时 `locked` 为 true）。 */
  recordFailure(ip: string, nowMs?: number): LoginVerdict;
  /** 登录成功：立即清空该 IP 的失败计数与锁定。 */
  reset(ip: string): void;
  /** 当前跟踪的 IP 条目数（诊断/测试用）。 */
  size(): number;
}

const LIMITER_DEFAULTS = {
  perIpLimit: 5,
  perIpWindowMs: 5 * 60 * 1000,
  globalLimit: 50,
  globalWindowMs: 5 * 60 * 1000,
  lockBaseMs: 15 * 60 * 1000,
  lockMaxMs: 60 * 60 * 1000,
  maxEntries: 10_000,
} as const;

/** 惰性清理每次最多弹掉多少条 —— 保证单次读写是 O(1)，不做全表扫描。 */
const PURGE_BATCH = 8;
/** 指数退避的档位上限，避免 `2 ** n` 溢出成 Infinity。 */
const MAX_BACKOFF_EXPONENT = 8;

interface IpEntry {
  /** 滑动窗口内的失败时间戳（升序）；锁定生效后清空，解锁后重新攒。 */
  failures: number[];
  /** 已经发过的锁定次数，决定指数退避档位；登录成功清零。 */
  lockCount: number;
  lockedUntil: number;
  /** 该条目可以安全丢弃的时刻（锁定结束 + 一个窗口的宽限）。 */
  expiresAt: number;
}

/** 就地裁掉滑出窗口的时间戳，并给数组一个硬上限。 */
function pruneWindow(timestamps: number[], nowMs: number, windowMs: number, maxLength: number): void {
  const cutoff = nowMs - windowMs;
  let expired = 0;
  while (expired < timestamps.length && (timestamps[expired] ?? 0) <= cutoff) expired += 1;
  if (expired > 0) timestamps.splice(0, expired);
  if (timestamps.length > maxLength) timestamps.splice(0, timestamps.length - maxLength);
}

/**
 * 内存登录限流器：按来源 IP 的滑动窗口（默认 5 次失败 / 5 分钟）+ 全局窗口
 * （默认 50 次 / 5 分钟，挡分布式撞库）。窗口攒满即锁定：第一次 15 分钟，此后
 * 每再攒满一轮翻倍，封顶 60 分钟；锁定期内的请求直接 429，不记失败。
 */
export function createLoginLimiter(options: LoginLimiterOptions = {}): LoginLimiter {
  const clock = options.now ?? (() => Date.now());
  const perIpLimit = options.perIpLimit ?? LIMITER_DEFAULTS.perIpLimit;
  const perIpWindowMs = options.perIpWindowMs ?? LIMITER_DEFAULTS.perIpWindowMs;
  const globalLimit = options.globalLimit ?? LIMITER_DEFAULTS.globalLimit;
  const globalWindowMs = options.globalWindowMs ?? LIMITER_DEFAULTS.globalWindowMs;
  const lockBaseMs = options.lockBaseMs ?? LIMITER_DEFAULTS.lockBaseMs;
  const lockMaxMs = options.lockMaxMs ?? LIMITER_DEFAULTS.lockMaxMs;
  const maxEntries = options.maxEntries ?? LIMITER_DEFAULTS.maxEntries;

  /** IP → 状态。Map 的插入顺序即淘汰顺序：删除再插入 = 移到队尾。 */
  const entries = new Map<string, IpEntry>();
  let globalFailures: number[] = [];
  let globalLockedUntil = 0;

  /** 惰性清理：只从队头（最久没动过）往外弹过期条目，每批有上限。 */
  const purgeExpired = (nowMs: number): void => {
    let dropped = 0;
    for (const [ip, entry] of entries) {
      if (entry.expiresAt > nowMs) break;
      entries.delete(ip);
      dropped += 1;
      if (dropped >= PURGE_BATCH) break;
    }
  };

  const touch = (ip: string, nowMs: number): IpEntry => {
    const existing = entries.get(ip);
    if (existing) {
      entries.delete(ip);
      entries.set(ip, existing);
      return existing;
    }
    const created: IpEntry = {
      failures: [],
      lockCount: 0,
      lockedUntil: 0,
      expiresAt: nowMs + perIpWindowMs,
    };
    entries.set(ip, created);
    if (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
    return created;
  };

  const verdictOf = (entry: IpEntry | undefined, nowMs: number): LoginVerdict => {
    const remaining = Math.max(entry ? entry.lockedUntil - nowMs : 0, globalLockedUntil - nowMs);
    if (remaining <= 0) return { locked: false, retryAfterSeconds: 0 };
    return { locked: true, retryAfterSeconds: Math.ceil(remaining / 1000) };
  };

  const inspect: LoginLimiter['inspect'] = (ip, nowMs) =>
    verdictOf(entries.get(ip), nowMs ?? clock());

  const recordFailure: LoginLimiter['recordFailure'] = (ip, nowMs) => {
    const atMs = nowMs ?? clock();
    purgeExpired(atMs);
    const entry = touch(ip, atMs);

    pruneWindow(entry.failures, atMs, perIpWindowMs, perIpLimit);
    entry.failures.push(atMs);
    if (entry.failures.length >= perIpLimit) {
      // 第 1 轮 15 分钟，之后每轮翻倍（15 → 30 → 60），60 分钟封顶。
      const exponent = Math.min(entry.lockCount, MAX_BACKOFF_EXPONENT);
      const lockMs = Math.min(lockBaseMs * 2 ** exponent, lockMaxMs);
      entry.lockCount += 1;
      entry.lockedUntil = Math.max(entry.lockedUntil, atMs + lockMs);
      // 锁已生效：窗口清零，解锁后要重新攒满一轮才再锁（而不是一失败就续锁）。
      entry.failures = [];
    }
    // 留一个窗口的宽限：解锁后短时间内再来，指数退避还能接着往上走。
    entry.expiresAt = Math.max(entry.lockedUntil + perIpWindowMs, atMs + perIpWindowMs);

    pruneWindow(globalFailures, atMs, globalWindowMs, globalLimit);
    globalFailures.push(atMs);
    if (globalFailures.length >= globalLimit) {
      globalLockedUntil = Math.max(globalLockedUntil, atMs + lockBaseMs);
      // 已经全局限流，清空窗口：锁到期后重新攒，而不是立刻再锁一次。
      globalFailures = [];
    }
    return verdictOf(entry, atMs);
  };

  return {
    inspect,
    recordFailure,
    reset: (ip) => {
      entries.delete(ip);
    },
    size: () => entries.size,
  };
}

/* -------------------------------------------------------------------------- */
/* 「仅动态码」的全局严格限流                                                    */
/* -------------------------------------------------------------------------- */

export interface StrictLoginLimiterOptions {
  /** 注入时钟（毫秒时间戳），默认 `Date.now`。 */
  now?: () => number;
  /** 窗口内允许的提交次数，默认 `STRICT_TOTP_LIMIT.maxSubmissions`（2）。 */
  maxSubmissions?: number;
  /** 窗口长度，默认 `STRICT_TOTP_LIMIT.windowMs`（60 秒）。 */
  windowMs?: number;
}

export interface StrictLoginLimiter {
  /** 生效的提交上限与窗口（429 文案要用它们拼出来）。 */
  readonly maxSubmissions: number;
  readonly windowMs: number;
  /** 只看状态，不记一次提交。 */
  inspect(nowMs?: number): LoginVerdict;
  /**
   * 记一次「进入登录处理」的提交（成功与失败都算），返回记账之后的状态。
   *
   * 已经超限时**不再记录**：否则攻击者只要一直提交，窗口就永远腾不出来，
   * 真正的用户可以永远被锁在门外（拿限流器当 DoS 工具）。
   */
  submit(nowMs?: number): LoginVerdict;
  /** 窗口内的提交数（诊断/测试用）。 */
  size(): number;
  /** 清空窗口（换模式后重新计数；测试用）。 */
  reset(): void;
}

/**
 * 「仅动态码」模式的全局限流器：**不分 IP**，整个实例共享一个滑动窗口
 * （默认每分钟 2 次提交，成功与失败都计数）。
 *
 * 6 位动态码 + 30 秒时间片在没有第二因子时只能靠这个窗口挡在线爆破，所以它必须
 * 比 `createLoginLimiter` 严得多，且不能因为登录成功而清零。
 */
export function createStrictLoginLimiter(
  options: StrictLoginLimiterOptions = {},
): StrictLoginLimiter {
  const clock = options.now ?? (() => Date.now());
  const maxSubmissions = options.maxSubmissions ?? STRICT_TOTP_LIMIT.maxSubmissions;
  const windowMs = options.windowMs ?? STRICT_TOTP_LIMIT.windowMs;
  /** 窗口内的提交时间戳（升序）。 */
  let submissions: number[] = [];

  /** 裁掉滑出窗口的提交；顺带把数组长度压到上限（不依赖窗口清理也不会膨胀）。 */
  const prune = (nowMs: number): void => {
    const cutoff = nowMs - windowMs;
    let expired = 0;
    while (expired < submissions.length && (submissions[expired] ?? 0) <= cutoff) expired += 1;
    if (expired > 0) submissions.splice(0, expired);
    if (submissions.length > maxSubmissions) {
      submissions.splice(0, submissions.length - maxSubmissions);
    }
  };

  const verdict = (nowMs: number): LoginVerdict => {
    prune(nowMs);
    if (submissions.length < maxSubmissions) return { locked: false, retryAfterSeconds: 0 };
    // 最早那次提交滑出窗口时就腾出一个名额。
    const freeingAt = (submissions[submissions.length - maxSubmissions] ?? nowMs) + windowMs;
    return { locked: true, retryAfterSeconds: Math.max(1, Math.ceil((freeingAt - nowMs) / 1000)) };
  };

  return {
    maxSubmissions,
    windowMs,
    inspect: (nowMs) => verdict(nowMs ?? clock()),
    submit: (nowMs) => {
      const at = nowMs ?? clock();
      const current = verdict(at);
      if (current.locked) return current;
      submissions.push(at);
      return { locked: false, retryAfterSeconds: 0 };
    },
    size: () => submissions.length,
    reset: () => {
      submissions = [];
    },
  };
}

/* -------------------------------------------------------------------------- */
/* cookie 与会话                                                                */
/* -------------------------------------------------------------------------- */

/** 审计用的 UA：截断并替换控制字符，避免日志注入。 */
function userAgent(c: Context): string {
  return (c.req.header('user-agent') ?? '-').replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 120);
}

/**
 * 会话 cookie 的属性。公网模式一律 `Secure`（`__Host-` 前缀本身也要求），
 * 其余情况受 `trustProxy` 门控：只有可信代理的 `x-forwarded-proto` 会被采信。
 */
function sessionCookieOptions(c: Context, config: AppConfig): CookieOptions {
  return {
    httpOnly: true,
    path: '/',
    sameSite: 'Lax',
    maxAge: config.sessionTtlSeconds,
    secure: config.publicMode || isSecureRequest(c, config),
  };
}

/** 签发并下发会话 cookie；返回签发的 token（「登录记录」要拿它算指纹）。 */
function issueSession(c: Context, security: SecurityStore, config: AppConfig): string {
  const token = createSessionToken(security, config, config.sessionTtlSeconds);
  setCookie(c, config.cookieName, token, sessionCookieOptions(c, config));
  return token;
}

/**
 * 滑动续期：剩余寿命不足 TTL 的一半时重新签发（每半程续一次），刚签发的会话
 * 不会重复下发 cookie。续期只是重新计时，不会把单次会话拉到 12 小时以上。
 */
function renewSessionIfStale(
  c: Context,
  security: SecurityStore,
  config: AppConfig,
  token: string | undefined,
): void {
  const payload = readSessionPayload(token);
  if (!payload) return;
  const remainingMs = payload.exp * 1000 - Date.now();
  if (remainingMs > (config.sessionTtlSeconds * 1000) / 2) return;
  issueSession(c, security, config);
}

/**
 * 登出时两种 cookie 名都要清：从本机开发升级到公网模式后，浏览器里可能还留着
 * 升级前的 `slc_session`。
 */
function clearSessionCookies(c: Context): void {
  deleteCookie(c, APP_DEFAULTS.sessionCookie, { path: '/' });
  deleteCookie(c, APP_DEFAULTS.publicSessionCookie, { path: '/', secure: true });
}

/** True when the request carries a valid session cookie（密钥取自安全配置指纹）。 */
export function isAuthenticated(c: Context, security: SecurityStore, config: AppConfig): boolean {
  return verifySessionToken(security, config, getCookie(c, config.cookieName));
}

/**
 * Middleware: 401 JSON unless a public auth path is hit.
 * `/api/auth/mode` 也是公开的：登录页要先知道该渲染口令框还是动态码框。
 */
export function requireAuth(security: SecurityStore, config: AppConfig): MiddlewareHandler {
  const publicPaths = new Set([
    '/api/auth/login',
    '/api/auth/logout',
    '/api/auth/me',
    '/api/auth/mode',
  ]);
  return async (c, next) => {
    if (publicPaths.has(c.req.path)) {
      await next();
      return;
    }
    const token = getCookie(c, config.cookieName);
    if (!verifySessionToken(security, config, token)) {
      return c.json({ error: 'unauthorized', detail: '请先登录' }, 401);
    }
    renewSessionIfStale(c, security, config, token);
    await next();
  };
}

export interface AuthRouteDeps {
  config: AppConfig;
  logger: Logger;
  /** 安全配置仓库：登录方式、口令/动态码校验与会话指纹都来自它。 */
  security: SecurityStore;
  /**
   * 数据仓库：只用到 `loginLog`（登录成功时记一条）。
   *
   * 留成可选有实际意义：只挂 auth 路由的最小测试应用（限流/续期用例）不必为了
   * 一个审计表去建一整套 store —— 缺省时**跳过记录**，登录行为完全不变。
   */
  store?: Pick<DataStore, 'loginLog'>;
  /** 测试用：注入带假时钟或自定义阈值的限流器；默认每个实例一个新的内存限流器。 */
  loginLimiter?: LoginLimiter;
  /** 测试用：「仅动态码」模式的全局严格限流器（默认按 `STRICT_TOTP_LIMIT` 新建）。 */
  strictLimiter?: StrictLoginLimiter;
}

/** 限流被触发时的 429：`retry-after` 与 detail 里的秒数保持一致。 */
function tooManyAttempts(c: Context, retryAfterSeconds: number, detail: string): Response {
  c.header('retry-after', String(retryAfterSeconds));
  return c.json({ error: 'too_many_attempts', detail }, 429);
}

/**
 * 「仅动态码」模式的 429 文案。窗口与上限都从限流器上取，改 `STRICT_TOTP_LIMIT`
 * 或注入自定义阈值时文案自动跟着变。
 */
function strictLimitDetail(limiter: StrictLoginLimiter, retryAfterSeconds: number): string {
  const minutes = limiter.windowMs / 60_000;
  const windowText = Number.isInteger(minutes) ? '每分钟' : `每 ${Math.round(limiter.windowMs / 1000)} 秒`;
  return `该实例只允许${windowText} ${limiter.maxSubmissions} 次登录提交，请 ${retryAfterSeconds} 秒后重试`;
}

/**
 * 按登录方式校验请求体。两个因子都**先算完再合并**：不能因为口令错就跳过动态码，
 * 否则响应时间会泄露「口令对不对」。
 */
function credentialsValid(
  security: SecurityStore,
  mode: LoginMode,
  body: LoginBody,
): boolean {
  const password = body.password ?? '';
  const code = body.code ?? '';
  switch (mode) {
    case 'password':
      return password.length > 0 && security.verifyPassword(password);
    case 'password+totp': {
      const passwordOk = password.length > 0 && security.verifyPassword(password);
      const codeOk = code.length > 0 && security.verifyTotpCode(code);
      return passwordOk && codeOk;
    }
    case 'totp':
      return code.length > 0 && security.verifyTotpCode(code);
  }
}

/**
 * 登录失败的错误口径：
 *   - `password`        只可能错在口令 → `invalid_password`；
 *   - `password+totp`   两种因子混用，统一 `invalid_credentials`（不区分口令/动态码，
 *                       避免把登录接口变成「口令是否正确」的 oracle）；
 *   - `totp`            只可能错在动态码 → `invalid_code`。
 */
function loginFailure(mode: LoginMode): HttpError {
  switch (mode) {
    case 'password':
      return new HttpError(401, 'invalid_password', '密码错误');
    case 'password+totp':
      return new HttpError(401, 'invalid_credentials', '口令或动态码不正确');
    case 'totp':
      return new HttpError(401, 'invalid_code', '动态码不正确');
  }
}

/**
 * 记一条「登录成功」。
 *
 * **这里绝不抛错** —— 审计日志写失败不能把登录变成 500（用户会因此进不了面板）；
 * 失败只 warn（消息经 logger 的 `redactText` 脱敏）。也绝不记录口令、动态码或
 * cookie 明文：会话只留 `shortHash(token, 8)` 指纹。
 */
async function trackLogin(
  deps: AuthRouteDeps,
  c: Context,
  input: { mode: LoginMode; token: string },
): Promise<void> {
  const store = deps.store;
  if (!store) return;
  try {
    const address = clientAddress(c, deps.config);
    const ua = headerText(c.req.header('user-agent'), 200);
    // 只用 UA 判客户端名：`browser` 判据（Accept 含 html）在登录记录里没有意义。
    const { client } = describeClient({ ua });
    const platform = describePlatform({
      ua,
      secChUaPlatform: c.req.header('sec-ch-ua-platform'),
    });
    const clientHints = headerText(c.req.header('sec-ch-ua'), 200);
    const acceptLanguage = headerText(c.req.header('accept-language'), 80);
    // Referer 可能自带一份订阅地址（从含链接的页面点进登录页），落盘前先掩掉。
    const referer = maskReferer(headerText(c.req.header('referer'), 400));
    const secFetchSite = headerText(c.req.header('sec-fetch-site'), 20);
    const secFetchMode = headerText(c.req.header('sec-fetch-mode'), 20);
    const authorization = c.req.header('authorization') ?? '';
    const hit: LoginHit = {
      id: newLoginHitId(),
      at: new Date().toISOString(),
      mode: input.mode,
      ip: address.ip,
      ipSource: address.source,
      ...(address.forwardedFor ? { forwardedFor: address.forwardedFor } : {}),
      ...(ua ? { ua } : {}),
      client,
      ...(platform ? { platform } : {}),
      ...(clientHints ? { clientHints } : {}),
      ...(acceptLanguage ? { acceptLanguage } : {}),
      ...(referer ? { referer } : {}),
      ...(secFetchSite ? { secFetchSite } : {}),
      ...(secFetchMode ? { secFetchMode } : {}),
      basicAuthUsed: authorization.toLowerCase().startsWith('basic '),
      sessionFp: shortHash(input.token, 8),
    };
    await store.loginLog.record(hit);
  } catch (error) {
    deps.logger.warn('登录记录写入失败（登录本身已成功）', { error });
  }
}

/** `/api/auth/*` routes. */
export function createAuthRoutes(deps: AuthRouteDeps): Hono {
  const { config, security } = deps;
  const limiter = deps.loginLimiter ?? createLoginLimiter();
  const strictLimiter = deps.strictLimiter ?? createStrictLoginLimiter();
  const app = new Hono();

  if (config.publicMode && config.publicBaseUrl?.startsWith('http://')) {
    // 公网模式会给 cookie 加 Secure，浏览器在明文 http 下会直接丢掉它 → 登录不上。
    deps.logger.warn(
      'PUBLIC_BASE_URL 是 http：公网模式的 Secure cookie 会被浏览器丢弃，登录将失败；请改用 https 或删掉 PUBLIC_BASE_URL',
      { baseUrl: config.publicBaseUrl },
    );
  }

  /** 登录页的公开探针：当前登录方式 + 前端该渲染哪些字段（不含任何机密）。 */
  app.get('/mode', (c) => {
    const mode = security.state().loginMode;
    const body: LoginModeResponse = {
      ...loginModeInfo(mode),
      basicAuthRequired: requiresBasicAuth(mode),
    };
    return c.json(body);
  });

  app.post('/login', async (c) => {
    const ip = clientIp(c, config);
    const mode = security.state().loginMode;

    // 1) 限流先行：被挡就 429，连请求体都不读。
    if (mode === 'totp') {
      // 「仅动态码」：实例级的全局限流（默认 2 次 / 分钟），成功与失败都计入。
      const verdict = strictLimiter.submit();
      if (verdict.locked) {
        deps.logger.warn('登录提交被全局限流拦截', {
          ip,
          ua: userAgent(c),
          retryAfterSeconds: verdict.retryAfterSeconds,
        });
        return tooManyAttempts(
          c,
          verdict.retryAfterSeconds,
          strictLimitDetail(strictLimiter, verdict.retryAfterSeconds),
        );
      }
    } else {
      const verdict = limiter.inspect(ip);
      if (verdict.locked) {
        deps.logger.debug('登录请求被限流拦截', { ip, retryAfterSeconds: verdict.retryAfterSeconds, mode });
        return tooManyAttempts(
          c,
          verdict.retryAfterSeconds,
          `尝试过于频繁，请 ${verdict.retryAfterSeconds} 秒后重试`,
        );
      }
    }

    const body = await parseJsonBody(c, loginSchema);
    if (!credentialsValid(security, mode, body)) {
      // 审计：失败也带 IP 与 UA，出事后能定位来源（UA 截断，避免日志注入）。
      deps.logger.warn('登录失败', { ip, ua: userAgent(c), mode });
      if (mode !== 'totp') {
        const afterFailure = limiter.recordFailure(ip);
        if (afterFailure.locked) {
          deps.logger.warn('登录失败次数过多，已临时锁定', {
            ip,
            ua: userAgent(c),
            retryAfterSeconds: afterFailure.retryAfterSeconds,
            mode,
          });
        }
      }
      throw loginFailure(mode);
    }
    // 「仅动态码」不清零：全局窗口把成功也计入，否则爆破者只要偶尔猜中就能重置窗口。
    if (mode !== 'totp') limiter.reset(ip);
    const token = issueSession(c, security, config);
    deps.logger.info('登录成功', { ip, ua: userAgent(c), mode });
    // 只记成功：口令/动态码错误与 429 在上面就已经返回了，走不到这里。
    await trackLogin(deps, c, { mode, token });
    return c.body(null, 204);
  });

  app.post('/logout', (c) => {
    clearSessionCookies(c);
    return c.body(null, 204);
  });

  app.get('/me', (c) => c.json({ authenticated: isAuthenticated(c, security, config) }));

  return app;
}
