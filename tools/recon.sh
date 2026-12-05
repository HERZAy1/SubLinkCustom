#!/bin/bash
export LANG=C LC_ALL=C
echo "== system =="
uname -a
cat /etc/debian_version
nproc; free -m | head -2; df -h / | tail -1
echo "== tools =="
for c in node npm npx pnpm docker git curl wget python3 sqlite3 nginx systemctl cron openssl tar xz; do
  printf '%-10s %s\n' "$c" "$(command -v $c || echo MISSING)"
done
echo "== net =="
if command -v python3 >/dev/null; then
python3 - <<'PY'
import urllib.request, socket
def probe(url):
    try:
        with urllib.request.urlopen(url, timeout=8) as r:
            return f"{url} -> {r.status}"
    except Exception as e:
        return f"{url} -> ERR {type(e).__name__}: {e}"
for u in ["https://deb.debian.org/", "https://registry.npmjs.org/", "https://nodejs.org/dist/index.json", "https://raw.githubusercontent.com/blackmatrix7/ios_rule_script/master/README.md", "https://cdn.jsdelivr.net/gh/blackmatrix7/ios_rule_script@master/README.md"]:
    print(probe(u))
print("dns:", socket.gethostbyname("deb.debian.org"))
PY
fi
echo "== apt sources =="
cat /etc/apt/sources.list 2>/dev/null | head -5
ls /etc/apt/sources.list.d/ 2>/dev/null
echo "== systemd =="
systemctl --version 2>/dev/null | head -1
echo "== listening =="
ss -ltnp 2>/dev/null | head -10
echo "== home =="
echo "HOME=$HOME"; ls -la "$HOME" | head -5
