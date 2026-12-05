/**
 * Shared contracts between server, web UI and the rule-catalog worker.
 * Every module codes against these types — do not duplicate them elsewhere.
 */

/* ------------------------------------------------------------------ */
/* Rule catalog                                                        */
/* ------------------------------------------------------------------ */

export type RuleSource = 'blackmatrix7' | 'loyalsoldier' | 'meta-rules' | 'builtin' | 'custom';

/** How a ruleset is delivered to the client. */
export type RuleDelivery =
  | 'yaml-domain' // payload of plain/`+.` domains, behavior=domain
  | 'yaml-ipcidr' // payload of plain CIDRs, behavior=ipcidr
  | 'yaml-classical' // full mihomo rule strings, behavior=classical
  | 'mrs'; // mihomo binary ruleset, behavior from the mrs header

export type RuleKind = 'domain' | 'ipcidr' | 'classical';

export type RuleCategory =
  | 'base' // private / cn / ads / tld
  | 'streaming'
  | 'ai'
  | 'social'
  | 'game'
  | 'dev'
  | 'shopping'
  | 'finance'
  | 'news'
  | 'office'
  | 'cloud'
  | 'other';

export interface RuleSetMeta {
  /** Stable identifier, unique across sources: `<source>/<slug>` e.g. `blackmatrix7/YouTube`. */
  key: string;
  /** Display name shown in the catalog, e.g. `YouTube`. */
  name: string;
  source: RuleSource;
  category: RuleCategory;
  icon?: string;
  /**
   * Upstream location, relative to the source root. The sync layer resolves it to a
   * concrete URL via `SOURCE_URL_TEMPLATES`. Example: `rule/Clash/YouTube/YouTube.yaml`.
   */
  upstreamPath: string;
  delivery: RuleDelivery;
  /** mihomo `behavior` of the served payload. Required when `delivery === 'mrs'`. */
  behavior?: 'domain' | 'ipcidr' | 'classical';
  /** Primary content kind after normalization. */
  kind: RuleKind;
  /**
   * Entry count from the last successful sync. **0 is ambiguous**: it means "unknown" for
   * `delivery: 'mrs'` (binary payload carries no count) and "no entries" for normalized text
   * lists. Never use it to detect "synced" — use `fetchedAt`.
   */
  entryCount: number;
  /** Upstream "UPDATED" header when published (YYYY-MM-DD or ISO string). */
  upstreamUpdatedAt?: string;
  /** Local fetch time (ISO). */
  fetchedAt?: string;
  /** sha256 of the normalized payload, used for ETag + change detection. */
  sha?: string;
  bytes?: number;
  /**
   * Size of the derived `.mrs` snapshot the server keeps for big domain lists
   * (`delivery: 'yaml-domain'` only). Clients that can read `format: mrs` are pointed at
   * it instead of the multi-megabyte YAML; `inline` profiles keep expanding the YAML.
   */
  mrsBytes?: number;
  /** Free-form warning surfaced in the UI, e.g. stale upstream list. */
  notes?: string;
  /** Suggested target group id (`main` | `auto` | `region:hk` | ...). */
  defaultTarget?: GroupTarget;
  /** Rulesets that make sense to merge with this one (same service, fresher source). */
  overlays?: string[];
  /**
   * 用户给这个（上游同步的）规则集追加的人工条目数。缺省 / 0 表示没有人工条目；
   * 有值时 UI 显示徽标，并且交付内容 = 上游快照 + 人工条目（见 `RuleSetOverlayView`）。
   */
  overlayCount?: number;
  /** Hide from the picker unless `showAll` is set. */
  hidden?: boolean;
}

/**
 * 规则集人工条目（overlay）：用户往「上游同步来的规则集」里追加的规则行。
 * 只做增加，不能禁用上游条目；上游同步不会覆盖它。
 */
export interface RuleSetOverlayView {
  key: string;
  /** `TYPE,value[,flag]` 行，顺序即插入顺序。 */
  entries: string[];
  /** 最后一次保存时间（ISO）。没有人工条目时省略。 */
  updatedAt?: string;
}

/** Normalized payload ready to be served to a client. */
export interface RulePayload {
  key: string;
  delivery: RuleDelivery;
  /** Content of the payload file, UTF-8 text. For `mrs` this holds base64 of the binary. */
  body: string;
  /** Whether `body` is base64-encoded binary (mrs only). */
  binary: boolean;
  entryCount: number;
  sha: string;
  bytes: number;
  fetchedAt: string;
}

export interface SyncReportEntry {
  key: string;
  status: 'updated' | 'unchanged' | 'failed' | 'skipped';
  entryCount?: number;
  bytes?: number;
  error?: string;
  ms: number;
}

export interface SyncReport {
  startedAt: string;
  finishedAt: string;
  total: number;
  updated: number;
  unchanged: number;
  failed: number;
  entries: SyncReportEntry[];
}

/* ------------------------------------------------------------------ */
/* Subscriptions                                                       */
/* ------------------------------------------------------------------ */

export type ProxyProtocol =
  | 'ss'
  | 'ssr'
  | 'vmess'
  | 'vless'
  | 'trojan'
  | 'hysteria'
  | 'hysteria2'
  | 'tuic'
  | 'socks5'
  | 'http'
  | 'other';

/** A node as understood by mihomo; passthrough of every protocol-specific field. */
export interface ProxyNode {
  name: string;
  type: string;
  server: string;
  port: number;
  udp?: boolean;
  [field: string]: unknown;
}

export interface SubscriptionUserInfo {
  upload?: number;
  download?: number;
  total?: number;
  /** Unix seconds. */
  expire?: number;
}

export type SubscriptionSourceKind = 'url' | 'paste';

/**
 * Per-subscription automatic refresh, switched on from the subscriptions page.
 * Only URL sources can be refreshed — a pasted payload has no upstream to pull.
 */
export interface SubscriptionAutoRefresh {
  enabled: boolean;
  /** Minutes between two automatic fetches; clamped to `AUTO_REFRESH_LIMITS`. */
  intervalMinutes: number;
}

export interface Subscription {
  id: string;
  label: string;
  sourceKind: SubscriptionSourceKind;
  /** AES-256-GCM ciphertext (base64) of the URL or the pasted payload. Never expose raw. */
  sourceEnc: string;
  /** Masked URL for display, e.g. `https://sub.example.com/api/v1/client/***`. */
  sourceHint: string;
  /** User-Agent that produced a successful fetch; empty = auto-detect. */
  ua?: string;
  createdAt: string;
  updatedAt: string;
  lastFetchAt?: string;
  lastError?: string;
  status: 'ok' | 'error' | 'unknown';
  proxyCount: number;
  protocols?: Partial<Record<ProxyProtocol, number>>;
  userinfo?: SubscriptionUserInfo;
  /** Node-domain rewrites discovered in the airport profile; merged into the output. */
  hosts?: Record<string, string>;
  /** Proxy-provider URLs discovered inside the airport profile, if any. */
  providerUrls?: string[];
  /** Detected source format. */
  format?: 'clash' | 'base64' | 'uri-list' | 'singbox' | 'unknown';
  /** Automatic refresh switch + interval. Rows written before it existed count as off. */
  autoRefresh?: SubscriptionAutoRefresh;
  /** Last automatic attempt (ISO, success or failure) — the scheduler's clock. */
  lastAutoRefreshAt?: string;
  /** Cached nodes (normalized). */
  proxies?: ProxyNode[];
}

/** Row shape returned by the API (never includes secrets). */
export interface SubscriptionView {
  id: string;
  label: string;
  sourceKind: SubscriptionSourceKind;
  sourceHint: string;
  status: 'ok' | 'error' | 'unknown';
  proxyCount: number;
  protocols: Partial<Record<ProxyProtocol, number>>;
  userinfo?: SubscriptionUserInfo;
  format?: Subscription['format'];
  lastFetchAt?: string;
  lastError?: string;
  hasHosts: boolean;
  /** Always present: the stored choice, or the disabled default for older rows. */
  autoRefresh: SubscriptionAutoRefresh;
  lastAutoRefreshAt?: string;
  /** Next scheduled automatic refresh (ISO); undefined when it cannot run now. */
  nextRefreshAt?: string;
}

/* ------------------------------------------------------------------ */
/* Profiles                                                            */
/* ------------------------------------------------------------------ */

export type GroupTarget =
  | 'main'
  /** 旧值：全局 `♻️ 自动选择`。渲染器仍解析，默认选择下拉不再提供。 */
  | 'auto'
  | 'direct'
  /** Block the App entirely: the group's select group defaults to the REJECT policy. */
  | 'reject'
  | `region:${RegionKey}`
  /** 旧值：应用组互链。渲染器仍解析，默认选择下拉不再提供。 */
  | `group:${string}`
  /** 某份订阅的 select 组（`<订阅名>`）。 */
  | `sub:${string}`
  /** 某份订阅的 url-test 组（`<订阅名> Auto`）。 */
  | `subauto:${string}`;
export type RegionKey = 'hk' | 'tw' | 'jp' | 'sg' | 'us' | 'kr' | 'other';

export interface RegionGroupConfig {
  key: RegionKey;
  name: string;
  /** Case-insensitive regex applied to node names. */
  filter: string;
  enabled: boolean;
  /** Probe URL for the url-test group. */
  testUrl?: string;
}

export interface ProfileGroup {
  id: string;
  name: string;
  icon?: string;
  /** Catalog keys merged (union) into one payload. */
  rulesetKeys: string[];
  target: GroupTarget;
  enabled: boolean;
  order: number;
  /** Include ipcidr rules from the rulesets (off by default: AWS/CDN ranges cause misrouting). */
  includeIp: boolean;
}

/**
 * UDP policy: `inherit` keeps the upstream node untouched — the field is neither
 * written nor overridden, and a node without it stays without it (the default).
 * `on` / `off` explicitly override every node.
 */
export type UdpPolicy = 'inherit' | 'on' | 'off';

export interface ProfileOptions {
  /**
   * provider = thin profile (nodes/rules pulled from us),
   * inline = nodes and rule payloads embedded,
   * local = nodes embedded + rules resolved from the client's own geo databases
   * (GEOSITE/GEOIP/IP-ASN), with a small embedded fallback for lists that have no code.
   */
  mode: 'provider' | 'inline' | 'local';
  /** inherit = leave the upstream `udp` as-is (default); on/off = force it on every node. */
  udp: UdpPolicy;
  /** Drop every ipcidr rule that reaches the client, regardless of group settings. */
  dropIp: boolean;
  /** Remove duplicated (type,value) rules across groups, keeping the first occurrence. */
  dedupe: boolean;
  /** Custom rule lines, placed before every generated group rule. */
  customRules: string[];
  /** Emit a TUN block (desktop clients). */
  tun: boolean;
  /** Emit PROCESS-NAME based rules (Android/desktop only). */
  processRules: boolean;
  /** Emit a REJECT group fed by the ads ruleset. */
  adBlock: boolean;
  /**
   * 是否生成全局 url-test「自动选择」组，默认关闭。关闭时订阅里只有 `Proxies` 和各机场
   * 分组，`<订阅名>` / `<订阅名> Auto` 这一对不受影响。
   */
  autoGroup: boolean;
}

export interface ProfileConfig {
  name: string;
  subscriptionIds: string[];
  groups: ProfileGroup[];
  regions: RegionGroupConfig[];
  options: ProfileOptions;
  /** Free-form mihomo overrides merged into the generated document (ports, dns, ...). */
  overrides?: Record<string, unknown>;
}

export interface Profile {
  id: string;
  name: string;
  /** Secret path segment of the subscription URL. */
  token: string;
  config: ProfileConfig;
  createdAt: string;
  updatedAt: string;
}

export interface ProfileView extends Profile {
  subscriptionUrl: string;
  ruleCount: number;
  providerCount: number;
}

/* ------------------------------------------------------------------ */
/* Fetch log (谁成功拉取过这个分流配置)                                   */
/* ------------------------------------------------------------------ */

/** 成功响应的两种形态：200 真的交付了 YAML，304 客户端手里已是最新。 */
export type FetchResult = 'ok' | 'unchanged';

/** 来源 IP 的出处；只有 `TRUST_PROXY=1` 时才会是三个转发头之一。 */
export type FetchIpSource = 'x-forwarded-for' | 'cf-connecting-ip' | 'x-real-ip' | 'socket';

/**
 * 一条成功拉取记录（`/sub/:token` 的 200 / 304）。
 *
 * 刻意**不存 token 本身**：只留 `shortHash(token, 8)` 的指纹，用来在轮换 token 之后
 * 分辨「这些记录属于哪一版链接」，同时不给数据文件增加第二份凭据。
 */
export interface FetchHit {
  id: string;
  profileId: string;
  /** ISO，服务器时钟。 */
  at: string;
  result: FetchResult;
  /** 归一化后的来源 IP（`::ffff:` 前缀已去掉）。 */
  ip: string;
  ipSource: FetchIpSource;
  /** 仅 `TRUST_PROXY=1` 且带 `x-forwarded-for` 时记录原始链（截断 200 字符）。 */
  forwardedFor?: string;
  /** 截断 200 字符、去掉控制字符。 */
  ua?: string;
  /** 从 UA 猜出的客户端名，见 `describeClient`。 */
  client: string;
  /** Accept 含 `text/html` 或 UA 含 Mozilla —— 很可能是链接被分享、有人在浏览器里打开。 */
  browser: boolean;
  accept?: string;
  acceptLanguage?: string;
  referer?: string;
  secFetchSite?: string;
  secFetchMode?: string;
  /** 请求带着有效的管理面板会话（= 自己登录后在浏览器里打开）。 */
  withSession: boolean;
  durationMs: number;
  /** 交付的 UTF-8 字节数；304 为 0。 */
  bytes: number;
  /** 订阅 token 的短指纹 —— 绝不落 token 本身。 */
  tokenFp: string;
}

/**
 * 访客聚合（长期保留）：原始记录被容量上限淘汰后，仍然能看到「哪个 IP 来过」。
 * 维度是 `profileId + ip + client + ua`。
 */
export interface FetchVisitor {
  profileId: string;
  ip: string;
  client: string;
  browser: boolean;
  /** 最近一次看到的 UA。 */
  ua?: string;
  acceptLanguage?: string;
  firstAt: string;
  lastAt: string;
  /** 含 304。 */
  count: number;
  lastResult: FetchResult;
}

/** `GET /api/profiles/:id/fetches` 的响应。 */
export interface FetchLogView {
  profileId: string;
  stats: {
    /** 保留窗口内的成功拉取次数（含 304）。 */
    total: number;
    /** 其中 200 的次数。 */
    delivered: number;
    uniqueIps: number;
    /** 聚合条目数（ip + client + ua 维度）。 */
    visitors: number;
    last24h: number;
    lastAt?: string;
    /** `browser=true` 的次数（分享 / 泄漏迹象）。 */
    browserHits: number;
    /** 按次数倒序。 */
    clients: { client: string; count: number }[];
  };
  /** 按 `lastAt` 倒序（最多 200 条）。 */
  visitors: FetchVisitor[];
  /** 按 `at` 倒序，`limit` 生效。 */
  hits: FetchHit[];
}

/* ------------------------------------------------------------------ */
/* Login log (谁成功登录过面板)                                           */
/* ------------------------------------------------------------------ */

/** 登录成功时生效的登录方式（= `SecurityStore` 的 `loginMode`）。 */
export type LoginModeKey = 'password' | 'password+totp' | 'totp';

/**
 * 一条成功登录记录。
 *
 * 只记成功：口令/动态码错误与 429 限流都不进这张表（失败已经由限流器与 logger 处理）。
 * 刻意**不存会话 token**：只留 `shortHash(token, 8)` 指纹，既能给「当前这次登录」打标，
 * 又不给数据文件增加一份可直接冒用 12 小时的凭据。
 */
export interface LoginHit {
  id: string;
  /** ISO，服务器时钟。 */
  at: string;
  /** 这次登录用的是哪种方式（当时的安全配置）。 */
  mode: LoginModeKey;
  /** 归一化后的来源 IP（`::ffff:` 前缀已去掉）。 */
  ip: string;
  ipSource: FetchIpSource;
  /** 仅 `TRUST_PROXY=1` 且带 `x-forwarded-for` 时记录原始链（截断 200 字符）。 */
  forwardedFor?: string;
  /** 截断 200 字符、去掉控制字符。 */
  ua?: string;
  /** 从 UA 猜出的客户端名，见 `describeClient`。 */
  client: string;
  /** 从 UA / `sec-ch-ua-platform` 解析出的系统，认不出来时缺省，见 `describePlatform`。 */
  platform?: string;
  /** `sec-ch-ua` 原文（截断 200 字符），只有 Chromium 会发。 */
  clientHints?: string;
  acceptLanguage?: string;
  /** 已走 `maskReferer`：只留 origin + 路径，`/sub/<token>` 段掩成 `***`。 */
  referer?: string;
  secFetchSite?: string;
  secFetchMode?: string;
  /** 请求是否带了 `Authorization: Basic ...`（「仅动态码」模式下恒真）。 */
  basicAuthUsed: boolean;
  /** 签发会话 token 的短指纹 —— 绝不落 token 本身。 */
  sessionFp: string;
}

/**
 * 登录访客聚合（长期保留）：原始记录被容量上限淘汰后，仍然能看到「哪个 IP 登录过」。
 * 维度是 `ip + client + platform`，`ua` 取最近一次。
 */
export interface LoginVisitor {
  ip: string;
  client: string;
  platform?: string;
  /** 最近一次看到的 UA。 */
  ua?: string;
  firstAt: string;
  lastAt: string;
  count: number;
}

/** `GET /api/security/logins` 的响应。 */
export interface LoginLogView {
  stats: {
    /** 保留窗口内的成功登录次数。 */
    total: number;
    uniqueIps: number;
    /** 聚合条目数（ip + client + platform 维度）。 */
    visitors: number;
    last24h: number;
    lastAt?: string;
    /** 按次数倒序。 */
    modes: { mode: LoginModeKey; count: number }[];
    /** 按次数倒序；认不出系统的记录不计入。 */
    platforms: { platform: string; count: number }[];
  };
  /** 按 `lastAt` 倒序（最多 200 条）。 */
  visitors: LoginVisitor[];
  /** 按 `at` 倒序，`limit` 生效。 */
  hits: LoginHit[];
  /** 当前这次请求所属会话的指纹：UI 用来给「你正在用的这一条」打标。 */
  currentSessionFp?: string;
}

/* ------------------------------------------------------------------ */
/* Renderer                                                            */
/* ------------------------------------------------------------------ */

export interface RenderSubscription {
  id: string;
  label: string;
  proxies: ProxyNode[];
  hosts?: Record<string, string>;
  userinfo?: SubscriptionUserInfo;
}

export interface RenderInput {
  profile: Profile;
  subscriptions: RenderSubscription[];
  catalog: Map<string, RuleSetMeta>;
  /** Absolute base URL of this service, e.g. `http://192.0.2.10:8080`. */
  baseUrl: string;
}

/** One (type, value) rule claimed by two different app groups. */
export interface RuleConflict {
  type: string;
  value: string;
  groups: string[];
}

/** Per-app-group summary of a rendered profile (preview drawer + API). */
export interface RenderGroupStat {
  id: string;
  /** App group name as shown in the UI. */
  name: string;
  /** Proxy group the generated rules point to: the App group's own name. */
  policy: string;
  /** Entry pre-selected inside `policy` — the group's 默认出口 resolved to a name. */
  defaultPolicy: string;
  /** Rules emitted for this group after dedupe. */
  ruleCount: number;
}

export interface RenderResult {
  /** The subscription document. */
  body: string;
  contentType: 'text/yaml; charset=utf-8';
  /** Aggregated traffic/expiry for the `subscription-userinfo` header. */
  userinfo?: SubscriptionUserInfo;
  /** Emitted rule count (after dedupe), for the UI preview. */
  ruleCount: number;
  /** provider name -> payload keys, used to answer `/r/:token/:key`. */
  providerMap: Map<string, string>;
  /** One entry per enabled app group, in rule order. */
  groups: RenderGroupStat[];
  /** Nodes a client ends up with: embedded for inline/local, provider payload otherwise. */
  nodes: PreviewNode[];
  duplicatesRemoved: number;
  conflicts: RuleConflict[];
  warnings: string[];
}

/** One proxy as the client would list it (preview drawer, never persisted). */
export interface PreviewNode {
  name: string;
  /** Protocol id the client sees, e.g. `vless`, `ss`, `hysteria2`. */
  type: string;
  /** Subscription label the node came from. */
  subscription: string;
  /** Protocol features this node actually enables, e.g. `['TLS','WS','UDP']`. */
  features: string[];
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

export interface ApiError {
  error: string;
  detail?: string;
}

export interface CatalogResponse {
  sets: RuleSetMeta[];
  categories: { key: RuleCategory; label: string; count: number }[];
  sources: { key: RuleSource; label: string; count: number }[];
  lastSync?: SyncReport;
  /**
   * Builtin base rulesets the renderer will pick for this catalog. The UI uses `ads`
   * to tell an App group "your ad ruleset is already rejected by the base layer".
   */
  baseKeys?: CatalogBaseKeys;
}

export interface CatalogBaseKeys {
  private?: string;
  ads?: string;
  cnIp?: string;
}

export interface PreviewResponse {
  yaml: string;
  ruleCount: number;
  groups: RenderGroupStat[];
  /** Nodes the client would list for this profile, in emitted order. */
  nodes: PreviewNode[];
  duplicatesRemoved: number;
  conflicts: RuleConflict[];
  warnings: string[];
}

/** `GET /api/subscriptions/:id/nodes` — the airport's own nodes, untouched. */
export interface SubscriptionNodesResponse {
  id: string;
  label: string;
  /** When the payload these nodes came from was fetched. */
  fetchedAt?: string;
  nodes: PreviewNode[];
}
