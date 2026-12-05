/**
 * CustomRulesetForm markup: a controlled form rendered with `react-dom/server` (the web
 * test env is node — no jsdom / testing-library), driven by plain props. Covers the live
 * line counter, the client-side field errors, the disabled-while-saving state and the
 * server-side Chinese error message that must show inside the dialog.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { customCategoryOptions } from '../../src/web/lib/customRulesets';
import { CustomRulesetForm } from '../../src/web/pages/catalog/CustomRulesetForm';
import type { CustomRulesetFormProps } from '../../src/web/pages/catalog/CustomRulesetForm';

function renderForm(overrides: Partial<CustomRulesetFormProps> = {}): string {
  const props: CustomRulesetFormProps = {
    formId: 'custom-ruleset-form',
    draft: {
      name: '我的 AI 服务',
      category: 'ai',
      entriesText: 'DOMAIN-SUFFIX,x.ai\nDOMAIN-KEYWORD,openai',
    },
    categoryOptions: customCategoryOptions(),
    fieldErrors: {},
    onChange: () => undefined,
    onSubmit: () => undefined,
    onRetryLoad: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(CustomRulesetForm, props));
}

describe('CustomRulesetForm', () => {
  it('renders the name, the category select and the rules textarea', () => {
    const html = renderForm();
    expect(html).toContain('id="custom-ruleset-form"');
    expect(html).toContain('value="我的 AI 服务"');
    expect(html).toContain('DOMAIN-SUFFIX,x.ai');
    expect(html).toContain('DOMAIN-KEYWORD,openai');
    // Every category the catalog knows about is selectable, labelled with CATEGORY_LABELS.
    expect(html).toContain('AI 服务');
    expect(html).toContain('开发工具');
    expect(html).toContain('基础规则');
    expect(html).toContain('>其他<');
  });

  it('counts the typed lines live and flags de-duplicated lines', () => {
    expect(renderForm()).toContain('共 2 行 · 2 条规则');
    expect(
      renderForm({
        draft: { name: '重复条目', category: 'ai', entriesText: 'a\nb\na\n\n' },
      }),
    ).toContain('共 3 行 · 去重后 2 条规则');
    expect(
      renderForm({ draft: { name: '', category: 'ai', entriesText: '' } }),
    ).toContain('共 0 行 · 0 条规则');
  });

  it('shows the backend Chinese error message inside the dialog', () => {
    const html = renderForm({ submitError: '规则条目格式不正确：第 2 行缺少类型' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('规则条目格式不正确：第 2 行缺少类型');
  });

  it('shows the client-side field errors under the matching control', () => {
    const html = renderForm({
      fieldErrors: { name: '请填写规则集名称', entries: '请至少填写一条规则，每行一条' },
      draft: { name: '', category: 'ai', entriesText: '' },
    });
    expect(html).toContain('请填写规则集名称');
    expect(html).toContain('请至少填写一条规则，每行一条');
    expect(html).toContain('field__error');
    expect(html).toContain('aria-invalid="true"');
  });

  it('locks the controls while the save request is in flight', () => {
    const html = renderForm({ disabled: true });
    // Name input + category select + rules textarea are all disabled.
    expect(html.split('disabled=""').length - 1).toBeGreaterThanOrEqual(3);
    expect(renderForm().split('disabled=""').length - 1).toBe(0);
  });

  it('explains the prefill state and renders the retry action on failure', () => {
    const loading = renderForm({ loadingEntries: true });
    expect(loading).toContain('正在载入现有规则条目…');

    const failed = renderForm({ loadError: '无法连接后端服务，请确认服务已启动' });
    expect(failed).toContain('读取现有规则条目失败');
    expect(failed).toContain('无法连接后端服务，请确认服务已启动');
    expect(failed).toContain('>重试<');
  });

  it('warns when the set is longer than the preview limit', () => {
    const html = renderForm({ truncatedEntryCount: 800 });
    expect(html).toContain('该规则集共 800 条');
    expect(html).toContain('最多载入 500 条');
    expect(html).toContain('整体替换');
  });
});
