/**
 * Local end-to-end check against a running server (no browser needed).
 *   node tools/local-e2e.mjs --base http://127.0.0.1:8081 --password '<口令>'
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = getArg('base', 'http://127.0.0.1:8081');
const password = getArg('password', 'passwd123');
const fixture = getArg('fixture', 'fixtures/airport-sample.yaml');

let cookie = '';
const log = (ok, msg, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}${extra ? '  ' + extra : ''}`);
let failures = 0;
const check = (cond, msg, extra = '') => {
  if (!cond) failures += 1;
  log(Boolean(cond), msg, extra);
};

async function api(method, url, body) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  if (setCookie.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}

const t0 = Date.now();
try {
  const health = await api('GET', '/healthz');
  check(health.status === 200 && health.json?.ok === true, 'healthz', JSON.stringify(health.json));

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const sc = login.headers.getSetCookie?.() ?? [];
  cookie = sc.map((c) => c.split(';')[0]).join('; ');
  check(login.status === 204 && cookie.includes('slc_session'), 'login', `status=${login.status}`);

  const me = await api('GET', '/api/auth/me');
  check(me.json?.authenticated === true, 'auth/me');

  const content = fs.readFileSync(path.resolve(fixture), 'utf8');
  const created = await api('POST', '/api/subscriptions', {
    label: `fixture-${Date.now()}`,
    content,
  });
  const sub = created.json;
  check(created.status === 200 && sub?.proxyCount >= 80, 'create subscription from fixture',
    `proxyCount=${sub?.proxyCount} status=${sub?.status} err=${sub?.lastError ?? '-'}`);
  check(sub?.hasHosts === true, 'hosts detected');

  const list = await api('GET', '/api/subscriptions');
  check(Array.isArray(list.json) && list.json.length >= 1, 'list subscriptions');

  const catalog = await api('GET', '/api/catalog');
  check((catalog.json?.sets?.length ?? 0) > 50, 'catalog sets', `count=${catalog.json?.sets?.length}`);

  const keys = ['loyalsoldier/private', 'blackmatrix7/YouTube', 'meta-rules/geosite-youtube'];
  const syncRes = await api('POST', '/api/catalog/sync', { keys });
  check(syncRes.status === 200, 'sync rulesets',
    `updated=${syncRes.json?.updated} failed=${syncRes.json?.failed} ` +
      JSON.stringify(syncRes.json?.entries?.filter((e) => e.status === 'failed') ?? []));

  const synced = await api('GET', '/api/catalog');
  const ready = (synced.json?.sets ?? []).filter((s) => s.fetchedAt);
  check(ready.length >= 2, 'rulesets marked ready', `ready=${ready.length}`);

  const prof = await api('POST', '/api/profiles', { name: 'e2e' });
  check(prof.status === 200 && prof.json?.token, 'create profile');
  const profileId = prof.json.id;

  const group = {
    id: 'g-yt',
    name: '📺 YouTube',
    rulesetKeys: ['blackmatrix7/YouTube', 'meta-rules/geosite-youtube'],
    target: 'main',
    enabled: true,
    order: 10,
    includeIp: false,
  };
  const put = await api('PUT', `/api/profiles/${profileId}`, {
    config: { subscriptionIds: [sub.id], groups: [group] },
  });
  check(put.status === 200, 'update profile config', `status=${put.status} ${put.text.slice(0, 120)}`);

  const preview = await api('POST', `/api/profiles/${profileId}/preview`);
  const yamlText = preview.json?.yaml ?? '';
  check(preview.status === 200 && yamlText.includes('proxy-groups') && yamlText.includes('rules'),
    'preview yaml', `ruleCount=${preview.json?.ruleCount} warnings=${preview.json?.warnings?.length}`);
  check(preview.json?.conflicts?.length === 0, 'preview conflicts', JSON.stringify(preview.json?.conflicts ?? []).slice(0, 120));

  const subRes = await api('GET', `/sub/${prof.json.token}`);
  check(subRes.status === 200, 'GET /sub/<token>', `status=${subRes.status}`);
  check((subRes.headers.get('content-type') ?? '').includes('text/yaml'), 'sub content-type',
    subRes.headers.get('content-type') ?? '');
  check((subRes.headers.get('profile-update-interval') ?? '') === '24', 'profile-update-interval');
  check(subRes.text.includes('MATCH,'), 'sub ends with MATCH');
  check(subRes.text.includes('proxy-providers:'), 'provider mode emits proxy-providers');
  check(subRes.text.includes('/p/' + prof.json.token + '/'), 'provider url points at own base url');

  const etag = subRes.headers.get('etag');
  if (etag) {
    const again = await fetch(`${base}/sub/${prof.json.token}`, { headers: { 'if-none-match': etag } });
    check(again.status === 304, 'ETag 304');
  }

  const provider = await api('GET', `/p/${prof.json.token}/${sub.id}`);
  check(provider.status === 200 && provider.text.includes('proxies:'), 'proxy-provider document');

  const ruleset = await api('GET', `/r/${prof.json.token}/blackmatrix7/YouTube`);
  check(ruleset.status === 200 && ruleset.text.includes('payload:'), 'rule-provider payload');

  const mrs = await api('GET', `/r/${prof.json.token}/meta-rules/geosite-youtube`);
  check(mrs.status === 200 && (mrs.headers.get('content-type') ?? '').includes('octet-stream'),
    'mrs payload is binary');

  fs.writeFileSync(path.resolve('tmp-e2e-profile.yaml'), subRes.text);
  console.log('\nprofile written to tmp-e2e-profile.yaml');
} catch (error) {
  failures += 1;
  console.error('ERROR', error);
}
console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`} in ${Date.now() - t0} ms`);
process.exit(failures === 0 ? 0 : 1);
