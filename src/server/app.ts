/**
 * Hono application factory: request logging, security headers, HTTP basic auth
 * (「仅动态码」模式), body limits, CSRF fallback, auth guard, unified JSON errors,
 * route mounting and the SPA fallback. The process lifecycle lives in `index.ts`.
 */
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ApiError } from '../shared/types';
import { createAuthRoutes, requireAuth } from './auth';
import type { Logger } from './logger';
import { API_BODY_LIMIT_BYTES, LOGIN_BODY_LIMIT_BYTES, bodyLimit, originCheck, securityHeaders } from './security';
import { basicAuth } from './security/http-basic';
import { createSecurityStore } from './security/store';
import type { AppRouteDeps, RouteDeps } from './routes/deps';
import { createCatalogRoutes } from './routes/catalog';
import { createProfileRoutes } from './routes/profiles';
import { createPublicRoutes } from './routes/public';
import { createSecurityRoutes } from './routes/security';
import { createStaticRoutes } from './routes/static';
import { createSubscriptionRoutes } from './routes/subscriptions';
import { toHttpError } from './util/http';
import { redactPath } from './util/urls';

/** `method path status ms` per request, with tokens/paths redacted. */
function requestLogging(logger: Logger): MiddlewareHandler {
  return async (c, next) => {
    const requestPath = c.req.path;
    const isAsset = /\.[a-z0-9]{2,5}$/i.test(requestPath);
    if (requestPath === '/healthz' || isAsset) {
      await next();
      return;
    }
    const startedAt = performance.now();
    await next();
    const ms = Math.round(performance.now() - startedAt);
    logger.info(`${c.req.method} ${redactPath(requestPath)} ${c.res.status} ${ms}ms`);
  };
}

/** Ensure JSON responses carry an explicit charset (simple HTTP clients need it). */
function jsonCharset(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const contentType = c.res.headers.get('content-type') ?? '';
    if (contentType.startsWith('application/json') && !contentType.includes('charset')) {
      try {
        c.res.headers.set('content-type', 'application/json; charset=utf-8');
      } catch {
        /* immutable response headers — leave as-is */
      }
    }
  };
}

/**
 * 补齐安全配置仓库。生产入口（`index.ts`）一定显式注入已 `init()` 的实例；这里的
 * 兜底只服务于「不关心安全配置」的测试/嵌入场景（空状态 = `password` 模式、口令
 * 回落到环境变量），因此不需要（也不应该）读盘。
 */
function resolveDeps(deps: RouteDeps): AppRouteDeps {
  if (deps.security) return { ...deps, security: deps.security };
  deps.logger.warn('未注入安全配置仓库，使用内存默认值（仅适用于测试/嵌入场景）');
  return {
    ...deps,
    security: createSecurityStore({
      dataDir: deps.config.dataDir,
      cipher: deps.cipher,
      logger: deps.logger.child('security'),
      config: deps.config,
    }),
  };
}

/** Build the application wiring every route group onto one Hono instance. */
export function createApp(input: RouteDeps): Hono {
  const deps = resolveDeps(input);
  const app = new Hono();

  // 中间件顺序即安全语义，改动前先读 `security.ts` 顶部的说明：
  //   1. 日志（只记录，不拦截）；
  //   2. 安全响应头（挂在 `*` 上，静态资源 / `/sub` / `/healthz` 也覆盖）；
  //   3. JSON charset（既有行为）；
  //   4. HTTP 基本认证（仅「仅动态码」模式 + 已启用时生效）：必须在安全响应头之后
  //      （401 也要带安全头），且先于 originCheck / bodyLimit / requireAuth ——
  //      未认证的请求不进入任何业务逻辑。`/sub`、`/p`、`/r` 豁免（见 http-basic.ts）；
  //   5. CSRF 兜底（只对 `/api/*` 的写方法生效，先于读 body）；
  //   6. 请求体上限：登录 8 KB 先挂，其余 `/api/*` 8 MB 兜底；
  //   7. 登录态校验（放在最后，未认证请求不必读 body）。
  app.use('*', requestLogging(deps.logger));
  app.use('*', securityHeaders(deps.config));
  app.use('*', jsonCharset());
  app.use('*', basicAuth(deps.security, deps.config, { logger: deps.logger.child('basic-auth') }));
  app.use('/api/*', originCheck(deps.config));
  app.use('/api/auth/login', bodyLimit(LOGIN_BODY_LIMIT_BYTES));
  app.use('/api/*', bodyLimit(API_BODY_LIMIT_BYTES));
  app.use('/api/*', requireAuth(deps.security, deps.config));

  app.route(
    '/api/auth',
    createAuthRoutes({
      config: deps.config,
      logger: deps.logger,
      security: deps.security,
      store: deps.store,
    }),
  );
  app.route('/api/security', createSecurityRoutes(deps));
  app.route('/api/subscriptions', createSubscriptionRoutes(deps));
  app.route('/api/catalog', createCatalogRoutes(deps));
  app.route('/api/profiles', createProfileRoutes(deps));
  app.route('/', createPublicRoutes(deps));
  app.route('/', createStaticRoutes({ distDir: deps.config.distDir, logger: deps.logger.child('static') }));

  app.notFound((c) => c.json({ error: 'not_found', detail: `未找到资源: ${redactPath(c.req.path)}` }, 404));

  app.onError((error, c) => {
    const httpError = toHttpError(error);
    const path = redactPath(c.req.path);
    if (httpError.status >= 500) {
      deps.logger.error(`请求处理失败 ${path}`, { error });
    } else {
      deps.logger.debug(`请求被拒绝 ${path}`, { status: httpError.status, code: httpError.code });
    }
    const body: ApiError = { error: httpError.code };
    if (httpError.detail) body.detail = httpError.detail;
    return c.json(body, httpError.status as ContentfulStatusCode);
  });

  return app;
}
