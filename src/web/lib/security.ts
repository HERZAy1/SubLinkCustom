/**
 * 安全配置 / 登录页的纯函数层：表单校验、密钥分组、限流倒计时解析、模式可用性映射。
 *
 * 独立于组件存在，是为了让「两次口令不一致」「不可用模式的原因」这类规则能在 node
 * 测试环境里直接断言，而不必点击一个真实表单。协议字段一律来自 `@shared/security`
 * （口令策略、模式名、限流上限都以那里为准，前端不另写一份）。
 */
import {
  LOGIN_MODE_LABELS,
  LOGIN_MODES,
  STRICT_TOTP_LIMIT,
  checkPasswordStrength,
} from '@shared/security';
import type { LoginInput, LoginMode, LoginModeInfo, SecurityView } from '@shared/security';

/* ------------------------------------------------------------------ */
/* 登录方式（三态单选）                                                */
/* ------------------------------------------------------------------ */

export interface SecurityModeOption {
  mode: LoginMode;
  label: string;
  /** 服务端判定这个模式现在能不能选（`SecurityView.readiness.canUse*`）。 */
  available: boolean;
  /** 不可用时的中文原因，直接显示在单选旁边。 */
  reason?: string;
}

/**
 * 把 `SecurityView.readiness` 摊平成单选组要用的列表，顺序即 `LOGIN_MODES`。
 * 原因缺失时兜底一句通用文案，避免出现「灰掉但没有解释」的选项。
 */
export function securityModeOptions(view: SecurityView): SecurityModeOption[] {
  const canUse: Record<LoginMode, boolean> = {
    password: view.readiness.canUsePassword,
    'password+totp': view.readiness.canUsePasswordPlusTotp,
    totp: view.readiness.canUseTotpOnly,
  };
  return LOGIN_MODES.map((mode) => {
    const available = canUse[mode];
    if (available) return { mode, label: LOGIN_MODE_LABELS[mode], available };
    const reason = view.readiness.reasons[mode] ?? '当前条件不满足，暂时不能选用这个模式';
    return { mode, label: LOGIN_MODE_LABELS[mode], available, reason };
  });
}

/**
 * 「仅动态码」的代价说明。数字取自共享契约（`STRICT_TOTP_LIMIT`），
 * 后端口径改了这里跟着变，不要在文案里写死 2 次 / 60 秒。
 */
export const STRICT_TOTP_WARNING =
  `开启后整个登录接口每分钟只接受 ${STRICT_TOTP_LIMIT.maxSubmissions} 次提交（不分 IP），` +
  '且全站强制 HTTP 基本认证';

/* ------------------------------------------------------------------ */
/* 修改口令                                                            */
/* ------------------------------------------------------------------ */

export interface PasswordFormValues {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

export type PasswordFormErrors = Partial<Record<keyof PasswordFormValues, string>>;

/**
 * 修改口令的前端校验（服务端还会再校验一次）：
 *   1. 当前口令必填；
 *   2. 新口令走共享的 `checkPasswordStrength`（长度、默认口令、首尾空白）；
 *   3. 新口令不能与当前口令相同（否则等于没改）；
 *   4. 两次新口令必须一致。
 * 返回空对象表示通过。
 */
export function validatePasswordForm(values: PasswordFormValues): PasswordFormErrors {
  const errors: PasswordFormErrors = {};

  if (!values.currentPassword) errors.currentPassword = '请输入当前口令';

  const strength = checkPasswordStrength(values.newPassword);
  if (strength !== undefined) {
    errors.newPassword = strength;
  } else if (values.newPassword === values.currentPassword) {
    errors.newPassword = '新口令不能与当前口令相同';
  }

  if (!values.confirmPassword) {
    errors.confirmPassword = '请再输入一次新口令';
  } else if (values.confirmPassword !== values.newPassword) {
    errors.confirmPassword = '两次输入的新口令不一致';
  }

  return errors;
}

export function hasPasswordFormErrors(errors: PasswordFormErrors): boolean {
  return Object.keys(errors).length > 0;
}

/* ------------------------------------------------------------------ */
/* TOTP 动态码                                                         */
/* ------------------------------------------------------------------ */

/** 验证器给出的动态码固定 6 位数字（`TOTP_DEFAULTS.digits`）。 */
export const TOTP_CODE_LENGTH = 6;

const TOTP_CODE_PATTERN = /^\d{6}$/;

/** 输入框里只留数字，并截到 6 位：手机上带空格/粘贴 `123 456` 也能用。 */
export function sanitizeTotpCode(value: string): string {
  return value.replace(/\D+/g, '').slice(0, TOTP_CODE_LENGTH);
}

export function isCompleteTotpCode(value: string): boolean {
  return TOTP_CODE_PATTERN.test(value);
}

/**
 * Base32 密钥按 4 个字符分组（`JBSW Y3DP EHPK 3PXP`）：验证器手动录入时
 * 更容易对齐抄写，但复制值仍是分组后的文本，粘贴进验证器也会被忽略空格。
 */
export function formatTotpSecret(secret: string): string {
  const compact = secret.replace(/\s+/g, '').toUpperCase();
  const groups: string[] = [];
  for (let index = 0; index < compact.length; index += 4) {
    groups.push(compact.slice(index, index + 4));
  }
  return groups.join(' ');
}

/* ------------------------------------------------------------------ */
/* 登录表单                                                            */
/* ------------------------------------------------------------------ */

export interface LoginFormValues {
  password: string;
  code: string;
}

/** 按模式只校验需要的字段，返回第一条中文错误（`undefined` = 可以提交）。 */
export function validateLoginForm(info: LoginModeInfo, values: LoginFormValues): string | undefined {
  if (info.needsPassword && !values.password) return '请输入访问密码';
  if (info.needsCode) {
    if (!values.code) return '请输入验证器中的 6 位动态码';
    if (!isCompleteTotpCode(values.code)) return '动态码应为 6 位数字';
  }
  return undefined;
}

/** 请求体只带当前模式需要的字段（`LoginInput` 的两个字段都可选）。 */
export function buildLoginInput(info: LoginModeInfo, values: LoginFormValues): LoginInput {
  const input: LoginInput = {};
  if (info.needsPassword) input.password = values.password;
  if (info.needsCode) input.code = values.code;
  return input;
}

/* ------------------------------------------------------------------ */
/* 429 限流                                                            */
/* ------------------------------------------------------------------ */

/** 后端 detail 解析不出秒数时的兜底锁定时间（「仅动态码」窗口就是 60 秒）。 */
export const RATE_LIMIT_FALLBACK_SECONDS = 60;

const RETRY_SECONDS_PATTERN = /(\d+)\s*秒/;

/**
 * 从 429 的 detail 里取「请 N 秒后重试」的 N。解析失败按 60 秒处理，
 * 上限一小时，避免异常文案把按钮锁死到天荒地老。
 */
export function parseRetryAfterSeconds(message: string | undefined): number {
  if (!message) return RATE_LIMIT_FALLBACK_SECONDS;
  const match = RETRY_SECONDS_PATTERN.exec(message);
  if (!match) return RATE_LIMIT_FALLBACK_SECONDS;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return RATE_LIMIT_FALLBACK_SECONDS;
  return Math.min(Math.ceil(seconds), 3600);
}
