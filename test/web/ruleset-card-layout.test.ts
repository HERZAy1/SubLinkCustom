/**
 * RulesetCard layout: the「N 条」count sits on the title row right after the ruleset name,
 * the card carries no「上游较旧」/「本地库」text badges anymore, upstream repository names
 * never reach the card (only「自定义」survives as a source badge), the footer shows either
 * the upstream date or the local sync date — never「上游时间未知」— every footer entry point
 * renders as one shared pill, and a custom ruleset exposes the 编辑 / 删除 entry points.
 * Built-in sets (`builtin/*`) are the exception on every axis: an exact count, a
 * 「本地内置」line instead of a date, and the normal 条目 / 人工条目 pills — but never 编辑 /
 * 删除 (they are not user-authored).
 *
 * Rendered with `react-dom/server` (the web test env is node, no jsdom) and driven by plain
 * props, so nothing is fetched and no handler is ever called. The stylesheet is read only to
 * pin the shared pill rule the components rely on.
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RuleSetMeta } from '../../src/shared/types';
import { RulesetCard } from '../../src/web/pages/catalog/RulesetCard';
import type { RulesetCardProps } from '../../src/web/pages/catalog/RulesetCard';

const STYLES = readFileSync(new URL('../../src/web/styles.css', import.meta.url), 'utf8');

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

/** Upstream date + byte size known — the count in this one is the「98 条」of the request. */
const UPSTREAM = set({
  key: 'blackmatrix7/YouTube',
  name: 'YouTube',
  entryCount: 98,
  upstreamUpdatedAt: '2026-05-01',
  bytes: 12 * 1024,
});
/** Synced locally, but the upstream publishes no date. */
const NO_UPSTREAM_DATE = set({
  key: 'loyalsoldier/ads',
  name: '广告与追踪拦截',
  source: 'loyalsoldier',
  entryCount: 3200,
});
/** Never synced at all. */
const NEVER_SYNCED = set({
  key: 'meta-rules/geoip-cn',
  name: 'CN IP（geoip）',
  source: 'meta-rules',
  delivery: 'mrs',
  entryCount: 0,
  fetchedAt: undefined,
});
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
/** Built-in set: no upstream, no sync run, no date — but a real, exact payload. */
const BUILTIN = set({
  key: 'builtin/microsoft-cn',
  name: 'Microsoft 中国',
  source: 'builtin',
  category: 'cloud',
  upstreamPath: '',
  entryCount: 104,
  bytes: 2816,
  upstreamUpdatedAt: undefined,
  fetchedAt: undefined,
});

function renderCard(target: RuleSetMeta, overrides: Partial<RulesetCardProps> = {}): string {
  const props: RulesetCardProps = {
    set: target,
    onPreview: () => undefined,
    onEditOverlay: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(RulesetCard, props));
}

/** Slice of the markup between `start` and `end` (both plain substrings, `end` optional). */
function between(html: string, start: string, end?: string): string {
  const from = html.indexOf(start);
  if (from < 0) return '';
  const rest = html.slice(from + start.length);
  if (end === undefined) return rest;
  const to = rest.indexOf(end);
  return to < 0 ? rest : rest.slice(0, to);
}

/** Class list of the footer button carrying exactly `label` as its text. */
function actionClasses(html: string, label: string): string[] {
  const match = html.match(new RegExp(`<button type="button" class="([^"]+)"[^>]*>${label}</button>`));
  return match?.[1]?.split(' ') ?? [];
}

describe('RulesetCard title row', () => {
  it('puts the rule count right after the ruleset name on the title row', () => {
    const html = renderCard(UPSTREAM);
    const head = between(html, 'ruleset-card__head', 'ruleset-card__badges');
    expect(head).toContain('YouTube');
    expect(head).toContain('98 条');
    // The count follows the name; it never drifts into the badge row.
    expect(head.indexOf('YouTube')).toBeLessThan(head.indexOf('98 条'));
    expect(head).toContain('ruleset-card__title');
  });

  it('keeps the count out of the badge row', () => {
    const html = renderCard(UPSTREAM);
    const badges = between(html, 'ruleset-card__badges', 'ruleset-card__foot');
    expect(badges).not.toContain('98 条');
  });

  it('shows the muted badge states for unknown / unsynced counts on the title row too', () => {
    expect(between(renderCard(NEVER_SYNCED), 'ruleset-card__head')).toContain('未同步');
    expect(renderCard(NEVER_SYNCED)).toContain('badge--warn');
  });
});

describe('RulesetCard source badge', () => {
  it('drops every upstream repository badge', () => {
    const youtube = renderCard(UPSTREAM);
    expect(youtube).not.toContain('>blackmatrix7<');
    const loyal = renderCard(NO_UPSTREAM_DATE);
    expect(loyal).not.toContain('>Loyalsoldier<');
    const meta = renderCard(NEVER_SYNCED);
    expect(meta).not.toContain('>MetaCubeX<');
    const builtin = renderCard(
      set({ key: 'builtin/private', name: '内置私有地址', source: 'builtin', category: 'base' }),
    );
    expect(builtin).not.toContain('>内置<');
  });

  it('keeps the「自定义」badge for user-authored rulesets', () => {
    const html = renderCard(CUSTOM);
    expect(html).toContain('>自定义<');
    expect(html).toContain('badge--muted');
  });

  it('keeps「人工 +N」and drops the「本地库」/「上游较旧」text badges', () => {
    // YouTube has a client-side geo code (GEOSITE,youtube) and this copy has an ancient
    // upstream date, so both removed badges would have rendered here.
    const html = renderCard({ ...UPSTREAM, overlayCount: 2, upstreamUpdatedAt: '2024-01-01' });
    expect(html).toContain('人工 +2');
    expect(html).not.toContain('本地库');
    expect(html).not.toContain('上游较旧');
    // The stale upstream date survives only as the footer date line, never as a hint.
    expect(html).toContain('上游 2024-01-01');
  });
});

describe('RulesetCard footer date', () => {
  it('shows the upstream date when the catalog knows it, moving the payload size into the tooltip', () => {
    const html = renderCard(UPSTREAM);
    const foot = between(html, 'ruleset-card__foot', 'ruleset-card__actions');
    // The visible line stays short: the four pills share it and must not truncate the date.
    expect(foot).toContain('>上游 2026-05-01<');
    expect(foot).not.toContain('上游 2026-05-01 · 12 KB');
    // The payload size is still one hover away.
    expect(foot).toContain('文件 12 KB');
    // The local sync time survives as the tooltip only, not as a second visible date.
    expect(foot).not.toContain('>本地同步');
    expect(foot).toContain('本地同步于 2026-11-26');
  });

  it('falls back to the local sync date when the upstream publishes none', () => {
    const html = renderCard(NO_UPSTREAM_DATE);
    const foot = between(html, 'ruleset-card__foot', 'ruleset-card__actions');
    expect(foot).toContain('>本地同步 2026-11-26<');
    expect(foot).not.toContain('上游时间未知');
    expect(foot).not.toContain('>上游 ');
  });

  it('says 未同步 when the ruleset was never fetched', () => {
    const html = renderCard(NEVER_SYNCED);
    const foot = between(html, 'ruleset-card__foot', 'ruleset-card__key');
    expect(foot).toContain('未同步');
    expect(foot).not.toContain('上游时间未知');
    expect(foot).not.toContain('本地同步');
  });
});

describe('RulesetCard footer pills', () => {
  it('renders every footer entry point with the shared pill class', () => {
    const custom = renderCard(CUSTOM, {
      onEditCustom: () => undefined,
      onDeleteCustom: () => undefined,
    });
    const upstream = renderCard(UPSTREAM);
    // The four actions keep their own class names (CSS + tests select them) *and* opt into
    // the one shared shape, so their geometry cannot drift apart.
    for (const [html, label, ownClass] of [
      [upstream, '人工条目', 'ruleset-card__overlay'],
      [custom, '编辑', 'ruleset-card__edit'],
      [custom, '删除', 'ruleset-card__delete'],
      [custom, '条目', 'ruleset-card__preview'],
    ] as const) {
      const classes = actionClasses(html, label);
      expect(classes, `${label} uses the shared pill`).toContain('ruleset-card__action');
      expect(classes, `${label} keeps its own class`).toContain(ownClass);
    }
  });

  it('styles that shared pill once, as a rounded 22px control', () => {
    const rule = STYLES.match(/\.ruleset-card__action \{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('border-radius: 999px');
    expect(rule).toContain('border: 1px solid var(--border-strong)');
    expect(rule).toContain('background: var(--card-soft)');
    expect(rule).toContain('height: 22px');
    expect(rule).toContain('padding: 0 10px');
    expect(rule).toContain('font-size: 11.5px');
    expect(rule).toContain('cursor: pointer');
    // The actions row tightens up for the pill row.
    expect(STYLES).toMatch(/\.ruleset-card__actions \{[^}]*gap: 6px/);
  });

  it('keeps「删除」danger-tinted and the preview pill neutral', () => {
    expect(STYLES).toMatch(/\.ruleset-card__delete \{[^}]*color: var\(--danger\)/);
    expect(STYLES).toMatch(/\.ruleset-card__delete \{[^}]*border-color: rgba\(239, 68, 68/);
    expect(STYLES).toMatch(/\.ruleset-card__delete:hover \{[^}]*border-color: var\(--danger\)/);
    // 「条目」adds no tint of its own: it rides the neutral shared pill.
    expect(STYLES).not.toMatch(/\.ruleset-card__preview \{[^}]*\}/);
  });
});

describe('RulesetCard custom actions', () => {
  it('offers 编辑 / 删除 on a custom card', () => {
    const html = renderCard(CUSTOM, { onEditCustom: () => undefined, onDeleteCustom: () => undefined });
    expect(html).toContain('>编辑<');
    expect(html).toContain('>删除<');
    expect(html).toContain('aria-label="编辑自定义规则集 我的 AI 服务"');
    expect(html).toContain('aria-label="删除自定义规则集 我的 AI 服务"');
    // 预览 stays, the「人工条目」entry point never appears on a custom set.
    expect(html).toContain('>条目<');
    expect(html).not.toContain('>人工条目<');
  });

  it('hides 编辑 / 删除 when the page passes no custom handlers', () => {
    const html = renderCard(CUSTOM);
    expect(html).not.toContain('>编辑<');
    expect(html).not.toContain('>删除<');
  });

  it('never renders 编辑 / 删除 on an upstream card', () => {
    const html = renderCard(UPSTREAM, { onEditCustom: () => undefined, onDeleteCustom: () => undefined });
    expect(html).not.toContain('>编辑<');
    expect(html).not.toContain('>删除<');
    expect(html).toContain('>人工条目<');
  });
});

describe('RulesetCard built-in sets', () => {
  it('shows the exact count instead of「未同步」', () => {
    const html = renderCard(BUILTIN);
    const head = between(html, 'ruleset-card__head', 'ruleset-card__foot');
    expect(head).toContain('104 条');
    expect(head).not.toContain('约 ');
    expect(head).not.toContain('未同步');
    expect(html).not.toContain('badge--warn');
  });

  it('replaces the sync / upstream date with where the entries come from', () => {
    const html = renderCard(BUILTIN);
    const foot = between(html, 'ruleset-card__foot', 'ruleset-card__key');
    expect(foot).toContain('内置域名清单');
    expect(foot).not.toContain('未同步');
    expect(foot).not.toContain('上游 ');
    expect(foot).not.toContain('本地同步');
  });

  it('keeps the 条目 and 人工条目 entry points, drops 编辑 / 删除', () => {
    const html = renderCard(BUILTIN, {
      onEditCustom: () => undefined,
      onDeleteCustom: () => undefined,
    });
    // 载荷是真的：可以预览条目，也可以像上游规则集一样加人工条目。
    expect(html).toContain('>条目<');
    expect(html).toContain('>人工条目<');
    // 但它不是用户自己建的列表，没有编辑 / 删除。
    expect(html).not.toContain('>编辑<');
    expect(html).not.toContain('>删除<');
  });
});
