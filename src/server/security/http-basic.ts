/**
 * 「仅动态码」模式的全站 HTTP 基本认证。
 *
 * 该模式没有口令可输，如果连基本认证也不开，面板就成了「只有一个 6 位码」的裸奔
 * 状态。所以只要 `loginMode === 'totp'` 且基本认证已启用，**除了订阅端点之外的
 * 所有路径**（`/`、`/api/*`、`/healthz`、静态资源）都要求 `Authorization: Basic`。
 *
 * 三条硬约束：
 *   1. 订阅客户端（mihomo / 各家机场 App）发不出 Basic，`/sub`、`/p`、`/r` 必须豁免；
 *   2. 401 要带 `www-authenticate` 挑战头，浏览器才会弹原生登录框；
 *   3. 失败尝试按 IP 进限流桶（键加 `basic:` 前缀，5 次 / 5 分钟）：基本认证明文
 *      过网，不限制次数等于给爆破者无限次机会。
 */
import type { Context, MiddlewareHandler } from 'hono';
import { createLoginLimiter, type LoginLimiter, type LoginVerdict } from '../auth';
import { clientIp, type AppConfig } from '../config';
import type { Logger } from '../logger';
import type { SecurityStore } from './store';

/** 401 挑战头（RFC 7617 的 realm + RFC 8187 的 UTF-8 声明）。 */
export const BASIC_AUTH_CHALLENGE = 'Basic realm="SubLinkCustom", charset="UTF-8"';

/** 401 的中文提示（直接透给 UI）。 */
export const BASIC_AUTH_DETAIL = '需要 HTTP 基本认证';

/**
 * 订阅端点前缀：订阅客户端没法发 Basic，这几个前缀（含子路径）永不拦。
 * 注意用「整段前缀」比对（`/p` 不能误伤 `/profiles`）。
 */
const EXEMPT_PREFIXES = ['/sub', '/p', '/r'] as const;

/** 失败限流桶的键前缀（与登录限流共用同一套限流器实现，键分开即可）。 */
const BUCKET_PREFIX = 'basic:';

/** 基本认证失败的限流阈值：5 次 / 5 分钟（超限再按指数退避锁更久）。 */
const BASIC_AUTH_LIMITER_DEFAULTS = {
  perIpLimit: 5,
  perIpWindowMs: 5 * 60 * 1000,
  lockBaseMs: 5 * 60 * 1000,
  lockMaxMs: 15 * 60 * 1000,
  // 基本认证是「全站每一跳」都可能触发的，全局桶给宽一点，只当兜底。
  globalLimit: 200,
  globalWindowMs: 5 * 60 * 1000,
} as const;

export interface BasicAuthOptions {
  /** 审计日志（失败带 IP 与 UA）；缺省不记。 */
  logger?: Logger;
  /** 测试用：注入带假时钟或自定义阈值的限流器。 */
  limiter?: LoginLimiter;
  /** 测试用：注入时钟（毫秒时间戳），默认 `Date.now`。 */
  now?: () => number;
}

/** 路径是否在订阅端点豁免名单里（含子路径）。 */
export function isBasicAuthExemptPath(requestPath: string): boolean {
  return EXEMPT_PREFIXES.some(
    (prefix) => requestPath === prefix || requestPath.startsWith(`${prefix}/`),
  );
}

/** 解出 `Authorization: Basic base64(user:pass)`；任何畸形输入都返回 undefined。 */
export function parseBasicAuthorization(
  header: string | undefined,
): { username: string; password: string } | undefined {
  if (!header) return undefined;
  const match = /^Basic\s+(\S+)\s*$/i.exec(header.trim());
  if (!match) return undefined;
  // base64 解码不会抛错（非法字符被忽略），所以后面必须再校验格式。
  const decoded = Buffer.from(match[1] ?? '', 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return undefined;
  return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
}

/** 审计用的 UA：截断并替换控制字符，避免日志注入。 */
function userAgent(c: Context): string {
  return (c.req.header('user-agent') ?? '-').replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 120);
}

/** 401 挑战响应：必须带 `www-authenticate`，浏览器才会弹登录框。 */
function challenge(c: Context, status: 401, detail: string): Response {
  c.header('www-authenticate', BASIC_AUTH_CHALLENGE);
  return c.json({ error: 'basic_auth_required', detail }, status);
}

/** 429 响应：带 `retry-after`，形状与登录限流保持一致。 */
function tooManyAttempts(c: Context, verdict: LoginVerdict): Response {
  c.header('www-authenticate', BASIC_AUTH_CHALLENGE);
  c.header('retry-after', String(verdict.retryAfterSeconds));
  return c.json(
    {
      error: 'too_many_attempts',
      detail: `尝试过于频繁，请 ${verdict.retryAfterSeconds} 秒后重试`,
    },
    429,
  );
}

/**
 * HTTP 基本认证中间件。挂在 `securityHeaders` 之后（401 也要带安全响应头）、
 * `originCheck` / `bodyLimit` / `requireAuth` 之前（未认证请求不进入任何业务逻辑）。
 */
export function basicAuth(
  security: SecurityStore,
  config: AppConfig,
  options: BasicAuthOptions = {},
): MiddlewareHandler {
  const limiter =
    options.limiter ??
    createLoginLimiter({ now: options.now, ...BASIC_AUTH_LIMITER_DEFAULTS });

  return async (c, next) => {
    const state = security.state();
    // 只有「仅动态码」+ 基本认证已启用时才生效；其余模式完全透明。
    if (state.loginMode !== 'totp' || state.basicAuth?.enabled !== true) {
      await next();
      return;
    }
    if (isBasicAuthExemptPath(c.req.path)) {
      await next();
      return;
    }

    const ip = clientIp(c, config);
    const bucket = `${BUCKET_PREFIX}${ip}`;

    // 先看桶：已经锁定就直接 429，连 Authorization 都不解析。
    const verdict = limiter.inspect(bucket);
    if (verdict.locked) {
      options.logger?.debug('基本认证请求被限流拦截', {
        ip,
        retryAfterSeconds: verdict.retryAfterSeconds,
      });
      return tooManyAttempts(c, verdict);
    }

    const credentials = parseBasicAuthorization(c.req.header('authorization'));
    if (credentials && security.verifyBasicAuth(credentials.username, credentials.password)) {
      limiter.reset(bucket);
      await next();
      return;
    }

    // 失败也要计数：基本认证明文过网，不限次数等于无限次爆破机会。
    const afterFailure = limiter.recordFailure(bucket);
    options.logger?.warn('HTTP 基本认证失败', { ip, ua: userAgent(c) });
    if (afterFailure.locked) {
      options.logger?.warn('HTTP 基本认证失败次数过多，已临时锁定', {
        ip,
        retryAfterSeconds: afterFailure.retryAfterSeconds,
      });
      return tooManyAttempts(c, afterFailure);
    }
    return challenge(c, 401, BASIC_AUTH_DETAIL);
  };
}
