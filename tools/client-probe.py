#!/usr/bin/env python3
"""Ask the local mihomo which rule it matches for a host.

Opens a proxy tunnel through the running core, then reads `/connections` and prints the
matched rule + proxy chain for every live connection whose metadata matches the host.

Usage: python3 tools/client-probe.py <host> [host...]
       python3 tools/client-probe.py --port 7897 --api 127.0.0.1:9097 --secret xxx www.google.com
"""
import json
import socket
import sys
import threading
import time
import urllib.request

port, api, secret = 7897, '127.0.0.1:9097', 'set-your-secret'
hosts = []
args = sys.argv[1:]
while args:
    arg = args.pop(0)
    if arg == '--port':
        port = int(args.pop(0))
    elif arg == '--api':
        api = args.pop(0)
    elif arg == '--secret':
        secret = args.pop(0)
    else:
        hosts.append(arg)


def tunnel(host, keep):
    try:
        s = socket.create_connection(('127.0.0.1', port), timeout=8)
        s.sendall(f'CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n'.encode())
        head = s.recv(200).split(b'\r\n')[0].decode('latin1')
        print(f'tunnel {host}: {head}')
        keep.append(s)
    except Exception as exc:  # noqa: BLE001 — probe only
        print(f'tunnel {host}: ERROR {exc}')


def connections():
    req = urllib.request.Request(f'http://{api}/connections', headers={'Authorization': f'Bearer {secret}'})
    return json.loads(urllib.request.urlopen(req, timeout=5).read().decode('utf-8'))


keep = []
threads = [threading.Thread(target=tunnel, args=(h, keep)) for h in hosts]
for t in threads:
    t.start()
for t in threads:
    t.join()
time.sleep(2)

data = connections()
rows = (data.get('connections') or [])
print(f'--- live connections: {len(rows)} ---')
for row in rows:
    meta = row.get('metadata') or {}
    host = meta.get('host') or meta.get('destinationIP')
    if hosts and not any(h in (meta.get('host') or '') for h in hosts):
        continue
    print(json.dumps({
        'host': host,
        'dest': meta.get('destinationIP'),
        'port': meta.get('destinationPort'),
        'network': meta.get('network'),
        'rule': row.get('rule'),
        'rulePayload': row.get('rulePayload'),
        'chains': row.get('chains'),
    }, ensure_ascii=False))

for s in keep:
    try:
        s.close()
    except OSError:
        pass
