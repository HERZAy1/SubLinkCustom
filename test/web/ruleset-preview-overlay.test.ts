/**
 * RulesetPreviewBody: the merged preview (`GET /api/catalog/:key/preview`) must make the
 * manual overlay lines recognisable — its own「人工条目」section, one 人工 chip per row, and
 * the upstream lines listed separately. Rendered with `react-dom/server` (no DOM in the web
 * test env), so the portal-based dialog itself is not involved.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RuleSetPreview } from '../../src/web/lib/api';
import {
  RulesetPreviewBody,
  RulesetPreviewModal,
} from '../../src/web/pages/catalog/RulesetPreviewModal';
import type { RulesetPreviewBodyProps } from '../../src/web/pages/catalog/RulesetPreviewModal';

const MERGED: RuleSetPreview = {
  key: 'blackmatrix7/YouTube',
  delivery: 'yaml-domain',
  synced: true,
  entryCount: 3,
  entries: ['DOMAIN-SUFFIX,googlevideo.com', 'DOMAIN-SUFFIX,x.ai', 'IP-CIDR,1.2.3.0/24'],
  overlayEntries: ['DOMAIN-SUFFIX,x.ai', 'IP-CIDR,1.2.3.0/24'],
};

const UPSTREAM_ONLY: RuleSetPreview = {
  key: 'blackmatrix7/Netflix',
  delivery: 'yaml-domain',
  synced: true,
  entryCount: 1,
  entries: ['DOMAIN-SUFFIX,nflxvideo.net'],
};

function renderBody(overrides: Partial<RulesetPreviewBodyProps> = {}): string {
  const props: RulesetPreviewBodyProps = {
    rulesetKey: 'blackmatrix7/YouTube',
    loading: false,
    data: MERGED,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(RulesetPreviewBody, props));
}

function occurrences(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

describe('RulesetPreviewBody overlay annotation', () => {
  it('lists the manual entries in their own「人工条目」section', () => {
    const html = renderBody();
    expect(html).toContain('人工条目');
    expect(html).toContain('aria-label="人工条目"');
    // One 人工 chip per manual row.
    expect(occurrences(html, '>人工<')).toBe(2);
    expect(html).toContain('手动追加，上游更新不会覆盖');
    // The summary counts them.
    expect(html).toContain('其中人工 2 条');
  });

  it('keeps the upstream entries in the plain list, tagged as upstream', () => {
    const html = renderBody();
    expect(html).toContain('上游条目');
    expect(html).toContain('DOMAIN-SUFFIX,googlevideo.com');
    // A manual line is shown once, in the manual section — never duplicated in the pre block.
    const pre = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? '';
    expect(pre).toContain('DOMAIN-SUFFIX,googlevideo.com');
    expect(pre).not.toContain('DOMAIN-SUFFIX,x.ai');
  });

  it('renders exactly the old preview when the ruleset has no manual entries', () => {
    const html = renderBody({
      rulesetKey: 'blackmatrix7/Netflix',
      data: UPSTREAM_ONLY,
    });
    expect(html).not.toContain('人工条目');
    expect(html).not.toContain('上游条目');
    expect(html).not.toContain('其中人工');
    expect(html).toContain('DOMAIN-SUFFIX,nflxvideo.net');
    expect(html).toContain('共 1 条，显示前 1 条');
  });

  it('still annotates manual entries on an mrs set', () => {
    const html = renderBody({
      data: {
        key: 'meta-rules/geoip-cn',
        delivery: 'mrs',
        synced: true,
        entryCount: 0,
        entries: [],
        overlayEntries: ['DOMAIN-SUFFIX,x.ai'],
      },
    });
    expect(html).toContain('条目数未知');
    expect(html).toContain('aria-label="人工条目"');
    expect(html).toContain('DOMAIN-SUFFIX,x.ai');
  });

  it('keeps the loading / error / unsynced states and the empty hint', () => {
    expect(renderBody({ loading: true, data: undefined })).toContain('正在读取规则条目');

    const failed = renderBody({ error: '无法连接后端服务，请确认服务已启动', data: undefined });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('无法连接后端服务，请确认服务已启动');

    expect(renderBody({ data: { ...MERGED, synced: false, entries: [], entryCount: 0 } })).toContain(
      '该规则集还没有同步到本地',
    );
  });
});

describe('RulesetPreviewModal', () => {
  it('renders nothing while closed (the portal needs a DOM)', () => {
    // Guards the testability contract: the body above is the part unit tests drive.
    const html = renderToStaticMarkup(
      createElement(RulesetPreviewModal, {
        open: false,
        rulesetKey: 'blackmatrix7/YouTube',
        title: 'YouTube',
        onClose: () => undefined,
      }),
    );
    expect(html).toBe('');
  });
});
