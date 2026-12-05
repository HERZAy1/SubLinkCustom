/**
 * RFC 6238（TOTP）/ RFC 4226（HOTP）标准实现，零依赖。
 *
 * 只做「服务端校验 + 生成密钥 + 出 otpauth 链接」三件事：
 *   - Base32 编解码自己写（RFC 4648）：验证器 App 导出的密钥常带空格或 `-`、
 *     大小写混排，解析时必须容忍，输出一律规范化成大写无填充；
 *   - 摘要固定 SHA1、6 位、30 秒 —— 与 Google Authenticator / Aegis / 1Password
 *     的默认参数一致（见 {@link TOTP_DEFAULTS}）；
 *   - 校验容忍 ±1 个时间片（客户端时钟漂移），比较走 `timingSafeEqual`，
 *     所有候选都真算一遍，不因提前命中而短路。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { TOTP_DEFAULTS } from '../../shared/security';

/** Base32 字母表（RFC 4648 §6，无填充）。 */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 每个 Base32 字符携带的比特数。 */
const BITS_PER_CHAR = 5;

/** 6 位动态码的取模基数。 */
const CODE_MODULUS = 10 ** TOTP_DEFAULTS.digits;

/** 默认 issuer（写进 otpauth 链接与 `security.json` 无关，只影响验证器显示名）。 */
const DEFAULT_ISSUER = 'SubLinkCustom';

/** 6 位纯数字：动态码的格式校验（先校验再算，省掉无谓的 HMAC）。 */
const CODE_PATTERN = /^\d{6}$/;

/** Base32 编码（大写、无填充）。 */
export function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= BITS_PER_CHAR) {
      bits -= BITS_PER_CHAR;
      output += BASE32_ALPHABET[(value >>> bits) & 0x1f];
    }
    // 只保留还没消费的低位，避免 32 位溢出（value 只在小窗口内有意义）。
    value &= (1 << bits) - 1;
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (BITS_PER_CHAR - bits)) & 0x1f];
  return output;
}

/**
 * Base32 解码：大小写不敏感，忽略空格、制表符、换行、`-` 与结尾的 `=`。
 * 含字母表之外的字符时抛错（调用方按「密钥不可用」处理）。
 */
export function decodeBase32(input: string): Buffer {
  const normalized = input.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (normalized.length === 0) throw new Error('invalid_base32: 密钥为空');
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('invalid_base32: 密钥包含非 Base32 字符');
    value = (value << BITS_PER_CHAR) | index;
    bits += BITS_PER_CHAR;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
    value &= (1 << bits) - 1;
  }
  // 末尾不足 8 位的残余是填充位，直接丢弃（RFC 4648 允许验证器这样导出）。
  if (bytes.length === 0) throw new Error('invalid_base32: 密钥长度不足');
  return Buffer.from(bytes);
}

/**
 * 规范化的 Base32 文本：去空白/`-`、转大写、去填充。
 * 用于 otpauth 链接（验证器对大小写与空格并不一致地宽容）。
 */
export function normalizeBase32(input: string): string {
  return input.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
}

/** 生成验证器密钥：20 字节随机（160 bit）→ 32 个 Base32 字符。 */
export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(TOTP_DEFAULTS.secretBytes));
}

/** 当前时刻落在第几个时间片（T0 = Unix epoch，步长 30 秒）。 */
function timeStep(atMs: number): number {
  if (!Number.isFinite(atMs) || atMs < 0) throw new Error('totp_code_failed: 时间戳无效');
  return Math.floor(atMs / 1000 / TOTP_DEFAULTS.periodSeconds);
}

/**
 * HOTP 动态码（RFC 4226 §5.3 的动态截断）。
 * `counter` 用 BigInt 写入 8 字节大端，避免 2^32 以上的计数器被截断。
 */
function hotpCode(key: Buffer, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter), 0);
  const mac = createHmac(TOTP_DEFAULTS.algorithm.toLowerCase(), key).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) |
    (mac[offset + 1]! << 16) |
    (mac[offset + 2]! << 8) |
    mac[offset + 3]!;
  return (binary % CODE_MODULUS).toString().padStart(TOTP_DEFAULTS.digits, '0');
}

/**
 * 计算某个时刻的 6 位动态码。
 * 密钥不合法时抛错（这是调用方的编程错误，不是用户输入错误）。
 */
export function totpCode(secret: string, atMs: number = Date.now()): string {
  return hotpCode(decodeBase32(secret), timeStep(atMs));
}

/** 常量时间比较两个字符串（UTF-8 字节比较；长度不同立即 false）。 */
function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 校验动态码：容忍前后各 `TOTP_DEFAULTS.windowSteps`（=1）个时间片。
 * 格式不对（非 6 位数字）、密钥不可用、时间戳非法都返回 false，不抛异常。
 */
export function verifyTotpCode(secret: string, code: string, atMs: number = Date.now()): boolean {
  const candidate = code.trim();
  if (!CODE_PATTERN.test(candidate)) return false;
  let key: Buffer;
  try {
    key = decodeBase32(secret);
  } catch {
    return false;
  }
  let step: number;
  try {
    step = timeStep(atMs);
  } catch {
    return false;
  }
  let matched = false;
  for (let offset = -TOTP_DEFAULTS.windowSteps; offset <= TOTP_DEFAULTS.windowSteps; offset += 1) {
    const expected = hotpCode(key, step + offset);
    // 不短路：每个候选都过一次常量时间比较，避免比较次数泄露信息。
    if (constantTimeEquals(expected, candidate)) matched = true;
  }
  return matched;
}

export interface OtpauthUriInput {
  /** Base32 密钥（大小写/空格/`-` 都会被规范化）。 */
  secret: string;
  /** 账号标签（通常是设备名或用户名），特殊字符会被百分号编码。 */
  label: string;
  /** 验证器里显示的发行方，默认 `SubLinkCustom`。 */
  issuer?: string;
}

/**
 * 生成 `otpauth://totp/...` 链接（供前端画二维码或一键导入）。
 *
 * 形态：`otpauth://totp/SubLinkCustom:<label>?secret=...&issuer=SubLinkCustom&
 * algorithm=SHA1&digits=6&period=30` —— `:` 是 label 的固定分隔符所以保留原样，
 * label 自身的特殊字符（含 `:`）逐个 `encodeURIComponent`。
 */
export function buildOtpauthUri(input: OtpauthUriInput): string {
  const issuer = input.issuer?.trim() || DEFAULT_ISSUER;
  const label = input.label.trim();
  const account = `${encodeURIComponent(issuer)}:${encodeURIComponent(label)}`;
  const query = [
    `secret=${encodeURIComponent(normalizeBase32(input.secret))}`,
    `issuer=${encodeURIComponent(issuer)}`,
    `algorithm=${TOTP_DEFAULTS.algorithm}`,
    `digits=${TOTP_DEFAULTS.digits}`,
    `period=${TOTP_DEFAULTS.periodSeconds}`,
  ].join('&');
  return `otpauth://totp/${account}?${query}`;
}
