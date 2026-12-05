/**
 * `/api/profiles` routes: CRUD, token rotation and the non-persisted preview that
 * returns the generated YAML plus the duplicate/conflict report.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import { newProfileConfig } from '../../shared/constants';
import type {
  GroupTarget,
  PreviewResponse,
  Profile,
  ProfileConfig,
  ProfileGroup,
  ProfileOptions,
  RegionGroupConfig,
  UdpPolicy,
} from '../../shared/types';
import { renderProfile } from '../render/profile';
import { HttpError, parseJsonBody, parseOptionalJsonBody, parseQuery } from '../util/http';
import { newProfileId, newToken } from '../util/ids';
import type { RouteDeps } from './deps';
import {
  buildRenderInput,
  loadOverlayEntries,
  loadPayloads,
  payloadKeysToEmbed,
  profileUsedKeys,
  resolveBaseUrl,
  toProfileView,
} from './helpers';

// `main|auto|direct|reject|region:<key>` plus the legacy group link and the two
// per-subscription targets: `sub:<订阅id>` (select group) / `subauto:<订阅id>` (url-test).
const TARGET_PATTERN = /^(main|auto|direct|reject|region:[a-z]+|group:.+|sub:.+|subauto:.+)$/;

const groupSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(64),
  icon: z.string().trim().max(16).optional(),
  rulesetKeys: z.array(z.string().min(1)).max(64),
  target: z.string().regex(TARGET_PATTERN, 'target 无效'),
  enabled: z.boolean(),
  order: z.number().int().min(0).max(9999),
  includeIp: z.boolean(),
});

const regionSchema = z.object({
  key: z.enum(['hk', 'tw', 'jp', 'sg', 'us', 'kr', 'other']),
  name: z.string().trim().min(1).max(64),
  filter: z.string().min(1).max(256),
  enabled: z.boolean(),
  testUrl: z.string().url().optional(),
});

/**
 * Three-state UDP policy. Older clients still send a boolean — `true` meant "force on" and
 * `false` "force off" — so map those onto the explicit states; `inherit` (the new default)
 * is never the result of a boolean.
 */
const udpSchema = z
  .union([z.enum(['inherit', 'on', 'off']), z.boolean()])
  .transform((value): UdpPolicy => (typeof value === 'boolean' ? (value ? 'on' : 'off') : value));

const optionsSchema = z.object({
  mode: z.enum(['provider', 'inline', 'local']),
  udp: udpSchema,
  dropIp: z.boolean(),
  dedupe: z.boolean(),
  customRules: z.array(z.string()).max(500),
  tun: z.boolean(),
  processRules: z.boolean(),
  adBlock: z.boolean(),
  autoGroup: z.boolean(),
});

const configPatchSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  subscriptionIds: z.array(z.string().min(1)).max(50).optional(),
  groups: z.array(groupSchema).max(100).optional(),
  regions: z.array(regionSchema).max(20).optional(),
  options: optionsSchema.partial().optional(),
  overrides: z.record(z.unknown()).optional(),
});

const createSchema = z.object({
  name: z.string().trim().min(1, 'name 不能为空').max(64),
  subscriptionIds: z.array(z.string().min(1)).max(50).optional(),
  groups: z.array(groupSchema).max(100).optional(),
  regions: z.array(regionSchema).max(20).optional(),
  options: optionsSchema.partial().optional(),
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  config: configPatchSchema.optional(),
  subscriptionIds: z.array(z.string().min(1)).max(50).optional(),
  groups: z.array(groupSchema).max(100).optional(),
  regions: z.array(regionSchema).max(20).optional(),
  options: optionsSchema.partial().optional(),
});

const previewSchema = z.object({ config: configPatchSchema.optional() });

/** 「获取记录」列表的查询参数：默认最近 100 条，最多 500。 */
const fetchQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

type GroupInput = z.infer<typeof groupSchema>;
type RegionInput = z.infer<typeof regionSchema>;

function toProfileGroup(input: GroupInput): ProfileGroup {
  return {
    id: input.id,
    name: input.name,
    ...(input.icon ? { icon: input.icon } : {}),
    rulesetKeys: input.rulesetKeys,
    target: input.target as GroupTarget,
    enabled: input.enabled,
    order: input.order,
    includeIp: input.includeIp,
  };
}

function toRegionConfig(input: RegionInput): RegionGroupConfig {
  return {
    key: input.key,
    name: input.name,
    filter: input.filter,
    enabled: input.enabled,
    ...(input.testUrl ? { testUrl: input.testUrl } : {}),
  };
}

/**
 * Rebuild `options` explicitly instead of spreading the stored object: legacy keys
 * (e.g. the removed `perSubscriptionGroups`) must not survive the next save, and this
 * is the single place that decides which option keys a profile may carry.
 */
function pickOptions(base: ProfileOptions, patch: Partial<ProfileOptions> | undefined): ProfileOptions {
  const pick = <K extends keyof ProfileOptions>(key: K): ProfileOptions[K] =>
    patch?.[key] ?? base[key];
  return {
    mode: pick('mode'),
    udp: pick('udp'),
    dropIp: pick('dropIp'),
    dedupe: pick('dedupe'),
    customRules: [...pick('customRules')],
    tun: pick('tun'),
    processRules: pick('processRules'),
    adBlock: pick('adBlock'),
    autoGroup: pick('autoGroup'),
  };
}

function applyConfigPatch(base: ProfileConfig, patch: z.infer<typeof configPatchSchema>): ProfileConfig {
  const next: ProfileConfig = {
    ...base,
    groups: patch.groups ? patch.groups.map(toProfileGroup) : [...base.groups],
    regions: patch.regions ? patch.regions.map(toRegionConfig) : [...base.regions],
    options: pickOptions(base.options, patch.options),
  };
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.subscriptionIds) next.subscriptionIds = [...patch.subscriptionIds];
  if (patch.overrides) next.overrides = patch.overrides;
  return next;
}

function nowIso(): string {
  return new Date().toISOString();
}

function requireProfile(deps: RouteDeps, id: string): Profile {
  const profile = deps.store.profiles.get(id);
  if (!profile) throw new HttpError(404, 'not_found', `配置不存在: ${id}`);
  return profile;
}

async function buildPreview(
  deps: RouteDeps,
  profile: Profile,
  c: Context,
): Promise<PreviewResponse> {
  const baseUrl = resolveBaseUrl(c, deps.config);
  const input = buildRenderInput(deps, profile, baseUrl);
  const readyKeys = new Set(deps.catalog.ready());
  const embedKeys = payloadKeysToEmbed(profile, deps.catalog);
  const payloads = embedKeys.length > 0 ? await loadPayloads(deps.catalog, embedKeys) : undefined;
  const overlayEntries = await loadOverlayEntries(deps.catalog, profileUsedKeys(profile, deps.catalog));
  const rendered = renderProfile(input, {
    readyKeys,
    ...(payloads ? { payloads } : {}),
    ...(overlayEntries.size > 0 ? { overlayEntries } : {}),
  });
  // One render is the source of truth: the preview shows exactly what `/sub` serves.
  return {
    yaml: rendered.body,
    ruleCount: rendered.ruleCount,
    groups: rendered.groups,
    nodes: rendered.nodes,
    duplicatesRemoved: rendered.duplicatesRemoved,
    conflicts: rendered.conflicts,
    warnings: rendered.warnings,
  };
}

export function createProfileRoutes(deps: RouteDeps): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const baseUrl = resolveBaseUrl(c, deps.config);
    return c.json(deps.store.profiles.all().map((profile) => toProfileView(profile, deps, baseUrl)));
  });

  app.post('/', async (c) => {
    const body = await parseJsonBody(c, createSchema);
    const subscriptionIds = body.subscriptionIds ?? deps.store.subscriptions.all().map((sub) => sub.id);
    const config = newProfileConfig(body.name, subscriptionIds);
    const patch = configPatchSchema.parse({
      ...(body.groups ? { groups: body.groups } : {}),
      ...(body.regions ? { regions: body.regions } : {}),
      ...(body.options ? { options: body.options } : {}),
    });
    const timestamp = nowIso();
    const profile: Profile = {
      id: newProfileId(),
      name: body.name,
      token: newToken(),
      config: applyConfigPatch(config, patch),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await deps.store.profiles.put(profile);
    deps.logger.info('已创建配置', { id: profile.id, name: profile.name });
    return c.json(toProfileView(profile, deps, resolveBaseUrl(c, deps.config)), 200);
  });

  app.put('/:id', async (c) => {
    const current = requireProfile(deps, c.req.param('id'));
    const body = await parseJsonBody(c, updateSchema);
    const flat: z.infer<typeof configPatchSchema> = {
      ...(body.subscriptionIds ? { subscriptionIds: body.subscriptionIds } : {}),
      ...(body.groups ? { groups: body.groups } : {}),
      ...(body.regions ? { regions: body.regions } : {}),
      ...(body.options ? { options: body.options } : {}),
    };
    const patch = configPatchSchema.parse({ ...flat, ...body.config });
    const nextName = body.name ?? body.config?.name ?? current.name;
    const updated: Profile = {
      ...current,
      name: nextName,
      config: { ...applyConfigPatch(current.config, patch), name: nextName },
      updatedAt: nowIso(),
    };
    await deps.store.profiles.put(updated);
    return c.json(toProfileView(updated, deps, resolveBaseUrl(c, deps.config)));
  });

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    requireProfile(deps, id);
    await deps.store.profiles.remove(id);
    // 记录跟着配置一起删：配置都没了，还留着它的 IP 审计流水只是垃圾数据。
    try {
      await deps.store.fetchLog.clear(id);
    } catch (error) {
      deps.logger.warn('配置已删除，但获取记录清理失败', { id, error });
    }
    return c.body(null, 204);
  });

  app.post('/:id/preview', async (c) => {
    const current = requireProfile(deps, c.req.param('id'));
    const body = await parseOptionalJsonBody(c, previewSchema);
    let draft = current;
    if (body?.config) {
      draft = {
        ...current,
        config: { ...applyConfigPatch(current.config, body.config), name: body.config.name ?? current.name },
      };
    }
    return c.json(await buildPreview(deps, draft, c));
  });

  app.post('/:id/rotate-token', async (c) => {
    const current = requireProfile(deps, c.req.param('id'));
    const updated: Profile = { ...current, token: newToken(), updatedAt: nowIso() };
    await deps.store.profiles.put(updated);
    deps.logger.info('已轮换订阅 token', { id: updated.id });
    return c.json(toProfileView(updated, deps, resolveBaseUrl(c, deps.config)));
  });

  /**
   * 获取记录（谁拉走过这个分流配置）。只在登录态下可读 —— `/api/*` 已经由
   * `requireAuth` 守住，这里不再开任何公开入口。
   */
  app.get('/:id/fetches', (c) => {
    const profile = requireProfile(deps, c.req.param('id'));
    const { limit } = parseQuery(c, fetchQuerySchema);
    return c.json(deps.store.fetchLog.list(profile.id, limit));
  });

  app.delete('/:id/fetches', async (c) => {
    const profile = requireProfile(deps, c.req.param('id'));
    await deps.store.fetchLog.clear(profile.id);
    deps.logger.info('已清空获取记录', { id: profile.id });
    return c.body(null, 204);
  });

  return app;
}
