/**
 * Rule payload normalizer.
 *
 * Everything here is a pure function: raw upstream text/bytes in, a mihomo-ready
 * payload out. No IO, no clock, no globals — the sync layer owns all of that.
 *
 * Four deliveries are supported (see `RuleDelivery` in `src/shared/types.ts`):
 *
 *  - `yaml-classical` — blackmatrix7 `.yaml`: a `payload:` list of full rule
 *    strings with mixed types. We keep a strict type whitelist, lowercase domain
 *    values, validate values, drop everything we do not understand and count it.
 *  - `yaml-domain` — Loyalsoldier domain `.txt`: a `payload:` list of bare values
 *    (`google.com`, `+.google.com`, `*.google.com`). Values are kept verbatim,
 *    because mihomo's `domain` behavior interprets them, we only trim/dedupe.
 *  - `yaml-ipcidr` — Loyalsoldier CIDR `.txt`: a `payload:` list of CIDRs. Invalid
 *    lines are dropped and counted.
 *  - `mrs` — MetaCubeX binary rulesets. Never parsed: base64-encoded verbatim,
 *    entry count is unknown (reported as 0, the UI hides it).
 *
 * Both YAML flavours are re-emitted through `yaml.stringify({ payload })`, so the
 * output always has the same shape regardless of what the upstream header looked
 * like (`# comment` blocks are optional and are not carried over).
 */
import { parse as parseYamlDocument, stringify as stringifyYaml } from 'yaml';
import type { RuleDelivery, RuleKind } from '../../shared/types.js';

/** mihomo `behavior` value that the produced payload must be served with. */
export type RuleBehavior = 'domain' | 'ipcidr' | 'classical';

/**
 * Rule types kept inside a `classical` payload. Anything else (URL-REGEX,
 * DST-PORT, AND/OR/NOT, unknown future types, ...) is dropped and counted so the
 * sync report can show `dropped` numbers instead of silently poisoning a group.
 */
export const CLASSICAL_RULE_TYPES: ReadonlySet<string> = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-REGEX',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-ASN',
  'PROCESS-NAME',
  'PROCESS-PATH',
  'GEOIP',
]);

/** Domain-typed values are matched against a lowercased host by mihomo, so lowercase them. */
const LOWERCASE_VALUE_TYPES: ReadonlySet<string> = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
]);

/** Types whose value must be a CIDR (prefix length checked against the family). */
const CIDR_VALUE_TYPES: ReadonlySet<string> = new Set(['IP-CIDR', 'IP-CIDR6']);

/** Types that are allowed to carry a trailing `no-resolve` style flag. */
const OPTION_VALUE_TYPES: ReadonlySet<string> = new Set([
  'IP-CIDR',
  'IP-CIDR6',
  'IP-ASN',
  'GEOIP',
]);

/** Trailing flags we accept verbatim; anything else after the value is discarded. */
const KNOWN_RULE_OPTIONS: ReadonlySet<string> = new Set(['no-resolve', 'src']);

/**
 * Corrupt-data guard, not a client-size policy.
 *
 * The client-side ceiling (design doc §4.4: "> 200k entries → convert to mrs or
 * refuse") belongs to the renderer, which merged several sets into one group
 * payload. The catalog mirrors upstream truthfully: Loyalsoldier's `reject.txt`
 * really is ~204k entries / 5.9 MB today, and the UI shows the number so the user
 * can decide (the docs recommend `meta-rules/geosite-category-ads-all` instead).
 */
export const MAX_ENTRIES = 400_000;

export interface NormalizeResult {
  ok: boolean;
  /** Present when `ok === false`; safe to log (never contains credentials). */
  error?: string;
  delivery: RuleDelivery;
  kind: RuleKind;
  behavior: RuleBehavior;
  /** `true` for mrs: `body` is base64 text, not YAML. */
  binary: boolean;
  /** Payload file content: YAML text, or base64 of the binary for `mrs`. */
  body: string;
  /** Normalized entry count; `0` means "unknown" (mrs only) and is hidden by the UI. */
  entryCount: number;
  /** Dropped entries grouped by `TYPE` or `invalid:TYPE`. */
  dropped: Record<string, number>;
  droppedCount: number;
  /** Entries removed because an identical line/value already appeared. */
  deduped: number;
  /** Parsed from the upstream `# UPDATED:` header, when the file carries one. */
  upstreamUpdatedAt?: string;
}

export interface NormalizeOptions {
  delivery: RuleDelivery;
  /**
   * mihomo behavior recorded for `mrs` payloads (the binary file carries its own
   * header, but the catalog needs to know it up-front to pick a `behavior:`).
   */
  behavior?: RuleBehavior;
  /** Override the entry ceiling (tests use small values). */
  maxEntries?: number;
}

/* ------------------------------------------------------------------ */
/* payload extraction                                                  */
/* ------------------------------------------------------------------ */

/** Matches the `payload:` key of a Clash rule-provider document. */
const PAYLOAD_KEY = /^\s*payload\s*:\s*(?:#.*)?$/;
/** Matches a list item: `- value` (the only shape upstream sources use). */
const PAYLOAD_ITEM = /^-(?:\s+(.*))?$/;

/**
 * Fast line scanner for the `payload:` block.
 *
 * Loyalsoldier's `reject.txt` is 5.9 MB / 110k entries; a full YAML parse costs
 * seconds, while this scanner costs milliseconds. It returns `undefined` as soon
 * as the document does not look like a flat `key: [strings]` block, in which case
 * the caller falls back to the real YAML parser.
 */
export function scanPayloadLines(raw: string): string[] | undefined {
  const lines = raw.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (PAYLOAD_KEY.test(line)) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return undefined;

  const values: string[] = [];
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!line.trim()) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue;
    const item = PAYLOAD_ITEM.exec(trimmed);
    // Not a list item (nested map, block scalar, ...) — hand over to the YAML parser.
    if (!item) return undefined;
    const value = unquoteYamlScalar((item[1] ?? '').trim());
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

/** Strip YAML quoting from a plain scalar; `undefined` means "unsupported, bail out". */
function unquoteYamlScalar(value: string): string | undefined {
  // Flow collections (`- {DOMAIN: a.com}`, `- [a, b]`) are not plain scalars: let the
  // YAML parser handle them so we either get a proper error or proper values.
  if (value.startsWith('{') || value.startsWith('[')) return undefined;
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    const inner = value.slice(1, -1);
    // Single-quoted YAML only escapes `'` as `''`; anything else stays literal.
    return inner.replace(/''/g, "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    const inner = value.slice(1, -1);
    // Do not implement JSON/YAML escape rules here — let the YAML parser do it.
    if (inner.includes('\\') || inner.includes('"')) return undefined;
    return inner;
  }
  return value;
}

/**
 * Extract the `payload:` string list from an upstream document.
 * Returns `{ ok: false, error }` for documents that are not a payload block.
 */
export function extractPayload(raw: string): { ok: true; values: string[] } | { ok: false; error: string } {
  const scanned = scanPayloadLines(raw);
  if (scanned) return { ok: true, values: scanned };

  let doc: unknown;
  try {
    doc = parseYamlDocument(raw);
  } catch (err) {
    return { ok: false, error: `unparseable yaml: ${errorMessage(err)}` };
  }
  if (!doc || typeof doc !== 'object') {
    return { ok: false, error: 'upstream document is not a rule-provider map' };
  }
  const payload = (doc as { payload?: unknown }).payload;
  if (payload === undefined) return { ok: false, error: 'upstream document has no payload' };
  if (!Array.isArray(payload)) return { ok: false, error: 'payload is not a list' };

  const values: string[] = [];
  for (const item of payload) {
    if (typeof item === 'string') {
      values.push(item);
    } else if (typeof item === 'number' || typeof item === 'boolean') {
      values.push(String(item));
    } else {
      return { ok: false, error: 'payload contains non-scalar entries' };
    }
  }
  return { ok: true, values };
}

/* ------------------------------------------------------------------ */
/* value validation                                                    */
/* ------------------------------------------------------------------ */

/** `true` for a CIDR whose prefix length fits its family and whose address parses. */
export function isValidCidr(value: string): boolean {
  const slash = value.lastIndexOf('/');
  if (slash <= 0 || slash === value.length - 1) return false;
  const address = value.slice(0, slash);
  const prefixText = value.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return false;
  const prefix = Number(prefixText);
  const family = ipFamily(address);
  if (family === 4) return prefix >= 0 && prefix <= 32;
  if (family === 6) return prefix >= 0 && prefix <= 128;
  return false;
}

/** 4, 6 or 0 (not an IP literal). Accepts the compressed IPv6 forms mihomo accepts. */
export function ipFamily(address: string): 4 | 6 | 0 {
  if (address.includes(':')) {
    if (address.includes('%')) return 0; // zone ids are meaningless inside rules
    const halves = address.split('::');
    if (halves.length > 2) return 0; // more than one `::`
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const groups = [...head, ...tail];
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return 0;
    }
    // `::` stands for at least one zero group, so a compressed address has <= 7 groups.
    if (halves.length === 2) return groups.length <= 7 ? 6 : 0;
    return groups.length === 8 ? 6 : 0;
  }
  const parts = address.split('.');
  if (parts.length !== 4) return 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return 0;
    if (Number(part) > 255) return 0;
  }
  return 4;
}

/**
 * Domain-shaped value check shared by `yaml-domain` and the domain types of
 * `yaml-classical`: no whitespace, no comma, and the only wildcard form allowed is
 * a leading `*.` (a leading `+.` is Loyalsoldier's "this domain and subdomains"
 * marker and is equally valid for mihomo's `domain` behavior).
 */
export function isValidDomainValue(value: string): boolean {
  if (!value) return false;
  if (value.length > 512) return false;
  if (/[\s,/#]/.test(value)) return false;
  let body = value;
  if (body.startsWith('*.')) body = body.slice(2);
  else if (body.startsWith('+.')) body = body.slice(2);
  else if (body.startsWith('.')) body = body.slice(1);
  if (!body) return false;
  if (body.includes('*')) return false;
  if (body.includes('+')) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* header parsing                                                      */
/* ------------------------------------------------------------------ */

/** `# UPDATED: 2025-06-06 09:15:09` → `2025-06-06`. */
const UPDATED_HEADER = /^[ \t]*#[ \t]*UPDATED[ \t]*:[ \t]*(\d{4}-\d{2}-\d{2})/im;
/** `# NAME: YouTube` etc. Not used for payloads, but handy in verification output. */
const NAME_HEADER = /^[ \t]*#[ \t]*NAME[ \t]*:[ \t]*(.+)$/im;

export function parseUpstreamUpdatedAt(text: string): string | undefined {
  const match = UPDATED_HEADER.exec(text);
  return match?.[1];
}

export function parseUpstreamName(text: string): string | undefined {
  const match = NAME_HEADER.exec(text);
  return match?.[1]?.trim() || undefined;
}

/* ------------------------------------------------------------------ */
/* normalizers                                                         */
/* ------------------------------------------------------------------ */

/**
 * Normalize one upstream document.
 *
 * `mrs` deliveries must be passed as `Uint8Array`; YAML deliveries as `string`
 * (bytes are decoded as UTF-8 for convenience).
 */
export function normalizeUpstream(
  raw: string | Uint8Array,
  opts: NormalizeOptions,
): NormalizeResult {
  if (opts.delivery === 'mrs') return normalizeMrs(raw, opts);
  const text = typeof raw === 'string' ? raw : new TextDecoder('utf-8').decode(raw);
  switch (opts.delivery) {
    case 'yaml-classical':
      return normalizeClassical(text, opts);
    case 'yaml-domain':
      return normalizeDomainList(text, opts);
    case 'yaml-ipcidr':
      return normalizeIpList(text, opts);
    default:
      return failure(opts.delivery, opts.behavior, `unsupported delivery: ${String(opts.delivery)}`);
  }
}

/** blackmatrix7: `payload:` of full rule strings, mixed types. */
export function normalizeClassical(raw: string, opts: NormalizeOptions): NormalizeResult {
  const extracted = extractPayload(raw);
  if (!extracted.ok) {
    return { ...failure('yaml-classical', 'classical', extracted.error), upstreamUpdatedAt: parseUpstreamUpdatedAt(raw) };
  }

  const dropped: Record<string, number> = {};
  let deduped = 0;
  let droppedCount = 0;
  const seen = new Set<string>();
  const lines: string[] = [];

  const drop = (bucket: string): void => {
    dropped[bucket] = (dropped[bucket] ?? 0) + 1;
    droppedCount += 1;
  };

  for (const rawValue of extracted.values) {
    const line = rawValue.trim();
    if (!line || line.startsWith('#')) continue;
    const comma = line.indexOf(',');
    if (comma < 0) {
      drop('malformed');
      continue;
    }
    const type = line.slice(0, comma).trim().toUpperCase();
    // `TYPE,value[,opt...]` — split the tail so `IP-CIDR,1.2.3.0/24,no-resolve`
    // validates the CIDR (not `1.2.3.0/24,no-resolve`) and keeps the flag.
    const parts = line.slice(comma + 1).split(',');
    const value = (parts[0] ?? '').trim();
    if (!CLASSICAL_RULE_TYPES.has(type)) {
      drop(type || 'malformed');
      continue;
    }
    const normalizedValue = LOWERCASE_VALUE_TYPES.has(type) ? value.toLowerCase() : value;
    const options = parts
      .slice(1)
      .map((part) => part.trim())
      .filter((part) => KNOWN_RULE_OPTIONS.has(part.toLowerCase()));

    let kept: string | undefined;
    if (LOWERCASE_VALUE_TYPES.has(type)) {
      kept = isValidDomainValue(normalizedValue) ? `${type},${normalizedValue}` : undefined;
    } else if (CIDR_VALUE_TYPES.has(type)) {
      const cidr = normalizedValue.toLowerCase();
      const family = type === 'IP-CIDR' ? 4 : 6;
      kept = isValidCidr(cidr) && ipFamily(cidr.slice(0, cidr.lastIndexOf('/'))) === family
        ? `${type},${cidr}`
        : undefined;
    } else if (type === 'IP-ASN') {
      kept = /^\d+$/.test(normalizedValue) ? `${type},${normalizedValue}` : undefined;
    } else if (type === 'GEOIP') {
      kept = /^[A-Za-z][A-Za-z0-9_-]*$/.test(normalizedValue)
        ? `${type},${normalizedValue.toUpperCase()}`
        : undefined;
    } else {
      // PROCESS-NAME / PROCESS-PATH / DOMAIN-REGEX: only emptiness is checked, the
      // values legitimately contain spaces, dots and regex metacharacters.
      kept = normalizedValue ? `${type},${normalizedValue}` : undefined;
    }

    if (!kept) {
      drop(`invalid:${type}`);
      continue;
    }
    if (options.length && OPTION_VALUE_TYPES.has(type)) {
      kept = `${kept},${options.join(',')}`;
    }
    if (seen.has(kept)) {
      deduped += 1;
      continue;
    }
    seen.add(kept);
    lines.push(kept);
  }

  return finish({
    delivery: 'yaml-classical',
    kind: 'classical',
    behavior: 'classical',
    values: lines,
    deduped,
    dropped,
    droppedCount,
    upstreamUpdatedAt: parseUpstreamUpdatedAt(raw),
    maxEntries: opts.maxEntries,
  });
}

/** Loyalsoldier domain lists: values kept verbatim (`+.x`, `*.x`, bare), only trimmed. */
export function normalizeDomainList(raw: string, opts: NormalizeOptions): NormalizeResult {
  const extracted = extractPayload(raw);
  if (!extracted.ok) {
    return { ...failure('yaml-domain', 'domain', extracted.error), upstreamUpdatedAt: parseUpstreamUpdatedAt(raw) };
  }

  const dropped: Record<string, number> = {};
  let deduped = 0;
  let droppedCount = 0;
  const seen = new Set<string>();
  const values: string[] = [];

  for (const rawValue of extracted.values) {
    const value = rawValue.trim();
    if (!value || value.startsWith('#')) continue;
    if (!isValidDomainValue(value)) {
      const bucket = 'invalid:domain';
      dropped[bucket] = (dropped[bucket] ?? 0) + 1;
      droppedCount += 1;
      continue;
    }
    const key = value.toLowerCase();
    if (seen.has(key)) {
      deduped += 1;
      continue;
    }
    seen.add(key);
    values.push(value);
  }

  return finish({
    delivery: 'yaml-domain',
    kind: 'domain',
    behavior: 'domain',
    values,
    deduped,
    dropped,
    droppedCount,
    upstreamUpdatedAt: parseUpstreamUpdatedAt(raw),
    maxEntries: opts.maxEntries,
  });
}

/** Loyalsoldier CIDR lists: every line must be a valid IPv4/IPv6 CIDR. */
export function normalizeIpList(raw: string, opts: NormalizeOptions): NormalizeResult {
  const extracted = extractPayload(raw);
  if (!extracted.ok) {
    return { ...failure('yaml-ipcidr', 'ipcidr', extracted.error), upstreamUpdatedAt: parseUpstreamUpdatedAt(raw) };
  }

  const dropped: Record<string, number> = {};
  let deduped = 0;
  let droppedCount = 0;
  const seen = new Set<string>();
  const values: string[] = [];

  for (const rawValue of extracted.values) {
    const value = rawValue.trim();
    if (!value || value.startsWith('#')) continue;
    if (!isValidCidr(value)) {
      const bucket = 'invalid:cidr';
      dropped[bucket] = (dropped[bucket] ?? 0) + 1;
      droppedCount += 1;
      continue;
    }
    const key = value.toLowerCase();
    if (seen.has(key)) {
      deduped += 1;
      continue;
    }
    seen.add(key);
    values.push(value);
  }

  return finish({
    delivery: 'yaml-ipcidr',
    kind: 'ipcidr',
    behavior: 'ipcidr',
    values,
    deduped,
    dropped,
    droppedCount,
    upstreamUpdatedAt: parseUpstreamUpdatedAt(raw),
    maxEntries: opts.maxEntries,
  });
}

/**
 * MetaCubeX `.mrs`: a compressed binary ruleset (mihomo reads it as-is).
 * We never parse it — base64 it verbatim. `entryCount` stays 0 = "unknown".
 */
export function normalizeMrs(raw: string | Uint8Array, opts: NormalizeOptions): NormalizeResult {
  const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw;
  if (bytes.byteLength === 0) {
    return failure('mrs', opts.behavior, 'empty mrs payload');
  }
  // A textual body means we fetched the wrong file (e.g. a GitHub HTML error page).
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 32));
  if (/^(payload:|<!doctype|<html|#\s*NAME:)/i.test(head.trimStart())) {
    return failure('mrs', opts.behavior, 'upstream returned text, expected binary mrs');
  }
  const behavior: RuleBehavior = opts.behavior ?? 'domain';
  return {
    ok: true,
    delivery: 'mrs',
    kind: behavior === 'classical' ? 'classical' : behavior === 'ipcidr' ? 'ipcidr' : 'domain',
    behavior,
    binary: true,
    body: toBase64(bytes),
    entryCount: 0,
    dropped: {},
    droppedCount: 0,
    deduped: 0,
  };
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

interface FinishInput {
  delivery: RuleDelivery;
  kind: RuleKind;
  behavior: RuleBehavior;
  values: string[];
  deduped: number;
  dropped: Record<string, number>;
  droppedCount: number;
  upstreamUpdatedAt?: string;
  maxEntries?: number;
}

function finish(input: FinishInput): NormalizeResult {
  const maxEntries = input.maxEntries ?? MAX_ENTRIES;
  const base: Omit<NormalizeResult, 'ok'> = {
    delivery: input.delivery,
    kind: input.kind,
    behavior: input.behavior,
    binary: false,
    body: '',
    entryCount: input.values.length,
    dropped: input.dropped,
    droppedCount: input.droppedCount,
    deduped: input.deduped,
    upstreamUpdatedAt: input.upstreamUpdatedAt,
  };
  if (input.values.length > maxEntries) {
    return {
      ...base,
      ok: false,
      error: `payload too large: ${input.values.length} entries (limit ${maxEntries})`,
    };
  }
  return { ...base, ok: true, body: renderPayload(input.values) };
}

function failure(delivery: RuleDelivery, behavior: RuleBehavior | undefined, error: string): NormalizeResult {
  const resolved: RuleBehavior = behavior ?? (delivery === 'mrs' ? 'domain' : 'classical');
  return {
    ok: false,
    error,
    delivery,
    kind: resolved === 'classical' ? 'classical' : resolved === 'ipcidr' ? 'ipcidr' : 'domain',
    behavior: resolved,
    binary: delivery === 'mrs',
    body: '',
    entryCount: 0,
    dropped: {},
    droppedCount: 0,
    deduped: 0,
  };
}

/**
 * Render the canonical payload document. `lineWidth: 0` keeps values on one line —
 * the default 80-column folding would corrupt long `DOMAIN-REGEX` entries.
 */
export function renderPayload(values: readonly string[]): string {
  return stringifyYaml({ payload: [...values] }, { lineWidth: 0 });
}

/** Read a payload document back (used by the store when re-reading a disk file). */
export function parsePayloadDocument(body: string): string[] {
  const extracted = extractPayload(body);
  return extracted.ok ? extracted.values : [];
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/** Inverse of the mrs encoding, used when serving a payload from disk. */
export function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64'));
}
