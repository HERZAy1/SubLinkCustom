#!/bin/sh
# Start mihomo with a rendered profile, CONNECT-probe a few hosts, print the matched rules.
# Usage: sh tools/probe-rules.sh <profile.yaml> <host> [host...]
set -e
PROFILE="$1"
shift
HOME_DIR=/tmp/mihomo-home
pkill -f "mihomo -f $PROFILE" 2>/dev/null || true
sleep 1
mkdir -p "$HOME_DIR"
: > /tmp/mihomo-run.log
nohup /tmp/mihomo -f "$PROFILE" -d "$HOME_DIR" > /tmp/mihomo-run.log 2>&1 &
sleep 8
python3 /tmp/conn-probe.py 127.0.0.1:7890 "$@" || true
sleep 3
echo '--- matched rules ---'
grep -E '\[TCP\]|\[UDP\]' /tmp/mihomo-run.log | sed 's/.*msg="//; s/"$//' | tail -40
echo '--- errors ---'
grep -iE 'level=(error|warn)' /tmp/mihomo-run.log | tail -10
pkill -f "mihomo -f $PROFILE" 2>/dev/null || true
