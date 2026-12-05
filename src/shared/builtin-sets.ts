/**
 * Built-in rule sets — the domain lists that no upstream repository publishes, in two kinds.
 *
 * 1. The mainland (CN) halves of the two vendor splits: `builtin/microsoft-cn` and
 *    `builtin/apple-cn`. Extracted from the client's own `GeoSite.dat`, see below.
 * 2. One curated vendor list, `builtin/muse`: Meta's Muse AI agent (`muse.ai`) and the
 *    Meta sign-in / Meta-AI agent endpoints its web client reaches. Hand-curated from a
 *    live client capture, because no upstream project publishes a Muse list at all — see
 *    {@link MUSE_DOMAINS}.
 *
 * (1) A vendor split (「厂商拆分」) needs both halves of one vendor: the mainland records
 * first, the plain upstream set after them. mihomo has no usable negated attribute for the
 * reverse case (`microsoft@!cn` logs `attribute match no rule` and loads 0 records), so the
 * subtraction is done by **rule order** — the CN half must come first.
 *
 * The `@cn` geosite attribute is *not* a mainland list: it means "reachable from mainland",
 * so it contains `www.apple.com`, while `microsoft.com.cn` is in no geosite list at all.
 * The CN halves are therefore explicit `*.cn` domain lists — the `.cn` records the client's
 * own `GeoSite.dat` carries for `MICROSOFT` / `APPLE` — declared here instead of in
 * `catalog/catalog.json`, because no upstream repository publishes them.
 *
 * They are first-class catalog entries (`source: 'builtin'`) whose payload is synthesized
 * from {@link BuiltinLocalSet.entries} (see `src/server/catalog/builtin.ts`), so from every
 * caller's point of view they are ordinary domain rulesets:
 *
 *  - `local`, `inline` and `provider` modes all emit them (inline rules / rule-providers),
 *  - `catalog.payload(key)` always returns a `yaml-domain` payload,
 *  - manual entries (人工条目) work on them like on any upstream set,
 *  - the sync runner never fetches them: they are not manifest entries.
 */
import type { RuleCategory } from './types.js';

export interface BuiltinLocalSet {
  /** `builtin/<slug>`, unique across the whole catalog. */
  key: string;
  /** Display name shown in the catalog / picker / group editor. */
  name: string;
  category: RuleCategory;
  /**
   * Domain suffixes, sorted, one per line. They are the payload: the served list marks
   * every one of them as a suffix (`+.example.com` = "this domain and its subdomains"), so
   * a `DOMAIN-SUFFIX` record keeps matching `www.` hosts in every output mode.
   */
  entries: readonly string[];
  /**
   * Where the list comes from, for the rule-count tooltip on the catalog card. Omitted by the
   * CN halves (their wording — `*.cn` records of the client's `GeoSite.dat` — is the default).
   */
  origin?: string;
}

/**
 * `MICROSOFT`'s mainland records, verbatim from the client's own `GeoSite.dat`
 * (`artifacts/catalog-vendor/cn-domains.json`): 104 values, all of them `.cn`
 * names — including `microsoft.com.cn` / `office.com.cn`, which `@cn` never carried.
 *
 * Snapshot, not a curated selection: do not re-sort, filter or edit the strings. Regenerate
 * with `python artifacts/catalog-vendor/geosite_attrs.py` (it reads the same `GeoSite.dat`
 * the client ships and prints the `.cn` records of each category).
 */
const MICROSOFT_CN_DOMAINS = [
  'aadrm.cn',
  'apihub-internal.cn',
  'appserviceenvironment.cn',
  'azcrmc-test.cn',
  'azcrmc.cn',
  'azk8s.cn',
  'aznbcontent.cn',
  'aztask.cn',
  'azure-api.cn',
  'azure-apihub.cn',
  'azure-automation.cn',
  'azure-connectedvehicles-stage.cn',
  'azure-connectedvehicles.cn',
  'azure-devices-provisioning.cn',
  'azure-devices.cn',
  'azure-dns-1.cn',
  'azure-dns-10.cn',
  'azure-dns-2.cn',
  'azure-dns-3.cn',
  'azure-dns-4.cn',
  'azure-dns-5.cn',
  'azure-dns-6.cn',
  'azure-dns-7.cn',
  'azure-dns-8.cn',
  'azure-dns-9.cn',
  'azure-dns.cn',
  'azure-mobile.cn',
  'azure.cn',
  'azurecr-test.cn',
  'azurecr.cn',
  'azurehdinsight.cn',
  'azureiotsuite.cn',
  'azuremresolver.cn',
  'azureprivatedns.cn',
  'azurerms.cn',
  'azuresandbox.cn',
  'b2clogin.cn',
  'b3itech.cn',
  'bing.com.cn',
  'browser.events.data.msn.cn',
  'cegid-cloud.cn',
  'chinacloud-mobile.cn',
  'chinacloudapi.cn',
  'chinacloudapp.cn',
  'chinacloudsites.cn',
  'dynamics.cn',
  'hdinsightservices.cn',
  'lync.cn',
  'management-azure-devices-provisioning.cn',
  'management-azure-devices.cn',
  'mgmt-azure-api.cn',
  'microsoft-smb.cn',
  'microsoft.com.cn',
  'microsoftazurestatus.cn',
  'microsoftmetrics.cn',
  'microsoftnews.cn',
  'microsoftonline-i.cn',
  'microsoftonline-m-i.cn',
  'microsoftonline-m.cn',
  'microsoftonline-p-i.cn',
  'microsoftonline-p-i.net.cn',
  'microsoftonline-p.cn',
  'microsoftonline-p.net.cn',
  'microsoftonline.cn',
  'microsoftreactor.cn',
  'microsoftreactor.com.cn',
  'microsoftstore.com.cn',
  'microsofttranslator-int.cn',
  'mncmsidlab1.cn',
  'msappproxy.cn',
  'msauth.cn',
  'msauthimages.cn',
  'msftauth.cn',
  'msftauthimages.cn',
  'msftcloudes.cn',
  'msidentity.cn',
  'msidlabpbmc.cn',
  'msn.cn',
  'mspil.cn',
  'msra.cn',
  'o365files.cn',
  'office.com.cn',
  'office365-net.cn',
  'office365.cn',
  'officeplus.cn',
  'officewebapps.cn',
  'onmschina.cn',
  'outlook.cn',
  'pbiwebcontent.cn',
  'powerapps.cn',
  'powerappsportals.cn',
  'powerautomate.cn',
  'powerbi.cn',
  'reactorms.com.cn',
  'sharepoint.cn',
  'sovcloud-mx.cn',
  'sovcloud-static.cn',
  'sovcloud-usercontent.cn',
  'sovcloud.cn',
  'trafficmanager.cn',
  'trustcenter.cn',
  'windowsazure.cn',
  'windowsazurestatus.cn',
  'xboxlive.cn',
] as const;

/**
 * `APPLE`'s mainland records, verbatim from the same snapshot: 60 `.cn` values
 * (`apple.com.cn`, `icloud.com.cn`, the three punycode `xn--` forms, ...). Regenerate it the
 * same way as {@link MICROSOFT_CN_DOMAINS}; keep the strings exactly as the database has them.
 */
const APPLE_CN_DOMAINS = [
  'apple-appstore.cn',
  'apple-dns.cn',
  'apple-dns.com.cn',
  'apple-ibooks.cn',
  'apple-icloud.cn',
  'apple-itunes.cn',
  'apple-maps.cn',
  'apple-store.cn',
  'apple.cn',
  'apple.com.cn',
  'appleappstore.cn',
  'applecenter.cn',
  'applecenter.com.cn',
  'applecomputer.cn',
  'applecomputer.com.cn',
  'appledns.cn',
  'appledns.com.cn',
  'appleicloud.cn',
  'applepaycash.cn',
  'applepaycash.com.cn',
  'applepaysupplies.cn',
  'applepaysupplies.com.cn',
  'applesiri.cn',
  'applestore.cn',
  'applestore.com.cn',
  'appletv4.cn',
  'appletv4.com.cn',
  'appstoreapple.cn',
  'beats1.cn',
  'beats1.com.cn',
  'beats2.com.cn',
  'beats4.cn',
  'beatsbydre.com.cn',
  'beatsep.cn',
  'ecgapp.com.cn',
  'faceshift.cn',
  'homepod.cn',
  'icloud-apple.cn',
  'icloud-content.com.cn',
  'icloud.com.cn',
  'icloud.net.cn',
  'icloudapple.cn',
  'insidear.cn',
  'iphone-8.com.cn',
  'ipod.com.cn',
  'itunes-apple.cn',
  'itunesapple.cn',
  'itunesradio.cn',
  'itunesradio.com.cn',
  'livephotos.cn',
  'livephotos.com.cn',
  'macbookair.cn',
  'macbookair.com.cn',
  'researchkit.cn',
  'researchkit.com.cn',
  'swiftui.cn',
  'swiftui.com.cn',
  'xn--czrs0t4phtr3a.cn',
  'xn--fiqs8sxootzz.cn',
  'xn--ohq11k7pl25iyo8a.cn',
] as const;

/**
 * Meta's Muse AI agent (`muse.ai`, the personal agent Meta launched in 2026-09) — a
 * **curated** list, not a snapshot of anything: no upstream project publishes a Muse list.
 * Checked on 2026-12-01, `blackmatrix7/ios_rule_script` (669 Clash sets),
 * `MetaCubeX/meta-rules-dat` (93,853 paths) and `v2fly/domain-list-community` contain zero
 * `muse` entries, and there is no `geosite` code for it, so the records are picked by hand
 * from the evidence below instead of being extracted from a database.
 *
 * Where each record comes from:
 *
 *  - `muse.ai` — the document itself plus everything the live client called on it:
 *    a headless-Chrome capture of `https://muse.ai/` hit `api.muse.ai`, `auth.muse.ai`
 *    (195 requests: document/font/image/stylesheet/script/media/manifest/fetch). They are
 *    **not** separate entries: a suffix covers the bare host and every subdomain, so the
 *    single `muse.ai` suffix already matches `api.` / `auth.` / `preview.` / `files.` /
 *    `tasks.` and whatever the app adds next. Curated lists should stay short and stable.
 *  - `auth.meta.com` — the capture's Facebook/Meta sign-in hop (the OAuth landing the
 *    Muse client redirects to), so the login flow belongs to the same group as the agent.
 *  - `agent.meta.ai`, `ecto1.meta.ai`, `hatch.meta.ai` — hostnames the `muse.ai` web
 *    bundles reference for the agent endpoints themselves (they also mention
 *    `www.meta.ai` and `nest-static.fbcdn.net`, see the exclusion below). All three resolve
 *    and are part of the Muse agent surface, so they are listed explicitly.
 *
 * Deliberately **excluded** — these stay with their own groups, and adding them here would
 * double-claim a whole platform for one agent:
 *
 *  - `facebook.com`, `instagram.com`, `fbcdn.net` — generic Meta properties (the capture
 *    touched `www.facebook.com`, `www.instagram.com`, `scontent.xx.fbcdn.net`,
 *    `x-marketing.fbthirdpartypixel.com`). They belong to the Facebook/Instagram rule sets,
 *    not to Muse; the agent itself needs only `muse.ai` + the Meta login.
 *  - `meta.ai` as a whole — the three `*.meta.ai` agent endpoints above are listed
 *    individually, so the rest of Meta AI (`www.meta.ai`, ...) keeps its own group.
 */
const MUSE_DOMAINS = [
  'agent.meta.ai',
  'auth.meta.com',
  'ecto1.meta.ai',
  'hatch.meta.ai',
  'muse.ai',
] as const;

/**
 * The built-in rule sets. Keys are stable API/catalog keys — a profile group stores them
 * like any other ruleset key.
 */
export const BUILTIN_LOCAL_SETS: readonly BuiltinLocalSet[] = [
  {
    key: 'builtin/microsoft-cn',
    name: 'Microsoft 中国',
    category: 'cloud',
    entries: MICROSOFT_CN_DOMAINS,
  },
  {
    key: 'builtin/apple-cn',
    name: 'Apple 中国',
    category: 'other',
    entries: APPLE_CN_DOMAINS,
  },
  {
    key: 'builtin/muse',
    name: 'Muse',
    category: 'ai',
    entries: MUSE_DOMAINS,
    origin:
      'Muse 域名后缀清单（muse.ai 覆盖 api./auth./preview. 等全部子域，另含 Meta 登录与三个 agent 端点），'
      + '按线上客户端实测整理',
  },
];

const BY_KEY: ReadonlyMap<string, BuiltinLocalSet> = new Map(
  BUILTIN_LOCAL_SETS.map((set) => [set.key, set]),
);

/** `true` for a key declared in {@link BUILTIN_LOCAL_SETS}. */
export function isBuiltinLocalKey(key: string): boolean {
  return BY_KEY.has(key);
}

/** The table entry behind a key, if any. */
export function builtinLocalSet(key: string): BuiltinLocalSet | undefined {
  return BY_KEY.get(key);
}
