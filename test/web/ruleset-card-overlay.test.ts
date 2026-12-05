/**
 * RulesetCard: the「人工 +N」badge and the「人工条目」entry point.
 *
 * Rendered with `react-dom/server` (the web test env is node — no jsdom), driven by plain
 * props, so this covers exactly what the card promises: the badge appears only for a
 * non-zero `overlayCount`, and `source === 'custom'` sets get no overlay entry point at all.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RuleSetMeta } from '../../src/shared/types';
import { RulesetCard } from '../../src/web/pages/catalog/RulesetCard';
import type { RulesetCardProps } from '../../src/web/pages/catalog/RulesetCard';

/** Catalog metadata for one set; `overlayCount` is the optional manual-entry count. */
function set(partial: Partial<RuleSetMeta> & Pick<RuleSetMeta, 'key'>): RuleSetMeta {
  return {
    name: partial.key,
    source: 'blackmatrix7',
    category: 'streaming',
    upstreamPath: partial.key,
    delivery: 'yaml-domain',
    kind: 'domain',
    entryCount: 120,
    fetchedAt: '2026-11-26T00:00:00.000Z',
    ...partial,
  };
}

const UPSTREAM = set({ key: 'blackmatrix7/YouTube', name: 'YouTube', overlayCount: 2 });
const UPSTREAM_PLAIN = set({ key: 'blackmatrix7/Netflix', name: 'Netflix' });
const CUSTOM = set({
  key: 'custom/my-ai',
  name: '我的 AI 服务',
  source: 'custom',
  delivery: 'yaml-classical',
  kind: 'classical',
  overlayCount: 3,
});

function renderCard(
  target: RuleSetMeta,
  overrides: Partial<RulesetCardProps> = {},
): string {
  const props: RulesetCardProps = {
    set: target,
    onPreview: () => undefined,
    onEditOverlay: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(RulesetCard, props));
}

describe('RulesetCard overlay badge', () => {
  it('shows「人工 +N」when the ruleset has manual entries', () => {
    const html = renderCard(UPSTREAM);
    expect(html).toContain('人工 +2');
    expect(html).toContain('badge--accent');
    // Tooltip explains what the count means and that upstream updates keep them.
    expect(html).toContain('手动追加');
  });

  it('shows nothing extra when overlayCount is missing or zero', () => {
    expect(renderCard(UPSTREAM_PLAIN)).not.toContain('人工 +');
    expect(renderCard(set({ key: 'blackmatrix7/Zero', overlayCount: 0 }))).not.toContain('人工 +');
    // The regular catalog badges are still there.
    expect(renderCard(UPSTREAM_PLAIN)).toContain('120 条');
  });

  it('never badges a custom ruleset, even if the API reported a count', () => {
    const html = renderCard(CUSTOM);
    expect(html).not.toContain('人工 +3');
    expect(html).not.toContain('badge--accent"');
  });
});

describe('RulesetCard overlay entry point', () => {
  it('offers「人工条目」for upstream rulesets', () => {
    const html = renderCard(UPSTREAM);
    expect(html).toContain('>人工条目<');
    expect(html).toContain('aria-label="编辑 YouTube 的人工条目"');
    // The preview button stays next to it.
    expect(html).toContain('>条目<');
  });

  it('hides the entry point on custom rulesets', () => {
    const html = renderCard(CUSTOM);
    expect(html).not.toContain('>人工条目<');
    expect(html).not.toContain('aria-label="编辑 我的 AI 服务 的人工条目"');
    expect(html).toContain('>条目<');
  });

  it('stays hidden when the page passes no overlay handler', () => {
    const props = { onEditOverlay: undefined };
    expect(renderCard(UPSTREAM, props)).not.toContain('>人工条目<');
    expect(renderCard(UPSTREAM, props)).toContain('>条目<');
  });
});
