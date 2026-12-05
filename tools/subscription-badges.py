#!/usr/bin/env python3
"""Print each subscription's label and its `hasHosts` badge state."""
import json
import sys
import urllib.request

base, password = sys.argv[1].rstrip('/'), sys.argv[2]
cookie = None


def call(method, path, payload=None):
    global cookie
    data = None if payload is None else json.dumps(payload).encode('utf-8')
    req = urllib.request.Request(f'{base}{path}', data=data, method=method)
    if payload is not None:
        req.add_header('Content-Type', 'application/json')
    if cookie:
        req.add_header('Cookie', cookie)
    with urllib.request.urlopen(req, timeout=30) as res:
        raw = res.read().decode('utf-8')
        if res.headers.get('set-cookie'):
            cookie = res.headers['set-cookie'].split(';')[0]
        return json.loads(raw) if raw.strip() else None


call('POST', '/api/auth/login', {'password': password})
for sub in call('GET', '/api/subscriptions'):
    print(f"{sub['label']:8} nodes={sub['proxyCount']:3} hasHosts={sub['hasHosts']}")
