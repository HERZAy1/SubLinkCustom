#!/usr/bin/env node
/**
 * scripts/privacy-check.mjs —— 发布前隐私自检（纯 node 内置模块，零依赖，只读，不联网）
 *
 *   node scripts/privacy-check.mjs                  # 人类可读报告；有 🔴/🟡 命中则 exit 1
 *   node scripts/privacy-check.mjs --json           # 机器可读 JSON（CI / 存档 / 人工复核）
 *   node scripts/privacy-check.mjs --no-history     # 跳过 Git 历史扫描（快，但会漏掉旧 blob）
 *   node scripts/privacy-check.mjs --root <dir>     # 检查另一个仓库（自测用）
 *   node scripts/privacy-check.mjs --strict         # 关掉「长串 token」的降噪启发式
 *   node scripts/privacy-check.mjs --limit 0        # 每个小节不截断行数
 *   node scripts/privacy-check.mjs --verbose        # 额外打印豁免的判定依据
 *
 * 四组检查（准备公开仓库前跑一遍，exit 0 才发）:
 *
 *   A 工作区已跟踪文件（git ls-files）
 *       订阅/代理链接（ss:// ssr:// vmess:// vless:// trojan:// hysteria2:// tuic://、/sub/<长 token>、
 *       token= ctoken=、api/v1/client/subscribe、PRIVATE KEY、BEGIN OPENSSH）、密钥/口令赋值、
 *       个人环境痕迹（内网 IP、C:\Users\<name>、邮箱）、已知默认口令 passwd123、
 *       YAML/JSON 里的长 base64url 串（疑似 token）。
 *
 *   B Git 历史（git rev-list --all + git cat-file --batch）
 *       扫「所有提交里所有 blob 的文本」，命中报出「哪个提交、哪个路径」。
 *       ⚠ 要点：历史里的旧 blob 即使工作区已经删除，公开后仍可按 SHA 取到
 *         （git cat-file blob <sha>），所以「只清理工作区」不等于清理干净。
 *       历史里的二进制文件（截图 / 压缩包 / GeoIP 库 / ...）文本扫描看不到内容，
 *       单列一节「需人工确认」——「截图里印着订阅链接」这类问题只能靠人眼抓。
 *
 *   C 忽略规则与未跟踪残留
 *       .gitignore 是否覆盖 artifacts/ data/ sublink-data/ node_modules/ .env *.log tmp-*
 *       IPDatabase/ docs/ai-rules-patch.yaml screenshots/（缺哪条就报，并说明 git add -A 会把它提交）；
 *       git status 里未被忽略的未跟踪文件。
 *
 *   D 敏感文件名（工作区，跳过 node_modules / .git）
 *       .env* / *.pem / *.key / id_rsa* / *.p12 / *.log。
 *       已跟踪 = 🔴；被 .gitignore 拦住的未跟踪文件只提示（不进仓库，但别把整个目录打包分享）。
 *
 * 豁免（allowlist）: 见下方 ALLOW 数组。功能性默认值、测试向量、已人工确认的合法二进制
 *   在这里登记后降级为 ℹ️ 已豁免 —— 仍然打印出来，报告保持可审计，但不影响退出码。
 *
 * 退出码: 0 = 没有 🔴/🟡；1 = 有 🔴 或 🟡；2 = 脚本自身出错（git 不可用 / 不是仓库 / 参数错）。
 * 只读: 不写任何文件、不联网；git 子命令全是查询类
 *       （rev-parse / ls-files / rev-list / log / ls-tree / cat-file / status / check-ignore）。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 代码放在仓库根的 SLC/ 子目录里，但自检要覆盖整个仓库（README、docs、版本记录都在仓库根），
 * 所以默认根目录取 git 顶层；不在 git 仓库里时才退回脚本的上一级目录。
 */
function defaultRoot() {
  const probe = spawnSync('git', ['-C', HERE, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const top = probe.status === 0 ? (probe.stdout ?? '').trim() : '';
  return top ? path.resolve(top) : path.resolve(HERE, '..');
}

const DEFAULT_ROOT = defaultRoot();

/* ------------------------------------------------------------- 参数 ------ */

const HELP = `SubLinkCustom 发布前隐私自检（只读，零依赖）

用法:
  node scripts/privacy-check.mjs [选项]

选项:
  -h, --help        显示本帮助
      --json        只输出机器可读 JSON（明细不截断），便于 CI 或存档
      --no-history  跳过 Git 历史扫描（快；但旧 blob 里的凭据就查不到了）
      --root DIR    检查指定仓库（默认本脚本所在仓库的根目录；自测用）
      --strict      关掉「长 base64url 串」的降噪启发式（纯小写长串也算 token）
      --limit N     每个小节最多打印 N 行（默认 40，0 = 不限）
      --verbose     额外打印豁免判定的原始匹配依据

退出码:
  0  没有 🔴/🟡 命中，可以公开
  1  有 🔴 或 🟡 命中，先处理
  2  脚本自身出错（git 不可用 / 不是 git 仓库 / 参数错）

示例:
  node scripts/privacy-check.mjs
  node scripts/privacy-check.mjs --json > artifacts/privacy-report.json
  node scripts/privacy-check.mjs --no-history --limit 0
`;

/** 参数错误直接 exit 2：这是脚本自身问题，不是「仓库有问题」。 */
function die(msg) {
  console.error(`privacy-check: ${msg}`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { json: false, history: true, strict: false, verbose: false, limit: 40, root: DEFAULT_ROOT };
  const need = (i, name) => {
    if (argv[i + 1] === undefined) die(`${name} 缺少参数值`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '-h':
      case '--help':
        process.stdout.write(HELP);
        process.exit(0);
        break;
      case '--json': opts.json = true; break;
      case '--no-history': opts.history = false; break;
      case '--strict': opts.strict = true; break;
      case '--verbose': opts.verbose = true; break;
      case '--root': opts.root = path.resolve(need(i, '--root')); i += 1; break;
      case '--limit': opts.limit = Number(need(i, '--limit')); i += 1; break;
      default:
        if (a.startsWith('--root=')) opts.root = path.resolve(a.slice(7));
        else if (a.startsWith('--limit=')) opts.limit = Number(a.slice(8));
        else die(`未知参数: ${a}（--help 查看用法）`);
    }
  }
  if (!Number.isFinite(opts.limit) || opts.limit < 0) die('--limit 必须是非负整数');
  return opts;
}

const OPTS = parseArgs(process.argv.slice(2));

/* ------------------------------------------------------------- 输出 ------ */

const C = process.stdout.isTTY
  ? { r: '\u001b[0m', b: '\u001b[1;36m', g: '\u001b[32m', y: '\u001b[33m', e: '\u001b[31m', d: '\u001b[2m' }
  : { r: '', b: '', g: '', y: '', e: '', d: '' };

const log = (...a) => console.log(...a);
const dim = (s) => `${C.d}${s}${C.r}`;

/** 等宽字符宽度：CJK / emoji 占 2 列，用来对齐表格。 */
function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f000 && cp <= 0x1faff);
    w += wide ? 2 : 1;
  }
  return w;
}

function pad(s, width) {
  const text = String(s);
  return text + ' '.repeat(Math.max(0, width - dispWidth(text)));
}

/** 按显示宽度截断（表格里不要挤成一团）。 */
function clip(s, max) {
  const text = String(s);
  if (!max || dispWidth(text) <= max) return text;
  let out = '';
  let w = 0;
  for (const ch of text) {
    const cw = dispWidth(ch);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/**
 * 打印表格。第一列是级别图标；最后一列是原因，不截断。
 * clips 里给各列的最大显示宽度（不给就不截断）。
 */
function table(headers, rows, clips = []) {
  const cells = rows.map((row) => row.map((v, i) => (clips[i] ? clip(v ?? '', clips[i]) : String(v ?? ''))));
  const widths = headers.map((h, i) => Math.max(dispWidth(h), ...cells.map((r) => dispWidth(r[i] ?? '')), 2));
  const line = (list) => `  ${list.map((c, i) => pad(c, widths[i])).join('  ')}`.replace(/\s+$/, '');
  log(dim(line(headers)));
  log(dim(`  ${widths.map((w) => '─'.repeat(w)).join('  ')}`));
  for (const row of cells) log(line(row));
}

/* ------------------------------------------------------------- 规则 ------ */

const SEV = { RED: 'red', YELLOW: 'yellow', INFO: 'info' };
const ICON = { red: '🔴', yellow: '🟡', info: 'ℹ️' };
const RANK = { red: 3, yellow: 2, info: 1 };

const LOCKFILES = new Set(['pnpm-lock.yaml', 'pnpm-lock.yml', 'package-lock.json', 'yarn.lock', 'npm-shrinkwrap.json']);

function isLockfile(rel) {
  return LOCKFILES.has(path.posix.basename(rel));
}

/** 测试文件：长 base64 串在这里多半是测试向量，不按 token 报（其它规则照常扫）。 */
function isTestFile(rel) {
  return /(?:^|\/)test\//.test(rel) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel);
}

/** 二进制扩展名：文本扫描看不到里面写着什么，历史里单列「需人工确认」。 */
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', // 图片：截图里可能印着订阅链接
  '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.xz', '.zst',      // 压缩包
  '.db', '.sqlite', '.sqlite3', '.mrs', '.dat', '.mmdb', '.bin',     // 数据文件 / 规则库
  '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.pyc', '.wasm', '.so', '.dylib', '.exe', '.dll',
]);

function isBinaryExt(rel) {
  return BINARY_EXT.has(path.extname(rel).toLowerCase());
}

/** 有 NUL 字节基本就是二进制（兜住没有扩展名的情况）。 */
function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

/**
 * 长 base64url 串「像不像 token」的降噪启发式。
 * 纯小写长串几乎都是域名 / 单词 / 规则条目（fixtures 里的 geosite 域名就是这样），
 * 真正随机的 base64url token（本仓库是 32 字节随机数）几乎必然同时含大写字母和数字。
 * --strict 关掉这条启发式，全部上报。
 */
function looksLikeToken(s) {
  if (OPTS.strict) return true;
  return /[A-Z]/.test(s) && /\d/.test(s);
}

/**
 * 文本规则表。A/B 两组共用同一张表，所以规则要么带 g 标志，要么有 accept 过滤。
 *   level   严重度（red 必改 / yellow 需人工确认）
 *   label   命中类别
 *   reason  为什么是问题（报告里的「原因」列）
 *   re      正则（必须带 g）
 *   files   只在匹配这些路径时启用
 *   skip    这些路径不扫
 *   accept  命中后的二次过滤（降噪）
 */
const TEXT_RULES = [
  {
    id: 'proxy-uri',
    label: '订阅/代理链接',
    level: SEV.RED,
    reason: '明文代理链接可直接导入客户端使用，必须换成占位符',
    // 要求 scheme 后面至少 6 个非引号字符：'ss://' 这种协议前缀常量不会命中。
    re: /\b(?:ss|ssr|vmess|vless|trojan|hysteria2|hy2|tuic):\/\/[^\s'"`<>]{6,}/g,
  },
  {
    id: 'sub-path',
    label: '订阅地址 /sub/<token>',
    level: SEV.RED,
    reason: '带 token 的完整订阅地址，泄露即可拉走节点（本仓库 token 是 43 字符 base64url）',
    re: /\/sub\/[A-Za-z0-9_-]{16,}/g,
  },
  {
    id: 'token-param',
    label: 'token/ctoken 参数带值',
    level: SEV.RED,
    reason: 'URL 里带着疑似真实 token 的值（≥12 字符）',
    // 阈值 12：本仓库 token 是 43 字符 base64url；文档里被截断成 eyJhbGci… 的前缀不算。
    re: /\b(?:ctoken|token)=(['"]?)[A-Za-z0-9_\-.]{12,}\1/g,
  },
  {
    id: 'subscribe-api',
    label: '机场订阅端点形态',
    level: SEV.YELLOW,
    reason: '机场面板订阅端点（/api/v1/client/subscribe），配合真实域名就暴露了所用的机场',
    re: /api\/v1\/client\/subscribe/g,
  },
  {
    id: 'private-key',
    label: '私钥',
    level: SEV.RED,
    reason: '私钥/密钥块绝不允许进公开仓库',
    re: /(?:PRIVATE KEY|BEGIN OPENSSH)/g,
  },
  {
    id: 'secret-assign',
    label: '密钥/口令赋值',
    level: SEV.RED,
    reason: '代码/配置里写死的密钥、口令字面量（值 ≥12 字符）',
    re: /\b(?:api[_-]?key|secret|token|password|passwd)\b\s*[:=]\s*(['"])[^'"\r\n]{12,}\1/gi,
    // 值是变量引用（PASSWORD="${APP_PASSWORD:-}" / ${1#--password=}）就不是字面量，跳过。
    accept: (snippet) => {
      const value = snippet
        .slice(snippet.search(/[:=]/) + 1)
        .trim()
        .replace(/^['"]/, '');
      return !/^(?:\$\{|\$\(|\$[A-Za-z_])/.test(value);
    },
  },
  {
    id: 'private-ip',
    label: '内网 IP',
    level: SEV.YELLOW,
    reason: '内网地址暴露真实网络环境（部署环境指纹）',
    re: /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
    // RFC1918 网段「基地址」是网络定义不是主机地址（IP-CIDR,10.0.0.0/8 这类规则、SSRF 表里
    // 的 ['10.0.0.0', 8]），报出来只会制造噪音；真实主机地址一律照报。
    accept: (s) => !RFC1918_BLOCK_BASE.has(s),
  },
  {
    id: 'windows-home',
    label: '个人目录路径',
    level: SEV.RED,
    reason: 'Windows 本机绝对路径会带出用户名',
    re: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g,
  },
  {
    id: 'email',
    label: '邮箱',
    level: SEV.RED,
    reason: '个人邮箱地址（提交作者信息另算，见报告结尾的人工确认清单）',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    skip: (rel) => isLockfile(rel),
  },
  {
    id: 'default-password',
    label: '已知默认口令',
    level: SEV.RED,
    reason: 'passwd123 是公开默认口令；作为功能性默认值必须在 allowlist 登记（且部署时必须能覆盖）',
    re: /passwd123/g,
  },
  {
    id: 'long-token',
    label: 'YAML/JSON 里的长 token',
    level: SEV.RED,
    reason: '配置文件里 ≥32 字符的 base64url 串，很可能就是 token（排除 lockfile 与测试文件）',
    re: /[A-Za-z0-9_-]{32,}/g,
    files: /\.(?:ya?ml|json)$/i,
    skip: (rel) => isLockfile(rel) || isTestFile(rel),
    accept: looksLikeToken,
  },
];

/** RFC1918 三个标准网段的基地址：出现在规则/SSRF 表里是网络定义，不是某台主机。 */
const RFC1918_BLOCK_BASE = new Set(['10.0.0.0', '172.16.0.0', '192.168.0.0']);

/**
 * .gitignore 该覆盖的东西（缺一条就意味着 git add -A 会把对应内容提交进仓库）。
 * 仓库根 = 代码目录本身；docs/、版本记录、排查脚本都在仓库之外，不需要规则。
 */
const REQUIRED_IGNORES = [
  { pattern: 'artifacts/', sample: 'artifacts/privacy-probe.txt', why: '构建产物 / 截图 / 规则缓存' },
  { pattern: 'node_modules/', sample: 'node_modules/privacy-probe/index.js', why: '依赖目录' },
  { pattern: 'data/', sample: 'data/privacy-probe.json', why: '运行时数据（订阅与配置，含节点与 token）' },
  { pattern: 'sublink-data/', sample: 'sublink-data/privacy-probe.json', why: '目标机数据目录' },
  { pattern: '.env', sample: '.env', why: '环境变量（APP_PASSWORD / APP_SECRET）' },
  { pattern: '*.log', sample: 'privacy-probe.log', why: '日志（可能带 token 与内网地址）' },
  { pattern: 'tmp-*', sample: 'tmp-privacy-probe', why: '临时探测目录' },
  { pattern: 'screenshots/', sample: 'screenshots/privacy-probe.png', why: 'UI 截图（可能印着订阅链接与内网 IP）' },
];

/**
 * 豁免清单（allowlist）。
 *   { path, pattern, reason }             文本命中：path 匹配且命中片段匹配 pattern
 *   { path, pattern, matchLine: true, ... } 片段没匹配上时再看整行（默认不看，免得「同一行
 *                                         恰好有 passwd123」把旁边的内网 IP 也一起豁免）
 *   { kind: 'binary-history', path, ... } 历史二进制：按路径匹配，需人工打开确认过再登记
 * path 支持字符串（精确）、含 * / ** 的通配、或 RegExp；pattern 是 RegExp。
 * ⚠ 登记时必须写清「为什么安全」，否则下一个人无从复核。
 */
const ALLOW = [
  /* 功能性默认口令：能被配置覆盖，且文档里公开声明过，公开仓库里必须保留。 */
  { path: 'src/server/config.ts', pattern: /passwd123/, reason: 'APP_PASSWORD 的功能性默认值（可用环境变量覆盖），公开仓库必须保留' },
  { path: 'deploy/install.sh', pattern: /passwd123/, reason: '安装脚本 DEFAULT_PASSWORD 功能性默认值（--password / APP_PASSWORD 可覆盖）' },
  { path: 'scripts/smoke.mjs', pattern: /passwd123/, reason: '冒烟脚本 --password 默认值，与 APP_PASSWORD 默认值一致' },
  { path: 'scripts/package-release.mjs', pattern: /passwd123/, reason: '打包脚本打印的部署提示，引用的是公开默认口令' },
  { path: 'tools/*.mjs', pattern: /passwd123/, reason: '本地联调脚本 --password 默认值（参数可覆盖）' },
  { path: 'tools/*.py', pattern: /passwd123/, reason: '本地联调脚本默认口令（参数/环境变量可覆盖）' },
  { path: 'tools/*.sh', pattern: /passwd123/, reason: '本地联调脚本默认口令（参数可覆盖）' },
  { path: 'test/**', pattern: /passwd123/, reason: '测试用公开默认口令，配合临时 DATA_DIR，不含真实凭据' },

  /* 明确是占位符的位置（example.com / 中文占位域名），不是真实机场。 */
  { path: 'src/web/pages/subscriptions/AddSubscriptionModal.tsx', pattern: /example\.com\/api\/v1\/client\/subscribe/, matchLine: true, reason: '输入框的占位提示（example.com 假地址）' },
  { path: 'docs/deploy.md', pattern: /机场域名\/api\/v1\/client\/subscribe\?token=xxx/, matchLine: true, reason: '文档里的占位 URL：机场域名 + token=xxx，不是真实机场' },

  /* 具体文件的测试向量（放在 test/** 通配之前，理由更精确）。 */
  { path: 'test/server/fetch.test.ts', pattern: /\b(?:10\.1\.2\.3|10\.0\.0\.5|172\.16\.0\.1|192\.168\.1\.1)\b/, reason: 'SSRF 拦截用例固定使用 RFC1918 文档地址作测试向量' },
  { path: 'test/server/auth-hardening.test.ts', pattern: /\b10\.0\.0\.\d{1,3}\b/, reason: '限流/可信代理用例里的多来源 IP 测试向量（x-forwarded-for 的第二个值），不是部署环境' },

  /* 安全配置相关的假凭据与 TOTP 测试向量：全部是占位值，仓库里不含任何真实凭据或真实 TOTP 密钥。 */
  { path: 'src/shared/security.ts', pattern: /passwd123/, reason: '口令强度检查里对「内置默认口令」的显式拒绝（与 config.ts 同一份公开默认值）' },
  { path: 'deploy/docker-entrypoint.sh', pattern: /passwd123/, reason: '容器入口对「口令仍是内置默认值」的检测，用于在日志里告警（不含真实口令）' },
  { path: 'test/server/security-totp.test.ts', pattern: /(?:secret|key)\s*[:=]\s*['"][^'"]{12,}['"]/i, matchLine: true, reason: 'RFC 6238 附录 B 官方向量里的公开测试密钥（GEZDGNBV…，不是任何真实设备的密钥）' },
  { path: 'test/server/security-store.test.ts', pattern: /(?:secret|password|SECRET|PASSWORD)\s*[:=]\s*['"][^'"]{12,}['"]/i, matchLine: true, reason: '存储层用例的假口令/假密钥（临时 DATA_DIR，与真实实例无关）' },
  { path: 'test/server/security-routes.test.ts', pattern: /(?:secret|password|SECRET|PASSWORD)\s*[:=]\s*['"][^'"]{12,}['"]/i, matchLine: true, reason: '路由用例的假口令/假密钥（临时 DATA_DIR，与真实实例无关）' },
  { path: 'test/web/security-settings.test.ts', pattern: /(?:secret|password|SECRET|PASSWORD)\s*[:=]\s*['"][^'"]{12,}['"]/i, matchLine: true, reason: '前端渲染用例里的假凭据/假 TOTP 密钥占位' },
  { path: 'test/web/login-modes.test.ts', pattern: /(?:secret|password|PASSWORD)\s*[:=]\s*['"][^'"]{12,}['"]/i, matchLine: true, reason: '登录页模式下发报文用例里的假凭据占位' },
  { path: 'test/server/fixtures.ts', pattern: /10\.1\.2\.3/, reason: '规则集解析用例里的 RFC1918 地址（测试向量）' },
  { path: 'test/server/render-profile.test.ts', pattern: /Sj10bnYDe7w6V29E/, reason: '夹具里 jp1.example.com 节点的假口令（节点主机是占位域名）' },

  /* 测试向量的通用形态：占位域名、模板拼接、明显的假常量。 */
  { path: 'test/**', pattern: /(?:example\.(?:com|org|net|invalid)|127\.0\.0\.1|localhost|topsecret|dummy|fake)/, matchLine: true, reason: '测试向量：example.* 占位域名 + 假口令，不含真实节点或真实 token' },
  { path: 'test/**', pattern: /\$\{/, matchLine: true, reason: '测试里用模板拼接构造样例（值运行时才出现），不含字面凭据' },
  { path: 'test/**', pattern: /(?:test-secret|token-abcdefghijklmnop|token-prf_|placeholder)/, reason: '测试占位常量（test-secret-… / token-abcdef…），不含真实凭据' },

  /* 检测器自身：文件里出现的是它自己的规则字面量（正则、样例、说明），不是真实凭据。
     改这个文件时必须守住这条：只能放「规则」，不许贴任何真实 token / 真实机场地址。 */
  { path: 'scripts/privacy-check.mjs', pattern: /(?:ss|ssr|vmess|vless|trojan|hysteria2?|tuic):\/\/|PRIVATE KEY|OPENSSH|passwd123|api\/v1\/client\/subscribe/, matchLine: true, reason: '检测规则本身的字面量（正则与豁免样例），文件内不含任何真实凭据或真实机场地址' },

  /* 已人工确认过的合法历史二进制：当前为空（B2 里报出来的都还没确认）。 */
  // { kind: 'binary-history', path: 'screenshots/01-login.png', reason: '登录页截图，已逐张确认无订阅链接/内网地址' },
];

/* ------------------------------------------------------ 豁免匹配 ------ */

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const withDouble = escaped.replace(/\*\*/g, '\u0000');
  const withSingle = withDouble.replace(/\*/g, '[^/]*');
  return new RegExp(`^${withSingle.replace(/\u0000/g, '.*')}$`);
}

/**
 * 代码从仓库根挪进了 SLC/，而豁免清单是按「仓库根相对路径」写的：
 * 工作区路径再去掉 SLC/ 前缀试一次，历史里的旧路径（本来就无前缀）不受影响。
 */
const CODE_ROOT_PREFIX = 'SLC/';

function pathMatches(matcher, rel) {
  const candidates = [rel];
  if (typeof rel === 'string' && rel.startsWith(CODE_ROOT_PREFIX)) {
    candidates.push(rel.slice(CODE_ROOT_PREFIX.length));
  }
  return candidates.some((candidate) => matchesOne(matcher, candidate));
}

function matchesOne(matcher, rel) {
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(rel);
  }
  if (typeof matcher !== 'string') return false;
  if (matcher === rel) return true;
  if (!matcher.includes('*')) return false;
  return globToRegExp(matcher).test(rel);
}

/** 命中豁免清单就返回那条登记（用来打「已豁免 + 理由」），否则 null。 */
function allowFor(kind, rel, snippet, line) {
  for (const item of ALLOW) {
    if ((item.kind || 'text') !== kind) continue;
    if (!pathMatches(item.path, rel)) continue;
    if (item.pattern instanceof RegExp) {
      item.pattern.lastIndex = 0;
      if (item.pattern.test(snippet ?? '')) return item;
      if (item.matchLine) {
        item.pattern.lastIndex = 0;
        if (item.pattern.test(line ?? '')) return item;
      }
      continue;
    }
    return item;
  }
  return null;
}

/* ------------------------------------------------------------- git ------ */

const MAX_BUFFER = 256 * 1024 * 1024;

function runGit(args, input) {
  const res = spawnSync('git', args, {
    cwd: OPTS.root,
    input,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' },
  });
  if (res.error) die(`无法执行 git（${res.error.message}）`);
  return { code: res.status, out: res.stdout ?? Buffer.alloc(0), err: (res.stderr ?? Buffer.alloc(0)).toString('utf8') };
}

function gitText(args) {
  const r = runGit(args);
  if (r.code !== 0) die(`git ${args.join(' ')} 失败: ${r.err.trim()}`);
  return r.out.toString('utf8');
}

function gitLines(args) {
  return gitText(args).split('\n').filter((l) => l.length > 0);
}

/** 一次问多个路径「有没有被忽略」，返回 Map<path, { source, sourceLine, pattern }>。 */
function checkIgnore(paths) {
  const map = new Map();
  const list = [...new Set(paths)].filter(Boolean);
  if (!list.length) return map;
  // 不用 -z：-v 的输出是「<source>:<行号>:<规则>\t<路径>」，按 Tab 切一刀就够，
  // 顺带关掉 core.quotepath，中文路径不会被转义成 \344\270\255 这种。
  const r = runGit(['-c', 'core.quotepath=false', 'check-ignore', '--no-index', '-v', '--stdin'], `${list.join('\n')}\n`);
  if (r.code !== 0 && r.code !== 1) die(`git check-ignore 失败: ${r.err.trim()}`);
  for (const line of r.out.toString('utf8').split('\n')) {
    if (!line) continue;
    const tabAt = line.indexOf('\t');
    if (tabAt < 0) continue;
    const m = /^(.*?):(\d+):(.*)$/.exec(line.slice(0, tabAt));
    if (!m) continue;
    map.set(line.slice(tabAt + 1), { source: m[1], sourceLine: Number(m[2]), pattern: m[3] });
  }
  return map;
}

/* --------------------------------------------------- 扫描工具函数 ------ */

/** 脱敏：只留前 8 个字符，报告本身不许二次泄露。 */
function mask(text) {
  return `${String(text).slice(0, 8)}…`;
}

/**
 * 同一行可能被多条规则同时抓住（password: 'passwd123' 既算「口令赋值」又算「默认口令」），
 * 只保留最严重、最具体的那条；无关命中（同一行里的 IP 与邮箱）都保留。
 */
function dedupeLineHits(hits) {
  const groups = new Map();
  for (const h of hits) {
    const key = `${h.path}\u0000${h.line}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(h);
  }
  const kept = [];
  for (const list of groups.values()) {
    const sorted = [...list].sort((a, b) => RANK[b.rule.level] - RANK[a.rule.level] || b.snippet.length - a.snippet.length);
    const winners = [];
    for (const h of sorted) {
      if (winners.some((w) => w.snippet === h.snippet || w.snippet.includes(h.snippet))) continue;
      winners.push(h);
    }
    kept.push(...winners);
  }
  return kept.sort((a, b) => a.line - b.line || a.rule.id.localeCompare(b.rule.id));
}

/** 扫一段文本，返回「行号 + 命中片段 + 规则」。 */
function scanText(text, rel) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    for (const rule of TEXT_RULES) {
      if (rule.files && !rule.files.test(rel)) continue;
      if (rule.skip && rule.skip(rel)) continue;
      rule.re.lastIndex = 0;
      let m;
      while ((m = rule.re.exec(line)) !== null) {
        if (!m[0]) {
          rule.re.lastIndex += 1;
          continue;
        }
        if (rule.accept && !rule.accept(m[0], line)) continue;
        hits.push({ rule, path: rel, line: i + 1, snippet: m[0], text: line });
      }
    }
  }
  return dedupeLineHits(hits);
}

/** 把一次命中变成一条报告条目（变了 level 就是被豁免了）。 */
function toFinding(hit, section, extra = {}) {
  const allow = allowFor('text', hit.path, hit.snippet, hit.text);
  return {
    section,
    rule: hit.rule.id,
    label: hit.rule.label,
    level: allow ? SEV.INFO : hit.rule.level,
    severity: hit.rule.level,
    path: hit.path,
    line: hit.line,
    commit: extra.commit ?? '',
    blob: extra.blob ?? '',
    snippet: hit.snippet,
    masked: mask(hit.snippet),
    reason: hit.rule.reason,
    allowed: Boolean(allow),
    allowReason: allow ? allow.reason : '',
    note: extra.note ?? '',
  };
}

function countLevels(list) {
  const c = { red: 0, yellow: 0, info: 0 };
  for (const f of list) c[f.level] += 1;
  return c;
}

function sortFindings(list) {
  return [...list].sort(
    (a, b) =>
      RANK[b.level] - RANK[a.level] ||
      a.path.localeCompare(b.path) ||
      (a.line || 0) - (b.line || 0) ||
      a.rule.localeCompare(b.rule),
  );
}

/* ------------------------------------------------------------- A ------ */

function checkTrackedFiles(state) {
  const tracked = gitText(['ls-files', '-z']).split('\0').filter(Boolean);
  state.tracked = tracked.length;
  const findings = [];
  let skipped = 0;
  for (const rel of tracked) {
    const abs = path.join(OPTS.root, rel);
    if (!fs.existsSync(abs)) continue; // 工作区里已删除（暂存/未暂存），交给 git status 报
    if (isBinaryExt(rel)) {
      skipped += 1;
      continue;
    }
    const buf = fs.readFileSync(abs);
    if (looksBinary(buf)) {
      skipped += 1;
      continue;
    }
    state.aScanned += 1;
    for (const hit of scanText(buf.toString('utf8'), rel)) findings.push(toFinding(hit, 'A'));
  }
  state.aSkippedBinary = skipped;
  return { findings, tracked };
}

/* ------------------------------------------------------------- B ------ */

/**
 * 扫完所有提交里所有 blob 的文本。
 * 同一 (路径, 规则) 跨多个历史版本会重复命中，这里按「路径 + 规则」聚合成一行，
 * 行号取前几个样本，并给出「涉及多少个 blob / 多少个提交 / 最早在哪个提交」。
 */
function checkHistory(state) {
  const revs = gitLines(['rev-list', '--all']);
  state.historyCommits = revs.length;
  if (!revs.length) return { text: [], binary: [] };

  // 提交元数据：用于「最早出现在哪个提交」。
  const meta = new Map();
  for (const line of gitLines(['log', '--all', '--format=%H%x1f%cI%x1f%s'])) {
    const [sha, date, subject] = line.split('\x1f');
    meta.set(sha, { sha, short: sha.slice(0, 7), date, subject: subject ?? '' });
  }

  // 某个提交还被哪些 ref 指着（main / origin/main / tag）：决定「公开后还能不能取到」。
  const refCache = new Map();
  const refsContaining = (sha) => {
    if (!sha) return [];
    if (refCache.has(sha)) return refCache.get(sha);
    const r = runGit(['for-each-ref', `--contains=${sha}`, '--format=%(refname:short)']);
    const list = r.code === 0 ? r.out.toString('utf8').split('\n').filter(Boolean) : [];
    refCache.set(sha, list);
    return list;
  };

  // blob -> { size, paths:Set, commits:Set }
  const blobs = new Map();
  for (const rev of revs) {
    const raw = runGit(['ls-tree', '-r', '-l', '-z', '--full-tree', rev]);
    if (raw.code !== 0) die(`git ls-tree ${rev} 失败: ${raw.err.trim()}`);
    for (const entry of raw.out.toString('utf8').split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const [mode, type, sha, sizeText] = entry.slice(0, tab).split(/\s+/);
      if (type !== 'blob') continue;
      const rel = entry.slice(tab + 1);
      let rec = blobs.get(sha);
      if (!rec) {
        rec = { sha, size: Number(sizeText) || 0, paths: new Set(), commits: new Set() };
        blobs.set(sha, rec);
      }
      rec.paths.add(rel);
      rec.commits.add(rev);
    }
  }
  state.historyBlobs = blobs.size;

  // 一次 cat-file --batch 把所有 blob 读完（比逐条 spawn 快一个量级）。
  const shas = [...blobs.keys()];
  const res = runGit(['cat-file', '--batch'], `${shas.join('\n')}\n`);
  if (res.code !== 0) die(`git cat-file --batch 失败: ${res.err.trim()}`);

  const buf = res.out;
  const textAgg = new Map(); // `${rule}\0${path}` -> 聚合记录
  const binaryAgg = new Map(); // path -> 聚合记录
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = buf.toString('utf8', pos, nl);
    pos = nl + 1;
    const parts = header.split(' ');
    if (parts.length < 3) continue; // "<sha> missing"
    const [sha, type, sizeText] = parts;
    const size = Number(sizeText);
    if (!Number.isFinite(size)) continue;
    const content = buf.subarray(pos, pos + size);
    pos += size + 1;
    if (type !== 'blob') continue;
    const rec = blobs.get(sha);
    if (!rec) continue;
    const paths = [...rec.paths].sort();
    const primary = paths[0];

    if (paths.some(isBinaryExt) || looksBinary(content)) {
      let agg = binaryAgg.get(primary);
      if (!agg) {
        agg = { path: primary, paths: new Set(paths), blobs: [], commits: new Set() };
        binaryAgg.set(primary, agg);
      }
      paths.forEach((p) => agg.paths.add(p));
      agg.blobs.push({ sha, size });
      rec.commits.forEach((c) => agg.commits.add(c));
      continue;
    }

    for (const hit of scanText(content.toString('utf8'), primary)) {
      const key = `${hit.rule.id}\u0000${primary}`;
      let agg = textAgg.get(key);
      if (!agg) {
        agg = { rule: hit.rule, path: primary, paths: new Set(paths), hits: [], blobs: new Set(), commits: new Set() };
        textAgg.set(key, agg);
      }
      agg.hits.push({ line: hit.line, snippet: hit.snippet, text: hit.text, blob: sha });
      agg.blobs.add(sha);
      rec.commits.forEach((c) => agg.commits.add(c));
    }
  }

  // 文本命中：每个 (规则, 路径) 一行，样本最多 3 条。
  const text = [];
  for (const agg of textAgg.values()) {
    const commits = [...agg.commits].map((c) => meta.get(c)).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date));
    const first = commits[0];
    // 同一处内容在多个 blob 里重复出现，按「行号 + 片段」去重后再取样。
    const unique = [];
    const seen = new Set();
    for (const h of agg.hits) {
      const k = `${h.line}\u0000${h.snippet}`;
      if (seen.has(k)) continue;
      seen.add(k);
      unique.push(h);
    }
    unique.sort((a, b) => a.line - b.line);
    const samples = unique.slice(0, 3);
    const allows = samples.map((s) => allowFor('text', agg.path, s.snippet, s.text));
    const allAllowed = allows.every(Boolean);
    const allowHit = allows.find(Boolean);
    const refs = refsContaining(first?.sha);
    text.push({
      section: 'B',
      rule: agg.rule.id,
      label: agg.rule.label,
      level: allAllowed ? SEV.INFO : agg.rule.level,
      severity: agg.rule.level,
      path: agg.path,
      line: samples[0]?.line ?? 0,
      commit: first ? first.short : '',
      commitFull: first ? first.sha : '',
      commitDate: first ? first.date : '',
      commitSubject: first ? first.subject : '',
      blobCount: agg.blobs.size,
      commitCount: commits.length,
      hitCount: unique.length,
      refs,
      snippet: samples[0]?.snippet ?? '',
      masked: mask(samples[0]?.snippet ?? ''),
      samples: samples.map((s) => ({ line: s.line, masked: mask(s.snippet) })),
      reason: agg.rule.reason,
      allowed: allAllowed,
      allowReason: allAllowed ? allowHit.reason : '',
      note: [
        `共 ${unique.length} 处 / ${agg.blobs.size} 个 blob / ${commits.length} 个提交`,
        refs.length ? `仍可从 ${refs.join('、')} 取到` : '当前无 ref 可达，但按 SHA 仍可取到',
        agg.paths.size > 1 ? `另有 ${agg.paths.size - 1} 条历史路径` : '',
      ]
        .filter(Boolean)
        .join('；'),
    });
  }

  // 二进制：每个路径一行，列出体积与最早提交，交给人眼确认。
  const binary = [];
  for (const agg of binaryAgg.values()) {
    const commits = [...agg.commits].map((c) => meta.get(c)).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date));
    const first = commits[0];
    const totalKb = Math.round(agg.blobs.reduce((s, b) => s + b.size, 0) / 1024);
    const ext = path.extname(agg.path).slice(1).toUpperCase() || '二进制';
    const allow = allowFor('binary-history', agg.path, agg.path, '');
    const biggest = [...agg.blobs].sort((a, b) => b.size - a.size)[0];
    const refs = refsContaining(first?.sha);
    binary.push({
      section: 'B',
      rule: 'binary-history',
      label: '历史二进制文件',
      level: allow ? SEV.INFO : SEV.YELLOW,
      severity: SEV.YELLOW,
      path: agg.path,
      line: 0,
      commit: first ? first.short : '',
      commitFull: first ? first.sha : '',
      commitDate: first ? first.date : '',
      blobCount: agg.blobs.length,
      blob: biggest.sha,
      refs,
      snippet: `${ext} ${totalKb}KB`,
      masked: `${ext} ${totalKb}KB`,
      reason: '文本扫描看不到图片/压缩包里的内容（截图里可能印着订阅链接、token、内网 IP），需人工打开确认',
      allowed: Boolean(allow),
      allowReason: allow ? allow.reason : '',
      note: [
        `共 ${agg.blobs.length} 个 blob`,
        `取出复核：git cat-file blob ${biggest.sha.slice(0, 7)} > review.bin`,
        refs.length ? `仍可从 ${refs.join('、')} 取到` : '当前无 ref 可达，但按 SHA 仍可取到',
        agg.paths.size > 1 ? `另有 ${agg.paths.size - 1} 条历史路径` : '',
      ]
        .filter(Boolean)
        .join('；'),
    });
  }

  return { text, binary };
}

/* ------------------------------------------------------------- C ------ */

function checkIgnoreRules(state) {
  const samples = REQUIRED_IGNORES.map((r) => r.sample);
  const ignored = checkIgnore(samples);

  const findings = [];
  let covered = 0;
  for (const rule of REQUIRED_IGNORES) {
    const hit = ignored.get(rule.sample);
    if (hit) {
      covered += 1;
      state.ignoreCovered.push(`${rule.pattern} ← .gitignore:${hit.sourceLine}`);
      continue;
    }
    findings.push({
      section: 'C',
      group: 'ignore',
      rule: 'gitignore-missing',
      label: '缺少忽略规则',
      level: SEV.YELLOW,
      severity: SEV.YELLOW,
      path: '.gitignore',
      line: 0,
      commit: '',
      blob: '',
      snippet: rule.pattern,
      masked: rule.pattern,
      reason: `${rule.why}：缺这条规则，git add -A 会把它提交进仓库`,
      allowed: false,
      allowReason: '',
      note: `在 .gitignore 里加一行 ${rule.pattern}`,
    });
  }
  state.ignoreCoveredCount = covered;
  state.ignoreTotal = REQUIRED_IGNORES.length;
  return findings;
}

function checkUntracked() {
  const raw = gitText(['status', '--porcelain', '-z', '--untracked-files=all']);
  const entries = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const rec = parts[i];
    if (!rec) continue;
    const code = rec.slice(0, 2);
    const rel = rec.slice(3);
    entries.push({ code, path: rel });
    if (code.includes('R') || code.includes('C')) i += 1; // 重命名/复制还有一个源路径字段
  }

  const findings = [];
  for (const e of entries.filter((x) => x.code === '??')) {
    findings.push({
      section: 'C',
      group: 'untracked',
      rule: 'untracked-unignored',
      label: '未跟踪且未被忽略',
      level: SEV.YELLOW,
      severity: SEV.YELLOW,
      path: e.path,
      line: 0,
      commit: '',
      blob: '',
      snippet: '(未跟踪)',
      masked: '(未跟踪)',
      reason: 'git status 里的未跟踪文件且没有被 .gitignore 拦住：git add -A 会把它提交进仓库',
      allowed: false,
      allowReason: '',
      note: '确认内容可以公开，或加进 .gitignore（提交后这条提示自然消失）',
    });
  }
  return { findings, entries };
}

/* ------------------------------------------------------------- D ------ */

const SENSITIVE_NAME = /^(?:\.env.*|.*\.pem|.*\.key|id_rsa.*|.*\.p12|.*\.log)$/i;

/** 走一遍工作区找敏感文件名（只读目录，跳过 node_modules 与 .git）。 */
function walkSensitive(root) {
  const found = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(root, rel) : root;
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name === '.git' || ent.name === 'node_modules') continue;
        stack.push(childRel);
        continue;
      }
      if (!ent.isFile()) continue;
      if (SENSITIVE_NAME.test(ent.name)) found.push(childRel);
    }
  }
  return found.sort();
}

function checkSensitiveNames() {
  const found = walkSensitive(OPTS.root);
  if (!found.length) return [];
  const tracked = new Set(gitText(['ls-files', '-z']).split('\0').filter(Boolean));
  const untracked = found.filter((p) => !tracked.has(p));
  const ignored = checkIgnore(untracked);

  const findings = [];
  for (const rel of found) {
    const isTracked = tracked.has(rel);
    const ignoreHit = ignored.get(rel);
    if (isTracked) {
      findings.push({
        section: 'D', group: 'sensitive', rule: 'tracked-sensitive-name', label: '已跟踪的敏感文件',
        level: SEV.RED, severity: SEV.RED, path: rel, line: 0, commit: '', blob: '',
        snippet: '(已跟踪)', masked: '(已跟踪)',
        reason: '这个文件名本身就是敏感物（环境变量/私钥/证书/日志），已进版本库，公开即泄露',
        allowed: false, allowReason: '',
        note: 'git rm --cached 之后加进 .gitignore，并检查历史里是否也有（见 B 组）',
      });
    } else if (ignoreHit) {
      findings.push({
        section: 'D', group: 'sensitive', rule: 'ignored-sensitive-name', label: '被忽略的敏感文件',
        level: SEV.INFO, severity: SEV.INFO, path: rel, line: 0, commit: '', blob: '',
        snippet: '(未跟踪)', masked: '(未跟踪)',
        reason: `已被 .gitignore 拦住（${ignoreHit.source}:${ignoreHit.sourceLine}），不会进仓库`,
        allowed: false, allowReason: '',
        note: '但别把整个目录打包分享出去（安装包/压缩包会把它带上）',
      });
    } else {
      findings.push({
        section: 'D', group: 'sensitive', rule: 'untracked-sensitive-name', label: '未跟踪的敏感文件',
        level: SEV.YELLOW, severity: SEV.YELLOW, path: rel, line: 0, commit: '', blob: '',
        snippet: '(未跟踪)', masked: '(未跟踪)',
        reason: '敏感文件名且没有被 .gitignore 覆盖，git add -A 会把它提交进仓库',
        allowed: false, allowReason: '',
        note: '加进 .gitignore 或删掉',
      });
    }
  }
  return findings;
}

/* --------------------------------------------------------- 报告打印 ------ */

/**
 * 打印一组命中。列：级别 / 文件 / 行号 / 命中摘要 / 原因；B 组多一列「首次出现的提交」。
 * 排序按「级别 → 路径 → 行号」，🔴/🟡 全打印（受 --limit 限制），
 * 已豁免的 ℹ️ 默认只打前 12 行并给出总数，免得淹没真正要处理的问题（--verbose / --limit 0 全打）。
 */
function printRows(findings, { withCommit = false, clips = [] } = {}) {
  const headers = withCommit
    ? ['级别', '首次出现', '文件', '行号', '命中摘要', '原因']
    : ['级别', '文件', '行号', '命中摘要', '原因'];
  const sorted = sortFindings(findings);
  const blocking = sorted.filter((f) => f.level !== SEV.INFO);
  const exempt = sorted.filter((f) => f.level === SEV.INFO);
  const unlimited = OPTS.limit === 0;
  const shownBlocking = unlimited ? blocking : blocking.slice(0, OPTS.limit);
  const exemptCap = unlimited || OPTS.verbose ? exempt.length : Math.min(exempt.length, 12);
  const shown = [...shownBlocking, ...exempt.slice(0, exemptCap)];

  const rows = shown.map((f) => {
    const levelCell = f.allowed ? `${ICON[f.level]} 已豁免` : ICON[f.level];
    const res = f.allowed ? `${f.reason} ← ${f.allowReason}` : f.reason;
    const cells = [levelCell];
    if (withCommit) cells.push(f.commit || '-');
    cells.push(f.path, f.line ? String(f.line) : '-', f.masked, [res, f.note].filter(Boolean).join('；'));
    return cells;
  });
  table(headers, rows, clips);

  const hiddenBlocking = blocking.length - shownBlocking.length;
  const hiddenExempt = exempt.length - exemptCap;
  if (hiddenBlocking > 0) log(dim(`  … 另有 ${hiddenBlocking} 行 🔴/🟡 未显示（--limit 0 看全部，或 --json 导出明细）`));
  if (hiddenExempt > 0) log(dim(`  … 另有 ${hiddenExempt} 处已豁免命中未显示（--verbose 或 --limit 0 看全部）`));
}

function printSectionA(findings) {
  const c = countLevels(findings);
  log(`\n${C.b}── A. 工作区已跟踪文件（git ls-files）${C.r}  ${dim(`🔴 ${c.red} / 🟡 ${c.yellow} / ℹ️ ${c.info}`)}`);
  if (!findings.length) {
    log(`  ${C.g}✓ 已跟踪文件里没有命中${C.r}`);
    return;
  }
  printRows(sortFindings(findings), { clips: [13, 44, 6, 24, 100] });
}

function printSectionB(text, binary) {
  const all = [...text, ...binary];
  const c = countLevels(all);
  log(`\n${C.b}── B. Git 历史（git rev-list --all + git cat-file --batch）${C.r}  ${dim(`🔴 ${c.red} / 🟡 ${c.yellow} / ℹ️ ${c.info}`)}`);
  log(
    dim(
      '   ⚠ 历史里的旧 blob 即使工作区已删除，公开后仍可按 SHA 取到（git cat-file blob <sha>）；\n' +
        '     只清理工作区 ≠ 清理干净，要么改写历史，要么确认这些内容可以公开。',
    ),
  );
  if (!OPTS.history) {
    log(`  ${C.y}⊘ 已跳过（--no-history）：历史 blob 没查，别把这一节当成「干净」${C.r}`);
    return;
  }
  if (!all.length) {
    log(`  ${C.g}✓ 历史 blob 里没有命中${C.r}`);
    return;
  }
  if (text.length) {
    log(`\n  ${C.b}B1 历史文本命中${C.r} ${dim('（按「路径 + 规则」聚合，样本最多 3 处）')}`);
    printRows(sortFindings(text), { withCommit: true, clips: [13, 10, 40, 6, 22, 100] });
  }
  if (binary.length) {
    log(`\n  ${C.b}B2 历史二进制文件（需人工确认）${C.r} ${dim('（文本扫描看不到内容：截图可能印着订阅链接 / token / 内网 IP）')}`);
    printRows(sortFindings(binary), { withCommit: true, clips: [13, 10, 40, 6, 22, 100] });
  }
}

function printSectionC(ignoreFindings, untrackedFindings, state) {
  log(
    `\n${C.b}── C. 忽略规则与未跟踪残留${C.r}  ${dim(
      `.gitignore 必需规则 ${state.ignoreCoveredCount}/${state.ignoreTotal} 条覆盖；未跟踪未忽略 ${untrackedFindings.length} 个`,
    )}`,
  );
  if (ignoreFindings.length) {
    log(`\n  ${C.b}C1 .gitignore 缺口${C.r}`);
    printRows(sortFindings(ignoreFindings), { clips: [13, 22, 6, 24, 100] });
  } else {
    log(`  ${C.g}✓ 必需忽略规则齐全${C.r}`);
  }
  if (untrackedFindings.length) {
    log(`\n  ${C.b}C2 未跟踪且未被忽略${C.r}`);
    printRows(sortFindings(untrackedFindings), { clips: [13, 44, 6, 14, 100] });
  } else {
    log(`  ${C.g}✓ 没有未跟踪的残留文件${C.r}`);
  }
  if (OPTS.verbose && state.ignoreCovered.length) {
    log(dim(`  ${state.ignoreCovered.join('\n  ')}`));
  }
}

function printSectionD(findings) {
  const c = countLevels(findings);
  log(`\n${C.b}── D. 敏感文件名（工作区，跳过 node_modules / .git）${C.r}  ${dim(`🔴 ${c.red} / 🟡 ${c.yellow} / ℹ️ ${c.info}`)}`);
  if (!findings.length) {
    log(`  ${C.g}✓ 没有 .env / *.pem / *.key / id_rsa* / *.p12 / *.log${C.r}`);
    return;
  }
  printRows(sortFindings(findings), { clips: [13, 44, 6, 14, 100] });
}

/* ------------------------------------------------------------- 主流程 ------ */

function main() {
  if (!fs.existsSync(OPTS.root)) die(`目录不存在: ${OPTS.root}`);
  const probe = runGit(['rev-parse', '--git-dir']);
  if (probe.code !== 0) die(`不是 git 仓库: ${OPTS.root}`);

  // 空仓库（还没第一次提交）也要能跑：HEAD 不存在时退化成占位符，而不是直接报错。
  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.code === 0 ? branchRes.out.toString('utf8').trim() : '(空仓库)';
  const headRes = runGit(['rev-parse', '--short', 'HEAD']);
  const headSha = headRes.code === 0 ? headRes.out.toString('utf8').trim() : '(无提交)';
  const state = {
    tracked: 0,
    aScanned: 0,
    aSkippedBinary: 0,
    historyCommits: 0,
    historyBlobs: 0,
    ignoreCovered: [],
    ignoreCoveredCount: 0,
    ignoreTotal: 0,
  };

  const a = checkTrackedFiles(state).findings;
  const b = OPTS.history ? checkHistory(state) : { text: [], binary: [] };
  const cIgnore = checkIgnoreRules(state);
  const { findings: cUntracked } = checkUntracked();
  const d = checkSensitiveNames();

  const all = [...a, ...b.text, ...b.binary, ...cIgnore, ...cUntracked, ...d];
  const counts = countLevels(all);
  const blocking = counts.red + counts.yellow;

  if (OPTS.json) {
    const payload = {
      tool: 'privacy-check',
      version: 1,
      generatedAt: new Date().toISOString(),
      root: OPTS.root,
      git: { branch, head: headSha, commits: state.historyCommits, blobs: state.historyBlobs },
      options: { history: OPTS.history, strict: OPTS.strict, limit: OPTS.limit },
      counts: { red: counts.red, yellow: counts.yellow, info: counts.info, total: all.length },
      blocking,
      ok: blocking === 0,
      scanned: {
        trackedFiles: state.tracked,
        trackedTextFiles: state.aScanned,
        trackedBinaryFiles: state.aSkippedBinary,
        historyCommits: state.historyCommits,
        historyBlobs: state.historyBlobs,
        ignoreRules: { total: state.ignoreTotal, covered: state.ignoreCoveredCount },
      },
      findings: all.map((f) => ({
        section: f.section,
        group: f.group ?? '',
        rule: f.rule,
        label: f.label,
        level: f.level,
        severity: f.severity,
        path: f.path,
        line: f.line,
        commit: f.commit ?? '',
        commitFull: f.commitFull ?? '',
        blob: f.blob ?? '',
        blobCount: f.blobCount ?? 0,
        hitCount: f.hitCount ?? 0,
        refs: f.refs ?? [],
        masked: f.masked,
        samples: f.samples ?? [],
        reason: f.reason,
        allowed: f.allowed,
        allowReason: f.allowReason,
        note: f.note ?? '',
      })),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exit(blocking === 0 ? 0 : 1);
  }

  log(`${C.b}SubLinkCustom 发布前隐私自检${C.r}`);
  log(dim(`仓库    ${OPTS.root}  (${branch} @ ${headSha})`));
  log(dim(`生成    ${new Date().toISOString()}`));
  log(
    dim(
      `范围    A 已跟踪文件 ${state.tracked} 个（扫描文本 ${state.aScanned} / 跳过二进制 ${state.aSkippedBinary}）` +
        ` · B 历史 ${state.historyCommits} 个提交 / ${state.historyBlobs} 个唯一 blob` +
        ` · C .gitignore 必需规则 ${state.ignoreCoveredCount}/${state.ignoreTotal}`,
    ),
  );
  if (!OPTS.history) log(dim('        （--no-history：B 组已跳过，旧 blob 未检查）'));

  printSectionA(a);
  printSectionB(b.text, b.binary);
  printSectionC(cIgnore, cUntracked, state);
  printSectionD(d);

  log(`\n${C.b}── 总结${C.r}`);
  log(`总结：🔴 ${counts.red} 项、🟡 ${counts.yellow} 项、ℹ️ ${counts.info} 项（共 ${all.length} 条命中）`);
  if (blocking === 0) {
    log(dim('       ℹ️ 是已登记豁免的命中（功能默认值 / 测试向量 / 已确认的合法二进制），不算失败。'));
    log(`${C.g}结论：没有需要处理的隐私问题，可以公开。${C.r}`);
    process.exit(0);
  }
  log(dim('       处理方式：① 脱敏成占位符；② 补 .gitignore；③ 确认无误后登记到 scripts/privacy-check.mjs 的 ALLOW；'));
  log(dim('                 ④ 历史里的内容要去掉，只能改写历史（旧 blob 按 SHA 仍可取到）。'));
  log(`${C.e}结论：发现 ${blocking} 项需要处理（🔴 ${counts.red} / 🟡 ${counts.yellow}），先别公开。${C.r}`);
  process.exit(1);
}

main();
