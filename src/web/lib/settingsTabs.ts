/**
 * Settings second-level menu: pure data plus the hash-query parser.
 *
 * Both the sidebar (`Layout`) and the page (`SettingsPage`) read this list, so the
 * labels cannot drift apart; keeping it free of state lets the SSR tests assert the
 * label and the `?tab=` fallback without rendering a page.
 */
import type { ComponentType } from 'react';
import type { IconProps } from '../components/Icons';
import { IconCloud, IconDatabase, IconInfo, IconShield } from '../components/Icons';

export type SettingsTab = 'security' | 'status' | 'sync' | 'about';

export interface SettingsTabEntry {
  key: SettingsTab;
  label: string;
  icon: ComponentType<IconProps>;
}

const DEFAULT_TAB: SettingsTabEntry = {
  key: 'security',
  label: '账号安全',
  icon: IconShield,
};

/** 顺序即侧边栏顺序；`security` 是深链接缺失或未知时的落点。 */
export const SETTINGS_TABS: readonly SettingsTabEntry[] = [
  DEFAULT_TAB,
  {
    key: 'status',
    label: '服务状态',
    icon: IconCloud,
  },
  {
    key: 'sync',
    label: '规则同步',
    icon: IconDatabase,
  },
  {
    key: 'about',
    label: '数据与说明',
    icon: IconInfo,
  },
];

/** `#/settings?tab=sync` → `'sync'`；缺失或未知一律落到账号安全。 */
export function parseSettingsTab(params: URLSearchParams): SettingsTab {
  const raw = params.get('tab');
  return SETTINGS_TABS.find((entry) => entry.key === raw)?.key ?? DEFAULT_TAB.key;
}

export function settingsTabEntry(tab: SettingsTab): SettingsTabEntry {
  return SETTINGS_TABS.find((entry) => entry.key === tab) ?? DEFAULT_TAB;
}
