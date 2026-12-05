/**
 * FetchLogModal:「获取记录」的取数外壳 —— 打开时拉 `GET /api/profiles/:id/fetches`，
 * 清空走 `DELETE` 同一个地址（先二次确认）。
 *
 * 只负责请求生命周期与确认弹窗；表格本身是 `FetchLogTable`（纯展示、可 SSR 测试）。
 * 清空之后立刻重新拉一次，让用户看到「回到空态」而不是本地猜一个空数组。
 */
import { useEffect, useState } from 'react';
import type { FetchLogView, ProfileView } from '@shared/types';
import { api } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { useToast } from '../../state/toast';
import { ConfirmModal } from '../../components/ConfirmModal';
import { Modal } from '../../components/Modal';
import { FetchLogTable } from './FetchLogTable';

export interface FetchLogModalProps {
  open: boolean;
  /** 记录所属的分流配置。 */
  profile: ProfileView;
  onClose: () => void;
}

export function FetchLogModal({ open, profile, onClose }: FetchLogModalProps) {
  const toast = useToast();
  const [view, setView] = useState<FetchLogView>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string>();

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    api.profiles.fetches(profile.id).then(
      (next) => {
        if (cancelled) return;
        setView(next);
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
  }, [open, profile.id, attempt]);

  const handleClear = async () => {
    setClearing(true);
    setClearError(undefined);
    try {
      await api.profiles.clearFetches(profile.id);
      setConfirmOpen(false);
      toast.success(`已清空「${profile.name}」的获取记录`);
      setAttempt((value) => value + 1);
    } catch (cause) {
      setClearError(toErrorMessage(cause));
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        title={`获取记录 · ${profile.name}`}
        onClose={onClose}
        size="xl"
        closable={!clearing}
      >
        <FetchLogTable
          view={view}
          loading={loading}
          error={error}
          clearing={clearing}
          onRefresh={() => setAttempt((value) => value + 1)}
          onClear={() => {
            setClearError(undefined);
            setConfirmOpen(true);
          }}
        />
      </Modal>

      <ConfirmModal
        open={confirmOpen}
        title="清空获取记录"
        message={
          <>
            确定清空「<strong>{profile.name}</strong>」的全部拉取记录与访客聚合吗？
            清空后无法恢复，之后的新拉取会重新开始记录。
          </>
        }
        confirmLabel="清空记录"
        loading={clearing}
        error={clearError}
        onConfirm={() => void handleClear()}
        onClose={() => {
          if (clearing) return;
          setConfirmOpen(false);
        }}
      />
    </>
  );
}
