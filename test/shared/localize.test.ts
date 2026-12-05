/**
 * Local geo-database mapping: which catalog rulesets can be answered by the client's
 * own geosite/geoip/ASN data, and in which rule form.
 */
import { describe, expect, it } from 'vitest';
import {
  LOCAL_INLINE_MAX_BYTES,
  isCompactLocalCode,
  localCodeFor,
  localRuleLabel,
  localRuleLine,
} from '../../src/shared/localize';
import { ruleSetMeta } from '../server/fixtures';

function meta(
  partial: Parameters<typeof ruleSetMeta>[0],
): Parameters<typeof localCodeFor>[0] {
  return ruleSetMeta(partial);
}

describe('localCodeFor', () => {
  it('derives the code from meta-rules upstream paths', () => {
    expect(
      localCodeFor(
        meta({
          key: 'meta-rules/geosite-youtube',
          name: 'YouTube（geosite）',
          source: 'meta-rules',
          upstreamPath: 'geo/geosite/youtube.mrs',
          delivery: 'mrs',
          behavior: 'domain',
          kind: 'domain',
        }),
      ),
    ).toEqual({ type: 'geosite', code: 'youtube' });

    expect(
      localCodeFor(
        meta({
          key: 'meta-rules/geoip-cn',
          name: 'CN IP（geoip）',
          source: 'meta-rules',
          upstreamPath: 'geo/geoip/cn.mrs',
          delivery: 'mrs',
          behavior: 'ipcidr',
          kind: 'ipcidr',
        }),
      ),
    ).toEqual({ type: 'geoip', code: 'cn' });
  });

  it('maps curated blackmatrix7 / loyalsoldier lists', () => {
    expect(localCodeFor(meta({ key: 'blackmatrix7/YouTube', name: 'YouTube' }))).toEqual({
      type: 'geosite',
      code: 'youtube',
    });
    expect(localCodeFor(meta({ key: 'blackmatrix7/Claude', name: 'Claude' }))).toEqual({
      type: 'geosite',
      code: 'anthropic',
    });
    expect(
      localCodeFor(
        meta({
          key: 'loyalsoldier/cncidr',
          name: '中国 IP',
          source: 'loyalsoldier',
          delivery: 'yaml-ipcidr',
          kind: 'ipcidr',
          behavior: 'ipcidr',
        }),
      ),
    ).toEqual({ type: 'geoip', code: 'cn' });
  });

  it('maps the 204k reject list onto the client database, marked as an approximation', () => {
    const reject = meta({
      key: 'loyalsoldier/reject',
      name: '广告与追踪拦截',
      source: 'loyalsoldier',
      category: 'base',
      delivery: 'yaml-domain',
      kind: 'domain',
      entryCount: 203_998,
    });
    expect(localCodeFor(reject)).toEqual({ type: 'geosite', code: 'category-ads-all', compact: true });
    expect(isCompactLocalCode(reject)).toBe(true);
    // 完整列表靠 provider / inline 模式，映射本身不承诺等价
    expect(localRuleLine(reject, 'REJECT')).toBe('GEOSITE,category-ads-all,REJECT');
    expect(isCompactLocalCode({ key: 'loyalsoldier/direct', upstreamPath: 'direct.txt' })).toBe(false);
  });

  it('refuses to stand a domain code in for an IP ruleset', () => {
    // Netflix fixture is an ipcidr ruleset; the curated geosite code must not apply.
    expect(
      localCodeFor(
        meta({
          key: 'blackmatrix7/Netflix',
          name: 'Netflix',
          delivery: 'yaml-ipcidr',
          kind: 'ipcidr',
          behavior: 'ipcidr',
        }),
      ),
    ).toBeUndefined();
  });

  it('ignores unknown keys', () => {
    expect(localCodeFor(meta({ key: 'builtin/none', name: 'None' }))).toBeUndefined();
  });
});

describe('localRuleLine', () => {
  const youtube = meta({ key: 'blackmatrix7/YouTube', name: 'YouTube' });
  const cnIp = meta({
    key: 'loyalsoldier/cncidr',
    name: '中国 IP',
    source: 'loyalsoldier',
    delivery: 'yaml-ipcidr',
    kind: 'ipcidr',
    behavior: 'ipcidr',
  });
  const lanIp = meta({
    key: 'loyalsoldier/lancidr',
    name: '局域网 IP',
    source: 'loyalsoldier',
    delivery: 'yaml-ipcidr',
    kind: 'ipcidr',
    behavior: 'ipcidr',
  });

  it('emits GEOSITE for domain lists', () => {
    expect(localRuleLine(youtube, 'YouTube')).toBe('GEOSITE,youtube,YouTube');
  });

  it('emits GEOIP for IP lists, expanding country codes', () => {
    expect(localRuleLine(cnIp, 'DIRECT')).toBe('GEOIP,CN,DIRECT');
  });

  it('adds no-resolve to LAN ranges only', () => {
    expect(localRuleLine(lanIp, 'DIRECT')).toBe('GEOIP,PRIVATE,DIRECT,no-resolve');
  });

  it('returns undefined when nothing maps', () => {
    expect(
      localRuleLine(meta({ key: 'loyalsoldier/gfw', name: 'GFW', source: 'loyalsoldier' }), 'DIRECT'),
    ).toBeUndefined();
  });

  it('exposes a short label for the UI', () => {
    expect(localRuleLabel(youtube)).toBe('GEOSITE,youtube');
    expect(localRuleLabel(cnIp)).toBe('GEOIP,CN');
    expect(localRuleLabel(meta({ key: 'loyalsoldier/gfw', name: 'GFW' }))).toBeUndefined();
  });
});

describe('LOCAL_INLINE_MAX_BYTES', () => {
  it('stays small enough to embed but covers the tiny app lists', () => {
    expect(LOCAL_INLINE_MAX_BYTES).toBeGreaterThanOrEqual(16 * 1024);
    expect(LOCAL_INLINE_MAX_BYTES).toBeLessThanOrEqual(128 * 1024);
  });
});
