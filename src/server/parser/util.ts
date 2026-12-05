/**
 * Parser primitives shared by the clash/URI readers: ports, host maps, info-line
 * detection and de-duplicated node names.
 */

const INFO_NAME_PATTERN = /(traffic|expire|剩余|到期|流量|套餐|官网)/i;

/** Airport "nodes" that only advertise traffic/expiry must never reach a client. */
export function isInfoName(name: string): boolean {
  return INFO_NAME_PATTERN.test(name);
}

export interface InfoUserInfo {
  download?: number;
  total?: number;
  expire?: number;
}

const SIZE_PATTERN = /(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)\b/gi;
const UNIT_BYTES: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

/**
 * Recover quota/expiry from the airport's fake info nodes
 * (`Traffic: 12.34 GB | 500 GB`, `Expire: 2027-01-01`). Pasting a Clash profile
 * instead of subscribing to a URL would otherwise lose `subscription-userinfo`.
 */
export function parseInfoUserInfo(names: readonly string[]): InfoUserInfo | undefined {
  let download: number | undefined;
  let total: number | undefined;
  let expire: number | undefined;

  for (const name of names) {
    const text = name.trim();
    if (/traffic|流量|已用/i.test(text)) {
      const sizes: number[] = [];
      for (const match of text.matchAll(SIZE_PATTERN)) {
        const value = Number(match[1]);
        const unit = (match[2] ?? 'B').toUpperCase();
        const factor = UNIT_BYTES[unit];
        if (Number.isFinite(value) && factor) sizes.push(Math.round(value * factor));
      }
      if (sizes.length >= 2) {
        download = sizes[0];
        total = sizes[1];
      }
    }
    if (/expire|到期|过期/i.test(text) && expire === undefined) {
      const date = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);
      if (date) {
        const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
        const stamp = Date.UTC(year, month - 1, day) / 1000;
        // Kept raw: `Expire: 1970-01-01` means "unlimited" and the UI shows that. The
        // output boundaries (`mergeUserInfo` / `formatUserInfo`) drop the sentinel.
        if (Number.isFinite(stamp)) expire = Math.round(stamp);
      }
    }
  }

  if (download === undefined && total === undefined && expire === undefined) return undefined;
  const info: InfoUserInfo = {};
  if (download !== undefined) info.download = download;
  if (total !== undefined) info.total = total;
  if (expire !== undefined) info.expire = expire;
  return info;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function parsePort(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && value <= 65535 ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d{1,5}$/.test(trimmed)) return undefined;
    const port = Number(trimmed);
    return port > 0 && port <= 65535 ? port : undefined;
  }
  return undefined;
}

/** Ensure unique node names; later collisions get `#2`, `#3`, … */
export function uniqueName(name: string, used: Set<string>): string {
  const base = name.trim() === '' ? '未命名节点' : name.trim();
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let index = 2;
  for (;;) {
    const candidate = `${base} #${index}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
    index += 1;
  }
}

export function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `hosts:` maps domain -> replacement domain (string or single-element array). */
export function normalizeHosts(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const domain = key.trim();
    if (domain === '') continue;
    const direct = asNonEmptyString(value);
    if (direct) {
      out[domain] = direct;
      continue;
    }
    if (Array.isArray(value)) {
      const first = value.find((item): item is string => typeof item === 'string' && item.trim() !== '');
      if (first) out[domain] = first.trim();
    }
  }
  return out;
}

/** `host:port` parser that also understands bracketed IPv6 (`[::1]:443`). */
export function splitHostPort(input: string): { host: string; port: number } | undefined {
  const trimmed = input.trim().replace(/\/+$/, '');
  const bracket = /^\[([^\]]+)\]:(\d{1,5})$/.exec(trimmed);
  if (bracket) {
    const host = bracket[1];
    const port = parsePort(bracket[2]);
    return host && port !== undefined ? { host, port } : undefined;
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon <= 0) return undefined;
  const host = trimmed.slice(0, colon).trim();
  const port = parsePort(trimmed.slice(colon + 1));
  if (host === '' || port === undefined) return undefined;
  return { host, port };
}

/** Field order used when emitting a node so YAML output stays stable. */
export const NODE_FIELD_ORDER = [
  'name',
  'type',
  'server',
  'port',
  'cipher',
  'password',
  'uuid',
  'alterId',
  'udp',
] as const;
