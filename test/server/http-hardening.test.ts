/**
 * HTTP 层加固的回归测试：安全响应头 / HSTS 判定、请求体上限、CSRF 兜底、
 * `/healthz` 匿名裁剪，以及 `/r` 载荷不进共享缓存。
 *
 * 与 `api.test.ts` 一样用 `createApp` + 临时 `DATA_DIR`，但只覆盖本轮新增的中间件，
 * 避免把业务断言重复一遍。
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../../src/server/app';
import { loadConfig } from '../../src/server/config';
import type { AppConfig } from '../../src/server/config';
import type { FetchedBytes, FetchedText, SubFetcher } from '../../src/server/contracts';
import { silentLogger } from '../../src/server/logger';
import { createStore, SourceCipher } from '../../src/server/store';
import type { RouteDeps } from '../../src/server/routes/deps';
import { deriveBaseUrl } from '../../src/server/util/urls';
import { appMeta, baseMeta, createFakeCatalog } from './fixtures';

const FIXTURE = fsSync.readFileSync(
  fileURLToPath(new URL('../../fixtures/airport-sample.yaml', import.meta.url)),
  'utf8',
);
const PASSWORD = 'passwd123';
const SECRET = 'test-secret-0123456789abcdef';
const SUB_URL = 'https://airport.example.com/api/v1/client/subscribe?token=topsecret-token';
const RULESET_KEY = 'blackmatrix7/YouTube';

/** 一个能登录的假机场：body 用 fixtures 里的样本，不碰网络。 */
function fakeFetcher(): SubFetcher {
  return {
    async fetchText(url: string, ua?: string): Promise<FetchedText> {
      return {
        status: 200,
        url,
        headers: {
          'content-type': 'text/yaml',
          'subscription-userinfo': 'upload=1; download=2; total=10; expire=1900000000',
        },
        body: FIXTURE,
        ua: ua ?? 'clash.meta',
      };
    },
    async fetchBytes(url: string, ua?: string): Promise<FetchedBytes> {
      return { status: 200, url, headers: {}, bytes: new Uint8Array([1, 2, 3]), ua: ua ?? 'clash.meta' };
    },
  };
}

/** 用 chunked（无 content-length）的流式请求体构造一个 `Request`。 */
function chunkedRequest(
  url: string,
  chunks: Uint8Array[],
  headers: Record<string, string>,
): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const init = { method: 'POST', body: stream, headers, duplex: 'half' } as RequestInit;
  return new Request(url, init);
}

const CSP_DIRECTIVES = [
  "default-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "manifest-src 'self'",
];

/** 断言响应带齐安全头（不含 HSTS：HTTP 环境不该下发）。 */
function expectSecurityHeaders(response: Response): void {
  const headers = response.headers;
  expect(headers.get('x-content-type-options')).toBe('nosniff');
  expect(headers.get('referrer-policy')).toBe('no-referrer');
  expect(headers.get('x-frame-options')).toBe('DENY');
  expect(headers.get('permissions-policy')).toBe(
    'geolocation=(), microphone=(), camera=(), payment=()',
  );
  expect(headers.get('x-robots-tag')).toBe('noindex, nofollow');
  const csp = headers.get('content-security-policy') ?? '';
  for (const directive of CSP_DIRECTIVES) {
    expect(csp, directive).toContain(directive);
  }
  expect(headers.get('strict-transport-security')).toBeNull();
}

let dataDir: string;
let config: AppConfig;
let app: Hono;
/** 与 `app` 共享 store，但 `trustProxy: true`（模拟反代部署）。 */
let trustedApp: Hono;
let cookie = '';

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slc-hardening-'));
  const staticDir = path.join(dataDir, 'public');
  await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><div id="root">SLC</div>', 'utf8');
  await fs.writeFile(path.join(staticDir, 'assets', 'app.js'), 'console.log("slc");', 'utf8');
  config = loadConfig(
    {
      PORT: '18081',
      DATA_DIR: dataDir,
      DIST_DIR: staticDir,
      APP_PASSWORD: PASSWORD,
      APP_SECRET: SECRET,
      SYNC_ON_START: 'false',
      SYNC_INTERVAL_HOURS: '12',
    },
    dataDir,
  );
  const cipher = new SourceCipher(SECRET);
  const store = createStore({ dataDir, cipher, logger: silentLogger() });
  await store.init();
  const catalog = createFakeCatalog([...baseMeta(), ...appMeta()], { payloads: true });
  await catalog.init();
  const deps: RouteDeps = {
    config,
    logger: silentLogger(),
    store,
    catalog,
    fetcher: fakeFetcher(),
    cipher,
  };
  app = createApp(deps);
  // `trustProxy` 由 `config.ts` 提供；这里直接覆盖，测反代部署下的采信行为。
  trustedApp = createApp({ ...deps, config: { ...config, trustProxy: true } });
});

afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('安全响应头', () => {
  it('GET / 与 GET /healthz 都带齐 CSP / nosniff / frame / referrer / robots，且不带 HSTS', async () => {
    for (const target of ['/', '/healthz']) {
      const response = await app.request(target);
      expect(response.status, target).toBe(200);
      expectSecurityHeaders(response);
    }
  });

  it('静态资源与 404 响应同样带安全头', async () => {
    expectSecurityHeaders(await app.request('/assets/app.js'));
    expectSecurityHeaders(await app.request('/sub/does-not-exist'));
    expectSecurityHeaders(await app.request('/api/nope'));
  });

  it('CSP 覆盖 frame-ancestors，且不引入 unsafe-inline/unsafe-eval', async () => {
    const response = await app.request('/');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
  });
});

describe('HSTS 只在 HTTPS 请求上下发', () => {
  it('trustProxy: true + x-forwarded-proto: https 时带 HSTS', async () => {
    const response = await trustedApp.request('/healthz', {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
  });

  it('同一实例上 http 请求不带 HSTS', async () => {
    const response = await trustedApp.request('/healthz', {
      headers: { 'x-forwarded-proto': 'http' },
    });
    expect(response.headers.get('strict-transport-security')).toBeNull();
  });

  it('trustProxy: false 时不采信 x-forwarded-proto', async () => {
    const response = await app.request('/healthz', {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(response.headers.get('strict-transport-security')).toBeNull();
  });
});

describe('请求体上限', () => {
  it('登录请求体超过 8 KB 直接 413', async () => {
    const response = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'x'.repeat(9 * 1024) }),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: string; detail?: string };
    expect(body.error).toBe('payload_too_large');
    expect(body.detail).toContain('8192');
  });

  it('正常大小的登录请求照常走完业务逻辑', async () => {
    const wrong = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'nope' }),
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ error: 'invalid_password' });

    const ok = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(ok.status).toBe(204);
    cookie = (ok.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect(cookie.startsWith('slc_session=')).toBe(true);
  });

  it('chunked 请求体（无 content-length）超限也 413', async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ password: 'y'.repeat(9 * 1024) }));
    const request = chunkedRequest('http://localhost/api/auth/login', [payload], {
      'content-type': 'application/json',
    });
    const response = await app.request(request);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'payload_too_large' });
  });

  it('chunked 请求体未超限时 body 被重建，下游仍能解析 JSON', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ password: PASSWORD }));
    const request = chunkedRequest('http://localhost/api/auth/login', [bytes], {
      'content-type': 'application/json',
    });
    const response = await app.request(request);
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toContain('slc_session=');
  });
});

describe('CSRF 兜底', () => {
  it('跨源 Origin 的登录请求 403', async () => {
    const response = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'bad_origin' });
  });

  it('同源 Origin 放行（走到业务逻辑，未登录是 401 而不是 403）', async () => {
    const response = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ password: 'nope' }),
    });
    expect(response.status).not.toBe(403);
    expect(response.status).toBe(401);
  });

  it('sec-fetch-site 为 cross-site/same-site 时 403，same-origin 放行', async () => {
    const cross = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ password: 'nope' }),
    });
    expect(cross.status).toBe(403);

    const sameSite = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' },
      body: JSON.stringify({ password: 'nope' }),
    });
    expect(sameSite.status).toBe(403);

    const sameOrigin = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ password: 'nope' }),
    });
    expect(sameOrigin.status).toBe(401);
  });

  it('两个头都缺失（curl / app.request）时放行', async () => {
    const response = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'nope' }),
    });
    expect(response.status).toBe(401);
  });

  it('只检查写方法：GET 带跨源 Origin 不受影响', async () => {
    const response = await app.request('/api/auth/me', {
      headers: { origin: 'https://evil.example' },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ authenticated: false });
  });

  it('trustProxy: true 时用 x-forwarded-host 做同源比对', async () => {
    const allowed = await trustedApp.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://panel.example.com',
        'x-forwarded-host': 'panel.example.com',
      },
      body: JSON.stringify({ password: 'nope' }),
    });
    expect(allowed.status).toBe(401);

    const blocked = await trustedApp.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example',
        'x-forwarded-host': 'panel.example.com',
      },
      body: JSON.stringify({ password: 'nope' }),
    });
    expect(blocked.status).toBe(403);
  });
});

describe('/healthz 匿名裁剪', () => {
  it('匿名只有 ok/version，没有 refresh/uptime', async () => {
    const response = await app.request('/healthz');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, version: '0.5.6' });
  });

  it('带会话时返回完整结构（refresh 仍在）', async () => {
    const response = await app.request('/healthz', { headers: { cookie } });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      version: string;
      uptime?: number;
      refresh?: { pending: number };
    };
    expect(body.ok).toBe(true);
    expect(body.version).toBe('0.5.6');
    expect(typeof body.uptime).toBe('number');
    expect(body.refresh).toBeDefined();
    expect(typeof body.refresh?.pending).toBe('number');
  });
});

describe('公共端点的缓存语义', () => {
  it('/r 载荷是 private，/sub 与 /p 保持 no-cache', async () => {
    const subscription = await app.request('/api/subscriptions', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'hardening', url: SUB_URL }),
    });
    expect(subscription.status).toBe(200);
    const subscriptionId = ((await subscription.json()) as { id: string }).id;

    const profile = await app.request('/api/profiles', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'hardening',
        subscriptionIds: [subscriptionId],
        groups: [
          {
            id: 'g-yt',
            name: 'YouTube',
            rulesetKeys: [RULESET_KEY],
            target: 'main',
            enabled: true,
            order: 10,
            includeIp: false,
          },
        ],
      }),
    });
    expect(profile.status).toBe(200);
    const token = ((await profile.json()) as { token: string }).token;

    const ruleset = await app.request(`/r/${token}/${encodeURIComponent(RULESET_KEY)}`);
    expect(ruleset.status).toBe(200);
    expect(ruleset.headers.get('cache-control')).toMatch(/^private/);

    const sub = await app.request(`/sub/${token}`);
    expect(sub.status).toBe(200);
    expect(sub.headers.get('cache-control')).toBe('no-cache');

    const provider = await app.request(`/p/${token}/${subscriptionId}`);
    expect(provider.status).toBe(200);
    expect(provider.headers.get('cache-control')).toBe('no-cache');
  });
});

describe('deriveBaseUrl 的转发头信任', () => {
  const headers = (extra: Record<string, string>): Headers =>
    new Headers({ host: 'real.example', ...extra });

  it('未开 TRUST_PROXY 时忽略 x-forwarded-*（挡 Host 头投毒）', () => {
    expect(
      deriveBaseUrl(headers({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example' }), 8080),
    ).toBe('http://real.example');
  });

  it('TRUST_PROXY 为真时才采信转发头', () => {
    expect(
      deriveBaseUrl(
        headers({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'slc.example.com' }),
        8080,
        { trustProxy: true },
      ),
    ).toBe('https://slc.example.com');
  });
});

