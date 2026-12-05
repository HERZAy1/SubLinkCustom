#!/usr/bin/env python
"""Run commands on <目标主机>, optionally as root through an interactive `su`.

  HOST=<目标主机> PASS=<口令> python tools/rsu.py --root "apt-get install -y nginx"   # via su
  HOST=<目标主机> PASS=<口令> python tools/rsu.py "uname -a"                          # as <用户>
"""
import os, sys, time
import paramiko

# 目标主机不落仓库：必须通过环境变量传入。
HOST = os.environ.get("HOST")
USER = os.environ.get("USER_SSH", "debian")
# 口令不落仓库：必须通过环境变量传入。
PASS = os.environ.get("PASS")
ROOTPASS = os.environ.get("ROOTPASS")

if not HOST:
    sys.exit("缺少环境变量 HOST（目标主机）。示例: HOST=<目标主机> PASS=*** python tools/rsu.py 'uname -a'")
if not PASS:
    sys.exit("缺少环境变量 PASS（SSH 登录口令）。示例: PASS=*** python tools/rsu.py 'uname -a'")


def client():
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, 22, username=USER, password=PASS, timeout=15,
              allow_agent=False, look_for_keys=False)
    return c


def run_plain(cmd, timeout=900):
    c = client()
    try:
        _, o, e = c.exec_command(cmd, timeout=timeout)
        out = o.read().decode("utf-8", "replace")
        err = e.read().decode("utf-8", "replace")
        code = o.channel.recv_exit_status()
        sys.stdout.write(out)
        if err.strip():
            sys.stderr.write(err)
        return code
    finally:
        c.close()


def run_root(cmd, timeout=1800):
    """Open a PTY shell, `su -`, feed password, run command, capture until sentinel."""
    c = client()
    try:
        ch = c.invoke_shell(term="xterm", width=200, height=50)
        ch.settimeout(2)
        time.sleep(0.6)
        for _ in range(3):
            try:
                while ch.recv_ready():
                    ch.recv(65535)
            except Exception:
                pass
            time.sleep(0.2)
        ch.send("export LANG=C; export LC_ALL=C\n")
        ch.send("su -\n")
        # wait for password prompt
        buf = ""
        deadline = time.time() + 15
        while time.time() < deadline:
            if ch.recv_ready():
                buf += ch.recv(65535).decode("utf-8", "replace")
                if "assword" in buf or "密码" in buf:
                    break
            else:
                time.sleep(0.15)
        else:
            raise RuntimeError("su did not prompt for password. buffer=%r" % buf[-500:])
        ch.send(ROOTPASS + "\n")
        time.sleep(1.2)
        buf = ""
        while ch.recv_ready():
            buf += ch.recv(65535).decode("utf-8", "replace")
        if "root@" not in buf and "#" not in buf:
            raise RuntimeError("root shell not reached. buffer=%r" % buf[-800:])
        marker = "___RC_%d___" % int(time.time() * 1000)
        ch.send("export LANG=C; export LC_ALL=C; export PS1=''; %s; echo \"%s:$?\"\n" % (cmd, marker))
        out = ""
        deadline = time.time() + timeout
        while time.time() < deadline:
            if ch.recv_ready():
                out += ch.recv(65535).decode("utf-8", "replace")
                if marker + ":" in out:
                    break
            else:
                time.sleep(0.1)
        # strip marker line
        lines = out.splitlines()
        cleaned, rc = [], 0
        for ln in lines:
            if ln.startswith(marker + ":"):
                rc = int(ln.split(":", 1)[1].strip() or 0)
                continue
            cleaned.append(ln)
        sys.stdout.write("\n".join(cleaned).strip() + "\n")
        try:
            ch.send("exit\n")
            time.sleep(0.3)
        except Exception:
            pass
        return rc
    finally:
        c.close()


if __name__ == "__main__":
    args = sys.argv[1:]
    root = False
    if args and args[0] == "--root":
        root = True
        args = args[1:]
    if not args:
        print(__doc__)
        sys.exit(1)
    cmd = " ".join(args)
    try:
        sys.exit(run_root(cmd) if root else run_plain(cmd))
    except Exception as ex:
        print("ERROR: %s: %s" % (type(ex).__name__, ex), file=sys.stderr)
        sys.exit(2)
