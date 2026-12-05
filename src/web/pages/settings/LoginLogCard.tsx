/**
 * LoginLogCard: 设置页「登录记录」的取数外壳 —— 进页面拉一次
 * `GET /api/security/logins`，清空走 `DELETE` 同一个地址（先二次确认）。
 *
 * 只负责请求生命周期、确认弹窗与 toast；表格本身是 `LoginLogTable`（纯展示、可 SSR
 * 测试）。清空之后立刻重新拉一次，让用户看到「回到空态」而不是本地猜一个空数组。
 */
import { useEffect, useState } from 'react';
import type { LoginLogView } from '@shared/types';
import { api } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { useResource } from '../../hooks/useResource';
import { Card } from '../../components/Card';
import { ConfirmModal } from '../../components/ConfirmModal';
import { useToast } from '../../state/toast';
import { LoginLogTable } from './LoginLogTable';

export interface LoginLogCardProps {
  /** 设置页「刷新状态」每按一次加一：这里跟着重新读一遍登录记录。 */
  reloadSignal?: number;
}

export function LoginLogCard({ reloadSignal = 0 }: LoginLogCardProps) {
  const logins = useResource<LoginLogView>(() => api.security.logins(), []);
  const toast = useToast();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string>();

  useEffect(() => {
    if (reloadSignal > 0) logins.reload();
  }, [reloadSignal, logins.reload]);

  const handleClear = async () => {
    setClearing(true);
    setClearError(undefined);
    try {
      await api.security.clearLogins();
      setConfirmOpen(false);
      toast.success('已清空登录记录');
      logins.reload();
    } catch (cause) {
      setClearError(toErrorMessage(cause));
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <Card title="登录记录">
        <LoginLogTable
          view={logins.data}
          loading={logins.loading}
          error={logins.error}
          clearing={clearing}
          onRefresh={logins.reload}
          onClear={() => {
            setClearError(undefined);
            setConfirmOpen(true);
          }}
        />
      </Card>

      <ConfirmModal
        open={confirmOpen}
        title="清空登录记录"
        message={
          <>
            确定清空<strong>全部</strong>登录记录与访客聚合吗？清空后无法恢复，之后的新登录会重新开始记录。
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
