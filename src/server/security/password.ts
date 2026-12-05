/**
 * 面板口令摘要（scrypt，Node 内置 crypto，无第三方依赖）。
 *
 * 设计要点：
 *   - 盐 16 字节随机、派生密钥 64 字节，参数（N/r/p/keylen）**随摘要一起存**，
 *     将来调档可以直接迁移，不需要用户改口令；
 *   - `hashPassword` 用当前默认档（N=16384, r=8, p=1）；`verifyPasswordHash` 一律按
 *     存储里的参数重算，所以老摘要永远能验；
 *   - 校验对「存储数据被手改 / 参数离谱」的场景只返回 `false`，绝不抛异常：安全文件
 *     坏掉时应当退化成「口令不对」，而不是让服务起不来（应急重置见
 *     `src/server/cli/reset-security.ts`）。
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** 口令摘要的落盘形状（`security.json` 里的 `password` / `basicAuth.hash`）。 */
export interface PasswordHash {
  algo: 'scrypt';
  /** base64 的 16 字节随机盐 */
  salt: string;
  /** base64 的 64 字节派生密钥 */
  hash: string;
  n: number;
  r: number;
  p: number;
  keylen: number;
}

/** 当前默认参数档：scrypt 的 Node 默认值，约 16 MiB 内存 / 几十毫秒。 */
const DEFAULT_PARAMS = { n: 16384, r: 8, p: 1, keylen: 64 } as const;

/** 盐长度（字节）。 */
const SALT_BYTES = 16;

/**
 * 解析存储摘要时的硬上限。scrypt 的内存开销约 `128 * N * r` 字节：
 * 这几条上限合起来保证恶意/损坏的摘要最多吃掉 64 MiB、几十毫秒，挡得住
 * 「把 security.json 改成 N=2^30 让登录把 CPU 与内存拖死」。
 */
const PARAM_LIMITS = {
  maxN: 1 << 18,
  maxR: 32,
  maxP: 16,
  minKeylen: 16,
  maxKeylen: 128,
  maxMemBytes: 64 * 1024 * 1024,
} as const;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** base64 解码；形状不像 base64 时返回 undefined（`Buffer.from` 本身太宽容）。 */
function decodeBase64(value: string): Buffer | undefined {
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) return undefined;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length > 0 ? decoded : undefined;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** N 必须是 2 的幂（scrypt 的硬要求），否则底层会直接抛错。 */
function isPowerOfTwo(value: number): boolean {
  return value >= 2 && (value & (value - 1)) === 0;
}

/**
 * 参数是否在可接受范围内。超限一律视为无效摘要（返回 false），
 * 不做截断/降级重算 —— 参数被改过就说明摘要不可信。
 */
function paramsAcceptable(input: {
  n: number;
  r: number;
  p: number;
  keylen: number;
}): boolean {
  const { n, r, p, keylen } = input;
  if (!isPositiveInt(n) || !isPowerOfTwo(n) || n > PARAM_LIMITS.maxN) return false;
  if (!isPositiveInt(r) || r > PARAM_LIMITS.maxR) return false;
  if (!isPositiveInt(p) || p > PARAM_LIMITS.maxP) return false;
  if (!isPositiveInt(keylen)) return false;
  if (keylen < PARAM_LIMITS.minKeylen || keylen > PARAM_LIMITS.maxKeylen) return false;
  // 128 * N * r 是 scrypt 的近似内存占用（RFC 7914 §2）。
  return 128 * n * r <= PARAM_LIMITS.maxMemBytes;
}

/**
 * 校验一个任意值是否是结构完整的口令摘要。用于解析 `security.json`：
 * 结构不对就当「没设置过口令」，回落到环境变量口令，而不是把文件判死。
 */
export function parsePasswordHash(value: unknown): PasswordHash | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record.algo !== 'scrypt') return undefined;
  if (typeof record.salt !== 'string' || typeof record.hash !== 'string') return undefined;
  const salt = decodeBase64(record.salt);
  if (!salt || salt.length < SALT_BYTES) return undefined;
  const { n, r, p, keylen } = record;
  if (!isPositiveInt(n) || !isPositiveInt(r) || !isPositiveInt(p) || !isPositiveInt(keylen)) {
    return undefined;
  }
  if (!paramsAcceptable({ n, r, p, keylen })) return undefined;
  const hash = decodeBase64(record.hash);
  if (!hash || hash.length !== keylen) return undefined;
  return { algo: 'scrypt', salt: record.salt, hash: record.hash, n, r, p, keylen };
}

/** 用默认安全档计算口令摘要（随机盐，同一口令两次结果不同）。 */
export function hashPassword(password: string): PasswordHash {
  const salt = randomBytes(SALT_BYTES);
  const { n, r, p, keylen } = DEFAULT_PARAMS;
  const hash = scryptSync(password, salt, keylen, {
    N: n,
    r,
    p,
    // 显式给 maxmem：默认 32 MiB 只够刚好装下 16 MiB 的工作区，参数一旦上调就会被拒。
    maxmem: PARAM_LIMITS.maxMemBytes,
  });
  return {
    algo: 'scrypt',
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
    n,
    r,
    p,
    keylen,
  };
}

/** 常量时间比较两段字节。长度不同直接返回 false（长度本身不是秘密）。 */
function constantTimeEquals(left: Buffer, right: Buffer): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * 按存储里的参数重算并做常量时间比较。
 * 任何结构/参数问题（含摘要被篡改）都返回 `false`，不抛异常。
 */
export function verifyPasswordHash(password: string, stored: PasswordHash): boolean {
  const parsed = parsePasswordHash(stored);
  if (!parsed) return false;
  const salt = decodeBase64(parsed.salt);
  const expected = decodeBase64(parsed.hash);
  if (!salt || !expected) return false;
  let actual: Buffer;
  try {
    actual = scryptSync(password, salt, parsed.keylen, {
      N: parsed.n,
      r: parsed.r,
      p: parsed.p,
      maxmem: PARAM_LIMITS.maxMemBytes,
    });
  } catch {
    // 理论不可达（参数已过 paramsAcceptable），兜底也不抛。
    return false;
  }
  return constantTimeEquals(actual, expected);
}
