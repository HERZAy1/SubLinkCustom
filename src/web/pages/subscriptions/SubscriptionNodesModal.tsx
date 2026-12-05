/**
 * SubscriptionNodesModal:「查看节点」——把这条订阅从机场拿到的节点原样列出来
 * （`GET /api/subscriptions/:id/nodes`）。
 *
 * 只负责请求生命周期与空态/错误态；表格是共用的 `NodeTable`，和分流配置预览里的
 * 节点列表完全一致。这里不做任何改名、去重或合并——那是生成配置时才发生的事。
 */
import { useEffect, useState } from 'react';
import type { SubscriptionNodesResponse, SubscriptionView } from '@shared/types';
import { api } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { Button } from '../../components/Button';
import { LoadingBlock } from '../../components/Spinner';
import { Modal } from '../../components/Modal';
import { NodeTable } from '../../components/NodeTable';
import { IconAlert } from '../../components/Icons';
import { formatRelative } from '../../lib/format';

export interface SubscriptionNodesModalProps {
  open: boolean;
  /** 要查看节点的订阅；`undefined` 时弹窗不渲染任何内容。 */
  sub: SubscriptionView | undefined;
  onClose: () => void;
}

export function SubscriptionNodesModal({ open, sub, onClose }: SubscriptionNodesModalProps) {
  const [data, setData] = useState<SubscriptionNodesResponse>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  const subId = sub?.id;
  useEffect(() => {
    if (!open || subId === undefined) return undefined;
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    api.subscriptions.nodes(subId).then(
      (next) => {
        if (cancelled) return;
        setData(next);
        setLoading(false);
      },
      (cause: unknown) => {
        if (cancelled) return;
        setError(toErrorMessage(cause));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, subId, attempt]);

  return (
    <Modal open={open} title={sub ? `节点 · ${sub.label}` : '节点'} onClose={onClose} size="xl">
      {loading ? <LoadingBlock message="正在读取节点…" /> : null}

      {error !== undefined ? (
        <div className="alert alert--danger alert--block" role="alert">
          <span className="alert__icon">
            <IconAlert size={16} />
          </span>
          <div>
            <strong>读取节点失败</strong>
            <p>{error}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => setAttempt((value) => value + 1)}>
            重试
          </Button>
        </div>
      ) : null}

      {!loading && error === undefined && data !== undefined ? (
        <div className="stack">
          <div className="stats-line">
            <span>
              节点 <strong className="text-strong">{data.nodes.length}</strong>
            </span>
            {data.fetchedAt !== undefined ? <span>抓取于 {formatRelative(data.fetchedAt)}</span> : null}
          </div>
          <NodeTable
            nodes={data.nodes}
            noun="节点"
            emptyText={
              data.fetchedAt === undefined ? '还没有抓取过，先点「刷新」。' : '这次抓取没有解析出节点。'
            }
          />
        </div>
      ) : null}
    </Modal>
  );
}
