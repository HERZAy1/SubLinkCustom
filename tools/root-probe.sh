#!/bin/bash
set -eu
echo "whoami=$(id -un)"
echo "PATH=$PATH"
command -v useradd systemctl openssl wget python3 tar gzip
ls -ld /opt /var/lib /etc
echo "free_kb=$(awk '/MemAvailable/{print $2}' /proc/meminfo)"