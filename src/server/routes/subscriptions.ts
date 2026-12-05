/**
 * `/api/subscriptions` routes: create (fetch + parse immediately), list, patch
 * (label/UA/auto refresh), replace the source (换源), refresh and delete.
 * Network/parse failures are persisted on the row and still answered with 200 so the UI
 * can show the reason.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { AUTO_REFRESH_LIMITS } from '../../shared/constants';
import { describeNodeFeatures } from '../../shared/node-features';
import { resolveAutoRefresh } from '../../shared/subscription';
import type { PreviewNode, Subscription, SubscriptionNodesResponse } from '../../shared/types';
import { parseSubscription } from '../parser';
import { refreshAndPersist, refreshSubscription, waitForRefresh } from '../services/refresh';
import { newSubscriptionId } from '../util/ids';
import { HttpError, parseJsonBody } from '../util/http';
import { maskUrl } from '../util/urls';
import type { RouteDeps } from './deps';
import { toSubscriptionView } from './helpers';

/** 上传的文件名只用于展示来源，长度与换行都要收紧（它会进 `sourceHint`）。 */
const fileNameSchema = z
  .string()
  .trim()
  .min(1, '文件名不能为空')
  .max(120, '文件名过长')
  .refine((value) => !/[\r\n]/.test(value), { message: '文件名不能包含换行' });

const createSchema = z
  .object({
    label: z.string().trim().min(1, 'label 不能为空').max(64),
    url: z.string().trim().min(1).optional(),
    content: z.string().min(1).optional(),
    fileName: fileNameSchema.optional(),
    ua: z.string().trim().max(256).optional(),
  })
  .refine((value) => Boolean(value.url) !== Boolean(value.content), {
    message: 'url 与 content 必须二选一',
  });

/**
 * Body of `PUT /:id/source`: every field optional — `label` / `ua` left out keep the
 * stored value, and exactly one of `url` / `content` replaces the source.
 */
const replaceSourceSchema = z
  .object({
    label: z.string().trim().min(1, 'label 不能为空').max(64).optional(),
    url: z.string().trim().min(1).optional(),
    content: z.string().min(1).optional(),
    fileName: fileNameSchema.optional(),
    ua: z.string().trim().max(256).optional(),
  })
  .refine((value) => Boolean(value.url) !== Boolean(value.content), {
    message: 'url 与 content 必须二选一',
  });

/** Bounds are enforced here so a typo in the UI surfaces as 400, not as a clamp. */
const autoRefreshSchema = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z
    .number()
    .int('间隔必须是整数分钟')
    .min(AUTO_REFRESH_LIMITS.min, `最短 ${AUTO_REFRESH_LIMITS.min} 分钟`)
    .max(AUTO_REFRESH_LIMITS.max, `最长 ${AUTO_REFRESH_LIMITS.max} 分钟`)
    .optional(),
});

const patchSchema = z.object({
  label: z.string().trim().min(1).max(64).optional(),
  ua: z.string().trim().max(256).optional(),
  autoRefresh: autoRefreshSchema.optional(),
});

function nowIso(): string {
  return new Date().toISOString();
}

function assertHttpUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'invalid_url', 'URL 无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'invalid_url', '只支持 http/https 订阅链接');
  }
}

/**
 * Display hint for a source: a masked URL, or the payload size tagged with how it arrived
 * (uploaded file vs. pasted text). Never leaks the URL or the payload itself.
 */
function sourceHintFor(source: { url?: string; content?: string; fileName?: string }): string {
  if (source.url) return maskUrl(source.url);
  const length = (source.content ?? '').length;
  return source.fileName
    ? `上传文件（${source.fileName} · ${length} 字符）`
    : `粘贴内容（${length} 字符）`;
}

export function createSubscriptionRoutes(deps: RouteDeps): Hono {
  const app = new Hono();

  app.get('/', (c) => c.json(deps.store.subscriptions.all().map(toSubscriptionView)));

  /**
   * Upstream nodes exactly as the airport sent them (no renaming, no dedupe, no merge —
   * that happens later, per profile). Only name/type/capabilities are returned: the
   * address, port and credentials stay on the server.
   */
  app.get('/:id/nodes', (c) => {
    const id = c.req.param('id');
    const subscription = deps.store.subscriptions.get(id);
    if (!subscription) throw new HttpError(404, 'not_found', `订阅不存在: ${id}`);
    const nodes: PreviewNode[] = (subscription.proxies ?? []).map((node) => ({
      name: node.name,
      type: node.type,
      subscription: subscription.label,
      features: describeNodeFeatures(node),
    }));
    const body: SubscriptionNodesResponse = {
      id: subscription.id,
      label: subscription.label,
      fetchedAt: subscription.lastFetchAt,
      nodes,
    };
    return c.json(body, 200);
  });

  app.post('/', async (c) => {
    const body = await parseJsonBody(c, createSchema);
    if (body.url) assertHttpUrl(body.url);
    const timestamp = nowIso();
    const subscription: Subscription = {
      id: newSubscriptionId(),
      label: body.label,
      sourceKind: body.url ? 'url' : 'paste',
      sourceEnc: deps.cipher.encrypt(body.url ?? body.content ?? ''),
      sourceHint: sourceHintFor(body),
      createdAt: timestamp,
      updatedAt: timestamp,
      status: 'unknown',
      proxyCount: 0,
    };
    if (body.ua) subscription.ua = body.ua;
    const refreshed = await refreshSubscription(deps, subscription);
    await deps.store.subscriptions.put(refreshed);
    return c.json(toSubscriptionView(refreshed), 200);
  });

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const current = deps.store.subscriptions.get(id);
    if (!current) throw new HttpError(404, 'not_found', `订阅不存在: ${id}`);
    const body = await parseJsonBody(c, patchSchema);
    // `sourceKind` never changes, so it is safe to validate against this snapshot.
    if (body.autoRefresh?.enabled === true && current.sourceKind !== 'url') {
      throw new HttpError(400, 'invalid_auto_refresh', '粘贴的配置没有订阅链接，无法自动更新');
    }

    // Patch the newest row: a refresh finishing right now must not be clobbered, and
    // a row deleted meanwhile answers 404 instead of being recreated. The auto-refresh
    // choice is merged against `latest` as well, so partial PATCHes cannot undo each
    // other (e.g. `{intervalMinutes}` racing `{enabled:true}`).
    const updated = await deps.store.subscriptions.patch(id, (latest) => {
      const previous = resolveAutoRefresh(latest.autoRefresh);
      const autoRefresh = body.autoRefresh
        ? resolveAutoRefresh({
            enabled: body.autoRefresh.enabled ?? previous.enabled,
            intervalMinutes: body.autoRefresh.intervalMinutes ?? previous.intervalMinutes,
          })
        : undefined;
      return {
        ...latest,
        updatedAt: nowIso(),
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.ua !== undefined ? { ua: body.ua } : {}),
        ...(autoRefresh ? { autoRefresh } : {}),
      };
    });
    if (!updated) throw new HttpError(404, 'not_found', `订阅不存在: ${id}`);
    return c.json(toSubscriptionView(updated));
  });

  /**
   * 换源：用新的订阅链接、上传的 YAML 或粘贴内容整体替换这条订阅的来源，并立即重新解析。
   *
   * 与 `PATCH /:id` 的分工：PATCH 只改展示/调度参数，`sourceKind` 不可变；换源是一次
   * 数据面替换，所以单独一个路由。内容先在本地解析校验，解析不到节点就 422 —— 传错文件
   * 绝不能把线上正在用的节点清空。
   */
  app.put('/:id/source', async (c) => {
    const id = c.req.param('id');
    if (!deps.store.subscriptions.get(id)) {
      throw new HttpError(404, 'not_found', `订阅不存在: ${id}`);
    }
    const body = await parseJsonBody(c, replaceSourceSchema);
    if (body.url) assertHttpUrl(body.url);
    if (body.content !== undefined) {
      const pulled = parseSubscription({ content: body.content });
      if (pulled.proxies.length === 0) {
        throw new HttpError(
          422,
          'no_proxies',
          `未从内容中解析到节点：${pulled.errors[0] ?? '未解析到节点'}`,
        );
      }
    }

    const sourceKind: Subscription['sourceKind'] = body.url ? 'url' : 'paste';
    const source = body.url ?? body.content ?? '';
    const sourceEnc = deps.cipher.encrypt(source);
    const sourceHint = sourceHintFor(body);

    // 先等掉正在跑的旧刷新：否则下面这次刷新会被去重成「还在解析旧来源」的 promise。
    await waitForRefresh(id, deps.logger);

    const replaced = await deps.store.subscriptions.patch(id, (latest) => {
      const next: Subscription = {
        ...latest,
        updatedAt: nowIso(),
        sourceKind,
        sourceEnc,
        sourceHint,
        ...(body.label !== undefined ? { label: body.label } : {}),
      };
      // ua: 不传 = 保留，传 '' = 清除，传其它 = 覆盖。
      if (body.ua !== undefined) {
        if (body.ua === '') delete next.ua;
        else next.ua = body.ua;
      }
      // 上传/粘贴的内容没有可抓取的地址：自动更新必须收敛成关闭（与 store 归一化同一套
      // 规则），但保留 `lastAutoRefreshAt` 作为历史。
      if (sourceKind !== 'url') {
        next.autoRefresh = { ...resolveAutoRefresh(latest.autoRefresh), enabled: false };
      }
      return next;
    });
    if (!replaced) throw new HttpError(404, 'not_found', `订阅不存在: ${id}`);

    const refreshed = await refreshAndPersist(deps, replaced);
    if (!refreshed) throw new HttpError(404, 'not_found', `订阅已被删除: ${id}`);
    return c.json(toSubscriptionView(refreshed));
  });

  app.post('/:id/refresh', async (c) => {
    const id = c.req.param('id');
    const current = deps.store.subscriptions.get(id);
    if (!current) throw new HttpError(404, 'not_found', `订阅不存在: ${id}`);
    // Deduplicated + persisted inside the service, so a scheduler pass cannot race it.
    // `undefined` means the row was deleted while the airport was being fetched.
    const refreshed = await refreshAndPersist(deps, current);
    if (!refreshed) throw new HttpError(404, 'not_found', `订阅已被删除: ${id}`);
    return c.json(toSubscriptionView(refreshed));
  });

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    if (!deps.store.subscriptions.get(id)) {
      throw new HttpError(404, 'not_found', `订阅不存在: ${id}`);
    }
    await deps.store.subscriptions.remove(id);
    return c.body(null, 204);
  });

  return app;
}
