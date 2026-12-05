#!/bin/bash
export LANG=C
check() { printf '%-55s ' "$1"; wget -q --spider --timeout=10 "$1" && echo OK || echo FAIL; }
check https://github.com/
check https://api.github.com/repos/MetaCubeX/mihomo/releases/latest
check https://objects.githubusercontent.com/
check https://ghproxy.net/
check https://mirror.ghproxy.com/
echo "--- resolve ---"
python3 - <<'PY'
import socket
for h in ("github.com","api.github.com","objects.githubusercontent.com","cdn.jsdelivr.net"):
    try: print(h, socket.gethostbyname(h))
    except Exception as e: print(h, "ERR", e)
PY
