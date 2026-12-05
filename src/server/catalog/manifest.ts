/**
 * Rule catalog manifest (`catalog/catalog.json`).
 *
 * The manifest is the single source of truth for *which* upstream rulesets exist,
 * how they are delivered and how they are grouped in the picker. It is authored by
 * hand and kept honest by `scripts/gen-catalog.mjs --verify` (every `upstreamPath`
 * must answer 200 on jsDelivr).
 *
 * Validation is done with zod so a malformed manifest fails loudly at `init()`
 * instead of serving a half-broken catalog.
 */
import { z } from 'zod';
import type { RuleCategory, RuleDelivery, RuleKind, RuleSetMeta, RuleSource } from '../../shared/types.js';

export const RULE_SOURCES: readonly RuleSource[] = [
  'blackmatrix7',
  'loyalsoldier',
  'meta-rules',
  'builtin',
  'custom',
] as const;

export const RULE_CATEGORIES: readonly RuleCategory[] = [
  'base',
  'streaming',
  'ai',
  'social',
  'game',
  'dev',
  'shopping',
  'finance',
  'news',
  'office',
  'cloud',
  'other',
] as const;

export const RULE_DELIVERIES: readonly RuleDelivery[] = [
  'yaml-domain',
  'yaml-ipcidr',
  'yaml-classical',
  'mrs',
] as const;

/**
 * Which deliveries are legitimate for which source. Encoding this in the manifest
 * validator catches the classic mistake of pointing a "domain" delivery at a
 * blackmatrix7 `classical` file (or a yaml delivery at a binary `.mrs`).
 */
export const DELIVERY_BY_SOURCE: Record<RuleSource, readonly RuleDelivery[]> = {
  blackmatrix7: ['yaml-classical'],
  loyalsoldier: ['yaml-domain', 'yaml-ipcidr', 'yaml-classical'],
  'meta-rules': ['mrs'],
  builtin: ['yaml-domain', 'yaml-ipcidr', 'yaml-classical', 'mrs'],
  custom: ['yaml-domain', 'yaml-ipcidr', 'yaml-classical', 'mrs'],
};

const behaviorSchema = z.enum(['domain', 'ipcidr', 'classical']);

const KEY_PATTERN = /^[a-z][a-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._!@+-]*$/;

const setSchema = z
  .object({
    /** `<source>/<slug>`, e.g. `blackmatrix7/YouTube`. */
    key: z.string().min(3).max(120).regex(KEY_PATTERN, 'key must look like "<source>/<slug>"'),
    name: z.string().min(1).max(80),
    source: z.enum(['blackmatrix7', 'loyalsoldier', 'meta-rules', 'builtin', 'custom']),
    category: z.enum([
      'base',
      'streaming',
      'ai',
      'social',
      'game',
      'dev',
      'shopping',
      'finance',
      'news',
      'office',
      'cloud',
      'other',
    ]),
    icon: z.string().min(1).max(16).optional(),
    upstreamPath: z
      .string()
      .min(1)
      .max(240)
      .refine((p) => !p.startsWith('/') && !p.includes('..'), 'upstreamPath must be repo-relative'),
    delivery: z.enum(['yaml-domain', 'yaml-ipcidr', 'yaml-classical', 'mrs']),
    /** Required for `mrs` (the binary carries its own header, we need it up-front). */
    behavior: behaviorSchema.optional(),
    /** Derived from `delivery`/`behavior`; only stored so `--write` can cache it. */
    kind: z.enum(['domain', 'ipcidr', 'classical']).optional(),
    notes: z.string().max(400).optional(),
    overlays: z.array(z.string().min(3).max(120)).max(8).optional(),
    defaultTarget: z.string().min(1).max(60).optional(),
    hidden: z.boolean().optional(),
    /** Advisory numbers filled in by `scripts/gen-catalog.mjs --write`. */
    entryCount: z.number().int().min(0).optional(),
    upstreamUpdatedAt: z.string().min(4).max(40).optional(),
  })
  .strict();

const fileSchema = z
  .object({
    version: z.literal(1),
    generatedAt: z.string().min(4).optional(),
    sets: z.array(setSchema).min(1),
  })
  .passthrough();

export type ManifestSet = z.infer<typeof setSchema>;
export type CatalogManifest = z.infer<typeof fileSchema>;

/** Error thrown for a structurally invalid manifest; the message is user-facing. */
export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestError';
  }
}

/** mihomo `behavior` implied by the delivery (for `mrs` the manifest declares it). */
export function behaviorOf(
  set: Pick<ManifestSet, 'delivery' | 'behavior'>,
): 'domain' | 'ipcidr' | 'classical' {
  switch (set.delivery) {
    case 'yaml-domain':
      return 'domain';
    case 'yaml-ipcidr':
      return 'ipcidr';
    case 'yaml-classical':
      return 'classical';
    case 'mrs':
      return set.behavior ?? 'domain';
    default:
      return 'classical';
  }
}

/**
 * Kind implied by the delivery (and, for mrs, the behavior). `RuleKind` and
 * `behavior` share the same three values, so this is a rename rather than a mapping.
 */
export function kindOf(set: Pick<ManifestSet, 'delivery' | 'behavior'>): RuleKind {
  return behaviorOf(set);
}

/**
 * Parse + validate a manifest object. Throws `ManifestError` with a message that
 * points at the offending set, so a bad hand edit is easy to find.
 */
export function parseManifest(input: unknown): CatalogManifest {
  const parsed = fileSchema.safeParse(input);
  if (!parsed.success) {
    throw new ManifestError(`invalid catalog manifest: ${formatZodError(parsed.error)}`);
  }
  const manifest = parsed.data;

  const byKey = new Map<string, ManifestSet>();
  const byPath = new Map<string, string>();
  for (const set of manifest.sets) {
    if (byKey.has(set.key)) {
      throw new ManifestError(`duplicate key in catalog manifest: ${set.key}`);
    }
    byKey.set(set.key, set);

    const source = set.source;
    if (!set.key.startsWith(`${source}/`)) {
      throw new ManifestError(`key "${set.key}" must be prefixed with its source "${source}/"`);
    }
    const allowed = DELIVERY_BY_SOURCE[source];
    if (!allowed.includes(set.delivery)) {
      throw new ManifestError(
        `set "${set.key}": delivery "${set.delivery}" is not valid for source "${source}" (allowed: ${allowed.join(', ')})`,
      );
    }
    if (set.delivery === 'mrs' && !set.behavior) {
      throw new ManifestError(`set "${set.key}": delivery "mrs" requires an explicit behavior`);
    }
    if (set.delivery !== 'mrs' && set.behavior && set.behavior !== kindOf(set)) {
      throw new ManifestError(
        `set "${set.key}": behavior "${set.behavior}" conflicts with delivery "${set.delivery}"`,
      );
    }
    const pathKey = `${source}:${set.upstreamPath}`;
    const owner = byPath.get(pathKey);
    if (owner) {
      throw new ManifestError(
        `sets "${owner}" and "${set.key}" point at the same upstream file "${set.upstreamPath}"`,
      );
    }
    byPath.set(pathKey, set.key);
  }

  for (const set of manifest.sets) {
    for (const overlay of set.overlays ?? []) {
      if (overlay === set.key) {
        throw new ManifestError(`set "${set.key}" lists itself as an overlay`);
      }
      if (!byKey.has(overlay)) {
        throw new ManifestError(`set "${set.key}" overlays unknown set "${overlay}"`);
      }
    }
  }

  return manifest;
}

/** Convert a manifest entry into the shared `RuleSetMeta` shape (state-free). */
export function manifestSetToMeta(set: ManifestSet): RuleSetMeta {
  const meta: RuleSetMeta = {
    key: set.key,
    name: set.name,
    source: set.source,
    category: set.category,
    upstreamPath: set.upstreamPath,
    delivery: set.delivery,
    kind: kindOf(set),
    entryCount: set.entryCount ?? 0,
  };
  if (set.icon) meta.icon = set.icon;
  if (set.behavior) meta.behavior = set.behavior;
  if (set.notes) meta.notes = set.notes;
  if (set.overlays) meta.overlays = [...set.overlays];
  if (set.defaultTarget) meta.defaultTarget = set.defaultTarget as RuleSetMeta['defaultTarget'];
  if (set.hidden) meta.hidden = true;
  if (set.upstreamUpdatedAt) meta.upstreamUpdatedAt = set.upstreamUpdatedAt;
  return meta;
}

/** Short, single-line rendering of a zod error for CLI output / thrown messages. */
export function formatZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 8)
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ');
}
