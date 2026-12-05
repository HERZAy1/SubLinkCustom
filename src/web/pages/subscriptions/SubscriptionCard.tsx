/** SubscriptionCard: one airport subscription with traffic, expiry, protocol mix and row actions. */
import type { SubscriptionUserInfo, SubscriptionView } from '@shared/types';
import { expiryState, resolveAutoRefresh } from '@shared/subscription';
import { Badge } from '../../components/Badge';
import { Button } from '../../components/Button';
import { ProgressBar } from '../../components/ProgressBar';
import { IconRefresh, IconTrash, IconUpload } from '../../components/Icons';
import { cx } from '../../lib/cx';
import {
  formatBytes,
  formatDateish,
  formatRelative,
  formatUnixDay,
  formatUnixDayUtc,
  formatUpcoming,
} from '../../lib/format';
import { FORMAT_LABELS, STATUS_LABELS, STATUS_TONES, protocolLabel } from '../../lib/labels';
import type { ProgressTone } from '../../components/ProgressBar';
import { useNow } from '../../hooks/useNow';
import { AutoRefreshControl, type AutoRefreshPatch } from './AutoRefreshControl';

const DAY_MS = 86_400_000;
/** Shown wherever a pasted payload makes auto refresh impossible. */
export const PASTE_NO_AUTO_REFRESH = '粘贴内容无法自动更新';

export interface SubscriptionCardProps {
  sub: SubscriptionView;
  refreshing: boolean;
  autoSaving: boolean;
  onRefresh: () => void;
  /** 更新订阅：换掉这条订阅的来源（上传 YAML / 粘贴内容 / 换链接）。 */
  onUpdate: () => void;
  /** 查看节点：把这条订阅从机场拿到的节点原样列出来。 */
  onViewNodes: () => void;
  onAutoRefreshChange: (patch: AutoRefreshPatch) => void;
  onDelete: () => void;
}

interface ExpiryView {
  text: string;
  level: 'normal' | 'warn' | 'danger';
  /** Tooltip, used to explain why a sentinel date is shown as 不限时. */
  title?: string;
}

function expiryView(userinfo: SubscriptionUserInfo | undefined): ExpiryView {
  const state = expiryState(userinfo?.expire);
  if (state === 'missing') return { text: '机场未提供', level: 'normal' };
  if (state === 'unlimited') {
    // Panels send 0 / 1 / 1970-01-01 (and sometimes 2099) for "no deadline". UTC so the
    // tooltip reads 1970-01-01 in every timezone.
    const sentinel = formatUnixDayUtc(userinfo?.expire);
    return {
      text: '不限时',
      level: 'normal',
      title: `机场返回的到期时间是 ${sentinel}，视为不限时`,
    };
  }

  const expireMs = (userinfo?.expire ?? 0) * 1000;
  const day = formatUnixDay(userinfo?.expire);
  const now = Date.now();
  if (expireMs <= now) {
    // Comparing timestamps (not rounded days) keeps "2 hours ago" from reading 今天到期.
    const overdueDays = Math.floor((now - expireMs) / DAY_MS);
    return {
      text: overdueDays >= 1 ? `${day} · 已过期 ${overdueDays} 天` : `${day} · 已过期`,
      level: 'danger',
    };
  }
  const days = Math.ceil((expireMs - now) / DAY_MS);
  if (days < 7) return { text: `${day} · 剩余 ${days} 天`, level: 'danger' };
  if (days < 30) return { text: `${day} · 剩余 ${days} 天`, level: 'warn' };
  return { text: `${day} · 剩余 ${days} 天`, level: 'normal' };
}

/** Hint under the auto-refresh switch: why it cannot run, or when it runs next. */
function autoRefreshHint(sub: SubscriptionView, nowMs: number): string {
  if (sub.sourceKind !== 'url') return PASTE_NO_AUTO_REFRESH;
  const auto = resolveAutoRefresh(sub.autoRefresh);
  if (!auto.enabled) return '仅手动刷新';
  const next = sub.nextRefreshAt ? Date.parse(sub.nextRefreshAt) : Number.NaN;
  if (!Number.isFinite(next)) return '等待调度';
  if (next <= nowMs) return '即将自动更新';
  return `下次 ${formatUpcoming(next, new Date(nowMs))}`;
}

function trafficTone(used: number, total: number): ProgressTone {
  if (total <= 0) return 'accent';
  const ratio = used / total;
  if (ratio >= 0.95) return 'danger';
  if (ratio >= 0.8) return 'warn';
  return 'ok';
}

export function SubscriptionCard({
  sub,
  refreshing,
  autoSaving,
  onRefresh,
  onUpdate,
  onViewNodes,
  onAutoRefreshChange,
  onDelete,
}: SubscriptionCardProps) {
  const used = (sub.userinfo?.upload ?? 0) + (sub.userinfo?.download ?? 0);
  const total = sub.userinfo?.total ?? 0;
  const hasTraffic = sub.userinfo !== undefined && (used > 0 || total > 0);
  const expiry = expiryView(sub.userinfo);
  const auto = resolveAutoRefresh(sub.autoRefresh);
  // A coarse local clock keeps 「下次 …」 honest without polling the backend.
  const now = useNow();
  const fetchTitle = [
    `上次抓取：${formatDateish(sub.lastFetchAt)}`,
    sub.lastAutoRefreshAt !== undefined
      ? `上次自动更新：${formatDateish(sub.lastAutoRefreshAt)}`
      : undefined,
  ]
    .filter((line): line is string => line !== undefined)
    .join('\n');

  const protocolChips = Object.entries(sub.protocols ?? {})
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([key, count]) => ({ key, label: protocolLabel(key), count: count ?? 0 }));

  return (
    <section className="card sub-card" aria-label={`订阅 ${sub.label}`}>
      <header className="sub-card__top">
        <h2 className="sub-card__label">{sub.label}</h2>
        <Badge tone={STATUS_TONES[sub.status]} dot title={sub.lastError ?? undefined}>
          {STATUS_LABELS[sub.status]}
        </Badge>
        {sub.format !== undefined ? <Badge tone="muted">{FORMAT_LABELS[sub.format]}</Badge> : null}
        {sub.hasHosts ? (
          <Badge tone="accent">含 hosts 改写</Badge>
        ) : null}
        <div className="sub-card__spacer" />
        <Button variant="secondary" size="sm" onClick={onViewNodes}>
          查看节点
        </Button>
        <Button
          variant="danger-ghost"
          size="sm"
          iconOnly
          onClick={onDelete}
          title="删除订阅"
          aria-label={`删除订阅 ${sub.label}`}
        >
          <IconTrash size={15} />
        </Button>
      </header>

      <p className="sub-card__hint" title={sub.sourceHint}>
        {sub.sourceHint}
      </p>

      <div className="sub-card__meta">
        <div className="meta">
          <span className="meta__label">节点数</span>
          <span className="meta__value">{sub.proxyCount}</span>
        </div>
        <div className="meta">
          <span className="meta__label">流量</span>
          {hasTraffic ? (
            <>
              <span className="meta__value">
                {formatBytes(used)} / {total > 0 ? formatBytes(total) : '不限'}
              </span>
              {total > 0 ? (
                <ProgressBar value={used} max={total} tone={trafficTone(used, total)} label={`${sub.label} 流量使用`} />
              ) : null}
            </>
          ) : (
            <span className="meta__value meta__value--muted">机场未提供</span>
          )}
        </div>
        <div className="meta">
          <span className="meta__label">到期</span>
          <span
            className={cx(
              'meta__value',
              expiry.level === 'danger' && 'text-danger',
              expiry.level === 'warn' && 'text-warn',
            )}
            title={expiry.title}
          >
            {expiry.text}
          </span>
        </div>
        <div className="meta">
          <span className="meta__label">上次抓取</span>
          <span className="meta__value" title={fetchTitle}>
            {sub.lastFetchAt ? formatRelative(sub.lastFetchAt) : '从未抓取'}
          </span>
        </div>
      </div>

      {protocolChips.length > 0 ? (
        <div className="proto-list" aria-label="协议分布">
          {protocolChips.map((chip) => (
            <span className="proto" key={chip.key}>
              {chip.label}
              <span className="proto__count">{chip.count}</span>
            </span>
          ))}
        </div>
      ) : null}

      {sub.lastError ? (
        <p className="alert alert--danger" role="status">
          上次抓取失败：{sub.lastError}
        </p>
      ) : null}

      <footer className="sub-card__actions">
        <Button variant="secondary" size="sm" onClick={onUpdate}>
          <IconUpload size={14} />
          更新
        </Button>
        <Button variant="secondary" size="sm" onClick={onRefresh} loading={refreshing}>
          <IconRefresh size={14} />
          刷新
        </Button>
        <AutoRefreshControl
          subscriptionLabel={sub.label}
          value={auto}
          hint={autoRefreshHint(sub, now)}
          urlSource={sub.sourceKind === 'url'}
          saving={autoSaving}
          onChange={onAutoRefreshChange}
        />
      </footer>
    </section>
  );
}
