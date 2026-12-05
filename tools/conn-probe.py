#!/usr/bin/env python3
"""Probe which rule mihomo matches for a list of hostnames.

Opens a CONNECT tunnel through mihomo's mixed port for each host, then the caller greps
mihomo's log: it prints `[TCP] dial ... match <rule> using <group>` for every connection.

Usage: python3 tools/conn-probe.py 127.0.0.1:7890 host1 host2 ...
"""
import socket
import sys

addr = sys.argv[1]
hosts = sys.argv[2:]
host, port = addr.split(':')
for name in hosts:
    for target in (f'{name}:443', f'{name}:80'):
        try:
            s = socket.create_connection((host, int(port)), timeout=6)
            s.sendall(f'CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n'.encode())
            head = s.recv(200).split(b'\r\n')[0].decode('latin1')
            s.close()
            print(f'{target:45} {head}')
        except Exception as exc:  # noqa: BLE001 — probe only
            print(f'{target:45} ERROR {exc}')
