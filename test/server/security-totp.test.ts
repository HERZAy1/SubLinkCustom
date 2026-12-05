/**
 * TOTP / Base32 单测：
 *   - RFC 6238 附录 B 的**官方测试向量**（唯一可信的正确性锚点）；
 *   - Base32 往返，以及验证器导出常见的空格 / 小写 / `-` / 尾部填充；
 *   - `otpauth://` 链接的百分号编码；
 *   - `verifyTotpCode` 的 ±1 时间片边界与各类非法输入。
 */
import { describe, expect, it } from 'vitest';
import {
  buildOtpauthUri,
  decodeBase32,
  encodeBase32,
  generateTotpSecret,
  normalizeBase32,
  totpCode,
  verifyTotpCode,
} from '../../src/server/security/totp';

/** RFC 6238 附录 B 的种子：ASCII `12345678901234567890` 的 Base32。 */
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

/** RFC 6238 附录 B 向量（SHA1）；官方表是 8 位码，取后 6 位即本项目的 6 位码。 */
const RFC_VECTORS: ReadonlyArray<{ seconds: number; code: string; eight: string }> = [
  { seconds: 59, code: '287082', eight: '94287082' },
  { seconds: 1111111109, code: '081804', eight: '07081804' },
  { seconds: 1111111111, code: '050471', eight: '14050471' },
  { seconds: 1234567890, code: '005924', eight: '89005924' },
  { seconds: 2000000000, code: '279037', eight: '69279037' },
];

describe('TOTP：RFC 6238 官方向量', () => {
  it('种子的 Base32 解码后就是 RFC 里的 ASCII 密钥', () => {
    expect(decodeBase32(RFC_SECRET).toString('ascii')).toBe('12345678901234567890');
    expect(encodeBase32(Buffer.from('12345678901234567890', 'ascii'))).toBe(RFC_SECRET);
  });

  it.each(RFC_VECTORS)('T=$seconds 秒 → $code（官方 8 位码 $eight 的后 6 位）', ({ seconds, code }) => {
    expect(totpCode(RFC_SECRET, seconds * 1000)).toBe(code);
  });

  it('同一时间片的多个毫秒值给出同一个码，跨片才变', () => {
    // T=59s 落在第 1 个时间片（30s ~ 59.999s）。
    expect(totpCode(RFC_SECRET, 59_000)).toBe(totpCode(RFC_SECRET, 59_999));
    expect(totpCode(RFC_SECRET, 59_000)).not.toBe(totpCode(RFC_SECRET, 60_000));
  });

  it('默认时钟是 Date.now（不给 atMs 也能出码）', () => {
    expect(totpCode(RFC_SECRET)).toMatch(/^\d{6}$/);
  });
});

describe('Base32 编解码', () => {
  it('20 字节 → 32 个字符，且无填充', () => {
    const encoded = encodeBase32(Buffer.from('12345678901234567890', 'ascii'));
    expect(encoded).toHaveLength(32);
    expect(encoded).toMatch(/^[A-Z2-7]+$/);
    expect(encoded).not.toContain('=');
  });

  it('任意长度的字节都能往返（1 ~ 20 字节）', () => {
    for (let length = 1; length <= 20; length += 1) {
      const bytes = Buffer.alloc(length);
      for (let index = 0; index < length; index += 1) bytes[index] = (index * 37 + length) % 256;
      expect(decodeBase32(encodeBase32(bytes))).toEqual(bytes);
    }
  });

  it('容忍验证器导出的空格、小写、`-` 与尾部填充', () => {
    const expected = decodeBase32(RFC_SECRET);
    expect(decodeBase32('gezdgnbvgy3tqojqgezdgnbvgy3tqojq')).toEqual(expected);
    expect(decodeBase32('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ')).toEqual(expected);
    expect(decodeBase32('GEZD-GNBV-GY3T-QOJQ-GEZD-GNBV-GY3T-QOJQ')).toEqual(expected);
    expect(decodeBase32(' GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ ')).toEqual(expected);
    expect(decodeBase32(`${RFC_SECRET}======`)).toEqual(expected);
  });

  it('normalizeBase32 输出大写无空格形式', () => {
    expect(normalizeBase32('gezd gnbv-gy3t qojq')).toBe('GEZDGNBVGY3TQOJQ');
  });

  it('非法输入抛错（Base32 字母表不含 0/1/8/9）', () => {
    expect(() => decodeBase32('')).toThrow(/invalid_base32/);
    expect(() => decodeBase32('GEZD1NBV')).toThrow(/invalid_base32/);
    expect(() => decodeBase32('GEZD!NBV')).toThrow(/invalid_base32/);
    // 单个字符只有 5 bit，凑不出一个字节。
    expect(() => decodeBase32('A')).toThrow(/invalid_base32/);
  });
});

describe('generateTotpSecret', () => {
  it('生成 32 位 Base32 字符（20 字节 / 160 bit），且每次不同', () => {
    const first = generateTotpSecret();
    const second = generateTotpSecret();
    expect(first).toMatch(/^[A-Z2-7]{32}$/);
    expect(second).toMatch(/^[A-Z2-7]{32}$/);
    expect(first).not.toBe(second);
    expect(decodeBase32(first)).toHaveLength(20);
  });

  it('生成的密钥能直接用于出码与验码', () => {
    const secret = generateTotpSecret();
    const code = totpCode(secret, 1_700_000_000_000);
    expect(verifyTotpCode(secret, code, 1_700_000_000_000)).toBe(true);
  });
});

describe('buildOtpauthUri', () => {
  it('默认 issuer 为 SubLinkCustom，参数齐全且顺序固定', () => {
    const uri = buildOtpauthUri({ secret: RFC_SECRET, label: '手机' });
    expect(uri).toBe(
      `otpauth://totp/SubLinkCustom:${encodeURIComponent('手机')}?secret=${RFC_SECRET}` +
        '&issuer=SubLinkCustom&algorithm=SHA1&digits=6&period=30',
    );
  });

  it('标签里的特殊字符逐个百分号编码，`:` 只保留为分隔符', () => {
    const label = '工作: 主 账号/测试?&#%';
    const uri = buildOtpauthUri({ secret: RFC_SECRET, label });
    const parsed = new URL(uri);
    // pathname 是 `/SubLinkCustom:<编码后的 label>`：分隔符原样，label 内部的冒号必须编码。
    expect(parsed.pathname).toBe(`/SubLinkCustom:${encodeURIComponent(label)}`);
    expect(parsed.pathname).toContain('%3A');
    expect(parsed.pathname).not.toContain(' ');
    expect(parsed.searchParams.get('secret')).toBe(RFC_SECRET);
    expect(parsed.searchParams.get('issuer')).toBe('SubLinkCustom');
    expect(parsed.searchParams.get('algorithm')).toBe('SHA1');
    expect(parsed.searchParams.get('digits')).toBe('6');
    expect(parsed.searchParams.get('period')).toBe('30');
    expect(parsed.searchParams.get('label')).toBeNull();
  });

  it('密钥输入会被规范化（小写/空格不影响链接）', () => {
    const plain = buildOtpauthUri({ secret: RFC_SECRET, label: 'A' });
    const messy = buildOtpauthUri({ secret: 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq', label: 'A' });
    expect(messy).toBe(plain);
  });

  it('自定义 issuer 同时出现在路径前缀与 issuer 参数里', () => {
    const uri = buildOtpauthUri({ secret: RFC_SECRET, label: 'main', issuer: 'My Panel' });
    const parsed = new URL(uri);
    expect(parsed.pathname).toBe(`/${encodeURIComponent('My Panel')}:main`);
    expect(parsed.searchParams.get('issuer')).toBe('My Panel');
  });
});

describe('verifyTotpCode', () => {
  const AT_MS = 59_000;

  it('当前时间片的码通过', () => {
    expect(verifyTotpCode(RFC_SECRET, '287082', AT_MS)).toBe(true);
  });

  it('容忍前后各一个时间片（±30 秒），两个时间片之外拒绝', () => {
    // RFC 向量附近的时间戳减 60 秒会变成负数，窗口用例单独取一个现代时刻。
    const base = 1_700_000_100_000;
    const previous = totpCode(RFC_SECRET, base - 30_000);
    const next = totpCode(RFC_SECRET, base + 30_000);
    const farPrevious = totpCode(RFC_SECRET, base - 60_000);
    const farNext = totpCode(RFC_SECRET, base + 60_000);
    expect(verifyTotpCode(RFC_SECRET, totpCode(RFC_SECRET, base), base)).toBe(true);
    expect(verifyTotpCode(RFC_SECRET, previous, base)).toBe(true);
    expect(verifyTotpCode(RFC_SECRET, next, base)).toBe(true);
    expect(verifyTotpCode(RFC_SECRET, farPrevious, base)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, farNext, base)).toBe(false);
  });

  it('边界：时间片切换的瞬间仍接受上一片（时钟漂移）', () => {
    const justBeforeBoundary = 29_999;
    const boundary = 30_000;
    const previousStepCode = totpCode(RFC_SECRET, justBeforeBoundary);
    expect(verifyTotpCode(RFC_SECRET, previousStepCode, boundary)).toBe(true);
    expect(verifyTotpCode(RFC_SECRET, previousStepCode, boundary + 60_000)).toBe(false);
  });

  it('错误码、格式不合法的码都拒绝', () => {
    expect(verifyTotpCode(RFC_SECRET, '000000', AT_MS)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, '287083', AT_MS)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, '28708', AT_MS)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, '2870821', AT_MS)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, 'abcdef', AT_MS)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, '', AT_MS)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, '28 70 82', AT_MS)).toBe(false);
  });

  it('首尾空白会被裁掉（粘贴进来的码常见）', () => {
    expect(verifyTotpCode(RFC_SECRET, ' 287082 ', AT_MS)).toBe(true);
  });

  it('别的密钥生成的码不通过', () => {
    const other = generateTotpSecret();
    expect(verifyTotpCode(RFC_SECRET, totpCode(other, AT_MS), AT_MS)).toBe(false);
  });

  it('密钥/时间戳非法时返回 false 而不是抛错', () => {
    expect(verifyTotpCode('not-base32!', '287082', AT_MS)).toBe(false);
    expect(verifyTotpCode('', '287082', AT_MS)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, '287082', Number.NaN)).toBe(false);
    expect(verifyTotpCode(RFC_SECRET, '287082', -1)).toBe(false);
  });

  it('totpCode 对非法密钥抛错（编程错误，不做静默降级）', () => {
    expect(() => totpCode('!!!!', AT_MS)).toThrow(/invalid_base32/);
    expect(() => totpCode(RFC_SECRET, -1)).toThrow(/totp_code_failed/);
  });
});
