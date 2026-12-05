/**
 * RulesetOverlayForm markup: the body of the「人工条目」dialog, rendered with
 * `react-dom/server` (the web test env is node — no jsdom / testing-library) and driven by
 * plain props. Covers the live line counter, the append explanation, the second-step clear
 * confirmation, the server-side Chinese error message and the locked-while-saving state.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RulesetOverlayForm } from '../../src/web/pages/catalog/RulesetOverlayForm';
import type { RulesetOverlayFormProps } from '../../src/web/pages/catalog/RulesetOverlayForm';

function renderForm(overrides: Partial<RulesetOverlayFormProps> = {}): string {
  const props: RulesetOverlayFormProps = {
    formId: 'ruleset-overlay-form',
    rulesetName: 'YouTube',
    rulesetKey: 'blackmatrix7/YouTube',
    entriesText: 'DOMAIN-SUFFIX,x.ai\nIP-CIDR,1.2.3.0/24',
    savedCount: 0,
    onChange: () => undefined,
    onSubmit: () => undefined,
    onRetryLoad: () => undefined,
    onClearRequest: () => undefined,
    onClearConfirm: () => undefined,
    onClearCancel: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(RulesetOverlayForm, props));
}

describe('RulesetOverlayForm', () => {
  it('names the ruleset and its catalog key', () => {
    const html = renderForm();
    expect(html).toContain('id="ruleset-overlay-form"');
    expect(html).toContain('YouTube');
    expect(html).toContain('blackmatrix7/YouTube');
  });

  it('renders the one-rule-per-line textarea with the example hint', () => {
    const html = renderForm();
    expect(html).toContain('人工条目');
    expect(html).toContain('DOMAIN-SUFFIX,x.ai');
    expect(html).toContain('IP-CIDR,1.2.3.0/24');
    // The hint spells out both accepted shapes and that upstream updates keep them.
    expect(html).toContain('每行一条合法规则');
    expect(html).toContain('上游更新时不会被覆盖');
  });

  it('counts the typed lines live and flags de-duplicated rows', () => {
    expect(renderForm()).toContain('共 2 行 · 将保存 2 条人工条目');
    expect(
      renderForm({ entriesText: 'DOMAIN-SUFFIX,x.ai\nDOMAIN-KEYWORD,x\nDOMAIN-SUFFIX,x.ai\n' }),
    ).toContain('共 3 行 · 去重后 2 条人工条目');
    expect(renderForm({ entriesText: '' })).toContain('共 0 行 · 将保存 0 条人工条目');
  });

  it('explains the append model for an empty overlay and the existing count otherwise', () => {
    expect(renderForm()).toContain('这个规则集还没有人工条目');
    expect(renderForm({ savedCount: 2 })).toContain('该规则集现有 2 条人工条目');
    expect(renderForm({ savedCount: 2 })).toContain('整体替换');
  });

  it('only offers「清空全部人工条目」when something is stored', () => {
    expect(renderForm()).not.toContain('清空全部人工条目');
    expect(renderForm({ savedCount: 2 })).toContain('清空全部人工条目');
  });

  it('asks a second time before clearing every manual entry', () => {
    const idle = renderForm({ savedCount: 2 });
    expect(idle).not.toContain('role="alertdialog"');
    expect(idle).toContain('清空全部人工条目');

    const confirming = renderForm({ savedCount: 2, confirmingClear: true });
    expect(confirming).toContain('role="alertdialog"');
    expect(confirming).toContain('确定清空规则集「YouTube」的全部人工条目吗？');
    expect(confirming).toContain('无法撤销');
    // The trigger is replaced by 取消 / 确认清空, so a stray click cannot clear twice.
    expect(confirming).not.toContain('>清空全部人工条目<');
    expect(confirming).toContain('>取消<');
    expect(confirming).toContain('>确认清空<');
  });

  it('shows the backend Chinese error message inside the dialog', () => {
    const html = renderForm({ submitError: '人工条目格式不正确：第 2 行缺少类型' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('人工条目格式不正确：第 2 行缺少类型');
  });

  it('locks the textarea while the save request is in flight', () => {
    expect(renderForm({ disabled: true })).toContain('disabled=""');
    expect(renderForm()).not.toContain('disabled=""');
  });

  it('renders the prefill failure with a retry action', () => {
    const loading = renderForm({ loading: true });
    expect(loading).toContain('正在载入现有的人工条目…');

    const failed = renderForm({ loadError: '无法连接后端服务，请确认服务已启动' });
    expect(failed).toContain('读取现有人工条目失败');
    expect(failed).toContain('无法连接后端服务，请确认服务已启动');
    expect(failed).toContain('>重试<');
  });
});
