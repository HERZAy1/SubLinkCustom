import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  DELIVERY_BY_SOURCE,
  ManifestError,
  RULE_CATEGORIES,
  kindOf,
  manifestSetToMeta,
  parseManifest,
  type ManifestSet,
} from '../../src/server/catalog/manifest.js';
import { testSet } from './helpers.js';

const MANIFEST_URL = new URL('../../catalog/catalog.json', import.meta.url);

async function loadShippedManifest(): Promise<unknown> {
  const raw = await fs.readFile(fileURLToPath(MANIFEST_URL), 'utf8');
  return JSON.parse(raw) as unknown;
}

function validSet(overrides: Partial<ManifestSet> = {}): ManifestSet {
  return {
    ...testSet({
      key: 'loyalsoldier/gfw',
      source: 'loyalsoldier',
      delivery: 'yaml-domain',
      upstreamPath: 'gfw.txt',
      category: 'base',
    }),
    ...overrides,
  };
}

/** Build a manifest object with one or more sets. */
function manifestOf(sets: ManifestSet[]): unknown {
  return { version: 1, generatedAt: '2026-01-01T00:00:00Z', sets };
}

describe('catalog/catalog.json (shipped manifest)', () => {
  it('parses and validates', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    expect(manifest.version).toBe(1);
    expect(manifest.sets.length).toBeGreaterThanOrEqual(60);
    expect(manifest.sets.length).toBeLessThanOrEqual(100);
  });

  it('has unique keys, all prefixed with their source', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    const keys = manifest.sets.map((set) => set.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const set of manifest.sets) {
      expect(set.key.startsWith(`${set.source}/`), set.key).toBe(true);
    }
  });

  it('covers every category with at least three sets', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    for (const category of RULE_CATEGORIES) {
      const count = manifest.sets.filter((set) => set.category === category).length;
      expect(count, `category ${category}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('uses every source and keeps delivery/source combinations legal', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    const sources = new Set(manifest.sets.map((set) => set.source));
    expect(sources).toEqual(new Set(['blackmatrix7', 'loyalsoldier', 'meta-rules']));
    for (const set of manifest.sets) {
      expect(DELIVERY_BY_SOURCE[set.source], set.key).toContain(set.delivery);
    }
  });

  it('declares a behavior for every mrs set and never for the YAML ones', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    for (const set of manifest.sets) {
      if (set.delivery === 'mrs') {
        expect(set.behavior, set.key).toBeTruthy();
      } else {
        expect(set.behavior, set.key).toBeUndefined();
      }
    }
  });

  it('fills upstream metadata for the sourced sets', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    const bm7 = manifest.sets.filter((set) => set.source === 'blackmatrix7');
    expect(bm7.length).toBeGreaterThan(30);
    for (const set of bm7) {
      expect(set.upstreamUpdatedAt, set.key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(set.entryCount, set.key).toBeGreaterThan(0);
    }
  });

  it('resolves every overlay to an existing set', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    const keys = new Set(manifest.sets.map((set) => set.key));
    const overlays = manifest.sets.flatMap((set) => set.overlays ?? []);
    expect(overlays.length).toBeGreaterThan(0);
    for (const set of manifest.sets) {
      for (const overlay of set.overlays ?? []) {
        expect(keys.has(overlay), `${set.key} → ${overlay}`).toBe(true);
      }
    }
  });

  it('points every set at a distinct upstream file per source', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    const seen = new Set<string>();
    for (const set of manifest.sets) {
      const id = `${set.source}:${set.upstreamPath}`;
      expect(seen.has(id), id).toBe(false);
      seen.add(id);
      expect(set.upstreamPath.startsWith('/')).toBe(false);
      expect(set.upstreamPath.includes('..')).toBe(false);
    }
  });

  it('gives every set a display name, icon and a sane key', async () => {
    const manifest = parseManifest(await loadShippedManifest());
    for (const set of manifest.sets) {
      expect(set.name.length).toBeGreaterThan(0);
      expect(set.icon, set.key).toBeTruthy();
      expect(set.key).toMatch(/^[a-z][a-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._!@+-]*$/);
    }
  });
});

describe('parseManifest validation', () => {
  it('accepts a minimal valid manifest', () => {
    const manifest = parseManifest(manifestOf([validSet()]));
    expect(manifest.sets).toHaveLength(1);
  });

  it('rejects duplicate keys', () => {
    expect(() => parseManifest(manifestOf([validSet(), validSet()]))).toThrow(/duplicate key/);
  });

  it('rejects a delivery that does not fit the source', () => {
    expect(() =>
      parseManifest(
        manifestOf([
          validSet({
            key: 'blackmatrix7/YouTube',
            source: 'blackmatrix7',
            delivery: 'yaml-domain',
            upstreamPath: 'rule/Clash/YouTube/YouTube.yaml',
          }),
        ]),
      ),
    ).toThrow(/not valid for source/);
  });

  it('rejects mrs without a behavior', () => {
    expect(() =>
      parseManifest(
        manifestOf([
          validSet({
            key: 'meta-rules/geosite-cn',
            source: 'meta-rules',
            delivery: 'mrs',
            upstreamPath: 'geo/geosite/cn.mrs',
          }),
        ]),
      ),
    ).toThrow(/requires an explicit behavior/);
  });

  it('rejects a behavior that contradicts the delivery', () => {
    expect(() =>
      parseManifest(manifestOf([validSet({ behavior: 'ipcidr' })])),
    ).toThrow(/conflicts with delivery/);
  });

  it('rejects an unknown category', () => {
    const set = { ...validSet(), category: 'gaming' } as unknown as ManifestSet;
    expect(() => parseManifest(manifestOf([set]))).toThrow(ManifestError);
  });

  it('rejects a key that is not prefixed by its source', () => {
    expect(() =>
      parseManifest(manifestOf([validSet({ key: 'meta-rules/gfw' })])),
    ).toThrow(/must be prefixed/);
  });

  it('rejects two sets pointing at the same upstream file', () => {
    expect(() =>
      parseManifest(
        manifestOf([
          validSet(),
          validSet({ key: 'loyalsoldier/gfw-dup', upstreamPath: 'gfw.txt' }),
        ]),
      ),
    ).toThrow(/same upstream file/);
  });

  it('rejects overlays that do not exist', () => {
    expect(() =>
      parseManifest(manifestOf([validSet({ overlays: ['meta-rules/nope'] })])),
    ).toThrow(/unknown set/);
  });

  it('rejects self-referencing overlays', () => {
    expect(() =>
      parseManifest(manifestOf([validSet({ overlays: ['loyalsoldier/gfw'] })])),
    ).toThrow(/itself/);
  });

  it('rejects unknown top-level versions and missing sets', () => {
    expect(() => parseManifest({ version: 2, sets: [] })).toThrow(ManifestError);
    expect(() => parseManifest({ version: 1 })).toThrow(ManifestError);
    expect(() => parseManifest({ version: 1, sets: [] })).toThrow(ManifestError);
  });

  it('rejects unknown set fields (typo guard)', () => {
    const set = { ...validSet(), upstreamURL: 'typo' } as unknown as ManifestSet;
    expect(() => parseManifest(manifestOf([set]))).toThrow(ManifestError);
  });

  it('reports the offending path in the message', () => {
    try {
      parseManifest(manifestOf([{ ...validSet(), key: 'BAD KEY' } as unknown as ManifestSet]));
      throw new Error('expected a ManifestError');
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      expect((err as Error).message).toContain('sets.0.key');
    }
  });
});

describe('manifestSetToMeta', () => {
  it('derives kind, defaults entryCount to 0 and copies optional fields', () => {
    const meta = manifestSetToMeta(
      validSet({
        key: 'blackmatrix7/YouTube',
        source: 'blackmatrix7',
        delivery: 'yaml-classical',
        upstreamPath: 'rule/Clash/YouTube/YouTube.yaml',
        category: 'streaming',
        icon: '▶️',
        notes: 'stale',
        overlays: ['meta-rules/geosite-youtube'],
        defaultTarget: 'region:sg',
      }),
    );

    expect(meta.kind).toBe('classical');
    expect(meta.entryCount).toBe(0);
    expect(meta.icon).toBe('▶️');
    expect(meta.notes).toBe('stale');
    expect(meta.overlays).toEqual(['meta-rules/geosite-youtube']);
    expect(meta.defaultTarget).toBe('region:sg');
    expect(meta.sha).toBeUndefined();
    expect(meta.behavior).toBeUndefined();
  });

  it('kindOf maps deliveries to mihomo kinds', () => {
    expect(kindOf({ delivery: 'yaml-domain' })).toBe('domain');
    expect(kindOf({ delivery: 'yaml-ipcidr' })).toBe('ipcidr');
    expect(kindOf({ delivery: 'yaml-classical' })).toBe('classical');
    expect(kindOf({ delivery: 'mrs', behavior: 'ipcidr' })).toBe('ipcidr');
    expect(kindOf({ delivery: 'mrs', behavior: 'classical' })).toBe('classical');
  });

  it('keeps advisory entryCount and upstreamUpdatedAt from the manifest', () => {
    const meta = manifestSetToMeta(
      validSet({ entryCount: 42, upstreamUpdatedAt: '2025-06-06' }),
    );
    expect(meta.entryCount).toBe(42);
    expect(meta.upstreamUpdatedAt).toBe('2025-06-06');
  });
});
