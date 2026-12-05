/**
 * `subscription-userinfo` header parsing/formatting and traffic aggregation.
 *
 * Airport panels mix real deadlines with sentinels (`expire=0`, `expire=1`,
 * 1970-01-01) for "unlimited" plans. The raw value is kept on the subscription so the
 * UI can say 「不限时」, but it is filtered at **every output boundary** —
 * {@link mergeUserInfo} and {@link formatUserInfo} — so a client never receives a
 * 1970 expiry and renders "已过期".
 */
import { sanitizeExpire } from '../../shared/subscription';
import type { SubscriptionUserInfo } from '../../shared/types';

const FIELDS = ['upload', 'download', 'total', 'expire'] as const;
type UserInfoField = (typeof FIELDS)[number];

function isUserInfoField(key: string): key is UserInfoField {
  return (FIELDS as readonly string[]).includes(key);
}

/** Parse `upload=1; download=2; total=3; expire=1700000000` into numbers. */
export function parseUserInfo(raw: string | null | undefined): SubscriptionUserInfo | undefined {
  if (!raw) return undefined;
  const result: SubscriptionUserInfo = {};
  for (const part of raw.split(';')) {
    const [rawKey, rawValue] = part.split('=');
    const key = rawKey?.trim().toLowerCase() ?? '';
    const text = (rawValue ?? '').trim();
    // `Number('')` is 0: an empty field (`expire=`) must not become the epoch.
    if (!isUserInfoField(key) || text === '') continue;
    const value = Number(text);
    if (Number.isFinite(value)) result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Aggregate several subscriptions: upload/download/total are summed (what clients
 * expect from a multi-provider subscription), expire takes the earliest real
 * deadline. Unlimited plans contribute no expire at all.
 */
export function mergeUserInfo(
  infos: readonly (SubscriptionUserInfo | undefined)[],
): SubscriptionUserInfo | undefined {
  const present = infos.filter((info): info is SubscriptionUserInfo => info !== undefined);
  if (present.length === 0) return undefined;
  const merged: SubscriptionUserInfo = {};
  for (const field of ['upload', 'download', 'total'] as const) {
    const values = present.map((info) => info[field]).filter((v): v is number => typeof v === 'number');
    if (values.length > 0) merged[field] = values.reduce((a, b) => a + b, 0);
  }
  const expires = present
    .map((info) => sanitizeExpire(info.expire))
    .filter((value): value is number => value !== undefined);
  if (expires.length > 0) merged.expire = Math.min(...expires);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** Serialize present fields only; `undefined` when nothing is known. */
export function formatUserInfo(info: SubscriptionUserInfo | undefined): string | undefined {
  if (!info) return undefined;
  const expire = sanitizeExpire(info.expire);
  const parts: string[] = [];
  for (const field of ['upload', 'download', 'total'] as const) {
    if (typeof info[field] === 'number') parts.push(`${field}=${info[field]}`);
  }
  // Never emit a sentinel: a client would render it as "1970-01-01 已过期".
  if (expire !== undefined) parts.push(`expire=${expire}`);
  return parts.length > 0 ? parts.join('; ') : undefined;
}
