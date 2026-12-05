/**
 * Refresh persistence guarantees: a refresh that finishes while the panel is writing
 * must not undo the panel, and must not resurrect a deleted subscription.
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
import { refreshAndPersist, waitForRefresh } from '../../src/server/services/refresh';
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

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

interface Harness {
  deps: RouteDeps;
  store: DataStore;
  /** One entry per fetch that is currently blocked inside `fetchText`. */
  gates: Deferred[];
  fetches: number;
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-refresh-'));
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Fetcher that blocks until the test opens its gate, so a refresh can be interleaved. */
async function createHarness(): Promise<Harness> {
  const cipher = new SourceCipher(SECRET);
  const store = createStore({ dataDir, cipher, logger: silentLogger() });
  await store.init();
  const gates: Deferred[] = [];
  const counters = { fetches: 0 };
  const fetcher: SubFetcher = {
    async fetchText(url: string, ua?: string): Promise<FetchedText> {
      const gate = deferred();
      gates.push(gate);
      counters.fetches += 1;
      await gate.promise;
      return {
        status: 200,
        url,
        headers: { 'content-type': 'text/yaml' },
        body: FIXTURE,
        ua: ua ?? 'clash.meta',
      };
    },
    async fetchBytes(url: string): Promise<FetchedBytes> {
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
  return {
    deps,
    store,
    gates,
    get fetches() {
      return counters.fetches;
    },
  };
}

/** Block until the harness has seen `count` blocked fetches. */
async function waitForGate(harness: Harness, count = 1): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (harness.gates.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`fetch 未在预期时间内开始（gates=${harness.gates.length}）`);
}

async function putSubscription(harness: Harness, overrides: Partial<Subscription> = {}): Promise<Subscription> {
  const subscription: Subscription = {
    id: 'sub_race',
    label: '机场A',
    sourceKind: 'url',
    sourceEnc: harness.deps.cipher.encrypt(SUB_URL),
    sourceHint: 'https://airport.example.com/***',
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    lastFetchAt: new Date(NOW - 2 * 60 * MINUTE).toISOString(),
    status: 'ok',
    proxyCount: 0,
    autoRefresh: { enabled: true, intervalMinutes: 60 },
    ...overrides,
  };
  await harness.store.subscriptions.put(subscription);
  return subscription;
}

describe('refreshAndPersist', () => {
  it('keeps a PATCH that lands while the airport is being fetched', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_patch' });

    const running = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);
    // Same order as the API route: a mutator over the newest row.
    await harness.store.subscriptions.patch(subscription.id, (current) => ({
      ...current,
      label: '改名了',
      autoRefresh: { enabled: true, intervalMinutes: 15 },
    }));
    harness.gates[0]?.resolve();

    const saved = await running;
    expect(saved?.label).toBe('改名了');
    expect(saved?.autoRefresh).toEqual({ enabled: true, intervalMinutes: 15 });
    // Data plane comes from the fetch.
    expect(saved?.proxyCount).toBe(88);
    expect(saved?.status).toBe('ok');

    const stored = harness.store.subscriptions.get(subscription.id);
    expect(stored?.label).toBe('改名了');
    expect(stored?.proxyCount).toBe(88);
  });

  it('does not resurrect a subscription deleted during the fetch', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_gone' });

    const running = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);
    await harness.store.subscriptions.remove(subscription.id);
    harness.gates[0]?.resolve();

    expect(await running).toBeUndefined();
    expect(harness.store.subscriptions.get(subscription.id)).toBeUndefined();
    expect(harness.store.subscriptions.all()).toHaveLength(0);
  });

  it('deduplicates concurrent refreshes of one row', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_dupe' });

    const first = refreshAndPersist(harness.deps, subscription);
    const second = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);
    harness.gates[0]?.resolve();
    const [a, b] = await Promise.all([first, second]);
    // One airport request, one stored row, same result object for both callers.
    expect(harness.fetches).toBe(1);
    expect(a).toBe(b);
  });

  it('rejects when the result cannot be stored', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_store' });
    const original = harness.store.subscriptions.patch;
    harness.store.subscriptions.patch = async () => {
      throw new Error('disk full');
    };

    const running = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);
    harness.gates[0]?.resolve();
    await expect(running).rejects.toThrow('disk full');

    // A storage failure must not be reported as a successful automatic refresh.
    const report = await createAutoRefreshRunner(harness.deps).runOnce(NOW);
    expect(report.refreshed).toBe(0);
    expect(report.failed).toBe(1);

    harness.store.subscriptions.patch = original;
  });

  it('is skipped by the scheduler while a manual refresh is in flight', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_manual' });

    const manual = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);
    const report = await createAutoRefreshRunner(harness.deps).runOnce(NOW);
    expect(report).toMatchObject({ tracked: 1, due: 0, skipped: 1, refreshed: 0 });

    harness.gates[0]?.resolve();
    await manual;
    expect(harness.fetches).toBe(1);
  });

  it('discards the payload when the source was replaced mid-fetch', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_swapped' });

    const running = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);
    // 换源（上传 YAML）：旧来源解析出来的 88 个节点绝不能挂到新行上。
    const swappedEnc = harness.deps.cipher.encrypt('proxies: []');
    await harness.store.subscriptions.patch(subscription.id, (current) => ({
      ...current,
      sourceKind: 'paste',
      sourceEnc: swappedEnc,
      sourceHint: '上传文件（airport-2024.yaml · 12 字符）',
      proxyCount: 0,
      status: 'unknown',
    }));
    harness.gates[0]?.resolve();

    const saved = await running;
    expect(saved?.sourceKind).toBe('paste');
    expect(saved?.sourceEnc).toBe(swappedEnc);
    expect(saved?.sourceHint).toContain('上传文件');
    expect(saved?.proxyCount).toBe(0);
    expect(saved?.status).toBe('unknown');
    expect(harness.store.subscriptions.get(subscription.id)?.proxyCount).toBe(0);
  });

  it('discards the payload when only the source kind changed mid-fetch', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_kind' });

    const running = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);
    // 同样的密文，但来源类型变了：解析方式已经不同，旧结果同样不能用。
    await harness.store.subscriptions.patch(subscription.id, (current) => ({
      ...current,
      sourceKind: 'paste',
      proxyCount: 0,
    }));
    harness.gates[0]?.resolve();

    const saved = await running;
    expect(saved?.sourceKind).toBe('paste');
    expect(saved?.proxyCount).toBe(0);
  });
});

describe('waitForRefresh', () => {
  it('resolves only after the running refresh of that row settles', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_wait' });
    const running = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);

    let settled = false;
    const waiting = waitForRefresh(subscription.id).then(() => {
      settled = true;
    });
    for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(settled).toBe(false);

    harness.gates[0]?.resolve();
    await waiting;
    expect(settled).toBe(true);
    await running;
  });

  it('swallows a storage failure of the old refresh', async () => {
    const harness = await createHarness();
    const subscription = await putSubscription(harness, { id: 'sub_wait_fails' });
    const running = refreshAndPersist(harness.deps, subscription);
    await waitForGate(harness);

    const original = harness.store.subscriptions.patch;
    harness.store.subscriptions.patch = async () => {
      throw new Error('disk full');
    };
    // 换源调用方不该被旧刷新的存储异常拖垮：行马上要被新来源覆盖。
    const waiting = waitForRefresh(subscription.id, harness.deps.logger);
    harness.gates[0]?.resolve();
    await expect(waiting).resolves.toBeUndefined();
    await expect(running).rejects.toThrow('disk full');

    harness.store.subscriptions.patch = original;
  });
});
