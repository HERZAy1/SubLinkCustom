/**
 * Subscription repository on top of {@link JsonFile}: validates persisted rows,
 * repairs the optional auto-refresh fields and keeps the file schema versioned.
 */
import { clampAutoRefreshMinutes } from '../../shared/subscription';
import type { Subscription, SubscriptionAutoRefresh } from '../../shared/types';
import type { SubscriptionRepository } from '../contracts';
import { JsonFile } from './json-file';
import type { Logger } from '../logger';

export interface SubscriptionsFile {
  version: 1;
  items: Subscription[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSubscription(value: unknown): value is Subscription {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    typeof value.sourceEnc === 'string' &&
    typeof value.sourceHint === 'string' &&
    (value.sourceKind === 'url' || value.sourceKind === 'paste')
  );
}

/** Accept only `{ enabled: boolean, intervalMinutes?: number }`; drop anything else. */
function normalizeAutoRefresh(value: unknown): SubscriptionAutoRefresh | undefined {
  if (!isRecord(value) || typeof value.enabled !== 'boolean') return undefined;
  const minutes = typeof value.intervalMinutes === 'number' ? value.intervalMinutes : undefined;
  return { enabled: value.enabled, intervalMinutes: clampAutoRefreshMinutes(minutes) };
}

/** Hand-edited or older rows must not crash the scheduler or the UI. */
function normalizeSubscription(row: Subscription): Subscription {
  const normalized: Subscription = { ...row };
  // Legacy field from the removed 启用/停用 switch: drop it on the next write.
  delete (normalized as { enabled?: unknown }).enabled;

  const autoRefresh = normalizeAutoRefresh(row.autoRefresh);
  if (autoRefresh) {
    // Only a URL row can be re-fetched; a switch left on for a pasted payload would
    // look enabled in the UI while the scheduler skips it on every pass.
    normalized.autoRefresh =
      row.sourceKind === 'url' ? autoRefresh : { ...autoRefresh, enabled: false };
  } else {
    delete normalized.autoRefresh;
  }

  if (typeof row.lastAutoRefreshAt !== 'string' || Number.isNaN(Date.parse(row.lastAutoRefreshAt))) {
    delete normalized.lastAutoRefreshAt;
  }

  return normalized;
}

export function parseSubscriptionsFile(raw: unknown): SubscriptionsFile | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return undefined;
  const items = raw.items.filter(isSubscription).map(normalizeSubscription);
  return { version: 1, items };
}

export class SubscriptionStore implements SubscriptionRepository {
  constructor(private readonly file: JsonFile<SubscriptionsFile>) {}

  static create(opts: { filePath: string; logger: Logger }): SubscriptionStore {
    const file = new JsonFile<SubscriptionsFile>({
      filePath: opts.filePath,
      logger: opts.logger,
      parse: parseSubscriptionsFile,
      fallback: () => ({ version: 1, items: [] }),
    });
    return new SubscriptionStore(file);
  }

  init(): Promise<void> {
    return this.file.init();
  }

  all(): Subscription[] {
    return [...this.file.snapshot().items];
  }

  get(id: string): Subscription | undefined {
    return this.file.snapshot().items.find((item) => item.id === id);
  }

  async put(subscription: Subscription): Promise<void> {
    await this.file.update((current) => {
      const index = current.items.findIndex((item) => item.id === subscription.id);
      const items = [...current.items];
      if (index >= 0) items[index] = subscription;
      else items.push(subscription);
      return { ...current, items };
    });
  }

  async patch(
    id: string,
    mutate: (current: Subscription) => Subscription,
  ): Promise<Subscription | undefined> {
    if (!this.get(id)) return undefined;
    let patched: Subscription | undefined;
    await this.file.update((current) => {
      const index = current.items.findIndex((item) => item.id === id);
      if (index < 0) return current;
      const items = [...current.items];
      const next = mutate(items[index]!);
      items[index] = next;
      patched = next;
      return { ...current, items };
    });
    return patched;
  }

  async remove(id: string): Promise<void> {
    await this.file.update((current) => ({
      ...current,
      items: current.items.filter((item) => item.id !== id),
    }));
  }
}
