#!/bin/sh
# =============================================================================
# SubLinkCustom —— 目标机安装脚本（Debian 13 / systemd，以 root 运行，可重复执行）
#
#   典型用法（在 release 解包目录内）：
#       su -
#       sh /tmp/sublink-custom-0.1.0/deploy/install.sh
#
#   只初始化环境、不启动服务：
#       sh deploy/install.sh --skip-restart
#
# 设计约束：目标机是 dash（/bin/sh），没有 sudo / docker / nginx / curl / git / cron，
# 只有 wget、python3、tar、openssl。因此本脚本只用 POSIX sh + coreutils + 上述工具，
# 健康检查优先用 python3、退化到 wget，绝不调用 curl。
# 同类函数（日志 / 健康检查）在 update/backup/uninstall 里各有一份拷贝：脚本要能单独
# 取出来跑，刻意不抽公共库。
# =============================================================================
set -eu

# ---------------------------------------------------------------- 可调常量 ----
APP_NAME="sublink-custom"
APP_USER="sublink"
APP_GROUP="sublink"
APP_DIR="/opt/sublink-custom"
RELEASES_DIR="/opt/sublink-custom.releases"
DATA_DIR="/var/lib/sublink-custom"
ENV_FILE="/etc/sublink-custom.env"
UNIT_DIR="/etc/systemd/system"
UNIT_FILE="$UNIT_DIR/$APP_NAME.service"
DEFAULT_NODE="/usr/local/bin/node"
KEEP_RELEASES=3
DEFAULT_PASSWORD="passwd123"
DEFAULT_PORT="8080"
DEFAULT_HOST="0.0.0.0"
HEALTH_TIMEOUT=60

# ---------------------------------------------------------------- 运行选项 ----
SKIP_RESTART=0
NO_CODE=0
FORCE_ENV=0
PASSWORD="${APP_PASSWORD:-}"
PORT="${PORT:-}"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-}"
SRC=""
SRC_LAYOUT=""
FROM_TAR=""
INSTALL_STAGE=""
NODE_BIN="$DEFAULT_NODE"

# ---------------------------------------------------------------- 输出助手 ----
if [ -t 1 ]; then
  C_RESET=$(printf '\033[0m')
  C_STEP=$(printf '\033[1;36m')
  C_OK=$(printf '\033[32m')
  C_WARN=$(printf '\033[33m')
  C_ERR=$(printf '\033[31m')
else
  C_RESET=''; C_STEP=''; C_OK=''; C_WARN=''; C_ERR=''
fi

log()  { printf '%s\n' "$*"; }
step() { printf '\n%s==>%s %s\n' "$C_STEP" "$C_RESET" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$C_OK" "$C_RESET" "$*"; }
warn() { printf '%s warn%s %s\n' "$C_WARN" "$C_RESET" "$*" >&2; }
die()  { printf '%s ERROR%s %s\n' "$C_ERR" "$C_RESET" "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
SubLinkCustom 安装脚本（root）

用法:
  sh deploy/install.sh [选项] [release目录]

选项:
  -h, --help                显示本帮助
      --src DIR             指定代码来源目录（包含 dist/server.mjs；默认取本脚本上级目录）
      --from-tar FILE       直接从 release tar.gz 安装（内部解包到临时目录，两步变一步）
      --skip-restart        只安装、enable，但不启动/重启服务（不跑健康检查）
      --no-code             跳过代码部署，只建用户/目录/环境变量/单元（高级用法）
      --password PW         写入 APP_PASSWORD（默认沿用环境变量 APP_PASSWORD，再回退程序内置的试用默认口令）
      --port PORT           写入 PORT（默认沿用环境变量 PORT，再默认 8080）
      --public-base-url U   写入 PUBLIC_BASE_URL（默认自动探测本机内网 IP）
      --force-env           重新生成 /etc/sublink-custom.env（旧的备份为 .bak.<时间戳>）
      --node PATH           node 可执行文件路径（默认 /usr/local/bin/node，写进单元文件）

幂等性:
  重复执行不会报错：用户/目录/环境变量文件只在缺失时创建，代码目录会被整体替换，
  旧代码快照保留在 /opt/sublink-custom.releases/ 下（最多 3 份）。

示例:
  su -
  sh /tmp/sublink-custom-0.1.0/deploy/install.sh
  sh deploy/install.sh --skip-restart --port 8080
USAGE
}

# ---------------------------------------------------------------- 参数解析 ----
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --src)
      shift; [ $# -gt 0 ] || die "--src 缺少目录参数"; SRC="$1" ;;
    --src=*) SRC="${1#--src=}" ;;
    --from-tar)
      shift; [ $# -gt 0 ] || die "--from-tar 缺少文件参数"; FROM_TAR="$1" ;;
    --from-tar=*) FROM_TAR="${1#--from-tar=}" ;;
    --skip-restart) SKIP_RESTART=1 ;;
    --no-code) NO_CODE=1 ;;
    --force-env) FORCE_ENV=1 ;;
    --password)
      shift; [ $# -gt 0 ] || die "--password 缺少参数"; PASSWORD="$1" ;;
    --password=*) PASSWORD="${1#--password=}" ;;
    --port)
      shift; [ $# -gt 0 ] || die "--port 缺少参数"; PORT="$1" ;;
    --port=*) PORT="${1#--port=}" ;;
    --public-base-url)
      shift; [ $# -gt 0 ] || die "--public-base-url 缺少参数"; PUBLIC_BASE_URL="$1" ;;
    --public-base-url=*) PUBLIC_BASE_URL="${1#--public-base-url=}" ;;
    --node)
      shift; [ $# -gt 0 ] || die "--node 缺少参数"; NODE_BIN="$1" ;;
    --node=*) NODE_BIN="${1#--node=}" ;;
    -*) die "未知选项: $1（用 --help 查看用法）" ;;
    *) SRC="$1" ;;
  esac
  shift
done

# 中止/结束时清理 --from-tar 的临时解包目录
cleanup_stage() {
  if [ -n "${INSTALL_STAGE:-}" ] && [ -d "$INSTALL_STAGE" ]; then rm -rf "$INSTALL_STAGE"; fi
}
trap cleanup_stage EXIT INT TERM HUP

if [ -n "$SRC" ] && [ -n "$FROM_TAR" ]; then
  die "--src 与 --from-tar 只能二选一"
fi

# ---------------------------------------------------------------- 基础工具 ----
have() { command -v "$1" >/dev/null 2>&1; }

# 脚本自身所在目录 -> 默认 release 根目录（deploy/install.sh 的上一级）
_self="$0"
case "$_self" in
  */*) SCRIPT_DIR=$(cd "$(dirname "$_self")" && pwd) ;;
  *)   SCRIPT_DIR=$(pwd) ;;
esac
DEFAULT_SRC=$(cd "$SCRIPT_DIR/.." 2>/dev/null && pwd) || DEFAULT_SRC="$SCRIPT_DIR"

# 目标 URL 探测：只在本机内网使用，取默认路由出口地址
detect_ip() {
  _ip=""
  if have python3; then
    _ip=$(python3 -c 'import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
try:
    s.connect(("8.8.8.8", 80))
    print(s.getsockname()[0])
except OSError:
    sys.exit(1)
finally:
    s.close()' 2>/dev/null || true)
  fi
  if [ -z "$_ip" ] && have hostname; then
    _ip=$(hostname -I 2>/dev/null | cut -d' ' -f1 || true)
  fi
  if [ -z "$_ip" ]; then _ip="127.0.0.1"; fi
  printf '%s' "$_ip"
}

group_exists() {
  if have getent; then getent group "$1" >/dev/null 2>&1 && return 0; fi
  grep -q "^$1:" /etc/group 2>/dev/null && return 0
  return 1
}

user_exists() {
  if have getent; then getent passwd "$1" >/dev/null 2>&1 && return 0; fi
  grep -q "^$1:" /etc/passwd 2>/dev/null && return 0
  return 1
}

# 幂等建目录并设属主/权限：mk_owned_dir <dir> <mode> <owner:group>
mk_owned_dir() {
  if [ ! -d "$1" ]; then mkdir -p "$1"; fi
  chown "$3" "$1"
  chmod "$2" "$1"
}

# ------------------------------------------------------------ 健康检查 ------
# 单次探测 /healthz，成功（HTTP 200 且 body 含 "ok":true）返回 0。
# 用 python3 优先：显式禁用环境变量里的 HTTP 代理，避免 http_proxy 把 localhost 也代理走。
health_once() {
  _url="$1"
  if have python3; then
    if python3 -c 'import json, sys, urllib.request
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
try:
    with opener.open(sys.argv[1], timeout=3) as resp:
        body = resp.read(4096)
except Exception:
    sys.exit(1)
try:
    ok = bool(json.loads(body.decode("utf-8", "replace")).get("ok"))
except ValueError:
    ok = b"\"ok\":true" in body.replace(b" ", b"")
sys.exit(0 if ok else 1)' "$_url" >/dev/null 2>&1
    then
      return 0
    fi
    return 1
  fi
  if have wget; then
    if wget -q -T 3 -e use_proxy=off -O - "$_url" 2>/dev/null | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; then
      return 0
    fi
    return 1
  fi
  return 1
}

# 轮询直到超时：wait_health <port> <seconds>
wait_health() {
  _port="$1"
  _limit="$2"
  _url="http://127.0.0.1:$_port/healthz"
  _deadline=$(( $(date +%s) + _limit ))
  while [ "$(date +%s)" -lt "$_deadline" ]; do
    if health_once "$_url"; then return 0; fi
    sleep 1
  done
  return 1
}

# 端口被占检测：被占返回 0。python3 缺失时返回 1（不做判断，只影响提示）。
port_busy() {
  have python3 || return 1
  python3 -c 'import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    s.bind(("0.0.0.0", int(sys.argv[1])))
except OSError:
    sys.exit(0)
finally:
    s.close()
sys.exit(1)' "$1" >/dev/null 2>&1
}

# ------------------------------------------------------------ 代码来源 ------
# 解包 release tar.gz 到临时目录，作为代码来源。Linux 侧解包后立刻收紧权限：
# Windows 的 bsdtar 会把 ACL 映射成 0666/0777，直接留在 /tmp 里等于谁都能改。
extract_tar_source() {
  have tar || die "需要 tar 才能解包 $FROM_TAR"
  [ -f "$FROM_TAR" ] || die "找不到 release 包: $FROM_TAR"
  INSTALL_STAGE=$(mktemp -d "${TMPDIR:-/tmp}/sublink-install.XXXXXX") || die "mktemp 失败"
  tar -xzf "$FROM_TAR" -C "$INSTALL_STAGE" || die "解包失败: $FROM_TAR"
  chmod -R go-w "$INSTALL_STAGE" 2>/dev/null || true
  _root=""
  if [ -f "$INSTALL_STAGE/dist/server.mjs" ]; then
    _root="$INSTALL_STAGE"
  else
    for _d in "$INSTALL_STAGE"/*; do
      if [ -d "$_d" ] && [ -f "$_d/dist/server.mjs" ]; then _root="$_d"; break; fi
    done
  fi
  [ -n "$_root" ] || die "包里找不到 dist/server.mjs: $FROM_TAR"
  SRC="$_root"
  SRC_LAYOUT="release"
  ok "已解包 $FROM_TAR -> $SRC"
}

# 解析出：SRC（目录）+ SRC_LAYOUT（release = 有 dist/；flat = server.mjs 在根）
resolve_src() {
  if [ -z "$SRC" ]; then SRC="$DEFAULT_SRC"; fi
  [ -d "$SRC" ] || die "代码来源目录不存在: $SRC"
  if [ -f "$SRC/dist/server.mjs" ]; then
    SRC_LAYOUT="release"
  elif [ -f "$SRC/server.mjs" ]; then
    SRC_LAYOUT="flat"
  else
    die "在 $SRC 下找不到 dist/server.mjs 或 server.mjs。
请确认：① 已在解包后的 release 目录内运行；② 或先用 scripts/package-release.mjs 打包；③ 或显式 --src <目录>。
如果只想装环境不装代码，加 --no-code。"
  fi
}

# ------------------------------------------------------------ 代码部署 ------
# 把 SRC 里的载荷装到 APP_DIR：先写 stage，校验通过再换目录，旧目录快照进 RELEASES_DIR。
deploy_code() {
  _stage="$APP_DIR.stage.$$"
  rm -rf "$_stage"
  mkdir -p "$_stage"

  if [ "$SRC_LAYOUT" = "release" ]; then
    cp -a "$SRC/dist" "$_stage/dist"
    # deploy/ docs/ VERSION package.json 是运维便利项，缺了不影响运行
    for _extra in deploy docs VERSION package.json; do
      if [ -e "$SRC/$_extra" ]; then cp -a "$SRC/$_extra" "$_stage/$_extra"; fi
    done
  else
    # 扁平布局（只有 dist 的内容）
    mkdir -p "$_stage/dist"
    cp -a "$SRC/server.mjs" "$_stage/dist/server.mjs"
    for _extra in public catalog sync.mjs; do
      if [ -e "$SRC/$_extra" ]; then cp -a "$SRC/$_extra" "$_stage/dist/$_extra"; fi
    done
  fi

  [ -f "$_stage/dist/server.mjs" ] || { rm -rf "$_stage"; die "打包后的 dist/server.mjs 缺失，中止"; }

  if [ "$SRC_LAYOUT" = "release" ]; then
    if [ ! -d "$_stage/dist/public" ]; then warn "release 里没有 dist/public：Web UI 将不可用（只影响页面，不影响 /sub 订阅端点）"; fi
    if [ ! -d "$_stage/dist/catalog" ]; then warn "release 里没有 dist/catalog：内置规则清单缺失，需要在 UI 里重新同步"; fi
  fi

  # 统一权限：源码 root 只读，脚本可执行；不受 tar 包里 Windows 侧 mode 影响
  chmod -R go-w "$_stage" 2>/dev/null || true
  chmod -R a+rX "$_stage"
  if [ -d "$_stage/deploy" ]; then find "$_stage/deploy" -name '*.sh' -exec chmod 0755 {} + ; fi
  chmod 0755 "$_stage/dist/server.mjs" 2>/dev/null || true

  # 旧代码快照（仅在已有可用代码时才快照）
  if [ -f "$APP_DIR/dist/server.mjs" ]; then
    mkdir -p "$RELEASES_DIR"
    _snap="$RELEASES_DIR/release-$(date +%Y%m%d-%H%M%S)"
    rm -rf "$_snap"
    cp -a "$APP_DIR" "$_snap"
    ok "旧代码已快照到 $_snap"
    prune_releases
  fi

  # 换目录（同一文件系统内 mv，几乎瞬时；失败也能用快照恢复）
  _old="$APP_DIR.old.$$"
  rm -rf "$_old"
  if [ -d "$APP_DIR" ]; then mv "$APP_DIR" "$_old"; fi
  mv "$_stage" "$APP_DIR"
  rm -rf "$_old"
  chown -R root:root "$APP_DIR"
  ok "代码已部署到 $APP_DIR (layout=$SRC_LAYOUT)"
}

prune_releases() {
  [ -d "$RELEASES_DIR" ] || return 0
  _n=0
  for _d in $(ls -1 "$RELEASES_DIR" 2>/dev/null | sort -r); do
    _n=$(( _n + 1 ))
    if [ "$_n" -gt "$KEEP_RELEASES" ]; then
      rm -rf "$RELEASES_DIR/$_d"
      log "  清理旧快照: $_d"
    fi
  done
}

# ------------------------------------------------------------ 环境变量 ------
write_env_file() {
  _port="$PORT"
  if [ -z "$_port" ]; then _port="$DEFAULT_PORT"; fi
  _base="$PUBLIC_BASE_URL"
  if [ -z "$_base" ]; then _base="http://$(detect_ip):$_port"; fi
  _pw="$PASSWORD"
  if [ -z "$_pw" ]; then _pw="$DEFAULT_PASSWORD"; fi

  if [ -f "$ENV_FILE" ] && [ "$FORCE_ENV" -eq 0 ]; then
    chmod 600 "$ENV_FILE"
    chown root:root "$ENV_FILE"
    ok "$ENV_FILE 已存在，保持不变（要轮换口令/密钥请编辑它后 systemctl restart $APP_NAME；或加 --force-env 重建）"
    return 0
  fi

  if [ -f "$ENV_FILE" ]; then
    _bak="$ENV_FILE.bak.$(date +%Y%m%d-%H%M%S)"
    cp -p "$ENV_FILE" "$_bak"
    chmod 600 "$_bak"
    warn "旧环境文件已备份到 $_bak（含旧 APP_SECRET，勿外泄）"
  fi

  # APP_SECRET 必须固定且 >= 32 字节：AES-256-GCM 用它加密订阅源，换了就解不开老数据
  _secret=""
  if have openssl; then
    _secret=$(openssl rand -hex 32 2>/dev/null || true)
  fi
  if [ -z "$_secret" ] && [ -r /dev/urandom ]; then
    if have od; then
      _secret=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
    else
      _secret=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
    fi
  fi
  [ -n "$_secret" ] || die "无法生成 APP_SECRET（openssl 与 /dev/urandom 都不可用）"
  if [ "${#_secret}" -lt 64 ]; then die "生成的 APP_SECRET 过短（${#_secret} 字符），中止"; fi

  ( umask 077
    cat > "$ENV_FILE" <<EOF
# SubLinkCustom 运行时环境（由 deploy/install.sh 生成，权限 600，属主 root）
# 修改后执行: systemctl restart $APP_NAME
# 注意：APP_SECRET 用于 AES-256-GCM 加密订阅源 URL，丢失或更换会导致已存订阅无法解密。

PORT=$_port
HOST=$DEFAULT_HOST
DATA_DIR=$DATA_DIR
PUBLIC_BASE_URL=$_base
APP_PASSWORD=$_pw
APP_SECRET=$_secret
SYNC_ON_START=true
SYNC_INTERVAL_HOURS=12
# 内存有限的机器（929MB）可限制 V8 老年代，避免触发全局 OOM：
# NODE_OPTIONS=--max-old-space-size=384
EOF
  )
  chown root:root "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  ok "已生成 $ENV_FILE（PUBLIC_BASE_URL=$_base）"
}

# ------------------------------------------------------------ 单元文件 ------
# 安装单元文件；node 路径不是 /usr/local/bin/node 时改写 ExecStart。
install_unit() {
  _cand=""
  for _p in "$SRC/deploy/$APP_NAME.service" "$SCRIPT_DIR/$APP_NAME.service" "$SCRIPT_DIR/deploy/$APP_NAME.service"; do
    if [ -f "$_p" ]; then _cand="$_p"; break; fi
  done
  [ -n "$_cand" ] || die "找不到 $APP_NAME.service（应位于 deploy/ 下）"

  _tmp="$UNIT_FILE.tmp.$$"
  sed "s#^ExecStart=.*#ExecStart=$NODE_BIN dist/server.mjs#" "$_cand" > "$_tmp"
  if [ -f "$UNIT_FILE" ] && cmp -s "$_tmp" "$UNIT_FILE"; then
    rm -f "$_tmp"
    ok "$UNIT_FILE 未变化"
  else
    if [ -f "$UNIT_FILE" ]; then
      _ubak="$UNIT_FILE.bak.$(date +%Y%m%d-%H%M%S)"
      cp -p "$UNIT_FILE" "$_ubak"
      warn "旧单元文件已备份到 $_ubak"
    fi
    chown root:root "$_tmp"
    chmod 0644 "$_tmp"
    mv "$_tmp" "$UNIT_FILE"
    ok "已写入 $UNIT_FILE（ExecStart=$NODE_BIN dist/server.mjs）"
  fi
}

# ============================================================== 主流程 ======
step "1/9 预检查"
[ "$(id -u)" = "0" ] || die "必须以 root 运行（目标机没有 sudo：先 su - 再执行）"
ok "root 已确认"

have systemctl || die "找不到 systemctl（目标机必须是 systemd）"
ok "systemd: $(systemctl --version | head -n 1)"

if [ ! -x "$NODE_BIN" ]; then
  _found=""
  if have node; then _found=$(command -v node); fi
  [ -n "$_found" ] || die "找不到 node（期望 $DEFAULT_NODE）。请先安装 Node.js >= 20，或 --node <路径>"
  warn "$NODE_BIN 不存在，改用 $_found"
  NODE_BIN="$_found"
fi
_node_ver=$("$NODE_BIN" --version 2>/dev/null || echo "v0.0.0")
_node_major=$(printf '%s' "$_node_ver" | sed 's/^v\([0-9]*\).*/\1/')
case "$_node_major" in ''|*[!0-9]*) _node_major=0 ;; esac
if [ "$_node_major" -lt 20 ]; then
  warn "Node 版本 $_node_ver 偏低（要求 >= 20 / 实测 24.21.0），继续但可能有兼容问题"
else
  ok "node $_node_ver ($NODE_BIN)"
fi

if [ "$NO_CODE" -eq 0 ]; then
  if [ -n "$FROM_TAR" ]; then
    extract_tar_source
  else
    resolve_src
  fi
  ok "代码来源: $SRC (layout=$SRC_LAYOUT)"
else
  warn "--no-code：跳过代码部署"
fi

step "2/9 系统用户 / 用户组"
if group_exists "$APP_GROUP"; then
  ok "用户组 $APP_GROUP 已存在"
else
  if have groupadd; then
    groupadd --system "$APP_GROUP"
  else
    die "找不到 groupadd，无法创建用户组（Debian 上属 passwd 包，通常自带）"
  fi
  ok "已创建用户组 $APP_GROUP"
fi

if user_exists "$APP_USER"; then
  ok "用户 $APP_USER 已存在"
else
  _nologin="/usr/sbin/nologin"
  [ -x "$_nologin" ] || _nologin="/bin/false"
  if have useradd; then
    useradd --system --gid "$APP_GROUP" --home-dir "$DATA_DIR" \
            --shell "$_nologin" --no-create-home \
            --comment "SubLinkCustom service" "$APP_USER" \
      || die "useradd 失败"
  elif have adduser; then
    adduser --system --ingroup "$APP_GROUP" --home "$DATA_DIR" \
            --shell "$_nologin" --no-create-home --disabled-password \
            "$APP_USER" || die "adduser 失败"
  else
    die "找不到 useradd/adduser，无法创建系统用户"
  fi
  ok "已创建系统用户 $APP_USER（shell=$_nologin, home=$DATA_DIR）"
fi

step "3/9 目录与权限"
# 清理上次中断留下的临时目录（不动 .releases 与 .broken.*）
for _stale in /opt/sublink-custom.stage.* /opt/sublink-custom.update.* /opt/sublink-custom.old.*; do
  if [ -d "$_stale" ]; then rm -rf "$_stale"; log "  清理残留: $_stale"; fi
done
mk_owned_dir "$APP_DIR" 0755 "root:root"
ok "$APP_DIR (root:root 0755)"
mk_owned_dir "$RELEASES_DIR" 0755 "root:root"
ok "$RELEASES_DIR (root:root 0755)"
mk_owned_dir "$DATA_DIR" 0750 "$APP_USER:$APP_GROUP"
if [ -d "$DATA_DIR" ]; then chown -R "$APP_USER:$APP_GROUP" "$DATA_DIR"; fi
ok "$DATA_DIR ($APP_USER:$APP_GROUP 0750)"

step "4/9 部署代码"
if [ "$NO_CODE" -eq 1 ]; then
  log "  跳过（--no-code）"
else
  deploy_code
fi

step "5/9 环境变量文件"
write_env_file

step "6/9 systemd 单元"
install_unit

step "7/9 daemon-reload + enable"
systemctl daemon-reload
ok "daemon-reload"
systemctl enable "$APP_NAME" >/dev/null 2>&1 || warn "systemctl enable 失败（继续）"
ok "已 enable（开机自启）"

step "8/9 启动服务"
_env_port=$(sed -n 's/^PORT=//p' "$ENV_FILE" | head -n 1)
[ -n "$_env_port" ] || _env_port="$DEFAULT_PORT"
if [ "$SKIP_RESTART" -eq 1 ]; then
  warn "--skip-restart：不启动服务。手动启动: systemctl start $APP_NAME"
else
  if port_busy "$_env_port"; then
    if systemctl is-active --quiet "$APP_NAME"; then
      ok "端口 $_env_port 由 $APP_NAME 自己持有"
    else
      warn "端口 $_env_port 已被其它进程占用（目标机上已有一个 python 进程监听 0.0.0.0:7788，注意别撞端口）；继续启动，失败请看 journalctl"
    fi
  fi
  systemctl restart "$APP_NAME" || true
  ok "systemctl restart $APP_NAME"
fi

step "9/9 健康检查"
if [ "$SKIP_RESTART" -eq 1 ]; then
  log "  跳过（--skip-restart）"
else
  if wait_health "$_env_port" "$HEALTH_TIMEOUT"; then
    ok "GET http://127.0.0.1:$_env_port/healthz -> 200 {\"ok\":true}"
  else
    printf '\n%s==== systemctl status ====%s\n' "$C_ERR" "$C_RESET"
    systemctl status "$APP_NAME" --no-pager -l 2>&1 | head -n 30 || true
    printf '\n%s==== journalctl -u %s -n 50 ====%s\n' "$C_ERR" "$APP_NAME" "$C_RESET"
    journalctl -u "$APP_NAME" -n 50 --no-pager 2>&1 || true
    die "健康检查失败（>${HEALTH_TIMEOUT}s 未拿到 {\"ok\":true}）。请按上面的日志排查；docs/deploy.md 的「常见故障」有对照表。"
  fi
fi

# ------------------------------------------------------------------ 汇总 ----
_show_base=$(sed -n 's/^PUBLIC_BASE_URL=//p' "$ENV_FILE" | head -n 1)
printf '\n'
log "=============================================================="
ok "SubLinkCustom 安装完成"
log "  应用目录      : $APP_DIR"
log "  数据目录      : $DATA_DIR"
log "  环境变量      : $ENV_FILE (600)"
log "  单元文件      : $UNIT_FILE"
log "  历史版本      : $RELEASES_DIR"
log "  监听端口      : $_env_port"
if [ -n "$_show_base" ]; then log "  面板地址      : ${_show_base}/"; fi
log ""
log "  常用命令:"
log "    systemctl status $APP_NAME"
log "    journalctl -u $APP_NAME -f"
log "    systemctl restart $APP_NAME"
log "    sh $APP_DIR/deploy/backup.sh          # 备份数据"
log "    node scripts/smoke.mjs --base ${_show_base:-http://127.0.0.1:$_env_port} --password <口令>   # 从开发机跑"
log "=============================================================="
