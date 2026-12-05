/**
 * Shared route helpers: API view mapping, base-URL derivation, render-input
 * assembly and payload loading for inline rendering.
 */
import type { Context } from 'hono';
import type {
  Profile,
  ProfileView,
  ProxyProtocol,
  RenderInput,
  RenderSubscription,
  RulePayload,
  RuleSetMeta,
  Subscription,
  SubscriptionView,
} from '../../shared/types';
import type { RuleCatalog } from '../contracts';
import type { AppConfig } from '../config';
import type { DataStore } from '../store';
import { nextAutoRefreshAt, resolveAutoRefresh } from '../../shared/subscription';
import { appGroupName } from '../../shared/groups';
import { filterHosts } from '../../shared/hosts';
import { LOCAL_INLINE_MAX_BYTES, localCodeFor } from '../../shared/localize';
import { buildRules, catalogViewFromMap } from '../render/rules';
import { collectUsedKeys } from '../render/rules';
import { deriveBaseUrl } from '../util/urls';

/** Map a stored subscription to its secret-free API shape. */
export function toSubscriptionView(subscription: Subscription): SubscriptionView {
  const autoRefresh = resolveAutoRefresh(subscription.autoRefresh);
  const nextRefreshAt = nextAutoRefreshAt(subscription, autoRefresh);
  return {
    id: subscription.id,
    label: subscription.label,
    sourceKind: subscription.sourceKind,
    sourceHint: subscription.sourceHint,
    status: subscription.status,
    proxyCount: subscription.proxyCount,
    protocols: (subscription.protocols ?? {}) as Partial<Record<ProxyProtocol, number>>,
    ...(subscription.userinfo ? { userinfo: subscription.userinfo } : {}),
    ...(subscription.format ? { format: subscription.format } : {}),
    ...(subscription.lastFetchAt ? { lastFetchAt: subscription.lastFetchAt } : {}),
    ...(subscription.lastError ? { lastError: subscription.lastError } : {}),
    // Only count the rewrites that actually reach a profile: the "pin a public domain to a
    // mainland IP" leftovers are dropped by the renderer, so they must not show the badge.
    hasHosts:
      Object.keys(
        filterHosts(
          subscription.hosts,
          new Set((subscription.proxies ?? []).map((node) => node.server)),
        ).kept,
      ).length > 0,
    autoRefresh,
    ...(subscription.lastAutoRefreshAt ? { lastAutoRefreshAt: subscription.lastAutoRefreshAt } : {}),
    ...(nextRefreshAt ? { nextRefreshAt } : {}),
  };
}

/** Absolute base URL for generated links: config override, else request headers. */
export function resolveBaseUrl(c: Context, config: AppConfig): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  // 转发头只在部署了反向代理（TRUST_PROXY=1）时才可信，见 deriveBaseUrl 的注释。
  return deriveBaseUrl(new Headers(c.req.raw.headers), config.port, {
    trustProxy: config.trustProxy,
  });
}

/** Subscriptions referenced by a profile, in profile order (deleted ids are skipped). */
export function profileSubscriptions(store: DataStore, profile: Profile): Subscription[] {
  const result: Subscription[] = [];
  for (const id of profile.config.subscriptionIds) {
    const subscription = store.subscriptions.get(id);
    if (subscription) result.push(subscription);
  }
  return result;
}

export function toRenderSubscriptions(subscriptions: readonly Subscription[]): RenderSubscription[] {
  return subscriptions.map((subscription) => ({
    id: subscription.id,
    label: subscription.label,
    proxies: subscription.proxies ?? [],
    ...(subscription.hosts ? { hosts: subscription.hosts } : {}),
    ...(subscription.userinfo ? { userinfo: subscription.userinfo } : {}),
  }));
}

export function catalogMap(catalog: RuleCatalog): Map<string, RuleSetMeta> {
  return new Map(catalog.list().map((meta) => [meta.key, meta]));
}

/** Build the renderer input for a profile. */
export function buildRenderInput(
  deps: { store: DataStore; catalog: RuleCatalog; config: AppConfig },
  profile: Profile,
  baseUrl: string,
): RenderInput {
  return {
    profile,
    subscriptions: toRenderSubscriptions(profileSubscriptions(deps.store, profile)),
    catalog: catalogMap(deps.catalog),
    baseUrl,
  };
}

/** Catalog keys referenced by a profile (including the builtin base rulesets). */
export function profileUsedKeys(profile: Profile, catalog: RuleCatalog): Set<string> {
  return collectUsedKeys(profile, catalogViewFromMap(catalogMap(catalog)));
}

/** Fetch payload bodies, only for the keys that actually have one on disk. */
export async function loadPayloads(
  catalog: RuleCatalog,
  keys: Iterable<string>,
): Promise<Map<string, RulePayload>> {
  const payloads = new Map<string, RulePayload>();
  for (const key of keys) {
    const payload = await catalog.payload(key);
    if (payload) payloads.set(key, payload);
  }
  return payloads;
}

/**
 * 规则集人工条目（overlay），只收集有内容的 key。
 *
 * 渲染器需要它把人工条目逐条内联：local 模式下被折叠成 `GEOSITE`/`GEOIP` 的规则集、内联展开、
 * 上游二进制 `.mrs`，以及规则集尚未同步的情形。provider 模式的载荷本身已合并，传进去也无害
 * （渲染器只补载荷带不了的那些行）。
 */
export async function loadOverlayEntries(
  catalog: RuleCatalog,
  keys: Iterable<string>,
): Promise<Map<string, string[]>> {
  const overlays = new Map<string, string[]>();
  for (const key of keys) {
    const overlay = await catalog.overlay(key);
    if (overlay.entries.length > 0) overlays.set(key, overlay.entries);
  }
  return overlays;
}

/**
 * Catalog keys whose payload bodies have to be embedded in the subscription.
 *
 * `inline` embeds every referenced ruleset; `local` embeds only the small lists that have
 * no geo-database code (a few hundred bytes each) — everything else is answered by the
 * client's own geosite/geoip database, so no payload is needed at all.
 */
export function payloadKeysToEmbed(profile: Profile, catalog: RuleCatalog): string[] {
  const mode = profile.config.options.mode;
  if (mode === 'provider') return [];
  const used = [...profileUsedKeys(profile, catalog)];
  if (mode === 'inline') return used;
  const metas = catalogMap(catalog);
  return used.filter((key) => {
    const meta = metas.get(key);
    if (!meta) return false;
    if (localCodeFor(meta)) return false;
    return (meta.bytes ?? Number.POSITIVE_INFINITY) <= LOCAL_INLINE_MAX_BYTES;
  });
}

/** Rule count estimate (includes the trailing MATCH). */
export function estimateRuleCount(profile: Profile, catalog: RuleCatalog): number {
  // Only the count matters here: rendering supplies the real, collision-free names.
  const built = buildRules({
    profile,
    catalog: catalogViewFromMap(catalogMap(catalog)),
    groupTargets: new Map(
      profile.config.groups.map((group) => [group.id, appGroupName(group.name)]),
    ),
  });
  return built.rules.length + 1;
}

/** Profile + derived fields for the API. */
export function toProfileView(
  profile: Profile,
  deps: { store: DataStore; catalog: RuleCatalog },
  baseUrl: string,
): ProfileView {
  return {
    ...profile,
    subscriptionUrl: `${baseUrl}/sub/${profile.token}`,
    ruleCount: estimateRuleCount(profile, deps.catalog),
    providerCount: profileSubscriptions(deps.store, profile).length,
  };
}
