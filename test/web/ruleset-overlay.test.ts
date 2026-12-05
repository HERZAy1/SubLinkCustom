/**
 * Ruleset overlay helpers (`src/web/lib/overlays.ts`): which sets may carry manual entries,
 * how the card badge reads, how the textarea becomes the PUT payload, how the merged preview
 * is split for display, and the wording of the clear confirmation.
 */
import { describe, expect, it } from 'vitest';
import type { RuleSetMeta } from '../../src/shared/types';
import {
  OVERLAY_EMPTY_HINT,
  OVERLAY_ENTRIES_HINT,
  buildOverlayPayload,
  canEditOverlay,
  overlayBadgeLabel,
  overlayBadgeTitle,
  overlayClearedMessage,
  overlayClearPrompt,
  overlayCountLabel,
  overlayCountOf,
  overlayEntriesToText,
  overlayModalTitle,
  overlaySavedMessage,
  splitPreviewEntries,
} from '../../src/web/lib/overlays';

/** Catalog metadata for one set: `overlayCount` is optional, so it doubles as the badge input. */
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

describe('canEditOverlay', () => {
  it('offers the entry point to upstream rulesets only', () => {
    expect(canEditOverlay(UPSTREAM)).toBe(true);
    expect(canEditOverlay(UPSTREAM_PLAIN)).toBe(true);
    // Custom sets are authored by the user end to end — they never get an overlay.
    expect(canEditOverlay(CUSTOM)).toBe(false);
  });
});

describe('overlayCountOf', () => {
  it('reads the catalog field and normalises missing / invalid values to 0', () => {
    expect(overlayCountOf(UPSTREAM)).toBe(2);
    expect(overlayCountOf(UPSTREAM_PLAIN)).toBe(0);
    expect(overlayCountOf(set({ key: 'blackmatrix7/Zero', overlayCount: 0 }))).toBe(0);
    expect(overlayCountOf(set({ key: 'blackmatrix7/Negative', overlayCount: -4 }))).toBe(0);
    expect(overlayCountOf(set({ key: 'blackmatrix7/NaN', overlayCount: Number.NaN }))).toBe(0);
  });
});

describe('badge and dialog wording', () => {
  it('labels the manual-entry badge with the count', () => {
    expect(overlayBadgeLabel(2)).toBe('人工 +2');
    expect(overlayBadgeLabel(0)).toBe('人工 +0');
    expect(overlayBadgeTitle('YouTube', 2)).toContain('手动追加');
    expect(overlayBadgeTitle('YouTube', 2)).toContain('上游更新不会覆盖');
  });

  it('puts both the ruleset name and the catalog key in the dialog title', () => {
    const title = overlayModalTitle(UPSTREAM);
    expect(title).toContain('人工条目');
    expect(title).toContain('YouTube');
    expect(title).toContain('blackmatrix7/YouTube');
  });

  it('writes the toasts for both outcomes', () => {
    expect(overlaySavedMessage('YouTube', 2)).toBe('已为「YouTube」保存 2 条人工条目');
    expect(overlayClearedMessage('YouTube', 2)).toBe('已清空「YouTube」的 2 条人工条目');
    expect(overlayClearedMessage('YouTube', 0)).toBe('「YouTube」已没有人工条目');
  });
});

describe('overlay editor helpers', () => {
  it('prefills the textarea with one entry per line', () => {
    expect(overlayEntriesToText(['DOMAIN-SUFFIX,x.ai', 'IP-CIDR,1.2.3.0/24'])).toBe(
      'DOMAIN-SUFFIX,x.ai\nIP-CIDR,1.2.3.0/24',
    );
    expect(overlayEntriesToText([])).toBe('');
  });

  it('builds the exact PUT payload: trimmed, blanks dropped, duplicates kept once', () => {
    const text = '  DOMAIN-SUFFIX,x.ai \n\nIP-CIDR,1.2.3.0/24\nDOMAIN-SUFFIX,x.ai\n';
    expect(buildOverlayPayload(text)).toEqual({
      entries: ['DOMAIN-SUFFIX,x.ai', 'IP-CIDR,1.2.3.0/24'],
    });
  });

  it('builds the clearing payload as an empty array', () => {
    expect(buildOverlayPayload('')).toEqual({ entries: [] });
    expect(buildOverlayPayload('   \n\n')).toEqual({ entries: [] });
  });

  it('counts the lines live and flags de-duplicated rows', () => {
    expect(overlayCountLabel('DOMAIN-SUFFIX,x.ai\nIP-CIDR,1.2.3.0/24')).toBe(
      '共 2 行 · 将保存 2 条人工条目',
    );
    expect(overlayCountLabel('a\nb\na\n')).toBe('共 3 行 · 去重后 2 条人工条目');
    expect(overlayCountLabel('')).toBe('共 0 行 · 将保存 0 条人工条目');
  });

  it('explains what the editor does in Chinese', () => {
    expect(OVERLAY_ENTRIES_HINT).toContain('DOMAIN-SUFFIX,x.ai');
    expect(OVERLAY_ENTRIES_HINT).toContain('IP-CIDR,1.2.3.0/24');
    expect(OVERLAY_ENTRIES_HINT).toContain('上游更新时不会被覆盖');
    expect(OVERLAY_EMPTY_HINT).toContain('还没有人工条目');
  });
});

describe('overlayClearPrompt', () => {
  it('asks a second time before dropping every manual entry', () => {
    const prompt = overlayClearPrompt(UPSTREAM);
    expect(prompt.title).toBe('清空全部人工条目');
    expect(prompt.message).toContain('YouTube');
    expect(prompt.hint).toContain('无法撤销');
    expect(prompt.confirmLabel).toBe('确认清空');
    expect(prompt.danger).toBe(true);
  });
});

describe('splitPreviewEntries', () => {
  it('separates the manual lines from the upstream ones', () => {
    const split = splitPreviewEntries(
      ['DOMAIN-SUFFIX,googlevideo.com', 'DOMAIN-SUFFIX,x.ai'],
      ['DOMAIN-SUFFIX,x.ai'],
    );
    expect(split.manual).toEqual(['DOMAIN-SUFFIX,x.ai']);
    expect(split.upstream).toEqual(['DOMAIN-SUFFIX,googlevideo.com']);
  });

  it('leaves the preview untouched without manual entries', () => {
    const entries = ['DOMAIN-SUFFIX,googlevideo.com', 'DOMAIN-KEYWORD,youtube'];
    expect(splitPreviewEntries(entries)).toEqual({ manual: [], upstream: entries });
    expect(splitPreviewEntries(entries, [])).toEqual({ manual: [], upstream: entries });
  });

  it('drops blank manual lines and repeats but keeps the stored order', () => {
    const split = splitPreviewEntries(
      ['a', 'b', 'c'],
      ['b', ' ', 'b', 'a'],
    );
    expect(split.manual).toEqual(['b', 'a']);
    expect(split.upstream).toEqual(['c']);
  });
});
