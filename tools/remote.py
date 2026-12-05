#!/usr/bin/env python
"""Minimal SSH/SFTP helper for deploying to a remote host over password auth.

Usage:
  HOST=<目标主机> PASS=<口令> python remote.py exec "uname -a"      # run shell command, print output
  HOST=<目标主机> PASS=<口令> python remote.py sudo "apt-get update"  # run via sudo -S (password on stdin)
  HOST=<目标主机> PASS=<口令> python remote.py put  local.txt /tmp/remote.txt
  HOST=<目标主机> PASS=<口令> python remote.py get  /tmp/remote.txt local.txt
  HOST=<目标主机> PASS=<口令> python remote.py putdir artifacts/dist /opt/app/dist

Env (必填): HOST 目标主机；PASS SSH 登录口令。可选: PORT(默认 22), USER / USER_SSH(登录用户名)
"""
import os, sys, stat, io
import paramiko

# 目标主机不落仓库：必须通过环境变量传入。
HOST = os.environ.get("HOST")
PORT = int(os.environ.get("PORT", "22"))
USER = os.environ.get("USER_SSH") or os.environ.get("USER", "debian")
# 口令不落仓库：必须通过环境变量传入。
PASS = os.environ.get("PASS")

if not HOST:
    sys.exit("缺少环境变量 HOST（目标主机）。示例: HOST=<目标主机> PASS=*** python tools/remote.py exec 'uname -a'")
if not PASS:
    sys.exit("缺少环境变量 PASS（SSH 登录口令）。示例: PASS=*** python tools/remote.py exec 'uname -a'")


def connect():
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=PORT, username=USER, password=PASS, timeout=15,
              allow_agent=False, look_for_keys=False)
    return c


def run(cmd, sudo=False, timeout=1200, quiet=False):
    c = connect()
    try:
        full = f"sudo -S -p '' bash -lc {shq(cmd)}" if sudo else f"bash -lc {shq(cmd)}"
        stdin, stdout, stderr = c.exec_command(full, timeout=timeout, get_pty=False)
        if sudo:
            stdin.write(PASS + "\n")
            stdin.flush()
        out = stdout.read().decode("utf-8", "replace")
        err = stderr.read().decode("utf-8", "replace")
        code = stdout.channel.recv_exit_status()
        if not quiet:
            sys.stdout.write(out)
            if err.strip():
                sys.stderr.write(err)
        return code, out, err
    finally:
        c.close()


def shq(s):
    return "'" + s.replace("'", "'\"'\"'") + "'"


def put(local, remote):
    c = connect()
    try:
        sftp = c.open_sftp()
        # ensure parent dir exists
        parent = os.path.dirname(remote).replace("\\", "/")
        mkdirs(sftp, parent)
        sftp.put(local, remote)
        print(f"put {local} -> {remote}")
    finally:
        c.close()


def mkdirs(sftp, path):
    if not path or path == "/":
        return
    parts = [p for p in path.split("/") if p]
    cur = "/" if path.startswith("/") else ""
    for p in parts:
        cur = cur + p if cur.endswith("/") else cur + "/" + p
        try:
            sftp.stat(cur)
        except IOError:
            try:
                sftp.mkdir(cur)
            except IOError:
                pass


def putdir(local, remote):
    c = connect()
    try:
        sftp = c.open_sftp()
        mkdirs(sftp, remote)
        for root, dirs, files in os.walk(local):
            rel = os.path.relpath(root, local)
            rdir = remote if rel == "." else remote + "/" + rel.replace("\\", "/")
            mkdirs(sftp, rdir)
            for f in files:
                sftp.put(os.path.join(root, f), rdir + "/" + f)
        print(f"putdir {local} -> {remote}")
    finally:
        c.close()


def get(remote, local):
    c = connect()
    try:
        sftp = c.open_sftp()
        sftp.get(remote, local)
        print(f"get {remote} -> {local}")
    finally:
        c.close()


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    op = sys.argv[1]
    try:
        if op == "exec":
            sys.exit(run(sys.argv[2])[0])
        elif op == "sudo":
            sys.exit(run(sys.argv[2], sudo=True)[0])
        elif op == "quiet":
            print(run(sys.argv[2], quiet=True)[1])
        elif op == "put":
            put(sys.argv[2], sys.argv[3])
        elif op == "putdir":
            putdir(sys.argv[2], sys.argv[3])
        elif op == "get":
            get(sys.argv[2], sys.argv[3])
        else:
            print(__doc__)
            sys.exit(1)
    except Exception as e:
        print(f"ERROR: {type(e).__name__}: {e}", file=sys.stderr)
        sys.exit(2)
