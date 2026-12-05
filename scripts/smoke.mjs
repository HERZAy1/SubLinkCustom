#!/usr/bin/env node
/**
 * scripts/smoke.mjs —— SubLinkCustom 端到端冒烟测试（本地 / 远端通用，纯 node，零依赖）
 *
 *   node scripts/smoke.mjs --base http://127.0.0.1:8080 --password '<口令>'
 *   node scripts/smoke.mjs --base http://127.0.0.1:8080 --password '<口令>' \
 *                          --fixture fixtures/airport-sample.yaml
 *   node scripts/smoke.mjs --base http://127.0.0.1:8080 --skip-sync --keep
 *
 * 覆盖的链路（每一步打印 PASS/FAIL 与耗时，任一失败 exit 1）:
 *   1) GET  /healthz                              → 200 {"ok":true}
 *   2) POST /api/auth/login                       → 204 + Set-Cookie，再 GET /api/auth/me 校验会话
 *   3) POST /api/subscriptions  (content 上传)     → 200 SubscriptionView
 *   4) GET  /api/subscriptions                    → 200 数组，proxyCount 之和 > 50
 *   5) GET  /api/catalog                          → 200，sets 长度 > 0
 *   6) POST /api/catalog/sync  {keys:[..2 个..]}   → 200 SyncReport（只同步 2 个，避免几十分钟）
 *   7) POST /api/profiles                         → 200 ProfileView（含 id / token）
 *   8) PUT  /api/profiles/<id> 加一个 group        → 200（用 catalog 里第一个非 base 的 key）
 *   9) POST /api/profiles/<id>/preview            → 200 PreviewResponse，yaml 含 proxy-groups / rules
 *  10) GET  /sub/<token>                          → 200 text/yaml、有 profile-update-interval 头、
 *                                                  正文含 MATCH
 *
 * 契约依据 backend-core 的实现（2026-11 定稿）: 登录 204、订阅列表裸数组、sync 永远 200、
 * profile 创建时即返回 token、PUT 支持扁平 groups、DELETE 返回 204。
 *
 * 依赖: 只用 node 内置 fetch（Node >= 20，目标机是 24.21.0）。不读 node_modules，不 import 项目代码，
 *       所以既能从开发机跑，也能复制到目标机用 `node /opt/sublink-custom/scripts/smoke.mjs` 跑。
 */
import fs from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------- 参数 ------ */

const HELP = `SubLinkCustom 冒烟测试

用法:
  node scripts/smoke.mjs [选项]

选项:
  -h, --help             显示本帮助
      --base URL         服务地址（默认 http://127.0.0.1:8080；末尾斜杠会被去掉）
      --password 口令    管理口令（默认取环境变量 APP_PASSWORD，再回退程序内置的试用默认口令）
      --fixture FILE     机场订阅样例（clash YAML / base64 / 链接列表均可），用 content 上传
      --sync-keys A,B    指定要同步的规则 key（默认自动挑 2 个非 base 的 key）
      --skip-sync        跳过规则同步（上游慢或离线环境用）
      --timeout MS       普通请求超时（默认 20000）
      --sync-timeout MS  同步请求超时（默认 180000，上游拉取可能很慢）
      --ua UA            访问 /sub 时使用的 User-Agent（默认 clash-verge/v2.0.0，走 provider 模式）
      --keep             保留本次创建的订阅/配置，不清理（排查用）
      --verbose          打印关键响应片段
      --quiet            只打印最终结论

示例:
  node scripts/smoke.mjs --base http://127.0.0.1:8080 --password '<口令>' \\
                         --fixture fixtures/airport-sample.yaml
`;

function parseArgs(argv) {
  const opts = {
    base: process.env.SMOKE_BASE || 'http://127.0.0.1:8080',
    password: process.env.APP_PASSWORD || 'passwd123',
    fixture: '',
    syncKeys: [],
    skipSync: false,
    timeout: 20000,
    syncTimeout: 180000,
    ua: 'clash-verge/v2.0.0',
    keep: false,
    verbose: false,
    quiet: false,
  };
  const need = (i, name) => {
    if (argv[i + 1] === undefined) throw new Error(`${name} 缺少参数值`);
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
      case '--base': opts.base = need(i, '--base'); i += 1; break;
      case '--password': opts.password = need(i, '--password'); i += 1; break;
      case '--fixture': opts.fixture = need(i, '--fixture'); i += 1; break;
      case '--sync-keys': opts.syncKeys = need(i, '--sync-keys').split(',').map((s) => s.trim()).filter(Boolean); i += 1; break;
      case '--skip-sync': opts.skipSync = true; break;
      case '--timeout': opts.timeout = Number(need(i, '--timeout')); i += 1; break;
      case '--sync-timeout': opts.syncTimeout = Number(need(i, '--sync-timeout')); i += 1; break;
      case '--ua': opts.ua = need(i, '--ua'); i += 1; break;
      case '--keep': opts.keep = true; break;
      case '--verbose': opts.verbose = true; break;
      case '--quiet': opts.quiet = true; break;
      default:
        if (a.startsWith('--base=')) opts.base = a.slice(7);
        else if (a.startsWith('--password=')) opts.password = a.slice(11);
        else if (a.startsWith('--fixture=')) opts.fixture = a.slice(10);
        else if (a.startsWith('--sync-keys=')) opts.syncKeys = a.slice(12).split(',').map((s) => s.trim()).filter(Boolean);
        else if (a.startsWith('--timeout=')) opts.timeout = Number(a.slice(10));
        else if (a.startsWith('--sync-timeout=')) opts.syncTimeout = Number(a.slice(17));
        else if (a.startsWith('--ua=')) opts.ua = a.slice(5);
        else throw new Error(`未知参数: ${a}（--help 查看用法）`);
    }
  }
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) throw new Error('--timeout 必须是正数毫秒');
  if (!Number.isFinite(opts.syncTimeout) || opts.syncTimeout <= 0) throw new Error('--sync-timeout 必须是正数毫秒');
  opts.base = opts.base.replace(/\/+$/, '');
  return opts;
}

/* ------------------------------------------------------------- 输出 ------ */

const C = process.stdout.isTTY
  ? { r: '\u001b[0m', b: '\u001b[1;36m', g: '\u001b[32m', y: '\u001b[33m', e: '\u001b[31m', d: '\u001b[2m' }
  : { r: '', b: '', g: '', y: '', e: '', d: '' };

const say = (...a) => { if (!OPTS.quiet) console.log(...a); };
const out = (...a) => console.log(...a);
const detail = (m) => { if (OPTS.verbose) say(`      ${C.d}${m}${C.r}`); };

/* ------------------------------------------------------------- 状态 ------ */

let OPTS = null;
const results = [];
let cookie = '';

const STATE = {
  subscriptionId: '',
  subscriptionLabel: '',
  createdSubscription: false,
  profileId: '',
  token: '',
  syncKeys: [],
  catalogKeys: [],
};

/* ------------------------------------------------------------- 工具 ------ */

class StepError extends Error {}

function assert(cond, msg) {
  if (!cond) throw new StepError(msg);
}

/** 断言列表非空：区分「没给 --fixture」和「上传了但列表为空」两种原因。 */
function assertListNotEmpty(list) {
  if (list.length > 0) return;
  if (!OPTS.fixture) {
    throw new StepError('订阅列表为空：本次没给 --fixture，请先用 --fixture 上传一份样例订阅');
  }
  throw new StepError('上传订阅后列表仍为空：POST /api/subscriptions 可能没有落盘（看服务端日志）');
}

function ms(t0) {
  return `${(performance.now() - t0).toFixed(0)}ms`;
}

function trunc(v, n = 200) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (!s) return String(v);
  return s.length > n ? `${s.slice(0, n)}…(${s.length})` : s;
}

/** 发请求；超时/网络错误包成 StepError，顺手把状态码和方法塞进错误信息。 */
async function http(method, pathname, { body, timeout, headers = {}, expected } = {}) {
  const url = `${OPTS.base}${pathname}`;
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (cookie) h.cookie = cookie;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout ?? OPTS.timeout),
      redirect: 'manual',
    });
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? `超时 ${timeout ?? OPTS.timeout}ms` : (err?.message || String(err));
    throw new StepError(`${method} ${url} 失败: ${reason}`);
  }
  if (expected !== undefined) {
    const okCodes = Array.isArray(expected) ? expected : [expected];
    if (!okCodes.includes(res.status)) {
      const text = await res.text().catch(() => '');
      throw new StepError(`${method} ${pathname} 期望 ${okCodes.join('/')}，实际 ${res.status}：${trunc(text, 300)}`);
    }
  }
  return res;
}

async function jsonOf(res, pathname) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new StepError(`GET/POST ${pathname} 返回的不是 JSON：${trunc(text, 300)}`);
  }
}

/** 从响应里抽 cookie（Node 20+ 有 getSetCookie，老版本退化到字符串切分）。 */
async function captureCookies(res) {
  let raw = [];
  if (typeof res.headers.getSetCookie === 'function') raw = res.headers.getSetCookie();
  else {
    const joined = res.headers.get('set-cookie') || '';
    if (joined) raw = joined.split(/,(?=\s*[\w.-]+=)/);
  }
  const pairs = raw.map((c) => c.split(';')[0].trim()).filter((c) => c.includes('='));
  if (!pairs.length) return [];
  cookie = pairs.join('; ');
  return pairs;
}

/** 统一的步骤执行器：捕获失败、计时、打印 PASS/FAIL。 */
async function stepRun(no, total, name, fn) {
  const label = `[${no}/${total}] ${name}`;
  const t0 = performance.now();
  try {
    const note = await fn();
    const elapsed = ms(t0);
    results.push({ label, ok: true, elapsed });
    if (!OPTS.quiet) {
      say(`${C.g}PASS${C.r} ${label.padEnd(46, '.')} ${elapsed.padStart(7)}  ${note ?? ''}`);
    }
    return true;
  } catch (err) {
    const elapsed = ms(t0);
    const message = err instanceof StepError ? err.message : (err?.stack || String(err));
    results.push({ label, ok: false, elapsed, message });
    // FAIL 一律输出（--quiet 也不吞）
    out(`${C.e}FAIL${C.r} ${label.padEnd(46, '.')} ${elapsed.padStart(7)}  ${message}`);
    return false;
  }
}

/* ------------------------------------------------------------- 步骤 ------ */

async function stepHealthz() {
  const res = await http('GET', '/healthz', { expected: 200 });
  const body = await jsonOf(res, '/healthz');
  assert(body.ok === true, `/healthz 返回的 ok 不是 true：${trunc(body)}`);
  detail(`body=${trunc(body)}`);
  return `version=${body.version ?? '?'} uptime=${body.uptime ?? '?'}`;
}

async function stepLogin() {
  const res = await http('POST', '/api/auth/login', {
    body: { password: OPTS.password },
    expected: [200, 204],
  });
  const pairs = await captureCookies(res);
  assert(pairs.length > 0, '登录成功但没有下发 Set-Cookie（会话 cookie 缺失）');
  detail(`cookies=${pairs.map((p) => p.split('=')[0]).join(',')}`);

  // 用拿到的 cookie 再确认一次会话可用：能区分「登录发了 cookie」和「cookie 真能鉴权」
  const me = await http('GET', '/api/auth/me', { expected: 200 });
  const meBody = await jsonOf(me, '/api/auth/me');
  assert(meBody.authenticated === true, `/api/auth/me 未认证：${trunc(meBody)}`);
  return `cookie=${pairs[0].split('=')[0]}, me.authenticated=true`;
}

async function stepUploadSubscription() {
  if (!OPTS.fixture) return '跳过（未给 --fixture）';
  const abs = path.resolve(OPTS.fixture);
  assert(fs.existsSync(abs), `fixture 不存在: ${abs}`);
  const content = fs.readFileSync(abs, 'utf8');
  assert(content.length > 0, `fixture 是空文件: ${abs}`);
  assert(content.length < 5 * 1024 * 1024, 'fixture 超过 5MB（服务端上限 maxFetchBytes）');

  STATE.subscriptionLabel = `smoke-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
  const res = await http('POST', '/api/subscriptions', {
    body: { label: STATE.subscriptionLabel, content },
    expected: 200,
  });
  const view = await jsonOf(res, '/api/subscriptions');
  detail(`view=${trunc({ id: view.id, status: view.status, proxyCount: view.proxyCount, format: view.format })}`);
  assert(view.id, `创建订阅没有返回 id：${trunc(view)}`);
  assert(view.status !== 'error', `订阅解析失败（status=error）：${view.lastError || '无 lastError'}`);
  assert(Number(view.proxyCount) > 0, `订阅解析出 0 个节点：${trunc(view)}`);
  STATE.subscriptionId = view.id;
  STATE.createdSubscription = true;
  return `id=${view.id} proxyCount=${view.proxyCount} format=${view.format ?? '?'}`;
}

async function stepListSubscriptions() {
  const res = await http('GET', '/api/subscriptions', { expected: 200 });
  const body = await jsonOf(res, '/api/subscriptions');
  const list = Array.isArray(body) ? body : (Array.isArray(body?.subscriptions) ? body.subscriptions : null);
  assert(list !== null, `GET /api/subscriptions 期望数组，实际：${trunc(body)}`);
  detail(`count=${list.length} proxyCounts=${list.map((s) => s.proxyCount).join(',')}`);
  assertListNotEmpty(list);

  let total = 0;
  for (const s of list) total += Number(s.proxyCount) || 0;
  assert(total > 50, `节点总数 ${total} 未超过 50（期望解析出 88 个真实节点）`);

  if (!STATE.subscriptionId) {
    // 没给 fixture 时，用已有订阅继续往下走（要求至少有一条 enabled 的）
    const usable = list.find((s) => s.status === 'ok' && (Number(s.proxyCount) || 0) > 0);
    assert(usable, '没有 --fixture，且已有订阅里没有可用（status=ok 且 proxyCount>0）的条目');
    STATE.subscriptionId = usable.id;
    detail(`复用已有订阅 ${usable.id}`);
  }
  return `subscriptions=${list.length} nodes=${total}`;
}

async function stepCatalog() {
  const res = await http('GET', '/api/catalog', { expected: 200 });
  const body = await jsonOf(res, '/api/catalog');
  assert(Array.isArray(body.sets), `GET /api/catalog 缺少 sets 数组：${trunc(body)}`);
  assert(body.sets.length > 0, 'catalog.sets 为空（manifest 未加载？）');
  STATE.catalogKeys = body.sets.map((s) => s.key).filter(Boolean);
  const nonBase = body.sets.filter((s) => s.key && s.category !== 'base');
  const pick = nonBase.length ? nonBase : body.sets;
  if (OPTS.syncKeys.length) STATE.syncKeys = OPTS.syncKeys.slice(0, 2);
  else STATE.syncKeys = pick.slice(0, 2).map((s) => s.key);
  detail(`sets=${body.sets.length} categories=${(body.categories || []).length} picked=${STATE.syncKeys.join(',')}`);
  return `sets=${body.sets.length} 非base=${nonBase.length}`;
}

async function stepSync() {
  if (OPTS.skipSync) return '跳过（--skip-sync）';
  assert(STATE.syncKeys.length > 0, '没有可同步的 key（catalog 为空？）');
  // 只同步 2 个 key：上游一次拉取可能几十秒，全量同步会跑很久
  const res = await http('POST', '/api/catalog/sync', {
    body: { keys: STATE.syncKeys },
    timeout: OPTS.syncTimeout,
    expected: 200,
  });
  const report = await jsonOf(res, '/api/catalog/sync');
  detail(`report=${trunc({ total: report.total, updated: report.updated, unchanged: report.unchanged, failed: report.failed, entries: (report.entries || []).map((e) => `${e.key}:${e.status}`) })}`);
  assert(report && typeof report.total === 'number', `sync 返回的不是 SyncReport：${trunc(report)}`);
  assert(report.total > 0, 'SyncReport.total 为 0（一个 key 都没同步）');
  const okCount = (Number(report.updated) || 0) + (Number(report.unchanged) || 0);
  assert(okCount > 0, `同步全部失败（updated=0, unchanged=0, failed=${report.failed ?? '?'}）：${trunc(report.entries || [])}（jsDelivr 不可达时会这样）`);
  return `total=${report.total} updated=${report.updated} unchanged=${report.unchanged} failed=${report.failed}`;
}

async function stepCreateProfile() {
  const name = `smoke-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`;
  const body = { name };
  if (STATE.subscriptionId) body.subscriptionIds = [STATE.subscriptionId];
  const res = await http('POST', '/api/profiles', { body, expected: [200, 201] });
  const view = await jsonOf(res, '/api/profiles');
  detail(`view=${trunc({ id: view.id, token: view.token ? '<有>' : '<无>', subscriptionUrl: view.subscriptionUrl, ruleCount: view.ruleCount })}`);
  assert(view.id, `创建配置没有返回 id：${trunc(view)}`);
  assert(view.token, '创建配置没有返回 token（/sub/<token> 无法测试）');
  STATE.profileId = view.id;
  STATE.token = view.token;
  return `id=${view.id} token=${String(view.token).slice(0, 10)}…`;
}

async function stepAddGroup() {
  assert(STATE.profileId, '前置步骤失败（没有 profileId）');
  const key = STATE.syncKeys[0] || STATE.catalogKeys.find((k) => !k.startsWith('builtin/')) || STATE.catalogKeys[0];
  assert(key, 'catalog 里没有可用的 ruleset key');
  const group = {
    id: 'group-smoke',
    name: 'smoke-test',
    rulesetKeys: [key],
    target: 'main',
    enabled: true,
    order: 0,
    includeIp: false,
  };
  // PUT 支持扁平形态：{groups:[...]} 直接合并进 config（groups 是全量替换语义）
  const res = await http('PUT', `/api/profiles/${encodeURIComponent(STATE.profileId)}`, {
    body: { groups: [group] },
    expected: 200,
  });
  const view = await jsonOf(res, `/api/profiles/${STATE.profileId}`);
  const groups = view?.config?.groups ?? view?.groups ?? [];
  detail(`groups=${trunc(groups)}`);
  assert(Array.isArray(groups) && groups.length > 0, `PUT 之后 config.groups 仍为空：${trunc(view)}`);
  const saved = groups.find((g) => g.id === 'group-smoke');
  assert(!!saved, `PUT 之后找不到 group-smoke：${trunc(groups)}`);
  assert(Array.isArray(saved.rulesetKeys) && saved.rulesetKeys.includes(key), `group-smoke 的 rulesetKeys 没保存：${trunc(saved)}`);
  return `key=${key} groups=${groups.length}`;
}

async function stepPreview() {
  assert(STATE.profileId, '前置步骤失败（没有 profileId）');
  const res = await http('POST', `/api/profiles/${encodeURIComponent(STATE.profileId)}/preview`, {
    body: {},
    expected: 200,
  });
  const body = await jsonOf(res, `/api/profiles/${STATE.profileId}/preview`);
  const yaml = typeof body.yaml === 'string' ? body.yaml : '';
  assert(yaml.length > 0, `preview 返回的 yaml 为空：${trunc(body)}`);
  detail(`yaml 前 300 字：${yaml.slice(0, 300).replace(/\n/g, ' | ')}`);
  assert(/^proxy-groups:/m.test(yaml), 'preview 的 yaml 里没有 proxy-groups:');
  assert(/^rules:/m.test(yaml), 'preview 的 yaml 里没有 rules:');
  assert(yaml.includes('MATCH'), 'preview 的 yaml 里没有 MATCH 兜底规则');
  return `yaml=${yaml.length}B ruleCount=${body.ruleCount ?? '?'} groups=${(body.groups || []).length}`;
}

async function stepSubscriptionEndpoint() {
  assert(STATE.token, '前置步骤失败（没有 token）');
  const url = `/sub/${encodeURIComponent(STATE.token)}`;
  const res = await http('GET', url, { headers: { 'user-agent': OPTS.ua }, expected: 200 });
  const ctype = res.headers.get('content-type') || '';
  const interval = res.headers.get('profile-update-interval');
  const userinfo = res.headers.get('subscription-userinfo');
  const body = await res.text();
  detail(`content-type=${ctype} profile-update-interval=${interval} subscription-userinfo=${userinfo || '(无)'}`);
  detail(`body 前 200 字：${body.slice(0, 200).replace(/\n/g, ' | ')}`);

  assert(/yaml/i.test(ctype), `Content-Type 不是 yaml：${ctype || '(缺失)'}`);
  assert(interval !== null, '响应头缺少 profile-update-interval');
  assert(/^\d+$/.test(String(interval).trim()), `profile-update-interval 不是数字：${interval}`);
  assert(/^proxy-groups:/m.test(body), '/sub 正文里没有 proxy-groups:');
  assert(/^rules:/m.test(body), '/sub 正文里没有 rules:');
  assert(body.includes('MATCH'), '/sub 正文里没有 MATCH 兜底规则');
  return `type=${ctype.split(';')[0]} interval=${interval} bytes=${body.length}`;
}

/* ------------------------------------------------------------- 清理 ------ */

async function cleanup() {
  if (OPTS.keep) {
    say(`\n${C.y}保留${C.r} 本次创建的 profile=${STATE.profileId || '-'} subscription=${STATE.subscriptionId || '-'}`);
    return;
  }
  const done = [];
  if (STATE.profileId) {
    const res = await http('DELETE', `/api/profiles/${encodeURIComponent(STATE.profileId)}`, { expected: [200, 204, 404] }).catch((e) => e);
    done.push(res instanceof Error ? `profile 清理失败(${res.message})` : 'profile 已删除');
    STATE.profileId = '';
  }
  // 只删自己建的订阅；没给 --fixture 时复用的是现网已有订阅，绝不能删
  if (STATE.subscriptionId && STATE.createdSubscription) {
    const res = await http('DELETE', `/api/subscriptions/${encodeURIComponent(STATE.subscriptionId)}`, { expected: [200, 204, 404] }).catch((e) => e);
    done.push(res instanceof Error ? `subscription 清理失败(${res.message})` : 'subscription 已删除');
    STATE.subscriptionId = '';
  }
  if (done.length) say(`\n${C.d}清理: ${done.join('，')}${C.r}`);
}

/* ------------------------------------------------------------- 主流程 ---- */

async function main() {
  const started = performance.now();
  say(`${C.b}SubLinkCustom smoke${C.r}  base=${OPTS.base}  node=${process.version}`);

  let order = 0;
  const TOTAL = 10;

  await stepRun(++order, TOTAL, 'GET /healthz', stepHealthz);
  await stepRun(++order, TOTAL, 'POST /api/auth/login (+ /api/auth/me)', stepLogin);
  await stepRun(++order, TOTAL, 'POST /api/subscriptions (content)', stepUploadSubscription);
  const listOk = await stepRun(++order, TOTAL, 'GET /api/subscriptions (proxyCount>50)', stepListSubscriptions);
  const catOk = await stepRun(++order, TOTAL, 'GET /api/catalog (sets>0)', stepCatalog);
  if (!listOk || !catOk) {
    say(`\n${C.e}前置步骤失败，跳过后续依赖步骤${C.r}`);
  } else {
    await stepRun(++order, TOTAL, 'POST /api/catalog/sync (2 keys)', stepSync);
    const profOk = await stepRun(++order, TOTAL, 'POST /api/profiles', stepCreateProfile);
    if (profOk) {
      await stepRun(++order, TOTAL, 'PUT /api/profiles/:id (add group)', stepAddGroup);
      await stepRun(++order, TOTAL, 'POST /api/profiles/:id/preview', stepPreview);
      await stepRun(++order, TOTAL, 'GET /sub/<token>', stepSubscriptionEndpoint);
    } else {
      say(`\n${C.e}建 profile 失败，跳过 preview 与 /sub${C.r}`);
    }
  }

  await cleanup();

  const failed = results.filter((r) => !r.ok);
  const elapsed = ms(started);
  const line = '─'.repeat(72);
  out(`\n${line}`);
  if (failed.length === 0) {
    out(`${C.g}全部通过${C.r}  ${results.length}/${results.length} 步  ${elapsed}`);
  } else {
    out(`${C.e}失败 ${failed.length} 步${C.r} / 共 ${results.length} 步  ${elapsed}`);
    for (const f of failed) out(`  ${C.e}✗${C.r} ${f.label}  ${f.elapsed}\n    ${f.message}`);
  }
  if (STATE.token) {
    out(`${C.d}订阅地址: ${OPTS.base}/sub/${STATE.token}${C.r}`);
    out(`${C.d}（客户端 UA 建议: clash-verge / ClashMetaForAndroid / FlClash / mihomo）${C.r}`);
  }
  out(line);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

try {
  OPTS = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`${C.e}参数错误${C.r}: ${err.message}`);
  process.exit(2);
}

main().catch((err) => {
  console.error(`${C.e}未捕获异常${C.r}: ${err?.stack || err}`);
  process.exit(1);
});
