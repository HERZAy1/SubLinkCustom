/**
 * FetchLogTable:「获取记录」面板的展示层。
 *
 * 纯展示（不取数、不管确认弹窗），所以 `react-dom/server` 可以直接渲染出来测；
 * 所有交互都通过回调交给 `FetchLogModal`。用途是核对：表里的 IP 应该等于你自己
 * 客户端的出口 IP —— 出现陌生 IP 就说明这条订阅链接被分享或泄漏了。
 */
import type { FetchLogView, FetchResult } from '@shared/types';
import { Badge } from '../../components/Badge';
import { Button } from '../../components/Button';
import { EmptyState } from '../../components/EmptyState';
import { IconAlert, IconRefresh, IconSearch, IconTrash } from '../../components/Icons';
import { LoadingBlock } from '../../components/Spinner';
import { formatBytes, formatDateish, formatDuration } from '../../lib/format';

export interface FetchLogTableProps {
  /** 后端返回的统计 + 访客 + 最近拉取；未加载完成时是 undefined。 */
  view?: FetchLogView;
  loading: boolean;
  error?: string;
  /** 清空请求进行中（按钮显示转圈）。 */
  clearing?: boolean;
  onRefresh: () => void;
  /** 请求清空；真正的二次确认由父组件负责。 */
  onClear: () => void;
}

/** 结果列文案：200 是真交付了 YAML，304 是客户端手里已是最新。 */
function resultLabel(result: FetchResult): string {
  return result === 'ok' ? '200 交付' : '304 未变更';
}

export function FetchLogTable({
  view,
  loading,
  error,
  clearing = false,
  onRefresh,
  onClear,
}: FetchLogTableProps) {
  const isEmpty = view !== undefined && view.stats.total === 0 && view.visitors.length === 0;

  return (
    <div className="stack">
      {error !== undefined ? (
        <div className="alert alert--danger alert--block" role="alert">
          <span className="alert__icon">
            <IconAlert size={16} />
          </span>
          <div>
            <strong>加载获取记录失败</strong>
            <p>{error}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={onRefresh}>
            重试
          </Button>
        </div>
      ) : null}

      {loading ? <LoadingBlock message="正在加载获取记录…" /> : null}

      {!loading && error === undefined && isEmpty ? (
        <EmptyState
          icon={<IconSearch size={22} />}
          size="sm"
          title="还没有拉取记录"
        />
      ) : null}

      {!loading && error === undefined && view !== undefined && !isEmpty ? (
        <>
          <div className="stats-line">
            <span>
              成功拉取 <strong className="text-strong">{view.stats.total}</strong> 次
            </span>
            <span>
              独立 IP <strong className="text-strong">{view.stats.uniqueIps}</strong> 个
            </span>
            <span>
              访客 <strong className="text-strong">{view.stats.visitors}</strong> 位
            </span>
            <span>
              最近 24 小时 <strong className="text-strong">{view.stats.last24h}</strong> 次
            </span>
            <span>
              最近一次 <strong className="text-strong">{formatDateish(view.stats.lastAt)}</strong>
            </span>
          </div>

          {view.stats.browserHits > 0 ? (
            <p className="alert alert--warn">
              <span className="alert__icon">
                <IconAlert size={14} />
              </span>
              <span>
                有 <strong>{view.stats.browserHits}</strong> 次是浏览器打开的，注意链接是否被分享
                （如果你确实用浏览器点开过，可以忽略这条）。
              </span>
            </p>
          ) : null}

          <section className="drawer__section">
            <h3 className="drawer__section-title">访客（按最近一次拉取排序）</h3>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">IP</th>
                    <th scope="col">客户端</th>
                    <th scope="col">UA 摘要</th>
                    <th scope="col">首次</th>
                    <th scope="col">最近</th>
                    <th scope="col">次数</th>
                  </tr>
                </thead>
                <tbody>
                  {view.visitors.map((visitor) => (
                    <tr key={`${visitor.ip}|${visitor.client}|${visitor.ua ?? ''}`}>
                      <td className="mono">{visitor.ip}</td>
                      <td>
                        {visitor.client}
                        {visitor.browser ? (
                          <>
                            {' '}
                            <Badge tone="warn">浏览器</Badge>
                          </>
                        ) : null}
                      </td>
                      <td className="truncate-cell" title={visitor.ua ?? '（没有 UA）'}>
                        {visitor.ua ?? '—'}
                      </td>
                      <td>{formatDateish(visitor.firstAt)}</td>
                      <td>{formatDateish(visitor.lastAt)}</td>
                      <td className="mono">{visitor.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="drawer__section">
            <h3 className="drawer__section-title">最近拉取</h3>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">时间</th>
                    <th scope="col">IP</th>
                    <th scope="col">客户端</th>
                    <th scope="col">结果</th>
                    <th scope="col">耗时</th>
                    <th scope="col">大小</th>
                    <th scope="col">Accept-Language</th>
                    <th scope="col">Referer</th>
                  </tr>
                </thead>
                <tbody>
                  {view.hits.map((hit) => (
                    <tr key={hit.id}>
                      <td className="mono">{formatDateish(hit.at)}</td>
                      <td className="mono">{hit.ip}</td>
                      <td>
                        {hit.client}
                        {hit.withSession ? (
                          <>
                            {' '}
                            <Badge tone="muted">登录态</Badge>
                          </>
                        ) : null}
                      </td>
                      <td>
                        <Badge tone={hit.result === 'ok' ? 'ok' : 'muted'}>
                          {resultLabel(hit.result)}
                        </Badge>
                      </td>
                      <td className="mono">{formatDuration(hit.durationMs)}</td>
                      <td className="mono">{formatBytes(hit.bytes)}</td>
                      <td className="truncate-cell" title={hit.acceptLanguage ?? ''}>
                        {hit.acceptLanguage ?? '—'}
                      </td>
                      <td className="truncate-cell" title={hit.referer ?? ''}>
                        {hit.referer ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {view.stats.total > view.hits.length ? (
              <p className="field__hint">
                仅显示最近 {view.hits.length} 条，保留窗口内共 {view.stats.total} 条。
              </p>
            ) : null}
          </section>
        </>
      ) : null}

      <div className="form__actions">
        <Button variant="ghost" size="sm" onClick={onRefresh} disabled={loading}>
          <IconRefresh size={14} />
          刷新
        </Button>
        <Button
          variant="danger-ghost"
          size="sm"
          onClick={onClear}
          loading={clearing}
          disabled={loading || isEmpty}
          title={isEmpty ? '当前没有记录可清空' : '清空这个配置的拉取记录与访客聚合'}
        >
          <IconTrash size={14} />
          清空记录
        </Button>
      </div>
    </div>
  );
}
