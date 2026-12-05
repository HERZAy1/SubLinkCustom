/**
 * Store factory: one JSON file per aggregate, all writes serialized per file.
 */
import path from 'node:path';
import { FETCH_LOG_LIMITS, LOGIN_LOG_LIMITS } from '../../shared/constants';
import type { Logger } from '../logger';
import type {
  FetchLogRepository,
  LoginLogRepository,
  SubscriptionRepository,
  ProfileRepository,
} from '../contracts';
import { SourceCipher } from './crypto';
import { FetchLogStore } from './fetch-log';
import { LoginLogStore } from './login-log';
import { ProfileStore } from './profiles';
import { SubscriptionStore } from './subscriptions';

export interface DataStore {
  subscriptions: SubscriptionRepository;
  profiles: ProfileRepository;
  /** 「获取记录」：成功拉取 `/sub/:token` 的审计流水（容量上限来自配置）。 */
  fetchLog: FetchLogRepository;
  /** 「登录记录」：成功登录的审计流水（容量上限来自配置）。 */
  loginLog: LoginLogRepository;
  init(): Promise<void>;
}

export interface StoreOptions {
  dataDir: string;
  cipher: SourceCipher;
  logger: Logger;
  /** `FETCH_LOG_MAX`：原始记录保留条数（缺省用 `FETCH_LOG_LIMITS.max`）。 */
  fetchLogMax?: number;
  /** `FETCH_LOG_VISITORS_MAX`：访客聚合保留条数。 */
  fetchLogVisitorsMax?: number;
  /** `LOGIN_LOG_MAX`：登录记录保留条数（缺省用 `LOGIN_LOG_LIMITS.max`）。 */
  loginLogMax?: number;
  /** `LOGIN_LOG_VISITORS_MAX`：登录访客聚合保留条数。 */
  loginLogVisitorsMax?: number;
}

export function createStore(opts: StoreOptions): DataStore {
  const logger = opts.logger.child('store');
  const subscriptionStore = SubscriptionStore.create({
    filePath: path.join(opts.dataDir, 'subscriptions.json'),
    logger,
  });
  const profileStore = ProfileStore.create({
    filePath: path.join(opts.dataDir, 'profiles.json'),
    logger,
  });
  const fetchLogStore = FetchLogStore.create({
    filePath: path.join(opts.dataDir, 'fetch-log.json'),
    logger,
    maxHits: opts.fetchLogMax ?? FETCH_LOG_LIMITS.max,
    maxVisitors: opts.fetchLogVisitorsMax ?? FETCH_LOG_LIMITS.visitorsMax,
  });
  const loginLogStore = LoginLogStore.create({
    filePath: path.join(opts.dataDir, 'login-log.json'),
    logger,
    maxHits: opts.loginLogMax ?? LOGIN_LOG_LIMITS.max,
    maxVisitors: opts.loginLogVisitorsMax ?? LOGIN_LOG_LIMITS.visitorsMax,
  });

  return {
    subscriptions: subscriptionStore,
    profiles: profileStore,
    fetchLog: fetchLogStore,
    loginLog: loginLogStore,
    async init(): Promise<void> {
      await subscriptionStore.init();
      await profileStore.init();
      await fetchLogStore.init();
      await loginLogStore.init();
      logger.info('数据已加载', {
        subscriptions: subscriptionStore.all().length,
        profiles: profileStore.all().length,
      });
    },
  };
}

export { SourceCipher } from './crypto';
export type { SubscriptionStore } from './subscriptions';
export type { ProfileStore } from './profiles';
export type { FetchLogStore } from './fetch-log';
export type { LoginLogStore } from './login-log';
