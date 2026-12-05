/**
 * Vitest entry.
 *
 * `vite.config.ts` sets `root` to `src/web` (the UI lives there), which would make
 * vitest scan for tests inside the web app only. Tests live in `test/`, so this
 * config pins the root back to the repo root and mirrors the tsconfig path aliases.
 */
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  resolve: {
    alias: {
      '@shared': path.join(root, 'src/shared'),
      '@server': path.join(root, 'src/server'),
      '@web': path.join(root, 'src/web'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Rule payloads reach a few MB (loyalsoldier reject/direct); give IO-bound tests room.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
