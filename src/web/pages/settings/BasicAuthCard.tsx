/**
 * BasicAuthCard: HTTP 基本认证的用户名 / 口令 / 启用开关。
 *
 * 「仅动态码」模式下它是唯一的人机分界线，所以这个卡片随时可配、并在该模式下额外强调。
 * 订阅链接 `/sub`、`/p`、`/r` 走 token 鉴权，不受基本认证影响——文案里写清楚，
 * 免得有人以为改完要重配客户端。
 */
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { SecurityView, UpdateBasicAuthInput } from '@shared/security';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Input } from '../../components/Input';
import { Switch } from '../../components/Switch';
import { toErrorMessage } from '../../lib/errors';
import { useToast } from '../../state/toast';

export interface BasicAuthCardProps {
  view: SecurityView;
  /** 提交成功即 resolve；失败请 reject，本组件会把错误显示在表单里。 */
  onSubmit: (input: UpdateBasicAuthInput) => Promise<void>;
}

export function BasicAuthCard({ view, onSubmit }: BasicAuthCardProps) {
  const toast = useToast();
  const [enabled, setEnabled] = useState(view.basicAuth.enabled);
  const [username, setUsername] = useState(view.basicAuth.username ?? '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  // 服务端返回的视图是唯一真相：别的卡片写入后都会整块刷新，这里跟着回填。
  useEffect(() => {
    setEnabled(view.basicAuth.enabled);
    setUsername(view.basicAuth.username ?? '');
    setPassword('');
  }, [view.basicAuth.enabled, view.basicAuth.username]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    if (enabled) {
      if (!username.trim()) {
        setError('启用基本认证需要用户名');
        return;
      }
      if (!password) {
        setError('启用基本认证需要口令');
        return;
      }
    }
    setError(undefined);
    setSaving(true);
    const input: UpdateBasicAuthInput = enabled
      ? { enabled: true, username: username.trim(), password }
      : { enabled: false };
    void onSubmit(input)
      .then(() => {
        setPassword('');
        toast.success(enabled ? 'HTTP 基本认证已保存' : 'HTTP 基本认证已关闭');
      })
      .catch((cause: unknown) => {
        setError(toErrorMessage(cause));
      })
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <Card title="HTTP 基本认证">
      <div className="security-panel">
        {view.loginMode === 'totp' ? (
          <p className="alert alert--warn" role="status">
            当前是「仅动态码」模式：口令登录已关闭，基本认证是唯一的人机分界线，请保持开启。
          </p>
        ) : null}

        <form className="security-form" noValidate onSubmit={handleSubmit}>
          <div className="security-form__wide">
            <Switch
              checked={enabled}
              onChange={(next) => setEnabled(next)}
              label="启用 HTTP 基本认证"
              hint={enabled ? '已启用：访问管理界面时先过一层系统登录框' : '已关闭：只靠登录方式本身把关'}
              disabled={saving}
            />
          </div>

          <Input
            label="用户名"
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            disabled={saving}
            placeholder="例如：sublink"
            hint={enabled ? undefined : '关闭状态下这些凭据不会提交'}
          />
          <Input
            label="口令"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={saving}
            placeholder={view.basicAuth.enabled ? '重新输入以修改' : '设置基本认证口令'}
          />

          {error !== undefined ? (
            <p className="alert alert--danger security-form__wide" role="alert">
              {error}
            </p>
          ) : null}

          <div className="security-form__foot">
            <Button type="submit" variant="secondary" loading={saving}>
              保存基本认证
            </Button>
          </div>
        </form>
      </div>
    </Card>
  );
}
