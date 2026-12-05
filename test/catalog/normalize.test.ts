import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  CLASSICAL_RULE_TYPES,
  extractPayload,
  ipFamily,
  isValidCidr,
  isValidDomainValue,
  normalizeUpstream,
  parseUpstreamName,
  parseUpstreamUpdatedAt,
  renderPayload,
  scanPayloadLines,
} from '../../src/server/catalog/normalize.js';
import { classicalDoc, payloadDoc } from './helpers.js';

/** Parse a normalized YAML body back into its value list. */
function payloadOf(body: string): string[] {
  const doc = parseYaml(body) as { payload?: unknown };
  expect(Array.isArray(doc.payload)).toBe(true);
  return (doc.payload as unknown[]).map((value) => String(value));
}

describe('normalizeUpstream: yaml-classical (blackmatrix7)', () => {
  it('keeps whitelisted types, lowercases domain values and counts unknown types', () => {
    const raw = classicalDoc([
      'DOMAIN,Foo.COM',
      'DOMAIN-SUFFIX,Example.COM',
      'DOMAIN-KEYWORD,YouTube',
      'DOMAIN-REGEX,^ads?\\.Example\\.com$',
      'URL-REGEX,^https://ads',
      'DST-PORT,8080',
      'IP-CIDR,1.2.3.0/24,no-resolve',
      'IP-CIDR6,2001:db8::/32',
      'IP-ASN,13335',
      'PROCESS-NAME,Telegram.exe',
      'PROCESS-PATH,/usr/bin/ssh',
      'GEOIP,cn',
    ]);

    const result = normalizeUpstream(raw, { delivery: 'yaml-classical' });

    expect(result.ok).toBe(true);
    expect(result.kind).toBe('classical');
    expect(result.behavior).toBe('classical');
    expect(result.binary).toBe(false);
    expect(result.entryCount).toBe(10);
    expect(result.dropped).toEqual({ 'URL-REGEX': 1, 'DST-PORT': 1 });
    expect(result.droppedCount).toBe(2);
    expect(result.upstreamUpdatedAt).toBe('2025-06-06');

    expect(payloadOf(result.body)).toEqual([
      'DOMAIN,foo.com',
      'DOMAIN-SUFFIX,example.com',
      'DOMAIN-KEYWORD,youtube',
      // regex values are never rewritten — case sensitivity matters
      'DOMAIN-REGEX,^ads?\\.Example\\.com$',
      'IP-CIDR,1.2.3.0/24,no-resolve',
      'IP-CIDR6,2001:db8::/32',
      'IP-ASN,13335',
      'PROCESS-NAME,Telegram.exe',
      'PROCESS-PATH,/usr/bin/ssh',
      'GEOIP,CN',
    ]);
  });

  it('drops invalid values and reports them per type', () => {
    const raw = payloadDoc([
      'DOMAIN,has space',
      'DOMAIN-SUFFIX,*.bad.*.com',
      'IP-CIDR,1.2.3.4',
      'IP-CIDR,1.2.3.0/33',
      'IP-CIDR6,1.2.3.0/24',
      'IP-ASN,AS13335',
      'GEOIP,',
      'DOMAIN',
    ]);

    const result = normalizeUpstream(raw, { delivery: 'yaml-classical' });

    expect(result.ok).toBe(true);
    expect(result.entryCount).toBe(0);
    expect(result.droppedCount).toBe(8);
    expect(result.dropped).toEqual({
      'invalid:DOMAIN': 1,
      'invalid:DOMAIN-SUFFIX': 1,
      'invalid:IP-CIDR': 2,
      'invalid:IP-CIDR6': 1,
      'invalid:IP-ASN': 1,
      'invalid:GEOIP': 1,
      malformed: 1,
    });
    expect(payloadOf(result.body)).toEqual([]);
  });

  it('dedupes identical rules keeping the first occurrence and the original order', () => {
    const raw = payloadDoc([
      'DOMAIN-SUFFIX,b.com',
      'DOMAIN-SUFFIX,a.com',
      'DOMAIN-SUFFIX,B.com',
      'DOMAIN-SUFFIX,a.com',
      'DOMAIN-KEYWORD,a.com',
    ]);

    const result = normalizeUpstream(raw, { delivery: 'yaml-classical' });

    // `DOMAIN-SUFFIX,B.com` collapses into the first (lowercased) occurrence and the
    // second `DOMAIN-SUFFIX,a.com` disappears, while `DOMAIN-KEYWORD,a.com` is a
    // different (type, value) pair and must survive.
    expect(result.entryCount).toBe(3);
    expect(result.deduped).toBe(2);
    expect(payloadOf(result.body)).toEqual([
      'DOMAIN-SUFFIX,b.com',
      'DOMAIN-SUFFIX,a.com',
      'DOMAIN-KEYWORD,a.com',
    ]);
  });

  it('ignores comments and blank lines inside and outside the payload block', () => {
    const raw = [
      '# NAME: demo',
      '# UPDATED: 2024-01-08 01:02:03',
      'payload:',
      '',
      '  # a comment about the first rule',
      "  - 'DOMAIN-SUFFIX,Example.com'",
      '  - DOMAIN,example.org',
      '',
      '  - DOMAIN,example.org',
      '',
    ].join('\n');

    const result = normalizeUpstream(raw, { delivery: 'yaml-classical' });

    expect(result.ok).toBe(true);
    expect(result.upstreamUpdatedAt).toBe('2024-01-08');
    expect(payloadOf(result.body)).toEqual(['DOMAIN-SUFFIX,example.com', 'DOMAIN,example.org']);
  });

  it('fails on documents that are not a payload block', () => {
    const result = normalizeUpstream('proxies:\n  - {name: a}\n', { delivery: 'yaml-classical' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('no payload');
    expect(result.entryCount).toBe(0);
  });

  it('fails on unparseable YAML', () => {
    const result = normalizeUpstream('payload: [unclosed\n', { delivery: 'yaml-classical' });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('honours the entry ceiling', () => {
    const raw = payloadDoc(['DOMAIN,a.com', 'DOMAIN,b.com', 'DOMAIN,c.com']);
    const result = normalizeUpstream(raw, { delivery: 'yaml-classical', maxEntries: 2 });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('payload too large');
    expect(result.entryCount).toBe(3);
  });

  it('guards the whole classical whitelist', () => {
    expect([...CLASSICAL_RULE_TYPES]).toEqual([
      'DOMAIN',
      'DOMAIN-SUFFIX',
      'DOMAIN-KEYWORD',
      'DOMAIN-REGEX',
      'IP-CIDR',
      'IP-CIDR6',
      'IP-ASN',
      'PROCESS-NAME',
      'PROCESS-PATH',
      'GEOIP',
    ]);
  });
});

describe('normalizeUpstream: yaml-domain (loyalsoldier)', () => {
  it('keeps +. / *. / bare values verbatim and only trims them', () => {
    const raw = payloadDoc(['+.google.com', 'google.com', 'google', '*.example.com', '  +.Padded.NET  ']);

    const result = normalizeUpstream(raw, { delivery: 'yaml-domain' });

    expect(result.ok).toBe(true);
    expect(result.kind).toBe('domain');
    expect(result.behavior).toBe('domain');
    expect(result.entryCount).toBe(5);
    expect(result.droppedCount).toBe(0);
    // mihomo's `behavior: domain` understands these forms, so we do not rewrite them.
    expect(payloadOf(result.body)).toEqual(['+.google.com', 'google.com', 'google', '*.example.com', '+.Padded.NET']);
  });

  it('drops malformed values instead of shipping them to the client', () => {
    const raw = payloadDoc(['has space', 'a,b', 'foo.*.com', '*.', '', '+', 'ok.example.com']);

    const result = normalizeUpstream(raw, { delivery: 'yaml-domain' });

    expect(result.entryCount).toBe(1);
    // Blank values are skipped silently; malformed ones are counted.
    expect(result.droppedCount).toBe(5);
    expect(result.dropped).toEqual({ 'invalid:domain': 5 });
    expect(payloadOf(result.body)).toEqual(['ok.example.com']);
  });

  it('dedupes case-insensitively but keeps the first spelling', () => {
    const raw = payloadDoc(['Google.com', 'google.com', '+.GOOGLE.com']);

    const result = normalizeUpstream(raw, { delivery: 'yaml-domain' });

    expect(result.entryCount).toBe(2);
    expect(result.deduped).toBe(1);
    expect(payloadOf(result.body)).toEqual(['Google.com', '+.GOOGLE.com']);
  });
});

describe('normalizeUpstream: yaml-ipcidr (loyalsoldier)', () => {
  it('keeps valid IPv4/IPv6 CIDRs and validates the family', () => {
    const raw = payloadDoc([
      '1.0.1.0/24',
      '2001:67c:4e8::/48',
      '2a0a:f280::/32',
      '10.0.0.0/8',
    ]);

    const result = normalizeUpstream(raw, { delivery: 'yaml-ipcidr' });

    expect(result.ok).toBe(true);
    expect(result.kind).toBe('ipcidr');
    expect(result.entryCount).toBe(4);
    expect(payloadOf(result.body)).toEqual(['1.0.1.0/24', '2001:67c:4e8::/48', '2a0a:f280::/32', '10.0.0.0/8']);
  });

  it('drops non-CIDR and out-of-range lines', () => {
    const raw = payloadDoc([
      '1.2.3.4', // plain IP, no prefix
      '1.2.3.0/33', // prefix out of range
      '2001:db8::/129', // prefix out of range (v6)
      'banana',
      '2001:db8::/32',
    ]);

    const result = normalizeUpstream(raw, { delivery: 'yaml-ipcidr' });

    expect(result.entryCount).toBe(1);
    expect(result.dropped).toEqual({ 'invalid:cidr': 4 });
    expect(payloadOf(result.body)).toEqual(['2001:db8::/32']);
  });

  it('dedupes repeated ranges keeping order', () => {
    const raw = payloadDoc(['1.0.0.0/24', '2.0.0.0/24', '1.0.0.0/24']);
    const result = normalizeUpstream(raw, { delivery: 'yaml-ipcidr' });
    expect(result.entryCount).toBe(2);
    expect(result.deduped).toBe(1);
    expect(payloadOf(result.body)).toEqual(['1.0.0.0/24', '2.0.0.0/24']);
  });
});

describe('normalizeUpstream: mrs (meta-rules)', () => {
  const binary = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x68, 0x9c, 0xf0, 0x00, 0xff]);

  it('stores the binary verbatim as base64 and reports an unknown entry count', () => {
    const result = normalizeUpstream(binary, { delivery: 'mrs', behavior: 'domain' });

    expect(result.ok).toBe(true);
    expect(result.binary).toBe(true);
    expect(result.kind).toBe('domain');
    expect(result.behavior).toBe('domain');
    expect(result.entryCount).toBe(0);
    expect(Buffer.from(result.body, 'base64')).toEqual(Buffer.from(binary));
  });

  it('maps behavior to kind for geoip payloads', () => {
    const result = normalizeUpstream(binary, { delivery: 'mrs', behavior: 'ipcidr' });
    expect(result.ok).toBe(true);
    expect(result.kind).toBe('ipcidr');
  });

  it('rejects a textual body (wrong file fetched)', () => {
    const result = normalizeUpstream(payloadDoc(['x.com']), { delivery: 'mrs', behavior: 'domain' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('expected binary mrs');
  });

  it('rejects an empty body', () => {
    const result = normalizeUpstream(new Uint8Array(), { delivery: 'mrs', behavior: 'domain' });
    expect(result.ok).toBe(false);
  });
});

describe('normalizeUpstream: dispatch', () => {
  it('decodes byte input for YAML deliveries', () => {
    const bytes = new TextEncoder().encode(payloadDoc(['+.example.com']));
    const result = normalizeUpstream(bytes, { delivery: 'yaml-domain' });
    expect(result.ok).toBe(true);
    expect(payloadOf(result.body)).toEqual(['+.example.com']);
  });

  it('every YAML delivery produces a `payload:` document that yaml.parse round-trips', () => {
    const cases = [
      { delivery: 'yaml-classical' as const, raw: classicalDoc(['DOMAIN-SUFFIX,a.com', 'IP-CIDR,1.0.0.0/8']) },
      { delivery: 'yaml-domain' as const, raw: payloadDoc(['+.a.com', '*.b.com']) },
      { delivery: 'yaml-ipcidr' as const, raw: payloadDoc(['1.0.0.0/8', '2001:db8::/32']) },
    ];
    for (const testCase of cases) {
      const result = normalizeUpstream(testCase.raw, { delivery: testCase.delivery });
      expect(result.ok, `${testCase.delivery}: ${result.error ?? ''}`).toBe(true);
      expect(result.body.startsWith('payload:\n')).toBe(true);
      expect(payloadOf(result.body)).toHaveLength(result.entryCount);
    }
  });
});

describe('payload scanning', () => {
  it('reads flat payload lists without the YAML parser', () => {
    expect(scanPayloadLines(payloadDoc(['a.com', 'b.com']))).toEqual(['a.com', 'b.com']);
  });

  it('bails out (undefined) when the block is not a flat string list', () => {
    expect(scanPayloadLines('payload:\n  - {DOMAIN: a.com}\n')).toBeUndefined();
    expect(scanPayloadLines('payload:\n  - |\n    multi\n    line\n')).toBeUndefined();
  });

  it('falls back to the YAML parser for objects and reports a clear error', () => {
    const extracted = extractPayload('payload:\n  - {DOMAIN: a.com}\n');
    expect(extracted.ok).toBe(false);
    if (!extracted.ok) expect(extracted.error).toContain('non-scalar');
  });

  it('keeps block-style YAML valid', () => {
    const extracted = extractPayload('payload:\n  - DOMAIN,a.com\n  - DOMAIN,b.com\n');
    expect(extracted).toEqual({ ok: true, values: ['DOMAIN,a.com', 'DOMAIN,b.com'] });
  });
});

describe('validation helpers', () => {
  it('isValidCidr', () => {
    const valid = ['0.0.0.0/0', '10.0.0.0/8', '1.2.3.0/24', '2001:db8::/32', '::/0', '2a0a:f280::/32'];
    const invalid = ['', '1.2.3.4', '/24', '1.2.3.0/', '1.2.3.0/33', '2001:db8::/129', '1.2.3.0/abc', 'banana/24', '1.2.3.0/24/8'];
    for (const value of valid) expect(isValidCidr(value), `expected valid: ${value}`).toBe(true);
    for (const value of invalid) expect(isValidCidr(value), `expected invalid: ${value}`).toBe(false);
  });

  it('ipFamily', () => {
    expect(ipFamily('1.2.3.4')).toBe(4);
    expect(ipFamily('255.255.255.255')).toBe(4);
    expect(ipFamily('256.1.1.1')).toBe(0);
    expect(ipFamily('::1')).toBe(6);
    expect(ipFamily('2001:db8::1')).toBe(6);
    expect(ipFamily('2001:db8:0:0:0:0:0:1')).toBe(6);
    expect(ipFamily('2001:db8:::1')).toBe(0);
    expect(ipFamily('banana')).toBe(0);
  });

  it('isValidDomainValue', () => {
    for (const value of ['a.com', '+.a.com', '*.a.com', '.a.com', 'a', '+.gov']) {
      expect(isValidDomainValue(value), `expected valid: ${value}`).toBe(true);
    }
    for (const value of ['', 'has space', 'a,b', 'a/b', 'a#b', '*.', '*', 'foo.*.com', 'a+b', `.${'x'.repeat(600)}`]) {
      expect(isValidDomainValue(value), `expected invalid: ${value}`).toBe(false);
    }
  });

  it('parseUpstreamUpdatedAt / parseUpstreamName', () => {
    expect(parseUpstreamUpdatedAt('# UPDATED: 2025-06-06 09:15:09')).toBe('2025-06-06');
    expect(parseUpstreamUpdatedAt('  #  updated:1970-01-01')).toBe('1970-01-01');
    expect(parseUpstreamUpdatedAt('payload:\n  - DOMAIN,a.com\n')).toBeUndefined();
    expect(parseUpstreamName('# NAME: YouTube')).toBe('YouTube');
    expect(parseUpstreamName('payload: []')).toBeUndefined();
  });

  it('renderPayload never folds long values', () => {
    const longRegex = `DOMAIN-REGEX,^(${'a'.repeat(200)})\\.com$`;
    const body = renderPayload([longRegex]);
    const lines = body.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('a'.repeat(200));
    expect(payloadOf(body)).toEqual([longRegex]);
  });
});
