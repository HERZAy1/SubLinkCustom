/**
 * SecuritySection: 设置页「安全配置」的容器。
 *
 * 一个 `GET /api/security` 视图驱动四张卡片（登录方式 / 修改口令 / TOTP 设备 /
 * HTTP 基本认证）。所有写操作都在这里发生，成功后服务端返回的新视图**整体替换**
 * 当前状态——没有本地推导出来的"半新半旧"状态。
 *
 * 第五张卡片「登录记录」自己取数（`GET /api/security/logins`），只在本层挂上去。
 *
 * 卡片组件本身是纯展示的（`view` + 回调），只有这一层会碰 `api.security.*`。
 */
import { useEffect, useState } from 'react';
import { LOGIN_MODE_LABELS } from '@shared/security';
import type {
  LoginMode,
  SecurityView,
  TotpDeviceView,
  UpdateBasicAuthInput,
  UpdatePasswordInput,
} from '@shared/security';
import { api } from '../../lib/api';
import { toErrorMessage } from '../../lib/errors';
import { useResource } from '../../hooks/useResource';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { ConfirmModal } from '../../components/ConfirmModal';
import { useToast } from '../../state/toast';
import { AddTotpDeviceModal } from './AddTotpDeviceModal';
import { BasicAuthCard } from './BasicAuthCard';
import { LoginLogCard } from './LoginLogCard';
import { LoginModeCard } from './LoginModeCard';
import { PasswordCard } from './PasswordCard';
import { TotpDevicesCard } from './TotpDevicesCard';

export interface SecuritySectionProps {
  /** 设置页「刷新状态」每按一次加一：这里跟着重新读一遍安全配置。 */
  reloadSignal?: number;
}

export function SecuritySection({ reloadSignal = 0 }: SecuritySectionProps) {
  const security = useResource<SecurityView>(() => api.security.list(), []);
  const toast = useToast();
  const view = security.data;

  const [switching, setSwitching] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<TotpDeviceView>();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();

  useEffect(() => {
    if (reloadSignal > 0) security.reload();
  }, [reloadSignal, security.reload]);

  const apply = (next: SecurityView) => security.setData(next);

  const handleSelectMode = async (mode: LoginMode) => {
    if (!view || switching || mode === view.loginMode) return;
    setSwitching(true);
    try {
      apply(await api.security.setMode(mode));
      toast.success(`登录方式已切换为「${LOGIN_MODE_LABELS[mode]}」`);
    } catch (cause) {
      toast.error(toErrorMessage(cause));
    } finally {
      setSwitching(false);
    }
  };

  const handlePassword = async (input: UpdatePasswordInput) => {
    await api.security.changePassword(input);
    // 204：口令来源可能从 env 变成 stored，重读一次视图比本地猜要准。
    security.reload();
  };

  const handleBasicAuth = async (input: UpdateBasicAuthInput) => {
    apply(await api.security.setBasicAuth(input));
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    setDeleteError(undefined);
    try {
      apply(await api.security.deleteTotpDevice(pendingDelete.id));
      toast.success(`已删除设备「${pendingDelete.label}」`);
      setPendingDelete(undefined);
    } catch (cause) {
      setDeleteError(toErrorMessage(cause));
    } finally {
      setDeleting(false);
    }
  };

  const closeAdd = () => {
    setAddOpen(false);
    // 建了设备但没确认时它会以「待确认」留在服务端：重读一次列表才不会漏掉。
    security.reload();
  };

  if (!view) {
    return (
      <Card title="安全配置">
        {security.error !== undefined ? (
          <div className="alert alert--danger">
            <div>
              <strong>读取安全配置失败</strong>
              <p>{security.error}</p>
            </div>
            <Button variant="secondary" size="sm" onClick={security.reload}>
              重试
            </Button>
          </div>
        ) : (
          <p className="muted">正在读取安全配置…</p>
        )}
      </Card>
    );
  }

  return (
    <>
      {security.error !== undefined ? (
        <p className="alert alert--danger" role="alert">
          刷新安全配置失败：{security.error}（下面的内容可能已过期）
        </p>
      ) : null}

      <LoginModeCard view={view} busy={switching} onSelect={(mode) => void handleSelectMode(mode)} />

      <PasswordCard view={view} onSubmit={handlePassword} />

      <TotpDevicesCard
        view={view}
        onAdd={() => setAddOpen(true)}
        onDelete={(device) => {
          setDeleteError(undefined);
          setPendingDelete(device);
        }}
      />

      <BasicAuthCard view={view} onSubmit={handleBasicAuth} />

      <LoginLogCard reloadSignal={reloadSignal} />

      <AddTotpDeviceModal
        open={addOpen}
        onClose={closeAdd}
        onCreate={(label) => api.security.createTotpDevice(label)}
        onConfirm={(deviceId, code) => api.security.confirmTotpDevice(deviceId, code)}
        onConfirmed={(next) => {
          apply(next);
          toast.success('设备已启用');
          setAddOpen(false);
        }}
      />

      <ConfirmModal
        open={pendingDelete !== undefined}
        title="删除 TOTP 设备"
        message={
          <>
            删除「{pendingDelete?.label ?? ''}」后，这台验证器就不能再用来登录了。
            如果它是最后一台已确认的设备，请先把登录方式切回「仅口令」。
          </>
        }
        confirmLabel="删除设备"
        loading={deleting}
        error={deleteError}
        onConfirm={() => void handleConfirmDelete()}
        onClose={() => {
          if (deleting) return;
          setPendingDelete(undefined);
          setDeleteError(undefined);
        }}
      />
    </>
  );
}
