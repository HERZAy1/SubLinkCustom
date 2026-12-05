/**
 * 设置页「安全配置」的静态渲染与纯函数测试。
 *
 * 四张卡片都是纯展示组件（`SecurityView` + 回调），所以用 `react-dom/server` 直接渲染
 * 就能断言「不可用模式带 disabled 与原因」「仅动态码的强制说明」「设备列表的
 * 已启用 / 待确认 / 时间」「空态」「三个口令输入框」这些结构，不需要点击。
 * `api.security.*` 的路径 / 方法用 stub 掉 `fetch` 的方式单独断言（后端契约的另一半）。
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOGIN_MODE_LABELS, LOGIN_MODES } from '../../src/shared/security';
import type { LoginMode, SecurityView, TotpDeviceView } from '../../src/shared/security';
import { ToastProvider } from '../../src/web/state/toast';
import { BasicAuthCard } from '../../src/web/pages/settings/BasicAuthCard';
import { LoginModeCard } from '../../src/web/pages/settings/LoginModeCard';
import { PasswordCard } from '../../src/web/pages/settings/PasswordCard';
import { SecuritySection } from '../../src/web/pages/settings/SecuritySection';
import { TotpDevicesCard } from '../../src/web/pages/settings/TotpDevicesCard';
import { formatDateish } from '../../src/web/lib/format';
import {
  STRICT_TOTP_WARNING,
  formatTotpSecret,
  parseRetryAfterSeconds,
  sanitizeTotpCode,
  securityModeOptions,
  validatePasswordForm,
} from '../../src/web/lib/security';
import { api } from '../../src/web/lib/api';

const STYLES = readFileSync(new URL('../../src/web/styles.css', import.meta.url), 'utf8');

/** SecuritySection 的数据源：真实 `useResource` 要跑 effect，静态渲染里换成受控桩。 */
const section = vi.hoisted(() => ({
  view: null as unknown,
  /** 「登录记录」卡片的数据（本文件不关心，默认 undefined = 加载中）。 */
  logins: undefined as unknown,
  /** 单次渲染内的调用序号：0 = SecuritySection 的安全配置视图。 */
  calls: 0,
}));

vi.mock('../../src/web/hooks/useResource', () => ({
  useResource: () => {
    const data = section.calls === 0 ? section.view : section.logins;
    section.calls += 1;
    return {
      data,
      error: undefined,
      loading: data === null || data === undefined,
      reload: () => undefined,
      setData: () => undefined,
    };
  },
}));

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function device(partial: Partial<TotpDeviceView> & Pick<TotpDeviceView, 'id' | 'label'>): TotpDeviceView {
  return { confirmed: true, createdAt: '2026-11-20T02:00:00.000Z', ...partial };
}

function view(partial: Partial<SecurityView> = {}): SecurityView {
  return {
    loginMode: 'password',
    passwordSource: 'stored',
    devices: [],
    basicAuth: { enabled: false },
    readiness: {
      canUsePassword: true,
      canUsePasswordPlusTotp: false,
      canUseTotpOnly: false,
      reasons: {
        'password+totp': '先添加并确认一台 TOTP 设备',
        totp: '先添加并确认一台 TOTP 设备',
      },
    },
    updatedAt: '2026-11-20T02:00:00.000Z',
    ...partial,
  };
}

function renderWithToast(element: ReactElement): string {
  return renderToStaticMarkup(createElement(ToastProvider, null, element));
}

function countOf(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

/** 选项标签的锚点：`>仅口令<` 不会误命中卡片描述里的「仅口令」文案。 */
function labelTag(mode: LoginMode): string {
  return `>${LOGIN_MODE_LABELS[mode]}<`;
}

/* ------------------------------------------------------------------ */
/* 登录方式（三态单选）                                                */
/* ------------------------------------------------------------------ */

describe('LoginModeCard（登录方式三态单选）', () => {
  it('renders the three modes of LOGIN_MODE_LABELS in contract order', () => {
    const html = renderToStaticMarkup(
      createElement(LoginModeCard, { view: view(), onSelect: () => undefined }),
    );

    for (const mode of LOGIN_MODES) expect(html).toContain(LOGIN_MODE_LABELS[mode]);
    // 三个 radio，顺序与服务端契约（LOGIN_MODES）一致。
    expect(countOf(html, 'type="radio"')).toBe(3);
    const order = LOGIN_MODES.map((mode) => html.indexOf(labelTag(mode)));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(html).toContain('name="security-login-mode"');
    expect(html).toContain('aria-label="登录方式"');
  });

  it('marks the current mode with a 当前 badge', () => {
    const html = renderToStaticMarkup(
      createElement(LoginModeCard, {
        view: view({
          loginMode: 'password+totp',
          readiness: {
            canUsePassword: true,
            canUsePasswordPlusTotp: true,
            canUseTotpOnly: true,
            reasons: {},
          },
        }),
        onSelect: () => undefined,
      }),
    );

    expect(countOf(html, '>当前<')).toBe(1);
    // 徽标落在「口令 + 动态码」那一项里，而不是第一项。
    const badge = html.indexOf('>当前<');
    expect(badge).toBeGreaterThan(html.indexOf(labelTag('password')));
    expect(badge).toBeGreaterThan(html.indexOf(labelTag('password+totp')));
    expect(badge).toBeLessThan(html.indexOf(labelTag('totp')));
  });

  it('disables unavailable modes and prints the server-side reason', () => {
    const html = renderToStaticMarkup(
      createElement(LoginModeCard, { view: view(), onSelect: () => undefined }),
    );

    // 仅口令可用 → 另外两项 disabled，并各带一句原因。
    expect(countOf(html, 'disabled=""')).toBe(2);
    expect(countOf(html, 'is-unavailable')).toBe(2);
    expect(countOf(html, 'security-mode__reason')).toBe(2);
    expect(html).toContain('先添加并确认一台 TOTP 设备');
  });

  it('keeps the current mode selectable even if readiness says no', () => {
    const html = renderToStaticMarkup(
      createElement(LoginModeCard, {
        view: view({
          loginMode: 'totp',
          readiness: {
            canUsePassword: true,
            canUsePasswordPlusTotp: false,
            canUseTotpOnly: false,
            reasons: { 'password+totp': '先添加并确认一台 TOTP 设备', totp: '先添加并确认一台 TOTP 设备' },
          },
        }),
        onSelect: () => undefined,
      }),
    );

    // 只有「口令 + 动态码」是灰的；当前模式仍然 checked 且可点。
    expect(countOf(html, 'disabled=""')).toBe(1);
    expect(countOf(html, '>当前<')).toBe(1);
    expect(countOf(html, 'checked=""')).toBe(1);
  });

  it('spells out the cost of 仅动态码 next to that option', () => {
    const html = renderToStaticMarkup(
      createElement(LoginModeCard, { view: view(), onSelect: () => undefined }),
    );

    expect(html).toContain(STRICT_TOTP_WARNING);
    expect(html).toContain('每分钟只接受 2 次提交（不分 IP）');
    expect(html).toContain('全站强制 HTTP 基本认证');
    // 说明跟着「仅动态码」那一项走，而不是浮在卡片顶部。
    expect(html.indexOf('每分钟只接受 2 次提交')).toBeGreaterThan(html.indexOf(labelTag('totp')));
  });

  it('nags when 仅动态码 is active but basic auth is off', () => {
    const html = renderToStaticMarkup(
      createElement(LoginModeCard, {
        view: view({
          loginMode: 'totp',
          readiness: {
            canUsePassword: true,
            canUsePasswordPlusTotp: true,
            canUseTotpOnly: true,
            reasons: {},
          },
        }),
        onSelect: () => undefined,
      }),
    );

    expect(html).toContain('HTTP 基本认证还没开启');
  });

  it('locks every radio while a mode switch is in flight', () => {
    const html = renderToStaticMarkup(
      createElement(LoginModeCard, {
        view: view({
          readiness: {
            canUsePassword: true,
            canUsePasswordPlusTotp: true,
            canUseTotpOnly: true,
            reasons: {},
          },
        }),
        busy: true,
        onSelect: () => undefined,
      }),
    );

    expect(countOf(html, 'disabled=""')).toBe(3);
  });
});

describe('securityModeOptions', () => {
  it('maps readiness to availability, with a fallback reason', () => {
    const options = securityModeOptions(
      view({
        readiness: {
          canUsePassword: true,
          canUsePasswordPlusTotp: false,
          canUseTotpOnly: false,
          reasons: { totp: '先添加并确认一台 TOTP 设备' },
        },
      }),
    );

    expect(options.map((option) => option.mode)).toEqual([...LOGIN_MODES]);
    expect(options[0]).toEqual({ mode: 'password', label: '仅口令', available: true });
    expect(options[1]?.available).toBe(false);
    expect(options[1]?.reason).toBe('当前条件不满足，暂时不能选用这个模式');
    expect(options[2]?.reason).toBe('先添加并确认一台 TOTP 设备');
  });

  it('carries no reason at all when every mode is available', () => {
    const options = securityModeOptions(
      view({
        readiness: {
          canUsePassword: true,
          canUsePasswordPlusTotp: true,
          canUseTotpOnly: true,
          reasons: {},
        },
      }),
    );

    expect(options.every((option) => option.available)).toBe(true);
    expect(options.every((option) => option.reason === undefined)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* TOTP 设备列表                                                       */
/* ------------------------------------------------------------------ */

describe('TotpDevicesCard（设备列表 / 空态）', () => {
  const IPHONE = device({
    id: 'dev-1',
    label: 'iPhone · Aegis',
    confirmed: true,
    createdAt: '2026-11-20T02:00:00.000Z',
    lastUsedAt: '2026-11-28T09:00:00.000Z',
  });
  const SPARE = device({ id: 'dev-2', label: '备用机', confirmed: false, createdAt: '2026-11-25T06:30:00.000Z' });

  it('lists confirmed and pending devices with their timestamps', () => {
    const html = renderToStaticMarkup(
      createElement(TotpDevicesCard, {
        view: view({ devices: [IPHONE, SPARE] }),
        onAdd: () => undefined,
        onDelete: () => undefined,
      }),
    );

    expect(html).toContain('iPhone · Aegis');
    expect(html).toContain('备用机');
    expect(html).toContain('已启用');
    expect(html).toContain('待确认');
    expect(html).toContain(`添加于 ${formatDateish(IPHONE.createdAt)}`);
    expect(html).toContain('最近使用');
    // 没有 lastUsedAt 的设备写「从未」，不留空。
    expect(html).toContain('最近使用：从未');
    // 每行一个删除入口 + 右上角添加设备。
    expect(html).toContain('aria-label="删除设备 iPhone · Aegis"');
    expect(html).toContain('aria-label="删除设备 备用机"');
    expect(html).toContain('添加设备');
    expect(html).toContain('2 台设备 · 1 台已确认');
    // 计数保留，后面的解释句不再渲染。
    expect(html).not.toContain('只有确认过的设备才能用来登录');
  });

  it('lists devices without a prose note under them', () => {
    const html = renderToStaticMarkup(
      createElement(TotpDevicesCard, {
        view: view({ devices: [IPHONE] }),
        onAdd: () => undefined,
        onDelete: () => undefined,
      }),
    );

    // 二维码说明段落已删除：卡片只留设备行与计数。
    expect(html).not.toContain('服务端不生成二维码图片');
    expect(html).toContain('添加设备');
    expect(html).toContain('1 台设备 · 1 台已确认');
  });

  it('renders an empty state with the add entry and no explanation paragraph', () => {
    const html = renderToStaticMarkup(
      createElement(TotpDevicesCard, { view: view(), onAdd: () => undefined, onDelete: () => undefined }),
    );

    expect(html).toContain('还没有 TOTP 设备');
    // 空态只有标题 + 添加入口（右上角 + 空态内各一个），不再有说明句。
    expect(countOf(html, '添加设备')).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain('empty__desc');
  });
});

/* ------------------------------------------------------------------ */
/* 修改口令                                                            */
/* ------------------------------------------------------------------ */

describe('PasswordCard（修改口令表单）', () => {
  it('renders the three password inputs and the submit button', () => {
    const html = renderWithToast(
      createElement(PasswordCard, { view: view(), onSubmit: () => Promise.resolve() }),
    );

    expect(html).toContain('当前口令');
    expect(html).toContain('新口令');
    expect(html).toContain('确认新口令');
    expect(countOf(html, 'type="password"')).toBe(3);
    expect(html).toMatch(/autocomplete="current-password"/i);
    expect(countOf(html, 'autoComplete="new-password"')).toBe(2);
    expect(html).toContain('更新口令');
    expect(html).toContain('至少 12 个字符');
  });

  it('warns that the live password still comes from APP_PASSWORD', () => {
    const html = renderWithToast(
      createElement(PasswordCard, { view: view({ passwordSource: 'env' }), onSubmit: () => Promise.resolve() }),
    );

    expect(html).toContain('正在使用环境变量 APP_PASSWORD');
    expect(html).toContain('建议在这里改掉');
    // 口令来源不再写成一句卡片描述：上面那句警告就是唯一的提示。
    expect(html).not.toContain('当前口令来源');
  });

  it('stays quiet about APP_PASSWORD once the password is stored', () => {
    const html = renderWithToast(
      createElement(PasswordCard, { view: view(), onSubmit: () => Promise.resolve() }),
    );

    expect(html).not.toContain('APP_PASSWORD');
    expect(html).not.toContain('当前口令来源');
    // 强度下限仍写在「新口令」的 hint 里（硬约束不删）。
    expect(html).toContain('至少 12 个字符');
  });
});

describe('validatePasswordForm（两次一致 + 强度）', () => {
  it('accepts a long new password typed twice', () => {
    expect(
      validatePasswordForm({
        currentPassword: 'old-passphrase-1',
        newPassword: 'a-much-longer-passphrase',
        confirmPassword: 'a-much-longer-passphrase',
      }),
    ).toEqual({});
  });

  it('requires the current password', () => {
    const errors = validatePasswordForm({
      currentPassword: '',
      newPassword: 'a-much-longer-passphrase',
      confirmPassword: 'a-much-longer-passphrase',
    });
    expect(errors.currentPassword).toBe('请输入当前口令');
  });

  it('reuses the shared strength check for the new password', () => {
    const errors = validatePasswordForm({
      currentPassword: 'old-passphrase-1',
      newPassword: 'short',
      confirmPassword: 'short',
    });
    expect(errors.newPassword).toBe('口令至少 12 个字符（当前 5 个）');
    expect(errors.confirmPassword).toBeUndefined();
  });

  it('rejects leading/trailing whitespace via the same check', () => {
    const errors = validatePasswordForm({
      currentPassword: 'old-passphrase-1',
      newPassword: ' a-much-longer-passphrase',
      confirmPassword: ' a-much-longer-passphrase',
    });
    expect(errors.newPassword).toBe('口令首尾不能是空白字符');
  });

  it('rejects a new password equal to the current one', () => {
    const errors = validatePasswordForm({
      currentPassword: 'a-much-longer-passphrase',
      newPassword: 'a-much-longer-passphrase',
      confirmPassword: 'a-much-longer-passphrase',
    });
    expect(errors.newPassword).toBe('新口令不能与当前口令相同');
  });

  it('catches the mismatch on the confirmation field', () => {
    const errors = validatePasswordForm({
      currentPassword: 'old-passphrase-1',
      newPassword: 'a-much-longer-passphrase',
      confirmPassword: 'a-much-longer-passphras',
    });
    expect(errors.confirmPassword).toBe('两次输入的新口令不一致');
    expect(errors.newPassword).toBeUndefined();
  });

  it('asks for the confirmation field when it is empty', () => {
    const errors = validatePasswordForm({
      currentPassword: 'old-passphrase-1',
      newPassword: 'a-much-longer-passphrase',
      confirmPassword: '',
    });
    expect(errors.confirmPassword).toBe('请再输入一次新口令');
  });
});

/* ------------------------------------------------------------------ */
/* HTTP 基本认证                                                       */
/* ------------------------------------------------------------------ */

describe('BasicAuthCard（HTTP 基本认证）', () => {
  it('renders the switch, the credentials and no explanation paragraph', () => {
    const html = renderWithToast(
      createElement(BasicAuthCard, { view: view(), onSubmit: () => Promise.resolve() }),
    );

    expect(html).toContain('role="switch"');
    expect(html).toContain('启用 HTTP 基本认证');
    expect(html).toContain('用户名');
    expect(html).toContain('保存基本认证');
    // 卡片头不再挂「浏览器会弹一次系统登录框 / 订阅链接不受影响」这类说明。
    expect(html).not.toContain('card__desc');
    expect(html).not.toContain('浏览器会弹一次系统登录框');
  });

  it('prefills the stored username', () => {
    const html = renderWithToast(
      createElement(BasicAuthCard, {
        view: view({ basicAuth: { enabled: true, username: 'sublink' } }),
        onSubmit: () => Promise.resolve(),
      }),
    );

    expect(html).toContain('value="sublink"');
    expect(html).toContain('aria-checked="true"');
  });

  it('explains why basic auth matters in 仅动态码 mode', () => {
    const html = renderWithToast(
      createElement(BasicAuthCard, {
        view: view({
          loginMode: 'totp',
          basicAuth: { enabled: false },
          readiness: {
            canUsePassword: true,
            canUsePasswordPlusTotp: true,
            canUseTotpOnly: true,
            reasons: {},
          },
        }),
        onSubmit: () => Promise.resolve(),
      }),
    );

    expect(html).toContain('当前是「仅动态码」模式');
    expect(html).toContain('唯一的人机分界线');
  });
});

/* ------------------------------------------------------------------ */
/* 容器：卡片按顺序装配                                                */
/* ------------------------------------------------------------------ */

describe('SecuritySection（设置页安全配置装配）', () => {
  it('stacks the five cards in the documented order', () => {
    section.view = view();
    section.calls = 0;
    const html = renderWithToast(createElement(SecuritySection, {}));

    // 「登录记录」必须排在最后一张：它自己取数，与其他四张的写入流程无关。
    const titles = ['登录方式', '修改口令', 'TOTP 设备', 'HTTP 基本认证', '登录记录'];
    const order = titles.map((title) => html.indexOf(`>${title}<`));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it('shows a loading line while the view is still missing', () => {
    section.view = null;
    section.calls = 0;
    const html = renderWithToast(createElement(SecuritySection, {}));

    expect(html).toContain('>安全配置<');
    expect(html).toContain('正在读取安全配置…');
  });
});

/* ------------------------------------------------------------------ */
/* TOTP 密钥与限流文案的纯函数                                         */
/* ------------------------------------------------------------------ */

describe('TOTP 密钥与动态码输入', () => {
  it('groups a Base32 secret into blocks of four', () => {
    expect(formatTotpSecret('JBSWY3DPEHPK3PXP')).toBe('JBSW Y3DP EHPK 3PXP');
    expect(formatTotpSecret('jbsw y3dp ehpk 3pxp')).toBe('JBSW Y3DP EHPK 3PXP');
    // 不是 4 的倍数时最后一段短一点，但不丢字符。
    expect(formatTotpSecret('ABCDE')).toBe('ABCD E');
  });

  it('strips spaces and non-digits from a pasted code', () => {
    expect(sanitizeTotpCode('123 456')).toBe('123456');
    expect(sanitizeTotpCode('12a3b4c5d6')).toBe('123456');
    expect(sanitizeTotpCode('1234567')).toBe('123456');
  });

  it('reads the wait time out of the 429 detail', () => {
    expect(parseRetryAfterSeconds('尝试过于频繁，请 42 秒后重试')).toBe(42);
    expect(parseRetryAfterSeconds('操作过于频繁，请稍后再试')).toBe(60);
    expect(parseRetryAfterSeconds(undefined)).toBe(60);
    expect(parseRetryAfterSeconds('尝试过于频繁，请 0 秒后重试')).toBe(60);
    // 离谱的数字不把按钮锁到天荒地老。
    expect(parseRetryAfterSeconds('请 999999 秒后重试')).toBe(3600);
  });
});

/* ------------------------------------------------------------------ */
/* api.security.* / api.auth.mode()（mock fetch）                       */
/* ------------------------------------------------------------------ */

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

let calls: RecordedCall[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubFetch(handler: (call: RecordedCall) => Response): void {
  calls = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : undefined;
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...((init?.headers as Record<string, string> | undefined) ?? {}) },
      ...(raw !== undefined ? { body: JSON.parse(raw) as unknown } : {}),
    };
    calls.push(call);
    return handler(call);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api.security', () => {
  it('GETs the security view', async () => {
    const securityView = view();
    stubFetch(() => jsonResponse(securityView));

    await expect(api.security.list()).resolves.toEqual(securityView);
    expect(calls[0]?.url).toBe('/api/security');
    expect(calls[0]?.method).toBe('GET');
  });

  it('PUTs the login mode and returns the fresh view', async () => {
    const next = view({ loginMode: 'password+totp' });
    stubFetch(() => jsonResponse(next));

    await expect(api.security.setMode('password+totp')).resolves.toEqual(next);
    expect(calls[0]?.url).toBe('/api/security/mode');
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toEqual({ mode: 'password+totp' });
  });

  it('PUTs the password pair and resolves without a body', async () => {
    stubFetch(() => new Response(null, { status: 204 }));

    await expect(
      api.security.changePassword({ currentPassword: 'old-passphrase-1', newPassword: 'a-much-longer-one' }),
    ).resolves.toBeUndefined();
    expect(calls[0]?.url).toBe('/api/security/password');
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toEqual({
      currentPassword: 'old-passphrase-1',
      newPassword: 'a-much-longer-one',
    });
  });

  it('POSTs a new device and gets the one-time secret back', async () => {
    const created = {
      device: device({ id: 'dev-9', label: 'Pixel', confirmed: false }),
      secret: 'JBSWY3DPEHPK3PXP',
      otpauthUri: 'otpauth://totp/SubLink:pixel?secret=JBSWY3DPEHPK3PXP&issuer=SubLink',
    };
    stubFetch(() => jsonResponse(created, 201));

    await expect(api.security.createTotpDevice('Pixel')).resolves.toEqual(created);
    expect(calls[0]?.url).toBe('/api/security/totp/devices');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toEqual({ label: 'Pixel' });
  });

  it('POSTs the 6-digit code to the encoded device id', async () => {
    const next = view({ devices: [device({ id: 'dev/9', label: 'Pixel', confirmed: true })] });
    stubFetch(() => jsonResponse(next));

    await expect(api.security.confirmTotpDevice('dev/9', '123456')).resolves.toEqual(next);
    expect(calls[0]?.url).toBe('/api/security/totp/devices/dev%2F9/confirm');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toEqual({ code: '123456' });
  });

  it('DELETEs a device and returns the remaining view', async () => {
    const next = view({ devices: [] });
    stubFetch(() => jsonResponse(next));

    await expect(api.security.deleteTotpDevice('dev-9')).resolves.toEqual(next);
    expect(calls[0]?.url).toBe('/api/security/totp/devices/dev-9');
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.body).toBeUndefined();
  });

  it('PUTs the basic-auth switch with credentials only when enabling', async () => {
    const next = view({ basicAuth: { enabled: true, username: 'sublink' } });
    stubFetch(() => jsonResponse(next));

    await expect(
      api.security.setBasicAuth({ enabled: true, username: 'sublink', password: 'a-much-longer-one' }),
    ).resolves.toEqual(next);
    expect(calls[0]?.url).toBe('/api/security/basic-auth');
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toEqual({
      enabled: true,
      username: 'sublink',
      password: 'a-much-longer-one',
    });

    await api.security.setBasicAuth({ enabled: false });
    expect(calls[1]?.body).toEqual({ enabled: false });
  });
});

/* ------------------------------------------------------------------ */
/* styles.css：安全配置的排版约定                                      */
/* ------------------------------------------------------------------ */

describe('安全配置样式 (styles.css)', () => {
  it('uses the shared tokens for the mode group', () => {
    expect(STYLES).toMatch(/\.security-mode\s*\{[^}]*display:\s*flex/);
    expect(STYLES).toMatch(/\.security-mode__option\s*\{[^}]*border-radius:\s*var\(--radius\)/);
    expect(STYLES).toMatch(/\.security-mode__option\.is-active\s*\{[^}]*border-color:\s*var\(--accent\)/);
    expect(STYLES).toMatch(/\.security-mode__option\.is-unavailable\s*\{[^}]*cursor:\s*not-allowed/);
    expect(STYLES).toMatch(/\.security-mode__radio\s*\{[^}]*accent-color:\s*var\(--accent\)/);
  });

  it('wraps the security cards on a narrow screen', () => {
    const narrow = STYLES.slice(STYLES.indexOf('@media (max-width: 900px)'));
    expect(narrow).toContain('.security-form');
    expect(narrow).toMatch(/\.security-form\s*\{\s*grid-template-columns:\s*1fr/);
    expect(narrow).toContain('.security-device');
  });
});
