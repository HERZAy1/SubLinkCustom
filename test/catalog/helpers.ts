/**
 * Shared helpers for the catalog tests: a scriptable fake `SubFetcher`, temporary
 * directories and manifest writers. No network access anywhere in this folder.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SOURCE_URL_TEMPLATES } from '../../src/shared/constants.js';
import type { FetchedBytes, FetchedText, SubFetcher } from '../../src/server/contracts.js';
import type { CatalogFetcher, ConditionalFetchOptions } from '../../src/server/catalog/sources.js';
import type { ManifestSet } from '../../src/server/catalog/manifest.js';

export interface FakeRoute {
  status?: number;
  body?: string;
  /** Explicit binary body (mrs); wins over `body`. */
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  /** Simulated latency, used by the concurrency test. */
  delayMs?: number;
}

export interface FakeCall {
  kind: 'text' | 'bytes' | 'text-conditional' | 'bytes-conditional';
  url: string;
  conditional?: ConditionalFetchOptions;
}

/** In-memory fetcher: every URL either has a route or answers 404. */
export class FakeFetcher implements SubFetcher {
  readonly calls: FakeCall[] = [];
  readonly routes = new Map<string, FakeRoute | Error>();
  /** Applied to every request without its own `delayMs`, used by the concurrency test. */
  latencyMs = 0;
  /** Highest number of simultaneously open requests observed. */
  maxActive = 0;
  private active = 0;

  /** Register a response (or a thrown error) for one URL. */
  set(url: string, route: FakeRoute | Error): this {
    this.routes.set(url, route);
    return this;
  }

  /** Register the same response for every candidate URL of a set. */
  setAll(urls: readonly string[], route: FakeRoute | Error): this {
    for (const url of urls) this.set(url, route);
    return this;
  }

  get textCalls(): FakeCall[] {
    return this.calls.filter((call) => call.kind === 'text' || call.kind === 'text-conditional');
  }

  async fetchText(url: string, ua?: string): Promise<FetchedText> {
    this.calls.push({ kind: 'text', url });
    const route = await this.resolve(url, 'text');
    return { status: route.status ?? 200, url, headers: route.headers ?? {}, ua: ua ?? 'fake', body: route.body ?? '' };
  }

  async fetchBytes(url: string, ua?: string): Promise<FetchedBytes> {
    this.calls.push({ kind: 'bytes', url });
    const route = await this.resolve(url, 'bytes');
    return {
      status: route.status ?? 200,
      url,
      headers: route.headers ?? {},
      ua: ua ?? 'fake',
      bytes: route.bytes ?? new TextEncoder().encode(route.body ?? ''),
    };
  }

  protected async resolve(url: string, _kind: 'text' | 'bytes'): Promise<FakeRoute> {
    const route = this.routes.get(url);
    if (route === undefined) return { status: 404, body: 'not found' };
    if (route instanceof Error) throw route;
    const latency = route.delayMs ?? this.latencyMs;
    if (latency > 0) {
      this.active += 1;
      this.maxActive = Math.max(this.maxActive, this.active);
      try {
        await delay(latency);
      } finally {
        this.active -= 1;
      }
    }
    return route;
  }
}

/**
 * A fetcher that can also forward `If-None-Match`, like the production fetcher may.
 * Answers 304 when the stored etag matches the route's `etag` header.
 */
export class ConditionalFakeFetcher extends FakeFetcher implements CatalogFetcher {
  async fetchTextConditional(url: string, opts: ConditionalFetchOptions): Promise<FetchedText> {
    this.calls.push({ kind: 'text-conditional', url, conditional: opts });
    const route = await this.resolve(url, 'text');
    if (isNotModified(route, opts)) return notModifiedText(url);
    return { status: route.status ?? 200, url, headers: route.headers ?? {}, ua: 'fake', body: route.body ?? '' };
  }

  async fetchBytesConditional(url: string, opts: ConditionalFetchOptions): Promise<FetchedBytes> {
    this.calls.push({ kind: 'bytes-conditional', url, conditional: opts });
    const route = await this.resolve(url, 'bytes');
    if (isNotModified(route, opts)) {
      return { status: 304, url, headers: {}, ua: 'fake', bytes: new Uint8Array() };
    }
    return {
      status: route.status ?? 200,
      url,
      headers: route.headers ?? {},
      ua: 'fake',
      bytes: route.bytes ?? new TextEncoder().encode(route.body ?? ''),
    };
  }
}

function isNotModified(route: FakeRoute, opts: ConditionalFetchOptions): boolean {
  const etag = route.headers?.etag ?? route.headers?.ETag;
  return Boolean(etag && opts.ifNoneMatch && etag === opts.ifNoneMatch);
}

function notModifiedText(url: string): FetchedText {
  return { status: 304, url, headers: {}, ua: 'fake', body: '' };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** First candidate URL for a `${source}/${slug}` pair, i.e. the jsDelivr one. */
export function primaryUrl(source: keyof typeof SOURCE_URL_TEMPLATES, upstreamPath: string): string {
  const urls = SOURCE_URL_TEMPLATES[source](upstreamPath);
  const first = urls[0];
  if (!first) throw new Error(`no template url for ${source}`);
  return first;
}

export function allUrls(source: keyof typeof SOURCE_URL_TEMPLATES, upstreamPath: string): string[] {
  return [...SOURCE_URL_TEMPLATES[source](upstreamPath)];
}

/** A `payload:` document, like the ones Loyalsoldier publishes. */
export function payloadDoc(values: readonly string[]): string {
  return ['payload:', ...values.map((value) => `  - '${value}'`), ''].join('\n');
}

/** A blackmatrix7-style document with the header block. */
export function classicalDoc(values: readonly string[], updated = '2025-06-06'): string {
  return [
    '# NAME: Test',
    '# AUTHOR: blackmatrix7',
    '# REPO: https://github.com/blackmatrix7/ios_rule_script',
    `# UPDATED: ${updated} 09:15:09`,
    `# TOTAL: ${values.length}`,
    payloadDoc(values),
  ].join('\n');
}

export interface TestSetInput {
  key: string;
  source: ManifestSet['source'];
  delivery: ManifestSet['delivery'];
  upstreamPath: string;
  category?: ManifestSet['category'];
  behavior?: ManifestSet['behavior'];
  name?: string;
}

/** Minimal but schema-valid manifest set. */
export function testSet(input: TestSetInput): ManifestSet {
  const set: ManifestSet = {
    key: input.key,
    name: input.name ?? input.key,
    source: input.source,
    category: input.category ?? 'other',
    upstreamPath: input.upstreamPath,
    delivery: input.delivery,
  };
  if (input.behavior) set.behavior = input.behavior;
  return set;
}

/** Write a manifest JSON file into `dir` and return its path. */
export async function writeManifest(dir: string, sets: ManifestSet[], name = 'catalog.json'): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, `${JSON.stringify({ version: 1, sets }, null, 2)}\n`, 'utf8');
  return file;
}

/** `os.tmpdir()` based scratch directory (caller removes it). */
export async function makeTempDir(prefix = 'slc-catalog-test-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}
