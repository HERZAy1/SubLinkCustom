/**
 * `api.catalog.createCustom / updateCustom / deleteCustom`: request shape against the fixed
 * backend contract, and the Chinese 400 message surfacing as a typed `ApiError` (that text
 * is what the editor dialog shows). `fetch` is stubbed — no request leaves the process.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuleSetMeta } from '../../src/shared/types';
import { ApiError, api } from '../../src/web/lib/api';
import { toErrorMessage } from '../../src/web/lib/errors';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

let calls: RecordedCall[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function stubFetch(handler: (call: RecordedCall) => Response): void {
  calls = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : undefined;
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...((init?.headers as Record<string, string> | undefined) ?? {}) },
      ...(raw !== undefined ? { body: JSON.parse(raw) as unknown } : {}),
    };
    calls.push(call);
    return handler(call);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function customSet(partial: Partial<RuleSetMeta> & Pick<RuleSetMeta, 'key'>): RuleSetMeta {
  return {
    name: partial.key,
    source: 'custom',
    category: 'ai',
    upstreamPath: `custom/${partial.key}.txt`,
    delivery: 'yaml-classical',
    kind: 'classical',
    entryCount: 2,
    ...partial,
  };
}

const CREATED = customSet({ key: 'custom/my-ai', name: '我的 AI 服务', entryCount: 2 });
const ENTRIES = ['DOMAIN-SUFFIX,x.ai', 'DOMAIN-KEYWORD,openai'];

describe('api.catalog.createCustom', () => {
  it('POSTs the payload to /api/catalog/custom and returns the stored set', async () => {
    stubFetch(() => jsonResponse({ set: CREATED }, 201));

    const result = await api.catalog.createCustom({
      name: '我的 AI 服务',
      category: 'ai',
      entries: ENTRIES,
    });

    expect(result.set).toEqual(CREATED);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/catalog/custom');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['Content-Type']).toBe('application/json');
    expect(calls[0]?.body).toEqual({ name: '我的 AI 服务', category: 'ai', entries: ENTRIES });
  });

  it('keeps the body optional-field free when the caller omits the category', async () => {
    stubFetch(() => jsonResponse({ set: CREATED }, 201));

    await api.catalog.createCustom({ name: '只有名称和条目', entries: ENTRIES });

    expect(calls[0]?.body).toEqual({ name: '只有名称和条目', entries: ENTRIES });
  });
});

describe('api.catalog.updateCustom', () => {
  it('PUTs the patch to the encoded key', async () => {
    stubFetch(() => jsonResponse({ set: CREATED }));

    const result = await api.catalog.updateCustom('custom/my ai', {
      name: '改名后',
      category: 'dev',
      entries: ENTRIES,
    });

    expect(result.set).toEqual(CREATED);
    expect(calls[0]?.url).toBe('/api/catalog/custom/custom%2Fmy%20ai');
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toEqual({ name: '改名后', category: 'dev', entries: ENTRIES });
  });

  it('accepts a partial patch', async () => {
    stubFetch(() => jsonResponse({ set: CREATED }));

    await api.catalog.updateCustom(CREATED.key, { entries: ['DOMAIN-SUFFIX,y.ai'] });

    expect(calls[0]?.body).toEqual({ entries: ['DOMAIN-SUFFIX,y.ai'] });
  });
});

describe('api.catalog.deleteCustom', () => {
  it('DELETEs the encoded key and resolves without a body', async () => {
    stubFetch(() => jsonResponse({ deleted: true }));

    await expect(api.catalog.deleteCustom('custom/my ai')).resolves.toBeUndefined();

    expect(calls[0]?.url).toBe('/api/catalog/custom/custom%2Fmy%20ai');
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.body).toBeUndefined();
  });
});

describe('backend validation errors', () => {
  it('surfaces the Chinese 400 detail as the error message the dialog shows', async () => {
    stubFetch(() =>
      jsonResponse({ error: 'bad_request', detail: '规则条目格式不正确：第 2 行缺少类型' }, 400),
    );

    const cause: unknown = await api.catalog
      .createCustom({ name: '坏的规则集', entries: ['DOMAIN-SUFFIX,x.ai', 'bad line'] })
      .catch((error: unknown) => error);

    expect(cause).toBeInstanceOf(ApiError);
    const error = cause as ApiError;
    expect(error.status).toBe(400);
    expect(error.message).toBe('规则条目格式不正确：第 2 行缺少类型');
    // That is exactly what the editor renders inside the dialog alert.
    expect(toErrorMessage(error)).toBe('规则条目格式不正确：第 2 行缺少类型');
  });

  it('reports a missing custom set on update as not found', async () => {
    stubFetch(() => jsonResponse({ error: 'not_found', detail: '规则集不存在: custom/gone' }, 404));

    const cause: unknown = await api.catalog
      .updateCustom('custom/gone', { name: 'x' })
      .catch((error: unknown) => error);

    expect(cause).toBeInstanceOf(ApiError);
    expect((cause as ApiError).status).toBe(404);
    expect((cause as ApiError).message).toBe('规则集不存在: custom/gone');
  });
});
