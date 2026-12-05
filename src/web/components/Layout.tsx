/** Layout: fixed sidebar shell (brand, nav, logout) that collapses to top tabs under 720px. */
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { cx } from '../lib/cx';
import { ROUTE_LABELS } from '../hooks/useHashRoute';
import type { RouteName } from '../hooks/useHashRoute';
import { SETTINGS_TABS, settingsTabEntry } from '../lib/settingsTabs';
import type { SettingsTab } from '../lib/settingsTabs';
import { Button } from './Button';
import {
  IconCatalog,
  IconLogout,
  IconProfile,
  IconSettings,
  IconSubscriptions,
} from './Icons';

interface NavEntry {
  key: RouteName;
  label: string;
  icon: ReactNode;
}

const NAV: readonly NavEntry[] = [
  { key: 'subscriptions', label: ROUTE_LABELS.subscriptions, icon: <IconSubscriptions /> },
  { key: 'catalog', label: ROUTE_LABELS.catalog, icon: <IconCatalog /> },
  { key: 'profiles', label: ROUTE_LABELS.profiles, icon: <IconProfile /> },
  { key: 'settings', label: ROUTE_LABELS.settings, icon: <IconSettings /> },
];

export interface LayoutProps {
  active: RouteName;
  onNavigate: (route: RouteName) => void;
  onLogout: () => void;
  loggingOut?: boolean;
  version: string;
  children: ReactNode;
  /** 设置页当前的二级项（只在「设置」激活时参与标题与高亮）。 */
  subTab?: SettingsTab;
  /**
   * 设置页二级菜单的跳转回调：不传就只渲染一级导航，
   * 这样不关心二级菜单的旧用法（测试 / 嵌入）行为不变。
   */
  onNavigateSub?: (tab: SettingsTab) => void;
}

export function Layout({
  active,
  onNavigate,
  onLogout,
  loggingOut = false,
  version,
  children,
  subTab = 'security',
  onNavigateSub,
}: LayoutProps) {
  useEffect(() => {
    const title = active === 'settings' ? settingsTabEntry(subTab).label : ROUTE_LABELS[active];
    document.title = `${title} · SubLink Custom`;
  }, [active, subTab]);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="sidebar__brand">
          <span className="sidebar__mark" aria-hidden="true">
            S
          </span>
          <span className="sidebar__brand-text">
            <strong>SubLink</strong>
            <span className="sidebar__brand-dot" aria-hidden="true">
              ·
            </span>
            <span className="sidebar__brand-accent">Custom</span>
          </span>
        </div>

        <nav className="sidebar__nav" aria-label="主导航">
          {NAV.map((entry) => {
            const isActive = entry.key === active;
            return (
              <button
                key={entry.key}
                type="button"
                className={cx('nav-item', isActive && 'is-active')}
                aria-current={isActive ? 'page' : undefined}
                onClick={() => onNavigate(entry.key)}
              >
                <span className="nav-item__icon" aria-hidden="true">
                  {entry.icon}
                </span>
                <span className="nav-item__label">{entry.label}</span>
              </button>
            );
          })}
        </nav>

        {/* 二级菜单只属于「设置」：视觉上紧跟在它下面，≤720px 变成可横向滚动的 chip 行。 */}
        {active === 'settings' && onNavigateSub ? (
          <nav className="nav-sub" aria-label="设置分类">
            {SETTINGS_TABS.map((tab) => {
              const Icon = tab.icon;
              const current = tab.key === subTab;
              return (
                <button
                  key={tab.key}
                  type="button"
                  className={cx('nav-sub__item', current && 'is-active')}
                  aria-current={current ? 'page' : undefined}
                  onClick={() => onNavigateSub(tab.key)}
                >
                  <span className="nav-sub__icon" aria-hidden="true">
                    <Icon size={13} />
                  </span>
                  {tab.label}
                </button>
              );
            })}
          </nav>
        ) : null}

        <div className="sidebar__footer">
          <Button
            variant="ghost"
            size="sm"
            onClick={onLogout}
            loading={loggingOut}
            title="退出登录"
            aria-label="退出登录"
          >
            <IconLogout size={14} />
            <span className="btn__text">退出登录</span>
          </Button>
          <span className="sidebar__version" title="界面版本">
            v{version}
          </span>
        </div>
      </aside>

      <main className="main">
        <div className="content">{children}</div>
      </main>
    </div>
  );
}
