/**
 * Outbound HTTP with SSRF protection: only http(s), private/loopback/link-local/
 * multicast targets are rejected after DNS resolution, redirects are followed
 * manually (max 3 hops, re-checked each hop), 8s timeout, 5 MB body cap, and a
 * UA rotation so airports that block one client still answer.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { APP_DEFAULTS } from '../shared/constants';
import type { FetchedBytes, FetchedText, SubFetcher } from './contracts';
import type { Logger } from './logger';
import { redactText } from './util/urls';

/** Tried in order when the caller has no UA preference or the first one is blocked. */
export const UA_ROTATION = [
  'clash.meta',
  'ClashforWindows/0.20.39',
  'mihomo/1.19.0',
  'okhttp/3.12.12',
  'Shadowrocket/2.2.9',
  'v2rayN/6.31',
] as const;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const UA_RETRY_STATUSES = new Set([403, 406, 408, 429, 451]);

export type FetchErrorCode =
  | 'invalid_url'
  | 'blocked_protocol'
  | 'blocked_address'
  | 'dns_failed'
  | 'timeout'
  | 'network_error'
  | 'too_large'
  | 'too_many_redirects'
  | 'http_error'
  | 'ua_exhausted'
  | 'empty_response';

export class FetchError extends Error {
  constructor(
    readonly code: FetchErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

/* ------------------------------ IP checks ------------------------------ */

const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/**
 * `198.18.0.0/15` is the fake-IP range every Clash/mihomo TUN uses, so on a machine
 * that routes through such a TUN *all* public hostnames resolve into it. Blocking it
 * would make rule sync impossible in exactly the environment this app usually runs in,
 * so it is allowed unless the caller asks for a strict policy.
 */
const FAKE_IP_V4: ReadonlyArray<readonly [string, number]> = [['198.18.0.0', 15]];

function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value;
}

function prefixMatches(value: number, base: number, bits: number): boolean {
  if (bits <= 0) return true;
  const mask = bits >= 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

function isBlockedV4(ip: string, allowFakeIp: boolean): boolean {
  const value = ipv4ToInt(ip);
  if (value === undefined) return true;
  const matches = (ranges: ReadonlyArray<readonly [string, number]>): boolean =>
    ranges.some(([base, bits]) => {
      const baseValue = ipv4ToInt(base);
      return baseValue !== undefined && prefixMatches(value, baseValue, bits);
    });
  if (!allowFakeIp && matches(FAKE_IP_V4)) return true;
  return matches(BLOCKED_V4);
}

function normalizeIpv6(ip: string): string {
  const zone = ip.indexOf('%');
  const clean = zone >= 0 ? ip.slice(0, zone) : ip;
  const lastColon = clean.lastIndexOf(':');
  const maybeV4 = clean.slice(lastColon + 1);
  if (!maybeV4.includes('.')) return clean;
  const embedded = ipv4ToInt(maybeV4);
  if (embedded === undefined) return clean;
  const high = ((embedded >>> 16) & 0xffff).toString(16);
  const low = (embedded & 0xffff).toString(16);
  return `${clean.slice(0, lastColon + 1)}${high}:${low}`;
}

function ipv6Hextets(ip: string): number[] | undefined {
  const normalized = normalizeIpv6(ip);
  const doubleIndex = normalized.indexOf('::');
  const headText = doubleIndex >= 0 ? normalized.slice(0, doubleIndex) : normalized;
  const tailText = doubleIndex >= 0 ? normalized.slice(doubleIndex + 2) : undefined;
  const parseParts = (text: string): number[] | undefined => {
    if (text === '') return [];
    const out: number[] = [];
    for (const part of text.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };
  const head = parseParts(headText);
  const tail = tailText === undefined ? [] : parseParts(tailText);
  if (!head || !tail) return undefined;
  if (tailText === undefined) return head.length === 8 ? head : undefined;
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return undefined;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

function isBlockedV6(ip: string, allowFakeIp: boolean): boolean {
  const hextets = ipv6Hextets(ip);
  if (!hextets) return true;
  const first = hextets[0] ?? 0;
  const second = hextets[1] ?? 0;
  // ::ffff:a.b.c.d — judge by the embedded IPv4 address.
  if (hextets.slice(0, 5).every((part) => part === 0) && hextets[5] === 0xffff) {
    const high = hextets[6] ?? 0;
    const low = hextets[7] ?? 0;
    return isBlockedV4(`${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`, allowFakeIp);
  }
  if (hextets.every((part) => part === 0)) return true; // ::
  if (hextets.slice(0, 7).every((part) => part === 0) && hextets[7] === 1) return true; // ::1
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (first === 0x2001 && second === 0x0db8) return true; // documentation
  return false;
}

/** SSRF policy knobs. `allowFakeIp` defaults to true for TUN/fake-IP hosts. */
export interface AddressPolicy {
  allowFakeIp?: boolean;
}

const DEFAULT_POLICY: Required<AddressPolicy> = { allowFakeIp: true };

/** True for loopback/private/link-local/multicast/mapped addresses (v4 + v6). */
export function isBlockedAddress(ip: string, policy: AddressPolicy = {}): boolean {
  const allowFakeIp = policy.allowFakeIp ?? DEFAULT_POLICY.allowFakeIp;
  const version = isIP(ip);
  if (version === 4) return isBlockedV4(ip, allowFakeIp);
  if (version === 6) return isBlockedV6(ip, allowFakeIp);
  return true;
}

/* --------------------------- URL / DNS checks --------------------------- */

export type ResolveHost = (host: string) => Promise<string[]>;

const defaultResolveHost: ResolveHost = async (host) => {
  const records = await lookup(host, { all: true, verbatim: true });
  return records.map((record) => record.address);
};

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

/**
 * Validate a URL against the SSRF policy. Throws {@link FetchError} when the target
 * is not plain http(s) or resolves to a blocked address.
 */
export async function assertUrlAllowed(
  rawUrl: string,
  resolveHost: ResolveHost = defaultResolveHost,
  policy: AddressPolicy = {},
): Promise<URL> {
  const allowFakeIp = policy.allowFakeIp ?? DEFAULT_POLICY.allowFakeIp;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new FetchError('invalid_url', 'URL 无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError('blocked_protocol', `只允许 http/https，收到 ${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (host === '') throw new FetchError('invalid_url', '缺少主机名');
  if (isIP(host) !== 0) {
    if (isBlockedAddress(host, { allowFakeIp })) {
      throw new FetchError('blocked_address', `拒绝访问私有或保留地址：${host}`);
    }
    return url;
  }
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new FetchError('blocked_address', `拒绝访问本机域名：${host}`);
  }
  let addresses: string[];
  try {
    addresses = await resolveHost(host);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new FetchError('dns_failed', `域名解析失败：${host}（${redactText(detail)}）`);
  }
  if (addresses.length === 0) throw new FetchError('dns_failed', `域名无解析结果：${host}`);
  for (const address of addresses) {
    if (isBlockedAddress(address, { allowFakeIp })) {
      throw new FetchError('blocked_address', `域名 ${host} 解析到私有或保留地址，已拒绝`);
    }
  }
  return url;
}

/* ------------------------------- fetcher ------------------------------- */

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  url: string;
  bytes: Uint8Array;
  ua: string;
}

export interface FetcherOptions {
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  resolveHost?: ResolveHost;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  /** Allow 198.18.0.0/15 (fake-IP from a local TUN). Default true. */
  allowFakeIp?: boolean;
}

/** Conditional-request headers, used by the rule catalog to save bandwidth. */
export interface ConditionalHeaders {
  ifNoneMatch?: string;
  ifModifiedSince?: string;
}

function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause: unknown = error.cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    return redactText(code ? `${code}: ${cause.message}` : cause.message);
  }
  return redactText(error.message);
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new FetchError('too_large', `响应体 ${declared} 字节超过 ${maxBytes} 字节上限`);
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new FetchError('too_large', `响应体超过 ${maxBytes} 字节上限`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export class SafeFetcher implements SubFetcher {
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxRedirects: number;
  private readonly resolveHost: ResolveHost;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: Logger;
  private readonly policy: Required<AddressPolicy>;

  constructor(options: FetcherOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? APP_DEFAULTS.fetchTimeoutMs;
    this.maxBytes = options.maxBytes ?? APP_DEFAULTS.maxFetchBytes;
    this.maxRedirects = options.maxRedirects ?? 3;
    this.resolveHost = options.resolveHost ?? defaultResolveHost;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
    this.policy = { allowFakeIp: options.allowFakeIp ?? DEFAULT_POLICY.allowFakeIp };
  }

  /** Try the preferred UA first, then the rotation; 403/406/empty body fall through. */
  private candidates(ua: string | undefined): string[] {
    const list = ua && ua.trim() !== '' ? [ua, ...UA_ROTATION] : [...UA_ROTATION];
    return [...new Set(list)];
  }

  private async fetchOnce(url: URL, ua: string, cond?: ConditionalHeaders): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    // Compression is not optional: a byte-for-byte plaintext body can be cut off by
    // panel front-ends that abort a large uncompressed stream (openresty on a 216 KB
    // Clash config dies ~0.6 s in, which surfaces as `TypeError: terminated`). Ask for
    // gzip/deflate; undici decodes it and `readCapped` still caps the *decoded* size.
    const headers: Record<string, string> = {
      'user-agent': ua,
      accept: '*/*',
      'accept-encoding': 'gzip, deflate',
    };
    if (cond?.ifNoneMatch) headers['if-none-match'] = cond.ifNoneMatch;
    if (cond?.ifModifiedSince) headers['if-modified-since'] = cond.ifModifiedSince;
    try {
      return await this.fetchImpl(url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'AbortError' || name === 'TimeoutError') {
        throw new FetchError('timeout', `请求超时（${this.timeoutMs}ms）`);
      }
      throw new FetchError('network_error', `请求失败：${describeNetworkError(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(url: string, ua: string, cond?: ConditionalHeaders): Promise<RawResponse> {
    let currentUrl = url;
    for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
      const allowed = await assertUrlAllowed(currentUrl, this.resolveHost, this.policy);
      // Conditional headers only make sense for the first hop.
      const response = await this.fetchOnce(allowed, ua, hop === 0 ? cond : undefined);
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const location = headers.location;
      if (REDIRECT_STATUSES.has(response.status) && location) {
        await response.body?.cancel().catch(() => undefined);
        currentUrl = new URL(location, allowed).toString();
        continue;
      }
      if (response.status === 304) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 304, headers, url: allowed.toString(), bytes: new Uint8Array(0), ua };
      }
      const bytes = await readCapped(response, this.maxBytes);
      return { status: response.status, headers, url: allowed.toString(), bytes, ua };
    }
    throw new FetchError('too_many_redirects', `重定向超过 ${this.maxRedirects} 次`);
  }

  private async attempt(
    url: string,
    ua: string | undefined,
    binary: boolean,
    cond?: ConditionalHeaders,
  ): Promise<RawResponse> {
    let lastStatus: number | undefined;
    let lastReason = '未知原因';
    for (const candidate of this.candidates(ua)) {
      const raw = await this.request(url, candidate, cond);
      if (raw.status === 304) return raw;
      if (UA_RETRY_STATUSES.has(raw.status)) {
        lastStatus = raw.status;
        lastReason = `HTTP ${raw.status}`;
        this.logger?.debug('UA 被拒绝，换下一个', { ua: candidate, status: raw.status });
        continue;
      }
      if (raw.status >= 400) {
        throw new FetchError('http_error', `上游返回 HTTP ${raw.status}`, raw.status);
      }
      const empty = binary ? raw.bytes.byteLength === 0 : decodeUtf8(raw.bytes).trim() === '';
      if (empty) {
        lastStatus = raw.status;
        lastReason = '空响应';
        this.logger?.debug('空响应，换下一个 UA', { ua: candidate });
        continue;
      }
      return raw;
    }
    throw new FetchError(
      'ua_exhausted',
      `所有 UA 均未能获取内容（最后原因：${lastReason}）`,
      lastStatus,
    );
  }

  async fetchText(url: string, ua?: string): Promise<FetchedText> {
    const raw = await this.attempt(url, ua, false);
    return {
      status: raw.status,
      url: raw.url,
      headers: raw.headers,
      body: decodeUtf8(raw.bytes),
      ua: raw.ua,
    };
  }

  async fetchBytes(url: string, ua?: string): Promise<FetchedBytes> {
    const raw = await this.attempt(url, ua, true);
    return { status: raw.status, url: raw.url, headers: raw.headers, bytes: raw.bytes, ua: raw.ua };
  }

  /** GET with `If-None-Match` / `If-Modified-Since`; a 304 response has an empty body. */
  async fetchTextConditional(
    url: string,
    opts: ConditionalHeaders,
    ua?: string,
  ): Promise<FetchedText> {
    const raw = await this.attempt(url, ua, false, opts);
    return {
      status: raw.status,
      url: raw.url,
      headers: raw.headers,
      body: decodeUtf8(raw.bytes),
      ua: raw.ua,
    };
  }

  /** Binary variant of {@link fetchTextConditional}. */
  async fetchBytesConditional(
    url: string,
    opts: ConditionalHeaders,
    ua?: string,
  ): Promise<FetchedBytes> {
    const raw = await this.attempt(url, ua, true, opts);
    return { status: raw.status, url: raw.url, headers: raw.headers, bytes: raw.bytes, ua: raw.ua };
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

export function createFetcher(options: FetcherOptions = {}): SafeFetcher {
  return new SafeFetcher(options);
}
