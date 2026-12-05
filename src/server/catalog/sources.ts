/**
 * Upstream access for the rule catalog: URL resolution, conditional fetching,
 * size limits and error sanitization.
 *
 * The sync layer must work against the injected `SubFetcher` contract
 * (`src/server/contracts.ts`), which has no way to pass `If-None-Match`. So:
 *
 *  - if the fetcher also exposes `fetchTextConditional` / `fetchBytesConditional`
 *    (duck-typed, optional), we do a real conditional request and honor `304`;
 *  - otherwise we fall back to downloading and comparing the content sha, which
 *    yields the same `unchanged` status at the cost of the transfer.
 */
import type { FetchedBytes, FetchedText, SubFetcher } from '../contracts.js';
import { SOURCE_URL_TEMPLATES } from '../../shared/constants.js';
import type { RuleSource } from '../../shared/types.js';

/** Hard ceiling for a single ruleset payload (design doc §5.6). */
export const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;

export interface ConditionalFetchOptions {
  ifNoneMatch?: string;
  ifModifiedSince?: string;
}

/**
 * Optional capability on top of `SubFetcher`. Implemented by the real fetcher when
 * it can forward conditional headers; the catalog detects it by feature test.
 */
export interface ConditionalSubFetcher {
  fetchTextConditional?(url: string, opts: ConditionalFetchOptions): Promise<FetchedText>;
  fetchBytesConditional?(url: string, opts: ConditionalFetchOptions): Promise<FetchedBytes>;
}

/** Fetcher that may be able to do conditional requests. */
export type CatalogFetcher = SubFetcher & ConditionalSubFetcher;

/** Error kinds surfaced in `SyncReportEntry.error`. */
export type UpstreamErrorCode = 'network' | 'too-large' | 'unsupported';

export class UpstreamError extends Error {
  readonly code: UpstreamErrorCode;

  constructor(code: UpstreamErrorCode, message: string) {
    super(message);
    this.name = 'UpstreamError';
    this.code = code;
  }
}

/**
 * Absolute URLs to try for one manifest entry, in priority order.
 * jsDelivr comes first (see `SOURCE_URL_TEMPLATES`); non-HTTP schemes
 * (`builtin://`, `custom://`) never leave the process, so they are filtered out.
 */
export function sourceUrls(source: RuleSource, upstreamPath: string): string[] {
  const builder = SOURCE_URL_TEMPLATES[source];
  if (!builder) return [];
  return builder(upstreamPath).filter((url) => isHttpUrl(url));
}

export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * Reorder candidate URLs so the one that worked last time is tried first.
 * Keeps the stored ETag usable: it is only valid for the URL that issued it.
 */
export function orderUrls(urls: readonly string[], preferred?: string): string[] {
  if (!preferred) return [...urls];
  const index = urls.indexOf(preferred);
  if (index <= 0) return [...urls];
  const reordered = [...urls];
  reordered.splice(index, 1);
  reordered.unshift(preferred);
  return reordered;
}

/** Case-insensitive header lookup (fetchers differ on casing). */
export function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * Strip everything that could leak a credential (query string, userinfo, fragment)
 * and keep only `origin + pathname`. Upstream hosts are public, but the same helper
 * is used for user-supplied error text in the UI.
 */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.length > 120 ? `${parsed.pathname.slice(0, 117)}...` : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return url.length > 160 ? `${url.slice(0, 157)}...` : url;
  }
}

/** Byte length of a fetch result, used for the 20 MB ceiling. */
export function byteLengthOf(result: FetchedText | FetchedBytes): number {
  if ('bytes' in result) return result.bytes.byteLength;
  return Buffer.byteLength(result.body, 'utf8');
}

export interface FetchUpstreamOptions {
  fetcher: CatalogFetcher;
  urls: readonly string[];
  /** `true` for `.mrs`: uses `fetchBytes` and treats the body as opaque binary. */
  binary: boolean;
  maxBytes?: number;
  /** ETag/Last-Modified of the previous successful fetch of `etagUrl`. */
  etag?: string;
  lastModified?: string;
  etagUrl?: string;
  /** `false` when `force: true` — skips conditional headers entirely. */
  conditional?: boolean;
}

export interface UpstreamResponse {
  /** `true` when the origin answered `304 Not Modified`. */
  notModified: boolean;
  url: string;
  status: number;
  headers: Record<string, string>;
  text?: string;
  bytes?: Uint8Array;
  bytesLength: number;
}

/**
 * Fetch one upstream file, trying every candidate URL in order.
 *
 * - `304` from any candidate short-circuits to `{ notModified: true }`.
 * - Every failure is collected; the thrown `UpstreamError` reports all attempts so
 *   the UI can distinguish "404 everywhere" from "network blocked".
 */
export async function fetchUpstream(opts: FetchUpstreamOptions): Promise<UpstreamResponse> {
  const { fetcher, urls, binary } = opts;
  const maxBytes = opts.maxBytes ?? MAX_PAYLOAD_BYTES;
  if (!urls.length) {
    throw new UpstreamError('unsupported', 'no fetchable upstream url for this set');
  }

  const failures: string[] = [];
  for (const url of urls) {
    const conditional = opts.conditional !== false && opts.etagUrl === url && (opts.etag ?? opts.lastModified);
    const conditionalOpts: ConditionalFetchOptions = {};
    if (conditional && opts.etag) conditionalOpts.ifNoneMatch = opts.etag;
    if (conditional && opts.lastModified) conditionalOpts.ifModifiedSince = opts.lastModified;

    let result: FetchedText | FetchedBytes;
    try {
      result = await requestOne(fetcher, url, binary, conditionalOpts);
    } catch (err) {
      failures.push(`${hostOf(url)}: ${describeError(err)}`);
      continue;
    }

    if (result.status === 304) {
      return {
        notModified: true,
        url,
        status: 304,
        headers: result.headers ?? {},
        bytesLength: 0,
      };
    }
    if (result.status < 200 || result.status >= 300) {
      failures.push(`${hostOf(url)}: HTTP ${result.status}`);
      continue;
    }

    const size = byteLengthOf(result);
    if (size > maxBytes) {
      throw new UpstreamError(
        'too-large',
        `payload too large: ${size} bytes (limit ${maxBytes}) from ${redactUrl(url)}`,
      );
    }
    if (size === 0) {
      failures.push(`${hostOf(url)}: empty response`);
      continue;
    }

    const body: UpstreamResponse = {
      notModified: false,
      url,
      status: result.status,
      headers: result.headers ?? {},
      bytesLength: size,
    };
    if ('bytes' in result) body.bytes = result.bytes;
    else body.text = result.body;
    return body;
  }

  throw new UpstreamError('network', `all upstream urls failed — ${failures.join(' | ')}`);
}

async function requestOne(
  fetcher: CatalogFetcher,
  url: string,
  binary: boolean,
  conditional: ConditionalFetchOptions,
): Promise<FetchedText | FetchedBytes> {
  const wantsConditional = Boolean(conditional.ifNoneMatch || conditional.ifModifiedSince);
  if (binary) {
    if (wantsConditional && fetcher.fetchBytesConditional) {
      return fetcher.fetchBytesConditional(url, conditional);
    }
    return fetcher.fetchBytes(url);
  }
  if (wantsConditional && fetcher.fetchTextConditional) {
    return fetcher.fetchTextConditional(url, conditional);
  }
  return fetcher.fetchText(url);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'upstream';
  }
}

/** Short, redacted description of a fetch failure (no query strings, no tokens). */
export function describeError(err: unknown): string {
  if (err instanceof UpstreamError) return err.message;
  if (err instanceof Error) {
    const message = err.message || err.name;
    return redactUrlInText(message);
  }
  return redactUrlInText(String(err));
}

/** Replace every URL inside a free-form message by its redacted form. */
export function redactUrlInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactUrl(match));
}

/** Date (YYYY-MM-DD) from a `last-modified` style header, for sets without `# UPDATED:`. */
export function parseHttpDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const direct = /(\d{4}-\d{2}-\d{2})/.exec(value);
  if (direct?.[1]) return direct[1];
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString().slice(0, 10);
}
