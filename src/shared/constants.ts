import type {
  ProfileConfig,
  ProfileOptions,
  RegionGroupConfig,
  RuleCategory,
  RuleSource,
  SubscriptionAutoRefresh,
} from './types.js';

/**
 * Upstream URL builders. Order matters: the sync layer tries them in sequence and
 * remembers the first one that works. jsDelivr comes first because the production
 * host cannot reach raw.githubusercontent.com (verified: connection timeout).
 */
export const SOURCE_URL_TEMPLATES: Record<RuleSource, (path: string) => string[]> = {
  blackmatrix7: (p) => [
    `https://cdn.jsdelivr.net/gh/blackmatrix7/ios_rule_script@master/${p}`,
    `https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/${p}`,
  ],
  loyalsoldier: (p) => [
    `https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/${p}`,
    `https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/${p}`,
  ],
  'meta-rules': (p) => [
    `https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/${p}`,
    `https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/${p}`,
  ],
  builtin: (p) => [`builtin://${p}`],
  custom: (p) => [`custom://${p}`],
};

export const SOURCE_LABELS: Record<RuleSource, string> = {
  blackmatrix7: 'blackmatrix7',
  loyalsoldier: 'Loyalsoldier',
  'meta-rules': 'MetaCubeX',
  builtin: '内置',
  custom: '自定义',
};

export const CATEGORY_LABELS: Record<RuleCategory, string> = {
  base: '基础规则',
  streaming: '流媒体',
  ai: 'AI 服务',
  social: '社交',
  game: '游戏',
  dev: '开发工具',
  shopping: '购物',
  finance: '金融',
  news: '资讯',
  office: '办公',
  cloud: '云服务',
  other: '其他',
};

/** Regions offered as url-test groups. Filters are case-insensitive regexes on node names. */
export const DEFAULT_REGIONS: RegionGroupConfig[] = [
  { key: 'hk', name: '🇭🇰 香港', filter: '香港|HK|Hong ?Kong|🇭🇰', enabled: true },
  { key: 'tw', name: '🇨🇳 台湾', filter: '台湾|台灣|TW|Taiwan|🇨🇳|🇹🇼', enabled: true },
  { key: 'jp', name: '🇯🇵 日本', filter: '日本|JP|Japan|东京|大阪|🇯🇵', enabled: true },
  { key: 'sg', name: '🇸🇬 新加坡', filter: '新加坡|狮城|SG|Singapore|🇸🇬', enabled: true },
  { key: 'us', name: '🇺🇸 美国', filter: '美国|US|United ?States|洛杉矶|圣何塞|西雅图|🇺🇸', enabled: true },
  { key: 'kr', name: '🇰🇷 韩国', filter: '韩国|韓國|KR|Korea|首尔|🇰🇷', enabled: false },
];

export const DEFAULT_OPTIONS: ProfileOptions = {
  mode: 'provider',
  udp: 'inherit',
  dropIp: false,
  dedupe: true,
  customRules: [],
  tun: false,
  processRules: true,
  adBlock: true,
  // No global url-test group by default: `Proxies` + each airport's pair is the whole
  // menu, and an extra cross-airport tester is opt-in.
  autoGroup: false,
};

/**
 * Names of the core proxy groups. `main` and `final` are always emitted; `auto` only
 * exists when `ProfileOptions.autoGroup` is on (off by default) — nothing may reference
 * it otherwise, mihomo rejects a group the file does not define.
 */
export const CORE_GROUP_NAMES = {
  main: 'Proxies',
  auto: '♻️ 自动选择',
  final: '🐟 漏网之鱼',
} as const;

/** Groups created for every new profile: main selector, auto tester, ads reject. */
export const CORE_GROUP_IDS = {
  main: 'group-main',
  auto: 'group-auto',
  ads: 'group-ads',
  final: 'group-final',
} as const;

export function newProfileConfig(name: string, subscriptionIds: string[]): ProfileConfig {
  return {
    name,
    subscriptionIds,
    groups: [],
    regions: DEFAULT_REGIONS.map((r) => ({ ...r })),
    options: { ...DEFAULT_OPTIONS },
  };
}

/** Rule types the generator understands. Anything else is dropped with a warning. */
export const SUPPORTED_RULE_TYPES = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-REGEX',
  'DOMAIN-WILDCARD',
  'GEOSITE',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-SUFFIX',
  'IP-ASN',
  'GEOIP',
  'SRC-IP-CIDR',
  'SRC-IP-SUFFIX',
  'DST-PORT',
  'SRC-PORT',
  'PROCESS-NAME',
  'PROCESS-PATH',
  'PROCESS-NAME-REGEX',
  'PROCESS-PATH-REGEX',
  'IN-PORT',
  'IN-TYPE',
  'IN-USER',
  'IN-NAME',
  'NETWORK',
  'DSCP',
  'RULE-SET',
  'AND',
  'OR',
  'NOT',
  'MATCH',
]);

/** Rule types that belong to the `domain` behavior of a rule-provider. */
export const DOMAIN_RULE_TYPES = new Set(['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-WILDCARD']);

/** Rule types that belong to the `ipcidr` behavior of a rule-provider. */
export const IP_RULE_TYPES = new Set(['IP-CIDR', 'IP-CIDR6', 'IP-SUFFIX']);

export const APP_DEFAULTS = {
  port: 8080,
  dataDir: 'data',
  /** 本机/内网开发用的会话 cookie 名（无前缀，允许 http 明文调试）。 */
  sessionCookie: 'slc_session',
  /**
   * 公网模式的会话 cookie 名。`__Host-` 前缀由浏览器强制要求 `Secure` + `Path=/` +
   * 不带 `Domain`，可以挡掉子域写入和明文降级，所以只在公网模式使用。
   */
  publicSessionCookie: '__Host-slc_session',
  /** 会话有效期（秒）：12 小时，`requireAuth` 在前半程之后滑动续期。 */
  sessionTtlSeconds: 12 * 60 * 60,
  maxFetchBytes: 5 * 1024 * 1024,
  fetchTimeoutMs: 8000,
  subscriptionIntervalHours: 24,
  ruleSyncCronHours: 12,
} as const;

/**
 * Bounds of the per-subscription auto refresh interval (minutes). The floor keeps a
 * misconfigured value from hammering an airport; the ceiling is 24 h because the
 * generated profile itself is refreshed once a day.
 */
export const AUTO_REFRESH_LIMITS = { min: 5, max: 1440, default: 360 } as const;

/** Used when a subscription row carries no choice: off, every 6 hours. */
export const DEFAULT_AUTO_REFRESH: SubscriptionAutoRefresh = {
  enabled: false,
  intervalMinutes: AUTO_REFRESH_LIMITS.default,
};

/**
 * 「获取记录」的容量上限默认值（`FETCH_LOG_MAX` / `FETCH_LOG_VISITORS_MAX` 可覆盖）。
 * 原始记录按 `at` 淘汰，访客聚合按 `lastAt` 淘汰；两者都远大于日常用量。
 */
export const FETCH_LOG_LIMITS = { max: 2000, visitorsMax: 1000 } as const;

/**
 * 「登录记录」的容量上限默认值（`LOGIN_LOG_MAX` / `LOGIN_LOG_VISITORS_MAX` 可覆盖）。
 * 登录远比拉取订阅稀疏，所以默认值比「获取记录」小一档；两者仍然远大于日常用量。
 */
export const LOGIN_LOG_LIMITS = { max: 1000, visitorsMax: 500 } as const;
