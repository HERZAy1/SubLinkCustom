/**
 * 分流配置 app-group cards start expanded (GroupEditorCard): the whole editor —
 * 默认选择 / 启用 / 含 IP 规则 / 规则集 — is visible without a click, and the chevron folds the
 * card down to name + 启用 + 排序 + 删除. Expanded, the four toolbar controls sit in one row:
 * the 默认选择 label is inline (left of the select), the two switches follow it.
 *
 * The cards render no explanatory paragraphs and no hover tooltips either: the controls only
 * show their own labels (the 默认选择 candidates are visible in the select itself), so
 *「规则指向」 /「代理组：」 must not appear at all — neither as visible text nor as a title.
 *
 * Rendered with `react-dom/server` (node env, no jsdom). A round trip needs a click, which
 * static markup cannot do; the「折叠」case therefore renders the card with
 * `defaultExpanded: false`, i.e. exactly the state the toggle button switches to.
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ProfileGroup } from '../../src/shared/types';
import { buildTargetOptions, coreTargetOptions } from '../../src/web/lib/groups';
import { GroupEditorCard } from '../../src/web/pages/profile/GroupEditorCard';
import type { GroupEditorCardProps } from '../../src/web/pages/profile/GroupEditorCard';

const STYLES = readFileSync(new URL('../../src/web/styles.css', import.meta.url), 'utf8');

const GROUP: ProfileGroup = {
  id: 'g-youtube',
  name: 'YouTube',
  rulesetKeys: ['blackmatrix7/YouTube'],
  target: 'main',
  enabled: true,
  order: 10,
  includeIp: false,
};

const RULESET_NAMES = new Map([['blackmatrix7/YouTube', 'YouTube 规则集']]);

function renderGroupEditor(overrides: Partial<GroupEditorCardProps> = {}): string {
  const props: GroupEditorCardProps = {
    group: GROUP,
    index: 0,
    total: 2,
    targetOptions: coreTargetOptions(),
    rulesetNames: RULESET_NAMES,
    onPatch: () => undefined,
    onMove: () => undefined,
    onDelete: () => undefined,
    onRemoveRuleset: () => undefined,
    onPickRulesets: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(GroupEditorCard, props));
}

/** What a folded card is allowed to show. */
function expectFoldedOnly(html: string): void {
  // Group name + 启用 + 删除 + 排序.
  expect(html).toContain('YouTube');
  expect(html).toContain('role="switch"');
  expect(html).toContain('>启用<');
  expect(html).toContain('aria-label="删除分组 YouTube"');
  expect(html).toContain('title="上移"');
  expect(html).toContain('title="下移"');
  // Nothing else from the editor.
  expect(html).not.toContain('field__label">默认选择');
  expect(html).not.toContain('含 IP 规则');
  expect(html).not.toContain('添加规则集');
  expect(html).not.toContain('个规则集');
  expect(html).not.toContain('分组名称');
}

/** The explanatory paragraphs and tooltips are gone; only the controls' own labels remain. */
function expectNoExplanatoryText(html: string): void {
  expect(html).not.toContain('规则指向');
  expect(html).not.toContain('这里决定');
  expect(html).not.toContain('field__hint');
  expect(html).not.toContain('group-card__hint');
  expect(html).not.toMatch(/>代理组[：:]/);
  expect(html).not.toContain('title="代理组');
}

describe('GroupEditorCard (分流配置页)', () => {
  it('defaults to expanded with the full editor visible', () => {
    const html = renderGroupEditor();
    expect(html).not.toContain('is-collapsed');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="收起分组 YouTube"');
    expect(html).toContain('默认选择');
    expect(html).toContain('含 IP 规则');
    expect(html).toContain('添加规则集');
    expect(html).toContain('1 个规则集');
    expect(html).toContain('role="switch"');
    expect(html).toContain('>启用<');
    expect(html).toContain('aria-label="删除分组 YouTube"');
  });

  it('keeps no explanatory tooltips on the group controls', () => {
    const html = renderGroupEditor();
    expectNoExplanatoryText(html);
    // 代理组 / 启用 / 含 IP 规则不再挂「影响什么」的 title，控件只剩自己的标签。
    expect(html).not.toContain('title="停用后该分组');
    expect(html).not.toContain('title="开启后会带上');
    expect(html).not.toContain('title="把默认选择设为 REJECT');
    expect(html).not.toContain('title="添加或移除');
    // 图标按钮的可访问名（title + aria-label）保留。
    expect(html).toContain('title="上移"');
    expect(html).toContain('title="下移"');
    expect(html).toContain('title="删除分组"');
    // 全局自动选择组不再出现在默认选择的说明里。
    expect(html).not.toContain('全局自动测速');
  });

  it('keeps 默认选择 / 启用 / 含 IP 规则 in one toolbar row', () => {
    const html = renderGroupEditor();
    expect(html).toContain('class="field group-card__target"');
    expect(html).toContain('group-card__row');
    // Inline label first, then the select, then 启用, then 含 IP 规则 — one row, in order.
    const label = html.indexOf('>默认选择<');
    const select = html.indexOf('<select');
    const enable = html.indexOf('>启用<');
    const includeIp = html.indexOf('>含 IP 规则<');
    expect(label).toBeGreaterThan(-1);
    expect(select).toBeGreaterThan(label);
    expect(enable).toBeGreaterThan(select);
    expect(includeIp).toBeGreaterThan(enable);
    // The label sits inline inside the same field: its `</label>` is followed by the select.
    expect(html).toContain('</label><div class="select-wrap">');
  });

  it('lists every 默认选择 candidate, including each subscription pair', () => {
    const html = renderGroupEditor({
      targetOptions: buildTargetOptions({
        regions: [],
        subscriptions: [{ id: 'sub-kitty', label: '机场A', proxyCount: 12 }],
      }),
    });
    expect(html).toMatch(/<option value="main"[^>]*>Proxies<\/option>/);
    expect(html).toMatch(/<option value="direct">DIRECT<\/option>/);
    expect(html).toMatch(/<option value="reject">REJECT（阻断）<\/option>/);
    expect(html).toMatch(/<option value="sub:sub-kitty">机场A<\/option>/);
    expect(html).toMatch(/<option value="subauto:sub-kitty">机场A Auto<\/option>/);
  });

  it('still folds down to name / 启用 / 删除 / 排序', () => {
    const html = renderGroupEditor({ defaultExpanded: false });
    expect(html).toContain('is-collapsed');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="展开分组 YouTube"');
    expectFoldedOnly(html);
    expectNoExplanatoryText(html);
    // 折叠态也不再提示「点右侧箭头展开编辑」：箭头 + aria-expanded 已经说明了一切。
    expect(html).not.toContain('点右侧箭头展开编辑');
    expect(html).not.toContain('展开这个分组');
  });

  it('surfaces the duplicate-name error of a folded card', () => {
    const html = renderGroupEditor({ nameError: '组名不能重复', defaultExpanded: false });
    expect(html).toContain('组名不能重复');
    // Still folded: the name input of the expanded editor is not there.
    expect(html).not.toContain('分组名称');
  });
});

describe('GroupEditorCard 工具栏布局 (styles.css)', () => {
  it('lays the four controls out as one wrapping flex row', () => {
    expect(STYLES).toMatch(/\.group-card__row\s*\{[^}]*display:\s*flex/);
    expect(STYLES).toMatch(/\.group-card__row\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(STYLES).toMatch(/\.group-card__row\s*\{[^}]*align-items:\s*center/);
    // Label left, select right — the stacked `.field` default is overridden.
    expect(STYLES).toMatch(/\.group-card__target\s*\{[^}]*flex-direction:\s*row/);
    // The switches hug their labels instead of filling a grid column.
    expect(STYLES).toMatch(/\.group-card__row > \.switch\s*\{[^}]*width:\s*auto/);
    expect(STYLES).toMatch(/\.group-card__row > \.switch\s*\{[^}]*flex:\s*0 0 auto/);
  });

  it('shrinks the select instead of the shared .switch base rule', () => {
    expect(STYLES).toMatch(/\.group-card__target \.select-wrap\s*\{[^}]*min-width:\s*0/);
    // `.switch` itself stays the full-width form row used by the option grid.
    expect(STYLES).toMatch(/^\.switch\s*\{[^}]*width:\s*100%/m);
  });

  it('wraps on a narrow screen instead of overflowing', () => {
    const narrow = STYLES.slice(STYLES.indexOf('@media (max-width: 900px)'));
    const block = narrow.slice(0, narrow.indexOf('@media (max-width: 720px)'));
    expect(block).toContain('.group-card__target');
    expect(block).not.toContain('grid-template-columns');
  });
});
