/**
 * Shared subscription helpers: the airport expiry classifier (unlimited plans send
 * 0 / 1 / 1970-01-01) and the auto-refresh schedule math used by server + UI.
 */
import { describe, expect, it } from 'vitest';
import { AUTO_REFRESH_LIMITS, DEFAULT_AUTO_REFRESH } from '../../src/shared/constants';
import {
  autoRefreshBaseAt,
  canAutoRefresh,
  clampAutoRefreshMinutes,
  expiryState,
  isAutoRefreshDue,
  nextAutoRefreshAt,
  resolveAutoRefresh,
  sanitizeExpire,
} from '../../src/shared/subscription';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 26, 8, 0, 0);

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

describe('expiryState / sanitizeExpire', () => {
  it('treats missing and non-finite values as unknown', () => {
    expect(expiryState(undefined)).toBe('missing');
    expect(expiryState(Number.NaN)).toBe('missing');
    expect(expiryState(Number.POSITIVE_INFINITY)).toBe('missing');
    expect(sanitizeExpire(undefined)).toBeUndefined();
  });

  it('treats 1970 / 0 / 1 sentinels as unlimited', () => {
    // 1970-01-01, 1970-01-01T00:00:01Z and "1 second" are all "no deadline".
    expect(expiryState(0)).toBe('unlimited');
    expect(expiryState(1)).toBe('unlimited');
    expect(expiryState(1735689600 / 2000)).toBe('unlimited'); // well before 2000
    expect(expiryState(Date.UTC(1999, 11, 31) / 1000)).toBe('unlimited');
    expect(sanitizeExpire(0)).toBeUndefined();
    expect(sanitizeExpire(1)).toBeUndefined();
  });

  it('treats far-future sentinels as unlimited', () => {
    expect(expiryState(Date.UTC(2099, 0, 1) / 1000)).toBe('unlimited');
    expect(expiryState(Date.UTC(2099, 11, 31) / 1000)).toBe('unlimited');
    expect(expiryState(Date.UTC(2100, 0, 1) / 1000)).toBe('unlimited');
    expect(sanitizeExpire(Date.UTC(2099, 11, 31) / 1000)).toBeUndefined();
    // A "merely long" plan is still a real deadline.
    expect(expiryState(Date.UTC(2098, 11, 31) / 1000)).toBe('dated');
  });

  it('keeps real deadlines', () => {
    const expire = Date.UTC(2027, 0, 15) / 1000;
    expect(expiryState(expire)).toBe('dated');
    expect(sanitizeExpire(expire)).toBe(expire);
    expect(sanitizeExpire(expire + 0.6)).toBe(expire + 1);
  });
});

describe('resolveAutoRefresh / clampAutoRefreshMinutes', () => {
  it('defaults to off when the row has no choice', () => {
    expect(resolveAutoRefresh(undefined)).toEqual(DEFAULT_AUTO_REFRESH);
    expect(DEFAULT_AUTO_REFRESH).toEqual({
      enabled: false,
      intervalMinutes: AUTO_REFRESH_LIMITS.default,
    });
  });

  it('keeps a valid stored choice', () => {
    expect(resolveAutoRefresh({ enabled: true, intervalMinutes: 30 })).toEqual({
      enabled: true,
      intervalMinutes: 30,
    });
  });

  it('clamps out-of-range and fractional intervals', () => {
    expect(clampAutoRefreshMinutes(0)).toBe(AUTO_REFRESH_LIMITS.min);
    expect(clampAutoRefreshMinutes(-5)).toBe(AUTO_REFRESH_LIMITS.min);
    expect(clampAutoRefreshMinutes(99_999)).toBe(AUTO_REFRESH_LIMITS.max);
    expect(clampAutoRefreshMinutes(15.4)).toBe(15);
    expect(clampAutoRefreshMinutes(Number.NaN)).toBe(AUTO_REFRESH_LIMITS.default);
    expect(resolveAutoRefresh({ enabled: true, intervalMinutes: 1 }).intervalMinutes).toBe(
      AUTO_REFRESH_LIMITS.min,
    );
  });
});

describe('canAutoRefresh / autoRefreshBaseAt / isAutoRefreshDue', () => {
  it('only accepts URL subscriptions', () => {
    expect(canAutoRefresh({ sourceKind: 'url' })).toBe(true);
    expect(canAutoRefresh({ sourceKind: 'paste' })).toBe(false);
  });

  it('takes the newest of the manual and automatic attempts', () => {
    expect(autoRefreshBaseAt({})).toBeUndefined();
    expect(autoRefreshBaseAt({ lastFetchAt: 'not-a-date' })).toBeUndefined();
    expect(autoRefreshBaseAt({ lastFetchAt: iso(120 * 60_000), lastAutoRefreshAt: iso(60_000) })).toBe(
      NOW - 60_000,
    );
    expect(autoRefreshBaseAt({ lastFetchAt: iso(60_000), lastAutoRefreshAt: iso(120 * 60_000) })).toBe(
      NOW - 60_000,
    );
  });

  it('is due when the interval elapsed and never tried rows are due', () => {
    expect(isAutoRefreshDue({}, 360, NOW)).toBe(true);
    expect(isAutoRefreshDue({ lastFetchAt: iso(5 * 60_000) }, 10, NOW)).toBe(false);
    expect(isAutoRefreshDue({ lastFetchAt: iso(11 * 60_000) }, 10, NOW)).toBe(true);
    // A manual refresh 3 minutes ago defers the automatic one.
    expect(
      isAutoRefreshDue({ lastFetchAt: iso(3 * 60_000), lastAutoRefreshAt: iso(9 * 60_000) }, 10, NOW),
    ).toBe(false);
  });

  it('reports the next run only when auto refresh can actually work', () => {
    const url = { sourceKind: 'url' } as const;
    const auto = { enabled: true, intervalMinutes: 60 };
    expect(nextAutoRefreshAt({ ...url, lastFetchAt: iso(10 * 60_000) }, auto, NOW)).toBe(
      new Date(NOW + 50 * 60_000).toISOString(),
    );
    // Never fetched ⇒ due immediately.
    expect(nextAutoRefreshAt(url, auto, NOW)).toBe(new Date(NOW).toISOString());
    expect(nextAutoRefreshAt({ sourceKind: 'paste' }, auto, NOW)).toBeUndefined();
    expect(nextAutoRefreshAt({ ...url, lastFetchAt: iso(DAY) }, { enabled: false, intervalMinutes: 60 }, NOW)).toBeUndefined();
  });
});
