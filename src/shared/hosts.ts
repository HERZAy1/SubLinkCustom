/**
 * `hosts:` filtering shared by the renderer and the subscriptions API.
 *
 * Airports ship two very different kinds of `hosts:` entries:
 *   - a **name rewrite** (`edge-a1.airport.net` → `edge-a3.airport.net`) — a real SNI fix
 *     for a node address, always meaningful;
 *   - a **pin to a fixed IP** (`mtalk.google.com` → `108.177.125.188`), the "reach Google
 *     without a proxy" era luggage. Once the profile routes the domain through a proxy
 *     group the pin cannot help, but it does make the client dial a **mainland** edge IP,
 *     which is what feeds `cn` back into CDN / region decisions.
 *
 * So an IP pin is kept only when the pinned name is itself a node `server` (that is a
 * legitimate DNS shortcut), and every other IP pin is dropped and reported.
 */

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** `1.2.3.4` / `2606:4700::1111` — a value that pins a name to a fixed address. */
export function isIpLiteral(value: string): boolean {
  const text = value.trim();
  const v4 = IPV4.exec(text);
  if (v4) return v4.slice(1).every((part) => Number(part) <= 255);
  // No DNS label may contain `:`, so anything with one is an IPv6 literal.
  return text.includes(':') && /^[0-9a-fA-F:.]+$/.test(text);
}

export interface FilteredHosts {
  /** Entries that still do something in a proxied profile. */
  kept: Record<string, string>;
  /** Dropped IP pins, as `name → value` strings. */
  dropped: string[];
}

/**
 * Split a subscription's `hosts:` map into the entries worth emitting and the legacy pins.
 * `nodeServers` must contain every node `server` of the same subscription.
 */
export function filterHosts(
  hosts: Readonly<Record<string, string>> | undefined,
  nodeServers: ReadonlySet<string>,
): FilteredHosts {
  const kept: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(hosts ?? {})) {
    if (isIpLiteral(value) && !nodeServers.has(key)) {
      dropped.push(`${key} → ${value}`);
      continue;
    }
    kept[key] = value;
  }
  return { kept, dropped };
}
