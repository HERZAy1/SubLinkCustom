/**
 * ServiceStatusPane: 设置页「服务状态」——`/healthz` 探测结果、界面 / 后端版本、HTTP 状态码
 * 与订阅 / 配置 / 规则集的数量。
 *
 * 只挂本 pane 需要的四个接口：切到别的二级项时它整个卸载，不会顺手把四个接口也拉一遍。
 */
import { useEffect } from 'react';
import type { CatalogResponse, ProfileView, SubscriptionView } from '@shared/types';
import { api, checkHealth } from '../../lib/api';
import type { HealthInfo } from '../../lib/api';
import { useResource } from '../../hooks/useResource';
import { APP_VERSION } from '../../lib/version';
import { Card } from '../../components/Card';
import { Badge } from '../../components/Badge';

export interface ServiceStatusPaneProps {
  /** 设置页「刷新状态」每按一次加一：这里跟着重新读一遍本 pane 的接口。 */
  reloadSignal?: number;
}

export function ServiceStatusPane({ reloadSignal = 0 }: ServiceStatusPaneProps) {
  const healthRes = useResource<HealthInfo>(() => checkHealth(), []);
  const catalogRes = useResource<CatalogResponse>(() => api.catalog.list(), []);
  const subsRes = useResource<SubscriptionView[]>(() => api.subscriptions.list(), []);
  const profilesRes = useResource<ProfileView[]>(() => api.profiles.list(), []);

  const health = healthRes.data;
  const sets = catalogRes.data?.sets ?? [];

  useEffect(() => {
    if (reloadSignal === 0) return;
    healthRes.reload();
    catalogRes.reload();
    subsRes.reload();
    profilesRes.reload();
  }, [reloadSignal, healthRes.reload, catalogRes.reload, subsRes.reload, profilesRes.reload]);

  const healthBadge = !health
    ? { tone: 'muted' as const, label: '检测中…' }
    : !health.reachable
      ? { tone: 'error' as const, label: '无法连接' }
      : health.ok
        ? { tone: 'ok' as const, label: '服务正常' }
        : { tone: 'error' as const, label: `异常（HTTP ${health.status}）` };

  return (
    <Card title="服务状态">
      <div className="kv">
        <div className="kv__row">
          <span className="kv__key">健康状态</span>
          <span className="kv__value">
            <Badge tone={healthBadge.tone} dot={healthBadge.tone !== 'muted'}>
              {healthBadge.label}
            </Badge>
          </span>
        </div>
        <div className="kv__row">
          <span className="kv__key">界面版本</span>
          <span className="kv__value mono">v{APP_VERSION}</span>
        </div>
        <div className="kv__row">
          <span className="kv__key">后端版本</span>
          <span className="kv__value mono">{health?.version ?? '未上报'}</span>
        </div>
        <div className="kv__row">
          <span className="kv__key">HTTP 状态码</span>
          <span className="kv__value mono">{health ? String(health.status) : '—'}</span>
        </div>
        <div className="kv__row">
          <span className="kv__key">订阅 / 配置 / 规则集</span>
          <span className="kv__value mono">
            {subsRes.data?.length ?? 0} / {profilesRes.data?.length ?? 0} / {sets.length}
          </span>
        </div>
      </div>

      {healthRes.error ? (
        <p className="alert alert--danger" role="alert">
          健康检查失败：{healthRes.error}
        </p>
      ) : null}

      {health && health.bodyText ? (
        <details className="details">
          <summary>查看 /healthz 原始响应</summary>
          <pre className="code">{health.bodyText}</pre>
        </details>
      ) : null}
    </Card>
  );
}
