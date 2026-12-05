/**
 * Build entry point.
 *
 *  node scripts/build.mjs              # production: esbuild server + vite client（不发布 *.map）
 *  node scripts/build.mjs --dev        # development: unminified server only (use vite dev for UI)
 *  node scripts/build.mjs --server     # production server bundle only (skip client)
 *  node scripts/build.mjs --keep-maps  # production + 保留前端 source map（仅本机调试）
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const dev = args.has('--dev');
const serverOnly = args.has('--server');
// 生产包不发布 source map：映射文件会把源码结构连同注释一起带到公网。本机调试时
// 显式加 --keep-maps（vite.config.ts 默认也是 sourcemap: false，这里再兜一层）。
const keepMaps = args.has('--keep-maps');
// 构建产物属于中间产物，统一落在 artifacts/dist 下，仓库根目录只留源码。
// 安装包内布局不变（tarball 里仍是 dist/），部署脚本不受影响。
const outDir = path.join(root, 'artifacts', 'dist');
const distRel = path.relative(root, outDir).split(path.sep).join('/');

fs.mkdirSync(outDir, { recursive: true });

/** Bundle every server-side entry into a single self-contained ESM file. */
async function buildServer() {
  const entries = {
    server: 'src/server/index.ts',
    sync: 'src/server/cli/sync.ts',
    // 应急重置：设备全丢时在服务器上用 shell 把 security.json 打回默认。
    'reset-security': 'src/server/cli/reset-security.ts',
  };
  for (const [name, entry] of Object.entries(entries)) {
    await build({
      entryPoints: [path.join(root, entry)],
      outfile: path.join(outDir, `${name}.mjs`),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      sourcemap: dev ? 'inline' : false,
      minify: !dev,
      legalComments: 'none',
      logLevel: 'info',
      // Keep node builtins external; bundle everything else so the host needs no node_modules.
      external: ['node:*'],
      banner: {
        js: [
          '#!/usr/bin/env node',
          "import { createRequire as __cr } from 'node:module';",
          'const require = __cr(import.meta.url);',
        ].join('\n'),
      },
    });
    console.log(`✓ ${distRel}/${name}.mjs`);
  }
  // Static data shipped next to the bundle.
  const catalogSrc = path.join(root, 'catalog');
  const catalogDst = path.join(outDir, 'catalog');
  if (fs.existsSync(catalogSrc)) {
    fs.rmSync(catalogDst, { recursive: true, force: true });
    fs.cpSync(catalogSrc, catalogDst, { recursive: true });
    console.log(`✓ ${distRel}/catalog`);
  }
}

function buildClient() {
  const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
  const viteArgs = [viteBin, 'build'];
  // vite.config.ts 里已是 sourcemap: false；--keep-maps 时显式打开，供本机调试。
  if (keepMaps) viteArgs.push('--sourcemap');
  const res = spawnSync(process.execPath, viteArgs, {
    cwd: root,
    stdio: 'inherit',
  });
  if (res.status !== 0) throw new Error(`vite build failed with code ${res.status}`);
}

/**
 * 递归删除 `*.map` 并返回删除数量。默认构建产物里不该出现 source map：
 * 即使将来有人改了 vite 配置，这里也会在打包前把它们清掉。
 */
function pruneSourceMaps(dir) {
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += pruneSourceMaps(target);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.map')) {
      fs.rmSync(target, { force: true });
      removed += 1;
    }
  }
  return removed;
}

try {
  await buildServer();
  if (!dev && !serverOnly) {
    buildClient();
    if (!keepMaps) {
      const removed = pruneSourceMaps(path.join(outDir, 'public'));
      if (removed > 0) console.log(`✓ 已移除 ${removed} 个 source map（${distRel}/public）`);
    }
  }
  console.log('\nbuild ok');
} catch (err) {
  console.error(err);
  process.exit(1);
}
