/**
 * Proxy-group naming shared by the renderer, the rule builder and the web UI.
 *
 * Every App group becomes **one** mihomo proxy group: `<组名>` (select) — the rules point
 * here, and the group's entries are the egress choices for that App (`Proxies`, the optional
 * `♻️ 自动选择`, every subscription's own groups, region groups, `REJECT`, `DIRECT`).
 * One row per App instead of a `节点选择` / `自动选择` pair.
 *
 * Every subscription becomes a pair named after itself:
 *   `<订阅名>`      — select (the airport itself)
 *   `<订阅名> Auto` — url-test over that airport's nodes
 *
 * Keeping the naming in one place guarantees the `rules:` targets always match the
 * names the renderer actually emitted — a mismatch makes mihomo reject the profile.
 */

/** The select group carries no suffix: it *is* the subscription. */
export const SELECT_GROUP_SUFFIX = '';

/** Suffix of the url-test sibling — `机场A` / `机场A Auto`. */
export const AUTO_GROUP_SUFFIX = ' Auto';

/**
 * Longest label Fragment kept from the source name. Generated names must stay
 * distinct and readable in the client menu; mihomo itself has no length limit.
 */
export const GROUP_LABEL_MAX = 60;

/**
 * Strip control characters and collapse whitespace: a subscription label or group
 * name with a newline would otherwise smuggle extra lines into the YAML document.
 */
export function cleanGroupLabel(raw: string, fallback = '未命名分组'): string {
  const text = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, GROUP_LABEL_MAX);
  return text === '' ? fallback : text;
}

/**
 * `<label>` — the single select group an App's rules point at. App groups keep their own
 * name (no suffix) because the whole group is the App's menu: the client shows one row
 * and every egress choice lives inside it.
 */
export function appGroupName(label: string, fallback?: string): string {
  return cleanGroupLabel(label, fallback);
}

/** `<label>` — the select group of one subscription. */
export function selectGroupName(label: string, fallback?: string): string {
  return `${cleanGroupLabel(label, fallback)}${SELECT_GROUP_SUFFIX}`;
}

/** `<label> Auto` — the url-test sibling of a subscription select group. */
export function autoGroupName(label: string, fallback?: string): string {
  return `${cleanGroupLabel(label, fallback)}${AUTO_GROUP_SUFFIX}`;
}
