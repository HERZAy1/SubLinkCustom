/**
 * FetchLogTable 的 SSR 断言：统计行、疑似被分享提示、访客表、最近拉取表、空态与两个按钮。
 * web 测试环境是 node（没有 jsdom），所以只渲染静态标记、只断言文案与关键结构。
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { FetchLogView } from '@shared/types';
import { FetchLogTable } from '../../src/web/pages/profile/FetchLogTable';
import type { FetchLogTableProps } from '../../src/web/pages/profile/FetchLogTable';
import { formatDateish } from '../../src/web/lib/format';

const MIHOMO_UA = 'clash.meta/v1.19.0';
const VISITOR_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0';

const VIEW: FetchLogView = {
  profileId: 'prf_demo',
  stats: {
    total: 3,
    delivered: 2,
    uniqueIps: 2,
    visitors: 2,
    last24h: 3,
    lastAt: '2026-12-05T03:00:00.000Z',
    browserHits: 1,
    clients: [
      { client: 'mihomo', count: 2 },
      { client: '浏览器', count: 1 },
    ],
  },
  visitors: [
    {
      profileId: 'prf_demo',
      ip: '192.0.2.10',
      client: 'mihomo',
      browser: false,
      ua: 'clash.meta/v1.19.0',
      acceptLanguage: 'zh-CN',
      firstAt: '2026-12-05T01:00:00.000Z',
      lastAt: '2026-12-05T03:00:00.000Z',
      count: 2,
      lastResult: 'ok',
    },
    {
      profileId: 'prf_demo',
      ip: '198.51.100.7',
      client: '浏览器',
      browser: true,
      ua: VISITOR_BROWSER_UA,
      firstAt: '2026-12-05T02:00:00.000Z',
      lastAt: '2026-12-05T02:00:00.000Z',
      count: 1,
      lastResult: 'unchanged',
    },
  ],
  hits: [
    {
      id: 'fetch_2',
      profileId: 'prf_demo',
      at: '2026-12-05T03:00:00.000Z',
      result: 'ok',
      ip: '192.0.2.10',
      ipSource: 'x-forwarded-for',
      forwardedFor: '192.0.2.10, 203.0.113.9',
      ua: 'clash.meta/v1.19.0',
      client: 'mihomo',
      browser: false,
      accept: 'application/octet-stream',
      acceptLanguage: 'zh-CN',
      referer: 'https://panel.example.com/profiles',
      secFetchSite: 'same-origin',
      secFetchMode: 'navigate',
      withSession: false,
      durationMs: 123,
      bytes: 2048,
      tokenFp: 'abcdef01',
    },
    {
      id: 'fetch_1',
      profileId: 'prf_demo',
      at: '2026-12-05T02:00:00.000Z',
      result: 'unchanged',
      ip: '198.51.100.7',
      ipSource: 'socket',
      ua: VISITOR_BROWSER_UA,
      client: '浏览器',
      browser: true,
      accept: 'text/html',
      acceptLanguage: 'en-US',
      withSession: true,
      durationMs: 8,
      bytes: 0,
      tokenFp: 'abcdef01',
    },
  ],
};

const EMPTY_VIEW: FetchLogView = {
  profileId: 'prf_demo',
  stats: {
    total: 0,
    delivered: 0,
    uniqueIps: 0,
    visitors: 0,
    last24h: 0,
    browserHits: 0,
    clients: [],
  },
  visitors: [],
  hits: [],
};

function render(overrides: Partial<FetchLogTableProps> = {}): string {
  const props: FetchLogTableProps = {
    view: VIEW,
    loading: false,
    onRefresh: () => undefined,
    onClear: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(FetchLogTable, props));
}

describe('FetchLogTable — 统计与提示', () => {
  it('renders the summary line', () => {
    const html = render();
    const stats = html.slice(html.indexOf('class="stats-line"'), html.indexOf('</div>', html.indexOf('class="stats-line"')));
    expect(stats).toContain('成功拉取');
    expect(stats).toContain('独立 IP');
    expect(stats).toContain('访客');
    expect(stats).toContain('最近 24 小时');
    expect(stats).toContain('最近一次');
    // 数字来自 stats，而不是从 hits 现算。
    expect(stats).toContain('<strong class="text-strong">3</strong>'); // total
    expect(stats).toContain('<strong class="text-strong">2</strong>'); // uniqueIps / 访客
    expect(stats).toContain(formatDateish('2026-12-05T03:00:00.000Z'));
  });

  it('warns when a fetch came from a browser', () => {
    const html = render();
    expect(html).toContain('alert alert--warn');
    expect(html).toContain('次是浏览器打开的');
    expect(html).toContain('注意链接是否被分享');
  });

  it('hides the warning when every fetch came from a client', () => {
    const view: FetchLogView = {
      ...VIEW,
      stats: { ...VIEW.stats, browserHits: 0 },
    };
    const html = render({ view });
    expect(html).not.toContain('次是浏览器打开的');
    expect(html).not.toContain('alert alert--warn');
  });

  it('leads with the numbers instead of an explanation paragraph', () => {
    const html = render();
    // 说明段落已删除：表格自己解释自己，页面上只留统计数字。
    expect(html).not.toContain('核对');
    expect(html).not.toContain('陌生 IP');
    expect(html).toContain('成功拉取');
    expect(html).toContain('独立 IP');
  });
});

describe('FetchLogTable — 访客表', () => {
  it('lists one row per visitor with IP, client, UA and counts', () => {
    const html = render();
    expect(html).toContain('访客（按最近一次拉取排序）');
    expect(html).toContain('192.0.2.10');
    expect(html).toContain('198.51.100.7');
    expect(html).toContain(`class="mono">192.0.2.10</td>`);
    expect(html).toContain(MIHOMO_UA);
    expect(html).toContain('mihomo');
    expect(html).toContain(VISITOR_BROWSER_UA);
    // 浏览器访客带角标，方便一眼分辨分享迹象。
    expect(html).toContain('badge badge--warn');
    expect(html).toContain('浏览器');
    expect(html).toContain(formatDateish('2026-12-05T01:00:00.000Z'));
    expect(html).toContain(formatDateish('2026-12-05T03:00:00.000Z'));
  });

  it('renders a dash for a visitor without UA', () => {
    const view: FetchLogView = {
      ...VIEW,
      visitors: [{ ...VIEW.visitors[0]!, ua: undefined }],
    };
    expect(render({ view })).toContain('（没有 UA）');
  });
});

describe('FetchLogTable — 最近拉取', () => {
  it('labels 200 as 交付 and 304 as 未变更', () => {
    const html = render();
    expect(html).toContain('200 交付');
    expect(html).toContain('304 未变更');
    expect(html).toContain('badge badge--ok');
    expect(html).toContain('badge badge--muted');
  });

  it('shows timing, size, request headers and the session marker', () => {
    const html = render();
    expect(html).toContain(formatDateish('2026-12-05T03:00:00.000Z'));
    expect(html).toContain('123 ms');
    expect(html).toContain('8 ms');
    expect(html).toContain('2 KB');
    expect(html).toContain('0 B');
    expect(html).toContain('zh-CN');
    expect(html).toContain('https://panel.example.com/profiles');
    expect(html).toContain('登录态');
  });

  it('mentions the truncated window when more hits are retained', () => {
    const view: FetchLogView = { ...VIEW, stats: { ...VIEW.stats, total: 8 } };
    const html = render({ view });
    expect(html).toContain('仅显示最近 2 条');
    expect(html).toContain('共 8 条');
  });
});

describe('FetchLogTable — 空态、错误与按钮', () => {
  it('shows the empty state instead of empty tables', () => {
    const html = render({ view: EMPTY_VIEW });
    expect(html).toContain('还没有拉取记录');
    // 空态只留标题 + 图标：说明句不再渲染。
    expect(html).toContain('class="empty__title"');
    expect(html).not.toContain('empty__desc');
    expect(html).not.toContain('在客户端导入订阅链接并更新一次');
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
    expect(html).toContain('加载获取记录失败');
    expect(html).toContain('无法连接后端服务，请确认服务已启动');
    expect(html).toContain('重试');
  });

  it('shows a loading block while the request runs', () => {
    const html = render({ view: undefined, loading: true });
    expect(html).toContain('正在加载获取记录…');
    expect(html).toContain('role="status"');
  });
});
