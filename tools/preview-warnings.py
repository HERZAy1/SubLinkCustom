#!/usr/bin/env python3
"""Print the render warnings of a profile (same output the UI preview shows).

Usage: python3 tools/preview-warnings.py <base> <password> <profile-name|id>
"""
import json
import sys
import urllib.request

base, password, target = sys.argv[1].rstrip('/'), sys.argv[2], sys.argv[3]
cookie = None


def call(method, path, payload=None):
    global cookie
    data = None if payload is None else json.dumps(payload).encode('utf-8')
    req = urllib.request.Request(f'{base}{path}', data=data, method=method)
    if payload is not None:
        req.add_header('Content-Type', 'application/json')
    if cookie:
        req.add_header('Cookie', cookie)
    with urllib.request.urlopen(req, timeout=60) as res:
        raw = res.read().decode('utf-8')
        if res.headers.get('set-cookie'):
            cookie = res.headers['set-cookie'].split(';')[0]
        return json.loads(raw) if raw.strip() else None


call('POST', '/api/auth/login', {'password': password})
profiles = call('GET', '/api/profiles')
profile = next(p for p in profiles if target in (p.get('id'), p.get('name')))
preview = call('POST', f"/api/profiles/{profile['id']}/preview", {})
print('rules :', preview.get('ruleCount'), '| groups:', len(preview.get('groups') or []))
for warning in preview.get('warnings') or []:
    print('-', warning)
