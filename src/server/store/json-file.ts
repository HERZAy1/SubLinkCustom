/**
 * Small JSON-file persistence layer: atomic writes (tmp + rename), a serial write
 * queue, and self-healing on corrupt files (rename to `.bak`, start fresh).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../logger';
import { SerialQueue } from './serial-queue';

export interface JsonFileOptions<T> {
  filePath: string;
  logger: Logger;
  /** Validate parsed JSON; return `undefined` when the file is unusable. */
  parse: (raw: unknown) => T | undefined;
  fallback: () => T;
}

export class JsonFile<T> {
  private data: T;
  private readonly queue = new SerialQueue();
  private loaded = false;

  constructor(private readonly opts: JsonFileOptions<T>) {
    this.data = opts.fallback();
  }

  /** Load from disk; corrupt content is moved aside so the app can boot. */
  async init(): Promise<void> {
    if (this.loaded) return;
    const { filePath, logger, parse, fallback } = this.opts;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('数据文件读取失败，使用空数据启动', { file: filePath, error });
        this.data = fallback();
        this.loaded = true;
        return;
      }
      this.data = fallback();
      this.loaded = true;
      return;
    }
    try {
      const parsed = parse(JSON.parse(raw) as unknown);
      if (parsed === undefined) throw new Error('结构校验失败');
      this.data = parsed;
    } catch (error) {
      const backup = `${filePath}.${Date.now()}.bak`;
      try {
        await fs.rename(filePath, backup);
        logger.error('数据文件损坏，已备份并重建', { file: filePath, backup, error });
      } catch (renameError) {
        logger.error('数据文件损坏且备份失败', { file: filePath, error: renameError });
      }
      this.data = fallback();
    }
    this.loaded = true;
  }

  /** Current in-memory snapshot (callers must not mutate it). */
  snapshot(): T {
    return this.data;
  }

  /** Apply a pure update and persist it atomically. */
  async update(mutate: (current: T) => T): Promise<T> {
    return this.queue.run(async () => {
      const next = mutate(this.data);
      await this.writeAtomic(next);
      this.data = next;
      return next;
    });
  }

  private async writeAtomic(value: T): Promise<void> {
    const { filePath } = this.opts;
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, filePath);
  }
}
