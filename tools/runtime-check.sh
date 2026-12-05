#!/bin/sh
export LANG=C LC_ALL=C
echo "--- service ---"
systemctl is-active sublink-custom
systemctl show -p MemoryCurrent -p ActiveEnterTimestamp -p NRestarts sublink-custom | sed 's/^/  /'
echo "--- journal warnings/errors (last 10) ---"
journalctl -u sublink-custom --no-pager -p warning -o cat 2>/dev/null | tail -10 || true
echo "--- data ---"
ls /var/lib/sublink-custom/rules | wc -l
du -sh /var/lib/sublink-custom
du -sh /var/lib/sublink-custom/rules
echo "--- backups ---"
ls -1 /var/backups/sublink-custom-* 2>/dev/null | tail -3
echo "--- env (secrets masked) ---"
sed -e 's/^APP_SECRET=.*/APP_SECRET=***/' -e 's/^APP_PASSWORD=.*/APP_PASSWORD=***/' /etc/sublink-custom.env
