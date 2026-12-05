/**
 * 安全配置仓库单测：默认状态、口令切换与策略、TOTP 设备的增/确认/删、三态登录方式的
 * 就绪度门槛、`security.json` 的隐私边界（密钥必须不是明文）、以及 APP_SECRET 变更后
 * 「服务仍能启动、设备降级为不可用」的容错。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../../src/server/config';
import { silentLogger } from '../../src/server/logger';
import {
  hashPassword,
  parsePasswordHash,
  verifyPasswordHash,
} from '../../src/server/security/password';
import {
  createSecurityStore,
  parseSecurityState,
  SECURITY_FILE_NAME,
  type SecurityStore,
} from '../../src/server/security/store';
import { totpCode } from '../../src/server/security/totp';
import { SourceCipher } from '../../src/server/store/crypto';
import { HttpError } from '../../src/server/util/http';
import type { TotpDeviceView } from '../../src/shared/security';

const SECRET = 'test-secret-0123456789abcdef';
/** 环境变量口径的初始口令：满足口令策略（≥12 字符、无首尾空白、不是内置默认值）。 */
const ENV_PASSWORD = 'env-password-123456';
const STRONG_PASSWORD = 'correct-horse-battery-42';
const BASIC_USERNAME = 'sublink-admin';
const BASIC_PASSWORD = 'basic-auth-password-42';

let dataDir: string;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-security-'));
});

afterEach(async () => {
  // 命中 TOTP 会异步落盘 lastUsedAt；Windows 上可能和这里删目录撞车（ENOTEMPTY），
  // 加退避重试即可（只影响清理，不影响断言）。
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function makeConfig(options: { secret?: string; password?: string } = {}): AppConfig {
  return loadConfig(
    {
      DATA_DIR: dataDir,
      DIST_DIR: path.join(dataDir, 'public'),
      APP_PASSWORD: options.password ?? ENV_PASSWORD,
      APP_SECRET: options.secret ?? SECRET,
      SYNC_ON_START: 'false',
    },
    dataDir,
  );
}

/** 建一个指向临时数据目录的仓库；`secret` 用来模拟「APP_SECRET 换过」。 */
async function makeStore(
  options: { secret?: string; password?: string } = {},
): Promise<{ store: SecurityStore; config: AppConfig }> {
  const config = makeConfig(options);
  const store = createSecurityStore({
    dataDir,
    cipher: new SourceCipher(config.secret),
    logger: silentLogger(),
    config,
  });
  await store.init();
  return { store, config };
}

const securityPath = (): string => path.join(dataDir, SECURITY_FILE_NAME);

async function readSecurityFile(): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(securityPath(), 'utf8');
  return JSON.parse(raw) as Record<string, unknown>;
}

/** 断言 promise 以指定的 HttpError 失败，并返回它（便于再断言 detail）。 */
async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const httpError = error as HttpError;
    expect(httpError.status).toBe(status);
    expect(httpError.code).toBe(code);
    return httpError;
  }
  throw new Error(`期望抛出 HttpError(${status}, ${code})，但调用成功了`);
}

function onlyDevice(store: SecurityStore): TotpDeviceView {
  const devices = store.view().devices;
  expect(devices).toHaveLength(1);
  return devices[0]!;
}

/** 一个确定不是当前动态码的 6 位码（避免 1e-6 的随机碰撞让用例偶发失败）。 */
function wrongCodeFor(secret: string): string {
  return totpCode(secret) === '000000' ? '000001' : '000000';
}

/** 创建并确认一台设备，返回明文密钥（测试里需要它算动态码）。 */
async function addConfirmedDevice(store: SecurityStore, label = '手机'): Promise<string> {
  const created = await store.createDevice(label);
  await store.confirmDevice(created.device.id, totpCode(created.secret));
  return created.secret;
}

describe('默认状态', () => {
  it('口令模式、口令来自环境变量、没有设备与基本认证', async () => {
    const { store } = await makeStore();
    const view = store.view();
    expect(view.loginMode).toBe('password');
    expect(view.passwordSource).toBe('env');
    expect(view.devices).toEqual([]);
    expect(view.basicAuth).toEqual({ enabled: false });
    expect(store.state().version).toBe(1);
    expect(store.passwordSource()).toBe('env');
  });

  it('readiness：仅口令恒可用，另外两种模式给出中文原因', async () => {
    const { store } = await makeStore();
    const readiness = store.readiness();
    expect(readiness.canUsePassword).toBe(true);
    expect(readiness.canUsePasswordPlusTotp).toBe(false);
    expect(readiness.canUseTotpOnly).toBe(false);
    expect(readiness.reasons['password+totp']).toContain('TOTP 设备');
    expect(readiness.reasons.totp).toBeDefined();
    // 「仅口令」没有原因（可用）。
    expect(readiness.reasons.password).toBeUndefined();
  });

  it('口令校验走环境变量兜底，常量时间比较（错误口令为 false）', async () => {
    const { store } = await makeStore();
    expect(store.verifyPassword(ENV_PASSWORD)).toBe(true);
    expect(store.verifyPassword(`${ENV_PASSWORD}x`)).toBe(false);
    expect(store.verifyPassword('')).toBe(false);
    expect(store.verifyBasicAuth(BASIC_USERNAME, BASIC_PASSWORD)).toBe(false);
  });

  it('初始化不会凭空造出 security.json', async () => {
    await makeStore();
    await expect(fs.stat(securityPath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sessionFingerprint 是 sha256 摘要且对同一口令稳定', async () => {
    const { store } = await makeStore();
    const fingerprint = store.sessionFingerprint();
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(store.sessionFingerprint()).toBe(fingerprint);
  });
});

describe('setPassword', () => {
  it('设置后口令来源变 stored、旧口令失效、新口令可用、会话指纹变化', async () => {
    const { store } = await makeStore();
    const before = store.sessionFingerprint();
    await store.setPassword(ENV_PASSWORD, STRONG_PASSWORD);

    expect(store.passwordSource()).toBe('stored');
    expect(store.view().passwordSource).toBe('stored');
    expect(store.verifyPassword(STRONG_PASSWORD)).toBe(true);
    expect(store.verifyPassword(ENV_PASSWORD)).toBe(false);
    expect(store.sessionFingerprint()).not.toBe(before);

    const stored = store.state().password;
    expect(stored?.algo).toBe('scrypt');
    expect(stored?.n).toBe(16384);
    expect(stored?.r).toBe(8);
    expect(stored?.p).toBe(1);
    expect(stored?.keylen).toBe(64);
    // 摘要里不能出现口令本身。
    expect(JSON.stringify(store.state())).not.toContain(STRONG_PASSWORD);
  });

  it('当前口令不正确 → 403 invalid_current_password', async () => {
    const { store } = await makeStore();
    await expectHttpError(store.setPassword('wrong-password', STRONG_PASSWORD), 403, 'invalid_current_password');
    expect(store.passwordSource()).toBe('env');
  });

  it('新口令不合策略 → 422 weak_password', async () => {
    const { store } = await makeStore();
    const error = await expectHttpError(store.setPassword(ENV_PASSWORD, 'short'), 422, 'weak_password');
    expect(error.detail).toContain('12');
  });

  it('新旧口令相同 → 422 password_unchanged', async () => {
    const { store } = await makeStore();
    // 当前口令来自环境变量：与它相同也不行。
    await expectHttpError(store.setPassword(ENV_PASSWORD, ENV_PASSWORD), 422, 'password_unchanged');
    await store.setPassword(ENV_PASSWORD, STRONG_PASSWORD);
    await expectHttpError(
      store.setPassword(STRONG_PASSWORD, STRONG_PASSWORD),
      422,
      'password_unchanged',
    );
  });

  it('落盘后可被新进程读到（摘要持久化）', async () => {
    const first = await makeStore();
    await first.store.setPassword(ENV_PASSWORD, STRONG_PASSWORD);

    const second = await makeStore({ password: 'another-env-password-42' });
    expect(second.store.passwordSource()).toBe('stored');
    expect(second.store.verifyPassword(STRONG_PASSWORD)).toBe(true);
    // 环境变量口令已经无效：改过的口令优先生效。
    expect(second.store.verifyPassword('another-env-password-42')).toBe(false);
  });
});

describe('TOTP 设备与登录方式', () => {
  it('创建返回一次性明文密钥与 otpauth 链接，设备初始未确认', async () => {
    const { store } = await makeStore();
    const created = await store.createDevice(' 手机 ');
    expect(created.device.label).toBe('手机');
    expect(created.device.confirmed).toBe(false);
    expect(created.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(created.otpauthUri).toContain('otpauth://totp/SubLinkCustom:');
    expect(created.otpauthUri).toContain(`secret=${created.secret}`);

    const device = onlyDevice(store);
    expect(device.id).toBe(created.device.id);
    expect(device.confirmed).toBe(false);
    // 视图里永远不返回密钥。
    expect(JSON.stringify(store.view())).not.toContain(created.secret);
  });

  it('未确认设备的动态码不被接受', async () => {
    const { store } = await makeStore();
    const created = await store.createDevice('手机');
    expect(store.verifyTotpCode(totpCode(created.secret))).toBe(false);
    expect(store.readiness().canUsePasswordPlusTotp).toBe(false);
  });

  it('确认码错误 → 422 invalid_code，设备仍不可用', async () => {
    const { store } = await makeStore();
    const created = await store.createDevice('手机');
    await expectHttpError(store.confirmDevice(created.device.id, wrongCodeFor(created.secret)), 422, 'invalid_code');
    expect(onlyDevice(store).confirmed).toBe(false);
  });

  it('确认不存在的设备 → 404 device_not_found', async () => {
    const { store } = await makeStore();
    await expectHttpError(store.confirmDevice('totp_missing', '123456'), 404, 'device_not_found');
  });

  it('createDevice → confirmDevice → 就绪度转为可用 → 切到「口令 + 动态码」', async () => {
    const { store } = await makeStore();
    const secret = await addConfirmedDevice(store);

    const readiness = store.readiness();
    expect(readiness.canUsePasswordPlusTotp).toBe(true);
    expect(readiness.reasons['password+totp']).toBeUndefined();
    expect(readiness.canUseTotpOnly).toBe(false);

    await store.setLoginMode('password+totp');
    expect(store.state().loginMode).toBe('password+totp');
    expect(store.view().loginMode).toBe('password+totp');

    // 命中动态码时会记录最近使用时间。
    const device = onlyDevice(store);
    expect(device.lastUsedAt).toBeUndefined();
    expect(store.verifyTotpCode(totpCode(secret))).toBe(true);
    expect(store.view().devices[0]!.lastUsedAt).toBeDefined();
  });

  it('动态码错误时 verifyTotpCode 返回 false 且不写 lastUsedAt', async () => {
    const { store } = await makeStore();
    const created = await store.createDevice('手机');
    await store.confirmDevice(created.device.id, totpCode(created.secret));
    expect(store.verifyTotpCode(wrongCodeFor(created.secret))).toBe(false);
    expect(store.verifyTotpCode('12')).toBe(false);
    expect(store.view().devices[0]!.lastUsedAt).toBeUndefined();
  });

  it('确认过的设备在重启后仍可用（密钥持久化且能解密）', async () => {
    const first = await makeStore();
    const secret = await addConfirmedDevice(first.store);
    await first.store.setLoginMode('password+totp');

    const second = await makeStore();
    expect(second.store.state().loginMode).toBe('password+totp');
    expect(onlyDevice(second.store).confirmed).toBe(true);
    expect(second.store.verifyTotpCode(totpCode(secret))).toBe(true);
  });

  it('未就绪时 setLoginMode 抛 422 mode_not_ready（中文原因）', async () => {
    const { store } = await makeStore();
    const error = await expectHttpError(store.setLoginMode('password+totp'), 422, 'mode_not_ready');
    expect(error.detail).toContain('TOTP 设备');
    expect(store.state().loginMode).toBe('password');
  });

  it('「仅动态码」缺基本认证 → 422；配好基本认证后成功', async () => {
    const { store } = await makeStore();
    await addConfirmedDevice(store);

    const error = await expectHttpError(store.setLoginMode('totp'), 422, 'mode_not_ready');
    expect(error.detail).toContain('基本认证');
    expect(store.readiness().canUseTotpOnly).toBe(false);

    await store.setBasicAuth({
      enabled: true,
      username: BASIC_USERNAME,
      password: BASIC_PASSWORD,
    });
    expect(store.readiness().canUseTotpOnly).toBe(true);
    expect(store.view().basicAuth).toEqual({ enabled: true, username: BASIC_USERNAME });
    expect(store.verifyBasicAuth(BASIC_USERNAME, BASIC_PASSWORD)).toBe(true);
    expect(store.verifyBasicAuth(BASIC_USERNAME, 'wrong')).toBe(false);
    expect(store.verifyBasicAuth('other', BASIC_PASSWORD)).toBe(false);

    await store.setLoginMode('totp');
    expect(store.state().loginMode).toBe('totp');

    // 关闭基本认证后「仅动态码」不再可用，但当前模式不会被偷偷改掉。
    await store.setBasicAuth({ enabled: false });
    expect(store.view().basicAuth).toEqual({ enabled: false });
    expect(store.readiness().canUseTotpOnly).toBe(false);
    expect(store.state().loginMode).toBe('totp');
  });

  it('setBasicAuth 的参数校验：缺用户名 / 弱口令 / 用户名带冒号 → 422', async () => {
    const { store } = await makeStore();
    await expectHttpError(
      store.setBasicAuth({ enabled: true, username: '  ', password: BASIC_PASSWORD }),
      422,
      'basic_auth_username_required',
    );
    await expectHttpError(
      store.setBasicAuth({ enabled: true, username: 'a:b', password: BASIC_PASSWORD }),
      422,
      'basic_auth_username_invalid',
    );
    await expectHttpError(
      store.setBasicAuth({ enabled: true, username: BASIC_USERNAME, password: 'short' }),
      422,
      'weak_basic_auth_password',
    );
    await expectHttpError(
      store.setBasicAuth({ enabled: true, username: BASIC_USERNAME }),
      422,
      'basic_auth_password_required',
    );
    expect(store.view().basicAuth).toEqual({ enabled: false });
  });

  it('改用户名时可以沿用已存的基本认证口令', async () => {
    const { store } = await makeStore();
    await store.setBasicAuth({ enabled: true, username: BASIC_USERNAME, password: BASIC_PASSWORD });
    await store.setBasicAuth({ enabled: true, username: 'renamed-admin' });
    expect(store.view().basicAuth).toEqual({ enabled: true, username: 'renamed-admin' });
    expect(store.verifyBasicAuth('renamed-admin', BASIC_PASSWORD)).toBe(true);
    expect(store.verifyBasicAuth(BASIC_USERNAME, BASIC_PASSWORD)).toBe(false);
  });

  it('deleteDevice 把「口令 + 动态码」打回不可用', async () => {
    const { store } = await makeStore();
    const created = await store.createDevice('手机');
    await store.confirmDevice(created.device.id, totpCode(created.secret));
    await store.setLoginMode('password+totp');

    await store.deleteDevice(created.device.id);
    expect(store.view().devices).toEqual([]);
    expect(store.readiness().canUsePasswordPlusTotp).toBe(false);
    expect(store.view().readiness.reasons['password+totp']).toContain('TOTP 设备');
    // 模式不自动降级（避免悄悄退回弱模式），锁死了走 reset-security.mjs。
    expect(store.state().loginMode).toBe('password+totp');
    // 重复删除是幂等的。
    await expect(store.deleteDevice(created.device.id)).resolves.toBeUndefined();
  });

  it('并发创建设备不会互相覆盖（串行写入）', async () => {
    const { store } = await makeStore();
    await Promise.all([store.createDevice('甲'), store.createDevice('乙'), store.createDevice('丙')]);
    expect(store.view().devices.map((device) => device.label).sort()).toEqual(['丙', '乙', '甲']);
    const file = await readSecurityFile();
    expect(Array.isArray(file.devices)).toBe(true);
    expect((file.devices as unknown[]).length).toBe(3);
  });
});

describe('隐私边界：security.json 不落明文', () => {
  it('TOTP 密钥只有密文，口令只有摘要', async () => {
    const { store } = await makeStore();
    await store.setPassword(ENV_PASSWORD, STRONG_PASSWORD);
    const created = await store.createDevice('手机');
    await store.confirmDevice(created.device.id, totpCode(created.secret));
    await store.setBasicAuth({ enabled: true, username: BASIC_USERNAME, password: BASIC_PASSWORD });

    const raw = await fs.readFile(securityPath(), 'utf8');
    expect(raw).not.toContain(created.secret);
    // 小写形式也不行（Base32 大小写不敏感）。
    expect(raw.toLowerCase()).not.toContain(created.secret.toLowerCase());
    expect(raw).not.toContain(STRONG_PASSWORD);
    expect(raw).not.toContain(BASIC_PASSWORD);
    expect(raw).not.toContain(ENV_PASSWORD);

    const file = await readSecurityFile();
    const devices = file.devices as Array<Record<string, unknown>>;
    expect(devices).toHaveLength(1);
    expect(typeof devices[0]!.secretEnc).toBe('string');
    expect(devices[0]!.secretEnc).toMatch(/^v1\./);
    expect(devices[0]!.confirmed).toBe(true);
    expect(file.version).toBe(1);
    expect(file.loginMode).toBe('password');
  });
});

describe('APP_SECRET 变更（解密失败）的容错', () => {
  it('store 仍能 init，设备降级为不可用，readiness 给出原因', async () => {
    const first = await makeStore();
    const created = await first.store.createDevice('旧手机');
    await first.store.confirmDevice(created.device.id, totpCode(created.secret));
    await first.store.setLoginMode('password+totp');

    // 换一把 APP_SECRET：密钥解不开。
    const { store } = await makeStore({ secret: 'rotated-secret-0123456789abcdef' });

    const view = store.view();
    expect(view.devices).toHaveLength(1);
    expect(view.devices[0]!.confirmed).toBe(false);
    expect(view.loginMode).toBe('password+totp');
    expect(view.readiness.canUsePasswordPlusTotp).toBe(false);
    expect(view.readiness.reasons['password+totp']).toContain('解密失败');

    // 动态码不再被接受，确认操作给出明确原因。
    expect(store.verifyTotpCode(totpCode(created.secret))).toBe(false);
    await expectHttpError(
      store.confirmDevice(created.device.id, totpCode(created.secret)),
      422,
      'device_unusable',
    );
    // 换个模式仍然可行：口令永远有兜底。
    await store.setLoginMode('password');
    expect(store.state().loginMode).toBe('password');
  });
});

describe('parseSecurityState', () => {
  it('版本不对时整体判死（交给 JsonFile 备份重建）', () => {
    expect(parseSecurityState({ version: 2, loginMode: 'password' })).toBeUndefined();
    expect(parseSecurityState(null)).toBeUndefined();
    expect(parseSecurityState('nope')).toBeUndefined();
  });

  it('单字段坏掉只丢那个字段，不让整个文件失效', () => {
    const state = parseSecurityState({
      version: 1,
      loginMode: 'not-a-mode',
      password: { algo: 'scrypt', salt: 'x', hash: 'y', n: 16384, r: 8, p: 1, keylen: 64 },
      devices: [
        { id: 'totp_1', label: '好的', secretEnc: 'v1.aaa', confirmed: true, createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'totp_2', label: '缺密钥', confirmed: true, createdAt: '2026-01-01T00:00:00.000Z' },
        'garbage',
      ],
      basicAuth: { enabled: 'yes' },
      updatedAt: 'not-a-date',
    });
    expect(state?.loginMode).toBe('password');
    expect(state?.password).toBeUndefined();
    expect(state?.devices.map((device) => device.id)).toEqual(['totp_1']);
    expect(state?.basicAuth).toBeUndefined();
    expect(Number.isNaN(Date.parse(state!.updatedAt))).toBe(false);
  });

  it('合法摘要与设备被完整保留', () => {
    const state = parseSecurityState({
      version: 1,
      loginMode: 'totp',
      devices: [
        { id: 'totp_1', label: '手机', secretEnc: 'v1.aaa', confirmed: true, createdAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-01-02T00:00:00.000Z' },
      ],
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(state?.loginMode).toBe('totp');
    expect(state?.devices).toEqual([
      { id: 'totp_1', label: '手机', secretEnc: 'v1.aaa', confirmed: true, createdAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-01-02T00:00:00.000Z' },
    ]);
  });
});

describe('口令摘要（scrypt）', () => {
  it('同一口令两次摘要不同（随机盐），但都能验过', () => {
    const first = hashPassword(STRONG_PASSWORD);
    const second = hashPassword(STRONG_PASSWORD);
    expect(first.salt).not.toBe(second.salt);
    expect(first.hash).not.toBe(second.hash);
    expect(verifyPasswordHash(STRONG_PASSWORD, first)).toBe(true);
    expect(verifyPasswordHash(STRONG_PASSWORD, second)).toBe(true);
    expect(verifyPasswordHash(`${STRONG_PASSWORD}x`, first)).toBe(false);
  });

  it('参数离谱（非 2 的幂 / 过大）直接返回 false，不抛错', () => {
    const stored = hashPassword(STRONG_PASSWORD);
    const absurd = [
      { ...stored, n: 16383 }, // 不是 2 的幂
      { ...stored, n: 1 },
      { ...stored, r: 0 },
      { ...stored, p: -1 },
      { ...stored, keylen: 64.5 },
      { ...stored, keylen: 4096 },
      { ...stored, n: 1 << 24 }, // 想让登录把内存吃光
    ];
    for (const candidate of absurd) {
      expect(() => verifyPasswordHash(STRONG_PASSWORD, candidate)).not.toThrow();
      expect(verifyPasswordHash(STRONG_PASSWORD, candidate)).toBe(false);
      expect(parsePasswordHash(candidate)).toBeUndefined();
    }
  });

  it('摘要被截断/串改时判为无效', () => {
    const stored = hashPassword(STRONG_PASSWORD);
    expect(verifyPasswordHash(STRONG_PASSWORD, { ...stored, hash: stored.hash.slice(0, 20) })).toBe(false);
    expect(verifyPasswordHash(STRONG_PASSWORD, { ...stored, hash: 'not base64!' })).toBe(false);
    expect(verifyPasswordHash(STRONG_PASSWORD, { ...stored, algo: 'md5' as 'scrypt' })).toBe(false);
  });
});
