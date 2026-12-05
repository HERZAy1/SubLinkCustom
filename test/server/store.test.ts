/**
 * Store tests: encryption round-trip, atomic JSON persistence, concurrent writes and
 * recovery from a corrupted data file.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStore, SourceCipher, type DataStore } from '../../src/server/store';
import { silentLogger } from '../../src/server/logger';
import { makeSubscription } from './fixtures';

const SECRET = 'test-secret-0123456789abcdef';
let dataDir: string;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-store-'));
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function createTestStore(): Promise<DataStore> {
  const store = createStore({
    dataDir,
    cipher: new SourceCipher(SECRET),
    logger: silentLogger(),
  });
  await store.init();
  return store;
}

describe('SourceCipher', () => {
  it('round-trips plaintext urls', () => {
    const cipher = new SourceCipher(SECRET);
    const encrypted = cipher.encrypt('https://sub.example.com/api?token=supersecret');
    expect(encrypted).not.toContain('supersecret');
    expect(cipher.decrypt(encrypted)).toBe('https://sub.example.com/api?token=supersecret');
  });

  it('fails with a different secret', () => {
    const encrypted = new SourceCipher(SECRET).encrypt('https://sub.example.com/x');
    expect(() => new SourceCipher('another-secret-0123456789').decrypt(encrypted)).toThrow(
      /source_decrypt_failed/,
    );
  });

  it('rejects tampered payloads', () => {
    const cipher = new SourceCipher(SECRET);
    const encrypted = cipher.encrypt('hello');
    const tampered = `${encrypted.slice(0, -4)}AAAA`;
    expect(() => cipher.decrypt(tampered)).toThrow(/source_decrypt_failed/);
    expect(() => cipher.decrypt('garbage')).toThrow(/source_decrypt_failed/);
  });
});

describe('SubscriptionStore', () => {
  it('persists, reads back and removes rows', async () => {
    const store = await createTestStore();
    const subscription = makeSubscription({ id: 'sub_a' });
    await store.subscriptions.put(subscription);

    expect(store.subscriptions.get('sub_a')?.label).toBe('机场A');
    expect(store.subscriptions.all()).toHaveLength(1);

    const restored = await createTestStore();
    expect(restored.subscriptions.all()[0]?.id).toBe('sub_a');

    await store.subscriptions.remove('sub_a');
    expect(store.subscriptions.all()).toHaveLength(0);
  });

  it('serializes concurrent writes without corrupting the file', async () => {
    const store = await createTestStore();
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.subscriptions.put(makeSubscription({ id: `sub_${index}`, label: `机场${index}` })),
      ),
    );
    const raw = await fs.readFile(path.join(dataDir, 'subscriptions.json'), 'utf8');
    const parsed = JSON.parse(raw) as { items: { id: string }[] };
    expect(parsed.items).toHaveLength(20);
    expect(new Set(parsed.items.map((item) => item.id)).size).toBe(20);
  });

  it('patches the newest row and reports missing ids', async () => {
    const store = await createTestStore();
    await store.subscriptions.put(makeSubscription({ id: 'sub_p', label: '机场A' }));

    const patched = await store.subscriptions.patch('sub_p', (current) => ({
      ...current,
      label: '机场B',
      autoRefresh: { enabled: true, intervalMinutes: 30 },
    }));
    expect(patched?.label).toBe('机场B');
    expect(store.subscriptions.get('sub_p')?.autoRefresh).toEqual({
      enabled: true,
      intervalMinutes: 30,
    });

    // A row deleted meanwhile must not be recreated by a late writer.
    expect(await store.subscriptions.patch('sub_missing', (current) => current)).toBeUndefined();
    expect(store.subscriptions.all().map((item) => item.id)).toEqual(['sub_p']);
  });

  it('backs up a corrupted file and starts empty', async () => {
    await fs.writeFile(path.join(dataDir, 'subscriptions.json'), '{ this is not json', 'utf8');
    const store = await createTestStore();
    expect(store.subscriptions.all()).toEqual([]);
    const files = await fs.readdir(dataDir);
    expect(files.some((file) => file.includes('.bak'))).toBe(true);
  });

  it('ignores rows that do not match the schema', async () => {
    const file = path.join(dataDir, 'subscriptions.json');
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, items: [{ id: 'broken' }, makeSubscription({ id: 'sub_ok' })] }),
      'utf8',
    );
    const store = await createTestStore();
    expect(store.subscriptions.all().map((item) => item.id)).toEqual(['sub_ok']);
  });

  it('repairs auto refresh fields written by an older or hand-edited file', async () => {
    const file = path.join(dataDir, 'subscriptions.json');
    const clamped = makeSubscription({
      id: 'sub_clamped',
      sourceKind: 'url',
      autoRefresh: { enabled: true, intervalMinutes: 1 },
      lastAutoRefreshAt: '2026-11-26T00:00:00.000Z',
    });
    const junk = makeSubscription({ id: 'sub_junk' }) as unknown as Record<string, unknown>;
    junk.autoRefresh = { enabled: 'yes', intervalMinutes: 'often' };
    junk.lastAutoRefreshAt = 'not-a-date';
    // A pasted payload can never be re-fetched: the switch must not look enabled.
    const pasted = makeSubscription({
      id: 'sub_pasted',
      sourceKind: 'paste',
      autoRefresh: { enabled: true, intervalMinutes: 60 },
    });
    await fs.writeFile(file, JSON.stringify({ version: 1, items: [clamped, junk, pasted] }), 'utf8');

    const store = await createTestStore();
    // Below the floor ⇒ clamped to 5 minutes, so the scheduler never hammers an airport.
    expect(store.subscriptions.get('sub_clamped')?.autoRefresh).toEqual({
      enabled: true,
      intervalMinutes: 5,
    });
    expect(store.subscriptions.get('sub_clamped')?.lastAutoRefreshAt).toBe(
      '2026-11-26T00:00:00.000Z',
    );
    // Unusable shapes are dropped, not coerced into "enabled".
    expect(store.subscriptions.get('sub_junk')?.autoRefresh).toBeUndefined();
    expect(store.subscriptions.get('sub_junk')?.lastAutoRefreshAt).toBeUndefined();
    expect(store.subscriptions.get('sub_pasted')?.autoRefresh).toEqual({
      enabled: false,
      intervalMinutes: 60,
    });
  });

  it('keeps a legacy 1970 sentinel so the UI can label the plan unlimited', async () => {
    const file = path.join(dataDir, 'subscriptions.json');
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 1,
        items: [makeSubscription({ id: 'sub_old', userinfo: { upload: 1, total: 10, expire: 0 } })],
      }),
      'utf8',
    );
    const store = await createTestStore();
    // Kept raw: the UI turns a sentinel into 「不限时」 (the header filters it out).
    expect(store.subscriptions.get('sub_old')?.userinfo).toEqual({
      upload: 1,
      total: 10,
      expire: 0,
    });
  });
});

describe('ProfileStore', () => {
  it('finds profiles by token', async () => {
    const store = await createTestStore();
    const profile = {
      id: 'prf_1',
      name: '主配置',
      token: 'token-1',
      config: {
        name: '主配置',
        subscriptionIds: [],
        groups: [],
        regions: [],
        options: {
          mode: 'provider' as const,
          udp: 'inherit' as const,
          dropIp: false,
          dedupe: true,
          customRules: [],
          tun: false,
          processRules: true,
          adBlock: true,
          autoGroup: false,
        },
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await store.profiles.put(profile);
    expect(store.profiles.getByToken('token-1')?.id).toBe('prf_1');
    expect(store.profiles.getByToken('unknown')).toBeUndefined();
    expect(store.profiles.get('prf_1')?.name).toBe('主配置');
  });

  it('defaults autoGroup to off for profiles written before the option existed', async () => {
    const legacy = {
      id: 'prf_old',
      name: 'prf_old',
      token: 'token-prf_old',
      config: {
        name: 'prf_old',
        subscriptionIds: [],
        groups: [],
        regions: [],
        // `autoGroup` is absent: that must mean "no url-test group", not undefined.
        options: {
          mode: 'provider',
          udp: 'inherit',
          dropIp: false,
          dedupe: true,
          customRules: [],
          tun: false,
          processRules: true,
          adBlock: true,
        },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const file = path.join(dataDir, 'profiles.json');
    await fs.writeFile(file, JSON.stringify({ version: 1, items: [legacy] }), 'utf8');

    const store = await createTestStore();
    expect(store.profiles.get('prf_old')?.config.options.autoGroup).toBe(false);
    // In-memory again: the file keeps its old shape until the profile is next written.
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as {
      items: { config: { options: Record<string, unknown> } }[];
    };
    expect(raw.items[0]?.config.options).not.toHaveProperty('autoGroup');
  });

  it('migrates a legacy boolean udp option to inherit without rewriting the file', async () => {
    const legacyProfile = (id: string, udp: boolean) => ({
      id,
      name: id,
      token: `token-${id}`,
      config: {
        name: id,
        subscriptionIds: [],
        groups: [],
        regions: [],
        options: {
          mode: 'provider',
          udp,
          dropIp: false,
          dedupe: true,
          customRules: [],
          tun: false,
          processRules: true,
          adBlock: true,
        },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const file = path.join(dataDir, 'profiles.json');
    await fs.writeFile(
      file,
      JSON.stringify({ version: 1, items: [legacyProfile('prf_true', true), legacyProfile('prf_false', false)] }),
      'utf8',
    );

    const store = await createTestStore();
    // Both legacy booleans become "follow upstream": replaying a stale `true` would force UDP
    // on every node, and a stale `false` would keep overriding the airport just as badly.
    expect(store.profiles.get('prf_true')?.config.options.udp).toBe('inherit');
    expect(store.profiles.get('prf_false')?.config.options.udp).toBe('inherit');
    // The migration is in memory only: reading the store must not touch the file on disk.
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as {
      items: { config: { options: { udp: unknown } } }[];
    };
    expect(raw.items.map((item) => item.config.options.udp)).toEqual([true, false]);
  });
});
