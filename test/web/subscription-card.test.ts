/**
 * 订阅卡片的行操作与共用节点表。
 *
 * 「查看节点」取代了原来的启用 / 停用开关，所以这里同时断言「有按钮」和「没有开关」；
 * 节点表是分流配置预览与订阅「查看节点」共用的纯展示组件，断言三列内容与截断提示。
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NodeTable } from '../../src/web/components/NodeTable';
import { SubscriptionCard } from '../../src/web/pages/subscriptions/SubscriptionCard';
import type { PreviewNode, SubscriptionView } from '../../src/shared/types';

const SUB: SubscriptionView = {
  id: 'sub_test',
  label: '示例机场',
  sourceKind: 'url',
  sourceHint: 'https://airport.example.com/***',
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  status: 'ok',
  proxyCount: 2,
  protocols: { ss: 2 },
  hasHosts: false,
  format: 'clash',
  lastFetchAt: '2026-12-05T00:00:00.000Z',
  userinfo: { upload: 1, download: 2, total: 10, expire: 1900000000 },
  autoRefresh: { enabled: false, intervalMinutes: 360 },
} as SubscriptionView;

function renderCard(overrides: Partial<SubscriptionView> = {}): string {
  return renderToStaticMarkup(
    createElement(SubscriptionCard, {
      sub: { ...SUB, ...overrides },
      refreshing: false,
      autoSaving: false,
      onRefresh: () => undefined,
      onUpdate: () => undefined,
      onViewNodes: () => undefined,
      onAutoRefreshChange: () => undefined,
      onDelete: () => undefined,
    }),
  );
}

describe('SubscriptionCard — 行操作', () => {
  it('offers 查看节点 instead of the old enable switch', () => {
    const html = renderCard();
    expect(html).toContain('查看节点');
    // 原来的开关（含它的可访问名）彻底不在了；自动更新那个开关仍保留。
    expect(html).not.toContain('启用开关');
    expect(html).not.toContain('sub-card__toggle');
    expect(html).toContain('自动更新');
  });

  it('keeps traffic, expiry, node count and the source hint on the card', () => {
    const html = renderCard();
    expect(html).toContain('节点数');
    expect(html).toContain('流量');
    expect(html).toContain('到期');
    expect(html).toContain('https://airport.example.com/***');
    expect(html).toContain('更新');
    expect(html).toContain('刷新');
  });
});

describe('NodeTable', () => {
  const NODES: PreviewNode[] = [
    { name: '🇭🇰 香港 1', type: 'vless', subscription: '示例机场', features: ['TLS', 'REALITY', 'UDP'] },
    { name: '🇯🇵 日本 1', type: 'ss', subscription: '示例机场', features: [] },
  ];

  it('renders node / protocol / stack and an empty stack marker', () => {
    const html = renderToStaticMarkup(createElement(NodeTable, { nodes: NODES }));
    expect(html).toContain('节点');
    expect(html).toContain('协议');
    expect(html).toContain('技术栈');
    expect(html).toContain('🇭🇰 香港 1');
    expect(html).toContain('VLESS');
    expect(html).toContain('TLS');
    expect(html).toContain('REALITY');
    expect(html).toContain('UDP');
    expect(html).toContain('SS');
    // 技术栈为空时是破折号，不是空白单元格。
    expect(html).toContain('>—<');
    // 地址与端口永远不出现在这里。
    expect(html).not.toContain('airport.example');
  });

  it('caps the table and says how many nodes were left out', () => {
    const many: PreviewNode[] = Array.from({ length: 5 }, (_, index) => ({
      name: `节点 ${index + 1}`,
      type: 'ss',
      subscription: '示例机场',
      features: ['UDP'],
    }));
    const html = renderToStaticMarkup(createElement(NodeTable, { nodes: many, limit: 2 }));
    expect(html).toContain('节点 1');
    expect(html).toContain('节点 2');
    expect(html).not.toContain('节点 3');
    expect(html).toContain('仅显示前 2 个节点，共 5 个');
  });

  it('shows the caller-provided empty text instead of an empty table', () => {
    const html = renderToStaticMarkup(createElement(NodeTable, { nodes: [], emptyText: '这次抓取没有解析出节点。' }));
    expect(html).toContain('这次抓取没有解析出节点。');
    expect(html).not.toContain('<table');
  });
});
