#!/usr/bin/env python3
"""Ensure a profile's custom rules contain the given lines (via the HTTP API).

Custom rules are emitted **before** every generated group rule, so they win over any
`GEOIP,CN,DIRECT` / geosite decision — that is what "兜底" needs here.

Usage: python3 tools/ensure-custom-rule.py <base> <password> <profile-name|id> <rule> [rule...]
       add --dry-run anywhere to only print the plan.
"""
import json
import sys
import urllib.error
import urllib.request

args = sys.argv[1:]
dry_run = '--dry-run' in args
args = [a for a in args if a != '--dry-run']
if len(args) < 4:
    sys.exit(__doc__)
base = args[0].rstrip('/')
password = args[1]
target = args[2]
wanted = args[3:]

cookie = None


def call(method, path, payload=None):
    global cookie
    data = None if payload is None else json.dumps(payload).encode('utf-8')
    req = urllib.request.Request(f'{base}{path}', data=data, method=method)
    if payload is not None:
        req.add_header('Content-Type', 'application/json')
    if cookie:
        req.add_header('Cookie', cookie)
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            raw = res.read().decode('utf-8')
            if res.headers.get('set-cookie'):
                cookie = res.headers['set-cookie'].split(';')[0]
            return json.loads(raw) if raw.strip() else None
    except urllib.error.HTTPError as exc:
        sys.exit(f'{method} {path} -> {exc.code}: {exc.read().decode("utf-8", "replace")[:300]}')


call('POST', '/api/auth/login', {'password': password})
profiles = call('GET', '/api/profiles')
profile = next((p for p in profiles if target in (p.get('id'), p.get('name'))), None)
if not profile:
    sys.exit(f'找不到配置: {target}（可选: {[p.get("name") for p in profiles]}）')

current = list(((profile.get('config') or {}).get('options') or {}).get('customRules') or [])
missing = [rule for rule in wanted if rule not in current]
print('配置   :', profile['id'], '|', profile['name'])
print('现有规则:', current)
print('待新增 :', missing)
if not missing:
    print('已是最新，无需改动。')
else:
    if dry_run:
        print('dry-run：未写入。')
        sys.exit(0)
    merged = current + missing
    call('PUT', f"/api/profiles/{profile['id']}", {'options': {'customRules': merged}})
    print('已写入:', merged)


def check_targets():
    """A custom rule naming a group that the renderer does not emit kills the whole profile."""
    import re

    text = urllib.request.urlopen(f"{base}/sub/{profile['token']}", timeout=30).read().decode('utf-8')
    section = re.search(r'(?m)^proxy-groups:[ \t]*\n(.*?)(?=^\S|\Z)', text, re.S)
    groups = set(re.findall(r'^  - name: (.+)$', section.group(1) if section else '', re.M))
    groups = {name.strip().strip('\'"') for name in groups}
    builtin = {'DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'}
    rules = re.findall(r'(?m)^  - (.+)$', text.split('\nrules:')[1])
    print('--- 自定义规则出口检查 ---')
    print('  代理组:', ', '.join(sorted(groups)) or '(none)')
    for line in rules:
        parts = line.split(',')
        if len(parts) < 3 or parts[0] in ('GEOIP', 'GEOSITE', 'MATCH'):
            continue
        target = parts[-1].strip()
        if target in groups or target in builtin:
            print(f'  ok   {line.strip()}  -> {target}')
        else:
            print(f'  WARN {line.strip()}  -> 出口「{target}」不是本配置生成的代理组（除非它是节点名，否则 mihomo 会拒绝整份配置）')


check_targets()
