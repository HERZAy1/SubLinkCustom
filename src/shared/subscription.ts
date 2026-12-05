/**
 * Subscription helpers shared by the server (parsing, rendering, scheduling) and the
 * web UI (badges, hints): airport expiry normalization plus the auto-refresh math.
 *
 * Keeping both here means the UI never re-implements the "is this expiry real?"
 * rule that the server applies when it feeds `subscription-userinfo` to clients.
 */
import { AUTO_REFRESH_LIMITS, DEFAULT_AUTO_REFRESH } from './constants.js';
import type { SubscriptionAutoRefresh } from './types.js';

/* ------------------------------- expiry ------------------------------- */

/**
 * Panels advertise "no deadline" as `expire=0`, `expire=1` or a 1970 timestamp; a few
 * use a 2099/2100 sentinel instead. Only values inside this window are real deadlines:
 *
 *   expire <  EXPIRE_SENTINEL_BEFORE   → sentinel (1970-01-01, 0, 1 second, …)
 *   expire >= EXPIRE_SENTINEL_FROM     → sentinel ("never", 2099/2100)
 *
 * A millisecond-based timestamp (e.g. 1900000000000) also lands above the upper bound;
 * showing no deadline for it is the safe failure mode.
 */
export const EXPIRE_SENTINEL_BEFORE = 946_684_800; // 2000-01-01T00:00:00Z
export const EXPIRE_SENTINEL_FROM = 4_070_908_800; // 2099-01-01T00:00:00Z

export type ExpiryState = 'missing' | 'unlimited' | 'dated';

/** Classify a `subscription-userinfo` expire value. */
export function expiryState(expire: number | undefined): ExpiryState {
  if (expire === undefined || !Number.isFinite(expire)) return 'missing';
  if (expire < EXPIRE_SENTINEL_BEFORE || expire >= EXPIRE_SENTINEL_FROM) return 'unlimited';
  return 'dated';
}

/** Unix seconds of a real deadline, or `undefined` for sentinels and missing data. */
export function sanitizeExpire(expire: number | undefined): number | undefined {
  if (expire === undefined || expiryState(expire) !== 'dated') return undefined;
  return Math.round(expire);
}

/* ---------------------------- auto refresh ---------------------------- */

/** Stored value or the disabled default (rows written before the option existed). */
export function resolveAutoRefresh(value: SubscriptionAutoRefresh | undefined): SubscriptionAutoRefresh {
  if (!value || typeof value.enabled !== 'boolean') return { ...DEFAULT_AUTO_REFRESH };
  return {
    enabled: value.enabled,
    intervalMinutes: clampAutoRefreshMinutes(value.intervalMinutes),
  };
}

/** Keep an interval inside the supported window; non-numbers fall back to the default. */
export function clampAutoRefreshMinutes(minutes: number | undefined): number {
  if (minutes === undefined || !Number.isFinite(minutes)) return DEFAULT_AUTO_REFRESH.intervalMinutes;
  const rounded = Math.round(minutes);
  return Math.min(AUTO_REFRESH_LIMITS.max, Math.max(AUTO_REFRESH_LIMITS.min, rounded));
}

/** The fields every helper below needs; works on stored rows and API views alike. */
export interface AutoRefreshTarget {
  sourceKind: 'url' | 'paste';
  lastFetchAt?: string;
  lastAutoRefreshAt?: string;
}

/** Only a URL subscription has an upstream to pull; pasted payloads never refresh. */
export function canAutoRefresh(target: Pick<AutoRefreshTarget, 'sourceKind'>): boolean {
  return target.sourceKind === 'url';
}

/** Epoch ms of the newest attempt — a manual refresh defers the next automatic one. */
export function autoRefreshBaseAt(
  target: Pick<AutoRefreshTarget, 'lastFetchAt' | 'lastAutoRefreshAt'>,
): number | undefined {
  const stamps = [target.lastAutoRefreshAt, target.lastFetchAt]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((ms) => Number.isFinite(ms));
  return stamps.length > 0 ? Math.max(...stamps) : undefined;
}

/** Due when the interval elapsed since the last attempt; never tried ⇒ due. */
export function isAutoRefreshDue(
  target: Pick<AutoRefreshTarget, 'lastFetchAt' | 'lastAutoRefreshAt'>,
  intervalMinutes: number,
  now: number = Date.now(),
): boolean {
  const base = autoRefreshBaseAt(target);
  if (base === undefined) return true;
  // A stamp in the future (clock jump, hand-edited file) must not stall the schedule
  // forever: treat it as due, and the refresh writes a sane stamp again.
  if (base > now) return true;
  return now - base >= clampAutoRefreshMinutes(intervalMinutes) * 60_000;
}

/** ISO timestamp the scheduler aims for; `undefined` when auto refresh cannot run. */
export function nextAutoRefreshAt(
  target: AutoRefreshTarget,
  value: SubscriptionAutoRefresh | undefined,
  now: number = Date.now(),
): string | undefined {
  const auto = resolveAutoRefresh(value);
  if (!auto.enabled || !canAutoRefresh(target)) return undefined;
  const base = autoRefreshBaseAt(target);
  if (base === undefined) return new Date(now).toISOString();
  return new Date(base + auto.intervalMinutes * 60_000).toISOString();
}
