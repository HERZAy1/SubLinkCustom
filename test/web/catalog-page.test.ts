/**
 * CatalogPage composition: custom rulesets live in the rule grid (there is no separate
 * 「自定义规则集」block anymore), the create entry sits in the page toolbar next to
 * 「全量同步」, the source filter only offers 「全部 / 自定义」, app groups are managed
 * on the 分流配置 page only — the library keeps no group panel and no ruleset selection —
 * and the result grid plays a short, staggered entry animation when a top filter changes.
 *
 * The web test env is node, so `renderToStaticMarkup` is used and the page's single data
 * hook is stubbed (`useResource` would otherwise need effects, which SSR never runs).
 * Everything else — filters, grid, cards, header — is the real page.
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CatalogResponse, RuleCategory, RuleSetMeta } from '../../src/shared/types';
import { CatalogPage } from '../../src/web/pages/CatalogPage';

/** Shared with the module factory below (hoisted above the imports by vitest). */
const state = vi.hoisted(() => ({ calls: 0, catalog: null as unknown }));

vi.mock('../../src/web/hooks/useResource', () => ({
  useResource: () => {
    state.calls += 1;
    if (state.calls > 1) throw new Error('CatalogPage 只应加载 catalog 一个资源');
    return {
      data: state.catalog,
      error: undefined,
      loading: false,
      reload: () => undefined,
    };
  },
}));

vi.mock('../../src/web/state/toast', () => ({
  useToast: () => ({
    push: () => undefined,
    success: () => undefined,
    error: () => undefined,
    info: () => undefined,
    warning: () => undefined,
    dismiss: () => undefined,
  }),
}));

function set(partial: Partial<RuleSetMeta> & Pick<RuleSetMeta, 'key'>): RuleSetMeta {
  return {
    name: partial.key,
    source: 'blackmatrix7',
    category: 'streaming',
    upstreamPath: partial.key,
    delivery: 'yaml-domain',
    kind: 'domain',
    entryCount: 98,
    fetchedAt: '2026-11-26',
    ...partial,
  };
}

const YOUTUBE = set({ key: 'blackmatrix7/YouTube', name: 'YouTube', entryCount: 98 });
const LOYAL = set({
  key: 'loyalsoldier/reject',
  name: '广告与追踪拦截',
  source: 'loyalsoldier',
  category: 'base',
  entryCount: 3200,
});
/** Synced mrs binary → no usable count → hidden by default. */
const MRS = set({
  key: 'meta-rules/geosite-netflix',
  name: 'Netflix（geosite）',
  source: 'meta-rules',
  delivery: 'mrs',
  entryCount: 0,
  bytes: 1400,
});
/** A user-authored set: it must show up in the grid even though it has no upstream date. */
const CUSTOM = set({
  key: 'custom/my-ai',
  name: '我的 AI 服务',
  source: 'custom',
  category: 'ai',
  delivery: 'yaml-classical',
  kind: 'classical',
  entryCount: 12,
  upstreamUpdatedAt: undefined,
  fetchedAt: '2026-11-20',
});

const CATALOG: CatalogResponse = {
  sets: [YOUTUBE, LOYAL, MRS, CUSTOM],
  categories: [],
  sources: [],
  baseKeys: { ads: LOYAL.key },
};

function renderPage(): string {
  return renderToStaticMarkup(createElement(CatalogPage));
}

/** Slice of the markup between `start` and `end` (both plain substrings). */
function between(html: string, start: string, end: string): string {
  const from = html.indexOf(start);
  if (from < 0) return '';
  const rest = html.slice(from + start.length);
  const to = rest.indexOf(end);
  return to < 0 ? rest : rest.slice(0, to);
}

function occurrences(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

beforeEach(() => {
  state.calls = 0;
  state.catalog = CATALOG;
});

describe('CatalogPage header', () => {
  it('offers「新建自定义规则集」in the page header, next to「全量同步」', () => {
    const html = renderPage();
    const actions = between(html, 'page-head__actions', 'class="toolbar"');
    expect(actions).toContain('新建自定义规则集');
    expect(actions).toContain('全量同步');
    // One create button in the toolbar row; the removed block used to own a second one.
    expect(occurrences(actions, '新建自定义规则集')).toBe(1);
    expect(html).not.toContain('还没有自定义规则集');
  });

  it('keeps the title and drops the long description paragraph', () => {
    const html = renderPage();
    const header = between(html, '<header class="page-head">', '</header>');
    expect(header).toContain('class="page-head__title">规则库<');
    // No description paragraph in the header at all — not just a shortened one.
    expect(header).not.toContain('page-head__desc');
    expect(header).not.toContain('来自三个上游仓库');
    expect(header).not.toContain('App 级规则集');
  });

  it('loads exactly one resource: the catalog', () => {
    renderPage();
    expect(state.calls).toBe(1);
  });
});

describe('CatalogPage filters', () => {
  it('only filters by「全部 / 自定义」in the source row', () => {
    const html = renderPage();
    const row = between(html, 'filter-row__label">来源', 'filter-row__label">分类');
    expect(row).not.toBe('');
    expect(row).toContain('chip__label">全部<');
    expect(row).toContain('chip__label">自定义<');
    // Exactly two chips — no upstream repository chips anymore.
    expect(occurrences(row, '<button type="button" class="chip')).toBe(2);
    expect(row).not.toContain('Loyalsoldier');
    expect(row).not.toContain('MetaCubeX');
    expect(row).not.toContain('>内置<');
    expect(row).not.toContain('blackmatrix7');
  });

  it('explains the hidden count-less sets without claiming usage information', () => {
    const html = renderPage();
    expect(html).toContain('默认隐藏（mrs 二进制不携带条数，不是空集）');
    // The page no longer loads profiles, so it must not claim what the current profile uses.
    expect(html).not.toContain('正被当前配置使用');
  });

  it('never counts a built-in set as「未同步」', () => {
    const builtin = set({
      key: 'builtin/microsoft-cn',
      name: 'Microsoft 中国',
      source: 'builtin',
      category: 'cloud',
      upstreamPath: '',
      entryCount: 104,
      fetchedAt: undefined,
    });
    state.catalog = { sets: [YOUTUBE, builtin], categories: [], sources: [], baseKeys: {} };

    const html = renderPage();
    // 卡片照常列出，并说明它是本地内置的（不是「未同步」）；条数是精确值。
    expect(html).toContain('Microsoft 中国');
    expect(html).toContain('内置域名清单');
    expect(html).toContain('104 条');
    expect(html).not.toContain('未同步 <strong class="text-strong">1</strong>');
    expect(between(html, 'toolbar__stats', 'filter-row')).toContain(
      '未同步 <strong class="text-strong">0</strong>',
    );
  });
});

describe('CatalogPage grid', () => {
  it('lists custom rulesets in the rule grid instead of a separate block', () => {
    const html = renderPage();
    // No dedicated「自定义规则集」card / list anymore.
    expect(html).not.toContain('custom-sets');
    expect(html).not.toContain('custom-set-list');
    expect(html).not.toContain('还没有自定义规则集');
    // The custom set is a normal card inside a ruleset grid.
    const grids = html.split('class="ruleset-grid"').slice(1);
    expect(grids.length).toBeGreaterThan(0);
    expect(grids.some((grid) => grid.includes('我的 AI 服务'))).toBe(true);
  });

  it('gives the custom card its 编辑 / 删除 actions and keeps upstream labels off the cards', () => {
    const html = renderPage();
    expect(html).toContain('aria-label="编辑自定义规则集 我的 AI 服务"');
    expect(html).toContain('aria-label="删除自定义规则集 我的 AI 服务"');
    // No upstream repository badge anywhere (the raw key tooltip is fine).
    expect(html).not.toContain('>Loyalsoldier<');
    expect(html).not.toContain('>MetaCubeX<');
    expect(html).not.toContain('>blackmatrix7<');
  });

  it('keeps hiding the count-less mrs rulesets by default', () => {
    const html = renderPage();
    expect(html).not.toContain('Netflix（geosite）');
    // The toggle that reveals them stays available.
    expect(html).toContain('条目未知的规则集');
  });

  it('renders no app-group module and no ruleset selection controls', () => {
    const html = renderPage();
    expect(html).not.toContain('应用组');
    expect(html).not.toContain('app-group');
    expect(html).not.toContain('selection-bar');
    expect(html).not.toContain('已选');
    // No per-card checkboxes: selection only existed to build groups.
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain('新建分组');
    expect(html).not.toContain('加入应用组');
  });
});

describe('CatalogPage result-grid entry animation', () => {
  /** `animation-delay` values rendered on the category sections, in document order. */
  function sectionDelays(html: string): number[] {
    return [...html.matchAll(/class="catalog-section" style="animation-delay:(\d+)ms"/g)].map((match) =>
      Number(match[1]),
    );
  }

  it('stages the category sections in small steps', () => {
    const html = renderPage();
    // The animated container is the results grid itself, not the whole page.
    expect(html).toContain('class="catalog-sections"');
    const delays = sectionDelays(html);
    expect(delays.length).toBeGreaterThan(1);
    expect(delays[0]).toBe(0);
    expect(delays[1]).toBe(30);
  });

  it('caps the stagger so a long result list never feels slow', () => {
    // Eight categories — enough to walk past the 5-step cap.
    const catalog: CatalogResponse = {
      sets: ['base', 'streaming', 'ai', 'social', 'game', 'dev', 'shopping', 'finance'].map(
        (category, index) =>
          set({
            key: `blackmatrix7/set-${index}`,
            name: `规则集 ${index}`,
            category: category as RuleCategory,
          }),
      ),
      categories: [],
      sources: [],
      baseKeys: { ads: LOYAL.key },
    };
    state.catalog = catalog;

    const delays = sectionDelays(renderPage());
    expect(delays).toEqual([0, 30, 60, 90, 120, 150, 150, 150]);
  });

  it('defines the entry animation and drops it for reduced motion', () => {
    const styles = readFileSync(new URL('../../src/web/styles.css', import.meta.url), 'utf8');
    expect(styles).toMatch(/\.catalog-sections \{[^}]*animation: catalog-grid-in 0\.2s ease-out/);
    expect(styles).toMatch(/\.catalog-section \{[^}]*animation: catalog-section-in 0\.2s ease-out/);
    expect(styles).toMatch(/@keyframes catalog-grid-in \{[^}]*opacity: 0[^}]*translateY\(5px\)/);
    expect(styles).toMatch(/@keyframes catalog-section-in \{[^}]*opacity: 0[^}]*translateY\(7px\)/);
    expect(styles).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[^@]*\.catalog-sections[^@]*animation: none/,
    );
  });
});
