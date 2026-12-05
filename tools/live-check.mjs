/**
 * Build a "realistic" profile through the public API and save the generated
 * subscription document, so it can be validated with a real mihomo binary.
 *
 *   node tools/live-check.mjs --base http://127.0.0.1:8080 --password '<口令>'
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = arg('base', 'http://127.0.0.1:8080');
const password = arg('password', 'passwd123');
const fixture = arg('fixture', 'fixtures/airport-sample.yaml');
const out = arg('out', 'tmp-live-profile.yaml');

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
  return { status: res.status, headers: res.headers, text, json: text ? safeJson(text) : undefined };
}
const safeJson = (t) => {
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
};

const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ password }),
});
cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
if (!cookie) throw new Error(`login failed: ${login.status}`);

const sub = (
  await api('POST', '/api/subscriptions', {
    label: '机场A',
    content: fs.readFileSync(path.resolve(fixture), 'utf8'),
  })
).json;

const catalog = (await api('GET', '/api/catalog')).json;
const known = new Set(catalog.sets.map((s) => s.key));
const pick = (...keys) => keys.filter((k) => known.has(k));

const groups = [
  { name: '📺 YouTube', keys: pick('blackmatrix7/YouTube', 'meta-rules/geosite-youtube'), includeIp: false },
  { name: '✈️ Telegram', keys: pick('blackmatrix7/Telegram', 'meta-rules/geosite-telegram'), includeIp: false },
  { name: '🎬 Netflix', keys: pick('blackmatrix7/Netflix', 'meta-rules/geosite-netflix'), includeIp: true },
  { name: '🤖 AI', keys: pick('blackmatrix7/OpenAI', 'meta-rules/geosite-openai', 'blackmatrix7/Claude'), includeIp: false },
  { name: '🛒 购物', keys: pick('blackmatrix7/Amazon', 'blackmatrix7/Taobao'), includeIp: false },
].map((g, index) => ({
  id: `g-${index}`,
  name: g.name,
  rulesetKeys: g.keys,
  target: 'main',
  enabled: true,
  order: (index + 1) * 10,
  includeIp: g.includeIp,
}));

const profile = (await api('POST', '/api/profiles', { name: 'live-check' })).json;
const saved = await api('PUT', `/api/profiles/${profile.id}`, {
  config: { subscriptionIds: [sub.id], groups },
});
if (saved.status !== 200) throw new Error(`save failed: ${saved.status} ${saved.text.slice(0, 200)}`);

const preview = (await api('POST', `/api/profiles/${profile.id}/preview`)).json;
const doc = (await api('GET', `/sub/${profile.token}`)).text;
fs.writeFileSync(path.resolve(out), doc);

const ruleLines = doc.split('\n').filter((l) => l.trim().startsWith('- RULE-SET') || l.includes('MATCH,'));
console.log(`profile: ${profile.id}  token: ${profile.token}`);
console.log(`url: ${base}/sub/${profile.token}`);
console.log(`ruleCount=${preview.ruleCount} warnings=${preview.warnings.length} conflicts=${preview.conflicts.length}`);
if (preview.warnings.length) console.log('warnings:', preview.warnings.slice(0, 5));
if (preview.conflicts.length) console.log('conflicts:', preview.conflicts.slice(0, 5));
console.log('rules:\n' + ruleLines.join('\n'));
console.log(`written: ${out} (${doc.length} bytes)`);
