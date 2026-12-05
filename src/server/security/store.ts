/**
 * 安全配置仓库：`<DATA_DIR>/security.json` 的唯一读写入口。
 *
 * 三件事：
 *   1. 登录方式与口令：口令只存 scrypt 摘要（`./password`）；未设置摘要时回落到
 *      环境变量 `APP_PASSWORD`，所以升级/重置后永远不会「没有口令可用」。
 *   2. TOTP 设备：密钥用 `SourceCipher`（`APP_SECRET` 派生）加密后落盘，明文只存在
 *      进程内存里；`APP_SECRET` 换过导致解不开时**不抛错**，只把设备标记为不可用、
 *      记一条 error，让服务照常起来（否则换密钥 = 服务起不来 = 只能手动改文件）。
 *   3. 基本认证：`totp`（仅动态码）模式的强制前提，只存摘要。
 *
 * 读写约定：所有写操作走同一个串行队列，**先换内存快照再原子落盘**，读路径永远读内存
 * （`state()` 是同步的，登录/中间件高频调用）。落盘的原子性复用 {@link JsonFile}。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import {
  LOGIN_MODES,
  checkPasswordStrength,
  type CreateTotpDeviceResponse,
  type LoginMode,
  type SecurityView,
  type TotpDeviceView,
  type UpdateBasicAuthInput,
} from '../../shared/security';
import type { AppConfig } from '../config';
import type { Logger } from '../logger';
import type { SourceCipher } from '../store/crypto';
import { JsonFile } from '../store/json-file';
import { SerialQueue } from '../store/serial-queue';
import { HttpError } from '../util/http';
import { newId } from '../util/ids';
import {
  hashPassword,
  parsePasswordHash,
  verifyPasswordHash,
  type PasswordHash,
} from './password';
import { buildOtpauthUri, generateTotpSecret, verifyTotpCode as verifyTotpCodeWithSecret } from './totp';

/** 数据目录下的文件名（应急重置脚本也用它）。 */
export const SECURITY_FILE_NAME = 'security.json';

/** 设备名称长度上限（验证器里显示得下，也挡住把整段文本塞进 JSON 的情况）。 */
const DEVICE_LABEL_MAX_LENGTH = 64;

/** HTTP 基本认证用户名上限与禁用字符（RFC 7617 用 `:` 分隔用户与口令）。 */
const BASIC_AUTH_USERNAME_MAX_LENGTH = 64;
const BASIC_AUTH_USERNAME_PATTERN = /^[^:\u0000-\u001f\u007f]+$/;

/** 动态码格式：6 位数字（与 `TOTP_DEFAULTS.digits` 一致）。 */
const TOTP_CODE_PATTERN = /^\d{6}$/;

/** 一台 TOTP 设备（落盘形状；`secretEnc` 永远是密文）。 */
export interface TotpDeviceRecord {
  id: string;
  label: string;
  /** SourceCipher 加密后的 Base32 密钥，绝不落明文 */
  secretEnc: string;
  confirmed: boolean;
  createdAt: string;
  lastUsedAt?: string;
}

/** HTTP 基本认证的落盘形状：只有用户名与口令摘要。 */
export interface BasicAuthRecord {
  enabled: boolean;
  username?: string;
  hash?: PasswordHash;
}

/** `security.json` 的完整结构。 */
export interface SecurityState {
  version: 1;
  loginMode: LoginMode;
  /** 未设置时口令沿用环境变量 APP_PASSWORD */
  password?: PasswordHash;
  devices: TotpDeviceRecord[];
  basicAuth?: BasicAuthRecord;
  updatedAt: string;
}

export interface SecurityStore {
  init(): Promise<void>;
  /** 内存快照（同步读，路由层高频调用；调用方不得修改返回值） */
  state(): SecurityState;
  verifyPassword(password: string): boolean;
  passwordSource(): 'stored' | 'env';
  verifyBasicAuth(username: string, password: string): boolean;
  /** 遍历 confirmed 设备校验动态码；命中时更新 lastUsedAt 并异步落盘；无命中返回 false */
  verifyTotpCode(code: string, atMs?: number): boolean;
  view(): SecurityView;
  readiness(): SecurityView['readiness'];
  setLoginMode(mode: LoginMode): Promise<void>;
  setPassword(current: string, next: string): Promise<void>;
  createDevice(label: string): Promise<CreateTotpDeviceResponse>;
  confirmDevice(id: string, code: string): Promise<void>;
  deleteDevice(id: string): Promise<void>;
  setBasicAuth(input: UpdateBasicAuthInput): Promise<void>;
  /** 会话密钥指纹：已存口令摘要变化 / 环境口令变化时改变 */
  sessionFingerprint(): string;
}

export interface SecurityStoreOptions {
  dataDir: string;
  cipher: SourceCipher;
  logger: Logger;
  config: AppConfig;
}

/* -------------------------------------------------------------------------- */
/* 解析 / 归一化（文件被手改、老版本升级都不该让服务起不来）                       */
/* -------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/** 空的初始状态：`password` 模式 + 没有任何设备。 */
export function emptySecurityState(at: string = new Date().toISOString()): SecurityState {
  return { version: 1, loginMode: 'password', devices: [], updatedAt: at };
}

function parseDevice(raw: unknown): TotpDeviceRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== 'string' || raw.id.length === 0) return undefined;
  if (typeof raw.label !== 'string') return undefined;
  if (typeof raw.secretEnc !== 'string' || raw.secretEnc.length === 0) return undefined;
  if (typeof raw.confirmed !== 'boolean') return undefined;
  if (!isTimestamp(raw.createdAt)) return undefined;
  const device: TotpDeviceRecord = {
    id: raw.id,
    label: raw.label,
    secretEnc: raw.secretEnc,
    confirmed: raw.confirmed,
    createdAt: raw.createdAt,
  };
  if (isTimestamp(raw.lastUsedAt)) device.lastUsedAt = raw.lastUsedAt;
  return device;
}

function parseBasicAuth(raw: unknown): BasicAuthRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.enabled !== 'boolean') return undefined;
  const record: BasicAuthRecord = { enabled: raw.enabled };
  if (typeof raw.username === 'string' && raw.username.trim() !== '') {
    record.username = raw.username.trim();
  }
  const hash = parsePasswordHash(raw.hash);
  if (hash) record.hash = hash;
  return record;
}

/**
 * 校验并归一化 `security.json` 的内容。返回 `undefined` 表示整个文件不可用
 * （交给 {@link JsonFile} 备份重建）；单个字段坏掉只丢那个字段。
 *
 * 口令摘要坏掉 → 回落到环境变量口令（宁可退化，也不能把人锁在门外）。
 */
export function parseSecurityState(raw: unknown): SecurityState | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.version !== 1) return undefined;
  const loginMode = LOGIN_MODES.includes(raw.loginMode as LoginMode)
    ? (raw.loginMode as LoginMode)
    : 'password';
  const devices = Array.isArray(raw.devices)
    ? raw.devices
        .map(parseDevice)
        .filter((device): device is TotpDeviceRecord => device !== undefined)
    : [];
  const state: SecurityState = {
    version: 1,
    loginMode,
    devices,
    updatedAt: isTimestamp(raw.updatedAt) ? raw.updatedAt : new Date().toISOString(),
  };
  const password = parsePasswordHash(raw.password);
  if (password) state.password = password;
  const basicAuth = parseBasicAuth(raw.basicAuth);
  if (basicAuth) state.basicAuth = basicAuth;
  return state;
}

/* -------------------------------------------------------------------------- */
/* 实现                                                                        */
/* -------------------------------------------------------------------------- */

/** 常量时间字符串比较：先各自 sha256 成定长摘要，长度差异也不泄露信息。 */
function constantTimeEquals(left: string, right: string): boolean {
  const digest = (value: string): Buffer =>
    createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(left), digest(right));
}

class JsonSecurityStore implements SecurityStore {
  private readonly file: JsonFile<SecurityState>;
  private readonly queue = new SerialQueue();
  private readonly logger: Logger;
  /** 解密后的 Base32 明文密钥：只存在内存，绝不落盘/记日志。 */
  private readonly secrets = new Map<string, string>();
  /** 解密失败的设备 id：密钥换了就永久不可用，直到用户删除重加。 */
  private readonly broken = new Set<string>();
  private current: SecurityState;

  constructor(private readonly opts: SecurityStoreOptions) {
    this.logger = opts.logger.child('security');
    this.current = emptySecurityState();
    this.file = new JsonFile<SecurityState>({
      filePath: path.join(opts.dataDir, SECURITY_FILE_NAME),
      logger: this.logger,
      parse: parseSecurityState,
      fallback: () => emptySecurityState(),
    });
  }

  async init(): Promise<void> {
    await this.file.init();
    this.current = this.file.snapshot();
    // 预解密：把「APP_SECRET 变更」这类问题在启动时就摊在日志里，而不是等到登录才发现。
    this.secrets.clear();
    this.broken.clear();
    for (const device of this.current.devices) this.loadSecret(device);
    this.logger.info('安全配置已加载', {
      loginMode: this.current.loginMode,
      devices: this.current.devices.length,
      unusableDevices: this.broken.size,
      passwordSource: this.passwordSource(),
    });
  }

  state(): SecurityState {
    return this.current;
  }

  /* ---------------------------- 口令 ------------------------------------- */

  verifyPassword(password: string): boolean {
    const stored = this.current.password;
    if (stored) return verifyPasswordHash(password, stored);
    // 未设置摘要：沿用环境变量 APP_PASSWORD，常量时间比较。
    return constantTimeEquals(password, this.opts.config.password);
  }

  passwordSource(): 'stored' | 'env' {
    return this.current.password ? 'stored' : 'env';
  }

  async setPassword(current: string, next: string): Promise<void> {
    if (!this.verifyPassword(current)) {
      throw new HttpError(403, 'invalid_current_password', '当前口令不正确');
    }
    const problem = checkPasswordStrength(next);
    if (problem !== undefined) throw new HttpError(422, 'weak_password', problem);
    const stored = this.current.password;
    if (next === current || (stored !== undefined && verifyPasswordHash(next, stored))) {
      throw new HttpError(422, 'password_unchanged', '新口令与当前口令相同');
    }
    const hash = hashPassword(next);
    await this.apply((state) => ({ ...state, password: hash }));
    this.logger.info('面板口令已更新', { source: 'stored' });
  }

  /** 会话密钥指纹：换口令就等于换指纹，路由层据此让所有已登录会话失效。 */
  sessionFingerprint(): string {
    const stored = this.current.password;
    const material = stored ? `${stored.salt}${stored.hash}` : this.opts.config.password;
    return createHash('sha256').update(`slc:session:v3:${material}`, 'utf8').digest('hex');
  }

  /* ---------------------------- 基本认证 --------------------------------- */

  verifyBasicAuth(username: string, password: string): boolean {
    const basic = this.current.basicAuth;
    if (!basic || !basic.enabled) return false;
    if (!basic.username || !basic.hash) return false;
    if (!constantTimeEquals(username.trim(), basic.username)) return false;
    return verifyPasswordHash(password, basic.hash);
  }

  async setBasicAuth(input: UpdateBasicAuthInput): Promise<void> {
    if (!input.enabled) {
      // 关闭时连摘要一起删掉：不留用不上的口令材料。
      await this.apply((state) => ({ ...state, basicAuth: { enabled: false } }));
      this.logger.info('HTTP 基本认证已关闭');
      return;
    }
    const username = (input.username ?? this.current.basicAuth?.username ?? '').trim();
    if (username.length === 0) {
      throw new HttpError(422, 'basic_auth_username_required', '请设置 HTTP 基本认证的用户名');
    }
    if (username.length > BASIC_AUTH_USERNAME_MAX_LENGTH) {
      throw new HttpError(
        422,
        'basic_auth_username_invalid',
        `HTTP 基本认证用户名最多 ${BASIC_AUTH_USERNAME_MAX_LENGTH} 个字符`,
      );
    }
    if (!BASIC_AUTH_USERNAME_PATTERN.test(username)) {
      throw new HttpError(
        422,
        'basic_auth_username_invalid',
        'HTTP 基本认证用户名不能包含冒号或控制字符',
      );
    }
    // 口令省略时沿用已存的摘要（改用户名不必重输口令）。
    let hash = this.current.basicAuth?.hash;
    if (input.password !== undefined && input.password !== '') {
      const problem = checkPasswordStrength(input.password);
      if (problem !== undefined) {
        throw new HttpError(422, 'weak_basic_auth_password', problem);
      }
      hash = hashPassword(input.password);
    }
    if (!hash) {
      throw new HttpError(422, 'basic_auth_password_required', '请设置 HTTP 基本认证口令');
    }
    await this.apply((state) => ({ ...state, basicAuth: { enabled: true, username, hash } }));
    this.logger.info('HTTP 基本认证已启用', { username });
  }

  /* ---------------------------- TOTP 设备 -------------------------------- */

  /** 解密（带缓存）。失败只标记不可用 + 记 error，绝不抛。 */
  private loadSecret(device: TotpDeviceRecord): string | undefined {
    const cached = this.secrets.get(device.id);
    if (cached !== undefined) return cached;
    if (this.broken.has(device.id)) return undefined;
    try {
      const secret = this.opts.cipher.decrypt(device.secretEnc);
      this.secrets.set(device.id, secret);
      return secret;
    } catch (error) {
      this.broken.add(device.id);
      this.logger.error(
        'TOTP 设备密钥解密失败（APP_SECRET 是否变更？），该设备已标记为不可用，请删除后重新添加',
        { deviceId: device.id, label: device.label, error },
      );
      return undefined;
    }
  }

  /** 设备是否真的能用：已确认 + 密钥可解密。 */
  private usable(device: TotpDeviceRecord): boolean {
    return device.confirmed && this.loadSecret(device) !== undefined;
  }

  private deviceView(device: TotpDeviceRecord): TotpDeviceView {
    const view: TotpDeviceView = {
      id: device.id,
      label: device.label,
      // 密钥解不开的设备在 UI 上等同于「未确认」，登录也不接受。
      confirmed: this.usable(device),
      createdAt: device.createdAt,
    };
    if (device.lastUsedAt !== undefined) view.lastUsedAt = device.lastUsedAt;
    return view;
  }

  private findDevice(id: string): TotpDeviceRecord | undefined {
    return this.current.devices.find((device) => device.id === id);
  }

  async createDevice(label: string): Promise<CreateTotpDeviceResponse> {
    const trimmed = label.trim();
    if (trimmed.length === 0) {
      throw new HttpError(422, 'invalid_label', '设备名称不能为空');
    }
    if (trimmed.length > DEVICE_LABEL_MAX_LENGTH) {
      throw new HttpError(
        422,
        'invalid_label',
        `设备名称最多 ${DEVICE_LABEL_MAX_LENGTH} 个字符`,
      );
    }
    const secret = generateTotpSecret();
    const device: TotpDeviceRecord = {
      id: newId('totp'),
      label: trimmed,
      secretEnc: this.opts.cipher.encrypt(secret),
      confirmed: false,
      createdAt: new Date().toISOString(),
    };
    await this.apply((state) => ({ ...state, devices: [...state.devices, device] }));
    this.secrets.set(device.id, secret);
    this.broken.delete(device.id);
    this.logger.info('已创建 TOTP 设备（待确认）', { deviceId: device.id, label: device.label });
    return {
      device: this.deviceView(device),
      // 明文密钥只在创建时返回一次，之后服务端不再吐出来。
      secret,
      otpauthUri: buildOtpauthUri({ secret, label: trimmed }),
    };
  }

  async confirmDevice(id: string, code: string): Promise<void> {
    const device = this.findDevice(id);
    if (!device) throw new HttpError(404, 'device_not_found', '设备不存在');
    const secret = this.loadSecret(device);
    if (secret === undefined) {
      throw new HttpError(
        422,
        'device_unusable',
        '该设备的密钥无法解密（APP_SECRET 变更过），请删除后重新添加',
      );
    }
    if (!verifyTotpCodeWithSecret(secret, code.trim())) {
      throw new HttpError(422, 'invalid_code', '动态码不正确');
    }
    if (device.confirmed) return;
    await this.apply((state) => ({
      ...state,
      devices: state.devices.map((item) =>
        item.id === id ? { ...item, confirmed: true } : item,
      ),
    }));
    this.logger.info('TOTP 设备已确认', { deviceId: id, label: device.label });
  }

  async deleteDevice(id: string): Promise<void> {
    // 幂等：重复删除（双击、并发请求）不报错。
    if (!this.findDevice(id)) return;
    this.secrets.delete(id);
    this.broken.delete(id);
    await this.apply((state) => ({
      ...state,
      devices: state.devices.filter((device) => device.id !== id),
    }));
    this.logger.info('TOTP 设备已删除', { deviceId: id });
    // 当前模式可能因此不再可用（例如「仅动态码」删光了设备）：不自动降级，只提示，
    // 避免悄悄把登录方式降回弱模式；真锁死了用 dist/reset-security.mjs 应急重置。
    if (this.current.loginMode !== 'password') {
      const reason = this.readiness().reasons[this.current.loginMode];
      if (reason !== undefined) {
        this.logger.warn('当前登录方式已不满足条件，请尽快补齐设备或切换模式', {
          loginMode: this.current.loginMode,
          reason,
        });
      }
    }
  }

  verifyTotpCode(code: string, atMs?: number): boolean {
    const candidate = code.trim();
    // 先做格式校验：省掉明显不合法输入上的 HMAC 计算。
    if (!TOTP_CODE_PATTERN.test(candidate)) return false;
    const at = atMs ?? Date.now();
    for (const device of this.current.devices) {
      if (!device.confirmed) continue;
      const secret = this.loadSecret(device);
      if (secret === undefined) continue;
      if (verifyTotpCodeWithSecret(secret, candidate, at)) {
        this.touchDevice(device.id);
        return true;
      }
    }
    return false;
  }

  /**
   * 记录「最近一次使用」：内存快照同步换新（登录审计要立刻看到），落盘排队异步做。
   * 失败只记 warn —— 登录本身已经成功，不能因为写盘失败就把人挡在门外。
   */
  private touchDevice(id: string): void {
    const at = new Date().toISOString();
    this.current = {
      ...this.current,
      devices: this.current.devices.map((device) =>
        device.id === id ? { ...device, lastUsedAt: at } : device,
      ),
      updatedAt: at,
    };
    void this.queue
      .run(() => this.file.update(() => this.current))
      .catch((error: unknown) => {
        this.logger.warn('TOTP 设备最近使用时间落盘失败', { deviceId: id, error });
      });
  }

  /* ---------------------------- 视图 / 就绪度 ---------------------------- */

  readiness(): SecurityView['readiness'] {
    const reasons: Partial<Record<LoginMode, string>> = {};
    const confirmed = this.current.devices.filter((device) => device.confirmed);
    const usableCount = confirmed.filter((device) => this.usable(device)).length;
    let deviceReason: string | undefined;
    if (usableCount === 0) {
      deviceReason =
        confirmed.length > 0
          ? '已确认设备的密钥解密失败（APP_SECRET 可能变更过），请重新添加设备'
          : '先添加并确认一台 TOTP 设备';
      reasons['password+totp'] = deviceReason;
    }
    const basic = this.current.basicAuth;
    const basicReady =
      basic !== undefined &&
      basic.enabled &&
      typeof basic.username === 'string' &&
      basic.username.length > 0 &&
      basic.hash !== undefined;
    if (deviceReason !== undefined) {
      // 「仅动态码」在设备条件之上还要基本认证，缺设备时先报设备原因。
      reasons.totp = deviceReason;
    } else if (!basicReady) {
      reasons.totp = '仅动态码模式必须先设置 HTTP 基本认证的用户名与口令';
    }
    return {
      // 环境变量口令永远兜底，所以「仅口令」恒可用。
      canUsePassword: true,
      canUsePasswordPlusTotp: usableCount > 0,
      canUseTotpOnly: usableCount > 0 && basicReady,
      reasons,
    };
  }

  view(): SecurityView {
    const basic = this.current.basicAuth;
    const basicAuth: SecurityView['basicAuth'] = { enabled: basic?.enabled === true };
    if (basic?.username !== undefined) basicAuth.username = basic.username;
    return {
      loginMode: this.current.loginMode,
      passwordSource: this.passwordSource(),
      devices: this.current.devices.map((device) => this.deviceView(device)),
      basicAuth,
      readiness: this.readiness(),
      updatedAt: this.current.updatedAt,
    };
  }

  /* ---------------------------- 写入 ------------------------------------- */

  async setLoginMode(mode: LoginMode): Promise<void> {
    if (!LOGIN_MODES.includes(mode)) {
      throw new HttpError(422, 'invalid_mode', '未知的登录方式');
    }
    const reason = this.readiness().reasons[mode];
    if (reason !== undefined) throw new HttpError(422, 'mode_not_ready', reason);
    if (this.current.loginMode === mode) return;
    await this.apply((state) => ({ ...state, loginMode: mode }));
    this.logger.info('登录方式已切换', { loginMode: mode });
  }

  /** 串行写：先换内存快照，再原子落盘（读路径永远读内存）。 */
  private async apply(mutate: (current: SecurityState) => SecurityState): Promise<SecurityState> {
    return this.queue.run(async () => {
      const next: SecurityState = { ...mutate(this.current), updatedAt: new Date().toISOString() };
      this.current = next;
      await this.file.update(() => next);
      return next;
    });
  }
}

/** 建立安全配置仓库（`init()` 之后才可读，见 {@link SecurityStore.init}）。 */
export function createSecurityStore(opts: SecurityStoreOptions): SecurityStore {
  return new JsonSecurityStore(opts);
}
