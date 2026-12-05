/**
 * Route dependencies shared by every API module. Built once in `app.ts` so each
 * handler receives the same config, store, catalog and fetcher instances.
 */
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import type { SecurityStore } from '../security/store';
import type { DataStore } from '../store';
import type { SourceCipher } from '../store/crypto';
import type { RuleCatalog, SubFetcher } from '../contracts';
import type { AutoRefreshRunner } from '../services/auto-refresh';

export interface RouteDeps {
  config: AppConfig;
  logger: Logger;
  store: DataStore;
  catalog: RuleCatalog;
  fetcher: SubFetcher;
  cipher: SourceCipher;
  /** Present in the real process only: `/healthz` reports the scheduler state. */
  autoRefresh?: Pick<AutoRefreshRunner, 'status'>;
  /**
   * 安全配置仓库（登录方式 / 口令摘要 / TOTP 设备 / 基本认证）。
   *
   * 生产由 `index.ts` 注入**已经 `init()`** 的实例；留成可选只是为了 `createApp`
   * 在测试与嵌入场景（只关心其它路由）仍能直接构造 —— 缺省时 `createApp` 会建一个
   * 空仓库（`password` 模式、口令回落到环境变量）。
   */
  security?: SecurityStore;
}

/** `createApp` 解析之后的依赖：安全配置仓库一定存在（`RouteDeps.security` 已补齐）。 */
export type AppRouteDeps = RouteDeps & { security: SecurityStore };
