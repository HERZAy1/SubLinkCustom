/**
 * `hosts:` filtering: airports ship both node-name rewrites (keep) and "reach Google
 * without a proxy" IP pins (drop — they point at mainland edge IPs and skew region
 * detection once everything goes through proxy groups).
 */
import { describe, expect, it } from 'vitest';
import { filterHosts, isIpLiteral } from '../../src/shared/hosts';

describe('isIpLiteral', () => {
  it('recognises IPv4 and IPv6 addresses', () => {
    expect(isIpLiteral('108.177.125.188')).toBe(true);
    expect(isIpLiteral(' 74.125.203.94 ')).toBe(true);
    expect(isIpLiteral('2606:4700::1111')).toBe(true);
  });

  it('rejects host names and out-of-range numbers', () => {
    expect(isIpLiteral('edges.airport.example')).toBe(false);
    expect(isIpLiteral('108.177.125.999')).toBe(false);
    expect(isIpLiteral('')).toBe(false);
  });
});

describe('filterHosts', () => {
  const hosts = {
    'edge-a1.airport.example': 'edge-a3.airport.example',
    'mtalk.google.com': '108.177.125.188',
    'hk1.airport.example': '1.2.3.4',
  };

  it('keeps name rewrites and node-server pins, drops every other IP pin', () => {
    const result = filterHosts(hosts, new Set(['hk1.airport.example']));
    expect(result.kept).toEqual({
      'edge-a1.airport.example': 'edge-a3.airport.example',
      'hk1.airport.example': '1.2.3.4',
    });
    expect(result.dropped).toEqual(['mtalk.google.com → 108.177.125.188']);
  });

  it('drops an IP pin whose name is not a node server', () => {
    const result = filterHosts({ 'services.googleapis.cn': '74.125.203.94' }, new Set());
    expect(result.kept).toEqual({});
    expect(result.dropped).toHaveLength(1);
  });

  it('treats a missing hosts map as empty', () => {
    expect(filterHosts(undefined, new Set())).toEqual({ kept: {}, dropped: [] });
  });
});
