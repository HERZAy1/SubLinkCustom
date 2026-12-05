/**
 * Static file serving for the built SPA (`dist/public`): immutable caching for
 * hashed assets, no-cache for `index.html`, SPA fallback for unknown paths.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Logger } from '../logger';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** Paths owned by the API / subscription endpoints never fall back to the SPA. */
const RESERVED_PREFIXES = ['/api', '/sub', '/p', '/r', '/healthz'];

export interface StaticOptions {
  distDir: string;
  logger: Logger;
}

function decodePath(rawPath: string): string {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

function cacheControlFor(relativePath: string): string {
  if (relativePath === 'index.html') return 'no-cache';
  if (relativePath.startsWith('assets/')) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

async function readFileOrUndefined(filePath: string): Promise<Buffer | undefined> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return undefined;
    return await fs.readFile(filePath);
  } catch {
    return undefined;
  }
}

function sendFile(c: Context, data: Buffer, relativePath: string): Response {
  const extension = path.extname(relativePath).toLowerCase();
  const contentType = MIME_TYPES[extension] ?? 'application/octet-stream';
  const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  return c.body(buffer, 200, {
    'content-type': contentType,
    'cache-control': cacheControlFor(relativePath),
  });
}

export function createStaticRoutes(options: StaticOptions): Hono {
  const distDir = path.resolve(options.distDir);
  const app = new Hono();

  app.get('*', async (c) => {
    const requested = decodePath(c.req.path);
    if (RESERVED_PREFIXES.some((prefix) => requested === prefix || requested.startsWith(`${prefix}/`))) {
      return c.json({ error: 'not_found' }, 404);
    }
    const relativePath = requested === '/' ? 'index.html' : requested.replace(/^\/+/, '');
    const target = path.resolve(distDir, relativePath);
    const insideRoot = target === distDir || target.startsWith(`${distDir}${path.sep}`);
    if (insideRoot && relativePath !== 'index.html') {
      const data = await readFileOrUndefined(target);
      if (data) return sendFile(c, data, relativePath);
    }
    const index = await readFileOrUndefined(path.join(distDir, 'index.html'));
    if (!index) {
      options.logger.warn('前端资源缺失，请先构建', { distDir });
      return c.text('前端资源尚未构建，请先运行 pnpm build', 404);
    }
    return sendFile(c, index, 'index.html');
  });

  return app;
}
