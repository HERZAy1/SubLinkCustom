#!/usr/bin/env python3
"""Check what a generated subscription actually does with DNS, on a spare mihomo.

Starts `/tmp/mihomo` with the live `/sub` payload (no TUN, API on 9090), asks mihomo to
resolve a few probe names, and prints which upstream resolver answered plus how the DoH
dial was routed. Use it after changing `buildDns()`: the names in the first probe echo the
resolver IP back, so a CN resolver shows up immediately.

Usage: SUB_URL=... python3 tools/dns-check.py     (defaults to the local deployment)
"""
import json
import os
import re
import shutil
import signal
import subprocess
import time
import urllib.parse
import urllib.request

SUB = os.environ.get("SUB_URL", "http://127.0.0.1:8080/sub/" + os.environ.get("SUB_TOKEN", ""))
MIHOMO = os.environ.get("MIHOMO_BIN", "/tmp/mihomo")
WORK = os.environ.get("WORK_DIR", "/tmp/dns-check")
CORE = os.path.join(WORK, "core")
API = os.environ.get("MIHOMO_API", "http://127.0.0.1:9090")
PROBES = [
    ("o-o.myaddr.l.google.com", "TXT", "overseas policy: resolver IP is echoed back"),
    ("example.net", "TXT", "no policy match -> default nameserver"),
    ("www.qq.com", "TXT", "domestic policy (geosite:cn)"),
    ("www.gov.cn", "TXT", "bare .cn wildcard policy"),
]


def http_get(url, timeout=8):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.status, r.read().decode("utf-8", "replace")


def api(path, timeout=30):
    return http_get(API + path, timeout)


def wait_api(deadline):
    while time.time() < deadline:
        try:
            if api("/version", 2)[0] == 200:
                return True
        except Exception:
            pass
        time.sleep(0.5)
    return False


def main():
    shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(WORK, exist_ok=True)
    st, profile = http_get(SUB, 30)
    print(f"live profile: HTTP {st}, {len(profile)} bytes, respect-rules={profile.count('respect-rules: true')}")
    if re.search(r"^log-level:", profile, re.M):
        profile = re.sub(r"^log-level: .*$", "log-level: debug", profile, count=1, flags=re.M)
    else:
        profile = "log-level: debug\n" + profile
    cfg = os.path.join(WORK, "profile.yaml")
    with open(cfg, "w", encoding="utf-8") as fh:
        fh.write(profile)

    log_path = os.path.join(WORK, "run.log")
    log = open(log_path, "w", encoding="utf-8")
    proc = subprocess.Popen([MIHOMO, "-f", cfg, "-d", CORE], stdout=log, stderr=subprocess.STDOUT)
    try:
        if not wait_api(time.time() + 40):
            print("!! core never came up — config rejected?")
            log.flush()
            print("\n".join(open(log_path, encoding="utf-8", errors="replace").read().splitlines()[-15:]))
            return
        time.sleep(3)
        for name, qtype, why in PROBES:
            started = time.time()
            try:
                _, body = api(f"/dns/query?name={urllib.parse.quote(name)}&type={qtype}")
                doc = json.loads(body)
                answers = [str(a.get("data")) for a in (doc.get("Answer") or [])][:3]
                print(f"  {name:26s} {qtype:4s} {time.time()-started:5.2f}s status={doc.get('Status')} {answers}   [{why}]")
            except Exception as e:
                print(f"  {name:26s} {qtype:4s} ERR {type(e).__name__}: {e}   [{why}]")
        time.sleep(1)
    finally:
        try:
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=10)
        except Exception:
            proc.kill()
        log.close()

    text = open(log_path, encoding="utf-8", errors="replace").read()
    print("\n== which resolver answered ==")
    for line in text.splitlines():
        if re.search(r"\[DNS\] (o-o|example|www\.qq|www\.gov)", line):
            print("  ", line.split('msg="', 1)[-1][:150])
    print("\n== DoH dial routing ==")
    for line in text.splitlines():
        if re.search(r"\[TCP\] mihomo --> (1\.1\.1\.1|8\.8\.8\.8):443", line):
            print("  ", line.split('msg="', 1)[-1][:150])
    errors = [l for l in text.splitlines() if "level=error" in l or "deadline exceeded" in l]
    print("\n== errors ==")
    print("\n".join("  " + l.split('msg="', 1)[-1][:150] for l in errors[:8]) or "  (none)")


if __name__ == "__main__":
    main()
