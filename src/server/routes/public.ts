/**
 * Public endpoints (no login, the profile token is the credential):
 * `/sub/:token`, `/p/:token/:subId`, `/r/:token/:key` and `/healthz`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { FetchHit, FetchResult, Profile } from '../../shared/types';
import { isAuthenticated } from '../auth';
import { clientAddress } from '../config';
import { renderProfile } from '../render/profile';
import { renderProviderDocument } from '../render/provider';
import { pendingRefreshCount, revalidateIfStale } from '../services/refresh';
import { base64ToBytes } from '../util/base64';
import { describeClient, headerText } from '../util/client-info';
import { HttpError } from '../util/http';
import { newFetchId, shortHash } from '../util/ids';
import { formatUserInfo } from '../util/userinfo';
import { maskReferer, sanitizeFilename } from '../util/urls';
import type { AppRouteDeps, RouteDeps } from './deps';
import { buildRenderInput, loadOverlayEntries, loadPayloads, payloadKeysToEmbed, profileUsedKeys, resolveBaseUrl } from './helpers';

const YAML_CONTENT_TYPE = 'text/yaml; charset=utf-8';

function etagOf(parts: readonly (string | undefined)[]): string {
  return `"${shortHash(parts.map((part) => part ?? '').join('|'), 16)}"`;
}

function matchesIfNoneMatch(c: Context, etag: string): boolean {
  const header = c.req.header('if-none-match');
  if (!header) return false;
  return header
    .split(',')
    .map((value) => value.trim())
    .some((value) => value === etag || value === '*');
}

function contentDisposition(name: string): string {
  const safe = sanitizeFilename(name, 'sublink');
  const encoded = encodeURIComponent(`${safe.utf8}.yaml`);
  return `attachment; filename="${safe.ascii}.yaml"; filename*=UTF-8''${encoded}`;
}

function requireProfileByToken(deps: RouteDeps, token: string): Profile {
  const profile = deps.store.profiles.getByToken(token);
  if (!profile) throw new HttpError(404, 'not_found', '订阅链接无效');
  return profile;
}

/**
 * 记一条「成功拉取」。
 *
 * 只记 200 / 304：404（token 无效）和 `/p`、`/r` 都不算一次分流配置的拉取。
 * **这里绝不抛错** —— 审计日志写失败不能把订阅变成 500，客户端会因此丢掉节点；
 * 失败只 warn（消息经 logger 的 `redactText` 脱敏，不会带出 token）。
 */
async function trackFetch(
  deps: AppRouteDeps,
  c: Context,
  input: { profile: Profile; token: string; result: FetchResult; startedAt: number; bytes: number },
): Promise<void> {
  try {
    const address = clientAddress(c, deps.config);
    const ua = headerText(c.req.header('user-agent'), 200);
    const accept = headerText(c.req.header('accept'), 120);
    const { client, browser } = describeClient({ ua, accept });
    const acceptLanguage = headerText(c.req.header('accept-language'), 80);
    // Referer 可能自带一份订阅地址（浏览器从含链接的页面点开时），落盘前必须先掩掉。
    const referer = maskReferer(headerText(c.req.header('referer'), 400));
    const secFetchSite = headerText(c.req.header('sec-fetch-site'), 20);
    const secFetchMode = headerText(c.req.header('sec-fetch-mode'), 20);
    const hit: FetchHit = {
      id: newFetchId(),
      profileId: input.profile.id,
      at: new Date().toISOString(),
      result: input.result,
      ip: address.ip,
      ipSource: address.source,
      ...(address.forwardedFor ? { forwardedFor: address.forwardedFor } : {}),
      ...(ua ? { ua } : {}),
      client,
      browser,
      ...(accept ? { accept } : {}),
      ...(acceptLanguage ? { acceptLanguage } : {}),
      ...(referer ? { referer } : {}),
      ...(secFetchSite ? { secFetchSite } : {}),
      ...(secFetchMode ? { secFetchMode } : {}),
      withSession: isAuthenticated(c, deps.security, deps.config),
      durationMs: Math.round(performance.now() - input.startedAt),
      bytes: input.bytes,
      // 只留指纹：数据文件里不能再出现一份能直接当订阅链接用的凭据。
      tokenFp: shortHash(input.token, 8),
    };
    await deps.store.fetchLog.record(hit);
  } catch (error) {
    deps.logger.warn('获取记录写入失败（订阅已正常返回）', { error });
  }
}

export function createPublicRoutes(deps: AppRouteDeps): Hono {
  const app = new Hono();

  /**
   * Liveness plus the two background loops an operator may want to confirm from
   * outside the panel: in-flight refreshes and the auto-refresh schedule.
   *
   * 匿名请求只拿到 `{ ok, version }`：公网上没登录的人不该看到队列/调度细节；
   * 设置页带着会话轮询时才返回完整结构（refresh / auto）。
   */
  app.get('/healthz', (c) => {
    if (!isAuthenticated(c, deps.security, deps.config)) {
      return c.json({ ok: true, version: deps.config.version });
    }
    const auto = deps.autoRefresh?.status();
    return c.json({
      ok: true,
      version: deps.config.version,
      uptime: Math.round(process.uptime()),
      refresh: {
        pending: pendingRefreshCount(),
        ...(auto
          ? {
              auto: {
                timer: auto.timer,
                ticking: auto.ticking,
                tracked: auto.tracked,
                refreshed: auto.refreshed,
                failed: auto.failed,
                lastTickAt: auto.lastTickAt,
                lastRefreshAt: auto.lastRefreshAt,
              },
            }
          : {}),
      },
    });
  });

  app.get('/sub/:token', async (c) => {
    const startedAt = performance.now();
    const token = c.req.param('token');
    const profile = requireProfileByToken(deps, token);
    const baseUrl = resolveBaseUrl(c, deps.config);
    const input = buildRenderInput(deps, profile, baseUrl);
    // Keep nodes fresh while a client polls the subscription (rate-limited inside).
    for (const subscription of input.subscriptions) {
      const stored = deps.store.subscriptions.get(subscription.id);
      if (stored) revalidateIfStale(deps, stored);
    }
    const readyKeys = new Set(deps.catalog.ready());
    const embedKeys = payloadKeysToEmbed(profile, deps.catalog);
    const payloads = embedKeys.length > 0 ? await loadPayloads(deps.catalog, embedKeys) : undefined;
    // 人工条目：local/inline 模式要逐条内联（provider 模式的载荷已合并，传了也无害）。
    const overlayEntries = await loadOverlayEntries(deps.catalog, profileUsedKeys(profile, deps.catalog));
    const rendered = renderProfile(input, {
      readyKeys,
      ...(payloads ? { payloads } : {}),
      ...(overlayEntries.size > 0 ? { overlayEntries } : {}),
    });

    const stamps = input.subscriptions.map((subscription) => {
      const stored = deps.store.subscriptions.get(subscription.id);
      return `${subscription.id}:${stored?.lastFetchAt ?? ''}`;
    });
    // 人工条目变了，local/inline 的规则行也跟着变：ETag 必须变，否则客户端会一直拿 304。
    const overlayStamp = [...overlayEntries]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entries]) => `${key}:${entries.join('|')}`)
      .join('~');
    const etag = etagOf([profile.updatedAt, profile.token, ...stamps, overlayStamp]);
    const headers: Record<string, string> = {
      'content-type': YAML_CONTENT_TYPE,
      'profile-update-interval': '24',
      'cache-control': 'no-cache',
      etag,
      'content-disposition': contentDisposition(profile.name),
    };
    const userinfo = formatUserInfo(rendered.userinfo);
    if (userinfo) headers['subscription-userinfo'] = userinfo;
    if (matchesIfNoneMatch(c, etag)) {
      // 304 也是一次成功的拉取（客户端手里已是最新），只是没有交付字节。
      await trackFetch(deps, c, { profile, token, result: 'unchanged', startedAt, bytes: 0 });
      return c.body(null, 304, headers);
    }
    if (rendered.warnings.length > 0) {
      deps.logger.debug('订阅渲染提示', { warnings: rendered.warnings.length });
    }
    await trackFetch(deps, c, {
      profile,
      token,
      result: 'ok',
      startedAt,
      bytes: Buffer.byteLength(rendered.body, 'utf8'),
    });
    return c.body(rendered.body, 200, headers);
  });

  app.get('/p/:token/:subId', (c) => {
    const profile = requireProfileByToken(deps, c.req.param('token'));
    const subId = c.req.param('subId').replace(/\.(ya?ml)$/i, '');
    if (!profile.config.subscriptionIds.includes(subId)) {
      throw new HttpError(404, 'not_found', '配置未引用该订阅');
    }
    const subscription = deps.store.subscriptions.get(subId);
    if (!subscription) {
      throw new HttpError(404, 'not_found', '订阅不存在');
    }
    revalidateIfStale(deps, subscription);
    const body = renderProviderDocument({
      label: subscription.label,
      proxies: subscription.proxies ?? [],
      options: profile.config.options,
    });
    const etag = etagOf([profile.updatedAt, subscription.id, subscription.updatedAt, subscription.lastFetchAt]);
    const headers: Record<string, string> = {
      'content-type': YAML_CONTENT_TYPE,
      'cache-control': 'no-cache',
      etag,
    };
    if (matchesIfNoneMatch(c, etag)) return c.body(null, 304, headers);
    return c.body(body, 200, headers);
  });

  const serveRulePayload = async (c: Context): Promise<Response> => {
    const token = c.req.param('token') ?? '';
    const profile = requireProfileByToken(deps, token);
    const prefix = `/r/${token}/`;
    const rawKey = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : '';
    // A `.mrs` suffix asks for the compacted snapshot of a domain list (see `mrs.ts`);
    // without it we serve the normalized YAML the catalog synced.
    const wantsMrs = /\.mrs$/i.test(rawKey);
    const key = decodeURIComponent(rawKey.replace(/\.(ya?ml|mrs|list)$/i, ''));
    if (key === '') throw new HttpError(404, 'not_found', '缺少规则集 key');
    if (!profileUsedKeys(profile, deps.catalog).has(key)) {
      throw new HttpError(404, 'not_found', `配置未引用该规则集: ${key}`);
    }
    const payload = wantsMrs ? await deps.catalog.mrsPayload(key) : await deps.catalog.payload(key);
    if (!payload) {
      throw new HttpError(
        404,
        'not_synced',
        wantsMrs ? `规则集 ${key} 没有 mrs 快照` : `规则集 ${key} 尚未同步`,
      );
    }
    const isMrs = payload.binary || payload.delivery === 'mrs';
    const headers: Record<string, string> = {
      'content-type': isMrs ? 'application/octet-stream' : YAML_CONTENT_TYPE,
      // 规则载荷与 token 绑定（能取到就说明拿到了订阅令牌），不能进 CDN/共享缓存。
      'cache-control': 'private, max-age=3600',
      etag: `"${payload.sha}"`,
    };
    if (matchesIfNoneMatch(c, headers.etag ?? '')) return c.body(null, 304, headers);
    if (isMrs) {
      const view = base64ToBytes(payload.body);
      const buffer = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
      return c.body(buffer, 200, headers);
    }
    return c.body(payload.body, 200, headers);
  };

  app.get('/r/:token/:key', serveRulePayload);
  app.get('/r/:token/*', serveRulePayload);

  return app;
}
