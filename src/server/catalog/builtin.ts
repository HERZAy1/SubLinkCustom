/**
 * Payload + metadata derivation for the built-in rule sets (`builtin/*`).
 *
 * The table in `src/shared/builtin-sets.ts` carries a literal domain list, so — unlike a
 * synced set — there is nothing to fetch and no disk snapshot: the body is rendered on
 * demand with the same normalizer/output shape as a `yaml-domain` upstream snapshot
 * (`payload:` list of values), which makes the count, size and sha exact instead of an
 * estimate of the client database.
 *
 * Served list form: every suffix is written v2ray-style (`+.a.cn`), the form mihomo's
 * `behavior: domain` providers and our own inline expansion (`payloadEntryToRule`) both read
 * as "domain and subdomains". A bare `a.cn` would become an exact host in `local` / `inline`
 * mode, i.e. `www.a.cn` would slip through to the overseas half.
 */
import type { BuiltinLocalSet } from '../../shared/builtin-sets.js';
import type { RulePayload, RuleSetMeta } from '../../shared/types.js';
import { renderPayload } from './normalize.js';
import { sha256Hex } from './store.js';

/** Prefix of a value that means "this domain and all of its subdomains". */
const SUFFIX_MARKER = '+.';

/** Canonical payload body: the suffix list as a `yaml-domain` payload document. */
function builtinBody(set: BuiltinLocalSet): string {
  return renderPayload(set.entries.map((entry) => `${SUFFIX_MARKER}${entry}`));
}

/**
 * Catalog metadata for one built-in set.
 *
 * There is no upstream file and no sync run behind it, so `upstreamPath` stays empty and
 * `fetchedAt` / `upstreamUpdatedAt` are absent — the card must not claim a date. The count
 * and the bytes are exact: they describe the synthesized payload, not the client database.
 */
export function builtinSetMeta(set: BuiltinLocalSet): RuleSetMeta {
  const body = builtinBody(set);
  return {
    key: set.key,
    name: set.name,
    source: 'builtin',
    category: set.category,
    upstreamPath: '',
    delivery: 'yaml-domain',
    kind: 'domain',
    entryCount: set.entries.length,
    sha: sha256Hex(body),
    bytes: Buffer.byteLength(body, 'utf8'),
  };
}

/**
 * The synthesized payload.
 *
 * `fetchedAt` is the render time (nothing was ever downloaded; the field is part of the
 * payload contract and no consumer derives a date from a built-in set).
 */
export function builtinSetPayload(set: BuiltinLocalSet): RulePayload {
  const body = builtinBody(set);
  return {
    key: set.key,
    delivery: 'yaml-domain',
    body,
    binary: false,
    entryCount: set.entries.length,
    sha: sha256Hex(body),
    bytes: Buffer.byteLength(body, 'utf8'),
    fetchedAt: new Date().toISOString(),
  };
}
