/**
 * Custom rulesets — user-authored rule lists that live next to the synced catalog.
 *
 * 存储：`<dataDir>/custom-rulesets.json`，结构 `{ version: 1, items: [...] }`，通过
 * `store/json-file.ts` 的 `JsonFile` 写入（tmp + rename 原子写、串行队列、损坏文件自动备份）。
 * `catalog.init()` 时读入内存，之后每次增删改都整体重写该文件，所以重启、重新同步都不会丢。
 *
 * 条目是 **target-less** 的：`TYPE,value[,flag]`，也就是 mihomo rule-provider 的 `classical`
 * behavior 需要的形态。目标分组由引用它的应用组决定（provider 模式写 `RULE-SET,name,组`，
 * local/inline 模式内联成 `TYPE,value,组`），规则集本身永远不保存分组名。
 */
import { SUPPORTED_RULE_TYPES } from '../../shared/constants.js';
import type { RuleCategory, RuleKind, RulePayload, RuleSetMeta } from '../../shared/types.js';
import type { Logger } from '../logger.js';
import { JsonFile } from '../store/json-file.js';
import { RULE_CATEGORIES } from './manifest.js';
import { renderPayload } from './normalize.js';
import { sha256Hex } from './store.js';

export const CUSTOM_FILE_VERSION = 1;

/** 所有自定义 key 都以该前缀开头（`RuleSource` = `custom`）。 */
export const CUSTOM_KEY_PREFIX = 'custom/';

/** 自定义规则集的硬上限：它是一份「补丁列表」，不是上游大列表的镜像。 */
export const CUSTOM_LIMITS = {
  /** 最多 2000 行（去重后）。 */
  entries: 2000,
  /** 单行最多 200 字符。 */
  lineChars: 200,
  /** 整个规则集最多 128 KB。 */
  bytes: 128 * 1024,
  /** 名称最多 80 字符（与 manifest 的 `name` 上限一致）。 */
  nameChars: 80,
  /** slug 最长截断长度，避免 key 过长。 */
  slugChars: 48,
} as const;

/** 一行自定义规则：`TYPE,value[,flag]`。 */
export interface CustomRuleSet {
  /** `custom/<slug>`。 */
  key: string;
  name: string;
  category: RuleCategory;
  entries: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CustomRulesetsFile {
  version: 1;
  items: CustomRuleSet[];
}

/**
 * 自定义规则集的领域错误。`invalid` = 校验失败（HTTP 400），`not_found` = key 不存在
 * （HTTP 404）。目录层不直接依赖 HTTP，由路由层映射成 `HttpError`。
 */
export class CustomRuleSetError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'CustomRuleSetError';
  }
}

/* ------------------------------------------------------------------ */
/* key / 校验                                                          */
/* ------------------------------------------------------------------ */

export function isCustomKey(key: string): boolean {
  return key.startsWith(CUSTOM_KEY_PREFIX);
}

export function isRuleCategory(value: unknown): value is RuleCategory {
  return typeof value === 'string' && (RULE_CATEGORIES as readonly string[]).includes(value);
}

/** 名称：去空白后非空、不超过 80 字符。 */
export function validateCustomName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CustomRuleSetError('invalid', '规则集名称必须是字符串');
  }
  const name = raw.trim();
  if (name === '') throw new CustomRuleSetError('invalid', '规则集名称不能为空');
  if (name.length > CUSTOM_LIMITS.nameChars) {
    throw new CustomRuleSetError('invalid', `规则集名称最多 ${CUSTOM_LIMITS.nameChars} 个字符`);
  }
  return name;
}

/** 分类：缺省为 `other`，未知分类直接拒绝（避免 UI 里出现空分类）。 */
export function validateCustomCategory(raw: unknown): RuleCategory {
  if (raw === undefined) return 'other';
  if (!isRuleCategory(raw)) {
    throw new CustomRuleSetError('invalid', `未知规则分类: ${String(raw)}`);
  }
  return raw;
}

/** `domain` 类条目（mihomo provider `domain` behavior 覆盖的类型）。 */
const DOMAIN_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-WILDCARD',
  'DOMAIN-KEYWORD',
  'DOMAIN-REGEX',
  'GEOSITE',
]);

/** `ipcidr` 类条目：只有这些类型才会被 `includeIp` / `dropIp` 过滤。 */
const IP_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'IP-CIDR',
  'IP-CIDR6',
  'IP-SUFFIX',
  'IP-ASN',
  'GEOIP',
  'SRC-IP-CIDR',
  'SRC-IP-SUFFIX',
]);

/** 域名取值统一小写（mihomo 用主机名小写匹配，和 `normalize.ts` 保持一致）。 */
const LOWERCASE_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-WILDCARD',
  'DOMAIN-KEYWORD',
]);

/** 允许的尾部 flag（`no-resolve` 只对 IP 类有意义，其余类型原样保留）。 */
const KNOWN_FLAGS: ReadonlySet<string> = new Set(['no-resolve', 'src']);

/** 校验失败时抛哪种错误由调用方决定（自定义规则集 / 人工条目各有自己的错误类型）。 */
export type RuleEntryErrorFactory = (message: string) => Error;

/**
 * 校验并规范化用户输入的条目。**自定义规则集与规则集人工条目共用这一套规则**。
 *
 * 规则：去空行 / `#` 注释行 → 每行 `TYPE,value[,flag]` → `TYPE` 必须在
 * `SUPPORTED_RULE_TYPES` 里 → 不允许写目标分组（第三段只能是 flag）→ 保序去重。
 * 任何失败都调用 `fail(<中文消息>)`，由调用方决定抛哪个错误子类。
 *
 * `subject` 只影响两条消息里的主语（「自定义规则集」/「人工条目」），校验逻辑完全相同。
 */
export function normalizeRuleEntries(
  input: unknown,
  fail: RuleEntryErrorFactory,
  subject = '自定义规则集',
): string[] {
  if (!Array.isArray(input)) {
    throw fail('规则条目必须是字符串数组');
  }
  const entries: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;

  for (let index = 0; index < input.length; index += 1) {
    const raw: unknown = input[index];
    if (typeof raw !== 'string') {
      throw fail(`第 ${index + 1} 条规则必须是字符串`);
    }
    const line = raw.trim();
    // 空行和注释行直接丢掉：用户可以把带注释的列表整段粘进来。
    if (line === '' || line.startsWith('#')) continue;
    if (line.length > CUSTOM_LIMITS.lineChars) {
      throw fail(`第 ${index + 1} 行超长：单行最多 ${CUSTOM_LIMITS.lineChars} 个字符`);
    }

    const parts = line.split(',').map((part) => part.trim());
    const type = (parts[0] ?? '').toUpperCase();
    const value = parts[1] ?? '';
    if (value === '') {
      throw fail(`第 ${index + 1} 行格式无效：应为 TYPE,value[,flag]，缺少取值`);
    }
    if (!SUPPORTED_RULE_TYPES.has(type)) {
      throw fail(`第 ${index + 1} 行规则类型不支持：${type === '' ? '(空)' : type}`);
    }
    if (type === 'MATCH') {
      throw fail(`第 ${index + 1} 行不能使用 MATCH：${subject}只包含可命中的规则行`);
    }
    if (parts.length > 3) {
      throw fail(`第 ${index + 1} 行多余逗号：只支持 TYPE,value[,flag]，规则集不能写目标分组`);
    }
    const flag = (parts[2] ?? '').toLowerCase();
    if (flag !== '' && !KNOWN_FLAGS.has(flag)) {
      throw fail(`第 ${index + 1} 行第三段只能是 no-resolve / src：${subject}只保存不带目标分组的条目`);
    }

    const normalizedValue = LOWERCASE_ENTRY_TYPES.has(type) ? value.toLowerCase() : value;
    const entry = flag === '' ? `${type},${normalizedValue}` : `${type},${normalizedValue},${flag}`;
    // 保序去重：重复行保留第一次出现的位置。
    if (seen.has(entry)) continue;
    seen.add(entry);

    bytes += Buffer.byteLength(entry, 'utf8') + 1; // + 换行
    if (bytes > CUSTOM_LIMITS.bytes) {
      throw fail(`规则集总大小超过 ${Math.round(CUSTOM_LIMITS.bytes / 1024)} KB，请拆分或精简`);
    }
    if (entries.length >= CUSTOM_LIMITS.entries) {
      throw fail(`规则条目最多 ${CUSTOM_LIMITS.entries} 行`);
    }
    entries.push(entry);
  }

  if (entries.length === 0) {
    throw fail('规则条目不能为空（至少需要一行有效规则）');
  }
  return entries;
}

/** `normalizeRuleEntries` 的自定义规则集入口：错误类型固定为 `CustomRuleSetError`。 */
export function normalizeCustomEntries(input: unknown): string[] {
  return normalizeRuleEntries(input, (message) => new CustomRuleSetError('invalid', message));
}

/* ------------------------------------------------------------------ */
/* 元数据推导                                                          */
/* ------------------------------------------------------------------ */

/**
 * 按条目推导 `kind`（纯信息性）。
 *
 * 全是域名类（DOMAIN* / GEOSITE）→ `domain`；全是 IP 类（IP-CIDR* / IP-ASN / GEOIP）→
 * `ipcidr`（渲染器据此套用 `includeIp` / `dropIp` 策略）；混合 → `classical`。
 */
export function deriveCustomKind(entries: readonly string[]): RuleKind {
  if (entries.length === 0) return 'classical';
  let domainOnly = true;
  let ipOnly = true;
  for (const entry of entries) {
    const type = (entry.split(',')[0] ?? '').toUpperCase();
    if (!DOMAIN_ENTRY_TYPES.has(type)) domainOnly = false;
    if (!IP_ENTRY_TYPES.has(type)) ipOnly = false;
  }
  if (domainOnly) return 'domain';
  if (ipOnly) return 'ipcidr';
  return 'classical';
}

/** 规则集正文（`payload:` YAML），provider 模式与 preview 都读它。 */
export function customRuleSetBody(item: CustomRuleSet): string {
  return renderPayload(item.entries);
}

/** 直接把存储行变成 `RulePayload`：自定义规则集没有磁盘快照，永远即时计算。 */
export function customRuleSetPayload(item: CustomRuleSet): RulePayload {
  const body = customRuleSetBody(item);
  return {
    key: item.key,
    delivery: 'yaml-classical',
    body,
    binary: false,
    entryCount: item.entries.length,
    sha: sha256Hex(body),
    bytes: Buffer.byteLength(body, 'utf8'),
    fetchedAt: item.updatedAt,
  };
}

/**
 * 推导 `RuleSetMeta`。
 *
 * **`behavior` 为什么固定是 `classical`（不是 `domain`）**：自定义规则集的 payload 保存的
 * 是完整的规则行（`DOMAIN-SUFFIX,x.ai`），不是裸域名。mihomo 在 `behavior: domain` 下会把
 * 每一行整体当成域名去匹配，规则会静默失效；只有 `classical` 才按 `TYPE,value` 解析。
 * 因此 `delivery`/`behavior` 恒为 `yaml-classical`/`classical`，与 manifest 里
 * “`yaml-classical` ⇒ `classical`” 的规则一致；`kind` 只用于 UI 徽标和纯 IP 列表过滤。
 *
 * 其余字段实时计算：`entryCount`/`bytes`/`sha` 来自当前正文，`fetchedAt` = `updatedAt`，
 * `upstreamPath` 为空（没有上游），`mrsBytes` 永远没有（`mrsPayload()` 返回 `undefined`）。
 */
export function customRuleSetMeta(item: CustomRuleSet): RuleSetMeta {
  const payload = customRuleSetPayload(item);
  return {
    key: item.key,
    name: item.name,
    source: 'custom',
    category: item.category,
    upstreamPath: '',
    delivery: 'yaml-classical',
    behavior: 'classical',
    kind: deriveCustomKind(item.entries),
    entryCount: payload.entryCount,
    bytes: payload.bytes,
    sha: payload.sha,
    fetchedAt: item.updatedAt,
  };
}

/* ------------------------------------------------------------------ */
/* 持久化                                                              */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredItem(value: unknown): value is CustomRuleSet {
  if (!isRecord(value)) return false;
  return (
    typeof value.key === 'string' &&
    value.key.startsWith(CUSTOM_KEY_PREFIX) &&
    value.key.length > CUSTOM_KEY_PREFIX.length &&
    typeof value.name === 'string' &&
    value.name.trim() !== '' &&
    isRuleCategory(value.category) &&
    Array.isArray(value.entries) &&
    value.entries.every((entry) => typeof entry === 'string') &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string'
  );
}

/** 容错解析：不是对象 / 没有 items 视为不可用；坏行单独丢弃而不是整份文件报废。 */
export function parseCustomRulesetsFile(raw: unknown): CustomRulesetsFile | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return undefined;
  const items: CustomRuleSet[] = [];
  for (const item of raw.items) {
    if (!isStoredItem(item)) continue;
    items.push({
      key: item.key,
      name: item.name,
      category: item.category,
      entries: [...item.entries],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
  }
  return { version: CUSTOM_FILE_VERSION, items };
}

/** 自定义规则集的 JSON 文件仓库（原子写 + 串行队列由 `JsonFile` 提供）。 */
export class CustomRuleSetStore {
  private constructor(private readonly file: JsonFile<CustomRulesetsFile>) {}

  static create(opts: { filePath: string; logger: Logger }): CustomRuleSetStore {
    const file = new JsonFile<CustomRulesetsFile>({
      filePath: opts.filePath,
      logger: opts.logger,
      parse: parseCustomRulesetsFile,
      fallback: () => ({ version: CUSTOM_FILE_VERSION, items: [] }),
    });
    return new CustomRuleSetStore(file);
  }

  init(): Promise<void> {
    return this.file.init();
  }

  all(): CustomRuleSet[] {
    return [...this.file.snapshot().items];
  }

  get(key: string): CustomRuleSet | undefined {
    return this.file.snapshot().items.find((item) => item.key === key);
  }

  async put(item: CustomRuleSet): Promise<void> {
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
