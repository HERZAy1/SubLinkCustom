/**
 * Local geo-database mapping for rulesets.
 *
 * Clash Verge Rev / FlClash / mihomo all ship the same four data files in the core
 * working directory (`geosite.dat`, `geoip.dat`, `ASN.mmdb`, `Country.mmdb` or
 * `geoip.metadb`), and `GEOSITE,<code>` / `GEOIP,<code>` / `IP-ASN,<asn>` rules resolve
 * against them with **zero bytes** in the subscription.
 *
 * Two rules keep this safe:
 * 1. Only codes published by MetaCubeX meta-rules-dat **and** verified to exist in the
 *    shipped `geosite.dat` are mapped. mihomo rejects the *whole* config with
 *    `list <code> not found in GeoSite.dat`, so a wrong mapping is worse than none.
 * 2. Only lists that carry the same meaning are mapped, unless the entry is marked
 *    `compact` — an approximation the operator opted into (see `loyalsoldier/reject`).
 *    Approximations are surfaced in the catalog UI and in the render warnings, because
 *    they trade coverage for a subscription that never talks to our server.
 *
 * A set without a code here is not a problem: `local` mode inlines its payload when it is
 * small enough (see `payloadKeysToEmbed`), which is exactly what the built-in `*.cn` halves
 * of a vendor split do — they are ordinary domain lists, not geo-database codes.
 */
import type { RuleSetMeta } from './types';

export type LocalGeoType = 'geosite' | 'geoip' | 'asn';

/**
 * In `local` mode a ruleset without a geo code is embedded into the subscription when
 * its payload is at most this size (they are a few hundred bytes); anything bigger stays
 * a rule-provider so the config does not grow by megabytes.
 */
export const LOCAL_INLINE_MAX_BYTES = 64 * 1024;

export interface LocalCode {
  type: LocalGeoType;
  /** Code as published by meta-rules-dat (`youtube`, `geolocation-!cn`, `cn`). */
  code: string;
  /**
   * `true` when the local list is only an **approximation** of the ruleset: the client's
   * database answers fewer domains than the upstream payload. The rule is still fully
   * local (zero download), but the renderer warns and the UI marks the card, and
   * `provider` / `inline` mode keep the complete list.
   */
  compact?: true;
}

/**
 * Curated mapping for sources that publish plain text/yaml lists (they mirror the
 * geosite categories instead of shipping them). Keys are catalog keys.
 *
 * Deliberately absent: `loyalsoldier/gfw` (no geosite equivalent),
 * `loyalsoldier/applications` (PROCESS-NAME), `blackmatrix7/Teams`,
 * `blackmatrix7/AppleNews`, `blackmatrix7/Emby` (codes are not published by
 * meta-rules-dat). Those keep their payload (inlined when small).
 */
const CURATED: Readonly<Record<string, LocalCode>> = {
  // loyalsoldier
  'loyalsoldier/private': { type: 'geosite', code: 'private' },
  'loyalsoldier/lancidr': { type: 'geoip', code: 'private' },
  'loyalsoldier/cncidr': { type: 'geoip', code: 'cn' },
  'loyalsoldier/telegramcidr': { type: 'geoip', code: 'telegram' },
  // 20.4 万条 vs 客户端 `category-ads-all` 的 909 条：语义相同、覆盖小得多。为了让
  // `local` 模式彻底不依赖服务器，这里按「精简近似」映射，并在渲染时显式告警。
  'loyalsoldier/reject': { type: 'geosite', code: 'category-ads-all', compact: true },
  'loyalsoldier/direct': { type: 'geosite', code: 'cn' },
  'loyalsoldier/proxy': { type: 'geosite', code: 'geolocation-!cn' },
  'loyalsoldier/tld-not-cn': { type: 'geosite', code: 'tld-!cn' },
  'loyalsoldier/apple': { type: 'geosite', code: 'apple' },
  'loyalsoldier/google': { type: 'geosite', code: 'google' },
  'loyalsoldier/icloud': { type: 'geosite', code: 'icloud' },
  // blackmatrix7
  'blackmatrix7/YouTube': { type: 'geosite', code: 'youtube' },
  'blackmatrix7/Netflix': { type: 'geosite', code: 'netflix' },
  'blackmatrix7/Disney': { type: 'geosite', code: 'disney' },
  'blackmatrix7/HBO': { type: 'geosite', code: 'hbo' },
  'blackmatrix7/PrimeVideo': { type: 'geosite', code: 'primevideo' },
  'blackmatrix7/BiliBili': { type: 'geosite', code: 'bilibili' },
  'blackmatrix7/Bahamut': { type: 'geosite', code: 'bahamut' },
  'blackmatrix7/Spotify': { type: 'geosite', code: 'spotify' },
  'blackmatrix7/Twitch': { type: 'geosite', code: 'twitch' },
  'blackmatrix7/TikTok': { type: 'geosite', code: 'tiktok' },
  'blackmatrix7/OpenAI': { type: 'geosite', code: 'openai' },
  'blackmatrix7/Claude': { type: 'geosite', code: 'anthropic' },
  'blackmatrix7/Anthropic': { type: 'geosite', code: 'anthropic' },
  'blackmatrix7/Gemini': { type: 'geosite', code: 'google-gemini' },
  'blackmatrix7/Copilot': { type: 'geosite', code: 'github-copilot' },
  'blackmatrix7/Telegram': { type: 'geosite', code: 'telegram' },
  'blackmatrix7/Twitter': { type: 'geosite', code: 'twitter' },
  'blackmatrix7/Discord': { type: 'geosite', code: 'discord' },
  'blackmatrix7/Facebook': { type: 'geosite', code: 'facebook' },
  'blackmatrix7/Instagram': { type: 'geosite', code: 'instagram' },
  'blackmatrix7/Whatsapp': { type: 'geosite', code: 'whatsapp' },
  'blackmatrix7/Reddit': { type: 'geosite', code: 'reddit' },
  'blackmatrix7/Line': { type: 'geosite', code: 'line' },
  'blackmatrix7/Threads': { type: 'geosite', code: 'threads' },
  'blackmatrix7/Steam': { type: 'geosite', code: 'steam' },
  'blackmatrix7/Epic': { type: 'geosite', code: 'epicgames' },
  'blackmatrix7/Xbox': { type: 'geosite', code: 'xbox' },
  'blackmatrix7/PlayStation': { type: 'geosite', code: 'playstation' },
  'blackmatrix7/Nintendo': { type: 'geosite', code: 'nintendo' },
  'blackmatrix7/Blizzard': { type: 'geosite', code: 'blizzard' },
  'blackmatrix7/Riot': { type: 'geosite', code: 'riot' },
  'blackmatrix7/Ubisoft': { type: 'geosite', code: 'ubisoft' },
  'blackmatrix7/GitHub': { type: 'geosite', code: 'github' },
  'blackmatrix7/GitLab': { type: 'geosite', code: 'gitlab' },
  'blackmatrix7/Docker': { type: 'geosite', code: 'docker' },
  'blackmatrix7/Npmjs': { type: 'geosite', code: 'npmjs' },
  'blackmatrix7/Python': { type: 'geosite', code: 'python' },
  'blackmatrix7/Jetbrains': { type: 'geosite', code: 'jetbrains' },
  'blackmatrix7/Stackexchange': { type: 'geosite', code: 'stackexchange' },
  'blackmatrix7/Atlassian': { type: 'geosite', code: 'atlassian' },
  'blackmatrix7/Amazon': { type: 'geosite', code: 'amazon' },
  'blackmatrix7/eBay': { type: 'geosite', code: 'ebay' },
  'blackmatrix7/Shopee': { type: 'geosite', code: 'shopee' },
  'blackmatrix7/Shopify': { type: 'geosite', code: 'shopify' },
  'blackmatrix7/PayPal': { type: 'geosite', code: 'paypal' },
  'blackmatrix7/Stripe': { type: 'geosite', code: 'stripe' },
  'blackmatrix7/Binance': { type: 'geosite', code: 'binance' },
  'blackmatrix7/OKX': { type: 'geosite', code: 'okx' },
  'blackmatrix7/NYTimes': { type: 'geosite', code: 'nytimes' },
  'blackmatrix7/BBC': { type: 'geosite', code: 'bbc' },
  'blackmatrix7/CNN': { type: 'geosite', code: 'cnn' },
  'blackmatrix7/36kr': { type: 'geosite', code: '36kr' },
  'blackmatrix7/Notion': { type: 'geosite', code: 'notion' },
  'blackmatrix7/Slack': { type: 'geosite', code: 'slack' },
  'blackmatrix7/Dropbox': { type: 'geosite', code: 'dropbox' },
  'blackmatrix7/Microsoft': { type: 'geosite', code: 'microsoft' },
  'blackmatrix7/Google': { type: 'geosite', code: 'google' },
  'blackmatrix7/Cloudflare': { type: 'geosite', code: 'cloudflare' },
  'blackmatrix7/DigitalOcean': { type: 'geosite', code: 'digitalocean' },
  'blackmatrix7/Apple': { type: 'geosite', code: 'apple' },
  'blackmatrix7/Speedtest': { type: 'geosite', code: 'speedtest' },
  'blackmatrix7/Gitee': { type: 'geosite', code: 'gitee' },
};

/** meta-rules upstream paths already *are* the geo database: derive the code from them. */
const META_PATH = /^geo\/(geosite|geoip)\/([^/]+)\.(?:mrs|list|yaml|txt)$/;

/** What the resolver needs from a catalog entry. */
export type LocalMeta = Pick<RuleSetMeta, 'key' | 'upstreamPath'> & { kind?: RuleSetMeta['kind'] };

/** Resolve the local geo list backing a ruleset, when one exists. */
export function localCodeFor(meta: LocalMeta): LocalCode | undefined {
  const local = resolveLocal(meta);
  if (!local) return undefined;
  // A domain list and an IP list are not interchangeable: a `geosite` code can never
  // stand in for a CIDR ruleset (or the other way round).
  if (local.type === 'geosite' && meta.kind === 'ipcidr') return undefined;
  if (local.type !== 'geosite' && meta.kind === 'domain') return undefined;
  return local;
}

function resolveLocal(meta: Pick<RuleSetMeta, 'key' | 'upstreamPath'>): LocalCode | undefined {
  const curated = CURATED[meta.key];
  if (curated) return curated;
  const match = META_PATH.exec(meta.upstreamPath ?? '');
  if (!match) return undefined;
  const type = match[1] === 'geosite' ? 'geosite' : 'geoip';
  const code = match[2] ?? '';
  return code === '' ? undefined : { type, code };
}

/** `true` when the local code only approximates the ruleset (`LocalCode.compact`). */
export function isCompactLocalCode(meta: LocalMeta): boolean {
  return localCodeFor(meta)?.compact === true;
}

/** The rule line that replaces `RULE-SET,<provider>,<target>` in local mode. */
export function localRuleLine(meta: LocalMeta, target: string): string | undefined {
  const local = localCodeFor(meta);
  if (!local) return undefined;
  if (local.type === 'geosite') return `GEOSITE,${local.code},${target}`;
  if (local.type === 'geoip') {
    const code = local.code.toUpperCase();
    // LAN ranges must not trigger a DNS lookup; country codes are matched on the IP.
    return local.code === 'private' ? `GEOIP,${code},${target},no-resolve` : `GEOIP,${code},${target}`;
  }
  return `IP-ASN,${local.code},${target},no-resolve`;
}

/** Human label for the UI, e.g. `GEOSITE,youtube`. */
export function localRuleLabel(meta: LocalMeta): string | undefined {
  const local = localCodeFor(meta);
  if (!local) return undefined;
  if (local.type === 'geosite') return `GEOSITE,${local.code}`;
  if (local.type === 'geoip') return `GEOIP,${local.code.toUpperCase()}`;
  return `IP-ASN,${local.code}`;
}
