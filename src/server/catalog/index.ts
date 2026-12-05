/**
 * `createCatalog` — the rule directory + sync module.
 *
 * Owns:
 *  - `catalog/catalog.json` (the manifest, validated by `manifest.ts`),
 *  - `<dataDir>/rules/*.{yaml,mrs}` (normalized payload snapshots, `store.ts`),
 *  - `<dataDir>/catalog-state.json` (sha / entryCount / etag per key),
 *  - `<dataDir>/custom-rulesets.json` (user-authored rulesets, `custom.ts`),
 *  - `<dataDir>/ruleset-overlays.json` (manual entries added to synced rulesets, `overlay.ts`),
 *  - the built-in rulesets from `src/shared/builtin-sets.ts` (payload synthesized from a
 *    literal domain list, never fetched),
 *  - the sync state machine (`sync.ts`) and an in-memory payload cache.
 *
 * The rest of the server only ever sees `RuleCatalog` (`src/server/contracts.ts`).
 */
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BUILTIN_LOCAL_SETS, builtinLocalSet } from '../../shared/builtin-sets.js';
import type { RuleCategory, RulePayload, RuleSetMeta, RuleSetOverlayView, SyncReport } from '../../shared/types.js';
import type { CreateCatalog, CustomRuleSetInput, CustomRuleSetPatch, RuleCatalog } from '../contracts.js';
import { createLogger } from '../logger.js';
import { builtinSetMeta, builtinSetPayload } from './builtin.js';
import {
  CUSTOM_KEY_PREFIX,
  CUSTOM_LIMITS,
  CustomRuleSetError,
  CustomRuleSetStore,
  customRuleSetMeta,
  customRuleSetPayload,
  isCustomKey,
  normalizeCustomEntries,
  validateCustomCategory,
  validateCustomName,
  type CustomRuleSet,
} from './custom.js';
import {
  ManifestError,
  manifestSetToMeta,
  parseManifest,
  type CatalogManifest,
} from './manifest.js';
import { parsePayloadDocument, renderPayload } from './normalize.js';
import {
  OverlayError,
  OverlayStore,
  mergePayloadEntries,
  normalizeOverlayEntries,
  overlayView,
  type RuleSetOverlay,
} from './overlay.js';
import { asciiSlug, uniqueSlug } from '../render/slug.js';
import { shortHash } from '../util/ids.js';
import type { CatalogFetcher } from './sources.js';
import { describeFsError, CatalogStore, emptyState, isNotFound, sha256Hex, type CatalogState } from './store.js';
import { syncSets } from './sync.js';

interface CachedPayload {
  payload: RulePayload;
  mtimeMs: number;
  size: number;
  /** 人工条目的版本（updatedAt）；合并结果随它变化，缓存必须一起比对。 */
  overlayToken: string;
}

/**
 * Build a rule catalog bound to one data directory.
 *
 * ```ts
 * const catalog = createCatalog({
 *   dataDir: path.join(root, 'data'),
 *   manifestPath: path.join(root, 'catalog', 'catalog.json'),
 *   fetcher,
 * });
 * await catalog.init();
 * await catalog.sync({});                    // everything in the manifest
 * await catalog.payload('blackmatrix7/YouTube');
 * ```
 */
export const createCatalog: CreateCatalog = (opts): RuleCatalog => {
  const store = new CatalogStore(opts.dataDir);
  const fetcher = opts.fetcher as CatalogFetcher;
  // Custom rulesets live in their own JSON file; a corrupt file is moved aside by
  // `JsonFile` instead of killing the boot (the synced catalog keeps working).
  const customStore = CustomRuleSetStore.create({
    filePath: path.join(opts.dataDir, 'custom-rulesets.json'),
    logger: opts.logger ?? createLogger('warn', 'catalog:custom'),
  });
  // 人工条目也是独立文件，`sync()` 从不读写它 —— 上游更新因此不会覆盖用户追加的行。
  const overlayStore = OverlayStore.create({
    filePath: path.join(opts.dataDir, 'ruleset-overlays.json'),
    logger: opts.logger ?? createLogger('warn', 'catalog:overlay'),
  });

  let manifest: CatalogManifest | undefined;
  let state: CatalogState = emptyState();
  let metas: RuleSetMeta[] = [];
  let metaByKey = new Map<string, RuleSetMeta>();
  /** Custom rulesets in file order; `customByKey` is the same list indexed by key. */
  let customItems: CustomRuleSet[] = [];
  let customByKey = new Map<string, CustomRuleSet>();
  /** 人工条目按 key 索引（只保存有内容的条目，空数组即删除）。 */
  let overlayByKey = new Map<string, RuleSetOverlay>();
  let lastReport: SyncReport | undefined;
  let initPromise: Promise<void> | undefined;
  const cache = new Map<string, CachedPayload>();
  const mrsCache = new Map<string, CachedPayload>();

  /* ------------------------------- init ------------------------------- */

  async function doInit(): Promise<void> {
    await store.ensureDirs();
    manifest = await readManifest(opts.manifestPath);
    state = await store.readState();
    // A missing `custom-rulesets.json` is simply an empty list (first boot, or a
    // deployment that never used the feature).
    await customStore.init();
    customItems = customStore.all();
    await overlayStore.init();
    overlayByKey = new Map(overlayStore.all().map((item) => [item.key, item]));
    rebuildIndex();
  }

  function init(): Promise<void> {
    if (!initPromise) {
      initPromise = doInit().catch((err: unknown) => {
        // Allow a later retry (e.g. the manifest was not deployed yet).
        initPromise = undefined;
        throw err;
      });
    }
    return initPromise;
  }

  async function ensureInit(): Promise<void> {
    await init();
  }

  function rebuildIndex(): void {
    const next: RuleSetMeta[] = [];
    const nextIndex = new Map<string, RuleSetMeta>();
    const nextCustom = new Map<string, CustomRuleSet>();
    for (const set of manifest?.sets ?? []) {
      const meta = manifestSetToMeta(set);
      const entry = state.entries[set.key];
      if (entry) {
        meta.delivery = entry.delivery ?? meta.delivery;
        meta.kind = entry.kind ?? meta.kind;
        if (entry.behavior) meta.behavior = entry.behavior;
        meta.entryCount = entry.entryCount ?? meta.entryCount;
        meta.sha = entry.sha;
        meta.bytes = entry.bytes;
        if (entry.mrsBytes !== undefined) meta.mrsBytes = entry.mrsBytes;
        meta.fetchedAt = entry.fetchedAt;
        if (entry.upstreamUpdatedAt) meta.upstreamUpdatedAt = entry.upstreamUpdatedAt;
      }
      next.push(meta);
      nextIndex.set(meta.key, meta);
    }
    // 内置规则集（`builtin/*`）：清单里没有它们（没有上游、同步也永远不碰），但载荷由
    // `builtin.ts` 即时合成，所以它们和普通规则集一样能被引用、预览、加人工条目。
    // 放在 manifest 之后、自定义之前，列表顺序即「上游 → 内置 → 用户自建」。
    for (const builtin of BUILTIN_LOCAL_SETS) {
      if (nextIndex.has(builtin.key)) continue;
      const meta = builtinSetMeta(builtin);
      next.push(meta);
      nextIndex.set(meta.key, meta);
    }
    // 人工条目挂在「有载荷的」规则集上（上游 / 内置都算）；`overlayCount` 有值时 UI 才显示徽标。
    for (const [key, overlay] of overlayByKey) {
      const meta = nextIndex.get(key);
      if (meta && overlay.entries.length > 0) meta.overlayCount = overlay.entries.length;
    }
    // Custom rulesets come last (the picker groups by source anyway) and are never
    // touched by `sync()`: that engine only walks manifest keys.
    for (const item of customItems) {
      const meta = customRuleSetMeta(item);
      const collided = nextIndex.get(meta.key);
      if (collided) {
        // A manifest entry with the same key wins nothing: user data must survive, so
        // drop the manifest duplicate from the listing rather than shadowing it silently.
        const index = next.indexOf(collided);
        if (index >= 0) next.splice(index, 1);
      }
      next.push(meta);
      nextIndex.set(meta.key, meta);
      nextCustom.set(meta.key, item);
    }
    metas = next;
    metaByKey = nextIndex;
    customByKey = nextCustom;
  }

  /* ------------------------------ queries ----------------------------- */

  function list(): RuleSetMeta[] {
    // Copy: callers sort/filter the picker list and must not reshuffle our index.
    return [...metas];
  }

  function get(key: string): RuleSetMeta | undefined {
    return metaByKey.get(key);
  }

  /** 该 key 的人工条目；没有时是空数组（读多写少，直接返回内存里的只读列表）。 */
  function overlayEntriesFor(key: string): readonly string[] {
    return overlayByKey.get(key)?.entries ?? [];
  }

  /** 缓存键里的 overlay 版本：人工条目一变，合并结果就必须重算。 */
  function overlayTokenFor(key: string): string {
    const item = overlayByKey.get(key);
    return item && item.entries.length > 0 ? item.updatedAt : '';
  }

  /**
   * 「上游快照 + 人工条目」的合并正文。
   *
   * 上游条目先按 delivery 翻译成完整规则行（`yaml-domain` 的裸域名 → `DOMAIN-SUFFIX,...`），
   * 再追加人工条目并按精确行去重；结果一律按 `yaml-classical` 交付，`entryCount` / `bytes` /
   * `sha` 都按合并后的正文计算 —— `sha` 一变，provider 的 ETag 跟着变，客户端才会重新拉取。
   */
  function mergeOverlayPayload(
    key: string,
    meta: RuleSetMeta,
    read: { body: string },
    overlay: readonly string[],
  ): RulePayload | undefined {
    // 二进制 mrs 没有可合并的条目：载荷原样交付，人工条目由渲染层逐条内联
    // （`assembleRules` 在处理 provider 规则时会紧跟着输出它们）。
    if (meta.delivery === 'mrs') return undefined;
    const entries = mergePayloadEntries(meta.delivery, parsePayloadDocument(read.body), overlay);
    const body = renderPayload(entries);
    return {
      key,
      delivery: 'yaml-classical',
      body,
      binary: false,
      entryCount: entries.length,
      sha: sha256Hex(body),
      bytes: Buffer.byteLength(body, 'utf8'),
      fetchedAt: state.entries[key]?.fetchedAt ?? new Date().toISOString(),
    };
  }

  async function payload(key: string): Promise<RulePayload | undefined> {
    await ensureInit();
    // Custom rulesets have no snapshot on disk: the body is derived from the stored
    // entries, so `preview` and the renderer see exactly what the user typed.
    const custom = customByKey.get(key);
    if (custom) return customRuleSetPayload(custom);
    // 内置规则集也没有磁盘快照：正文由 `builtin-sets.ts` 的字面量即时渲染。人工条目走和
    // 上游规则集相同的合并路径（追加在末尾，按精确行去重，改按 `yaml-classical` 交付）。
    const builtin = builtinLocalSet(key);
    if (builtin) {
      const base = builtinSetPayload(builtin);
      const overlay = overlayEntriesFor(key);
      return overlay.length > 0
        ? (mergeOverlayPayload(key, builtinSetMeta(builtin), base, overlay) ?? base)
        : base;
    }

    const meta = metaByKey.get(key);
    if (!meta) return undefined;
    const entry = state.entries[key];
    const overlay = overlayEntriesFor(key);
    const overlayToken = overlayTokenFor(key);

    let stat;
    try {
      stat = await fs.stat(store.payloadPath(key, meta.delivery));
    } catch (err) {
      if (!isNotFound(err)) console.warn(`[catalog] cannot stat payload ${key}: ${describeFsError(err)}`);
      cache.delete(key);
      return undefined;
    }

    const cached = cache.get(key);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.overlayToken === overlayToken
    ) {
      return cached.payload;
    }

    const read = await store.readPayload(key, meta.delivery, {
      entryCount: entry?.entryCount,
      fetchedAt: entry?.fetchedAt,
    });
    if (!read) return undefined;

    // Self-heal: a payload written by an older run may not match the state file.
    if (entry?.sha && entry.sha !== read.sha) {
      console.warn(`[catalog] payload sha mismatch for ${key}; serving the file on disk`);
    }

    const merged = overlay.length > 0 && !read.binary ? mergeOverlayPayload(key, meta, read, overlay) : undefined;
    const result: RulePayload = merged ?? {
      key,
      delivery: meta.delivery,
      body: read.body,
      binary: read.binary,
      entryCount: entry?.entryCount ?? countEntries(read),
      sha: read.sha,
      bytes: read.bytes,
      fetchedAt: entry?.fetchedAt ?? read.fetchedAt,
    };
    cache.set(key, { payload: result, mtimeMs: stat.mtimeMs, size: stat.size, overlayToken });
    return result;
  }

  function countEntries(read: RulePayload): number {
    if (read.binary) return 0;
    return parsePayloadDocument(read.body).length;
  }

  /**
   * Derived `.mrs` snapshot for a compacted domain list. Served instead of the YAML for
   * clients that understand `format: mrs`; `inline` profiles keep using `payload()`.
   */
  async function mrsPayload(key: string): Promise<RulePayload | undefined> {
    await ensureInit();
    // Custom rulesets are always served as YAML — there is no compacted `.mrs` twin.
    if (customByKey.has(key)) return undefined;
    // 人工条目不在 `.mrs` 里：有 overlay 的规则集回落到 YAML 交付，否则客户端会漏掉这些行。
    if (overlayEntriesFor(key).length > 0) return undefined;
    if (!state.entries[key]?.mrsBytes) return undefined;

    let stat;
    try {
      stat = await fs.stat(store.mrsPayloadPath(key));
    } catch (err) {
      if (!isNotFound(err)) console.warn(`[catalog] cannot stat mrs ${key}: ${describeFsError(err)}`);
      mrsCache.delete(key);
      return undefined;
    }

    const cached = mrsCache.get(key);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.payload;

    const read = await store.readMrsPayload(key);
    if (!read) return undefined;
    const result: RulePayload = {
      key,
      delivery: 'mrs',
      body: read.body,
      binary: true,
      entryCount: state.entries[key]?.entryCount ?? 0,
      sha: read.sha,
      bytes: read.bytes,
      fetchedAt: state.entries[key]?.fetchedAt ?? read.fetchedAt,
    };
    mrsCache.set(key, { payload: result, mtimeMs: stat.mtimeMs, size: stat.size, overlayToken: '' });
    return result;
  }

  function ready(): string[] {
    if (!manifest) {
      // Contract expects `init()` first; kick it off and report "nothing ready" meanwhile.
      void init().catch((err: unknown) => {
        console.warn(`[catalog] init failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      return [];
    }
    const out: string[] = [];
    for (const set of manifest.sets) {
      if (existsSync(store.payloadPath(set.key, set.delivery))) out.push(set.key);
    }
    // Custom rulesets always have a payload (built from the stored entries), so a
    // profile may reference them from the very first render.
    for (const item of customItems) out.push(item.key);
    // 内置规则集同理：载荷由字面量表即时合成，不依赖同步。
    for (const builtin of BUILTIN_LOCAL_SETS) out.push(builtin.key);
    return out;
  }

  /* ------------------------------- sync ------------------------------- */

  /**
   * Runs are serialized: the cron job and the "sync now" button may fire at the same
   * time, and two concurrent runs would interleave their `catalog-state.json` writes.
   */
  let syncChain: Promise<unknown> = Promise.resolve();

  function sync(syncOpts?: { keys?: string[]; force?: boolean }): Promise<SyncReport> {
    const run = syncChain.then(
      () => runSync(syncOpts),
      () => runSync(syncOpts),
    );
    syncChain = run.catch(() => undefined);
    return run;
  }

  async function runSync(syncOpts?: { keys?: string[]; force?: boolean }): Promise<SyncReport> {
    await ensureInit();
    if (!manifest) throw new ManifestError('catalog manifest is not loaded');
    const report = await syncSets(
      {
        store,
        fetcher,
        manifest,
        state,
        onEntry: () => {
          /* index is rebuilt once at the end of the run */
        },
      },
      { keys: syncOpts?.keys, force: syncOpts?.force },
    );
    lastReport = report;
    rebuildIndex();
    for (const entry of report.entries) {
      if (entry.status === 'updated') {
        cache.delete(entry.key);
        mrsCache.delete(entry.key);
      }
    }
    return report;
  }

  function lastSync(): SyncReport | undefined {
    return lastReport;
  }

  /* -------------------------- custom rulesets ------------------------- */

  /** 下一次写入的时间戳：至少比上一次大 1 ms，`updatedAt` 才会「真的变了」。 */
  function nextTimestamp(previous?: string): string {
    const now = Date.now();
    const last = previous ? Date.parse(previous) : Number.NaN;
    return new Date(Number.isNaN(last) ? now : Math.max(now, last + 1)).toISOString();
  }

  /** 当前已被占用的 slug（manifest 与自定义都要避开，key 才会全局唯一）。 */
  function usedSlugs(): Set<string> {
    const used = new Set<string>();
    for (const key of metaByKey.keys()) {
      const slash = key.indexOf('/');
      used.add(slash >= 0 ? key.slice(slash + 1) : key);
    }
    return used;
  }

  /**
   * `custom/<slug>` 里的 slug：名称转 ASCII（`X 补丁` → `x`），全 CJK/emoji 名称退化成
   * `rs-<8 位哈希>`，重名由 `uniqueSlug` 追加 `-2`、`-3`……
   */
  function customSlugBase(name: string): string {
    const ascii = asciiSlug(name).slice(0, CUSTOM_LIMITS.slugChars).replace(/^-+|-+$/g, '');
    if (ascii !== '') return ascii;
    return `rs-${shortHash(name.trim() || 'custom-ruleset', 8)}`;
  }

  /** 写盘后重新读一次文件，保证内存索引 = 磁盘真相。 */
  async function reloadCustom(): Promise<void> {
    customItems = customStore.all();
    rebuildIndex();
  }

  /**
   * 自定义规则集的增删改串行执行：slug 唯一性是「读现有 keys → 选 slug → 写文件」，
   * 两个并发创建同名规则集本来会挑到同一个 slug 并互相覆盖。
   */
  let customChain: Promise<unknown> = Promise.resolve();

  function withCustomLock<T>(run: () => Promise<T>): Promise<T> {
    const next = customChain.then(run, run);
    customChain = next.catch(() => undefined);
    return next;
  }

  function requireCustom(key: string): CustomRuleSet {
    const item = customByKey.get(key);
    if (!item) throw new CustomRuleSetError('not_found', `自定义规则集不存在: ${key}`);
    return item;
  }

  function createCustom(input: CustomRuleSetInput): Promise<RuleSetMeta> {
    return withCustomLock(async () => {
      await ensureInit();
      const name = validateCustomName(input.name);
      const category: RuleCategory = validateCustomCategory(input.category);
      const entries = normalizeCustomEntries(input.entries);
      const slug = uniqueSlug(customSlugBase(name), usedSlugs());
      const timestamp = new Date().toISOString();
      const item: CustomRuleSet = {
        key: `${CUSTOM_KEY_PREFIX}${slug}`,
        name,
        category,
        entries,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await customStore.put(item);
      await reloadCustom();
      return customRuleSetMeta(item);
    });
  }

  function updateCustom(key: string, patch: CustomRuleSetPatch): Promise<RuleSetMeta> {
    return withCustomLock(async () => {
      await ensureInit();
      const current = requireCustom(key);
      const next: CustomRuleSet = {
        key: current.key, // key 一旦创建就固定，改名不会换 URL
        name: patch.name !== undefined ? validateCustomName(patch.name) : current.name,
        category:
          patch.category !== undefined ? validateCustomCategory(patch.category) : current.category,
        entries:
          patch.entries !== undefined ? normalizeCustomEntries(patch.entries) : [...current.entries],
        createdAt: current.createdAt,
        updatedAt: nextTimestamp(current.updatedAt),
      };
      await customStore.put(next);
      await reloadCustom();
      return customRuleSetMeta(next);
    });
  }

  function deleteCustom(key: string): Promise<boolean> {
    return withCustomLock(async () => {
      await ensureInit();
      if (!customByKey.has(key)) return false;
      await customStore.remove(key);
      await reloadCustom();
      return true;
    });
  }

  /* ---------------------------- overlays ------------------------------ */

  /**
   * 人工条目的写入也串行执行：「读现有记录 → 算时间戳 → 写文件」两步之间插进另一个
   * PUT 会让 `createdAt` 和内存索引对不上（文件本身由 `JsonFile` 的队列保护）。
   */
  let overlayChain: Promise<unknown> = Promise.resolve();

  function withOverlayLock<T>(run: () => Promise<T>): Promise<T> {
    const next = overlayChain.then(run, run);
    overlayChain = next.catch(() => undefined);
    return next;
  }

  /** 写盘后重新读一次文件并重建索引（`overlayCount` 跟着变，合并载荷的缓存也要失效）。 */
  function reloadOverlays(): void {
    overlayByKey = new Map(overlayStore.all().map((item) => [item.key, item]));
    rebuildIndex();
  }

  async function readOverlay(key: string): Promise<RuleSetOverlayView> {
    await ensureInit();
    return overlayView(key, overlayByKey.get(key));
  }

  function setOverlay(key: string, entries: string[]): Promise<RuleSetOverlayView> {
    return withOverlayLock(async () => {
      await ensureInit();
      const meta = metaByKey.get(key);
      if (!meta) throw new OverlayError('not_found', `规则集不存在: ${key}`);
      if (isCustomKey(key) || meta.source === 'custom') {
        throw new OverlayError(
          'invalid',
          `自定义规则集不支持人工条目，请直接编辑规则集: ${key}`,
        );
      }
      const current = overlayByKey.get(key);
      // 空数组 = 清除：整条记录删掉，文件里不留空壳。
      if (entries.length === 0) {
        if (current) {
          await overlayStore.remove(key);
          reloadOverlays();
          cache.delete(key);
        }
        return { key, entries: [] };
      }
      const normalized = normalizeOverlayEntries(entries);
      const timestamp = nextTimestamp(current?.updatedAt);
      const item: RuleSetOverlay = {
        key,
        entries: normalized,
        createdAt: current?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      await overlayStore.put(item);
      reloadOverlays();
      cache.delete(key);
      return { key, entries: [...normalized], updatedAt: item.updatedAt };
    });
  }

  return {
    init,
    list,
    get,
    payload,
    mrsPayload,
    ready,
    sync,
    lastSync,
    createCustom,
    updateCustom,
    deleteCustom,
    overlay: readOverlay,
    setOverlay,
  };
};

/* ------------------------------------------------------------------ */
/* manifest loading                                                    */
/* ------------------------------------------------------------------ */

/** Read + validate the manifest file; every failure becomes a readable message. */
export async function readManifest(manifestPath: string): Promise<CatalogManifest> {
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch (err) {
    if (isNotFound(err)) {
      throw new ManifestError(`catalog manifest not found: ${manifestPath}`);
    }
    throw new ManifestError(`cannot read catalog manifest ${manifestPath}: ${describeFsError(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ManifestError(
      `catalog manifest ${manifestPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return parseManifest(parsed);
}
