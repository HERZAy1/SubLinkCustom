#!/bin/bash
export LANG=C
python3 - <<'PY'
import socket, urllib.request
socket.setdefaulttimeout(8)
urls = [
    "https://github.com/",
    "https://api.github.com/repos/MetaCubeX/mihomo/releases/latest",
    "https://ghproxy.net/",
    "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/README.md",
]
for u in urls:
    try:
        with urllib.request.urlopen(u) as r:
            print("OK  ", r.status, u)
    except Exception as e:
        print("FAIL", type(e).__name__, u, str(e)[:80])
PY
