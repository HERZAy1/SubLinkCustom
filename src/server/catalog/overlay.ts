/**
 * Rule-set overlays — 用户给「上游同步的规则集」追加的人工条目。
 *
 * 存储：`<dataDir>/ruleset-overlays.json`，结构 `{ version: 1, items: [...] }`，通过
 * `store/json-file.ts` 的 `JsonFile` 写入（tmp + rename 原子写、串行队列、损坏文件自动备份）。
 * `catalog.init()` 时读入内存，之后每次增删改整体重写该文件，所以重启不会丢。
 *
 * **上游同步不碰这个文件**：`sync.ts` 只认 manifest 与 `rules/`，人工条目因此不会被同步覆盖。
 *
 * 条目形态与自定义规则集完全一致：`TYPE,value[,flag]`（target-less），校验规则直接复用
 * `normalizeRuleEntries`（见 `custom.ts`）——同一个类型白名单、同一个 2000 行 / 200 字符 /
 * 128 KB 上限、同样去空行注释并保序去重。overlay 只做「增加」：不能禁用或改写上游条目。
 */
import type { RuleDelivery, RuleSetOverlayView } from '../../shared/types.js';
import type { Logger } from '../logger.js';
import { JsonFile } from '../store/json-file.js';
import { normalizeRuleEntries } from './custom.js';

export const OVERLAY_FILE_VERSION = 1;

/** 一条规则集的人工条目记录。 */
export interface RuleSetOverlay {
  /** manifest 里已存在的规则集 key（`custom/*` 不允许）。 */
  key: string;
  /** 规范化后的 `TYPE,value[,flag]` 行，顺序即插入顺序。 */
  entries: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RuleSetOverlaysFile {
  version: 1;
  items: RuleSetOverlay[];
}

/**
 * 人工条目的领域错误。`invalid` = 校验失败 / 不允许写（HTTP 400），`not_found` = key
 * 不存在（HTTP 404）。目录层不依赖 HTTP，由路由层映射成 `HttpError`。
 */
export class OverlayError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'OverlayError';
  }
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

/**
 * 校验并规范化人工条目。与自定义规则集共用 `normalizeRuleEntries` 的全部限制，
 * 只是错误类型和消息主语换成了「人工条目」。
 */
export function normalizeOverlayEntries(input: unknown): string[] {
  return normalizeRuleEntries(
    input,
    (message) => new OverlayError('invalid', message),
    '人工条目',
  );
}

/* ------------------------------------------------------------------ */
/* 与上游快照合并                                                      */
/* ------------------------------------------------------------------ */

/**
 * 把一条「存储形态」的上游条目翻译成 target-less 的完整规则行（`TYPE,value[,flag]`）。
 *
 * 只有 `yaml-classical` 的上游正文本身就是完整规则行；`yaml-domain` / `yaml-ipcidr` 存的是
 * 裸取值，必须按 mihomo 的语义补齐类型，否则和人工条目混在同一个 `classical` 载荷里会互相
 * 破坏（`behavior: domain` 会把 `DOMAIN-SUFFIX,x.ai` 当成一个域名去匹配）。
 *
 * 域名映射与 `render/profile.ts` 的内联展开保持一致：`+.a.com` → 后缀、`*.a.com` → 通配、
 * `a.com` → 精确、裸标签（`google`）→ 后缀。IP 列表一律补 `no-resolve`（避免客户端为每条
 * 规则做一次 DNS 查询）。
 */
export function payloadEntryToRuleLine(delivery: RuleDelivery, entry: string): string | undefined {
  const value = entry.trim();
  if (value === '' || value.startsWith('#')) return undefined;
  if (delivery === 'yaml-classical') return value.includes(',') ? value : undefined;
  if (delivery === 'yaml-ipcidr') {
    const type = value.includes(':') ? 'IP-CIDR6' : 'IP-CIDR';
    return `${type},${value},no-resolve`;
  }
  if (delivery === 'yaml-domain') {
    if (value.startsWith('+.')) return `DOMAIN-SUFFIX,${value.slice(2)}`;
    if (value.startsWith('*.')) return `DOMAIN-WILDCARD,${value}`;
    if (value.startsWith('.')) return `DOMAIN-SUFFIX,${value.slice(1)}`;
    return value.includes('.') ? `DOMAIN,${value}` : `DOMAIN-SUFFIX,${value}`;
  }
  // `mrs` 是二进制，没有可合并的条目（调用方根本不会走到这里）。
  return undefined;
}

/**
 * 合并「上游快照条目 + 人工条目」：人工条目追加在末尾，按**精确行**去重。
 *
 * 上游条目按 `delivery` 统一翻译成完整规则行，所以合并结果必须当作 `yaml-classical`
 * 载荷交付（`behavior: classical`）。
 */
export function mergePayloadEntries(
  delivery: RuleDelivery,
  upstream: readonly string[],
  overlay: readonly string[],
): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  const push = (line: string | undefined): void => {
    if (!line || seen.has(line)) return;
    seen.add(line);
    merged.push(line);
  };
  for (const entry of upstream) push(payloadEntryToRuleLine(delivery, entry));
  for (const entry of overlay) push(entry);
  return merged;
}

/* ------------------------------------------------------------------ */
/* 持久化                                                              */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredItem(value: unknown): value is RuleSetOverlay {
  if (!isRecord(value)) return false;
  return (
    typeof value.key === 'string' &&
    value.key !== '' &&
    Array.isArray(value.entries) &&
    value.entries.every((entry) => typeof entry === 'string') &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

/** 容错解析：不是对象 / 没有 items 视为不可用；坏行单独丢弃而不是整份文件报废。 */
export function parseOverlaysFile(raw: unknown): RuleSetOverlaysFile | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return undefined;
  const items: RuleSetOverlay[] = [];
  const seen = new Set<string>();
  for (const item of raw.items) {
    if (!isStoredItem(item) || seen.has(item.key)) continue;
    seen.add(item.key);
    items.push({
      key: item.key,
      entries: [...item.entries],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
  }
  return { version: OVERLAY_FILE_VERSION, items };
}

/** 人工条目的 JSON 文件仓库（原子写 + 串行队列由 `JsonFile` 提供）。 */
export class OverlayStore {
  private constructor(private readonly file: JsonFile<RuleSetOverlaysFile>) {}

  static create(opts: { filePath: string; logger: Logger }): OverlayStore {
    const file = new JsonFile<RuleSetOverlaysFile>({
      filePath: opts.filePath,
      logger: opts.logger,
      parse: parseOverlaysFile,
      fallback: () => ({ version: OVERLAY_FILE_VERSION, items: [] }),
    });
    return new OverlayStore(file);
  }

  init(): Promise<void> {
    return this.file.init();
  }

  all(): RuleSetOverlay[] {
    return [...this.file.snapshot().items];
  }

  get(key: string): RuleSetOverlay | undefined {
    return this.file.snapshot().items.find((item) => item.key === key);
  }

  async put(item: RuleSetOverlay): Promise<void> {
    await this.file.update((current) => {
      const index = current.items.findIndex((row) => row.key === item.key);
      const items = [...current.items];
      if (index >= 0) items[index] = item;
      else items.push(item);
      return { ...current, items };
    });
  }

  async remove(key: string): Promise<void> {
    await this.file.update((current) => ({
      ...current,
      items: current.items.filter((row) => row.key !== key),
    }));
  }
}

/** 只读视图：`GET /api/catalog/:key/overlay` 的响应体。 */
export function overlayView(key: string, item: RuleSetOverlay | undefined): RuleSetOverlayView {
  if (!item || item.entries.length === 0) return { key, entries: [] };
  return { key, entries: [...item.entries], updatedAt: item.updatedAt };
}
