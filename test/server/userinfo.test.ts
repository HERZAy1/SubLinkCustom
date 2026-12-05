/**
 * `subscription-userinfo` handling: sentinel expiries from unlimited plans must not
 * reach the UI ("已过期 20000 天") or the generated profile header (`expire=0`).
 */
import { describe, expect, it } from 'vitest';
import { formatUserInfo, mergeUserInfo, parseUserInfo } from '../../src/server/util/userinfo';

describe('parseUserInfo', () => {
  it('parses the documented fields', () => {
    expect(parseUserInfo('upload=1; download=2; total=1099511627776; expire=1900000000')).toEqual({
      upload: 1,
      download: 2,
      total: 1099511627776,
      expire: 1900000000,
    });
  });

  it('tolerates spacing, casing and unknown fields', () => {
    expect(parseUserInfo(' Upload = 5 ;TOTAL=10;plan=pro')).toEqual({ upload: 5, total: 10 });
  });

  it('keeps unlimited sentinels raw so the UI can label them 不限时', () => {
    // The value is stored as the airport sent it; only the output boundary filters it.
    expect(parseUserInfo('upload=1; total=10; expire=0')).toEqual({ upload: 1, total: 10, expire: 0 });
    expect(parseUserInfo('expire=1')).toEqual({ expire: 1 });
    expect(parseUserInfo('expire=4102444800')).toEqual({ expire: 4102444800 });
  });

  it('ignores empty and non-numeric values', () => {
    // `Number('')` is 0 — an empty field must not become the epoch.
    expect(parseUserInfo('expire=')).toBeUndefined();
    expect(parseUserInfo('upload=;expire=never')).toBeUndefined();
    expect(parseUserInfo('upload=x; download=2')).toEqual({ download: 2 });
    expect(parseUserInfo('')).toBeUndefined();
    expect(parseUserInfo(null)).toBeUndefined();
  });
});

describe('mergeUserInfo', () => {
  it('sums traffic and keeps the earliest real deadline', () => {
    const merged = mergeUserInfo([
      { upload: 1, download: 2, total: 10, expire: 1900000000 },
      { upload: 3, download: 4, total: 20, expire: 1800000000 },
    ]);
    expect(merged).toEqual({ upload: 4, download: 6, total: 30, expire: 1800000000 });
  });

  it('never forwards a sentinel deadline to clients', () => {
    const merged = mergeUserInfo([
      { upload: 1, download: 2, total: 10, expire: 0 },
      { upload: 1, expire: 1900000000 },
    ]);
    expect(merged).toEqual({ upload: 2, download: 2, total: 10, expire: 1900000000 });

    // Every plan unlimited ⇒ no expire at all (clients then show no deadline).
    const unlimited = mergeUserInfo([
      { upload: 1, total: 0, expire: 0 },
      { download: 5, expire: 1 },
    ]);
    expect(unlimited).toEqual({ upload: 1, download: 5, total: 0 });
    expect(unlimited?.expire).toBeUndefined();
  });

  it('returns undefined when nothing is known', () => {
    expect(mergeUserInfo([undefined, undefined])).toBeUndefined();
    expect(mergeUserInfo([])).toBeUndefined();
  });
});

describe('formatUserInfo', () => {
  it('serializes present fields in the documented order', () => {
    expect(formatUserInfo({ expire: 1900000000, total: 10, upload: 1 })).toBe(
      'upload=1; total=10; expire=1900000000',
    );
  });

  it('never emits a sentinel expiry, even if fed one directly', () => {
    expect(formatUserInfo({ upload: 1, expire: 0 })).toBe('upload=1');
    expect(formatUserInfo({ total: 10, expire: 1 })).toBe('total=10');
    expect(formatUserInfo({ expire: 4102444800 })).toBeUndefined();
  });

  it('returns undefined for empty input', () => {
    expect(formatUserInfo(undefined)).toBeUndefined();
    expect(formatUserInfo({})).toBeUndefined();
  });
});
