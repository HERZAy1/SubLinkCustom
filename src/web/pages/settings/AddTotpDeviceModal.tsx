/**
 * AddTotpDeviceModal: 添加 TOTP 设备的两步弹窗。
 *
 *   ① 输入设备名称 → `POST /api/security/totp/devices`，服务端返回 Base32 密钥与
 *      `otpauth://` 链接（**只在这一次返回**）；
 *   ② 显示密钥（按 4 位分组，方便手动录入）与 otpauth 链接，输入验证器里的 6 位码
 *      → `POST /api/security/totp/devices/:id/confirm`。
 *
 * 服务端不生成二维码图片（项目没有二维码库），所以这里只给文本：密钥 + 链接，
 * 所有主流验证器都能手动录入。确认成功才关闭弹窗；关掉但没确认的设备会留在列表里
 * 当「待确认」，由父组件重新拉取视图。
 */
import { useEffect, useId, useState } from 'react';
import type { CreateTotpDeviceResponse, SecurityView } from '@shared/security';
import { ApiError, toErrorMessage } from '../../lib/errors';
import { formatTotpSecret, isCompleteTotpCode, sanitizeTotpCode } from '../../lib/security';
import { Button } from '../../components/Button';
import { CopyField } from '../../components/CopyField';
import { Input } from '../../components/Input';
import { Modal } from '../../components/Modal';

export interface AddTotpDeviceModalProps {
  open: boolean;
  onClose: () => void;
  onCreate: (label: string) => Promise<CreateTotpDeviceResponse>;
  onConfirm: (deviceId: string, code: string) => Promise<SecurityView>;
  /** 确认成功：父组件用返回的视图刷新列表，然后自己关弹窗。 */
  onConfirmed: (view: SecurityView) => void;
}

type Step = 'label' | 'secret';

const WRONG_CODE = '验证码不正确，请等下一个码再试';

export function AddTotpDeviceModal({
  open,
  onClose,
  onCreate,
  onConfirm,
  onConfirmed,
}: AddTotpDeviceModalProps) {
  const formId = useId();
  const [step, setStep] = useState<Step>('label');
  const [label, setLabel] = useState('');
  const [created, setCreated] = useState<CreateTotpDeviceResponse>();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  // 关闭即彻底重置：下一次打开必须从「输入名称」开始，旧密钥不能残留在内存里。
  useEffect(() => {
    if (open) return;
    setStep('label');
    setLabel('');
    setCreated(undefined);
    setCode('');
    setError(undefined);
    setBusy(false);
  }, [open]);

  const handleCreate = () => {
    if (busy) return;
    const trimmed = label.trim();
    if (!trimmed) {
      setError('请给这台设备起个名字，方便以后辨认');
      return;
    }
    setError(undefined);
    setBusy(true);
    void onCreate(trimmed)
      .then((response) => {
        setCreated(response);
        setStep('secret');
      })
      .catch((cause: unknown) => {
        setError(toErrorMessage(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const handleConfirm = () => {
    if (busy || !created) return;
    if (!isCompleteTotpCode(code)) {
      setError('请输入验证器里的 6 位数字');
      return;
    }
    setError(undefined);
    setBusy(true);
    void onConfirm(created.device.id, code)
      .then((view) => {
        onConfirmed(view);
        setCode('');
      })
      .catch((cause: unknown) => {
        // 400/401/422 都按「码不对」处理：让用户等下一个 30 秒窗口，而不是怀疑整条链路。
        const rejected =
          cause instanceof ApiError && (cause.status === 400 || cause.status === 401 || cause.status === 422);
        setError(rejected ? WRONG_CODE : toErrorMessage(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const confirmable = step === 'secret' && isCompleteTotpCode(code);

  return (
    <Modal
      open={open}
      title={step === 'label' ? '添加 TOTP 设备' : '录入这串密钥'}
      onClose={onClose}
      size="md"
      closable={!busy}
      footer={
        step === 'label' ? (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button type="submit" form={formId} variant="primary" loading={busy}>
              下一步
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              关闭
            </Button>
            <Button
              type="submit"
              form={formId}
              variant="primary"
              loading={busy}
              disabled={!confirmable}
            >
              确认并启用
            </Button>
          </>
        )
      }
    >
      <form
        id={formId}
        className="security-totp"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (step === 'label') handleCreate();
          else handleConfirm();
        }}
      >
        {step === 'label' ? (
          <>
            <p className="security-totp__lead">
              先给设备起个名字，下一步会显示一串密钥，把它录进验证器 App。
            </p>
            <Input
              label="设备名称"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="例如：iPhone 上的 Aegis"
              hint="只用于你自己区分设备，登录时不需要输入"
              disabled={busy}
              autoFocus
            />
          </>
        ) : created ? (
          <>
            <p className="security-totp__lead">
              用 Google Authenticator / Aegis / 1Password 扫码或手动输入这串密钥。
            </p>
            <CopyField
              label="密钥（Base32，按 4 位分组）"
              value={formatTotpSecret(created.secret)}
              hint="分组只是方便抄写，验证器里连着输入或带空格都可以。关闭弹窗后不再显示。"
            />
            <CopyField
              label="otpauth 链接"
              value={created.otpauthUri}
              multiline
              hint="也可以把这个链接粘到支持 otpauth 的验证器里。"
            />
            <Input
              label="6 位动态码"
              value={code}
              onChange={(event) => setCode(sanitizeTotpCode(event.target.value))}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="输入验证器里当前的 6 位码"
              hint="确认成功后这台设备才能用来登录"
              disabled={busy}
              error={error}
            />
          </>
        ) : null}

        {step === 'label' && error !== undefined ? (
          <p className="alert alert--danger" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}
