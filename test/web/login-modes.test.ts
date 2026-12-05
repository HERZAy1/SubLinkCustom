/**
 * 登录页三种模式的静态渲染测试。
 *
 * 登录页的模式来自公开的 `GET /api/auth/mode`（`useResource`），这里把这个 hook 换成
 * 受控桩，逐帧渲染 `password` / `password+totp` / `totp` 三种响应，断言表单里出现
 * 哪些输入框、动态码框的移动端属性、以及「已关闭口令登录」的说明文案。
 * 429 的倒计时是交互态，静态渲染点不到——那部分用纯函数（`parseRetryAfterSeconds`）
 * 与 `api.auth.login` 的请求体形状覆盖。
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loginModeInfo } from '../../src/shared/security';
import type { LoginMode, LoginModeResponse } from '../../src/shared/security';
import { LoginPage } from '../../src/web/pages/LoginPage';
import { api } from '../../src/web/lib/api';
import {
  buildLoginInput,
  parseRetryAfterSeconds,
  sanitizeTotpCode,
  validateLoginForm,
} from '../../src/web/lib/security';

/** 由 vi.mock 的工厂读取（hoisted 到 import 之前）。 */
const state = vi.hoisted(() => ({ mode: null as unknown, calls: 0 }));

vi.mock('../../src/web/hooks/useResource', () => ({
  useResource: () => {
    state.calls += 1;
    return {
      data: state.mode,
      error: undefined,
      loading: state.mode === null,
      reload: () => undefined,
      setData: () => undefined,
    };
  },
}));

function modeResponse(mode: LoginMode): LoginModeResponse {
  return { ...loginModeInfo(mode), basicAuthRequired: mode === 'totp' };
}

function renderLogin(mode: LoginMode): string {
  state.mode = modeResponse(mode);
  return renderToStaticMarkup(createElement(LoginPage, { onSuccess: () => undefined }));
}

beforeEach(() => {
  state.mode = null;
  state.calls = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LoginPage 登录方式渲染', () => {
  it('password mode renders the password field only', () => {
    const html = renderLogin('password');

    expect(html).toContain('访问密码');
    expect(html).toContain('type="password"');
    // React 18 的 SSR 会保留 camelCase 写法（HTML 属性名大小写不敏感，浏览器照样读对）。
    expect(html).toMatch(/autocomplete="current-password"/i);
    expect(html).toContain('进入管理界面');
    // 没有动态码框，也没有「已关闭口令登录」的说明。
    expect(html).not.toContain('动态码');
    expect(html).not.toContain('本实例已关闭口令登录');
    expect(html).not.toMatch(/one-time-code/i);
  });

  it('password+totp mode renders the password field and the 6-digit code field', () => {
    const html = renderLogin('password+totp');

    expect(html).toContain('访问密码');
    expect(html).toContain('动态码');
    expect(html).toContain('type="password"');
    expect(html).toMatch(/inputmode="numeric"/i);
    expect(html).toMatch(/autocomplete="one-time-code"/i);
    expect(html).toMatch(/maxlength="6"/i);
    expect(html).toContain('第二因子');
    // 口令仍然要输入，所以不显示「已关闭口令登录」。
    expect(html).not.toContain('本实例已关闭口令登录');
  });

  it('totp mode renders the code field only, with the closed-password copy', () => {
    const html = renderLogin('totp');

    expect(html).toContain('本实例已关闭口令登录，请输入验证器中的 6 位动态码。');
    expect(html).toContain('动态码');
    expect(html).toMatch(/inputmode="numeric"/i);
    expect(html).toMatch(/autocomplete="one-time-code"/i);
    expect(html).toMatch(/maxlength="6"/i);
    // 口令框彻底消失，避免用户以为还能用口令登录。
    expect(html).not.toContain('访问密码');
    expect(html).not.toContain('type="password"');
    expect(html).toContain('动态码由验证器生成');
  });

  it('keeps the same form shell in every mode', () => {
    for (const mode of ['password', 'password+totp', 'totp'] as const) {
      const html = renderLogin(mode);
      expect(html).toContain('class="login__card"');
      expect(html).toContain('SubLink');
      expect(html).toContain('进入管理界面');
    }
  });
});

describe('登录表单校验（按模式只校验需要的字段）', () => {
  it('requires the password in password mode', () => {
    expect(validateLoginForm(loginModeInfo('password'), { password: '', code: '' })).toBe(
      '请输入访问密码',
    );
    expect(validateLoginForm(loginModeInfo('password'), { password: 'anything', code: '' })).toBeUndefined();
  });

  it('requires both fields in password+totp mode', () => {
    const info = loginModeInfo('password+totp');
    expect(validateLoginForm(info, { password: '', code: '123456' })).toBe('请输入访问密码');
    expect(validateLoginForm(info, { password: 'anything', code: '' })).toBe(
      '请输入验证器中的 6 位动态码',
    );
    expect(validateLoginForm(info, { password: 'anything', code: '12345' })).toBe(
      '动态码应为 6 位数字',
    );
    expect(validateLoginForm(info, { password: 'anything', code: '123456' })).toBeUndefined();
  });

  it('ignores the password in totp mode', () => {
    const info = loginModeInfo('totp');
    expect(validateLoginForm(info, { password: '', code: '' })).toBe(
      '请输入验证器中的 6 位动态码',
    );
    expect(validateLoginForm(info, { password: '', code: '123456' })).toBeUndefined();
  });
});

describe('buildLoginInput（请求体只带需要的字段）', () => {
  it('sends only the password in password mode', () => {
    expect(buildLoginInput(loginModeInfo('password'), { password: 'secret', code: '123456' })).toEqual({
      password: 'secret',
    });
  });

  it('sends both fields in password+totp mode', () => {
    expect(
      buildLoginInput(loginModeInfo('password+totp'), { password: 'secret', code: '123456' }),
    ).toEqual({ password: 'secret', code: '123456' });
  });

  it('sends only the code in totp mode', () => {
    expect(buildLoginInput(loginModeInfo('totp'), { password: 'secret', code: '654321' })).toEqual({
      code: '654321',
    });
  });
});

describe('429 限流文案与输入清洗', () => {
  it('reads the countdown out of the Chinese 429 detail', () => {
    expect(parseRetryAfterSeconds('尝试过于频繁，请 17 秒后重试')).toBe(17);
    expect(parseRetryAfterSeconds('操作过于频繁，请稍后再试')).toBe(60);
    expect(parseRetryAfterSeconds(undefined)).toBe(60);
  });

  it('keeps the code input to six digits', () => {
    expect(sanitizeTotpCode('123 456')).toBe('123456');
    expect(sanitizeTotpCode('12-34-56')).toBe('123456');
    expect(sanitizeTotpCode('abc')).toBe('');
    expect(sanitizeTotpCode('9876543')).toBe('987654');
  });
});

describe('api.auth（mode / login 契约）', () => {
  interface RecordedCall {
    url: string;
    method: string;
    body?: unknown;
  }

  let calls: RecordedCall[] = [];

  function stubFetch(handler: (call: RecordedCall) => Response): void {
    calls = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof init?.body === 'string' ? init.body : undefined;
      const call: RecordedCall = {
        url: String(input),
        method: init?.method ?? 'GET',
        ...(raw !== undefined ? { body: JSON.parse(raw) as unknown } : {}),
      };
      calls.push(call);
      return handler(call);
    });
  }

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('GETs the login mode from the public probe', async () => {
    const mode = modeResponse('password+totp');
    stubFetch(() => jsonResponse(mode));

    await expect(api.auth.mode()).resolves.toEqual(mode);
    expect(calls[0]?.url).toBe('/api/auth/mode');
    expect(calls[0]?.method).toBe('GET');
  });

  it('POSTs only the fields the mode needs', async () => {
    stubFetch(() => new Response(null, { status: 204 }));

    await expect(api.auth.login({ code: '123456' })).resolves.toBeUndefined();
    expect(calls[0]?.url).toBe('/api/auth/login');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toEqual({ code: '123456' });

    await api.auth.login({ password: 'secret', code: '123456' });
    expect(calls[1]?.body).toEqual({ password: 'secret', code: '123456' });
  });
});
