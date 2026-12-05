/**
 * SubscriptionSourceForm markup: the shared body of 「新增订阅」/「更新订阅」 rendered with
 * `react-dom/server` (the web test env is node — no jsdom / testing-library), driven by
 * props. Covers the three source modes, the per-mode controls, the detection badge, the
 * field errors and the dialog-level note / server error.
 */
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SubscriptionSourceForm } from '../../src/web/pages/subscriptions/SubscriptionSourceForm';
import type {
  SourceDraft,
  SubscriptionSourceFormProps,
} from '../../src/web/pages/subscriptions/SubscriptionSourceForm';

const CLASH = ['proxies:', '  - {name: 香港01, server: node.example.com, port: 443, type: ss}'].join('\n');

const BASE_DRAFT: SourceDraft = {
  mode: 'url',
  label: '主机场',
  url: '',
  content: '',
  ua: '',
};

function renderForm(overrides: Partial<SubscriptionSourceFormProps> = {}): string {
  const props: SubscriptionSourceFormProps = {
    formId: 'add-subscription-form',
    draft: BASE_DRAFT,
    fieldErrors: {},
    submitLabel: '添加',
    onDraftChange: () => undefined,
    onPickFile: () => undefined,
    onSubmit: () => undefined,
    onCancel: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(SubscriptionSourceForm, props));
}

function occurrences(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

describe('SubscriptionSourceForm — 三种来源方式', () => {
  it('offers 订阅链接 / 粘贴内容 / 上传文件 and highlights the current one', () => {
    const html = renderForm();
    const segmented = html.slice(html.indexOf('class="segmented"'), html.indexOf('</div>', html.indexOf('class="segmented"')));
    expect(occurrences(segmented, 'segmented__item')).toBe(3);
    expect(segmented).toContain('订阅链接');
    expect(segmented).toContain('粘贴内容');
    expect(segmented).toContain('上传文件');
    // Exactly one item is pressed, and it is the URL one.
    expect(occurrences(html, 'aria-pressed="true"')).toBe(1);
    expect(html).toContain('aria-pressed="true">订阅链接<');
  });

  it('marks the pasted mode when the draft says so', () => {
    const html = renderForm({ draft: { ...BASE_DRAFT, mode: 'paste', content: CLASH } });
    expect(html).toContain('aria-pressed="true">粘贴内容<');
  });

  it('renders only the controls of the current mode', () => {
    const url = renderForm();
    expect(url).toContain('inputMode="url"');
    expect(url).not.toContain('<textarea');
    expect(url).not.toContain('dropzone');

    const paste = renderForm({ draft: { ...BASE_DRAFT, mode: 'paste', content: CLASH } });
    expect(paste).toContain('<textarea');
    expect(paste).toContain('香港01');
    expect(paste).not.toContain('dropzone');

    const file = renderForm({
      draft: {
        ...BASE_DRAFT,
        mode: 'file',
        content: CLASH,
        fileName: 'airport-2024.yaml',
        fileSize: 2048,
      },
    });
    expect(file).toContain('class="dropzone');
    expect(file).toContain('type="file"');
    expect(file).toContain('accept=".yaml,.yml,.txt,.json,.conf"');
    expect(file).not.toContain('<textarea');
  });

  it('keeps the file input in the tab order so keyboard users can pick a file', () => {
    const html = renderForm({ draft: { ...BASE_DRAFT, mode: 'file' } });
    // 视觉隐藏（clip）但仍然可聚焦：Tab 到它 + Enter/Space 打开原生选择框。
    expect(html).toContain('type="file"');
    expect(html).not.toContain('tabindex="-1"');
    expect(html).toContain('aria-label="配置文件"');
  });
});

describe('SubscriptionSourceForm — 文件模式', () => {
  it('shows the picked file name and size', () => {
    const html = renderForm({
      draft: {
        ...BASE_DRAFT,
        mode: 'file',
        content: CLASH,
        fileName: 'airport-2024.yaml',
        fileSize: 2048,
      },
    });
    expect(html).toContain('airport-2024.yaml');
    expect(html).toContain('2 KB');
    expect(html).toContain('移除');
  });

  it('invites the user to pick a file before one is chosen', () => {
    const html = renderForm({ draft: { ...BASE_DRAFT, mode: 'file' } });
    expect(html).toContain('点击选择文件，或把文件拖到这里');
    expect(html).toContain('最大 2 MB');
    expect(html).toContain('等待选择文件');
    expect(html).not.toContain('移除');
  });

  it('reads the file while the parent is loading it', () => {
    const html = renderForm({ draft: { ...BASE_DRAFT, mode: 'file' }, uploading: true });
    expect(html).toContain('读取中…');
    // The submit button is locked while the file is being read.
    expect(html).toContain('disabled=""');
  });

  it('shows the detection badge for the picked file text', () => {
    const html = renderForm({ draft: { ...BASE_DRAFT, mode: 'file', content: CLASH } });
    expect(html).toContain('识别为 Clash / mihomo 配置');
    expect(html).toContain('detect--ok');
  });
});

describe('SubscriptionSourceForm — 粘贴模式', () => {
  it('previews the detected format like the old dialog did', () => {
    const html = renderForm({ draft: { ...BASE_DRAFT, mode: 'paste', content: CLASH } });
    expect(html).toContain('识别为 Clash / mihomo 配置');
    expect(html).toContain('只会提取节点与 hosts 改写');
  });

  it('asks for content when nothing is pasted', () => {
    const html = renderForm({ draft: { ...BASE_DRAFT, mode: 'paste' } });
    expect(html).toContain('等待粘贴');
    expect(html).toContain('detect--muted');
  });
});

describe('SubscriptionSourceForm — 链接与提示文案', () => {
  it('keeps the label and UA fields in every mode', () => {
    for (const mode of ['url', 'paste', 'file'] as const) {
      const html = renderForm({ draft: { ...BASE_DRAFT, mode, content: CLASH } });
      expect(html, mode).toContain('value="主机场"');
      expect(html, mode).toContain('User-Agent（可选）');
    }
  });

  it('renders a URL hint only when the caller supplies one', () => {
    // 新增订阅不再带默认的解释句。
    expect(renderForm()).not.toContain('链接会被加密保存在本地');
    const update = renderForm({ urlHint: '填写新的订阅链接（不会显示当前链接）' });
    expect(update).toContain('填写新的订阅链接（不会显示当前链接）');
  });

  it('promises "keep the stored UA" instead of "auto detect" in 更新订阅', () => {
    // 新增：留空 = 自动探测；占位符说明语义，不再挂一整句解释。
    const add = renderForm();
    expect(add).toContain('留空自动探测');
    expect(add).not.toContain('会依次尝试常见客户端 UA');

    // 更新：留空 = 保留已存 UA，占位符也要跟着换，不能自相矛盾。
    const update = renderForm({ uaHint: '留空则保留这条订阅当前的 UA 设置；填写会覆盖它' });
    expect(update).toContain('留空则保留这条订阅当前的 UA 设置；填写会覆盖它');
    expect(update).toContain('留空保留当前 UA');
    expect(update).not.toContain('留空自动探测');
  });

  it('defines a visible focus ring for the drop zone (keyboard reachable)', () => {
    const styles = readFileSync(new URL('../../src/web/styles.css', import.meta.url), 'utf8');
    expect(styles).toMatch(/\.dropzone:focus-within \{[^}]*border-color: var\(--accent\)/);
    expect(styles).toMatch(/\.dropzone:focus-within \{[^}]*box-shadow: 0 0 0 3px/);
  });

  it('renders the dialog note above the fields', () => {
    const html = renderForm({ note: '这会把「主机场」的来源替换为下面的新来源' });
    expect(html).toContain('form__note');
    expect(html).toContain('这会把「主机场」的来源替换为下面的新来源');
    expect(html.indexOf('form__note')).toBeLessThan(html.indexOf('segmented'));
  });
});

describe('SubscriptionSourceForm — 错误与操作', () => {
  it('shows per-field errors next to the matching control', () => {
    const html = renderForm({
      draft: { ...BASE_DRAFT, mode: 'file' },
      fieldErrors: { label: '请填写标签，用于区分不同机场', file: '请选择配置文件' },
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain('请填写标签，用于区分不同机场');
    expect(html).toContain('请选择配置文件');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('dropzone--invalid');
  });

  it('shows the server rejection text inside the dialog', () => {
    const html = renderForm({ submitError: '未从内容中解析到节点：无法识别的订阅格式' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('未从内容中解析到节点：无法识别的订阅格式');
  });

  it('wires the form id, the submit button and the cancel action', () => {
    const html = renderForm({ formId: 'update-subscription-form', submitLabel: '保存并重新解析' });
    expect(html).toContain('id="update-subscription-form"');
    expect(html).toContain('type="submit"');
    expect(html).toContain('保存并重新解析');
    expect(html).toContain('>取消<');
    expect(html).toContain('form__actions');
  });
});
