/**
 * LoginLogTable:「登录记录」面板的展示层。
 *
 * 纯展示（不取数、不管确认弹窗），所以 `react-dom/server` 可以直接渲染出来测；
 * 所有交互都通过回调交给 `LoginLogCard`。用途是核对：表里的 IP 应该就是你自己的
 * 出口 IP —— 出现陌生 IP / 陌生时间，说明面板口令可能已经泄漏给别处了。
 */
import type { LoginHit, LoginLogView, LoginModeKey } from '@shared/types';
import { Badge } from '../../components/Badge';
import { Button } from '../../components/Button';
import { EmptyState } from '../../components/EmptyState';
import { IconAlert, IconRefresh, IconSearch, IconTrash } from '../../components/Icons';
import { LoadingBlock } from '../../components/Spinner';
import { formatDateish } from '../../lib/format';

export interface LoginLogTableProps {
  /** 后端返回的统计 + 访客 + 最近登录；未加载完成时是 undefined。 */
  view?: LoginLogView;
  loading: boolean;
  error?: string;
  /** 清空请求进行中（按钮显示转圈）。 */
  clearing?: boolean;
  onRefresh: () => void;
  /** 请求清空；真正的二次确认由父组件负责。 */
  onClear: () => void;
}

/**
 * 表里的「方式」用短文案：设置页下拉里的「仅动态码（强制 HTTP 基本认证）」当列值太长了，
 * 而这一列只是想一眼看出「有没有用到口令 / 动态码」。
 */
const MODE_LABELS: Record<LoginModeKey, string> = {
  password: '口令',
  'password+totp': '口令 + 动态码',
  totp: '动态码',
};

/** 「客户端 · 系统」：认不出系统时只显示客户端，不补占位符。 */
function clientLabel(hit: LoginHit): string {
  return hit.platform !== undefined ? `${hit.client} · ${hit.platform}` : hit.client;
}

export function LoginLogTable({
  view,
  loading,
  error,
  clearing = false,
  onRefresh,
  onClear,
}: LoginLogTableProps) {
  const isEmpty = view !== undefined && view.stats.total === 0 && view.visitors.length === 0;

  return (
    <div className="stack">
      {error !== undefined ? (
        <div className="alert alert--danger alert--block" role="alert">
          <span className="alert__icon">
            <IconAlert size={16} />
          </span>
          <div>
            <strong>加载登录记录失败</strong>
            <p>{error}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={onRefresh}>
            重试
          </Button>
        </div>
      ) : null}

      {loading ? <LoadingBlock message="正在加载登录记录…" /> : null}

      {!loading && error === undefined && isEmpty ? (
        <EmptyState
          icon={<IconSearch size={22} />}
          size="sm"
          title="还没有登录记录"
        />
      ) : null}

      {!loading && error === undefined && view !== undefined && !isEmpty ? (
        <>
          <div className="stats-line">
            <span>
              共 <strong className="text-strong">{view.stats.total}</strong> 次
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

          {view.stats.modes.length > 0 ? (
            <div className="stats-line">
              <span>登录方式分布</span>
              {view.stats.modes.map((entry) => (
                <span key={entry.mode}>
                  {MODE_LABELS[entry.mode]}{' '}
                  <strong className="text-strong">{entry.count}</strong> 次
                </span>
              ))}
            </div>
          ) : null}

          {view.stats.platforms.length > 0 ? (
            <div className="stats-line">
              <span>系统分布</span>
              {view.stats.platforms.map((entry) => (
                <span key={entry.platform}>
                  {entry.platform} <strong className="text-strong">{entry.count}</strong> 次
                </span>
              ))}
            </div>
          ) : null}

          <section className="drawer__section">
            <h3 className="drawer__section-title">最近登录</h3>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">时间</th>
                    <th scope="col">IP</th>
                    <th scope="col">方式</th>
                    <th scope="col">客户端 · 系统</th>
                    <th scope="col">Accept-Language</th>
                    <th scope="col">Referer</th>
                  </tr>
                </thead>
                <tbody>
                  {view.hits.map((hit) => (
                    <tr key={hit.id}>
                      <td>
                        <span className="mono">{formatDateish(hit.at)}</span>
                        {hit.sessionFp === view.currentSessionFp ? (
                          <>
                            {' '}
                            <Badge tone="accent">本次会话</Badge>
                          </>
                        ) : null}
                      </td>
                      <td className="mono" title={hit.forwardedFor ?? hit.ipSource}>
                        {hit.ip}
                      </td>
                      <td>
                        {MODE_LABELS[hit.mode]}
                        {hit.basicAuthUsed ? (
                          <>
                            {' '}
                            <Badge tone="muted">基本认证</Badge>
                          </>
                        ) : null}
                      </td>
                      <td className="truncate-cell" title={hit.ua ?? '（没有 UA）'}>
                        {clientLabel(hit)}
                      </td>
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
          title={isEmpty ? '当前没有记录可清空' : '清空全部登录记录与访客聚合'}
        >
          <IconTrash size={14} />
          清空记录
        </Button>
      </div>
    </div>
  );
}
