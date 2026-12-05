/** Display formatters: traffic, dates, relative times, counts, durations. */

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;
const DAY_MS = 86_400_000;

/** formatBytes: traffic size with the unit that keeps the number readable (GB-first). */
export function formatBytes(bytes: number | undefined, digits = 2): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes >= GB) return `${(bytes / GB).toFixed(digits)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 100 * MB ? 0 : 1)} MB`;
  if (bytes >= KB) return `${Math.round(bytes / KB)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatCount(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-CN');
}

/** parseDateish: accepts ISO strings, `YYYY-MM-DD` and empty values from the catalog. */
export function parseDateish(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dayMatch) {
    const year = Number(dayMatch[1]);
    const month = Number(dayMatch[2]);
    const day = Number(dayMatch[3]);
    if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
      return new Date(year, month - 1, day);
    }
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** formatDay: `2026-11-26`. */
export function formatDay(value: Date | undefined): string {
  if (!value) return '—';
  return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
}

/** formatDateTime: local `2026-11-26 14:03`. */
export function formatDateTime(value: Date | undefined): string {
  if (!value) return '—';
  return `${formatDay(value)} ${pad2(value.getHours())}:${pad2(value.getMinutes())}`;
}

export function formatDateish(value: string | undefined): string {
  return formatDateTime(parseDateish(value));
}

/** formatRelative: "刚刚 / 12 分钟前 / 3 小时前 / 5 天前", future values switch to an absolute date. */
export function formatRelative(value: string | number | undefined): string {
  const date = toDate(value);
  if (!date) return '—';
  const diff = Date.now() - date.getTime();
  if (diff < 0) return formatDateTime(date);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return formatDay(date);
}

/**
 * formatUpcoming: reading for a future timestamp — "即将 / 今天 09:30 / 明天 09:30 /
 * 3 天后 09:30 / 12-03 09:30". Timestamps already due collapse to 即将.
 */
export function formatUpcoming(
  value: string | number | Date | undefined,
  now: Date = new Date(),
): string {
  const date = toDate(value);
  if (!date) return '—';
  if (date.getTime() - now.getTime() <= 60_000) return '即将';
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const days = Math.round((startOfDay(date) - startOfDay(now)) / DAY_MS);
  if (days <= 0) return `今天 ${clock}`;
  if (days === 1) return `明天 ${clock}`;
  if (days === 2) return `后天 ${clock}`;
  if (days < 7) return `${days} 天后 ${clock}`;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${clock}`;
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function toDate(value: string | number | Date | undefined): Date | undefined {
  if (value === undefined) return undefined;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;
  if (typeof value === 'number') {
    // Accept both unix seconds and milliseconds.
    const ms = value < 100_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  return parseDateish(value);
}

export function formatUnixDay(unixSeconds: number | undefined): string {
  if (unixSeconds === undefined || !Number.isFinite(unixSeconds)) return '—';
  return formatDay(new Date(unixSeconds * 1000));
}

/**
 * formatUnixDayUtc: the same day in UTC. Used for airport sentinel dates (`expire=0`
 * must read 1970-01-01 everywhere, not 1969-12-31 west of Greenwich).
 */
export function formatUnixDayUtc(unixSeconds: number | undefined): string {
  if (unixSeconds === undefined || !Number.isFinite(unixSeconds)) return '—';
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

/** daysSince: age of a catalog timestamp in whole days. */
export function daysSince(value: string | undefined, now = Date.now()): number | undefined {
  const date = parseDateish(value);
  if (!date) return undefined;
  return Math.floor((now - date.getTime()) / DAY_MS);
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}
