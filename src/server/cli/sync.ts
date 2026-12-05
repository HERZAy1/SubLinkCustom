/**
 * `node artifacts/dist/sync.mjs [--keys a,b] [--force]` — sync the rule catalog from a shell
 * (systemd timer / cron) and print a summary table.
 */
import { createCatalog } from '../catalog/index';
import { loadConfig } from '../config';
import type { SyncReport } from '../../shared/types';
import { createFetcher } from '../fetch';
import { createLogger } from '../logger';

interface CliArgs {
  keys?: string[];
  force: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  let keys: string[] | undefined;
  let force = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--force') {
      force = true;
      continue;
    }
    if (arg === '--keys') {
      const value = argv[index + 1] ?? '';
      keys = value
        .split(',')
        .map((key) => key.trim())
        .filter((key) => key !== '');
      index += 1;
      continue;
    }
    if (arg.startsWith('--keys=')) {
      keys = arg
        .slice('--keys='.length)
        .split(',')
        .map((key) => key.trim())
        .filter((key) => key !== '');
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      console.log('用法: node dist/sync.mjs [--keys a,b] [--force]');
      process.exit(0);
    }
    throw new Error(`未知参数: ${arg}`);
  }
  if (keys && keys.length === 0) keys = undefined;
  return { ...(keys ? { keys } : {}), force };
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function printReport(report: SyncReport): void {
  console.log('');
  console.log(
    `${pad('KEY', 34)} ${pad('STATUS', 10)} ${pad('ENTRIES', 9)} ${pad('BYTES', 10)} ${pad('MS', 7)} ERROR`,
  );
  console.log('-'.repeat(96));
  for (const entry of report.entries) {
    console.log(
      `${pad(entry.key, 34)} ${pad(entry.status, 10)} ${pad(String(entry.entryCount ?? '-'), 9)} ${pad(String(entry.bytes ?? '-'), 10)} ${pad(String(entry.ms), 7)} ${entry.error ?? ''}`,
    );
  }
  console.log('-'.repeat(96));
  console.log(
    `total=${report.total} updated=${report.updated} unchanged=${report.unchanged} failed=${report.failed} (${report.startedAt} → ${report.finishedAt})`,
  );
  console.log('');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const logger = createLogger(config.logLevel, 'sync');
  if (config.secretGenerated) {
    logger.warn('APP_SECRET 未设置，已生成临时密钥（仅本次进程有效）');
  }
  const fetcher = createFetcher({ logger: logger.child('fetch') });
  const catalog = createCatalog({
    dataDir: config.dataDir,
    manifestPath: config.manifestPath,
    fetcher,
  });
  await catalog.init();
  const report = await catalog.sync({
    ...(args.keys ? { keys: args.keys } : {}),
    force: args.force,
  });
  printReport(report);
  process.exitCode = report.failed > 0 ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error('同步失败:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
