/**
 * Rule catalog sync engine.
 *
 * Per key the state machine is:
 *
 *   manifest?  ──no──▶ skipped
 *       │yes
 *       ▼
 *   fetch upstream (jsDelivr → raw.githubusercontent, 4 in flight)
 *       │
 *       ├─ 304 / content sha equal ──▶ unchanged  (state timestamps refreshed)
 *       ├─ normalized sha differs ──▶ updated    (atomic write + state entry)
 *       └─ error / invalid payload ─▶ failed     (previous payload is kept intact)
 *
 * A single key failing never aborts the run: `SyncReport.entries` carries the
 * per-key status and a redacted error string.
 */
import type { SyncReport, SyncReportEntry } from '../../shared/types.js';
import type { CatalogFetcher } from './sources.js';
import {
  MAX_PAYLOAD_BYTES,
  describeError,
  fetchUpstream,
  headerValue,
  orderUrls,
  parseHttpDate,
  sourceUrls,
} from './sources.js';
import { normalizeUpstream, parsePayloadDocument, type NormalizeResult } from './normalize.js';
import { MRS_COMPACT_MIN_BYTES, buildDomainMrs } from './mrs.js';
import { sha256Hex, type CatalogState, type CatalogStateEntry, type CatalogStore } from './store.js';
import { behaviorOf, kindOf, type CatalogManifest, type ManifestSet } from './manifest.js';

/** Fetch keys in parallel; 4 is what the design doc asks for (§5.6). */
export const SYNC_CONCURRENCY = 4;

export interface SyncOptions {
  keys?: string[];
  force?: boolean;
  concurrency?: number;
  maxBytes?: number;
  /** Injected for tests. */
  now?: () => Date;
}

export interface SyncContext {
  store: CatalogStore;
  fetcher: CatalogFetcher;
  manifest: CatalogManifest;
  state: CatalogState;
  /** Called with the final state entry of every key (used to refresh the in-memory index). */
  onEntry?: (key: string, entry: CatalogStateEntry) => void;
  now?: () => Date;
  maxBytes?: number;
  concurrency?: number;
}

/**
 * Run a sync over `opts.keys` (default: every key in the manifest).
 * Mutates `ctx.state` and writes it to disk; returns the report for the UI.
 */
export async function syncSets(ctx: SyncContext, opts: SyncOptions = {}): Promise<SyncReport> {
  const now = opts.now ?? ctx.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const keys = opts.keys?.length ? [...opts.keys] : ctx.manifest.sets.map((set) => set.key);
  const concurrency = Math.max(1, opts.concurrency ?? ctx.concurrency ?? SYNC_CONCURRENCY);
  const maxBytes = opts.maxBytes ?? ctx.maxBytes ?? MAX_PAYLOAD_BYTES;

  const setsByKey = new Map<string, ManifestSet>();
  for (const set of ctx.manifest.sets) setsByKey.set(set.key, set);

  const entries: SyncReportEntry[] = new Array<SyncReportEntry>(keys.length);
  let cursor = 0;
  let failures = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= keys.length) return;
      const key = keys[index] as string;
      let entry: SyncReportEntry;
      try {
        entry = await syncOne(ctx, key, setsByKey.get(key), {
          force: opts.force === true,
          maxBytes,
          now,
        });
      } catch (err) {
        // Defensive: syncOne already catches, this only guards programming errors.
        entry = { key, status: 'failed', error: describeError(err), ms: 0 };
      }
      entries[index] = entry;
      if (entry.status === 'failed') {
        failures += 1;
        if (failures <= 5) console.warn(`[catalog] sync failed for ${key}: ${entry.error ?? 'unknown error'}`);
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, Math.max(keys.length, 1)) }, () => worker());
  await Promise.all(workers);

  ctx.state.version = ctx.state.version || 1;
  ctx.state.updatedAt = now().toISOString();
  await ctx.store.writeState(ctx.state);

  const report: SyncReport = {
    startedAt,
    finishedAt: now().toISOString(),
    total: keys.length,
    updated: countStatus(entries, 'updated'),
    unchanged: countStatus(entries, 'unchanged'),
    failed: countStatus(entries, 'failed'),
    entries: entries.filter(Boolean),
  };
  const skipped = countStatus(entries, 'skipped');
  const summary = `[catalog] sync: ${report.updated} updated, ${report.unchanged} unchanged, ${report.failed} failed${
    skipped ? `, ${skipped} skipped` : ''
  } (${report.total} keys)`;
  if (report.failed > 0) console.warn(summary);
  else console.info(summary);
  return report;
}

interface SyncOneOptions {
  force: boolean;
  maxBytes: number;
  now: () => Date;
}

/** Fetch + normalize + persist a single ruleset. Never throws. */
async function syncOne(
  ctx: SyncContext,
  key: string,
  set: ManifestSet | undefined,
  opts: SyncOneOptions,
): Promise<SyncReportEntry> {
  const started = Date.now();
  const finish = (entry: Omit<SyncReportEntry, 'ms' | 'key'>): SyncReportEntry => ({
    key,
    ...entry,
    ms: Date.now() - started,
  });

  if (!set) {
    return finish({ status: 'skipped', error: 'key is not part of the catalog manifest' });
  }
  const urls = sourceUrls(set.source, set.upstreamPath);
  if (!urls.length) {
    return finish({ status: 'skipped', error: `source "${set.source}" has no remote upstream` });
  }

  const prev = ctx.state.entries[key];
  const binary = set.delivery === 'mrs';

  try {
    const response = await fetchUpstream({
      fetcher: ctx.fetcher,
      urls: orderUrls(urls, prev?.url),
      binary,
      maxBytes: opts.maxBytes,
      etag: prev?.etag,
      lastModified: prev?.lastModified,
      etagUrl: prev?.url,
      conditional: !opts.force,
    });

    const fetchedAt = opts.now().toISOString();
    if (response.notModified) {
      if (!prev) throw new Error('upstream answered 304 but there is no previous snapshot');
      const next: CatalogStateEntry = {
        ...prev,
        fetchedAt,
        delivery: set.delivery,
        kind: kindOf(set),
        behavior: behaviorOf(set),
      };
      delete next.error;
      // A deployment that predates the `.mrs` twin answers 304 forever, so the snapshot is
      // built here from the stored YAML instead of waiting for the upstream to change.
      if (!binary && !next.mrsBytes) {
        const stored = await ctx.store.readPayload(key, next.delivery);
        if (stored && !stored.binary) {
          const mrsBytes = await writeMrsTwin(
            ctx.store,
            key,
            set,
            { body: stored.body, kind: next.kind, binary: false },
            next.bytes,
            { reuse: false },
          );
          if (mrsBytes !== undefined) next.mrsBytes = mrsBytes;
        }
      }
      commit(ctx, key, next);
      return finish({ status: 'unchanged', entryCount: next.entryCount, bytes: next.bytes });
    }

    const normalized = normalizeUpstream(binary ? (response.bytes as Uint8Array) : (response.text as string), {
      delivery: set.delivery,
      behavior: set.behavior,
    });
    if (!normalized.ok) {
      throw new Error(normalized.error ?? 'normalization failed');
    }
    if (!binary && normalized.entryCount === 0) {
      throw new Error('normalized payload is empty — keeping the previous snapshot');
    }

    const stored: string | Uint8Array = binary
      ? (response.bytes as Uint8Array)
      : normalized.body;
    const storedBytes = typeof stored === 'string' ? Buffer.byteLength(stored, 'utf8') : stored.byteLength;
    const sha = sha256Hex(stored);
    const upstreamUpdatedAt =
      normalized.upstreamUpdatedAt ??
      parseHttpDate(headerValue(response.headers, 'last-modified'));

    const etag = headerValue(response.headers, 'etag');
    const lastModified = headerValue(response.headers, 'last-modified');
    const baseEntry: CatalogStateEntry = {
      sha,
      entryCount: normalized.entryCount,
      bytes: storedBytes,
      fetchedAt,
      delivery: set.delivery,
      kind: normalized.kind ?? kindOf(set),
      behavior: normalized.behavior ?? behaviorOf(set),
      url: response.url,
    };
    if (upstreamUpdatedAt) baseEntry.upstreamUpdatedAt = upstreamUpdatedAt;
    if (etag) baseEntry.etag = etag;
    if (lastModified) baseEntry.lastModified = lastModified;

    // Big domain lists also get an `.mrs` twin, so clients download ~1/3 of the bytes and
    // skip YAML parsing. Generated before the "unchanged" short-circuit so a deployment
    // that predates the feature heals itself on the next sync.
    if (!binary) {
      const mrsBytes = await writeMrsTwin(
        ctx.store,
        key,
        set,
        { body: normalized.body, kind: normalized.kind, binary: normalized.binary },
        storedBytes,
        { reuse: prev?.sha === sha && prev?.mrsBytes !== undefined },
      );
      if (mrsBytes !== undefined) baseEntry.mrsBytes = mrsBytes;
    }

    if (!opts.force && (await isUnchanged(ctx, key, set, sha, prev))) {
      commit(ctx, key, baseEntry);
      return finish({ status: 'unchanged', entryCount: baseEntry.entryCount, bytes: baseEntry.bytes });
    }

    await ctx.store.writePayload(key, set.delivery, normalized.body, { binary: normalized.binary });
    commit(ctx, key, baseEntry);
    return finish({ status: 'updated', entryCount: baseEntry.entryCount, bytes: baseEntry.bytes });
  } catch (err) {
    const message = describeError(err);
    const next: CatalogStateEntry | undefined = prev
      ? { ...prev, error: message }
      : undefined;
    if (next) {
      ctx.state.entries[key] = next;
      ctx.onEntry?.(key, next);
    }
    return finish({ status: 'failed', error: message });
  }
}

/**
 * Keep an `.mrs` twin next to the YAML payload of a big domain list.
 *
 * Returns the size of the written snapshot, or `undefined` when this ruleset should not be
 * compacted (IP list, classical rules, an upstream `.mrs`, or a list small enough that
 * YAML stays the better trade-off). The YAML payload is never removed: `inline` profiles
 * still expand it into plain rules.
 */
/** Minimal view of a normalized payload the compaction needs. */
interface CompactSource {
  body: string;
  kind: string;
  binary: boolean;
}

async function writeMrsTwin(
  store: CatalogStore,
  key: string,
  set: ManifestSet,
  source: CompactSource,
  sourceBytes: number,
  opts: { reuse: boolean },
): Promise<number | undefined> {
  const compactable =
    set.delivery === 'yaml-domain' &&
    source.kind === 'domain' &&
    !source.binary &&
    sourceBytes >= MRS_COMPACT_MIN_BYTES;
  if (!compactable) {
    await store.removeMrsPayload(key);
    return undefined;
  }

  // Unchanged upstream content + a snapshot already on disk: nothing to do.
  if (opts.reuse) {
    const existing = await store.readMrsPayload(key);
    if (existing) return existing.bytes;
  }

  const built = buildDomainMrs(parsePayloadDocument(source.body));
  if (!built) {
    await store.removeMrsPayload(key);
    return undefined;
  }
  const written = await store.writeMrsPayload(key, built.body);
  return written.bytes;
}

/**
 * `true` when the freshly fetched content is byte-identical to what we already have
 * on disk. This is the ETag-less short-circuit: state may be missing (fresh dataDir),
 * in which case the file itself is hashed.
 */async function isUnchanged(
  ctx: SyncContext,
  key: string,
  set: ManifestSet,
  sha: string,
  prev: CatalogStateEntry | undefined,
): Promise<boolean> {
  if (prev?.sha === sha) {
    const existing = await ctx.store.readPayload(key, set.delivery);
    return Boolean(existing);
  }
  if (!prev) {
    const existing = await ctx.store.readPayload(key, set.delivery);
    return existing?.sha === sha;
  }
  return false;
}

function commit(ctx: SyncContext, key: string, entry: CatalogStateEntry): void {
  ctx.state.entries[key] = entry;
  ctx.onEntry?.(key, entry);
}

function countStatus(entries: readonly SyncReportEntry[], status: SyncReportEntry['status']): number {
  let total = 0;
  for (const entry of entries) if (entry?.status === status) total += 1;
  return total;
}
