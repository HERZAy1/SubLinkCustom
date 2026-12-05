/**
 * 「获取记录」仓库（`<dataDir>/fetch-log.json`）：每次成功拉取 `/sub/:token` 追加一条
 * 原始记录，并同步合并一条长期保留的访客聚合（profile + ip + client + ua）。
 *
 * 两张表都按容量上限裁剪（`FETCH_LOG_MAX` / `FETCH_LOG_VISITORS_MAX`），所以文件不会
 * 无限长；`list()` 只读内存快照，不触发落盘 —— 前台点开弹窗不该写文件。
 */
import type {
  FetchHit,
  FetchLogView,
  FetchResult,
  FetchVisitor,
} from '../../shared/types';
import type { FetchLogRepository } from '../contracts';
import type { Logger } from '../logger';
import { JsonFile } from './json-file';
import { trimByTime } from './ring-log';

export interface FetchLogFile {
  version: 1;
  hits: FetchHit[];
  visitors: FetchVisitor[];
}

/** 弹窗里访客表最多展示这么多行（再多的聚合条目只体现在 `stats.visitors` 里）。 */
const VISITOR_VIEW_LIMIT = 200;
/** 单次查询的原始记录上限（API 层已经限到 500，这里再兜一层）。 */
const HIT_VIEW_LIMIT = 500;
const DAY_MS = 86_400_000;

const RESULTS: readonly FetchResult[] = ['ok', 'unchanged'];
const IP_SOURCES: readonly string[] = ['x-forwarded-for', 'cf-connecting-ip', 'x-real-ip', 'socket'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isResult(value: unknown): value is FetchResult {
  return typeof value === 'string' && (RESULTS as readonly string[]).includes(value);
}

/** 一条原始记录：字段缺一个就整条丢弃（宁可少一行，也不要半条记录让 UI 崩）。 */
function isFetchHit(value: unknown): value is FetchHit {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.profileId === 'string' &&
    isIsoDate(value.at) &&
    isResult(value.result) &&
    typeof value.ip === 'string' &&
    typeof value.ipSource === 'string' &&
    IP_SOURCES.includes(value.ipSource) &&
    typeof value.client === 'string' &&
    typeof value.browser === 'boolean' &&
    typeof value.withSession === 'boolean' &&
    typeof value.durationMs === 'number' &&
    typeof value.bytes === 'number' &&
    typeof value.tokenFp === 'string'
  );
}

/** 访客聚合行：`count`/`lastResult` 是 UI 直接读的字段，缺了同样整行丢弃。 */
function isFetchVisitor(value: unknown): value is FetchVisitor {
  if (!isRecord(value)) return false;
  return (
    typeof value.profileId === 'string' &&
    typeof value.ip === 'string' &&
    typeof value.client === 'string' &&
    typeof value.browser === 'boolean' &&
    isIsoDate(value.firstAt) &&
    isIsoDate(value.lastAt) &&
    typeof value.count === 'number' &&
    isResult(value.lastResult)
  );
}

/** 按 `at` 升序保留最新 `max` 条（老的先丢）。 */
export function trimHits(hits: readonly FetchHit[], max: number): FetchHit[] {
  return trimByTime(hits, max, (hit) => hit.at);
}

/** 按 `lastAt` 升序保留最新 `max` 条。 */
export function trimVisitors(visitors: readonly FetchVisitor[], max: number): FetchVisitor[] {
  return trimByTime(visitors, max, (visitor) => visitor.lastAt);
}

/** 解析 + 逐条校验 + 按当前上限裁剪；结构不对返回 `undefined`（交给 fallback 重建）。 */
export function parseFetchLogFile(
  raw: unknown,
  maxHits: number,
  maxVisitors: number,
): FetchLogFile | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.hits) || !Array.isArray(raw.visitors)) return undefined;
  return {
    version: 1,
    hits: trimHits(raw.hits.filter(isFetchHit), maxHits),
    visitors: trimVisitors(raw.visitors.filter(isFetchVisitor), maxVisitors),
  };
}

function visitorKey(profileId: string, ip: string, client: string, ua: string | undefined): string {
  return `${profileId}\u0000${ip}\u0000${client}\u0000${ua ?? ''}`;
}

/** 把一条新记录折进访客表：同键累加次数，其余字段以「最近一次」为准。 */
function mergeVisitor(visitors: readonly FetchVisitor[], hit: FetchHit): FetchVisitor[] {
  const key = visitorKey(hit.profileId, hit.ip, hit.client, hit.ua);
  const index = visitors.findIndex(
    (visitor) => visitorKey(visitor.profileId, visitor.ip, visitor.client, visitor.ua) === key,
  );
  if (index < 0) {
    const created: FetchVisitor = {
      profileId: hit.profileId,
      ip: hit.ip,
      client: hit.client,
      browser: hit.browser,
      ...(hit.ua ? { ua: hit.ua } : {}),
      ...(hit.acceptLanguage ? { acceptLanguage: hit.acceptLanguage } : {}),
      firstAt: hit.at,
      lastAt: hit.at,
      count: 1,
      lastResult: hit.result,
    };
    return [...visitors, created];
  }
  const merged: FetchVisitor[] = [...visitors];
  const current = visitors[index]!;
  merged[index] = {
    ...current,
    browser: hit.browser,
    // UA 取最近一次：客户端升级会换 UA，最后看到的才是当前在用的那个。
    ...(hit.ua ? { ua: hit.ua } : {}),
    ...(hit.acceptLanguage ? { acceptLanguage: hit.acceptLanguage } : {}),
    // 时钟回拨也不能让「最近」倒退。
    lastAt: hit.at > current.lastAt ? hit.at : current.lastAt,
    firstAt: hit.at < current.firstAt ? hit.at : current.firstAt,
    count: current.count + 1,
    lastResult: hit.result,
  };
  return merged;
}

export class FetchLogStore implements FetchLogRepository {
  constructor(
    private readonly file: JsonFile<FetchLogFile>,
    private readonly maxHits: number,
    private readonly maxVisitors: number,
  ) {}

  static create(opts: {
    filePath: string;
    logger: Logger;
    maxHits: number;
    maxVisitors: number;
  }): FetchLogStore {
    const file = new JsonFile<FetchLogFile>({
      filePath: opts.filePath,
      logger: opts.logger,
      parse: (raw) => parseFetchLogFile(raw, opts.maxHits, opts.maxVisitors),
      fallback: () => ({ version: 1, hits: [], visitors: [] }),
    });
    return new FetchLogStore(file, opts.maxHits, opts.maxVisitors);
  }

  init(): Promise<void> {
    return this.file.init();
  }

  async record(hit: FetchHit): Promise<void> {
    await this.file.update((current) => ({
      version: 1,
      hits: trimHits([...current.hits, hit], this.maxHits),
      visitors: trimVisitors(mergeVisitor(current.visitors, hit), this.maxVisitors),
    }));
  }

  /** 内存快照：按 profile 过滤、排序、算统计，全程不写盘。 */
  list(profileId: string, limit: number): FetchLogView {
    const data = this.file.snapshot();
    const hits = data.hits
      .filter((hit) => hit.profileId === profileId)
      .sort((left, right) => right.at.localeCompare(left.at));
    const visitors = data.visitors
      .filter((visitor) => visitor.profileId === profileId)
      .sort((left, right) => right.lastAt.localeCompare(left.lastAt));

    const clientCounts = new Map<string, number>();
    for (const hit of hits) clientCounts.set(hit.client, (clientCounts.get(hit.client) ?? 0) + 1);
    const clients = [...clientCounts]
      .map(([client, count]) => ({ client, count }))
      .sort((left, right) => right.count - left.count || left.client.localeCompare(right.client));

    const cutoff = Date.now() - DAY_MS;
    const lastAt = hits[0]?.at;
    const effectiveLimit = Math.max(0, Math.min(Math.trunc(limit), HIT_VIEW_LIMIT));

    return {
      profileId,
      stats: {
        total: hits.length,
        delivered: hits.filter((hit) => hit.result === 'ok').length,
        uniqueIps: new Set(hits.map((hit) => hit.ip)).size,
        visitors: visitors.length,
        last24h: hits.filter((hit) => Date.parse(hit.at) >= cutoff).length,
        ...(lastAt ? { lastAt } : {}),
        browserHits: hits.filter((hit) => hit.browser).length,
        clients,
      },
      visitors: visitors.slice(0, VISITOR_VIEW_LIMIT),
      hits: hits.slice(0, effectiveLimit),
    };
  }

  async clear(profileId: string): Promise<void> {
    await this.file.update((current) => ({
      version: 1,
      hits: current.hits.filter((hit) => hit.profileId !== profileId),
      visitors: current.visitors.filter((visitor) => visitor.profileId !== profileId),
    }));
  }
}
