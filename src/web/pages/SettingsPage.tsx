/**
 * SettingsPage: 设置页的一级 / 二级结构 —— 页头跟着二级项变，内容一次只渲染一个 pane。
 *
 * 四个 pane 各自取自己需要的接口（`security` 只读安全配置、`sync` 只读规则目录……），
 * 页头的「刷新状态」只是给当前 pane 递一个 `reloadSignal`，不会顺手把四个接口都拉一遍。
 * 二级项本身由 `Layout` 的侧边栏渲染（`?tab=` 深链接），这里只负责内容。
 */
import { useState } from 'react';
import { settingsTabEntry } from '../lib/settingsTabs';
import type { SettingsTab } from '../lib/settingsTabs';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { IconRefresh } from '../components/Icons';
import { SecuritySection } from './settings/SecuritySection';
import { ServiceStatusPane } from './settings/ServiceStatusPane';
import { RuleSyncPane } from './settings/RuleSyncPane';
import { AboutPane } from './settings/AboutPane';

export interface SettingsPageProps {
  /** 当前二级项（来自 `#/settings?tab=…`，由 `parseSettingsTab` 归一化）。 */
  tab: SettingsTab;
}

export function SettingsPage({ tab }: SettingsPageProps) {
  const entry = settingsTabEntry(tab);
  const [refreshSignal, setRefreshSignal] = useState(0);
  // 「数据与说明」是纯静态内容：留一个点了没反应的按钮比没有按钮更糟。
  const hasData = tab !== 'about';

  return (
    <div className="page">
      <PageHeader
        title={entry.label}
        actions={
          hasData ? (
            <Button variant="secondary" onClick={() => setRefreshSignal((value) => value + 1)}>
              <IconRefresh size={14} />
              刷新状态
            </Button>
          ) : undefined
        }
      />

      <div className="stack">
        {tab === 'security' ? <SecuritySection reloadSignal={refreshSignal} /> : null}
        {tab === 'status' ? <ServiceStatusPane reloadSignal={refreshSignal} /> : null}
        {tab === 'sync' ? <RuleSyncPane reloadSignal={refreshSignal} /> : null}
        {tab === 'about' ? <AboutPane /> : null}
      </div>
    </div>
  );
}
