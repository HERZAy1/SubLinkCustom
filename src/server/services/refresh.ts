/**
 * Subscription refresh service.
 *
 * Every network/parse failure is captured on the row (`status`/`lastError`) instead
 * of throwing, so both the API routes and the public provider endpoint can share it.
 * Also implements "stale-while-revalidate": a client polling `/p/:token/:id` keeps
 * the airport payload warm without the user pressing refresh.
 *
 * `refreshAndPersist` is the single write path for refreshed nodes: it deduplicates
 * concurrent refreshes of one row and re-reads the stored row before saving, so a
 * PATCH (label / 启用 / 自动更新) landing mid-fetch is never overwritten — and a source
 * swap landing mid-fetch discards the old payload instead of applying it to the new row.
 */
import type { Subscription } from '../../shared/types';
import { parseSubscription, summarizeProtocols } from '../parser';
import { redactText } from '../util/urls';
import { parseUserInfo } from '../util/userinfo';
import type { RouteDeps } from '../routes/deps';

/** Minimum wall-clock time between two background refreshes of the same subscription. */
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;
/** Hard floor so a misbehaving client cannot trigger an airport request loop. */
const MIN_RETRY_MS = 10 * 60 * 1000;

const inFlight = new Map<string, Promise<Subscription | undefined>>();
const lastAttempt = new Map<string, number>();

function nowIso(): string {
  return new Date().toISOString();
}

interface PulledSource {
  format: Subscription['format'];
  proxies: NonNullable<Subscription['proxies']>;
  hosts: Record<string, string>;
  providerUrls: string[];
  protocols: NonNullable<Subscription['protocols']>;
  userinfo?: Subscription['userinfo'];
  ua?: string;
  errors: string[];
}

async function pullFromUrl(
  deps: RouteDeps,
  subscription: Subscription,
  url: string,
): Promise<PulledSource> {
  const fetched = await deps.fetcher.fetchText(url, subscription.ua);
  const parsed = parseSubscription({
    content: fetched.body,
    contentType: fetched.headers['content-type'],
    url,
  });
  const headerUserinfo = parseUserInfo(fetched.headers['subscription-userinfo']);
  const pulled: PulledSource = {
    format: parsed.format,
    proxies: parsed.proxies,
    hosts: parsed.hosts,
    providerUrls: parsed.providerUrls,
    protocols: summarizeProtocols(parsed.proxies),
    ua: fetched.ua,
    errors: parsed.errors,
  };
  const userinfo = headerUserinfo ?? parsed.userinfo;
  if (userinfo) pulled.userinfo = userinfo;
  return pulled;
}

function pullFromPaste(source: string): PulledSource {
  const parsed = parseSubscription({ content: source });
  const pulled: PulledSource = {
    format: parsed.format,
    proxies: parsed.proxies,
    hosts: parsed.hosts,
    providerUrls: parsed.providerUrls,
    protocols: summarizeProtocols(parsed.proxies),
    errors: parsed.errors,
  };
  if (parsed.userinfo) pulled.userinfo = parsed.userinfo;
  return pulled;
}

/** Re-fetch and re-parse one subscription. Never throws. */
export async function refreshSubscription(
  deps: RouteDeps,
  subscription: Subscription,
): Promise<Subscription> {
  const timestamp = nowIso();
  try {
    const source = deps.cipher.decrypt(subscription.sourceEnc);
    const pulled =
      subscription.sourceKind === 'url'
        ? await pullFromUrl(deps, subscription, source)
        : pullFromPaste(source);
    const ok = pulled.proxies.length > 0;
    const updated: Subscription = {
      ...subscription,
      format: pulled.format,
      proxies: pulled.proxies,
      hosts: pulled.hosts,
      providerUrls: pulled.providerUrls,
      protocols: pulled.protocols,
      proxyCount: pulled.proxies.length,
      updatedAt: timestamp,
      lastFetchAt: ok ? timestamp : subscription.lastFetchAt,
      status: ok ? 'ok' : 'error',
      lastError: ok ? undefined : (pulled.errors[0] ?? '未解析到节点'),
    };
    if (pulled.userinfo) updated.userinfo = pulled.userinfo;
    if (pulled.ua && !subscription.ua) updated.ua = pulled.ua;
    deps.logger.info('订阅已刷新', {
      id: subscription.id,
      nodes: updated.proxyCount,
      format: pulled.format,
    });
    return updated;
  } catch (error) {
    const message = redactText(error instanceof Error ? error.message : String(error));
    deps.logger.warn('订阅刷新失败', { id: subscription.id, error: message });
    return { ...subscription, updatedAt: timestamp, status: 'error', lastError: message };
  }
}

/** True while a refresh of this row is running (routes, scheduler and revalidate share it). */
export function isRefreshing(id: string): boolean {
  return inFlight.has(id);
}

/**
 * Wait for a running refresh of `id` to settle (never rejects).
 *
 * 换源前必须先等掉正在跑的旧刷新：`refreshAndPersist` 按 id 去重，否则我们换源后的那次
 * 刷新会被去重成「还在解析旧来源」的 promise，新行就永远拿不到新节点。旧刷新的存储
 * 异常在这里吞掉——行马上要被新来源覆盖，没必要让换源请求失败。
 */
export async function waitForRefresh(id: string, logger?: RouteDeps['logger']): Promise<void> {
  const running = inFlight.get(id);
  if (!running) return;
  try {
    await running;
  } catch (error) {
    logger?.warn('等待上次刷新失败，继续换源', {
      id,
      error: redactText(error instanceof Error ? error.message : String(error)),
    });
  }
}

/**
 * Control-plane fields belong to the API, data-plane fields to the airport. A refresh
 * is applied on top of the newest stored row so a concurrent PATCH survives.
 *
 * 来源在抓取期间被换掉（上传/更新订阅）时直接丢弃本次结果：这些节点是从旧来源解析出来
 * 的，落到换过来源的新行上就是把 A 机场的节点挂到 B 机场名下。
 */
function keepLatestControls(stored: Subscription, refreshed: Subscription): Subscription {
  if (stored.sourceEnc !== refreshed.sourceEnc || stored.sourceKind !== refreshed.sourceKind) {
    return stored;
  }
  const merged: Subscription = { ...refreshed, label: stored.label };
  if (stored.ua !== undefined) merged.ua = stored.ua;
  if (stored.autoRefresh !== undefined) merged.autoRefresh = stored.autoRefresh;
  if (stored.lastAutoRefreshAt !== undefined) merged.lastAutoRefreshAt = stored.lastAutoRefreshAt;
  return merged;
}

/**
 * Refresh one subscription and persist the result. Deduplicated per id (a second
 * caller receives the running promise).
 *
 * Returns the saved row, or `undefined` when the row was deleted while the airport was
 * being fetched (never resurrect it). Airport/parse failures are recorded on the row
 * (`status`/`lastError`) and still resolve; a **storage** failure rejects, so callers
 * do not mistake "nothing was written" for a successful refresh.
 */
export async function refreshAndPersist(
  deps: RouteDeps,
  subscription: Subscription,
): Promise<Subscription | undefined> {
  const running = inFlight.get(subscription.id);
  if (running) return running;

  const task = refreshSubscription(deps, subscription)
    .then(async (refreshed) => {
      // Patch the newest row so a PATCH that landed mid-fetch is preserved, and a row
      // deleted mid-fetch is not resurrected.
      const saved = await deps.store.subscriptions.patch(subscription.id, (current) =>
        keepLatestControls(current, refreshed),
      );
      if (!saved) deps.logger.debug('订阅已删除，丢弃刷新结果', { id: subscription.id });
      return saved;
    })
    .finally(() => {
      inFlight.delete(subscription.id);
    });

  inFlight.set(subscription.id, task);
  return task;
}

/**
 * Refresh `subscription` in the background when its payload is old.
 * Deduplicated per subscription id, and rate-limited to one attempt per 10 minutes.
 */
export function revalidateIfStale(deps: RouteDeps, subscription: Subscription): void {
  const lastFetch = subscription.lastFetchAt ? Date.parse(subscription.lastFetchAt) : 0;
  const age = Date.now() - (Number.isFinite(lastFetch) ? lastFetch : 0);
  if (age < STALE_AFTER_MS) return;
  const attemptedAt = lastAttempt.get(subscription.id) ?? 0;
  if (Date.now() - attemptedAt < MIN_RETRY_MS) return;
  if (isRefreshing(subscription.id)) return;

  lastAttempt.set(subscription.id, Date.now());
  // Fire and forget: a storage failure is logged, never surfaced to a client poll.
  void refreshAndPersist(deps, subscription).catch((error: unknown) => {
    deps.logger.warn('后台刷新失败', {
      id: subscription.id,
      error: redactText(error instanceof Error ? error.message : String(error)),
    });
  });
}

/** Number of background refreshes currently running (used by `/healthz`). */
export function pendingRefreshCount(): number {
  return inFlight.size;
}
