/**
 * HTTP hardening middleware: security response headers on every response, request
 * body limits for the JSON API, and a CSRF fallback for state-changing requests.
 *
 * 挂载顺序（见 `app.ts`）：
 *   1. `securityHeaders` —— 最外层，静态资源 / `/sub` / `/healthz` 也带安全头；
 *   2. `originCheck` —— 只拦 `/api/*` 的写请求，先于读 body；
 *   3. `bodyLimit` —— `/api/auth/login` 8 KB，其余 `/api/*` 8 MB；
 *   4. `requireAuth` —— 最后才判登录，避免把未认证请求的 body 读进来。
 */
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit as honoBodyLimit } from 'hono/body-limit';
import { isSecureRequest, type AppConfig } from './config';

/** 登录接口的请求体上限：一个 JSON 密码远小于此，挡住无谓的放大攻击。 */
export const LOGIN_BODY_LIMIT_BYTES = 8 * 1024;

/** 其余 API 的请求体上限：够粘贴整份订阅（YAML 或 URI 列表）。 */
export const API_BODY_LIMIT_BYTES = 8 * 1024 * 1024;

/**
 * 单页应用只需要同源资源：没有 inline style/script（React 的 `style` prop 走
 * CSSOM，不受 style-src 约束），favicon 是 `data:` URI，所以不需要任何
 * `unsafe-inline`/`unsafe-eval`。
 */
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; manifest-src 'self'";

const HSTS_VALUE = 'max-age=31536000; includeSubDomains';

/**
 * 安全响应头：所有响应（含静态资源、`/sub`、`/healthz`）都要带。
 * HSTS 只在判定为 HTTPS 时下发（`isSecureRequest` 与 cookie 的 `Secure` 共用同一份
 * 信任策略：`trustProxy` 为假时绝不采信 `x-forwarded-proto`），本机 http 开发不会
 * 被浏览器记住。
 */
export function securityHeaders(config: AppConfig): MiddlewareHandler {
  return async (c, next) => {
    await next();
    try {
      const headers = c.res.headers;
      headers.set('content-security-policy', CONTENT_SECURITY_POLICY);
      headers.set('x-content-type-options', 'nosniff');
      headers.set('referrer-policy', 'no-referrer');
      headers.set('x-frame-options', 'DENY');
      headers.set('permissions-policy', 'geolocation=(), microphone=(), camera=(), payment=()');
      headers.set('x-robots-tag', 'noindex, nofollow');
      if (isSecureRequest(c, config)) {
        headers.set('strict-transport-security', HSTS_VALUE);
      }
    } catch {
      /* 只读响应头（个别内置响应）——保持原样，不因加固中间件而 500 */
    }
  };
}

/**
 * 每个 `Context` 已经校验过的上限。两层 `bodyLimit` 叠加时（登录接口同时命中
 * `/api/*`），更严的那层读完 body 后就没必要再 buffer 一次。
 */
const checkedLimits = new WeakMap<Context, number>();

/**
 * 请求体上限：有 `content-length` 时直接比大小；chunked 请求则由 hono 自带的
 * body-limit 读流计数，超限立即中断，读完后重建 `Request` 让下游 `c.req.json()`
 * 依然可用。
 */
export function bodyLimit(maxBytes: number): MiddlewareHandler {
  const enforce = honoBodyLimit({
    maxSize: maxBytes,
    onError: (c) =>
      c.json({ error: 'payload_too_large', detail: `请求体超过 ${maxBytes} 字节上限` }, 413),
  });
  return async (c, next) => {
    const enforced = checkedLimits.get(c);
    if (enforced !== undefined && enforced <= maxBytes) {
      await next();
      return;
    }
    // 必须把 body-limit 的返回值（413 响应）继续往上抛，否则 Hono 会判定
    // 「Context is not finalized」并改写成 500。
    return enforce(c, async () => {
      checkedLimits.set(c, maxBytes);
      await next();
    });
  };
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** 同源比对用的请求 host：可信代理下先看 `x-forwarded-host`，最后退回 URL 的 authority。 */
function requestHost(c: Context, trustProxy: boolean): string | undefined {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-host')?.split(',')[0]?.trim();
    if (forwarded) return forwarded;
  }
  const host = c.req.header('host');
  if (host) return host;
  // 测试里的 `app.request()` 不带 Host 头，URL 里仍然有权威部分。
  try {
    return new URL(c.req.url).host;
  } catch {
    return undefined;
  }
}

/** 把 `host[:port]` 归一成小写的 URL authority，解析失败返回 undefined。 */
function normalizeHost(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(`http://${value}`).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * 只比 host，不比协议：TLS 可能在反向代理处终止，`c.req.url` 的协议不可信，
 * 而 host 不一致已经足以说明跨源。
 */
function isSameOriginHost(origin: string, host: string | undefined): boolean {
  const expected = normalizeHost(host);
  if (!expected) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  return originHost === expected;
}

/**
 * CSRF 兜底：`/api/*` 的写请求必须来自同源。
 * - 有 `Origin`：host 必须与请求 host 一致，否则 403；
 * - 没有 `Origin`：`sec-fetch-site` 为 `same-site`/`cross-site` 时 403；
 * - 两者都没有（curl、服务端调用、测试里的 `app.request`）→ 放行。
 */
export function originCheck(config: AppConfig): MiddlewareHandler {
  const trustProxy = config.trustProxy;
  return async (c, next) => {
    const path = c.req.path;
    const isApiPath = path === '/api' || path.startsWith('/api/');
    if (!isApiPath || !UNSAFE_METHODS.has(c.req.method)) {
      await next();
      return;
    }
    const origin = c.req.header('origin');
    if (origin !== undefined && origin !== '') {
      if (!isSameOriginHost(origin, requestHost(c, trustProxy))) {
        return c.json({ error: 'bad_origin' }, 403);
      }
      await next();
      return;
    }
    const site = c.req.header('sec-fetch-site')?.trim().toLowerCase();
    if (site === 'same-site' || site === 'cross-site') {
      return c.json({ error: 'bad_origin' }, 403);
    }
    await next();
  };
}
