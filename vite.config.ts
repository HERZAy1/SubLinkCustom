import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(root, 'src/web'),
  base: '/',
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': path.join(root, 'src/shared'),
      '@web': path.join(root, 'src/web'),
    },
  },
  build: {
    // 与 scripts/build.mjs 保持一致：构建产物统一进 artifacts/（见 README「目录」）
    outDir: path.join(root, 'artifacts', 'dist', 'public'),
    emptyOutDir: true,
    target: 'es2020',
    chunkSizeWarningLimit: 900,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8080',
      '/sub': 'http://127.0.0.1:8080',
      '/p/': 'http://127.0.0.1:8080',
      '/r/': 'http://127.0.0.1:8080',
    },
  },
});
