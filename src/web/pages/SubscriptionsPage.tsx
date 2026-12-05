/** SubscriptionsPage: manage airport subscriptions (list, add, update source, refresh, view nodes, delete). */
import { useCallback, useState } from 'react';
import type { SubscriptionView } from '@shared/types';
import { resolveAutoRefresh } from '@shared/subscription';
import { api } from '../lib/api';
import { toErrorMessage } from '../lib/errors';
import { useResource } from '../hooks/useResource';
import { useToast } from '../state/toast';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { LoadingBlock } from '../components/Spinner';
import { ConfirmModal } from '../components/ConfirmModal';
import { IconAlert, IconPlus, IconRefresh, IconSubscriptions } from '../components/Icons';
import { SubscriptionCard } from './subscriptions/SubscriptionCard';
import type { AutoRefreshPatch } from './subscriptions/AutoRefreshControl';
import { AddSubscriptionModal } from './subscriptions/AddSubscriptionModal';
import { UpdateSubscriptionModal } from './subscriptions/UpdateSubscriptionModal';
import { SubscriptionNodesModal } from './subscriptions/SubscriptionNodesModal';

type BusyKind = 'refresh' | 'auto';

/** `id:kind` → in flight; keyed so a finishing refresh cannot re-enable another action. */
type BusyMap = Record<string, true>;

function busyKey(id: string, kind: BusyKind): string {
  return `${id}:${kind}`;
}

export function SubscriptionsPage() {
  const toast = useToast();
  const { data, error, loading, reload, setData } = useResource<SubscriptionView[]>(
    () => api.subscriptions.list(),
    [],
  );

  const [addOpen, setAddOpen] = useState(false);
  const [busy, setBusy] = useState<BusyMap>({});
  /** 正在「更新订阅」的那一条；undefined = 弹窗关闭。 */
  const [updating, setUpdating] = useState<SubscriptionView>();
  /** 正在「查看节点」的那一条；undefined = 弹窗关闭。 */
  const [viewing, setViewing] = useState<SubscriptionView>();
  const [deleting, setDeleting] = useState<SubscriptionView>();
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();

  const markBusy = useCallback((id: string, kind: BusyKind, busyNow: boolean) => {
    setBusy((previous) => {
      const key = busyKey(id, kind);
      if (busyNow) return previous[key] ? previous : { ...previous, [key]: true };
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);

  const isBusy = useCallback((id: string, kind: BusyKind) => busy[busyKey(id, kind)] === true, [busy]);

  const patchLocal = useCallback(
    (next: SubscriptionView) => {
      setData((previous) => previous?.map((item) => (item.id === next.id ? next : item)));
    },
    [setData],
  );

  const handleCreated = useCallback(
    (created: SubscriptionView) => {
      setData((previous) => [...(previous ?? []), created]);
    },
    [setData],
  );

  const handleRefresh = useCallback(
    async (sub: SubscriptionView) => {
      markBusy(sub.id, 'refresh', true);
      try {
        const updated = await api.subscriptions.refresh(sub.id);
        patchLocal(updated);
        if (updated.status === 'error') {
          toast.error(`刷新失败：${updated.lastError ?? '未知原因'}`);
        } else {
          toast.success(`已刷新「${updated.label}」，共 ${updated.proxyCount} 个节点`);
        }
      } catch (cause) {
        toast.error(toErrorMessage(cause));
      } finally {
        markBusy(sub.id, 'refresh', false);
      }
    },
    [markBusy, patchLocal, toast],
  );

  /**
   * 换源成功：弹窗已经弹过成功/失败 toast，这里只同步本地行，并在自动更新被收敛成关闭时
   * 补一句原因（否则用户只会看到开关自己关了）。
   */
  const handleUpdated = useCallback(
    (updated: SubscriptionView) => {
      const before = data?.find((item) => item.id === updated.id);
      patchLocal(updated);
      setUpdating(undefined);
      if (before?.autoRefresh.enabled && !updated.autoRefresh.enabled) {
        toast.info(`「${updated.label}」的新来源没有可抓取的订阅链接，自动更新已关闭`);
      }
    },
    [data, patchLocal, toast],
  );

  // 「进行中」由弹窗自己的 submitting 表达：弹窗盖住了页面，卡片上的按钮不必跟着转圈，
  // 否则看起来像是请求已经在飞。
  const closeUpdate = useCallback(() => {
    setUpdating(undefined);
  }, []);

  const handleAutoRefresh = useCallback(
    async (sub: SubscriptionView, patch: AutoRefreshPatch) => {
      markBusy(sub.id, 'auto', true);
      try {
        const updated = await api.subscriptions.update(sub.id, { autoRefresh: patch });
        patchLocal(updated);
        const auto = resolveAutoRefresh(updated.autoRefresh);
        if (!auto.enabled) {
          toast.info(`已关闭「${updated.label}」自动更新`);
        } else {
          toast.success(`「${updated.label}」每 ${auto.intervalMinutes} 分钟自动更新`);
        }
      } catch (cause) {
        toast.error(toErrorMessage(cause));
      } finally {
        markBusy(sub.id, 'auto', false);
      }
    },
    [markBusy, patchLocal, toast],
  );

  const handleDelete = useCallback(async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(undefined);
    try {
      await api.subscriptions.remove(deleting.id);
      setData((previous) => previous?.filter((item) => item.id !== deleting.id));
      toast.success(`已删除「${deleting.label}」`);
      setDeleting(undefined);
    } catch (cause) {
      setDeleteError(toErrorMessage(cause));
    } finally {
      setDeleteBusy(false);
    }
  }, [deleting, setData, toast]);

  const subscriptions = data ?? [];

  return (
    <div className="page">
      <PageHeader
        title="订阅"
        actions={
          <>
            <Button variant="ghost" onClick={reload} loading={loading && subscriptions.length > 0}>
              <IconRefresh size={14} />
              刷新列表
            </Button>
            <Button variant="primary" onClick={() => setAddOpen(true)}>
              <IconPlus size={14} />
              新增订阅
            </Button>
          </>
        }
      />

      {error ? (
        <div className="alert alert--danger alert--block" role="alert">
          <span className="alert__icon">
            <IconAlert size={16} />
          </span>
          <div>
            <strong>加载订阅失败</strong>
            <p>{error}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={reload}>
            重试
          </Button>
        </div>
      ) : null}

      {loading && data === undefined ? <LoadingBlock message="正在加载订阅…" /> : null}

      {!loading && !error && subscriptions.length === 0 ? (
        <EmptyState
          icon={<IconSubscriptions size={26} />}
          title="还没有订阅"
          action={
            <Button variant="primary" onClick={() => setAddOpen(true)}>
              <IconPlus size={14} />
              新增订阅
            </Button>
          }
        />
      ) : null}

      {subscriptions.length > 0 ? (
        <div className="stack">
          {subscriptions.map((sub) => (
            <SubscriptionCard
              key={sub.id}
              sub={sub}
              refreshing={isBusy(sub.id, 'refresh')}
              autoSaving={isBusy(sub.id, 'auto')}
              onRefresh={() => {
                void handleRefresh(sub);
              }}
              onUpdate={() => {
                setUpdating(sub);
              }}
              onViewNodes={() => {
                setViewing(sub);
              }}
              onAutoRefreshChange={(patch) => {
                void handleAutoRefresh(sub, patch);
              }}
              onDelete={() => {
                setDeleteError(undefined);
                setDeleting(sub);
              }}
            />
          ))}
        </div>
      ) : null}

      <AddSubscriptionModal open={addOpen} onClose={() => setAddOpen(false)} onCreated={handleCreated} />

      <UpdateSubscriptionModal
        open={updating !== undefined}
        sub={updating ? (subscriptions.find((item) => item.id === updating.id) ?? updating) : undefined}
        onClose={closeUpdate}
        onUpdated={handleUpdated}
      />

      <SubscriptionNodesModal
        open={viewing !== undefined}
        sub={viewing ? (subscriptions.find((item) => item.id === viewing.id) ?? viewing) : undefined}
        onClose={() => setViewing(undefined)}
      />

      <ConfirmModal
        open={deleting !== undefined}
        title="删除订阅"
        message={
          <>
            确定删除「<strong>{deleting?.label}</strong>」吗？该订阅的加密来源会一并删除，引用它的配置将失去这部分节点。
          </>
        }
        confirmLabel="删除"
        loading={deleteBusy}
        error={deleteError}
        onConfirm={() => {
          void handleDelete();
        }}
        onClose={() => {
          if (deleteBusy) return;
          setDeleting(undefined);
        }}
      />
    </div>
  );
}
