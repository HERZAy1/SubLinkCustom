/**
 * API client: the only module that talks to the backend.
 * Same-origin credentials, JSON in/out, typed `ApiError`, and a 401 hook that
 * lets the app bounce back to the login screen.
 */
import type {
  CatalogResponse,
  FetchLogView,
  LoginLogView,
  PreviewResponse,
  ProfileConfig,
  ProfileView,
  RuleCategory,
  RuleDelivery,
  RuleSetMeta,
  RuleSetOverlayView,
  SubscriptionNodesResponse,
  SubscriptionView,
  SyncReport,
} from '@shared/types';
import type {
  ConfirmTotpDeviceInput,
  CreateTotpDeviceInput,
  CreateTotpDeviceResponse,
  LoginInput,
  LoginMode,
  LoginModeResponse,
  SecurityView,
  UpdateBasicAuthInput,
  UpdateLoginModeInput,
  UpdatePasswordInput,
} from '@shared/security';
import { ApiError, isAbortError } from './errors';

export { ApiError } from './errors';
export type { RuleSetOverlayView };

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

interface RequestOptions {
  method?: HttpMethod;
  /** Serialized as JSON when present. */
  body?: unknown;
  signal?: AbortSignal;
  /** Skip the global 401 handler (auth probes and the login call itself). */
  silentAuth?: boolean;
}

/* ------------------------------------------------------------------ */
/* Request plumbing                                                    */
/* ------------------------------------------------------------------ */

const NETWORK_ERROR = '无法连接后端服务，请确认服务已启动';

const unauthorizedHandlers = new Set<() => void>();

/** Register the app-level reaction to an expired session; returns an unsubscribe function. */
export function onUnauthorized(handler: () => void): () => void {
  unauthorizedHandlers.add(handler);
  return () => {
    unauthorizedHandlers.delete(handler);
  };
}

function notifyUnauthorized(): void {
  for (const handler of [...unauthorizedHandlers]) handler();
}

function statusMessage(status: number): string {
  if (status === 401) return '未登录或登录已过期';
  if (status === 403) return '没有访问权限';
  if (status === 404) return '接口不存在';
  if (status === 409) return '数据冲突，请刷新后重试';
  if (status === 429) return '操作过于频繁，请稍后再试';
  if (status >= 500) return `服务端错误（${status}）`;
  return `请求失败（${status}）`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Machine-readable error codes (`invalid_password`, `not_found`) vs. human text. */
const MACHINE_CODE = /^[a-z0-9][a-z0-9_.:-]*$/i;

async function readErrorPayload(response: Response): Promise<{ message: string; detail?: string }> {
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        const code = typeof parsed['error'] === 'string' ? parsed['error'] : undefined;
        const detail = typeof parsed['detail'] === 'string' ? parsed['detail'] : undefined;
        if (code) {
          // Backend convention: `error` is a code, `detail` is the human-readable text.
          if (detail && MACHINE_CODE.test(code)) return { message: detail };
          return detail ? { message: code, detail } : { message: code };
        }
      }
    } catch {
      /* body was not JSON */
    }
    const raw = text.replace(/\s+/g, ' ').trim().slice(0, 200);
    // Plain-text bodies (reverse-proxy pages, 5xx HTML) are noise as a headline:
    // keep the status message primary and the raw text as a detail.
    if (response.status >= 500) return { message: statusMessage(response.status), detail: raw };
    return { message: raw || statusMessage(response.status) };
  }
  return { message: statusMessage(response.status) };
}

async function send(path: string, options: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ApiError(NETWORK_ERROR, 0);
  }

  if (!response.ok) {
    const payload = await readErrorPayload(response);
    if (response.status === 401 && !options.silentAuth) notifyUnauthorized();
    throw new ApiError(payload.message, response.status, payload.detail);
  }
  return response;
}

async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const response = await send(path, options);
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  if (!text.trim()) throw new ApiError('服务端返回了空响应', response.status);
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed as T;
  } catch {
    throw new ApiError('服务端返回了无法解析的数据', response.status);
  }
}

async function requestVoid(path: string, options: RequestOptions = {}): Promise<void> {
  await send(path, options);
}

function idPath(segment: string): string {
  return encodeURIComponent(segment);
}

/* ------------------------------------------------------------------ */
/* Public request / response shapes (only the parts the UI needs)      */
/* ------------------------------------------------------------------ */

export interface CreateSubscriptionInput {
  label: string;
  /** Provide `url` or `content` — never both. */
  url?: string;
  content?: string;
  /** Name of the uploaded file; only with `content`, kept for the source hint. */
  fileName?: string;
  ua?: string;
}

/** Body of `PUT /api/subscriptions/:id/source` — replace the source, keep the rest. */
export interface ReplaceSubscriptionSourceInput {
  label?: string;
  /** Provide `url` or `content` — never both (the server answers 400 otherwise). */
  url?: string;
  content?: string;
  /** Name of the uploaded file; only with `content`. */
  fileName?: string;
  /** Omitted = keep the stored UA, `''` = clear it, anything else = overwrite. */
  ua?: string;
}

export interface UpdateSubscriptionInput {
  label?: string;
  ua?: string;
  /** Both halves are optional: the server merges them into the stored choice. */
  autoRefresh?: { enabled?: boolean; intervalMinutes?: number };
}

export interface UpdateProfileInput {
  name?: string;
  config?: ProfileConfig;
}

/** Body of `POST /api/catalog/custom` — one mihomo rule per entry, e.g. `DOMAIN-SUFFIX,x.ai`. */
export interface CreateCustomRulesetInput {
  name: string;
  /** Omitted means the server default category; the editor always sends one. */
  category?: RuleCategory;
  entries: string[];
}

/** Body of `PUT /api/catalog/custom/:key` — every field is optional (partial update). */
export interface UpdateCustomRulesetInput {
  name?: string;
  category?: RuleCategory;
  entries?: string[];
}

/** Response of both `POST /api/catalog/custom` and `PUT /api/catalog/custom/:key`. */
export interface CustomRulesetResponse {
  /** Metadata of the stored set; the catalog list is still read from `GET /api/catalog`. */
  set: RuleSetMeta;
}

/** Shape of `GET /api/catalog/:key/preview`. */
export interface RuleSetPreview {
  key: string;
  delivery: RuleDelivery;
  /** Merged list: the upstream payload plus the manual entries of the overlay. */
  entries: string[];
  entryCount: number;
  /** False when the payload was never synced to this server (the API always sends it). */
  synced: boolean;
  /** The manual slice of `entries` (`PUT /api/catalog/:key/overlay`), in insertion order. */
  overlayEntries?: string[];
}

export interface HealthInfo {
  reachable: boolean;
  ok: boolean;
  status: number;
  version?: string;
  bodyText: string;
}

/* ------------------------------------------------------------------ */
/* Endpoints                                                          */
/* ------------------------------------------------------------------ */

export const api = {
  auth: {
    /** Never triggers the 401 bounce: it is the boot probe itself. */
    me: () => requestJson<{ authenticated: boolean }>('/api/auth/me', { silentAuth: true }),
    /** Public login-method probe: tells the login page which fields to render. */
    mode: () => requestJson<LoginModeResponse>('/api/auth/mode', { silentAuth: true }),
    /** Body only carries the fields the current mode asks for (`password` / `code`). */
    login: (input: LoginInput) =>
      requestVoid('/api/auth/login', { method: 'POST', body: input, silentAuth: true }),
    logout: () => requestVoid('/api/auth/logout', { method: 'POST', silentAuth: true }),
  },

  /** 安全配置（设置页）：登录方式、口令、TOTP 设备与 HTTP 基本认证。 */
  security: {
    list: () => requestJson<SecurityView>('/api/security'),
    /** Every mutation below answers with the fresh `SecurityView`. */
    setMode: (mode: LoginMode) =>
      requestJson<SecurityView>('/api/security/mode', {
        method: 'PUT',
        body: { mode } satisfies UpdateLoginModeInput,
      }),
    /** 204: the caller re-reads the view (the password source may flip env → stored). */
    changePassword: (input: UpdatePasswordInput) =>
      requestVoid('/api/security/password', { method: 'PUT', body: input }),
    /** `secret` / `otpauthUri` come back exactly once, on creation. */
    createTotpDevice: (label: string) =>
      requestJson<CreateTotpDeviceResponse>('/api/security/totp/devices', {
        method: 'POST',
        body: { label } satisfies CreateTotpDeviceInput,
      }),
    confirmTotpDevice: (deviceId: string, code: string) =>
      requestJson<SecurityView>(`/api/security/totp/devices/${idPath(deviceId)}/confirm`, {
        method: 'POST',
        body: { code } satisfies ConfirmTotpDeviceInput,
      }),
    deleteTotpDevice: (deviceId: string) =>
      requestJson<SecurityView>(`/api/security/totp/devices/${idPath(deviceId)}`, { method: 'DELETE' }),
    setBasicAuth: (input: UpdateBasicAuthInput) =>
      requestJson<SecurityView>('/api/security/basic-auth', { method: 'PUT', body: input }),
    /** 登录记录：每次成功登录的来源、方式与客户端（`currentSessionFp` 标出当前会话）。 */
    logins: (limit = 100) => requestJson<LoginLogView>(`/api/security/logins?limit=${limit}`),
    clearLogins: () => requestVoid('/api/security/logins', { method: 'DELETE' }),
  },

  subscriptions: {
    list: () => requestJson<SubscriptionView[]>('/api/subscriptions'),
    create: (input: CreateSubscriptionInput) =>
      requestJson<SubscriptionView>('/api/subscriptions', { method: 'POST', body: input }),
    update: (id: string, patch: UpdateSubscriptionInput) =>
      requestJson<SubscriptionView>(`/api/subscriptions/${idPath(id)}`, { method: 'PATCH', body: patch }),
    /** 换源：整条来源被新链接/新内容替换，服务端立即重新解析。 */
    replaceSource: (id: string, input: ReplaceSubscriptionSourceInput) =>
      requestJson<SubscriptionView>(`/api/subscriptions/${idPath(id)}/source`, {
        method: 'PUT',
        body: input,
      }),
    refresh: (id: string) =>
      requestJson<SubscriptionView>(`/api/subscriptions/${idPath(id)}/refresh`, { method: 'POST' }),
    /** 查看节点：机场给的原样节点（名字 / 协议 / 技术栈，不含地址与端口）。 */
    nodes: (id: string) =>
      requestJson<SubscriptionNodesResponse>(`/api/subscriptions/${idPath(id)}/nodes`),
    remove: (id: string) => requestVoid(`/api/subscriptions/${idPath(id)}`, { method: 'DELETE' }),
  },

  catalog: {
    list: () => requestJson<CatalogResponse>('/api/catalog'),
    sync: (keys?: string[]) =>
      requestJson<SyncReport>('/api/catalog/sync', { method: 'POST', body: keys ? { keys } : {} }),
    /** Catalog keys contain a `/` (`source/slug`), so the whole key is one encoded segment. */
    preview: (key: string, limit = 30) =>
      requestJson<RuleSetPreview>(`/api/catalog/${idPath(key)}/preview?limit=${limit}`),
    /** Manual entries the user appended to an upstream ruleset. */
    getOverlay: (key: string) =>
      requestJson<RuleSetOverlayView>(`/api/catalog/${idPath(key)}/overlay`),
    /** Replace the whole manual list; `[]` clears it. */
    setOverlay: (key: string, entries: string[]) =>
      requestJson<RuleSetOverlayView>(`/api/catalog/${idPath(key)}/overlay`, {
        method: 'PUT',
        body: { entries },
      }),
    /** Create a user-authored ruleset (`source: 'custom'`). */
    createCustom: (input: CreateCustomRulesetInput) =>
      requestJson<CustomRulesetResponse>('/api/catalog/custom', { method: 'POST', body: input }),
    /** Patch a user-authored ruleset; `key` is the full catalog key (`custom/<slug>`). */
    updateCustom: (key: string, patch: UpdateCustomRulesetInput) =>
      requestJson<CustomRulesetResponse>(`/api/catalog/custom/${idPath(key)}`, {
        method: 'PUT',
        body: patch,
      }),
    deleteCustom: (key: string) => requestVoid(`/api/catalog/custom/${idPath(key)}`, { method: 'DELETE' }),
  },

  profiles: {
    list: () => requestJson<ProfileView[]>('/api/profiles'),
    create: (name: string) => requestJson<ProfileView>('/api/profiles', { method: 'POST', body: { name } }),
    update: (id: string, patch: UpdateProfileInput) =>
      requestJson<ProfileView>(`/api/profiles/${idPath(id)}`, { method: 'PUT', body: patch }),
    remove: (id: string) => requestVoid(`/api/profiles/${idPath(id)}`, { method: 'DELETE' }),
    preview: (id: string) =>
      requestJson<PreviewResponse>(`/api/profiles/${idPath(id)}/preview`, { method: 'POST' }),
    rotateToken: (id: string) =>
      requestJson<ProfileView>(`/api/profiles/${idPath(id)}/rotate-token`, { method: 'POST' }),
    /** 获取记录：谁成功拉取过这个分流配置（200 / 304 都算）。 */
    fetches: (id: string, limit = 100) =>
      requestJson<FetchLogView>(`/api/profiles/${idPath(id)}/fetches?limit=${limit}`),
    clearFetches: (id: string) =>
      requestVoid(`/api/profiles/${idPath(id)}/fetches`, { method: 'DELETE' }),
  },
};

/* ------------------------------------------------------------------ */
/* Health (outside /api, response shape is not guaranteed)            */
/* ------------------------------------------------------------------ */

function parseJsonOrUndefined(text: string): unknown {
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function extractVersion(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return undefined;
  for (const key of ['version', 'appVersion', 'commit', 'build'] as const) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** checkHealth: never throws — connection failures are reported as data. */
export async function checkHealth(): Promise<HealthInfo> {
  try {
    const response = await fetch('/healthz', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json, text/plain;q=0.9, */*;q=0.5' },
    });
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    const info: HealthInfo = {
      reachable: true,
      ok: response.ok,
      status: response.status,
      bodyText: text.slice(0, 400),
    };
    const version = extractVersion(parseJsonOrUndefined(text));
    if (version) info.version = version;
    return info;
  } catch {
    return { reachable: false, ok: false, status: 0, bodyText: '' };
  }
}
