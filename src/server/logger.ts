/**
 * Leveled console logger. Every message is URL-redacted before it reaches stdout,
 * so subscription tokens and airport endpoints never leak into logs.
 */
import { redactText } from './util/urls';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, extra?: Record<string, unknown>): void;
  info(message: string, extra?: Record<string, unknown>): void;
  warn(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

function serializeExtra(extra: Record<string, unknown> | undefined): string {
  if (!extra) return '';
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    const rendered =
      value instanceof Error ? `${value.name}: ${value.message}` : JSON.stringify(value) ?? String(value);
    pairs.push(`${key}=${redactText(rendered)}`);
  }
  return pairs.length > 0 ? ` ${pairs.join(' ')}` : '';
}

/** Create a logger writing single-line records to stdout/stderr. */
export function createLogger(level: LogLevel = 'info', scope?: string): Logger {
  const threshold = LEVEL_ORDER[level];
  const scopePrefix = scope ? `[${scope}] ` : '';

  const emit = (entryLevel: LogLevel, message: string, extra?: Record<string, unknown>): void => {
    if (LEVEL_ORDER[entryLevel] < threshold) return;
    const line = `${new Date().toISOString()} ${entryLevel.toUpperCase().padEnd(5)} ${scopePrefix}${redactText(message)}${serializeExtra(extra)}`;
    if (entryLevel === 'error' || entryLevel === 'warn') console.error(line);
    else console.log(line);
  };

  return {
    debug: (message, extra) => emit('debug', message, extra),
    info: (message, extra) => emit('info', message, extra),
    warn: (message, extra) => emit('warn', message, extra),
    error: (message, extra) => emit('error', message, extra),
    child: (childScope: string) =>
      createLogger(level, scope ? `${scope}:${childScope}` : childScope),
  };
}

/** Logger that discards everything — handy in tests. */
export function silentLogger(): Logger {
  const noop = (): void => undefined;
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => logger,
  };
  return logger;
}
