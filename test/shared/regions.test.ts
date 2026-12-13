/**
 * Region selection: one node pool, split per region before the YAML is written.
 *
 * The matching rules mirror mihomo's `filter` (substring match, backtick alternatives) with
 * one deliberate difference — case-insensitive, because the built-in filters mix Chinese
 * names with bare codes (`HK`, `JP`) and airports spell those codes every way.
 */
import { describe, expect, it } from 'vitest';
import { caseInsensitiveFilter, regionNodeNames } from '../../src/shared/regions';

const NAMES = ['机场A · 香港01', '机场A · 日本01', '机场A · hk-02', '机场A · 专线A'];

describe('regionNodeNames', () => {
  it('matches a Chinese name as a substring', () => {
    expect(regionNodeNames('香港', NAMES)).toEqual(['机场A · 香港01']);
  });

  it('is case-insensitive for the bare codes airports use', () => {
    expect(regionNodeNames('香港|HK', NAMES)).toEqual(['机场A · 香港01', '机场A · hk-02']);
  });

  it('treats a backtick as an alternative separator, like mihomo', () => {
    expect(regionNodeNames('香港`HK', NAMES)).toEqual(['机场A · 香港01', '机场A · hk-02']);
  });

  it('accepts the inline flags mihomo allows but JavaScript rejects', () => {
    expect(regionNodeNames('(?i)HK', NAMES)).toEqual(['机场A · hk-02']);
  });

  it('returns an empty list when nothing matches', () => {
    expect(regionNodeNames('韩国', NAMES)).toEqual([]);
  });

  it('returns null for an invalid regex so the caller can skip that region', () => {
    expect(regionNodeNames('香港(', NAMES)).toBeNull();
  });

  it('keeps pool order, not match order', () => {
    expect(regionNodeNames('机场', NAMES)).toEqual(NAMES);
  });
});

describe('caseInsensitiveFilter', () => {
  it('prefixes the flag once', () => {
    expect(caseInsensitiveFilter('香港|HK')).toBe('(?i)香港|HK');
    expect(caseInsensitiveFilter('(?i)香港')).toBe('(?i)香港');
  });
});
