/**
 * 「登录记录」仓库（`<dataDir>/login-log.json`）：每次**成功**登录追加一条原始记录，
 * 并同步合并一条长期保留的访客聚合（ip + client + platform）。
 *
 * 与「获取记录」同一套写法：两张表都按容量上限裁剪（`LOGIN_LOG_MAX` /
 * `LOGIN_LOG_VISITORS_MAX`），`list()` 只读内存快照、不触发落盘 —— 打开设置页看记录
 * 不该写文件。
 */
import { LOGIN_MODES } from '../../shared/security';
import type {
  LoginHit,
  LoginLogView,
  LoginModeKey,
  LoginVisitor,
} from '../../shared/types';
import type { LoginLogRepository } from '../contracts';
import type { Logger } from '../logger';
import { JsonFile } from './json-file';
import { trimByTime } from './ring-log';

export interface LoginLogFile {
  version: 1;
  hits: LoginHit[];
  visitors: LoginVisitor[];
}

/** 设置页访客表最多展示这么多行（再多的聚合条目只体现在 `stats.visitors` 里）。 */
const VISITOR_VIEW_LIMIT = 200;
/** 单次查询的原始记录上限（API 层已经限到 500，这里再兜一层）。 */
const HIT_VIEW_LIMIT = 500;
const DAY_MS = 86_400_000;

const IP_SOURCES: readonly string[] = ['x-forwarded-for', 'cf-connecting-ip', 'x-real-ip', 'socket'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isModeKey(value: unknown): value is LoginModeKey {
  return typeof value === 'string' && (LOGIN_MODES as readonly string[]).includes(value);
}

/**
 * 一条登录记录：字段缺一个就整条丢弃（宁可少一行，也不要半条记录让 UI 崩）。
 * 可选字段不校验 —— 老版本写下的行照样能读回来。
 */
function isLoginHit(value: unknown): value is LoginHit {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    isIsoDate(value.at) &&
    isModeKey(value.mode) &&
    typeof value.ip === 'string' &&
    typeof value.ipSource === 'string' &&
    IP_SOURCES.includes(value.ipSource) &&
    typeof value.client === 'string' &&
    typeof value.basicAuthUsed === 'boolean' &&
    typeof value.sessionFp === 'string'
  );
}

/** 访客聚合行：`count`/`lastAt` 是 UI 直接读的字段，缺了同样整行丢弃。 */
function isLoginVisitor(value: unknown): value is LoginVisitor {
  if (!isRecord(value)) return false;
  return (
    typeof value.ip === 'string' &&
    typeof value.client === 'string' &&
    isIsoDate(value.firstAt) &&
    isIsoDate(value.lastAt) &&
    typeof value.count === 'number'
  );
}

/** 按 `at` 升序保留最新 `max` 条（老的先丢）。 */
export function trimLoginHits(hits: readonly LoginHit[], max: number): LoginHit[] {
  return trimByTime(hits, max, (hit) => hit.at);
}

/** 按 `lastAt` 升序保留最新 `max` 条。 */
export function trimLoginVisitors(visitors: readonly LoginVisitor[], max: number): LoginVisitor[] {
  return trimByTime(visitors, max, (visitor) => visitor.lastAt);
}

/** 解析 + 逐条校验 + 按当前上限裁剪；结构不对返回 `undefined`（交给 fallback 重建）。 */
export function parseLoginLogFile(
  raw: unknown,
  maxHits: number,
  maxVisitors: number,
): LoginLogFile | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.hits) || !Array.isArray(raw.visitors)) return undefined;
  return {
    version: 1,
    hits: trimLoginHits(raw.hits.filter(isLoginHit), maxHits),
    visitors: trimLoginVisitors(raw.visitors.filter(isLoginVisitor), maxVisitors),
  };
}

/** 聚合键：`ip + client + platform`（同一台机器换浏览器 / 换系统会各算一位访客）。 */
function visitorKey(ip: string, client: string, platform: string | undefined): string {
  return `${ip}\u0000${client}\u0000${platform ?? ''}`;
}

/** 把一条新记录折进访客表：同键累加次数，其余字段以「最近一次」为准。 */
function mergeVisitor(visitors: readonly LoginVisitor[], hit: LoginHit): LoginVisitor[] {
  const key = visitorKey(hit.ip, hit.client, hit.platform);
  const index = visitors.findIndex(
    (visitor) => visitorKey(visitor.ip, visitor.client, visitor.platform) === key,
  );
  if (index < 0) {
    const created: LoginVisitor = {
      ip: hit.ip,
      client: hit.client,
      ...(hit.platform ? { platform: hit.platform } : {}),
      ...(hit.ua ? { ua: hit.ua } : {}),
      firstAt: hit.at,
      lastAt: hit.at,
      count: 1,
    };
    return [...visitors, created];
  }
  const merged: LoginVisitor[] = [...visitors];
  const current = visitors[index]!;
  merged[index] = {
    ...current,
    // UA 取最近一次：浏览器升级会换 UA，最后看到的才是当前在用的那个。
    ...(hit.ua ? { ua: hit.ua } : {}),
    // 时钟回拨也不能让「最近」倒退。
    lastAt: hit.at > current.lastAt ? hit.at : current.lastAt,
    firstAt: hit.at < current.firstAt ? hit.at : current.firstAt,
    count: current.count + 1,
  };
  return merged;
}

export class LoginLogStore implements LoginLogRepository {
  constructor(
    private readonly file: JsonFile<LoginLogFile>,
    private readonly maxHits: number,
    private readonly maxVisitors: number,
  ) {}

  static create(opts: {
    filePath: string;
    logger: Logger;
    maxHits: number;
    maxVisitors: number;
  }): LoginLogStore {
    const file = new JsonFile<LoginLogFile>({
      filePath: opts.filePath,
      logger: opts.logger,
      parse: (raw) => parseLoginLogFile(raw, opts.maxHits, opts.maxVisitors),
      fallback: () => ({ version: 1, hits: [], visitors: [] }),
    });
    return new LoginLogStore(file, opts.maxHits, opts.maxVisitors);
  }

  init(): Promise<void> {
    return this.file.init();
  }

  async record(hit: LoginHit): Promise<void> {
    await this.file.update((current) => ({
      version: 1,
      hits: trimLoginHits([...current.hits, hit], this.maxHits),
      visitors: trimLoginVisitors(mergeVisitor(current.visitors, hit), this.maxVisitors),
    }));
  }

  /** 内存快照：排序、算统计，全程不写盘。 */
  list(limit: number, currentSessionFp?: string): LoginLogView {
    const data = this.file.snapshot();
    const hits = [...data.hits].sort((left, right) => right.at.localeCompare(left.at));
    const visitors = [...data.visitors].sort((left, right) => right.lastAt.localeCompare(left.lastAt));

    const modeCounts = new Map<LoginModeKey, number>();
    for (const hit of hits) modeCounts.set(hit.mode, (modeCounts.get(hit.mode) ?? 0) + 1);
    const modes = [...modeCounts]
      .map(([mode, count]) => ({ mode, count }))
      // 次数相同时按「登录方式」的固定顺序，免得同一份数据每次渲染顺序都不同。
      .sort(
        (left, right) =>
          right.count - left.count || LOGIN_MODES.indexOf(left.mode) - LOGIN_MODES.indexOf(right.mode),
      );

    const platformCounts = new Map<string, number>();
    for (const hit of hits) {
      if (hit.platform === undefined) continue;
      platformCounts.set(hit.platform, (platformCounts.get(hit.platform) ?? 0) + 1);
    }
    const platforms = [...platformCounts]
      .map(([platform, count]) => ({ platform, count }))
      .sort((left, right) => right.count - left.count || left.platform.localeCompare(right.platform));

    const cutoff = Date.now() - DAY_MS;
    const lastAt = hits[0]?.at;
    const effectiveLimit = Math.max(0, Math.min(Math.trunc(limit), HIT_VIEW_LIMIT));

    return {
      stats: {
        total: hits.length,
        uniqueIps: new Set(hits.map((hit) => hit.ip)).size,
        visitors: visitors.length,
        last24h: hits.filter((hit) => Date.parse(hit.at) >= cutoff).length,
        ...(lastAt ? { lastAt } : {}),
        modes,
        platforms,
      },
      visitors: visitors.slice(0, VISITOR_VIEW_LIMIT),
      hits: hits.slice(0, effectiveLimit),
      ...(currentSessionFp ? { currentSessionFp } : {}),
    };
  }

  async clear(): Promise<void> {
    await this.file.update(() => ({ version: 1, hits: [], visitors: [] }));
  }
}
