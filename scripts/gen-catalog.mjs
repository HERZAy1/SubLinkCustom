#!/usr/bin/env node
/**
 * Catalog manifest verifier / maintainer.
 *
 *   node scripts/gen-catalog.mjs --verify              # check every upstreamPath (jsDelivr first)
 *   node scripts/gen-catalog.mjs --verify --write      # also write back upstreamUpdatedAt + entryCount
 *   node scripts/gen-catalog.mjs --verify --only meta-rules --verbose
 *
 * What "verify" means: for every set in `catalog/catalog.json` we resolve the source
 * template (`src/shared/constants.ts`, jsDelivr first, raw.githubusercontent second)
 * and GET it. A path that answers 404 everywhere is reported and makes the run fail —
 * the manifest is only allowed to contain paths that really exist.
 *
 * When the script runs on a Node with TypeScript type stripping (>= 22.18 / 24) it
 * imports the real `normalize.ts` and `manifest.ts`, so the numbers it writes back are
 * the same numbers a sync would produce. On older Node it falls back to the upstream
 * `# TOTAL:` header / line counting and skips deep validation.
 *
 * No dependencies, no credentials, read-only except with `--write`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BAR = '────────────────────────────────────────';

/** Fallback copy of `SOURCE_URL_TEMPLATES` for Node versions without TS stripping. */
const FALLBACK_TEMPLATES = {
  blackmatrix7: (p) => [
    `https://cdn.jsdelivr.net/gh/blackmatrix7/ios_rule_script@master/${p}`,
    `https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/${p}`,
  ],
  loyalsoldier: (p) => [
    `https://cdn.jsdelivr.net/gh/Loyalsoldier/clash-rules@release/${p}`,
    `https://raw.githubusercontent.com/Loyalsoldier/clash-rules/release/${p}`,
  ],
  'meta-rules': (p) => [
    `https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/${p}`,
    `https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/${p}`,
  ],
  builtin: (p) => [`builtin://${p}`],
  custom: (p) => [`custom://${p}`],
};

/* ------------------------------------------------------------------ */
/* cli                                                                 */
/* ------------------------------------------------------------------ */

const args = process.argv.slice(2);
const opts = {
  verify: true,
  write: false,
  verbose: false,
  manifest: path.join(ROOT, 'catalog', 'catalog.json'),
  concurrency: 6,
  timeoutMs: 20_000,
  only: undefined,
};
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  switch (arg) {
    case '--verify':
      opts.verify = true;
      break;
    case '--write':
      opts.write = true;
      break;
    case '--verbose':
    case '-v':
      opts.verbose = true;
      break;
    case '--manifest':
      opts.manifest = path.resolve(ROOT, args[++i] ?? '');
      break;
    case '--concurrency':
      opts.concurrency = Math.max(1, Number(args[++i] ?? 6) || 6);
      break;
    case '--timeout':
      opts.timeoutMs = Math.max(1000, Number(args[++i] ?? 20000) || 20000);
      break;
    case '--only':
      opts.only = args[++i];
      break;
    case '--help':
    case '-h':
      printHelp();
      process.exit(0);
      break;
    default:
      console.error(`unknown argument: ${arg}`);
      printHelp();
      process.exit(2);
  }
}

function printHelp() {
  console.log(`gen-catalog.mjs — verify / maintain the rule catalog manifest

  --verify              GET every upstreamPath (default behaviour)
  --write               write upstreamUpdatedAt / entryCount back into the manifest
  --only <substr>       only check keys containing <substr>
  --manifest <path>     manifest file (default: catalog/catalog.json)
  --concurrency <n>     parallel probes (default 6)
  --timeout <ms>        per request timeout (default 20000)
  --verbose             print one line per set
`);
}

/* ------------------------------------------------------------------ */
/* modules load (TS type stripping when available)                     */
/* ------------------------------------------------------------------ */

async function loadProjectModules() {
  const load = async (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
  try {
    const [constants, normalize, manifestModule] = await Promise.all([
      load('src/shared/constants.ts'),
      load('src/server/catalog/normalize.ts'),
      load('src/server/catalog/manifest.ts'),
    ]);
    return {
      templates: constants.SOURCE_URL_TEMPLATES,
      normalizeUpstream: normalize.normalizeUpstream,
      parseManifest: manifestModule.parseManifest,
      ts: true,
    };
  } catch (err) {
    console.warn(
      `[gen-catalog] TypeScript modules unavailable (${firstLine(err)}) — falling back to plain-JS checks.`,
    );
    return { templates: FALLBACK_TEMPLATES, normalizeUpstream: undefined, parseManifest: undefined, ts: false };
  }
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */

const modules = await loadProjectModules();

let raw;
try {
  raw = await fs.readFile(opts.manifest, 'utf8');
} catch (err) {
  console.error(`[gen-catalog] cannot read ${opts.manifest}: ${firstLine(err)}`);
  process.exit(2);
}
let manifest;
try {
  manifest = JSON.parse(raw);
} catch (err) {
  console.error(`[gen-catalog] ${opts.manifest} is not valid JSON: ${firstLine(err)}`);
  process.exit(2);
}

const sets = Array.isArray(manifest.sets) ? manifest.sets : [];
if (!sets.length) {
  console.error('[gen-catalog] manifest has no sets');
  process.exit(2);
}

let validated = false;
if (modules.parseManifest) {
  try {
    modules.parseManifest(manifest);
    validated = true;
  } catch (err) {
    console.error(`[gen-catalog] manifest validation failed: ${firstLine(err)}`);
    process.exit(2);
  }
}

const targets = opts.only ? sets.filter((set) => String(set.key).includes(opts.only)) : sets;
console.log(`[gen-catalog] ${path.relative(ROOT, opts.manifest)} → ${sets.length} sets` +
  `${opts.only ? ` (filtered to ${targets.length})` : ''}${validated ? ', schema ok' : ''}`);

const started = Date.now();
const results = new Array(targets.length);
let cursor = 0;

const worker = async () => {
  for (;;) {
    const index = cursor;
    cursor += 1;
    if (index >= targets.length) return;
    results[index] = await probe(targets[index]);
  }
};
await Promise.all(Array.from({ length: Math.min(opts.concurrency, targets.length) }, () => worker()));

const failed = results.filter((r) => !r.ok);
const warnings = results.filter((r) => r.ok && r.warnings.length > 0);

if (opts.verbose) {
  for (const result of results) printResult(result);
}

if (failed.length) {
  console.log(`\n${BAR}\n✗ ${failed.length} set(s) could not be verified:\n`);
  for (const result of failed) printResult(result);
}

if (warnings.length) {
  console.log(`\n${BAR}\n! ${warnings.length} set(s) verified with warnings:\n`);
  for (const result of warnings) {
    console.log(`  ${result.set.key}: ${result.warnings.join('; ')}`);
  }
}

if (opts.write) {
  const ok = new Map(results.filter((r) => r.ok).map((r) => [r.set.key, r]));
  let touched = 0;
  for (const set of sets) {
    const result = ok.get(set.key);
    if (!result) continue;
    if (result.upstreamUpdatedAt && set.upstreamUpdatedAt !== result.upstreamUpdatedAt) {
      set.upstreamUpdatedAt = result.upstreamUpdatedAt;
      touched += 1;
    }
    if (typeof result.entryCount === 'number' && result.entryCount > 0 && set.entryCount !== result.entryCount) {
      set.entryCount = result.entryCount;
      touched += 1;
    }
  }
  manifest.generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  await fs.writeFile(opts.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`\n[gen-catalog] wrote ${opts.manifest} (${touched} field updates)`);
}

console.log(`\n${BAR}`);
console.log(`summary: ${results.length - failed.length} ok, ${failed.length} failed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(`by source:   ${countBy(results.filter((r) => r.ok), (r) => r.set.source)}`);
console.log(`by category: ${countBy(results.filter((r) => r.ok), (r) => r.set.category)}`);
if (!modules.ts) {
  console.log('note: running without TypeScript modules — entry counts come from upstream headers, not the normalizer');
}
if (failed.length) {
  console.log(`\nFix or drop these keys, then re-run: ${failed.map((r) => r.set.key).join(', ')}`);
  process.exit(1);
}

/* ------------------------------------------------------------------ */
/* probing                                                             */
/* ------------------------------------------------------------------ */

async function probe(set) {
  const result = {
    set,
    ok: false,
    via: undefined,
    status: 0,
    bytes: 0,
    entryCount: undefined,
    upstreamUpdatedAt: undefined,
    dropped: undefined,
    attempts: [],
    warnings: [],
  };
  const builder = modules.templates[set.source];
  if (!builder) {
    result.attempts.push(`unknown source ${set.source}`);
    return result;
  }
  const urls = builder(set.upstreamPath).filter((url) => /^https?:\/\//.test(url));
  if (!urls.length) {
    result.warnings.push('source has no remote upstream, nothing to verify');
    result.ok = true;
    return result;
  }

  const binary = set.delivery === 'mrs';
  for (const url of urls) {
    const via = url.includes('jsdelivr') ? 'jsdelivr' : new URL(url).host;
    let response;
    try {
      response = await fetch(url, {
        headers: { 'user-agent': 'SubLinkCustom-gen-catalog/1.0', accept: binary ? '*/*' : 'text/plain,*/*' },
        signal: AbortSignal.timeout(opts.timeoutMs),
        redirect: 'follow',
      });
    } catch (err) {
      result.attempts.push(`${via}: network error (${firstLine(err).slice(0, 90)})`);
      continue;
    }
    if (response.status !== 200) {
      result.attempts.push(`${via}: HTTP ${response.status}`);
      await response.body?.cancel().catch(() => {});
      continue;
    }

    const buffer = new Uint8Array(await response.arrayBuffer());
    result.ok = true;
    result.via = via;
    result.status = response.status;
    result.bytes = buffer.byteLength;
    inspectBody(result, set, buffer, binary);
    break;
  }
  return result;
}

/** Shape + count extraction for a successfully downloaded body. */
function inspectBody(result, set, buffer, binary) {
  if (binary) {
    const head = new TextDecoder('utf-8', { fatal: false }).decode(buffer.slice(0, 64)).trimStart();
    if (/^(payload:|<!doctype|<html|#\s*NAME:)/i.test(head)) {
      result.warnings.push('expected binary mrs but got text (did the path change?)');
    }
    result.entryCount = 0;
    return;
  }

  const text = new TextDecoder('utf-8').decode(buffer);
  if (!/^\s*payload\s*:/m.test(text)) {
    result.warnings.push('no `payload:` block found');
  }
  const updated = /^[ \t]*#[ \t]*UPDATED[ \t]*:[ \t]*(\d{4}-\d{2}-\d{2})/im.exec(text);
  if (updated) result.upstreamUpdatedAt = updated[1];

  if (modules.normalizeUpstream) {
    const normalized = modules.normalizeUpstream(text, { delivery: set.delivery, behavior: set.behavior });
    if (!normalized.ok) {
      result.warnings.push(`normalizer rejected the body: ${normalized.error ?? 'unknown error'}`);
      result.entryCount = 0;
      return;
    }
    result.entryCount = normalized.entryCount;
    if (normalized.droppedCount > 0) {
      result.dropped = normalized.dropped;
      result.warnings.push(`dropped ${normalized.droppedCount} entries (${describeDropped(normalized.dropped)})`);
    }
    if (normalized.entryCount === 0) result.warnings.push('normalized payload is empty');
  } else {
    // Header-based approximation (Node without type stripping).
    const total = /^[ \t]*#[ \t]*TOTAL[ \t]*:[ \t]*(\d+)/im.exec(text);
    result.entryCount = total ? Number(total[1]) : text.split(/\r?\n/).filter((line) => /^\s*-\s+/.test(line)).length;
  }
  if (set.delivery !== 'mrs' && result.upstreamUpdatedAt) {
    const ageDays = Math.floor((Date.now() - Date.parse(result.upstreamUpdatedAt)) / 86_400_000);
    if (ageDays > 180) {
      result.warnings.push(`upstream list is ${ageDays} days old (UPDATED ${result.upstreamUpdatedAt})`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* output                                                              */
/* ------------------------------------------------------------------ */

function printResult(result) {
  const { set } = result;
  const key = String(set.key).padEnd(38);
  if (!result.ok) {
    console.log(`✗ ${key} ${result.attempts.join(' | ')}`);
    return;
  }
  const size = `${(result.bytes / 1024).toFixed(1)} KB`.padStart(9);
  const count = result.entryCount === undefined ? '' : result.entryCount === 0 ? 'entries n/a' : `${result.entryCount} entries`;
  const updated = result.upstreamUpdatedAt ? `UPDATED ${result.upstreamUpdatedAt}` : 'no UPDATED header';
  console.log(`✓ ${key} ${String(result.via).padEnd(12)} ${size}  ${count.padEnd(14)} ${updated}`);
}

function describeDropped(dropped) {
  return Object.entries(dropped)
    .map(([type, count]) => `${type}×${count}`)
    .join(', ');
}

function countBy(items, pick) {
  const counts = new Map();
  for (const item of items) {
    const key = pick(item) ?? 'unknown';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([key, value]) => `${key} ${value}`).join(', ');
}

function firstLine(err) {
  const message = err instanceof Error ? err.message : String(err);
  return message.split('\n')[0].slice(0, 200);
}
