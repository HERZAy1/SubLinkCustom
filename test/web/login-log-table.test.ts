/**
 * LoginLogTable 的 SSR 断言：统计行、登录方式 / 系统分布、最近登录表、「本次会话」角标、
 * 空态与两个按钮。web 测试环境是 node（没有 jsdom），所以只渲染静态标记、只断言文案与
 * 关键结构。
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LoginLogView } from '@shared/types';
import { LoginLogTable } from '../../src/web/pages/settings/LoginLogTable';
import type { LoginLogTableProps } from '../../src/web/pages/settings/LoginLogTable';
import { formatDateish } from '../../src/web/lib/format';

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const VIEW: LoginLogView = {
  stats: {
    total: 3,
    uniqueIps: 2,
    visitors: 2,
    last24h: 3,
    lastAt: '2026-12-05T03:00:00.000Z',
    modes: [
      { mode: 'password', count: 2 },
      { mode: 'totp', count: 1 },
    ],
    platforms: [
      { platform: 'Windows 10/11', count: 2 },
      { platform: 'macOS', count: 1 },
    ],
  },
  visitors: [
    {
      ip: '192.0.2.10',
      client: '浏览器',
      platform: 'Windows 10/11',
      ua: CHROME_UA,
      firstAt: '2026-12-05T01:00:00.000Z',
      lastAt: '2026-12-05T03:00:00.000Z',
      count: 2,
    },
    {
      ip: '198.51.100.7',
      client: '未知客户端',
      firstAt: '2026-12-05T02:00:00.000Z',
      lastAt: '2026-12-05T02:00:00.000Z',
      count: 1,
    },
  ],
  hits: [
    {
      id: 'login_2',
      at: '2026-12-05T03:00:00.000Z',
      mode: 'password',
      ip: '192.0.2.10',
      ipSource: 'socket',
      ua: CHROME_UA,
      client: '浏览器',
      platform: 'Windows 10/11',
      acceptLanguage: 'zh-CN,zh;q=0.9',
      referer: 'http://127.0.0.1:8080/settings',
      secFetchSite: 'same-origin',
      secFetchMode: 'navigate',
      basicAuthUsed: false,
      sessionFp: 'abcdef12',
    },
    {
      id: 'login_1',
      at: '2026-12-05T02:00:00.000Z',
      mode: 'totp',
      ip: '198.51.100.7',
      ipSource: 'x-forwarded-for',
      forwardedFor: '198.51.100.7, 203.0.113.9',
      client: '未知客户端',
      basicAuthUsed: true,
      sessionFp: '12345678',
    },
  ],
  currentSessionFp: 'abcdef12',
};

const EMPTY_VIEW: LoginLogView = {
  stats: {
    total: 0,
    uniqueIps: 0,
    visitors: 0,
    last24h: 0,
    modes: [],
    platforms: [],
  },
  visitors: [],
  hits: [],
};

function render(overrides: Partial<LoginLogTableProps> = {}): string {
  const props: LoginLogTableProps = {
    view: VIEW,
    loading: false,
    onRefresh: () => undefined,
    onClear: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(LoginLogTable, props));
}

/** 取两个标记之间的那段 HTML（用来把断言限定在某一个区块里）。 */
function section(html: string, start: string, end: string): string {
  const from = html.indexOf(start);
  if (from < 0) return '';
  const to = html.indexOf(end, from + start.length);
  return to < 0 ? html.slice(from) : html.slice(from, to);
}

describe('LoginLogTable — 统计与分布', () => {
  it('renders the summary line from stats', () => {
    const html = render();
    const stats = section(html, 'class="stats-line"', '</div>');
    expect(stats).toContain('共');
    expect(stats).toContain('独立 IP');
    expect(stats).toContain('访客');
    expect(stats).toContain('最近 24 小时');
    expect(stats).toContain('最近一次');
    // 数字来自 stats，而不是从 hits 现算。
    expect(stats).toContain('<strong class="text-strong">3</strong>'); // total / last24h
    expect(stats).toContain('<strong class="text-strong">2</strong>'); // uniqueIps / 访客
    expect(stats).toContain(formatDateish('2026-12-05T03:00:00.000Z'));
  });

  it('shows the login-mode distribution', () => {
    const html = render();
    const modes = section(html, '登录方式分布', '</div>');
    expect(modes).toContain('口令');
    expect(modes).toContain('动态码');
    expect(modes).toContain('<strong class="text-strong">2</strong> 次');
    expect(modes).toContain('<strong class="text-strong">1</strong> 次');
  });

  it('shows the platform distribution', () => {
    const html = render();
    const platforms = section(html, '系统分布', '</div>');
    expect(platforms).toContain('Windows 10/11');
    expect(platforms).toContain('macOS');
  });

  it('leads with the numbers instead of an explanation paragraph', () => {
    const html = render();
    // 说明段落已删除：分布与最近登录表自己说明，页面只留数字。
    expect(html).not.toContain('错误与限流不记');
    expect(html).not.toContain('陌生 IP');
    expect(html).toContain('登录方式分布');
    expect(html).toContain('系统分布');
  });
});

describe('LoginLogTable — 最近登录表', () => {
  it('lists one row per login with time, IP, mode and client · platform', () => {
    const html = render();
    expect(html).toContain('最近登录');
    expect(html).toContain('客户端 · 系统');
    expect(html).toContain('<td class="mono" title="socket">192.0.2.10</td>');
    expect(html).toContain('198.51.100.7');
    expect(html).toContain('浏览器 · Windows 10/11');
    // 认不出系统时只显示客户端，不补一个猜出来的值。
    expect(html).toContain('>未知客户端</td>');
    expect(html).toContain(formatDateish('2026-12-05T03:00:00.000Z'));
    expect(html).toContain(formatDateish('2026-12-05T02:00:00.000Z'));
    expect(html).toContain('zh-CN,zh;q=0.9');
    expect(html).toContain('http://127.0.0.1:8080/settings');
  });

  it('uses the short mode labels and flags basic auth', () => {
    const html = render();
    expect(html).toContain('口令');
    // 「仅动态码」的短文案是「动态码」，而不是设置页下拉里的长文案。
    expect(html).toContain('动态码');
    expect(html).not.toContain('仅动态码（强制 HTTP 基本认证）');
    expect(html).toContain('badge badge--muted');
    expect(html).toContain('基本认证');
  });

  it('marks only the row of the current session', () => {
    const html = render();
    expect(html.match(/本次会话/g) ?? []).toHaveLength(1);
    // 只在表格行里找：统计行的「最近一次」也带同一个时间文本。
    const rows = html.split('<tr>');
    const current = rows.find((row) => row.includes('192.0.2.10')) ?? '';
    const older = rows.find((row) => row.includes('198.51.100.7')) ?? '';
    expect(current).toContain('本次会话');
    expect(current).toContain('badge badge--accent');
    expect(older).not.toContain('本次会话');
  });

  it('shows no marker when the backend cannot identify the session', () => {
    const view: LoginLogView = { ...VIEW, currentSessionFp: undefined };
    const html = render({ view });
    expect(html).not.toContain('本次会话');
  });

  it('mentions the truncated window when more hits are retained', () => {
    const view: LoginLogView = { ...VIEW, stats: { ...VIEW.stats, total: 8 } };
    const html = render({ view });
    expect(html).toContain('仅显示最近 2 条');
    expect(html).toContain('共 8 条');
  });
});

describe('LoginLogTable — 空态、错误与按钮', () => {
  it('shows the empty state instead of empty tables', () => {
    const html = render({ view: EMPTY_VIEW });
    expect(html).toContain('还没有登录记录');
    // 空态只留标题 + 图标：说明句不再渲染。
    expect(html).toContain('class="empty__title"');
    expect(html).not.toContain('empty__desc');
    expect(html).not.toContain('登录一次之后');
    expect(html).not.toContain('class="table"');
    expect(html).not.toContain('class="stats-line"');
  });

  it('always offers 刷新 and 清空记录', () => {
    const html = render();
    expect(html).toContain('刷新');
    expect(html).toContain('清空记录');
    expect(html).toContain('form__actions');
  });

  it('disables 清空记录 when there is nothing to clear', () => {
    const html = render({ view: EMPTY_VIEW });
    const actions = html.slice(html.indexOf('form__actions'));
    expect(actions).toContain('清空记录');
    expect(actions).toContain('disabled=""');
  });

  it('surfaces a load error with a retry action', () => {
    const html = render({ view: undefined, error: '无法连接后端服务，请确认服务已启动' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('加载登录记录失败');
    expect(html).toContain('无法连接后端服务，请确认服务已启动');
    expect(html).toContain('重试');
  });

  it('shows a loading block while the request runs', () => {
    const html = render({ view: undefined, loading: true });
    expect(html).toContain('正在加载登录记录…');
    expect(html).toContain('role="status"');
  });
});
