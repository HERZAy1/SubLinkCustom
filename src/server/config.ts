/**
 * Runtime configuration: zod-validated environment variables plus the derived
 * filesystem paths every other module needs. Also owns the「公网模式」safety gate
 * (startup must fail on a weak password/secret) and the trusted-proxy policy that
 * decides the client IP and the cookie's `Secure` flag.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'hono';
import { z } from 'zod';
import { APP_DEFAULTS, FETCH_LOG_LIMITS, LOGIN_LOG_LIMITS } from '../shared/constants';
import type { FetchIpSource } from '../shared/types';
import { newSecret } from './util/ids';

/** 内置默认口令：只允许在本机调试用，公网模式一律拒绝。 */
const DEFAULT_PASSWORD = 'passwd123';
/** 公网模式的口令/密钥下限（字符数）。 */
const PUBLIC_PASSWORD_MIN_LENGTH = 12;
const PUBLIC_SECRET_MIN_LENGTH = 32;

const booleanish = z
  .union([z.boolean(), z.string()])
  .transform((value) => {
    if (typeof value === 'boolean') return value;
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
  });

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(APP_DEFAULTS.port),
  HOST: z.string().min(1).default('0.0.0.0'),
  DATA_DIR: z.string().min(1).default(APP_DEFAULTS.dataDir),
  APP_PASSWORD: z.string().min(1).default(DEFAULT_PASSWORD),
  APP_SECRET: z.string().min(16).optional(),
  PUBLIC_BASE_URL: z.string().url().optional(),
  SYNC_ON_START: booleanish.default(true),
  SYNC_INTERVAL_HOURS: z.coerce.number().positive().max(24 * 30).default(APP_DEFAULTS.ruleSyncCronHours),
  /** Allow outbound fetches to 198.18.0.0/15 (fake-IP range of a local TUN). */
  SSRF_ALLOW_FAKE_IP: booleanish.default(true),
  /** 仅当部署在反向代理后面时才开：采信 `x-forwarded-*` 等转发头。 */
  TRUST_PROXY: booleanish.default(false),
  /** 强制进入公网模式（明文 http 也对公网开放时才需要；https 的 PUBLIC_BASE_URL 会自动进）。 */
  PUBLIC_MODE: booleanish.default(false),
  APP_VERSION: z.string().min(1).default('0.5.6'),
  /** 保留多少条原始拉取记录（超出按 `at` 淘汰最旧的）。 */
  FETCH_LOG_MAX: z.coerce.number().int().min(100).max(20000).default(FETCH_LOG_LIMITS.max),
  /** 保留多少条访客聚合（超出按 `lastAt` 淘汰）。 */
  FETCH_LOG_VISITORS_MAX: z.coerce
    .number()
    .int()
    .min(100)
    .max(20000)
    .default(FETCH_LOG_LIMITS.visitorsMax),
  /** 保留多少条成功登录记录（超出按 `at` 淘汰最旧的）。 */
  LOGIN_LOG_MAX: z.coerce.number().int().min(100).max(20000).default(LOGIN_LOG_LIMITS.max),
  /** 保留多少条登录访客聚合（超出按 `lastAt` 淘汰）。 */
  LOGIN_LOG_VISITORS_MAX: z.coerce
    .number()
    .int()
    .min(100)
    .max(20000)
    .default(LOGIN_LOG_LIMITS.visitorsMax),
  /** Optional overrides for non-standard layouts. */
  DIST_DIR: z.string().min(1).optional(),
  CATALOG_MANIFEST: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  distDir: string;
  manifestPath: string;
  password: string;
  secret: string;
  /** True when `APP_SECRET` was missing and a throw-away secret was generated. */
  secretGenerated: boolean;
  publicBaseUrl?: string;
  /**
   * 公网模式：两种方式进入——`PUBLIC_BASE_URL` 是 **https** 地址（生产部署的常态），
   * 或显式设置 `PUBLIC_MODE=1`（明文 http 也对公网开放时才用）。该模式下启动前会做
   * 一轮口令/密钥体检，cookie 也换成 `__Host-` 名。——注意内网明文部署
   * （`PUBLIC_BASE_URL=http://…`）**不算**公网模式：浏览器在 http 下会丢弃
   * `__Host-` + `Secure` 的 cookie，登录会直接不可用。
   */
  publicMode: boolean;
  /** 公网模式的判定依据，给日志/报错用；非公网模式为 undefined。 */
  publicModeReason?: string;
  /** 采信 `x-forwarded-for` / `x-forwarded-proto`（部署在反向代理后面时打开）。 */
  trustProxy: boolean;
  syncOnStart: boolean;
  syncIntervalHours: number;
  ssrfAllowFakeIp: boolean;
  version: string;
  /** 「获取记录」原始条目上限（`FETCH_LOG_MAX`）。 */
  fetchLogMax: number;
  /** 「获取记录」访客聚合上限（`FETCH_LOG_VISITORS_MAX`）。 */
  fetchLogVisitorsMax: number;
  /** 「登录记录」条目上限（`LOGIN_LOG_MAX`）。 */
  loginLogMax: number;
  /** 「登录记录」访客聚合上限（`LOGIN_LOG_VISITORS_MAX`）。 */
  loginLogVisitorsMax: number;
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  cookieName: string;
  sessionTtlSeconds: number;
}

const SESSION_TTL_SECONDS = APP_DEFAULTS.sessionTtlSeconds;

function resolveManifestPath(explicit: string | undefined, cwd: string): string {
  if (explicit) return path.resolve(cwd, explicit);
  // The catalog module owns `catalog/catalog.json`; the build copies it into dist
  // (local builds land in `artifacts/dist`, installs in `<app>/dist`).
  const candidates = [
    path.join(cwd, 'catalog', 'catalog.json'),
    path.join(cwd, 'dist', 'catalog', 'catalog.json'),
    path.join(cwd, 'artifacts', 'dist', 'catalog', 'catalog.json'),
    path.join(cwd, 'catalog', 'manifest.json'),
    path.join(cwd, 'dist', 'catalog', 'manifest.json'),
    path.join(cwd, 'artifacts', 'dist', 'catalog', 'manifest.json'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]!;
}

/**
 * Where the built SPA lives. Installs put it in `<app>/dist/public`; a local
 * `node scripts/build.mjs` writes `artifacts/dist/public` (see scripts/build.mjs),
 * so accept both, preferring whichever actually exists.
 */
function resolveDistDir(explicit: string | undefined, cwd: string): string {
  if (explicit) return path.resolve(cwd, explicit);
  const candidates = [
    path.join(cwd, 'dist', 'public'),
    path.join(cwd, 'artifacts', 'dist', 'public'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[1]!;
}

/**
 * 数据目录里是否已经有「设置页改过的口令」。文件名与 `src/server/security/store.ts`
 * 的 `SECURITY_FILE_NAME` 保持一致（这里不 import 那个模块，避免 config → store →
 * config 的运行时依赖）。
 */
function hasStoredPassword(dataDir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'security.json'), 'utf8');
    const parsed = JSON.parse(raw) as { password?: { hash?: unknown } };
    const hash = parsed?.password?.hash;
    return typeof hash === 'string' && hash.length > 0;
  } catch {
    return false;
  }
}

/**
 * 公网模式的体检：任何一条不过就抛错（错误信息里写清怎么修）。本机开发不走这里，
 * 保持原来的宽松行为。
 */
function assertPublicModeSafe(
  env: z.infer<typeof envSchema>,
  secretGenerated: boolean,
  trigger: string,
  dataDir: string,
): void {
  const problems: string[] = [];
  // 设置页改过口令（security.json 里有摘要）时，环境变量里的 APP_PASSWORD 只是
  // 「reset-security.mjs 重置之后」的兜底，不再是实际生效的凭据，所以不再按弱口令拦截
  // ——否则「在面板里换成强口令、但 env 里还留着旧值」会让重启直接失败。
  const storedPassword = hasStoredPassword(dataDir);
  if (!storedPassword) {
    if (env.APP_PASSWORD === DEFAULT_PASSWORD) {
      problems.push(`APP_PASSWORD 还是内置默认值「${DEFAULT_PASSWORD}」`);
    } else if (env.APP_PASSWORD.length < PUBLIC_PASSWORD_MIN_LENGTH) {
      problems.push(
        `APP_PASSWORD 只有 ${env.APP_PASSWORD.length} 个字符（至少 ${PUBLIC_PASSWORD_MIN_LENGTH} 个）`,
      );
    }
  }
  if (secretGenerated) {
    problems.push('APP_SECRET 未设置（临时密钥每次重启都变，已加密的订阅源会解不开）');
  } else if (env.APP_SECRET !== undefined && env.APP_SECRET.length < PUBLIC_SECRET_MIN_LENGTH) {
    problems.push(
      `APP_SECRET 只有 ${env.APP_SECRET.length} 个字符（至少 ${PUBLIC_SECRET_MIN_LENGTH} 个）`,
    );
  }
  if (!storedPassword && env.APP_SECRET !== undefined && env.APP_SECRET === env.APP_PASSWORD) {
    problems.push('APP_PASSWORD 与 APP_SECRET 相同（密钥跟在口令后面泄露一次就全丢了）');
  }
  if (problems.length === 0) return;
  // 注意：日志器会把消息里的 URL 脱敏掉（`redactText`），所以这里只写判定条件，
  // 不写 PUBLIC_BASE_URL 的原始值，否则报错信息会被「***」吃掉半句。
  throw new Error(
    `公网模式安全检查未通过（触发条件：${trigger}）：${problems.join('；')}。` +
      '修法：在 .env 或环境文件（如 /etc/sublink-custom.env）里设置 ' +
      'APP_PASSWORD=<不少于 12 个字符、且不是内置默认值的口令>、' +
      'APP_SECRET=<openssl rand -hex 32 的输出，不少于 32 个字符，且不要和口令相同>，' +
      '然后重启服务。公网模式由「PUBLIC_BASE_URL 是 https 地址」或 PUBLIC_MODE=1 触发，' +
      '只在本机/内网调试时把 PUBLIC_BASE_URL 改成 http 地址（或删掉）即可跳过这轮检查。',
  );
}

function buildConfig(env: z.infer<typeof envSchema>, cwd: string): AppConfig {
  const secretGenerated = env.APP_SECRET === undefined;
  const dataDir = path.resolve(cwd, env.DATA_DIR);
  const publicBaseUrl = env.PUBLIC_BASE_URL ? env.PUBLIC_BASE_URL.replace(/\/+$/, '') : undefined;
  // 公网模式 = https 的对外地址（生产常态）或显式 PUBLIC_MODE=1。明文 http 的内网
  // 部署不算公网：`__Host-` + Secure 的 cookie 在 http 下会被浏览器丢弃。
  const httpsBase = publicBaseUrl !== undefined && publicBaseUrl.startsWith('https://');
  const publicMode = env.PUBLIC_MODE || httpsBase;
  // 公网模式先体检再组装：宁可启动即失败，也不要把默认口令暴露到公网。
  if (publicMode) {
    assertPublicModeSafe(
      env,
      secretGenerated,
      env.PUBLIC_MODE ? 'PUBLIC_MODE=1' : 'PUBLIC_BASE_URL 是 https 地址',
      dataDir,
    );
  }
  return {
    port: env.PORT,
    host: env.HOST,
    dataDir,
    distDir: resolveDistDir(env.DIST_DIR, cwd),
    manifestPath: resolveManifestPath(env.CATALOG_MANIFEST, cwd),
    password: env.APP_PASSWORD,
    secret: env.APP_SECRET ?? newSecret(),
    secretGenerated,
    publicBaseUrl,
    publicMode,
    publicModeReason: env.PUBLIC_MODE
      ? 'PUBLIC_MODE=1'
      : httpsBase
        ? 'PUBLIC_BASE_URL 是 https 地址'
        : undefined,
    trustProxy: env.TRUST_PROXY,
    syncOnStart: env.SYNC_ON_START,
    syncIntervalHours: env.SYNC_INTERVAL_HOURS,
    ssrfAllowFakeIp: env.SSRF_ALLOW_FAKE_IP,
    version: env.APP_VERSION,
    fetchLogMax: env.FETCH_LOG_MAX,
    fetchLogVisitorsMax: env.FETCH_LOG_VISITORS_MAX,
    loginLogMax: env.LOGIN_LOG_MAX,
    loginLogVisitorsMax: env.LOGIN_LOG_VISITORS_MAX,
    logLevel: env.LOG_LEVEL,
    cookieName: publicMode ? APP_DEFAULTS.publicSessionCookie : APP_DEFAULTS.sessionCookie,
    sessionTtlSeconds: SESSION_TTL_SECONDS,
  };
}

/**
 * Load configuration from the environment. Empty strings are treated as unset so
 * `APP_SECRET=` in a systemd unit does not silently weaken the key.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): AppConfig {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.trim() === '') continue;
    cleaned[key] = value;
  }
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`环境变量配置无效: ${detail}`);
  }
  return buildConfig(parsed.data, cwd);
}

/** 逗号分隔的转发头只取第一个值（`x-forwarded-for: client, proxy1, proxy2`）。 */
function firstForwardedValue(raw: string | undefined): string | undefined {
  const first = raw?.split(',')[0]?.trim();
  return first !== undefined && first.length > 0 ? first : undefined;
}

/** `@hono/node-server` 把 `IncomingMessage` 挂在 `c.env.incoming` 上。 */
interface ConnectionEnv {
  incoming?: {
    socket?: { remoteAddress?: string };
    connection?: { remoteAddress?: string };
  };
  remoteAddress?: string;
}

/** 传输层对端地址；测试里 `app.request()` 没有 socket，返回 undefined。 */
function connectionAddress(c: Context): string | undefined {
  const env = c.env as ConnectionEnv | undefined;
  const candidates = [
    env?.incoming?.socket?.remoteAddress,
    env?.incoming?.connection?.remoteAddress,
    env?.remoteAddress,
  ];
  return candidates.find((value): value is string => typeof value === 'string' && value.length > 0);
}

/** 双栈 socket 上的 IPv4 会写成 `::ffff:1.2.3.4`，归一化免得同一来源被拆成两个桶。 */
function normalizeAddress(address: string): string {
  const trimmed = address.trim();
  return trimmed.toLowerCase().startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

/** 请求来源的完整描述：给「获取记录」用，`clientIp` 只用它的 `ip`。 */
export interface ClientAddress {
  ip: string;
  source: FetchIpSource;
  /**
   * 原始 `x-forwarded-for` 链（截断 200 字符）。只有可信代理下才有意义 ——
   * 没有可信代理时这个头是客户端自己写的，记下来只会误导核对。
   */
  forwardedFor?: string;
}

/**
 * 请求来源 IP + 它出自哪个头/连接。只有 `TRUST_PROXY=1` 时才采信转发头：没有可信
 * 代理时任何人都能随便填 `x-forwarded-for`，采信它等于让攻击者自己挑限流桶。
 */
export function clientAddress(c: Context, config: AppConfig): ClientAddress {
  if (config.trustProxy) {
    const forwardedChain = c.req.header('x-forwarded-for');
    const fromForwarded = firstForwardedValue(forwardedChain);
    const fromCf = firstForwardedValue(c.req.header('cf-connecting-ip'));
    const fromRealIp = firstForwardedValue(c.req.header('x-real-ip'));
    if (fromForwarded !== undefined) {
      // 原始链整段保留（截断），核对时能看出请求穿过了几层代理。
      const chain = forwardedChain?.trim();
      return {
        ip: normalizeAddress(fromForwarded),
        source: 'x-forwarded-for',
        ...(chain ? { forwardedFor: chain.slice(0, 200) } : {}),
      };
    }
    if (fromCf !== undefined) return { ip: normalizeAddress(fromCf), source: 'cf-connecting-ip' };
    if (fromRealIp !== undefined) return { ip: normalizeAddress(fromRealIp), source: 'x-real-ip' };
  }
  const address = connectionAddress(c);
  return { ip: address === undefined ? 'unknown' : normalizeAddress(address), source: 'socket' };
}

/**
 * 请求来源 IP，登录限流按它分桶。只有 `TRUST_PROXY=1` 时才采信转发头：没有可信
 * 代理时任何人都能随便填 `x-forwarded-for`，采信它等于让攻击者自己挑限流桶。
 */
export function clientIp(c: Context, config: AppConfig): string {
  return clientAddress(c, config).ip;
}

/**
 * 请求是否走 https（决定 cookie 的 `Secure`）。与 `clientIp` 共用同一份信任策略：
 * 不可信模式下只认 `c.req.url` 的协议，绝不看 `x-forwarded-proto`。
 */
export function isSecureRequest(c: Context, config: AppConfig): boolean {
  if (config.trustProxy) {
    const forwarded = firstForwardedValue(c.req.header('x-forwarded-proto'));
    if (forwarded !== undefined) return forwarded.toLowerCase() === 'https';
  }
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
}
