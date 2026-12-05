/**
 * `/api/catalog` routes: the rule catalog listing (with aggregated counters), a
 * sync trigger, a preview of one ruleset's entries, and CRUD for custom rulesets.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { CATEGORY_LABELS, SOURCE_LABELS } from '../../shared/constants';
import type {
  CatalogResponse,
  RuleCategory,
  RuleSetMeta,
  RuleSource,
  SyncReport,
} from '../../shared/types';
import { CustomRuleSetError } from '../catalog/custom';
import { OverlayError } from '../catalog/overlay';
import { HttpError, parseJsonBody, parseOptionalJsonBody, parseQuery } from '../util/http';
import { extractPayloadEntries } from '../render/profile';
import { findBaseKeys } from '../render/rules';
import type { CustomRuleSetInput, CustomRuleSetPatch } from '../contracts';
import type { RouteDeps } from './deps';

const syncSchema = z.object({
  keys: z.array(z.string().min(1)).max(500).optional(),
  force: z.boolean().optional(),
});

const previewQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(30),
});

const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS) as RuleCategory[];
const SOURCE_ORDER = Object.keys(SOURCE_LABELS) as RuleSource[];

/** `base | streaming | ...` — the same list the UI renders, so an unknown category 400s. */
const categorySchema = z.enum(CATEGORY_ORDER as [RuleCategory, ...RuleCategory[]]);

const customCreateSchema = z.object({
  name: z.string().trim().min(1, '规则集名称不能为空').max(80, '规则集名称最多 80 个字符'),
  category: categorySchema.optional(),
  entries: z
    .array(z.string())
    .min(1, '规则条目不能为空')
    .max(10_000, '规则条目过多'),
});

const customUpdateSchema = z.object({
  name: z.string().trim().min(1, '规则集名称不能为空').max(80, '规则集名称最多 80 个字符').optional(),
  category: categorySchema.optional(),
  entries: z.array(z.string()).min(1, '规则条目不能为空').max(10_000, '规则条目过多').optional(),
});

/** `PUT /api/catalog/:key/overlay`：空数组表示清除，所以不设 `min`。 */
const overlaySchema = z.object({
  entries: z.array(z.string()).max(10_000, '规则条目过多'),
});

function buildCatalogResponse(deps: RouteDeps): CatalogResponse {
  const sets = deps.catalog.list();
  const categoryCounts = new Map<RuleCategory, number>();
  const sourceCounts = new Map<RuleSource, number>();
  for (const set of sets) {
    categoryCounts.set(set.category, (categoryCounts.get(set.category) ?? 0) + 1);
    sourceCounts.set(set.source, (sourceCounts.get(set.source) ?? 0) + 1);
  }
  const response: CatalogResponse = {
    sets,
    baseKeys: findBaseKeys(sets),
    categories: CATEGORY_ORDER.map((key) => ({
      key,
      label: CATEGORY_LABELS[key],
      count: categoryCounts.get(key) ?? 0,
    })),
    sources: SOURCE_ORDER.map((key) => ({
      key,
      label: SOURCE_LABELS[key],
      count: sourceCounts.get(key) ?? 0,
    })),
  };
  const lastSync = deps.catalog.lastSync();
  if (lastSync) response.lastSync = lastSync;
  return response;
}

/**
 * Map a custom-ruleset domain error onto the HTTP shape the UI understands:
 * validation failures are 400 with the Chinese message, an unknown key is 404.
 */
async function runCustomRuleset<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof CustomRuleSetError) {
      if (error.code === 'not_found') throw new HttpError(404, 'not_found', error.message);
      throw new HttpError(400, 'invalid_custom_ruleset', error.message);
    }
    throw error;
  }
}

/** 人工条目的错误映射：校验失败 / 写自定义规则集是 400，未知 key 是 404。 */
async function runOverlay<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof OverlayError) {
      if (error.code === 'not_found') throw new HttpError(404, 'not_found', error.message);
      throw new HttpError(400, 'invalid_overlay', error.message);
    }
    throw error;
  }
}

/** 人工条目只能加在目录里已有的规则集上：自定义规则集本身就是用户内容。 */
function requireOverlayTarget(deps: RouteDeps, key: string): RuleSetMeta {
  const meta = deps.catalog.get(key);
  if (!meta) throw new HttpError(404, 'not_found', `规则集不存在: ${key}`);
  if (meta.source === 'custom') {
    throw new HttpError(
      400,
      'invalid_overlay',
      `自定义规则集不支持人工条目，请直接编辑规则集: ${key}`,
    );
  }
  return meta;
}

export function createCatalogRoutes(deps: RouteDeps): Hono {
  const app = new Hono();

  app.get('/', (c) => c.json(buildCatalogResponse(deps)));

  app.post('/sync', async (c) => {
    const body = await parseOptionalJsonBody(c, syncSchema);
    const report: SyncReport = await deps.catalog.sync({
      ...(body?.keys ? { keys: body.keys } : {}),
      ...(body?.force !== undefined ? { force: body.force } : {}),
    });
    deps.logger.info('规则同步完成', {
      total: report.total,
      updated: report.updated,
      failed: report.failed,
    });
    return c.json(report);
  });

  /* --------------------------- custom rulesets -------------------------- */

  app.post('/custom', async (c) => {
    const body = await parseJsonBody(c, customCreateSchema);
    const input: CustomRuleSetInput = {
      name: body.name,
      ...(body.category ? { category: body.category } : {}),
      entries: body.entries,
    };
    const set: RuleSetMeta = await runCustomRuleset(() => deps.catalog.createCustom(input));
    deps.logger.info('已创建自定义规则集', { key: set.key, entries: set.entryCount });
    return c.json({ set }, 201);
  });

  app.put('/custom/:key', async (c) => {
    const key = decodeURIComponent(c.req.param('key'));
    const body = await parseJsonBody(c, customUpdateSchema);
    const patch: CustomRuleSetPatch = {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.category !== undefined ? { category: body.category } : {}),
      ...(body.entries !== undefined ? { entries: body.entries } : {}),
    };
    const set: RuleSetMeta = await runCustomRuleset(() => deps.catalog.updateCustom(key, patch));
    deps.logger.info('已更新自定义规则集', { key: set.key, entries: set.entryCount });
    return c.json({ set });
  });

  app.delete('/custom/:key', async (c) => {
    const key = decodeURIComponent(c.req.param('key'));
    const deleted = await deps.catalog.deleteCustom(key);
    if (!deleted) throw new HttpError(404, 'not_found', `自定义规则集不存在: ${key}`);
    deps.logger.info('已删除自定义规则集', { key });
    return c.json({ deleted: true });
  });

  /* ------------------------ ruleset overlays ------------------------- */

  app.get('/:key/overlay', async (c) => {
    const key = decodeURIComponent(c.req.param('key'));
    requireOverlayTarget(deps, key);
    return c.json(await deps.catalog.overlay(key));
  });

  app.put('/:key/overlay', async (c) => {
    const key = decodeURIComponent(c.req.param('key'));
    requireOverlayTarget(deps, key);
    const body = await parseJsonBody(c, overlaySchema);
    const view = await runOverlay(() => deps.catalog.setOverlay(key, body.entries));
    deps.logger.info('已更新规则集人工条目', { key, entries: view.entries.length });
    return c.json(view);
  });

  app.get('/:key/preview', async (c) => {
    const key = decodeURIComponent(c.req.param('key'));
    const meta = deps.catalog.get(key);
    if (!meta) throw new HttpError(404, 'not_found', `规则集不存在: ${key}`);
    const { limit } = parseQuery(c, previewQuerySchema);
    const overlay = await deps.catalog.overlay(key);
    const payload = await deps.catalog.payload(key);
    if (!payload) {
      return c.json({
        key,
        delivery: meta.delivery,
        entries: [] as string[],
        overlayEntries: overlay.entries,
        entryCount: meta.entryCount,
        synced: false,
        warnings: ['该规则集尚未同步，请先执行同步'],
      });
    }
    // `payload.body` 已经是「上游 + 人工」的合并结果（人工条目追加在末尾），limit 语义不变。
    const entries = payload.binary ? [] : extractPayloadEntries(payload.body).slice(0, limit);
    return c.json({
      key,
      delivery: payload.delivery,
      entries,
      overlayEntries: overlay.entries,
      entryCount: payload.entryCount,
      synced: true,
      warnings: payload.binary ? ['mrs 二进制规则集无法逐条展示'] : [],
    });
  });

  return app;
}
