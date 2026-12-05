/**
 * `api.catalog.getOverlay / setOverlay`: request shape against the fixed backend contract
 * (`GET /api/catalog/:key/overlay`, `PUT /api/catalog/:key/overlay` with `{ entries }`) and
 * the Chinese 400 message surfacing as a typed `ApiError` — that text is what the overlay
 * dialog shows in its `role="alert"` block. `fetch` is stubbed, no request leaves the process.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../../src/web/lib/api';
import type { RuleSetOverlayView } from '../../src/web/lib/api';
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

const OVERLAY: RuleSetOverlayView = {
  key: 'blackmatrix7/YouTube',
  entries: ['DOMAIN-SUFFIX,x.ai', 'IP-CIDR,1.2.3.0/24'],
  updatedAt: '2026-11-28T00:00:00.000Z',
};

describe('api.catalog.getOverlay', () => {
  it('GETs the overlay under the whole encoded key', async () => {
    stubFetch(() => jsonResponse(OVERLAY));

    const result = await api.catalog.getOverlay('blackmatrix7/YouTube');

    expect(result).toEqual(OVERLAY);
    expect(calls).toHaveLength(1);
    // The catalog key holds a `/`, so it is one encoded path segment.
    expect(calls[0]?.url).toBe('/api/catalog/blackmatrix7%2FYouTube/overlay');
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.body).toBeUndefined();
  });

  it('encodes keys with spaces', async () => {
    stubFetch(() => jsonResponse({ key: 'custom/my ai', entries: [] }));

    await api.catalog.getOverlay('custom/my ai');

    expect(calls[0]?.url).toBe('/api/catalog/custom%2Fmy%20ai/overlay');
  });
});

describe('api.catalog.setOverlay', () => {
  it('PUTs exactly `{ entries }` and returns the stored overlay', async () => {
    stubFetch(() => jsonResponse(OVERLAY));

    const entries = ['DOMAIN-SUFFIX,x.ai', 'IP-CIDR,1.2.3.0/24'];
    const result = await api.catalog.setOverlay('blackmatrix7/YouTube', entries);

    expect(result).toEqual(OVERLAY);
    expect(calls[0]?.url).toBe('/api/catalog/blackmatrix7%2FYouTube/overlay');
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.headers['Content-Type']).toBe('application/json');
    // The payload shape the dialog submits: one `entries` field, nothing else.
    expect(calls[0]?.body).toEqual({ entries });
    expect(Object.keys(calls[0]?.body as Record<string, unknown>)).toEqual(['entries']);
  });

  it('clears the overlay with an empty array', async () => {
    stubFetch(() => jsonResponse({ key: 'blackmatrix7/YouTube', entries: [] }));

    const result = await api.catalog.setOverlay('blackmatrix7/YouTube', []);

    expect(result.entries).toEqual([]);
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.body).toEqual({ entries: [] });
  });
});

describe('backend validation errors', () => {
  it('surfaces the Chinese 400 detail as the message the dialog renders', async () => {
    stubFetch(() =>
      jsonResponse({ error: 'bad_request', detail: '人工条目格式不正确：第 2 行缺少类型' }, 400),
    );

    const cause: unknown = await api.catalog
      .setOverlay('blackmatrix7/YouTube', ['DOMAIN-SUFFIX,x.ai', 'bad line'])
      .catch((error: unknown) => error);

    expect(cause).toBeInstanceOf(ApiError);
    const error = cause as ApiError;
    expect(error.status).toBe(400);
    expect(error.message).toBe('人工条目格式不正确：第 2 行缺少类型');
    // Exactly what lands in the dialog's `role="alert"` block.
    expect(toErrorMessage(error)).toBe('人工条目格式不正确：第 2 行缺少类型');
  });

  it('reports an unknown ruleset key as not found', async () => {
    stubFetch(() => jsonResponse({ error: 'not_found', detail: '规则集不存在: blackmatrix7/Gone' }, 404));

    const cause: unknown = await api.catalog
      .getOverlay('blackmatrix7/Gone')
      .catch((error: unknown) => error);

    expect(cause).toBeInstanceOf(ApiError);
    expect((cause as ApiError).status).toBe(404);
    expect((cause as ApiError).message).toBe('规则集不存在: blackmatrix7/Gone');
  });
});
