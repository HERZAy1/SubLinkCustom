/**
 * LoginPage: 按 `GET /api/auth/mode` 渲染三种登录方式。
 *
 *   password        只有口令框（原样）
 *   password+totp   口令框 + 6 位动态码框
 *   totp            只有动态码框；服务端同时强制 HTTP 基本认证
 *
 * 429 时后端 detail 写的是「尝试过于频繁，请 N 秒后重试」：原文显示在表单里，并按 N 秒
 * **本地**倒计时锁住提交按钮（倒计时期间不再打后端）。401 仍然读作口令/动态码错误。
 * 登录成功后的跳转完全交给 `onSuccess`（App 负责改 hash 路由），api 层的 401 钩子不受影响。
 */
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { LoginModeResponse } from '@shared/security';
import { loginModeInfo } from '@shared/security';
import { ApiError, api } from '../lib/api';
import { toErrorMessage } from '../lib/errors';
import { buildLoginInput, parseRetryAfterSeconds, sanitizeTotpCode, validateLoginForm } from '../lib/security';
import { useResource } from '../hooks/useResource';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { LoadingBlock } from '../components/Spinner';
import { IconShield } from '../components/Icons';

export interface LoginPageProps {
  onSuccess: () => void;
}

export function LoginPage({ onSuccess }: LoginPageProps) {
  const modeRes = useResource<LoginModeResponse>(() => api.auth.mode(), []);
  // 读不到模式时回落到「仅口令」：至少还能试一次，服务端会再校验。
  const info = loginModeInfo(modeRes.data?.mode ?? 'password');

  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [retryIn, setRetryIn] = useState(0);

  const locked = retryIn > 0;

  // 限流倒计时：`locked` 是布尔量，所以每秒的 tick 只重渲染、不重建定时器。
  useEffect(() => {
    if (!locked) return undefined;
    const timer = window.setInterval(() => {
      setRetryIn((value) => Math.max(0, value - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [locked]);

  // 倒计时结束即撤掉 429 的提示；其它错误不受影响（依赖只在这个翻转时变化）。
  useEffect(() => {
    if (!locked) setError(undefined);
  }, [locked]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || locked) return;
    const problem = validateLoginForm(info, { password, code });
    if (problem !== undefined) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await api.auth.login(buildLoginInput(info, { password, code }));
      setPassword('');
      setCode('');
      onSuccess();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 429) {
        setError(cause.message);
        setRetryIn(parseRetryAfterSeconds(cause.message));
      } else if (cause instanceof ApiError && cause.status === 401) {
        setError(info.needsCode ? '口令或动态码不正确' : '密码错误');
      } else {
        setError(toErrorMessage(cause));
      }
    } finally {
      setBusy(false);
    }
  };

  if (modeRes.data === undefined && modeRes.loading) {
    return (
      <div className="login">
        <div className="login__card">
          <LoadingBlock message="正在读取登录方式…" />
        </div>
      </div>
    );
  }

  // 需要动态码时错误放在整个表单上（两个框都可能错）；纯口令模式仍贴在口令框下面。
  const showFormError = error !== undefined && (info.needsCode || locked);
  const fieldError = error !== undefined && !showFormError ? error : undefined;

  return (
    <div className="login">
      <form className="login__card" onSubmit={handleSubmit} noValidate>
        <div className="login__brand">
          <span className="sidebar__mark" aria-hidden="true">
            S
          </span>
          <div>
            <h1 className="login__title">
              SubLink<span className="login__title-dim">·</span>Custom
            </h1>
            <p className="login__subtitle">机场订阅 → 自选分流规则 → mihomo 订阅链接</p>
          </div>
        </div>

        {modeRes.error !== undefined ? (
          <p className="alert alert--warn">无法读取登录方式（{modeRes.error}），已按口令登录。</p>
        ) : null}

        {info.needsCode && !info.needsPassword ? (
          <p className="login__hint">本实例已关闭口令登录，请输入验证器中的 6 位动态码。</p>
        ) : null}

        {info.needsPassword ? (
          <Input
            label="访问密码"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="请输入管理口令"
            autoComplete="current-password"
            autoFocus
            disabled={busy}
            error={fieldError}
          />
        ) : null}

        {info.needsCode ? (
          <Input
            label="动态码"
            value={code}
            onChange={(event) => setCode(sanitizeTotpCode(event.target.value))}
            placeholder="6 位数字"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            autoFocus={!info.needsPassword}
            disabled={busy}
            hint={info.needsPassword ? '第二因子：验证器 App 里当前的 6 位码' : '回车即可提交'}
          />
        ) : null}

        {showFormError ? (
          <p className="alert alert--danger" role="alert">
            {error}
          </p>
        ) : null}

        <Button type="submit" variant="primary" block loading={busy} disabled={locked}>
          <IconShield size={15} />
          {locked ? `${retryIn} 秒后可重试` : '进入管理界面'}
        </Button>

        <p className="login__foot">
          {info.needsCode
            ? '单用户自用工具 · 动态码由验证器生成 · 数据仅保存在本机'
            : '单用户自用工具 · 密码通过服务端口令校验 · 数据仅保存在本机'}
        </p>
      </form>
    </div>
  );
}
