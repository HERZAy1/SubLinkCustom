#!/bin/sh
# Measure whether plain (non-proxied) DoH endpoints are reachable from this line.
# Used to prove/deny "overseas DoH is dead unless it goes through the proxy".
set -u
echo "== mihomo binary =="
ls -l /tmp/mihomo 2>/dev/null || echo "  /tmp/mihomo missing"
echo
echo "== direct DoH (no proxy) =="
for u in "https://1.1.1.1/dns-query" "https://8.8.8.8/dns-query" "https://dns.alidns.com/dns-query" "https://doh.pub/dns-query" "https://223.5.5.5/dns-query"; do
  out=$(curl -s -o /tmp/doh-body -w '%{http_code} %{time_total}s' -m 8 \
        -H 'accept: application/dns-json' "$u?name=example.com&type=A" 2>&1)
  body=$(head -c 90 /tmp/doh-body 2>/dev/null | tr -d '\r\n')
  echo "  $u -> $out | $body"
done
echo
echo "== tcp 443 =="
for ip in 1.1.1.1 8.8.8.8 1.12.12.12; do
  if timeout 5 bash -c "cat < /dev/null > /dev/tcp/$ip/443" 2>/dev/null; then
    echo "  $ip:443 open"
  else
    echo "  $ip:443 blocked"
  fi
done
echo
echo "== resolv.conf =="
grep -v '^#' /etc/resolv.conf | sed '/^$/d' | head -n 5
