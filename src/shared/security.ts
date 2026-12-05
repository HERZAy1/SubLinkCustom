/**
 * 安全配置的共享契约（服务端与前端都依赖这里，改动等于改协议）。
 *
 * 三态登录方式：
 *   - `password`       仅口令
 *   - `password+totp`  口令 + 动态码（TOTP 充作第二因子）
 *   - `totp`           仅动态码；该模式**强制**开启 HTTP 基本认证（另设用户名 + 口令）
 *
 * 存储：`<DATA_DIR>/security.json`。口令/基本认证口令只存 scrypt 摘要，
 * TOTP 密钥用 `APP_SECRET` 派生的 AES-256-GCM 加密（见 `SourceCipher`）。
 */

/** 登录方式（三态单选）。 */
export type LoginMode = 'password' | 'password+totp' | 'totp';

/** 所有合法的登录方式，顺序即 UI 展示顺序。 */
export const LOGIN_MODES: readonly LoginMode[] = ['password', 'password+totp', 'totp'];

/** 登录方式的中文名（前端下拉/单选直接用）。 */
export const LOGIN_MODE_LABELS: Record<LoginMode, string> = {
  password: '仅口令',
  'password+totp': '口令 + 动态码',
  totp: '仅动态码（强制 HTTP 基本认证）',
};

/** TOTP 参数：与主流验证器（Google Authenticator / Aegis / 1Password）兼容的默认值。 */
export const TOTP_DEFAULTS = {
  digits: 6,
  periodSeconds: 30,
  /** RFC 6238 默认摘要：SHA1（验证器 App 的通用选择）。 */
  algorithm: 'SHA1',
  /** 密钥字节数：160 bit，Base32 编码后 32 个字符。 */
  secretBytes: 20,
  /** 校验窗口：允许前后各一个时间片，容忍客户端时钟漂移。 */
  windowSteps: 1,
} as const;

/** 面板口令策略（改口令与公网模式体检共用）。 */
export const PASSWORD_POLICY = {
  minLength: 12,
  maxLength: 200,
} as const;

/**
 * 「仅动态码」模式下的**全局**提交上限：不分 IP，整个系统每分钟只接受 2 次提交。
 * 这是该模式下唯一能挡在线爆破的东西（6 位码 + 30 秒时间片），务必从严。
 */
export const STRICT_TOTP_LIMIT = {
  maxSubmissions: 2,
  windowMs: 60_000,
} as const;

/** 前端表单里登录时需要提交哪些字段。 */
export interface LoginModeInfo {
  mode: LoginMode;
  /** 该模式是否需要口令字段。 */
  needsPassword: boolean;
  /** 该模式是否需要 6 位动态码。 */
  needsCode: boolean;
}

/** `GET /api/auth/mode` 的响应（公开，不含任何机密）。 */
export interface LoginModeResponse extends LoginModeInfo {
  /** 「仅动态码」模式下是否已经强制基本认证（前端只用于提示文案）。 */
  basicAuthRequired: boolean;
}

/** 设备视图：绝不包含密钥。 */
export interface TotpDeviceView {
  id: string;
  label: string;
  /** 只有确认过的设备才会被登录接受。 */
  confirmed: boolean;
  createdAt: string;
  /** 最近一次被用来成功登录的时间。 */
  lastUsedAt?: string;
}

/** 基本认证的视图：不返回口令，也不返回口令摘要。 */
export interface BasicAuthView {
  enabled: boolean;
  username?: string;
}

/** `GET /api/security` 的响应。 */
export interface SecurityView {
  loginMode: LoginMode;
  /** 当前生效的口令来自哪里：`stored` = 设置页改过的，`env` = 环境变量 APP_PASSWORD。 */
  passwordSource: 'stored' | 'env';
  devices: TotpDeviceView[];
  basicAuth: BasicAuthView;
  /** 服务端算好的「能不能切到某个模式」，前端据此禁用选项并显示原因。 */
  readiness: {
    canUsePassword: boolean;
    canUsePasswordPlusTotp: boolean;
    canUseTotpOnly: boolean;
    /** 键是模式名，值是中文原因（为空对象表示都能用）。 */
    reasons: Partial<Record<LoginMode, string>>;
  };
  updatedAt: string;
}

/** `PUT /api/security/mode` 的请求体。 */
export interface UpdateLoginModeInput {
  mode: LoginMode;
}

/** `PUT /api/security/password` 的请求体。 */
export interface UpdatePasswordInput {
  currentPassword: string;
  newPassword: string;
}

/** `POST /api/security/totp/devices` 的请求体。 */
export interface CreateTotpDeviceInput {
  label: string;
}

/**
 * `POST /api/security/totp/devices` 的响应：`secret` 与 `otpauthUri` **只在创建时返回一次**，
 * 之后服务端不再吐明文密钥。
 */
export interface CreateTotpDeviceResponse {
  device: TotpDeviceView;
  /** Base32 密钥，供手动录入验证器。 */
  secret: string;
  /** `otpauth://totp/...` 链接，供验证器二维码/一键导入。 */
  otpauthUri: string;
}

/** `POST /api/security/totp/devices/:id/confirm` 的请求体。 */
export interface ConfirmTotpDeviceInput {
  code: string;
}

/** `PUT /api/security/basic-auth` 的请求体；`enabled: false` 时其余字段可省略。 */
export interface UpdateBasicAuthInput {
  enabled: boolean;
  username?: string;
  password?: string;
}

/** 登录请求体：按登录方式只填需要的字段。 */
export interface LoginInput {
  password?: string;
  code?: string;
}

/** 各模式需要哪些字段（前后端共用一份逻辑，避免两边写歪）。 */
export function loginModeInfo(mode: LoginMode): LoginModeInfo {
  return {
    mode,
    needsPassword: mode !== 'totp',
    needsCode: mode !== 'password',
  };
}

/** 「仅动态码」是唯一强制基本认证的模式。 */
export function requiresBasicAuth(mode: LoginMode): boolean {
  return mode === 'totp';
}

/** 口令强度检查：返回中文原因，通过则返回 undefined。 */
export function checkPasswordStrength(password: string): string | undefined {
  if (password.length < PASSWORD_POLICY.minLength) {
    return `口令至少 ${PASSWORD_POLICY.minLength} 个字符（当前 ${password.length} 个）`;
  }
  if (password.length > PASSWORD_POLICY.maxLength) {
    return `口令最多 ${PASSWORD_POLICY.maxLength} 个字符`;
  }
  if (password === 'passwd123') return '不能使用内置的默认口令';
  if (/^\s|\s$/.test(password)) return '口令首尾不能是空白字符';
  return undefined;
}
