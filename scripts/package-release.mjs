#!/usr/bin/env node
/**
 * scripts/package-release.mjs —— 打 release 包（在开发机 Windows 上跑）
 *
 *   node scripts/package-release.mjs
 *   node scripts/package-release.mjs --out artifacts/release --host 127.0.0.1
 *   node scripts/package-release.mjs --allow-missing-dist      # 还没构建时也打个包（会告警）
 *   node scripts/package-release.mjs --dry-run                # 只打印计划，不落盘
 *
 * 产物: artifacts/release/sublink-custom-<version>-<YYYYmmdd-HHMMSS>.tar.gz
 *
 * 包内布局（解包后 install.sh / update.sh 都吃这一种）:
 *   sublink-custom-<version>/
 *     VERSION                      # 第一行是版本号，update.sh 会读
 *     dist/server.mjs              # systemd 的 ExecStart 指向它
 *     dist/public/                 # Web UI 静态资源
 *     dist/catalog/                # 内置规则清单（catalog/ 存在时才有）
 *     deploy/{install,update,backup,uninstall}.sh + sublink-custom.service
 *     docs/deploy.md
 *     scripts/smoke.mjs            # 可在目标机上直接跑（纯 node、零依赖）
 *     package.json
 *
 * 为什么调系统 tar 而不是用 node 的 zlib 手写 tar：
 *   - 环境里没有 tar 相关依赖，也不该为打包加依赖；
 *   - Windows 10+ 自带 bsdtar（C:\Windows\System32\tar.exe），Linux 上就是 GNU tar，
 *     两边都能 `tar -czf out -C stage <dir>`；
 *   - GNU tar 能直接读 bsdtar 的产物（pax/ustar + gzip）。
 *
 * Windows 注意：所有 .sh / .service 都会强制转成 LF，避免 scp 到 Linux 后 dash 报
 * `$'\r': command not found`。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 中间产物统一出口：构建产物 artifacts/dist，安装包 artifacts/release。 */
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');
const DIST_DIR = path.join(ARTIFACTS_DIR, 'dist');
const DIST_REL = path.relative(ROOT, DIST_DIR).split(path.sep).join('/');
const RELEASE_DIR = path.join(ARTIFACTS_DIR, 'release');

/* ------------------------------------------------------------- 参数 ------ */

const HELP = `SubLinkCustom 打包脚本

用法:
  node scripts/package-release.mjs [选项]

选项:
  -h, --help              显示本帮助
      --out DIR           产物目录（默认 <repo>/artifacts/release）
      --version V         覆盖版本号（默认取 package.json 的 version）
      --timestamp TS      覆盖时间戳（默认当前本地时间 YYYYmmdd-HHMMSS，便于复现）
      --host H            在输出的 scp 提示里填目标主机（默认占位 <目标机>）
      --tar PATH          指定 tar 可执行文件（默认 PATH 里的 tar / Windows 自带 bsdtar）
      --allow-missing-dist
                           artifacts/dist/server.mjs 缺失时只告警不失败（包不完整，仅用于演练）
      --dry-run           只打印计划与将要打包的文件数，不生成 tar
      --keep-stage        保留 staging 目录（排查包内容时用）

前置:
  pnpm build   # 先生成 artifacts/dist/server.mjs + artifacts/dist/public（catalog 来自 catalog/）

产物:
  artifacts/release/sublink-custom-<version>-<YYYYmmdd-HHMMSS>.tar.gz
`;

function parseArgs(argv) {
  const opts = {
    out: RELEASE_DIR,
    version: '',
    timestamp: '',
    host: '',
    tar: '',
    allowMissingDist: false,
    dryRun: false,
    keepStage: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const need = (name) => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${name} 缺少参数值`);
      i += 1;
      return v;
    };
    switch (a) {
      case '-h':
      case '--help':
        process.stdout.write(HELP);
        process.exit(0);
        break;
      case '--out': opts.out = path.resolve(need('--out')); break;
      case '--version': opts.version = need('--version'); break;
      case '--timestamp': opts.timestamp = need('--timestamp'); break;
      case '--host': opts.host = need('--host'); break;
      case '--tar': opts.tar = need('--tar'); break;
      case '--allow-missing-dist': opts.allowMissingDist = true; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--keep-stage': opts.keepStage = true; break;
      default:
        if (a.startsWith('--out=')) opts.out = path.resolve(a.slice(6));
        else if (a.startsWith('--version=')) opts.version = a.slice(10);
        else if (a.startsWith('--timestamp=')) opts.timestamp = a.slice(12);
        else if (a.startsWith('--host=')) opts.host = a.slice(7);
        else if (a.startsWith('--tar=')) opts.tar = a.slice(6);
        else throw new Error(`未知参数: ${a}（--help 查看用法）`);
    }
  }
  return opts;
}

/* ------------------------------------------------------------- 工具 ------ */

const C = process.stdout.isTTY
  ? { r: '\u001b[0m', b: '\u001b[1;36m', g: '\u001b[32m', y: '\u001b[33m', e: '\u001b[31m' }
  : { r: '', b: '', g: '', y: '', e: '' };

const log = (...a) => console.log(...a);
const step = (m) => log(`\n${C.b}==>${C.r} ${m}`);
const ok = (m) => log(`${C.g}  ok${C.r} ${m}`);
const warn = (m) => console.error(`${C.y} warn${C.r} ${m}`);
const die = (m) => { console.error(`${C.e} ERROR${C.r} ${m}`); process.exit(1); };

const pad2 = (n) => String(n).padStart(2, '0');

function stampOf(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function isoLocal(d = new Date()) {
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${pad2(Math.floor(Math.abs(offMin) / 60))}:${pad2(Math.abs(offMin) % 60)}`;
}

function readText(p) {
  return fs.readFileSync(p, 'utf8');
}

/** 写文件并强制 LF（Windows 上模板/检出可能带 CRLF，Linux 侧 dash 会直接报错）。 */
function writeTextLf(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8');
}

function copyNormalized(src, dst) {
  const text = readText(src);
  writeTextLf(dst, text);
}

function runTar(bin, args, opts = {}) {
  const res = spawnSync(bin, args, { encoding: 'utf8', ...opts });
  if (res.error) {
    if (res.error.code === 'ENOENT') {
      die(`找不到 tar 可执行文件（${bin}）。Windows 10+ 自带 C:\\Windows\\System32\\tar.exe（bsdtar），
若被精简或 PATH 异常，可用 --tar "C:\\\\Windows\\\\System32\\\\tar.exe" 指定。`);
    }
    die(`执行 tar 失败: ${res.error.message}`);
  }
  if (res.status !== 0) {
    die(`tar ${args.join(' ')} 失败（exit ${res.status}）:\n${res.stderr || res.stdout || ''}`);
  }
  return res.stdout || '';
}

/** 递归列文件（相对路径，正斜杠），用于预估与清单。 */
function listFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(abs, base));
    else if (ent.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out;
}

/* ------------------------------------------------------------- 主流程 ---- */

const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    die(err.message);
  }

  step('1/7 读取项目信息');
  const pkgPath = path.join(ROOT, 'package.json');
  if (!fs.existsSync(pkgPath)) die(`找不到 ${pkgPath}`);
  const pkg = JSON.parse(readText(pkgPath));
  const version = opts.version || pkg.version;
  if (!version) die('无法确定版本号（package.json 没有 version，也没给 --version）');
  if (!/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(version)) die(`版本号含有不能进文件名的字符: ${version}`);
  const stamp = opts.timestamp || stampOf();
  if (!/^[0-9]{8}-[0-9]{6}$/.test(stamp)) die(`--timestamp 格式应为 YYYYmmdd-HHMMSS，收到: ${stamp}`);
  ok(`项目 ${pkg.name}@${version}，时间戳 ${stamp}`);

  step('2/7 检查 dist 产物');
  const distDir = DIST_DIR;
  const serverMjs = path.join(distDir, 'server.mjs');
  if (!fs.existsSync(serverMjs)) {
    const msg = `${DIST_REL}/server.mjs 不存在 —— 先执行 \`pnpm build\`（或 \`node scripts/build.mjs\`）`;
    if (!opts.allowMissingDist) die(`${msg}\n如果只是想演练打包流程，加 --allow-missing-dist。`);
    warn(`${msg}；--allow-missing-dist 已开启，继续打一个不完整的包`);
  } else {
    const kb = (fs.statSync(serverMjs).size / 1024).toFixed(1);
    ok(`${DIST_REL}/server.mjs ${kb} KB`);
  }
  for (const sub of ['public', 'catalog']) {
    const p = path.join(distDir, sub);
    if (fs.existsSync(p)) {
      ok(`${DIST_REL}/${sub} (${listFiles(p).length} 个文件)`);
    } else {
      warn(`${DIST_REL}/${sub} 不存在：${sub === 'public' ? 'Web UI 页面会 404（/sub 订阅端点不受影响）' : '内置规则清单缺失，需在 UI 里重新同步'}`);
    }
  }

  step('3/7 准备 staging');
  const rootName = `sublink-custom-${version}`;
  const stageRoot = path.join(opts.out, `.stage-${stamp}-${process.pid}`);
  const appRoot = path.join(stageRoot, rootName);
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(appRoot, { recursive: true });
  ok(`staging: ${stageRoot}`);

  if (fs.existsSync(distDir)) {
    fs.cpSync(distDir, path.join(appRoot, 'dist'), {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        if (SKIP_NAMES.has(base)) return false;
        if (base === 'node_modules') return false;
        return true;
      },
    });
    ok(`已复制 ${DIST_REL} → ${rootName}/dist`);
  }

  step('4/7 复制 deploy / docs / scripts 并统一 LF');
  const deployDir = path.join(ROOT, 'deploy');
  let deployCount = 0;
  if (fs.existsSync(deployDir)) {
    for (const ent of fs.readdirSync(deployDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const src = path.join(deployDir, ent.name);
      if (ent.name.endsWith('.sh') || ent.name.endsWith('.service')) {
        copyNormalized(src, path.join(appRoot, 'deploy', ent.name));
        if (ent.name.endsWith('.sh')) {
          try { fs.chmodSync(path.join(appRoot, 'deploy', ent.name), 0o755); } catch { /* Windows 上无所谓 */ }
        }
        deployCount += 1;
      }
    }
  } else {
    warn('deploy/ 不存在，包里将没有安装脚本');
  }
  ok(`deploy/ ${deployCount} 个文件（LF 已归一）`);

  // docs/ 留在仓库根（代码都在 SLC/ 里），其余仍在 SLC 下
  for (const rel of ['docs/deploy.md', 'scripts/smoke.mjs', 'package.json']) {
    const src =
      rel === 'docs/deploy.md' ? path.join(ROOT, '..', 'docs', 'deploy.md') : path.join(ROOT, rel);
    if (!fs.existsSync(src)) {
      warn(`缺少 ${rel}，跳过`);
      continue;
    }
    const dst = path.join(appRoot, rel);
    if (rel.endsWith('.md')) copyNormalized(src, dst);
    else {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      if (rel.endsWith('.mjs')) writeTextLf(dst, readText(dst)); // 统一 LF
    }
    ok(`已加入 ${rel}`);
  }

  const versionBody = [
    version,
    `built_at: ${isoLocal()}`,
    `built_on: ${os.platform()} ${os.release()}`,
    `node: ${process.version}`,
    `tar: ${opts.tar || 'tar'}`,
    '',
  ].join('\n');
  writeTextLf(path.join(appRoot, 'VERSION'), versionBody);
  ok('已写入 VERSION');

  const files = listFiles(appRoot);
  if (!opts.allowMissingDist && !files.includes('dist/server.mjs')) {
    die('staging 里没有 dist/server.mjs，包不可用，中止');
  }
  if (opts.dryRun) {
    step('5/7 --dry-run：不生成 tar');
    log(`  将打包 ${files.length} 个文件:`);
    for (const f of files.slice(0, 40)) log(`    ${rootName}/${f}`);
    if (files.length > 40) log(`    ... 其余 ${files.length - 40} 个`);
    fs.rmSync(stageRoot, { recursive: true, force: true });
    log('\n(dry-run 结束，未生成任何产物)');
    return;
  }

  step('5/7 调用系统 tar 打包');
  const tarBin = opts.tar || 'tar';
  const tarVersion = (() => {
    const res = spawnSync(tarBin, ['--version'], { encoding: 'utf8' });
    if (res.error) {
      die(`找不到 tar（${tarBin}）：${res.error.message}\nWindows 10+ 自带 C:\\Windows\\System32\\tar.exe，可用 --tar 指定。`);
    }
    return (res.stdout || res.stderr || '').split('\n')[0].trim();
  })();
  ok(`tar: ${tarVersion}`);

  fs.mkdirSync(opts.out, { recursive: true });
  const archive = path.join(opts.out, `${rootName}-${stamp}.tar.gz`);
  fs.rmSync(archive, { force: true });
  // -C 到 staging，只把 <rootName> 打进包：解包后不会污染 /opt
  runTar(tarBin, ['-czf', archive, '-C', stageRoot, rootName], { stdio: ['ignore', 'pipe', 'pipe'] });
  const size = fs.statSync(archive).size;
  if (size <= 0) die('tar 产物为 0 字节');
  ok(`${path.relative(ROOT, archive)} (${(size / 1024 / 1024).toFixed(2)} MB)`);

  step('6/7 校验产物');
  const listing = runTar(tarBin, ['-tzf', archive])
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const must = [`${rootName}/dist/server.mjs`, `${rootName}/VERSION`];
  for (const m of must) {
    if (opts.allowMissingDist && m.endsWith('dist/server.mjs')) continue;
    if (!listing.includes(m)) die(`包里缺少必需成员: ${m}`);
  }
  if (!listing.some((l) => l.startsWith(`${rootName}/deploy/`))) warn('包里没有 deploy/，目标机无法安装');
  ok(`解包条目 ${listing.length} 个，关键成员齐全`);

  const sha = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  ok(`sha256 ${sha}`);

  step('7/7 收尾');
  if (opts.keepStage) log(`  --keep-stage：保留 ${stageRoot}`);
  else fs.rmSync(stageRoot, { recursive: true, force: true });

  const rel = path.relative(ROOT, archive).split(path.sep).join('/');
  const host = opts.host || '<目标机>';
  // 登录用户名不落仓库：优先读环境变量 USER_SSH，缺省打印占位符。
  const sshUser = process.env.USER_SSH || '<用户>';
  log('\n==============================================================');
  ok('release 包已生成');
  log(`  文件      : ${rel}`);
  log(`  大小      : ${(size / 1024 / 1024).toFixed(2)} MB`);
  log(`  sha256    : ${sha}`);
  log(`  版本      : ${version} (${stamp})`);
  log('');
  log('  下一步（在开发机）:');
  log(`    scp ${rel} ${sshUser}@${host}:/tmp/`);
  log('');
  log('  在目标机（root）:');
  log(`    su -`);
  log(`    mkdir -p /tmp/rel && tar -xzf /tmp/${path.basename(archive)} -C /tmp/rel`);
  log(`    sh /tmp/rel/${rootName}/deploy/install.sh          # 首次`);
  log(`    sh /tmp/rel/${rootName}/deploy/update.sh /tmp/${path.basename(archive)}   # 升级`);
  log('');
  log('  验证（开发机，纯 node）:');
  log(`    node scripts/smoke.mjs --base http://${host}:8080 --password '<口令>' --fixture fixtures/airport-sample.yaml`);
  log('==============================================================');
}

try {
  main();
} catch (err) {
  die(err && err.stack ? err.stack : String(err));
}
