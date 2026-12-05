/**
 * Reset the instance to a clean, useful demo state:
 * one subscription (the sample airport profile) + one profile with a few app groups.
 * Existing subscriptions/profiles are removed first.
 *
 *   node tools/seed-demo.mjs --base http://127.0.0.1:8080 --password '<口令>'
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = arg('base', 'http://127.0.0.1:8080');
const password = arg('password', 'passwd123');

let cookie = '';
async function api(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const sc = res.headers.getSetCookie?.() ?? [];
  if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ password }),
});
cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
if (!cookie) throw new Error(`login failed: ${login.status}`);

for (const profile of (await api('GET', '/api/profiles')).json ?? []) {
  await api('DELETE', `/api/profiles/${profile.id}`);
}
for (const sub of (await api('GET', '/api/subscriptions')).json ?? []) {
  await api('DELETE', `/api/subscriptions/${sub.id}`);
}
console.log('cleaned existing data');

const sub = (
  await api('POST', '/api/subscriptions', {
    label: '示例机场（你提供的订阅样本）',
    content: fs.readFileSync('fixtures/airport-sample.yaml', 'utf8'),
  })
).json;
console.log(`subscription: ${sub.id} nodes=${sub.proxyCount} hosts=${sub.hasHosts}`);

const catalog = (await api('GET', '/api/catalog')).json;
const known = new Set(catalog.sets.map((s) => s.key));
const pick = (...keys) => keys.filter((k) => known.has(k));

const wanted = [
  ['📺 YouTube', pick('blackmatrix7/YouTube', 'meta-rules/geosite-youtube'), false],
  ['✈️ Telegram', pick('blackmatrix7/Telegram', 'meta-rules/geosite-telegram'), false],
  ['🎬 Netflix', pick('blackmatrix7/Netflix', 'meta-rules/geosite-netflix'), false],
  ['🤖 AI 服务', pick('blackmatrix7/OpenAI', 'blackmatrix7/Claude', 'meta-rules/geosite-openai'), false],
  ['🎮 游戏', pick('blackmatrix7/Steam', 'blackmatrix7/Epic'), false],
  ['🛒 购物', pick('blackmatrix7/Amazon', 'blackmatrix7/Taobao'), false],
];
const groups = wanted.map(([name, keys, includeIp], index) => ({
  id: `group-${index + 1}`,
  name,
  rulesetKeys: keys,
  target: 'main',
  enabled: true,
  order: (index + 1) * 10,
  includeIp,
}));

const profile = (await api('POST', '/api/profiles', { name: '默认配置' })).json;
const saved = await api('PUT', `/api/profiles/${profile.id}`, {
  config: { subscriptionIds: [sub.id], groups },
});
if (saved.status !== 200) throw new Error(`save failed: ${saved.text.slice(0, 300)}`);

const preview = (await api('POST', `/api/profiles/${profile.id}/preview`)).json;
console.log(`profile: ${profile.name} (${profile.id})`);
console.log(`groups: ${groups.length}, rules: ${preview.ruleCount}, warnings: ${preview.warnings.length}`);
if (preview.warnings.length) console.log('  warnings:', preview.warnings.slice(0, 4));
console.log(`\n订阅地址: ${base}/sub/${profile.token}`);
console.log(`管理面板: ${base}/`);
