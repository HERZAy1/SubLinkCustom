/**
 * Auto-refresh scheduler: one in-process timer, no cron entries.
 *
 * Every tick re-reads the store and refreshes the subscriptions whose interval has
 * elapsed. The attempt timestamp is written *before* the fetch, so an airport outage
 * (or a crash mid-fetch) cannot turn into a request loop: the next try only happens
 * one interval later.
 */
import {
  canAutoRefresh,
  isAutoRefreshDue,
  resolveAutoRefresh,
} from '../../shared/subscription';
import type { Logger } from '../logger';
import type { RouteDeps } from '../routes/deps';
import { redactText } from '../util/urls';
import { isRefreshing, refreshAndPersist } from './refresh';

/** Scan cadence: intervals are minute-granular, so 30 s is plenty. */
export const AUTO_REFRESH_TICK_MS = 30_000;

export interface AutoRefreshReport {
  startedAt: string;
  /** Subscriptions with the switch on. */
  tracked: number;
  /** Subscriptions whose interval had elapsed. */
  due: number;
  refreshed: number;
  failed: number;
  /** Tracked, but not refreshed this pass (disabled, pasted source, not due, in flight). */
  skipped: number;
}

export interface AutoRefreshStatus {
  /** A pass is running right now. */
  ticking: boolean;
  /** The interval timer is armed. */
  timer: boolean;
  /** Subscriptions with the switch on, as counted by the last pass (updates every tick). */
  tracked: number;
  /** Lifetime counters since the process started. */
  refreshed: number;
  failed: number;
  lastTickAt?: string;
  lastRefreshAt?: string;
}

export interface AutoRefreshRunner {
  /** One scheduling pass; `now` is injectable so tests can move the clock. */
  runOnce(now?: number): Promise<AutoRefreshReport>;
  status(): AutoRefreshStatus;
  /** Arm the timer (idempotent). */
  start(): void;
  /** Disarm the timer; a refresh already in flight finishes. */
  stop(): void;
}

export interface AutoRefreshOptions {
  tickMs?: number;
  logger?: Logger;
}

export function createAutoRefreshRunner(
  deps: RouteDeps,
  options: AutoRefreshOptions = {},
): AutoRefreshRunner {
  const logger = options.logger ?? deps.logger.child('auto-refresh');
  const tickMs = options.tickMs ?? AUTO_REFRESH_TICK_MS;
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: Promise<AutoRefreshReport> | undefined;
  const stats = {
    tracked: 0,
    refreshed: 0,
    failed: 0,
    lastTickAt: undefined as string | undefined,
    lastRefreshAt: undefined as string | undefined,
  };

  async function pass(now: number): Promise<AutoRefreshReport> {
    const report: AutoRefreshReport = {
      startedAt: new Date(now).toISOString(),
      tracked: 0,
      due: 0,
      refreshed: 0,
      failed: 0,
      skipped: 0,
    };
    for (const row of deps.store.subscriptions.all()) {
      const auto = resolveAutoRefresh(row.autoRefresh);
      if (!auto.enabled) continue;
      report.tracked += 1;
      if (!canAutoRefresh(row) || !isAutoRefreshDue(row, auto.intervalMinutes, now)) {
        report.skipped += 1;
        continue;
      }
      if (isRefreshing(row.id)) {
        report.skipped += 1;
        continue;
      }

      try {
        // Stamp the attempt first: a failing airport must not be retried every tick.
        // The mutator re-reads the row, so the decision is re-checked against the
        // newest state (a PATCH may have disabled the switch during this pass) and a
        // row deleted after the scan is not recreated.
        const stamp = new Date(now).toISOString();
        const attempt = await deps.store.subscriptions.patch(row.id, (current) => {
          const latest = resolveAutoRefresh(current.autoRefresh);
          if (
            !latest.enabled ||
            !canAutoRefresh(current) ||
            !isAutoRefreshDue(current, latest.intervalMinutes, now)
          ) {
            return current;
          }
          return { ...current, lastAutoRefreshAt: stamp };
        });
        if (!attempt || attempt.lastAutoRefreshAt !== stamp) {
          // Deleted, or changed to "not due / not allowed" since the scan.
          report.skipped += 1;
          continue;
        }

        report.due += 1;
        const result = await refreshAndPersist(deps, attempt);
        if (result === undefined) {
          // Deleted while the airport was being fetched.
          report.due -= 1;
          report.skipped += 1;
          logger.debug('订阅已删除，跳过自动更新结果', { id: row.id });
        } else if (result.status === 'ok') {
          report.refreshed += 1;
          stats.refreshed += 1;
          stats.lastRefreshAt = new Date().toISOString();
          logger.info('自动更新订阅', {
            id: attempt.id,
            label: attempt.label,
            nodes: result.proxyCount,
            intervalMinutes: auto.intervalMinutes,
          });
        } else {
          report.failed += 1;
          stats.failed += 1;
          logger.warn('自动更新订阅失败', {
            id: attempt.id,
            label: attempt.label,
            error: result.lastError ?? '未知原因',
          });
        }
      } catch (error) {
        // A storage failure must not abort the remaining subscriptions of this pass.
        report.failed += 1;
        stats.failed += 1;
        logger.error('自动更新订阅异常', {
          id: row.id,
          label: row.label,
          error: redactText(error instanceof Error ? error.message : String(error)),
        });
      }
    }
    stats.tracked = report.tracked;
    stats.lastTickAt = new Date().toISOString();
    if (report.due > 0) {
      logger.debug('自动更新巡检完成', {
        tracked: report.tracked,
        due: report.due,
        refreshed: report.refreshed,
        failed: report.failed,
        skipped: report.skipped,
      });
    }
    return report;
  }

  function runOnce(now: number = Date.now()): Promise<AutoRefreshReport> {
    // A slow pass keeps running; a second tick rides along instead of stacking fetches.
    if (active) return active;
    const task = pass(now).finally(() => {
      active = undefined;
    });
    active = task;
    return task;
  }

  return {
    runOnce,
    status(): AutoRefreshStatus {
      return {
        ticking: active !== undefined,
        timer: timer !== undefined,
        ...stats,
      };
    },
    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        void runOnce().catch((error: unknown) => {
          logger.error('自动更新巡检异常', { error });
        });
      }, tickMs);
      timer.unref();
      logger.info('自动更新调度已启动', { tickMs });
    },
    stop(): void {
      if (!timer) return;
      clearInterval(timer);
      timer = undefined;
      // A refresh already in flight is not awaited: its attempt stamp is persisted
      // before the fetch, so shutting down mid-fetch cannot cause a retry loop.
      logger.info('自动更新调度已停止');
    },
  };
}
