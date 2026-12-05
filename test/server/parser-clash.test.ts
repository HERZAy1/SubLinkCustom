/**
 * Clash parser tests, driven by the real airport profile fixture (90 nodes,
 * including 2 fake traffic/expiry rows and 3 hosts rewrites).
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSubscription } from '../../src/server/parser';
import { parseClashDocument } from '../../src/server/parser/clash';
import { detectFormat } from '../../src/server/parser/detect';

const FIXTURE_PATH = fileURLToPath(new URL('../../fixtures/airport-sample.yaml', import.meta.url));
const fixture = fs.readFileSync(FIXTURE_PATH, 'utf8');

describe('clash parser — airport fixture', () => {
  const result = parseSubscription({ content: fixture, url: 'https://sub.example.com/api/v1/client/subscribe?token=abc' });

  it('detects the clash format', () => {
    expect(detectFormat({ content: fixture }).format).toBe('clash');
    expect(result.format).toBe('clash');
  });

  it('keeps 88 real nodes out of 90 rows', () => {
    expect(result.proxies).toHaveLength(88);
    expect(result.skipped).toBe(2);
  });

  it('drops the fake traffic/expire rows and records why', () => {
    const names = result.proxies.map((node) => node.name);
    expect(names.some((name) => /traffic/i.test(name))).toBe(false);
    expect(names.some((name) => /expire/i.test(name))).toBe(false);
    expect(result.errors.some((error) => error.includes('Traffic'))).toBe(true);
    expect(result.errors.some((error) => error.includes('Expire'))).toBe(true);
  });

  it('extracts the hosts rewrites', () => {
    expect(Object.keys(result.hosts)).toHaveLength(3);
    expect(result.hosts['node-a1.airport.example']).toBe('edge-a1.airport.example');
  });

  it('passes protocol fields through untouched', () => {
    const first = result.proxies[0];
    expect(first?.type).toBe('ss');
    expect(first?.cipher).toBe('aes-128-gcm');
    expect(first?.['plugin-opts']).toEqual({ mode: 'http', host: 'obfs.example-cdn.com' });
  });

  it('produces unique names and valid ports', () => {
    const names = new Set(result.proxies.map((node) => node.name));
    expect(names.size).toBe(result.proxies.length);
    for (const node of result.proxies) {
      expect(node.port).toBeGreaterThan(0);
      expect(node.port).toBeLessThanOrEqual(65535);
      expect(node.server.length).toBeGreaterThan(0);
    }
  });

  it('never leaks the airport rules or proxy-groups into the node list', () => {
    expect(result.proxies.every((node) => node.type !== 'RULE-SET')).toBe(true);
  });

  it('resolves relative proxy-provider URLs against the source URL', () => {
    const doc = {
      'proxy-providers': {
        nested: { type: 'http', url: './nested.yaml' },
        absolute: { type: 'http', url: 'https://cdn.example.com/p.yaml' },
      },
    };
    const parsed = parseClashDocument(doc, { url: 'https://sub.example.com/api/x' });
    expect(parsed.providerUrls).toEqual([
      'https://sub.example.com/api/nested.yaml',
      'https://cdn.example.com/p.yaml',
    ]);
  });

  it('keeps an info-looking node when it is the only node on that endpoint', () => {
    const doc = {
      proxies: [
        { name: '剩余流量：10GB', type: 'ss', server: 'a.example.com', port: 1001, cipher: 'aes-128-gcm', password: 'p' },
      ],
    };
    const parsed = parseClashDocument(doc);
    expect(parsed.proxies).toHaveLength(1);
    expect(parsed.skipped).toBe(0);
  });

  it('recovers quota and expiry from the fake info rows', () => {
    const info = result.userinfo;
    expect(info).toBeDefined();
    expect(info?.total).toBe(500 * 1024 ** 3);
    expect(info?.download).toBe(Math.round(12.34 * 1024 ** 3));
    expect(new Date((info?.expire ?? 0) * 1000).toISOString().slice(0, 10)).toBe('2027-01-01');
  });
});