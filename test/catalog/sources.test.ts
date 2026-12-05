import { describe, expect, it } from 'vitest';
import {
  MAX_PAYLOAD_BYTES,
  UpstreamError,
  byteLengthOf,
  describeError,
  fetchUpstream,
  headerValue,
  isHttpUrl,
  orderUrls,
  parseHttpDate,
  redactUrl,
  redactUrlInText,
  sourceUrls,
} from '../../src/server/catalog/sources.js';
import { ConditionalFakeFetcher, FakeFetcher, delay, payloadDoc, primaryUrl } from './helpers.js';

const JS_DELIVR = primaryUrl('loyalsoldier', 'gfw.txt');
const RAW = 'https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/gfw.txt';

describe('sourceUrls', () => {
  it('puts jsDelivr first and keeps raw.githubusercontent as the fallback', () => {
    expect(sourceUrls('loyalsoldier', 'gfw.txt')).toEqual([JS_DELIVR, RAW]);
    expect(sourceUrls('blackmatrix7', 'rule/Clash/YouTube/YouTube.yaml')[0]).toContain('cdn.jsdelivr.net');
    expect(sourceUrls('meta-rules', 'geo/geosite/cn.mrs')[0]).toContain('cdn.jsdelivr.net');
  });

  it('drops non-http schemes (builtin/custom payloads never leave the process)', () => {
    expect(sourceUrls('builtin', 'base/private.yaml')).toEqual([]);
    expect(sourceUrls('custom', 'x.yaml')).toEqual([]);
  });

  it('isHttpUrl', () => {
    expect(isHttpUrl('https://a/b')).toBe(true);
    expect(isHttpUrl('http://a/b')).toBe(true);
    expect(isHttpUrl('builtin://x')).toBe(false);
  });
});

describe('URL helpers', () => {
  it('orderUrls prefers the url that worked last time', () => {
    expect(orderUrls([JS_DELIVR, RAW], RAW)).toEqual([RAW, JS_DELIVR]);
    expect(orderUrls([JS_DELIVR, RAW], JS_DELIVR)).toEqual([JS_DELIVR, RAW]);
    expect(orderUrls([JS_DELIVR, RAW], undefined)).toEqual([JS_DELIVR, RAW]);
    expect(orderUrls([JS_DELIVR, RAW], 'https://elsewhere/x')).toEqual([JS_DELIVR, RAW]);
  });

  it('redactUrl strips query strings, userinfo and fragments', () => {
    expect(redactUrl('https://user:pass@example.com/path/file.txt?token=secret#frag')).toBe(
      'https://example.com/path/file.txt',
    );
    expect(redactUrl('not a url?token=secret')).toBe('not a url?token=secret');
  });

  it('redactUrlInText scrubs every embedded URL', () => {
    const text = 'failed to GET https://example.com/a?token=abc and http://other/b?x=1';
    expect(redactUrlInText(text)).toBe('failed to GET https://example.com/a and http://other/b');
  });

  it('headerValue is case-insensitive', () => {
    expect(headerValue({ ETag: 'W/"1"' }, 'etag')).toBe('W/"1"');
    expect(headerValue({ etag: 'W/"2"' }, 'ETag')).toBe('W/"2"');
    expect(headerValue(undefined, 'etag')).toBeUndefined();
  });

  it('parseHttpDate keeps dates and ignores garbage', () => {
    expect(parseHttpDate('Wed, 26 Nov 2025 08:00:00 GMT')).toBe('2025-11-26');
    expect(parseHttpDate('2025-01-02T03:04:05Z')).toBe('2025-01-02');
    expect(parseHttpDate('nonsense')).toBeUndefined();
    expect(parseHttpDate(undefined)).toBeUndefined();
  });

  it('byteLengthOf counts utf-8 bytes', () => {
    expect(byteLengthOf({ status: 200, url: '', headers: {}, ua: '', body: 'abc' })).toBe(3);
    expect(byteLengthOf({ status: 200, url: '', headers: {}, ua: '', bytes: new Uint8Array(7) })).toBe(7);
  });
});

describe('fetchUpstream', () => {
  const maxBytes = MAX_PAYLOAD_BYTES;

  it('returns the first successful body', async () => {
    const fetcher = new FakeFetcher();
    fetcher.set(JS_DELIVR, { status: 500, body: 'server error' });
    fetcher.set(RAW, { body: payloadDoc(['+.a.com']), headers: { etag: 'W/"r"' } });

    const response = await fetchUpstream({ fetcher, urls: [JS_DELIVR, RAW], binary: false, maxBytes });

    expect(response.notModified).toBe(false);
    expect(response.url).toBe(RAW);
    expect(response.status).toBe(200);
    expect(response.text).toContain('+.a.com');
    expect(fetcher.calls.map((call) => call.url)).toEqual([JS_DELIVR, RAW]);
  });

  it('reports every failed candidate when nothing works', async () => {
    const fetcher = new FakeFetcher();
    const error = await fetchUpstream({ fetcher, urls: [JS_DELIVR, RAW], binary: false, maxBytes }).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).code).toBe('network');
    expect((error as UpstreamError).message).toContain('HTTP 404');
    expect((error as UpstreamError).message).toContain('cdn.jsdelivr.net');
    expect((error as UpstreamError).message).toContain('raw.githubusercontent.com');
  });

  it('honours 304 Not Modified for the url that owns the etag', async () => {
    const fetcher = new ConditionalFakeFetcher();
    fetcher.set(RAW, { body: payloadDoc(['+.a.com']), headers: { etag: 'W/"v1"' } });

    const response = await fetchUpstream({
      fetcher,
      urls: [RAW],
      binary: false,
      maxBytes,
      etag: 'W/"v1"',
      etagUrl: RAW,
    });

    expect(response.notModified).toBe(true);
    expect(response.status).toBe(304);
    expect(response.bytesLength).toBe(0);
    expect(fetcher.calls[0]?.kind).toBe('text-conditional');
    expect(fetcher.calls[0]?.conditional?.ifNoneMatch).toBe('W/"v1"');
  });

  it('does not send an etag to a different host', async () => {
    const fetcher = new ConditionalFakeFetcher();
    fetcher.set(JS_DELIVR, { body: payloadDoc(['+.a.com']), headers: { etag: 'W/"other"' } });

    await fetchUpstream({
      fetcher,
      urls: [JS_DELIVR],
      binary: false,
      maxBytes,
      etag: 'W/"v1"',
      etagUrl: RAW,
    });

    expect(fetcher.calls[0]?.kind).toBe('text');
  });

  it('skips conditional headers when force is requested', async () => {
    const fetcher = new ConditionalFakeFetcher();
    fetcher.set(RAW, { body: payloadDoc(['+.a.com']), headers: { etag: 'W/"v1"' } });

    await fetchUpstream({
      fetcher,
      urls: [RAW],
      binary: false,
      maxBytes,
      etag: 'W/"v1"',
      etagUrl: RAW,
      conditional: false,
    });

    expect(fetcher.calls[0]?.kind).toBe('text');
  });

  it('rejects payloads above the byte ceiling', async () => {
    const fetcher = new FakeFetcher();
    fetcher.set(JS_DELIVR, { body: 'x'.repeat(64) });

    const error = await fetchUpstream({ fetcher, urls: [JS_DELIVR], binary: false, maxBytes: 16 }).catch(
      (err: unknown) => err,
    );
    expect((error as UpstreamError).code).toBe('too-large');
    expect((error as UpstreamError).message).toContain('limit 16');
  });

  it('treats an empty body as a failed candidate', async () => {
    const fetcher = new FakeFetcher();
    fetcher.set(JS_DELIVR, { body: '' });
    fetcher.set(RAW, { body: payloadDoc(['+.a.com']) });

    const response = await fetchUpstream({ fetcher, urls: [JS_DELIVR, RAW], binary: false, maxBytes });
    expect(response.url).toBe(RAW);
  });

  it('uses fetchBytes for binary deliveries', async () => {
    const fetcher = new FakeFetcher();
    fetcher.set(JS_DELIVR, { bytes: new Uint8Array([1, 2, 3, 4]) });

    const response = await fetchUpstream({ fetcher, urls: [JS_DELIVR], binary: true, maxBytes });
    expect(response.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(fetcher.calls[0]?.kind).toBe('bytes');
  });

  it('fails fast when there is no candidate url', async () => {
    const error = await fetchUpstream({
      fetcher: new FakeFetcher(),
      urls: [],
      binary: false,
      maxBytes,
    }).catch((err: unknown) => err);
    expect((error as UpstreamError).code).toBe('unsupported');
  });
});

describe('describeError', () => {
  it('keeps messages short and free of query strings', async () => {
    expect(describeError(new Error('GET https://example.com/a?token=abc failed'))).toBe(
      'GET https://example.com/a failed',
    );
    expect(describeError('plain string')).toBe('plain string');
    expect(describeError(new UpstreamError('unsupported', 'no fetchable upstream url'))).toBe(
      'no fetchable upstream url',
    );
  });
});

describe('helpers sanity', () => {
  it('delay actually waits', async () => {
    const started = Date.now();
    await delay(10);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5);
  });
});
