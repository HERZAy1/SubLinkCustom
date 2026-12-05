/**
 * On-disk layout of the rule catalog.
 *
 *   <dataDir>/rules/<safeKey>.<yaml|mrs>   normalized payload files (served to clients)
 *   <dataDir>/catalog-state.json           per-key sha / entryCount / etag / timestamps
 *
 * Payload files live outside Git (see design doc §2.3) and are written atomically so
 * a crashed sync can never leave a half-written ruleset behind.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { RuleDelivery, RuleKind, RulePayload } from '../../shared/types.js';
import type { RuleBehavior } from './normalize.js';

export const STATE_VERSION = 1;

/** Everything the catalog remembers about one ruleset between syncs. */
export interface CatalogStateEntry {
  /** sha256 of the stored payload (yaml: normalized text, mrs: raw binary). */
  sha: string;
  /** 0 = unknown (mrs). */
  entryCount: number;
  /** Stored payload size in bytes (binary size for mrs). */
  bytes: number;
  /** ISO timestamp of the last successful fetch. */
  fetchedAt: string;
  delivery: RuleDelivery;
  kind: RuleKind;
  behavior: RuleBehavior;
  /** From the upstream `# UPDATED:` header or `last-modified`. */
  upstreamUpdatedAt?: string;
  etag?: string;
  lastModified?: string;
  /** Upstream URL that produced this payload (tried first next time). */
  url?: string;
  /** Last failure, kept for the UI. Cleared on success. Never contains credentials. */
  error?: string;
  /** Byte size of the derived `.mrs` snapshot, when we compacted a big domain list. */
  mrsBytes?: number;
}

export interface CatalogState {
  version: number;
  updatedAt: string;
  entries: Record<string, CatalogStateEntry>;
}

export function emptyState(now = new Date()): CatalogState {
  return { version: STATE_VERSION, updatedAt: now.toISOString(), entries: {} };
}

/** Payload file extension for a delivery. */
export function payloadExtension(delivery: RuleDelivery): 'yaml' | 'mrs' {
  return delivery === 'mrs' ? 'mrs' : 'yaml';
}

/**
 * File-name-safe version of a catalog key. `blackmatrix7/YouTube` → `blackmatrix7__YouTube`.
 * `/`, `!` and `@` all become `__`; nothing else is touched (keys are already `[A-Za-z0-9._+-]`).
 */
export function safeKey(key: string): string {
  return key.replace(/[/!@]/g, '__');
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Filesystem facade for the catalog state + payload snapshots.
 * Deliberately dumb: no caching, no validation of semantics — that lives one level up.
 */
export class CatalogStore {
  readonly dataDir: string;
  readonly rulesDir: string;
  readonly statePath: string;
  private tmpCounter = 0;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.rulesDir = path.join(this.dataDir, 'rules');
    this.statePath = path.join(this.dataDir, 'catalog-state.json');
  }

  async ensureDirs(): Promise<void> {
    await fs.mkdir(this.rulesDir, { recursive: true });
  }

  payloadPath(key: string, delivery: RuleDelivery): string {
    return path.join(this.rulesDir, `${safeKey(key)}.${payloadExtension(delivery)}`);
  }

  /**
   * Derived `.mrs` snapshot for a normalized domain list. It lives next to the YAML
   * payload (never instead of it) so `inline` profiles can still expand the text.
   */
  mrsPayloadPath(key: string): string {
    return path.join(this.rulesDir, `${safeKey(key)}.mrs`);
  }

  async writeMrsPayload(key: string, bytes: Uint8Array): Promise<{ bytes: number; sha: string }> {
    await this.ensureDirs();
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    await this.writeAtomic(this.mrsPayloadPath(key), data);
    return { bytes: data.byteLength, sha: sha256Hex(data) };
  }

  async readMrsPayload(key: string): Promise<(RulePayload & { mtimeMs: number }) | undefined> {
    const file = this.mrsPayloadPath(key);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
    if (!stat.isFile()) return undefined;
    const raw = await fs.readFile(file);
    return {
      key,
      delivery: 'mrs',
      body: raw.toString('base64'),
      binary: true,
      entryCount: 0,
      sha: sha256Hex(raw),
      bytes: raw.byteLength,
      fetchedAt: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
    };
  }

  async removeMrsPayload(key: string): Promise<void> {
    try {
      await fs.unlink(this.mrsPayloadPath(key));
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  /** Read `catalog-state.json`; a missing or corrupt file yields an empty state. */
  async readState(): Promise<CatalogState> {
    let raw: string;
    try {
      raw = await fs.readFile(this.statePath, 'utf8');
    } catch (err) {
      if (isNotFound(err)) return emptyState();
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<CatalogState>;
      const entries: Record<string, CatalogStateEntry> = {};
      if (parsed && typeof parsed.entries === 'object' && parsed.entries) {
        for (const [key, value] of Object.entries(parsed.entries)) {
          if (value && typeof value === 'object' && typeof (value as CatalogStateEntry).sha === 'string') {
            entries[key] = value as CatalogStateEntry;
          }
        }
      }
      return {
        version: STATE_VERSION,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        entries,
      };
    } catch (err) {
      console.warn(`[catalog] ignoring corrupt ${path.basename(this.statePath)}: ${describeFsError(err)}`);
      return emptyState();
    }
  }

  async writeState(state: CatalogState): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await this.writeAtomic(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  /**
   * Persist one payload atomically. Returns the stored byte length.
   * `body` for mrs is the base64 text from the normalizer; the raw bytes are decoded
   * and written as binary so the file can be served verbatim.
   */
  async writePayload(
    key: string,
    delivery: RuleDelivery,
    body: string,
    options: { binary?: boolean } = {},
  ): Promise<{ file: string; bytes: number; sha: string }> {
    await this.ensureDirs();
    const file = this.payloadPath(key, delivery);
    const data: string | Uint8Array = options.binary ? Buffer.from(body, 'base64') : body;
    await this.writeAtomic(file, data);
    const bytes = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
    return { file, bytes, sha: sha256Hex(data) };
  }

  /**
   * Read one payload file. `mrs` files come back base64-encoded (matching
   * `RulePayload.body`), YAML files come back as text.
   */
  async readPayload(
    key: string,
    delivery: RuleDelivery,
    meta?: { sha?: string; entryCount?: number; fetchedAt?: string },
  ): Promise<(RulePayload & { mtimeMs: number }) | undefined> {
    const file = this.payloadPath(key, delivery);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
    if (!stat.isFile()) return undefined;

    const raw = await fs.readFile(file);
    const body = delivery === 'mrs' ? raw.toString('base64') : raw.toString('utf8');
    return {
      key,
      delivery,
      body,
      binary: delivery === 'mrs',
      entryCount: meta?.entryCount ?? 0,
      sha: sha256Hex(raw),
      bytes: raw.byteLength,
      fetchedAt: meta?.fetchedAt ?? stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
    };
  }

  async removePayload(key: string, delivery: RuleDelivery): Promise<void> {
    try {
      await fs.unlink(this.payloadPath(key, delivery));
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  /** Write via `<file>.<pid>.<n>.tmp` + rename, so readers never see partial data. */
  private async writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
    const dir = path.dirname(file);
    await fs.mkdir(dir, { recursive: true });
    this.tmpCounter += 1;
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${this.tmpCounter}.tmp`);
    try {
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }
}

export function isNotFound(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOENT');
}

export function describeFsError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return code ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}
