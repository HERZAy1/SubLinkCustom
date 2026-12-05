/**
 * 设置页的二级菜单：纯数据（`SETTINGS_TABS`）、`?tab=` 解析与侧边栏渲染。
 *
 * 二级项只在「设置」激活时出现，`aria-current="page"` 落在当前项上；
 * 不传 `onNavigateSub` 时只渲染一级，旧用法（其它页面 / 只看一级的嵌入）行为不变。
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Layout } from '../../src/web/components/Layout';
import type { LayoutProps } from '../../src/web/components/Layout';
import { ToastProvider } from '../../src/web/state/toast';
import { SettingsPage } from '../../src/web/pages/SettingsPage';
import { SETTINGS_TABS, parseSettingsTab } from '../../src/web/lib/settingsTabs';
import type { SettingsTab } from '../../src/web/lib/settingsTabs';
import { ROUTE_LABELS } from '../../src/web/hooks/useHashRoute';
import type { RouteName } from '../../src/web/hooks/useHashRoute';

const TAB_LABELS: Record<SettingsTab, string> = {
  security: '账号安全',
  status: '服务状态',
  sync: '规则同步',
  about: '数据与说明',
};

function renderLayout(overrides: Partial<LayoutProps> = {}): string {
  return renderToStaticMarkup(
    createElement(Layout, {
      active: 'settings' as RouteName,
      onNavigate: () => undefined,
      onLogout: () => undefined,
      version: '0.5.0',
      children: createElement('p', null, 'content'),
      onNavigateSub: () => undefined,
      ...overrides,
    }),
  );
}

describe('SETTINGS_TABS', () => {
  it('lists the four second-level entries in sidebar order', () => {
    expect(SETTINGS_TABS.map((entry) => entry.key)).toEqual(['security', 'status', 'sync', 'about']);
    expect(SETTINGS_TABS.map((entry) => entry.label)).toEqual([
      '账号安全',
      '服务状态',
      '规则同步',
      '数据与说明',
    ]);
  });

  it('carries no description copy: the sidebar only shows the label', () => {
    for (const entry of SETTINGS_TABS) {
      expect(entry).not.toHaveProperty('description');
      expect(entry.icon).toBeTypeOf('function');
    }
  });
});

describe('parseSettingsTab', () => {
  it('defaults to 账号安全 when the query carries no tab', () => {
    expect(parseSettingsTab(new URLSearchParams(''))).toBe('security');
  });

  it('falls back to 账号安全 for an unknown tab', () => {
    expect(parseSettingsTab(new URLSearchParams('tab=nope'))).toBe('security');
    expect(parseSettingsTab(new URLSearchParams('tab='))).toBe('security');
  });

  it('round-trips every known tab', () => {
    for (const entry of SETTINGS_TABS) {
      expect(parseSettingsTab(new URLSearchParams(`tab=${entry.key}`))).toBe(entry.key);
    }
    // 其它参数不影响解析。
    expect(parseSettingsTab(new URLSearchParams('foo=1&tab=sync'))).toBe('sync');
  });
});

describe('Layout 二级菜单 (SSR)', () => {
  it('renders the four settings entries under 设置 and highlights the current one', () => {
    const html = renderLayout({ active: 'settings', subTab: 'sync' });

    expect(html).toContain('class="nav-sub"');
    expect(html.split('nav-sub__item').length - 1).toBe(4);
    for (const label of Object.values(TAB_LABELS)) expect(html).toContain(`>${label}<`);

    // 一级「设置」+ 二级「规则同步」各一个 aria-current。
    expect(html.split('aria-current="page"').length - 1).toBe(2);
    const sub = html.slice(html.indexOf('class="nav-sub"'));
    expect(sub).toMatch(/nav-sub__item is-active" aria-current="page"/);
    const current = sub.indexOf('aria-current="page"');
    expect(sub.indexOf('>规则同步<')).toBeGreaterThan(current);
    // 当前项之后的下一个二级项没有 aria-current。
    expect(sub.lastIndexOf('nav-sub__item', current)).toBe(sub.indexOf('nav-sub__item is-active'));
  });

  it('keeps the top-level structure untouched on every other route', () => {
    const html = renderLayout({ active: 'profiles' });

    expect(html).not.toContain('nav-sub');
    expect(html).not.toContain('>规则同步<');
    expect(html).toContain('aria-label="主导航"');
    for (const label of Object.values(ROUTE_LABELS)) expect(html).toContain(`>${label}<`);
    // 一级项的高亮仍在「分流配置」上。
    expect(html).toContain('nav-item is-active" aria-current="page"');
  });

  it('renders first level only when no sub-navigation callback is given', () => {
    const html = renderLayout({ active: 'settings', onNavigateSub: undefined });

    expect(html).not.toContain('nav-sub');
    expect(html).toContain('>设置<');
  });

  it('defaults the highlighted sub entry to 账号安全', () => {
    const html = renderLayout({ active: 'settings', subTab: undefined });

    const sub = html.slice(html.indexOf('class="nav-sub"'));
    expect(sub.split('nav-sub__item is-active').length - 1).toBe(1);
    const current = sub.indexOf('nav-sub__item is-active');
    expect(current).toBeLessThan(sub.indexOf('>账号安全<'));
    expect(current).toBeLessThan(sub.indexOf('>服务状态<'));
  });
});

function renderSettingsPage(tab: SettingsTab): string {
  return renderToStaticMarkup(createElement(ToastProvider, null, createElement(SettingsPage, { tab })));
}

describe('SettingsPage 四个 pane (SSR)', () => {
  it('uses the tab label as the page header, with no description line', () => {
    for (const entry of SETTINGS_TABS) {
      const html = renderSettingsPage(entry.key);
      expect(html).toContain(`<h1 class="page-head__title">${entry.label}</h1>`);
      expect(html).not.toContain('page-head__desc');
      // 「数据与说明」是纯静态 pane：不留一个点了没反应的按钮；其余 pane 保留刷新。
      if (entry.key === 'about') expect(html).not.toContain('刷新状态');
      else expect(html).toContain('刷新状态');
    }
  });

  it('renders only the pane of the active tab', () => {
    // 「安全配置」四个字在数据说明的正文里也会出现，所以用首帧的加载行当 pane 标记。
    const SECURITY_MARKER = '正在读取安全配置';

    const security = renderSettingsPage('security');
    expect(security).toContain(SECURITY_MARKER);
    expect(security).not.toContain('规则同步');
    expect(security).not.toContain('数据说明');

    const status = renderSettingsPage('status');
    expect(status).toContain('订阅 / 配置 / 规则集');
    expect(status).not.toContain(SECURITY_MARKER);
    expect(status).not.toContain('重新读取');

    const sync = renderSettingsPage('sync');
    expect(sync).toContain('重新读取');
    expect(sync).toContain('还没有同步记录');
    expect(sync).not.toContain(SECURITY_MARKER);

    const about = renderSettingsPage('about');
    expect(about).toContain('<h2 class="card__title">数据说明</h2>');
    expect(about).toContain('<h2 class="card__title">关于</h2>');
    expect(about).not.toContain(SECURITY_MARKER);
    expect(about).not.toContain('重新读取');
  });
});
