/**
 * RuleSyncPane: 设置页「规则同步」——统计格、上次同步明细与未同步警告。
 *
 * 只读规则目录（`GET /api/catalog`）；「重新读取」按钮重读的就是这一份数据，
 * 页头「刷新状态」也只会重读它。
 */
import { useEffect, useMemo } from 'react';
import type { CatalogResponse } from '@shared/types';
import { api } from '../../lib/api';
import { useResource } from '../../hooks/useResource';
import { formatDateTime, formatDuration, formatRelative, parseDateish } from '../../lib/format';
import { Card } from '../../components/Card';
import { Button } from '../../components/Button';

export interface RuleSyncPaneProps {
  /** 设置页「刷新状态」每按一次加一：这里跟着重新读一遍规则目录。 */
  reloadSignal?: number;
}

export function RuleSyncPane({ reloadSignal = 0 }: RuleSyncPaneProps) {
  const catalogRes = useResource<CatalogResponse>(() => api.catalog.list(), []);
  const sets = catalogRes.data?.sets ?? [];
  const lastSync = catalogRes.data?.lastSync;
  // mrs rulesets have no entry count; use fetchedAt as the "has payload" signal.
  const syncedCount = useMemo(() => sets.filter((item) => item.fetchedAt !== undefined).length, [sets]);
  const lastSyncMs = lastSync
    ? new Date(lastSync.finishedAt).getTime() - new Date(lastSync.startedAt).getTime()
    : undefined;

  useEffect(() => {
    if (reloadSignal > 0) catalogRes.reload();
  }, [reloadSignal, catalogRes.reload]);

  return (
    <Card
      title="规则同步"
      actions={
        <Button variant="ghost" size="sm" onClick={catalogRes.reload} loading={catalogRes.loading}>
          重新读取
        </Button>
      }
    >
      <div className="stat-grid">
        <div className="stat">
          <span className="stat__label">规则集</span>
          <span className="stat__value">{sets.length}</span>
        </div>
        <div className="stat">
          <span className="stat__label">已同步</span>
          <span className="stat__value">{syncedCount}</span>
        </div>
        <div className="stat">
          <span className="stat__label">未同步</span>
          <span className={sets.length - syncedCount > 0 ? 'stat__value text-warn' : 'stat__value'}>
            {sets.length - syncedCount}
          </span>
        </div>
        <div className="stat">
          <span className="stat__label">上次同步</span>
          <span className="stat__value stat__value--sm">
            {lastSync ? formatRelative(lastSync.finishedAt) : '从未同步'}
          </span>
        </div>
      </div>

      {lastSync ? (
        <div className="kv">
          <div className="kv__row">
            <span className="kv__key">完成时间</span>
            <span className="kv__value mono">{formatDateTime(parseDateish(lastSync.finishedAt))}</span>
          </div>
          <div className="kv__row">
            <span className="kv__key">结果</span>
            <span className="kv__value mono">
              更新 {lastSync.updated} · 未变化 {lastSync.unchanged} · 失败 {lastSync.failed}
            </span>
          </div>
          <div className="kv__row">
            <span className="kv__key">耗时</span>
            <span className="kv__value mono">{lastSyncMs !== undefined ? formatDuration(lastSyncMs) : '—'}</span>
          </div>
        </div>
      ) : (
        <p className="alert alert--warn">
          还没有同步记录：请到「规则库」页点「全量同步」，否则生成的配置里规则集会取不到内容。
        </p>
      )}
    </Card>
  );
}
