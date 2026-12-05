/**
 * Server-internal contracts. `catalog/` (agent C) implements `RuleCatalog`;
 * the rest of the server (agent A) consumes it. Keep both sides in sync — never
 * re-declare these shapes locally.
 */
import type {
  FetchHit,
  FetchLogView,
  LoginHit,
  LoginLogView,
  Profile,
  ProxyNode,
  RuleCategory,
  RuleConflict,
  RulePayload,
  RuleSetMeta,
  RuleSetOverlayView,
  Subscription,
  SubscriptionUserInfo,
  SyncReport,
} from '../shared/types.js';
import type { Logger } from './logger.js';

/* ----------------------------- catalog ----------------------------- */

/** Body of `POST /api/catalog/custom`. */
export interface CustomRuleSetInput {
  name: string;
  category?: RuleCategory;
  /** `TYPE,value[,flag]` lines; empty lines and `#` comments are dropped by the service. */
  entries: string[];
}

/** Body of `PUT /api/catalog/custom/:key` — every field optional, `key` never changes. */
export interface CustomRuleSetPatch {
  name?: string;
  category?: RuleCategory;
  entries?: string[];
}

export interface RuleCatalog {  /** Create directories / load the in-memory index. Safe to call twice. */
  init(): Promise<void>;
  /** Every ruleset known to the manifest, with live metadata (entryCount/sha/...). */
  list(): RuleSetMeta[];
  get(key: string): RuleSetMeta | undefined;
  /**
   * Normalized payload for one ruleset, or `undefined` when it was never synced.
   * Custom and built-in rulesets always answer: their body is derived, not downloaded.
   */
  payload(key: string): Promise<RulePayload | undefined>;
  /**
   * Derived `.mrs` snapshot of a big normalized domain list, or `undefined` when this
   * ruleset is not compacted (small list, IP list, or an upstream `.mrs` already).
   */
  mrsPayload(key: string): Promise<RulePayload | undefined>;
  /** Keys whose payload can be served right now: synced snapshots + custom + built-in. */
  ready(): string[];
  /** Download + normalize. Without `keys` it syncs everything referenced by the manifest. */
  sync(opts?: { keys?: string[]; force?: boolean }): Promise<SyncReport>;
  lastSync(): SyncReport | undefined;
  /**
   * Create a user-authored ruleset (`source: 'custom'`, `key: 'custom/<slug>'`) and persist
   * it. Validation failures throw `CustomRuleSetError` with a user-facing Chinese message.
   */
  createCustom(input: CustomRuleSetInput): Promise<RuleSetMeta>;
  /** Patch a custom ruleset in place; the key never changes. Unknown key ⇒ `not_found`. */
  updateCustom(key: string, patch: CustomRuleSetPatch): Promise<RuleSetMeta>;
  /** Remove a custom ruleset; `false` when the key is not a custom ruleset. */
  deleteCustom(key: string): Promise<boolean>;
  /**
   * 读取某个规则集上的人工条目；没有时返回 `{ key, entries: [] }`。
   * `custom/*` 规则集永远没有 overlay（它们本身就是用户内容）。
   */
  overlay(key: string): Promise<RuleSetOverlayView>;
  /**
   * 覆盖写人工条目（空数组 = 清除）。key 必须是目录里已存在的规则集（`custom/*` 除外）：
   * 未知 key 抛 `OverlayError('not_found')`，`custom/*` / 校验失败抛 `OverlayError('invalid')`。
   */
  setOverlay(key: string, entries: string[]): Promise<RuleSetOverlayView>;
}

/* ---------------------------- subscription -------------------------- */

export interface ParseInput {
  /** Raw response body (or pasted text). */
  content: string;
  /** `content-type` header, used as a hint only. */
  contentType?: string;
  /** Original URL, for error messages and relative provider resolution. */
  url?: string;
}

export interface ParseResult {
  format: 'clash' | 'base64' | 'uri-list' | 'singbox' | 'unknown';
  proxies: ProxyNode[];
  hosts: Record<string, string>;
  userinfo?: SubscriptionUserInfo;
  providerUrls: string[];
  /** Nodes/links that were skipped, with a short reason. */
  errors: string[];
  skipped: number;
}

export interface SubFetcher {
  /**
   * GET a URL with safety limits. Tries `ua` first, then a rotation of common
   * client user-agents. Returns the body as text.
   */
  fetchText(url: string, ua?: string): Promise<FetchedText>;
  /** Same as `fetchText` but returns bytes (used for `.mrs` rule payloads). */
  fetchBytes(url: string, ua?: string): Promise<FetchedBytes>;
}

export interface FetchedBase {
  status: number;
  url: string;
  headers: Record<string, string>;
  /** The UA that produced this response. */
  ua: string;
}

export interface FetchedText extends FetchedBase {
  body: string;
}

export interface FetchedBytes extends FetchedBase {
  bytes: Uint8Array;
}

/* ------------------------------- store ------------------------------ */

export interface SubscriptionRepository {
  all(): Subscription[];
  get(id: string): Subscription | undefined;
  put(sub: Subscription): Promise<void>;
  /**
   * Apply a patch to the newest stored row (atomic w.r.t. concurrent writers) and
   * return it, or `undefined` when the row is gone. Use this instead of
   * read-modify-`put` whenever two writers (API PATCH, refresh, scheduler) can touch
   * the same row.
   */
  patch(id: string, mutate: (current: Subscription) => Subscription): Promise<Subscription | undefined>;
  remove(id: string): Promise<void>;
}

export interface ProfileRepository {
  all(): Profile[];
  get(id: string): Profile | undefined;
  getByToken(token: string): Profile | undefined;
  put(profile: Profile): Promise<void>;
  remove(id: string): Promise<void>;
}

/* ---------------------------- fetch log ----------------------------- */

/**
 * 「获取记录」仓库：成功拉取 `/sub/:token` 的审计流水。
 * `record` 在路由里必须可以被 try/catch 包住 —— 写日志失败绝不能影响订阅交付。
 */
export interface FetchLogRepository {
  /** 追加一条原始记录 + 合并访客聚合，超出容量按最旧淘汰后落盘。 */
  record(hit: FetchHit): Promise<void>;
  /** 纯内存快照（不触发写盘）：统计 + 访客 + 最近 `limit` 条原始记录。 */
  list(profileId: string, limit: number): FetchLogView;
  /** 只清这一个 profile 的原始记录与访客聚合。 */
  clear(profileId: string): Promise<void>;
}

/* ---------------------------- login log ------------------------------ */

/**
 * 「登录记录」仓库：成功登录的审计流水。
 * `record` 同样必须在登录路由里被 try/catch 包住 —— 写日志失败绝不能把登录变成 500。
 */
export interface LoginLogRepository {
  /** 追加一条成功登录 + 合并访客聚合，超出容量按最旧淘汰后落盘。 */
  record(hit: LoginHit): Promise<void>;
  /**
   * 纯内存快照（不触发写盘）：统计 + 访客 + 最近 `limit` 条原始记录。
   * `currentSessionFp` 原样带进返回体，供 UI 标出「你正在用的这一条」。
   */
  list(limit: number, currentSessionFp?: string): LoginLogView;
  /** 清空全部登录记录与访客聚合。 */
  clear(): Promise<void>;
}

/* ------------------------------ renderer ---------------------------- */

export interface BuildRuleInput {
  profile: Profile;
  catalog: RuleCatalog;
  /**
   * profile group id -> proxy-group its rules point to (the App group's own name). The
   * renderer passes the names it actually emitted so `rules:` and `proxy-groups:`
   * can never drift; a missing entry falls back to `Proxies`.
   */
  groupTargets: Map<string, string>;
}

export interface BuiltRule {
  /** Line written into `rules:` */
  line: string;
  groupId: string;
  groupName: string;
  origin: string;
}

export interface BuildRuleOutput {
  rules: BuiltRule[];
  /** providerKey -> payload key (urls are derived per profile token). */
  providers: Map<string, string>;
  /**
   * providerKey -> rule line to emit when the payload is not available yet
   * (e.g. `GEOIP,CN,DIRECT,no-resolve` in place of an unsynced CN-IP ruleset).
   */
  fallbacks: Map<string, string>;
  duplicatesRemoved: number;
  conflicts: RuleConflict[];
  warnings: string[];
  perGroup: Map<string, number>;
}

/* ------------------------- catalog factory -------------------------- */

/** Implemented by `src/server/catalog/index.ts`. */
export type CreateCatalog = (opts: {
  dataDir: string;
  manifestPath: string;
  fetcher: SubFetcher;
  /** Optional: custom-ruleset store warnings go here (assemblers need not pass it). */
  logger?: Logger;
}) => RuleCatalog;

