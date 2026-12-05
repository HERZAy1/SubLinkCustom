/**
 * Card 的折叠能力（分流配置页三张默认收起的卡片靠它）。
 *
 * 三种形态都用 `react-dom/server` 断言：折叠时 body 与 actions 根本不渲染（只有标题开关
 * + 摘要 + chevron），展开时反过来；非 `collapsible` 的卡片连 `card__toggle` 都不出现，
 * 旧的调用点行为不变。点击切换需要真实 DOM，静态渲染只能覆盖两种初始状态 ——
 * `defaultExpanded` 恰好就是按钮点下去后的那个状态。
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Card } from '../../src/web/components/Card';
import type { CardProps } from '../../src/web/components/Card';

const SUMMARY = '瘦配置 · 自动去重';
const ACTION = '新增分组';
const BODY = 'UDP 策略';

function renderCollapsible(overrides: Partial<CardProps> = {}): string {
  return renderToStaticMarkup(
    createElement(Card, {
      title: '生成选项',
      actions: createElement('button', { type: 'button' }, ACTION),
      summary: SUMMARY,
      collapsible: true,
      defaultExpanded: false,
      children: BODY,
      ...overrides,
    }),
  );
}

describe('Card (collapsible)', () => {
  it('starts folded: toggle off, body and actions unmounted, summary visible', () => {
    const html = renderCollapsible();

    // 标题行是 <h2> 里的 <button>，不是把 h2 塞进 button。
    expect(html).toContain('<h2 class="card__title card__title--toggle"><button type="button" class="card__toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('class="card__toggle-icon"');
    expect(html).toContain('card--collapsible');
    expect(html).toContain('is-collapsed');
    // 摘要出现，正文与 actions 不出现。
    expect(html).toContain(SUMMARY);
    expect(html).not.toContain(BODY);
    expect(html).not.toContain(ACTION);
    expect(html).not.toContain('class="card__body"');
    expect(html).not.toContain('class="card__actions"');
    // 折叠开关只需要 chevron + aria-expanded：没有「展开这一块」这类提示语。
    expect(html).not.toContain('title="展开这一块"');
  });

  it('defaultExpanded shows the body + actions and hides the summary', () => {
    const html = renderCollapsible({ defaultExpanded: true });

    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain('is-collapsed');
    expect(html).toContain('class="card__body"');
    expect(html).toContain(BODY);
    expect(html).toContain('class="card__actions"');
    expect(html).toContain(ACTION);
    // 展开态同样没有「收起这一块」提示语。
    expect(html).not.toContain('title="收起这一块"');
    // 摘要只在折叠时显示，展开后不重复。
    expect(html).not.toContain(SUMMARY);
  });

  it('keeps collapsible cards expanded when defaultExpanded is omitted', () => {
    const html = renderCollapsible({ defaultExpanded: undefined });

    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain(BODY);
    expect(html).not.toContain(SUMMARY);
  });

  it('keeps the label, chevron and summary inside one head-wide button', () => {
    const html = renderCollapsible();
    const head = html.slice(html.indexOf('<header class="card__head">'), html.indexOf('</header>'));
    const button = head.slice(head.indexOf('card__toggle'), head.indexOf('</button>'));

    // 标题 / 箭头 / 摘要都在同一个按钮里：点卡片头任意位置都能展开收起。
    expect(button).toContain('card__toggle-text');
    expect(button).toContain('生成选项');
    expect(button).toContain('card__toggle-icon');
    expect(button).toContain(SUMMARY);
    // 箭头紧跟文字，摘要在箭头之后（靠右），不是反过来。
    expect(button.indexOf('card__toggle-text')).toBeLessThan(button.indexOf('card__toggle-icon'));
    expect(button.indexOf('card__toggle-icon')).toBeLessThan(button.indexOf(SUMMARY));
  });

  it('points aria-controls at the id of the body it controls', () => {
    const folded = renderCollapsible();
    const bodyId = /aria-controls="([^"]+)"/.exec(folded)?.[1];

    expect(bodyId).toBeTruthy();
    // 折叠时 body 不渲染，但 aria-controls 已经指向它展开后会用的 id。
    expect(bodyId).not.toContain(':');
    const expanded = renderCollapsible({ defaultExpanded: true });
    expect(expanded).toContain(`id="${String(bodyId)}"`);
    expect(expanded).toContain(`aria-controls="${String(bodyId)}"`);
  });

  it('leaves plain cards byte-for-byte on the old markup path', () => {
    const html = renderToStaticMarkup(
      createElement(Card, {
        title: '基本信息',
        actions: createElement('button', { type: 'button' }, ACTION),
        footer: 'footer',
        children: BODY,
      }),
    );

    expect(html).not.toContain('card__toggle');
    expect(html).not.toContain('aria-expanded');
    expect(html).not.toContain('card__summary');
    expect(html).toContain('<h2 class="card__title">基本信息</h2>');
    // 标题即全部标题行：没有描述段落（`Card` 已经没有 description 入口）。
    expect(html).not.toContain('card__desc');
    expect(html).toContain('class="card__actions"');
    expect(html).toContain(ACTION);
    // 旧卡片不折叠，body 直接渲染，也不挂 aria-controls 需要的 id。
    expect(html).toContain(`<div class="card__body">${BODY}</div>`);
    expect(html).toContain('class="card__footer"');
    expect(html).not.toContain('id="card-');
  });
});
