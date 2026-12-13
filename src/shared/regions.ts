/**
 * Region-group node selection.
 *
 * A region group is a `url-test` group whose members are "every node whose name matches this
 * pattern". mihomo only honours that `filter` field for proxies it pulls from a provider
 * (`use:` / `include-all-proxies`): a group that lists its nodes explicitly wraps them in a
 * "compatible" provider and the filter is skipped, so every region group would list the whole
 * pool. Embedded modes (`local` / `inline`) therefore do the selection here, before the YAML
 * leaves the server, and emit plain `proxies:` lists.
 *
 * Matching rules, kept as close to mihomo as practical:
 *   - a backtick separates alternative patterns (`a|b` is one pattern, ``a`b`` is two);
 *   - the whole pattern is a substring match on the node name (`香港` matches `机场A · 香港01`);
 *   - matching is case-insensitive. mihomo compiles with `regexp2` and no flags, but the
 *     built-in filters mix Chinese names with bare codes (`HK`, `JP`), and airports spell
 *     those codes every way (`hk01`, `HK-01`, `Hk 01`).
 */

/** `(?i)`-style inline flag groups, which JavaScript's `RegExp` rejects but mihomo accepts. */
const INLINE_FLAGS = /\(\?[imsxuU]+\)/g;

/** Compile one filter into its alternatives. `null` means "not a usable regex". */
function compile(filter: string): RegExp[] | null {
  const patterns: RegExp[] = [];
  for (const part of filter.split('`')) {
    const source = part.replace(INLINE_FLAGS, '').trim();
    if (!source) continue;
    try {
      patterns.push(new RegExp(source, 'i'));
    } catch {
      return null;
    }
  }
  return patterns;
}

/**
 * Node names matching one region filter, in pool order.
 *
 * Returns `null` when the filter is not a valid regular expression — the caller skips that
 * region and warns instead of emitting a group mihomo would reject.
 */
export function regionNodeNames(filter: string, names: readonly string[]): string[] | null {
  const patterns = compile(filter);
  if (patterns === null) return null;
  if (patterns.length === 0) return [];
  return names.filter((name) => patterns.some((pattern) => pattern.test(name)));
}

/**
 * The `filter` value handed to mihomo for provider-mode groups: same pattern, made
 * case-insensitive so `HK` matches `hk01` there as well. `regexp2` and RE2 both accept the
 * `(?i)` flag, and repeating it on a pattern that already carries one is harmless.
 */
export function caseInsensitiveFilter(filter: string): string {
  return filter.includes('(?i)') ? filter : `(?i)${filter}`;
}
