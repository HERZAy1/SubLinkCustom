/**
 * PasswordCard: 修改管理口令。
 *
 * 前端先用共享的 `checkPasswordStrength` 校验新口令，再校验两次输入一致；都通过才调
 * `onSubmit`（由 `SecuritySection` 发 `PUT /api/security/password`）。成功由本组件弹
 * Toast 并清空输入，失败的错误文本留在卡片里，不用再点一次才知道哪里不对。
 */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { PASSWORD_POLICY } from '@shared/security';
import type { SecurityView, UpdatePasswordInput } from '@shared/security';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Input } from '../../components/Input';
import { toErrorMessage } from '../../lib/errors';
import { hasPasswordFormErrors, validatePasswordForm } from '../../lib/security';
import type { PasswordFormErrors, PasswordFormValues } from '../../lib/security';
import { useToast } from '../../state/toast';

const EMPTY_VALUES: PasswordFormValues = { currentPassword: '', newPassword: '', confirmPassword: '' };

export interface PasswordCardProps {
  view: SecurityView;
  /** 提交成功即 resolve；失败请 reject，本组件会把错误显示在表单里。 */
  onSubmit: (input: UpdatePasswordInput) => Promise<void>;
}

function withoutError(errors: PasswordFormErrors, key: keyof PasswordFormValues): PasswordFormErrors {
  const next = { ...errors };
  delete next[key];
  return next;
}

export function PasswordCard({ view, onSubmit }: PasswordCardProps) {
  const toast = useToast();
  const [values, setValues] = useState<PasswordFormValues>(EMPTY_VALUES);
  const [errors, setErrors] = useState<PasswordFormErrors>({});
  const [submitError, setSubmitError] = useState<string>();
  const [saving, setSaving] = useState(false);

  const patch = (key: keyof PasswordFormValues) => (value: string) => {
    setValues((previous) => ({ ...previous, [key]: value }));
    setErrors((previous) => withoutError(previous, key));
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const found = validatePasswordForm(values);
    if (hasPasswordFormErrors(found)) {
      setErrors(found);
      setSubmitError(undefined);
      return;
    }
    setErrors({});
    setSubmitError(undefined);
    setSaving(true);
    void onSubmit({ currentPassword: values.currentPassword, newPassword: values.newPassword })
      .then(() => {
        setValues(EMPTY_VALUES);
        toast.success('口令已更新，所有已登录设备需要重新登录');
      })
      .catch((cause: unknown) => {
        setSubmitError(toErrorMessage(cause));
      })
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <Card title="修改口令">
      <div className="security-panel">
        {view.passwordSource === 'env' ? (
          <p className="alert alert--warn" role="status">
            正在使用环境变量 APP_PASSWORD，建议在这里改掉：改完之后口令只保存在本机数据目录，不再依赖环境变量。
          </p>
        ) : null}

        <form className="security-form" noValidate onSubmit={handleSubmit}>
          <Input
            label="当前口令"
            type="password"
            autoComplete="current-password"
            value={values.currentPassword}
            onChange={(event) => patch('currentPassword')(event.target.value)}
            disabled={saving}
            error={errors.currentPassword}
          />
          <Input
            label="新口令"
            type="password"
            autoComplete="new-password"
            value={values.newPassword}
            onChange={(event) => patch('newPassword')(event.target.value)}
            disabled={saving}
            error={errors.newPassword}
            hint={`至少 ${PASSWORD_POLICY.minLength} 个字符，首尾不能是空白`}
          />
          <Input
            label="确认新口令"
            type="password"
            autoComplete="new-password"
            value={values.confirmPassword}
            onChange={(event) => patch('confirmPassword')(event.target.value)}
            disabled={saving}
            error={errors.confirmPassword}
          />

          {submitError !== undefined ? (
            <p className="alert alert--danger security-form__wide" role="alert">
              {submitError}
            </p>
          ) : null}

          <div className="security-form__foot">
            <Button type="submit" variant="primary" loading={saving}>
              更新口令
            </Button>
          </div>
        </form>
      </div>
    </Card>
  );
}
