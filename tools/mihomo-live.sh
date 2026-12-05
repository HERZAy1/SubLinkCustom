#!/bin/sh
# Start mihomo with a generated profile for 15s and report anything that failed:
# provider downloads, rule-set loads, DNS/port binding. Usage: sh mihomo-live.sh <profile>
set -u
PROFILE=${1:-/tmp/live-profile.yaml}
DIR=/tmp/mihomo-live
rm -rf "$DIR"
mkdir -p "$DIR"
LOG="$DIR/run.log"
: > "$LOG"

timeout 15 /tmp/mihomo -f "$PROFILE" -d "$DIR" >>"$LOG" 2>&1 &
PID=$!
sleep 12

echo "== version/startup =="
head -n 6 "$LOG"
echo
echo "== errors =="
grep -E 'level=(error|fatal)' "$LOG" | head -n 20 || echo "  (none)"
echo
echo "== warnings =="
grep -E 'level=warn' "$LOG" | head -n 15 || echo "  (none)"
echo
echo "== provider / rule-set activity =="
grep -E 'proxy-provider|rule-set|Start initial|Initial configuration|loaded|Loaded' "$LOG" | head -n 20
echo
echo "== fetched files =="
find "$DIR" -type f -newer "$PROFILE" 2>/dev/null | head -n 20
echo
echo "== sizes =="
du -sh "$DIR/providers" "$DIR/rules" 2>/dev/null
ls -l "$DIR/providers" 2>/dev/null | head -n 5
ls -l "$DIR/rules" 2>/dev/null | head -n 15
wait $PID 2>/dev/null
echo "== exit =="
