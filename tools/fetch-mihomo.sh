#!/bin/bash
# Fetch a mihomo (Clash.Meta) binary on the target host so we can validate the
# generated profiles with the real config parser: `mihomo -t -f profile.yaml`.
set -eu
export LANG=C
DEST=${1:-/tmp/mihomo}
mkdir -p /tmp/mihomo-dl

python3 - "$DEST" <<'PY'
import json, os, re, sys, urllib.request

dest = sys.argv[1]
req = urllib.request.Request(
    "https://api.github.com/repos/MetaCubeX/mihomo/releases/latest",
    headers={"User-Agent": "sublink-custom-deploy"},
)
with urllib.request.urlopen(req, timeout=20) as r:
    rel = json.load(r)
assets = [a["browser_download_url"] for a in rel["assets"]]
want = [
    a for a in assets
    if re.search(r"mihomo-linux-amd64-v[\d.]+\.gz$", a)
]
if not want:
    print("no matching asset; sample:", *assets[:10], sep="\n  ")
    sys.exit(1)
url = want[0]
print("tag:", rel["tag_name"])
print("asset:", url)
out = "/tmp/mihomo-dl/mihomo.gz"
req = urllib.request.Request(url, headers={"User-Agent": "sublink-custom-deploy"})
with urllib.request.urlopen(req, timeout=120) as r, open(out, "wb") as f:
    f.write(r.read())
print("downloaded:", os.path.getsize(out), "bytes")
PY

gunzip -f /tmp/mihomo-dl/mihomo.gz
install -m 0755 /tmp/mihomo-dl/mihomo "$DEST"
"$DEST" -v
