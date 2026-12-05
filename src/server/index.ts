/**
 * Process entry point: load config, open the store and catalog, serve HTTP, run the
 * catalog sync on start and on an interval, and shut down gracefully on signals.
 */
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { createCatalog } from './catalog/index';
import { loadConfig, type AppConfig } from './config';
import type { RuleCatalog } from './contracts';
import { createFetcher } from './fetch';
import { createLogger, type Logger } from './logger';
import { createSecurityStore } from './security/store';
import { createAutoRefreshRunner } from './services/auto-refresh';
import { createStore } from './store';
import { SourceCipher } from './store/crypto';

const SHUTDOWN_GRACE_MS = 5000;

interface Resources {
  config: AppConfig;
  logger: Logger;
  close(): void;
  runCatalogSync(reason: string): Promise<void>;
}

/** Wire config → store → catalog → app → server. */
async function bootstrap(): Promise<Resources> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, 'server');
  if (config.secretGenerated) {
    logger.warn('APP_SECRET 未设置，已生成临时密钥；重启后已加密的订阅源将无法解密，请固定 APP_SECRET');
  }
  if (config.publicBaseUrl) logger.info('使用 PUBLIC_BASE_URL', { baseUrl: config.publicBaseUrl });
  if (config.publicMode) {
    logger.info('公网模式已启用', { reason: config.publicModeReason, cookie: config.cookieName });
  } else if (config.publicBaseUrl?.startsWith('http://')) {
    logger.warn(
      'PUBLIC_BASE_URL 是明文 http：会话 cookie 加不上 Secure，登录口令会以明文过网；' +
        '对公网开放请改用 https 地址（https 会自动进入公网模式）',
    );
  }

  const cipher = new SourceCipher(config.secret);
  const fetcher = createFetcher({
    logger: logger.child('fetch'),
    allowFakeIp: config.ssrfAllowFakeIp,
  });
  const store = createStore({
    dataDir: config.dataDir,
    cipher,
    logger,
    fetchLogMax: config.fetchLogMax,
    fetchLogVisitorsMax: config.fetchLogVisitorsMax,
    loginLogMax: config.loginLogMax,
    loginLogVisitorsMax: config.loginLogVisitorsMax,
  });
  await store.init();

  // 安全配置（三态登录 / TOTP 设备 / 基本认证）：登录校验与会话密钥都依赖它，
  // 必须在开监听之前 init 完成（否则登录会用空状态）。
  const security = createSecurityStore({
    dataDir: config.dataDir,
    cipher,
    // 仓库内部会再挂一层 `security` scope，这里传根 logger，避免出现 `security:security`。
    logger,
    config,
  });
  await security.init();

  // 配置文件被手工改过时的最后一道保险：`totp` 模式却没开基本认证 = 既没有口令
  // 也没有基本认证，等于把一个 6 位码直接挂在公网上。强制降级并大声报警。
  if (security.state().loginMode === 'totp' && security.state().basicAuth?.enabled !== true) {
    logger.warn(
      '登录方式为「仅动态码」但 HTTP 基本认证未开启（配置文件可能被手工修改），' +
        '已强制降级为「仅口令」；请在设置页配好基本认证后再切换回来',
    );
    await security.setLoginMode('password');
  }
  logger.info('安全配置已就绪', {
    loginMode: security.state().loginMode,
    devices: security.state().devices.length,
    basicAuth: security.state().basicAuth?.enabled === true,
  });

  // Rule payloads are much larger than airport subscriptions (loyalsoldier/reject is
  // ~5.8 MB), so the catalog gets its own fetcher with a 20 MB ceiling.
  const catalogFetcher = createFetcher({
    logger: logger.child('fetch.catalog'),
    maxBytes: 20 * 1024 * 1024,
    allowFakeIp: config.ssrfAllowFakeIp,
  });

  const catalog: RuleCatalog = createCatalog({
    dataDir: config.dataDir,
    manifestPath: config.manifestPath,
    fetcher: catalogFetcher,
  });
  try {
    await catalog.init();
    logger.info('规则目录已加载', { sets: catalog.list().length, ready: catalog.ready().length });
  } catch (error) {
    // The app must still boot (and be able to sync later) when the manifest is missing.
    logger.warn('规则目录初始化失败，将以空目录启动', { error, manifestPath: config.manifestPath });
  }

  // Per-subscription auto refresh; the switch defaults to off, so this is a no-op
  // until the user turns it on for a subscription.
  const autoRefresh = createAutoRefreshRunner(
    { config, logger, store, catalog, fetcher, cipher },
    { logger: logger.child('auto-refresh') },
  );
  autoRefresh.start();

  const app = createApp({ config, logger, store, catalog, fetcher, cipher, autoRefresh, security });

  const runCatalogSync = async (reason: string): Promise<void> => {
    const startedAt = performance.now();
    try {
      logger.info('开始同步规则目录', { reason });
      const report = await catalog.sync();
      logger.info('规则目录同步完成', {
        reason,
        total: report.total,
        updated: report.updated,
        unchanged: report.unchanged,
        failed: report.failed,
        ms: Math.round(performance.now() - startedAt),
      });
    } catch (error) {
      logger.error('规则目录同步失败', { reason, error });
    }
  };

  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    logger.info('HTTP 服务已启动', { url: `http://${config.host}:${info.port}` });
  });

  const timer = setInterval(
    () => {
      void runCatalogSync('interval');
    },
    config.syncIntervalHours * 60 * 60 * 1000,
  );
  timer.unref();

  if (config.syncOnStart) {
    // Never block the listener on the first sync.
    setTimeout(() => {
      void runCatalogSync('startup');
    }, 0).unref();
  }

  return {
    config,
    logger,
    close(): void {
      autoRefresh.stop();
      clearInterval(timer);
      server.close();
    },
    runCatalogSync,
  };
}

async function main(): Promise<void> {
  const resources = await bootstrap();
  const { logger } = resources;
  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('收到退出信号，正在关闭服务', { signal });
    try {
      resources.close();
    } catch (error) {
      logger.error('关闭服务时出错', { error });
    }
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('unhandledRejection', (reason) => {
    logger.error('未处理的 Promise 拒绝', { reason });
  });
}

main().catch((error: unknown) => {
  createLogger('error', 'server').error('启动失败', { error });
  process.exit(1);
});
