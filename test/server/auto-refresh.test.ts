/**
 * Auto-refresh scheduler: which subscriptions get refreshed, when, and how failures
 * are bounded so an unreachable airport is never hammered.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config';
import type { FetchedBytes, FetchedText, SubFetcher } from '../../src/server/contracts';
import { silentLogger } from '../../src/server/logger';
import type { RouteDeps } from '../../src/server/routes/deps';
import { createAutoRefreshRunner } from '../../src/server/services/auto-refresh';
import { createStore, SourceCipher, type DataStore } from '../../src/server/store';
import type { Subscription } from '../../src/shared/types';
import { createFakeCatalog } from './fixtures';

const FIXTURE = fsSync.readFileSync(
  fileURLToPath(new URL('../../fixtures/airport-sample.yaml', import.meta.url)),
  'utf8',
);
const SECRET = 'test-secret-0123456789abcdef';
const SUB_URL = 'https://airport.example.com/api/v1/client/subscribe?token=topsecret';
const NOW = Date.UTC(2026, 10, 26, 8, 0, 0);
const MINUTE = 60_000;

interface Harness {
  deps: RouteDeps;
  store: DataStore;
  cipher: SourceCipher;
  /** URLs the fake airport was asked to serve, in order. */
  fetches: string[];
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-auto-'));
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

async function createHarness(options: { fail?: boolean } = {}): Promise<Harness> {
  const cipher = new SourceCipher(SECRET);
  const store = createStore({ dataDir, cipher, logger: silentLogger() });
  await store.init();
  const fetches: string[] = [];
  const fetcher: SubFetcher = {
    async fetchText(url: string, ua?: string): Promise<FetchedText> {
      fetches.push(url);
      if (options.fail) throw new Error('connect timeout');
      return {
        status: 200,
        url,
        headers: {
          'content-type': 'text/yaml',
          // Unlimited plan: expire=0 must not reach the stored userinfo.
          'subscription-userinfo': 'upload=1; download=2; total=10; expire=0',
        },
        body: FIXTURE,
        ua: ua ?? 'clash.meta',
      };
    },
    async fetchBytes(url: string): Promise<FetchedBytes> {
      fetches.push(url);
      return { status: 200, url, headers: {}, bytes: new Uint8Array([1]), ua: 'clash.meta' };
    },
  };
  const deps: RouteDeps = {
    config: loadConfig(
      { DATA_DIR: dataDir, APP_PASSWORD: 'passwd123', APP_SECRET: SECRET, SYNC_ON_START: 'false' },
      dataDir,
    ),
    logger: silentLogger(),
    store,
    catalog: createFakeCatalog([]),
    fetcher,
    cipher,
  };
  return { deps, store, cipher, fetches };
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

async function putUrlSubscription(
  harness: Harness,
  id: string,
  overrides: Partial<Subscription> = {},
): Promise<Subscription> {
  const subscription: Subscription = {
    id,
    label: id,
    sourceKind: 'url',
    sourceEnc: harness.cipher.encrypt(`${SUB_URL}&id=${id}`),
    sourceHint: 'https://airport.example.com/***',
    createdAt: isoAt(NOW),
    updatedAt: isoAt(NOW),
    lastFetchAt: isoAt(NOW - 2 * 60 * MINUTE),
    status: 'ok',
    proxyCount: 0,
    autoRefresh: { enabled: true, intervalMinutes: 60 },
    ...overrides,
  };
  await harness.store.subscriptions.put(subscription);
  return subscription;
}

describe('auto refresh runner', () => {
  it('refreshes a due URL subscription and stamps the attempt', async () => {
    const harness = await createHarness();
    await putUrlSubscription(harness, 'sub_due');
    const runner = createAutoRefreshRunner(harness.deps);

    const report = await runner.runOnce(NOW);
    expect(report).toMatchObject({ tracked: 1, due: 1, refreshed: 1, failed: 0, skipped: 0 });
    expect(report.startedAt).toBe(isoAt(NOW));
    expect(harness.fetches).toHaveLength(1);

    const stored = harness.store.subscriptions.get('sub_due');
    expect(stored?.proxyCount).toBe(88);
    expect(stored?.status).toBe('ok');
    expect(stored?.lastAutoRefreshAt).toBe(isoAt(NOW));
    // The airport's `expire=0` stays on the row (the UI labels it 不限时) but is
    // filtered from the response header by mergeUserInfo/formatUserInfo.
    expect(stored?.userinfo).toEqual({ upload: 1, download: 2, total: 10, expire: 0 });
    expect(runner.status()).toMatchObject({ tracked: 1, refreshed: 1, failed: 0 });
  });

  it('leaves subscriptions inside their interval alone', async () => {
    const harness = await createHarness();
    await putUrlSubscription(harness, 'sub_fresh', { lastFetchAt: isoAt(NOW - MINUTE) });
    const runner = createAutoRefreshRunner(harness.deps);

    const report = await runner.runOnce(NOW);
    expect(report).toMatchObject({ tracked: 1, due: 0, skipped: 1, refreshed: 0 });
    expect(harness.fetches).toHaveLength(0);
  });

  it('ignores switched-off and pasted subscriptions', async () => {
    const harness = await createHarness();
    await putUrlSubscription(harness, 'sub_switch_off', {
      autoRefresh: { enabled: false, intervalMinutes: 60 },
    });
    await putUrlSubscription(harness, 'sub_paste', {
      sourceKind: 'paste',
      sourceEnc: harness.cipher.encrypt('proxies: []'),
    });
    const runner = createAutoRefreshRunner(harness.deps);

    const report = await runner.runOnce(NOW);
    // Only the row with the auto-refresh switch on is tracked, and it is skipped.
    expect(report).toMatchObject({ tracked: 1, due: 0, skipped: 1, refreshed: 0 });
    expect(harness.fetches).toHaveLength(0);
  });

  it('waits a full interval after a failed attempt', async () => {
    const harness = await createHarness({ fail: true });
    await putUrlSubscription(harness, 'sub_broken');
    const runner = createAutoRefreshRunner(harness.deps);

    const first = await runner.runOnce(NOW);
    expect(first).toMatchObject({ due: 1, refreshed: 0, failed: 1 });
    const stored = harness.store.subscriptions.get('sub_broken');
    expect(stored?.status).toBe('error');
    expect(stored?.lastError).toContain('connect timeout');
    expect(stored?.lastAutoRefreshAt).toBe(isoAt(NOW));

    // The next tick must not retry: an outage would otherwise become a request loop.
    const second = await runner.runOnce(NOW + MINUTE);
    expect(second).toMatchObject({ due: 0, skipped: 1, failed: 0 });
    expect(harness.fetches).toHaveLength(1);
  });

  it('honours an interval changed after the last attempt', async () => {
    const harness = await createHarness();
    await putUrlSubscription(harness, 'sub_ten', {
      autoRefresh: { enabled: true, intervalMinutes: 10 },
      lastFetchAt: isoAt(NOW - 4 * MINUTE),
    });
    const runner = createAutoRefreshRunner(harness.deps);

    expect(await runner.runOnce(NOW)).toMatchObject({ due: 0, skipped: 1 });
    // 4 + 7 = 11 minutes since the last attempt: now due.
    expect(await runner.runOnce(NOW + 7 * MINUTE)).toMatchObject({ due: 1, refreshed: 1 });
    expect(harness.fetches).toHaveLength(1);
  });

  it('coalesces overlapping passes into one airport request', async () => {
    const harness = await createHarness();
    await putUrlSubscription(harness, 'sub_one');
    const runner = createAutoRefreshRunner(harness.deps);

    const [first, second] = await Promise.all([runner.runOnce(NOW), runner.runOnce(NOW)]);
    expect(first).toBe(second);
    expect(harness.fetches).toHaveLength(1);
    expect(runner.status().ticking).toBe(false);
  });

  it('arms and disarms the interval timer', async () => {
    const harness = await createHarness();
    await putUrlSubscription(harness, 'sub_idle');

    const disabled = createAutoRefreshRunner(harness.deps);
    expect(disabled.status().timer).toBe(false);

    const runner = createAutoRefreshRunner(harness.deps, { tickMs: 60_000 });
    runner.start();
    runner.start(); // idempotent
    expect(runner.status().timer).toBe(true);
    runner.stop();
    runner.stop();
    expect(runner.status().timer).toBe(false);
    // No subscription is due, so no timer tick was needed for this assertion.
    expect(harness.fetches).toHaveLength(0);
  });
});
