/**
 * Stable slugs for provider names. ASCII names survive as-is; CJK/emoji-only names
 * fall back to a caller-supplied hint (ruleset/app name) or a short hash, so URL
 * paths and YAML keys stay readable and stable across runs.
 */
import { shortHash } from '../util/ids';

/** Lowercase ASCII slug, or an empty string when nothing ASCII is left. */
export function asciiSlug(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** ASCII slug when possible, else `fallback`'s slug, else a short hash. */
export function slugifyOr(input: string, fallback: string): string {
  const base = asciiSlug(input);
  if (base !== '') return base;
  const alt = asciiSlug(fallback);
  if (alt !== '') return alt;
  return `g-${shortHash(input.trim(), 6)}`;
}

export function slugify(input: string): string {
  return slugifyOr(input, '');
}

/** Append `-2`, `-3`, … until the slug is unused, then reserve it. */
export function uniqueSlug(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let index = 2;
  for (;;) {
    const candidate = `${base}-${index}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
    index += 1;
  }
}
