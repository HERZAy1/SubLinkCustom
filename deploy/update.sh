#!/bin/sh
# =============================================================================
# SubLinkCustom —— 升级脚本（Debian / systemd，root 运行，可重复执行）
#
#   用法:
#       su -
#       sh /opt/sublink-custom/deploy/update.sh /tmp/sublink-custom-0.1.0-20261126-070000.tar.gz
#
#   行为:
#     1) 校验 tar.gz 与其中的 dist/server.mjs；
#     2) 把当前 /opt/sublink-custom 快照到 /opt/sublink-custom.releases/release-<时间戳>（保留 3 份）；
#     3) 解包到 staging，校验通过后整体替换（同一文件系统内 mv，中断风险小）；
#     4) 单元文件有变化时备份旧的并更新 + daemon-reload；
#     5) 重启服务并轮询 /healthz（最多 60s）；
#     6) 失败自动回滚到上一版本并再次健康检查，退出码 1。
#
#   数据目录 /var/lib/sublink-custom 不会被触碰（升级不覆盖数据）。
# =============================================================================
set -eu

APP_NAME="sublink-custom"
APP_DIR="/opt/sublink-custom"
RELEASES_DIR="/opt/sublink-custom.releases"
ENV_FILE="/etc/sublink-custom.env"
UNIT_DIR="/etc/systemd/system"
UNIT_FILE="$UNIT_DIR/$APP_NAME.service"
HEALTH_TIMEOUT=60
KEEP_RELEASES=3
DEFAULT_PORT="8080"

TARBALL=""
DO_BACKUP=0
FORCE=0
TS=$(date +%Y%m%d-%H%M%S)

if [ -t 1 ]; then
  C_RESET=$(printf '\033[0m'); C_STEP=$(printf '\033[1;36m'); C_OK=$(printf '\033[32m')
  C_WARN=$(printf '\033[33m'); C_ERR=$(printf '\033[31m')
else
  C_RESET=''; C_STEP=''; C_OK=''; C_WARN=''; C_ERR=''
fi

log()  { printf '%s\n' "$*"; }
step() { printf '\n%s==>%s %s\n' "$C_STEP" "$C_RESET" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$C_OK" "$C_RESET" "$*"; }
warn() { printf '%s warn%s %s\n' "$C_WARN" "$C_RESET" "$*" >&2; }
die()  { printf '%s ERROR%s %s\n' "$C_ERR" "$C_RESET" "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<'USAGE'
SubLinkCustom 升级脚本（root）

用法:
  sh deploy/update.sh [选项] <release.tar.gz>

选项:
  -h, --help            显示本帮助
      --file FILE       与位置参数等价的 release 包路径
      --backup          升级前先跑一次 deploy/backup.sh 备份数据
      --keep N          历史版本保留份数（默认 3）
      --timeout N       健康检查超时秒数（默认 60）

说明:
  - 只替换代码（/opt/sublink-custom），数据目录 /var/lib/sublink-custom 不受影响。
  - 上一版本快照在 /opt/sublink-custom.releases/，健康检查失败会自动回滚；
    仍想手动回滚时：rm -rf /opt/sublink-custom && cp -a <快照目录> /opt/sublink-custom && systemctl restart sublink-custom
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --file)
      shift; [ $# -gt 0 ] || die "--file 缺少参数"; TARBALL="$1" ;;
    --file=*) TARBALL="${1#--file=}" ;;
    --backup) DO_BACKUP=1 ;;
    --keep)
      shift; [ $# -gt 0 ] || die "--keep 缺少参数"; KEEP_RELEASES="$1" ;;
    --timeout)
      shift; [ $# -gt 0 ] || die "--timeout 缺少参数"; HEALTH_TIMEOUT="$1" ;;
    -*) die "未知选项: $1（用 --help 查看用法）" ;;
    *) TARBALL="$1" ;;
  esac
  shift
done

# ------------------------------------------------------------ 健康检查 ------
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

wait_health() {
  _port="$1"; _limit="$2"
  _deadline=$(( $(date +%s) + _limit ))
  while [ "$(date +%s)" -lt "$_deadline" ]; do
    if health_once "http://127.0.0.1:$_port/healthz"; then return 0; fi
    sleep 1
  done
  return 1
}

read_port() {
  _p=""
  if [ -f "$ENV_FILE" ]; then _p=$(sed -n 's/^PORT=//p' "$ENV_FILE" | head -n 1); fi
  if [ -z "$_p" ]; then _p="$DEFAULT_PORT"; fi
  printf '%s' "$_p"
}

dump_journal() {
  printf '\n%s==== journalctl -u %s -n 50 ====%s\n' "$C_ERR" "$APP_NAME" "$C_RESET"
  journalctl -u "$APP_NAME" -n 50 --no-pager 2>&1 || true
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

# ------------------------------------------------------------ 主流程 --------
step "1/8 预检查"
[ "$(id -u)" = "0" ] || die "必须以 root 运行（目标机没有 sudo：先 su - 再执行）"
ok "root 已确认"
have systemctl || die "找不到 systemctl"
have tar || die "找不到 tar"
[ -n "$TARBALL" ] || die "缺少 release 包路径。用法: sh deploy/update.sh /tmp/sublink-custom-<ver>-<ts>.tar.gz"
[ -f "$TARBALL" ] || die "release 包不存在: $TARBALL"
[ -d "$APP_DIR" ] || die "$APP_DIR 不存在——首次部署请用 deploy/install.sh，不要用 update.sh"
case "$KEEP_RELEASES" in ''|*[!0-9]*) die "--keep 必须是数字" ;; esac

step "2/8 校验 release 包"
_list=$(tar -tzf "$TARBALL" 2>/dev/null) || die "不是合法的 tar.gz: $TARBALL"
printf '%s\n' "$_list" | grep -q 'dist/server\.mjs$' \
  || die "包里没有 dist/server.mjs，可能是打错了包（应为 scripts/package-release.mjs 的产物）"
ok "包内条目 $(printf '%s\n' "$_list" | wc -l | tr -d ' ') 个，含 dist/server.mjs"

if [ "$DO_BACKUP" -eq 1 ]; then
  step "3/8 升级前备份数据"
  if [ -x "$APP_DIR/deploy/backup.sh" ] || [ -f "$APP_DIR/deploy/backup.sh" ]; then    sh "$APP_DIR/deploy/backup.sh" || warn "备份失败（继续升级；如需强制中止请先手动备份）"
  else
    warn "找不到 $APP_DIR/deploy/backup.sh，跳过备份"
  fi
else
  step "3/8 升级前备份数据"
  log "  跳过（需要时加 --backup）"
fi

step "4/8 解包到 staging"
# 清理上次中断残留（不动 .releases 与 .broken.*）
for _stale in /opt/sublink-custom.stage.* /opt/sublink-custom.update.* /opt/sublink-custom.old.*; do
  if [ -d "$_stale" ]; then rm -rf "$_stale"; log "  清理残留: $_stale"; fi
done
STAGE="$APP_DIR.update.$TS"
rm -rf "$STAGE"
mkdir -p "$STAGE"
tar -xzf "$TARBALL" -C "$STAGE" || die "解包失败: $TARBALL"
# 兼容两种布局：包根就是载荷，或包根是单个 sublink-custom-<ver>/ 目录
NEWROOT=""
if [ -f "$STAGE/dist/server.mjs" ]; then
  NEWROOT="$STAGE"
else
  for _d in "$STAGE"/*; do
    if [ -d "$_d" ] && [ -f "$_d/dist/server.mjs" ]; then NEWROOT="$_d"; break; fi
  done
fi
[ -n "$NEWROOT" ] || { rm -rf "$STAGE"; die "在包里找不到 dist/server.mjs"; }
chmod -R go-w "$NEWROOT" 2>/dev/null || true
chmod -R a+rX "$NEWROOT"
if [ -d "$NEWROOT/deploy" ]; then find "$NEWROOT/deploy" -name '*.sh' -exec chmod 0755 {} + ; fi
chmod 0755 "$NEWROOT/dist/server.mjs" 2>/dev/null || true
chown -R root:root "$NEWROOT"
_new_ver=""
if [ -f "$NEWROOT/VERSION" ]; then _new_ver=$(head -n 1 "$NEWROOT/VERSION"); fi
ok "staging 就绪${_new_ver:+：VERSION=$_new_ver}"

step "5/8 快照当前版本"
SNAP=""
mkdir -p "$RELEASES_DIR"
if [ -f "$APP_DIR/dist/server.mjs" ]; then
  SNAP="$RELEASES_DIR/release-$TS"
  rm -rf "$SNAP"
  cp -a "$APP_DIR" "$SNAP"
  ok "已快照到 $SNAP"
else
  warn "$APP_DIR 里没有 dist/server.mjs，本次没有可回滚的旧版本"
fi
prune_releases

step "6/8 替换代码"
_old="$APP_DIR.old.$TS"
rm -rf "$_old"
mv "$APP_DIR" "$_old"
mv "$NEWROOT" "$APP_DIR"
rm -rf "$_old"
if [ -d "$STAGE" ] && [ "$NEWROOT" != "$STAGE" ]; then rm -rf "$STAGE"; fi
chown -R root:root "$APP_DIR"
ok "代码已替换: $APP_DIR"

# 单元文件随包更新（有差异才动，动之前备份）
# 注意：包里的 ExecStart 是默认的 /usr/local/bin/node；若现网单元用的是别的 node 路径
# （install.sh --node 或手工改过），这里先把新单元的 ExecStart 换成现网那一个，避免升级
# 把 node 路径重置成默认值。
UNIT_BACKUP=""
if [ -f "$APP_DIR/deploy/$APP_NAME.service" ] && [ -f "$UNIT_FILE" ]; then
  _node_now=$(sed -n 's#^ExecStart=\([^ ]*\).*#\1#p' "$UNIT_FILE" | head -n 1)
  _unit_new="$UNIT_FILE.new.$$"
  if [ -n "$_node_now" ]; then
    sed "s#^ExecStart=.*#ExecStart=$_node_now dist/server.mjs#" "$APP_DIR/deploy/$APP_NAME.service" > "$_unit_new"
  else
    cp "$APP_DIR/deploy/$APP_NAME.service" "$_unit_new"
  fi
  if ! cmp -s "$_unit_new" "$UNIT_FILE"; then
    UNIT_BACKUP="$UNIT_FILE.bak.$TS"
    cp -p "$UNIT_FILE" "$UNIT_BACKUP"
    chown root:root "$_unit_new"; chmod 0644 "$_unit_new"
    mv "$_unit_new" "$UNIT_FILE"
    warn "单元文件有变化：已备份 $UNIT_BACKUP 并更新（如本地改过路径，请重新调整）"
  else
    rm -f "$_unit_new"
  fi
elif [ -f "$APP_DIR/deploy/$APP_NAME.service" ] && [ ! -f "$UNIT_FILE" ]; then
  cp -p "$APP_DIR/deploy/$APP_NAME.service" "$UNIT_FILE"
  chown root:root "$UNIT_FILE"; chmod 0644 "$UNIT_FILE"
  warn "单元文件原本不存在，已从包里安装"
fi
systemctl daemon-reload

step "7/8 重启并健康检查"
PORT_NOW=$(read_port)
systemctl restart "$APP_NAME" || true
if wait_health "$PORT_NOW" "$HEALTH_TIMEOUT"; then
  ok "健康检查通过 http://127.0.0.1:$PORT_NOW/healthz"
else
  warn "新版本健康检查失败（>${HEALTH_TIMEOUT}s）——开始回滚"
  dump_journal
  if [ -z "$SNAP" ]; then
    die "没有可回滚的旧版本（首次安装失败）。修复后请重新执行 install.sh"
  fi
  step "8/8 回滚到上一版本"
  _broken="$APP_DIR.broken.$TS"
  rm -rf "$_broken"
  mv "$APP_DIR" "$_broken"
  cp -a "$SNAP" "$APP_DIR"
  chown -R root:root "$APP_DIR"
  if [ -n "$UNIT_BACKUP" ] && [ -f "$UNIT_BACKUP" ]; then
    cp -p "$UNIT_BACKUP" "$UNIT_FILE"
    chown root:root "$UNIT_FILE"; chmod 0644 "$UNIT_FILE"
  fi
  systemctl daemon-reload
  systemctl restart "$APP_NAME" || true
  if wait_health "$PORT_NOW" "$HEALTH_TIMEOUT"; then
    if mv "$_broken" "$RELEASES_DIR/broken-$TS" 2>/dev/null; then :; else rm -rf "$_broken"; fi
    die "升级失败，已自动回滚到上一版本且服务已恢复。问题版本保留在 $RELEASES_DIR/broken-$TS 供排查；日志: journalctl -u $APP_NAME -n 100"
  fi
  die "升级失败且回滚后仍不健康！需要人工介入：
  - 旧版本快照仍在 $SNAP
  - 新版本目录保留在 $_broken
  - 手动恢复: rm -rf $APP_DIR && cp -a $SNAP $APP_DIR && systemctl restart $APP_NAME"
fi

step "8/8 收尾"
prune_releases
printf '\n'
log "=============================================================="
ok "升级完成"
log "  版本        : ${_new_ver:-未知}"
log "  代码目录    : $APP_DIR"
log "  上一版本    : ${SNAP:-无}"
log "  历史版本    : $(ls -1 "$RELEASES_DIR" 2>/dev/null | sort -r | tr '\n' ' ')"
log "  数据目录    : /var/lib/sublink-custom（未改动）"
log ""
log "  验证:"
log "    systemctl status $APP_NAME --no-pager"
log "    journalctl -u $APP_NAME -f"
log "  回滚（如需手动）:"
log "    rm -rf $APP_DIR && cp -a ${SNAP:-$RELEASES_DIR/release-<ts>} $APP_DIR && systemctl restart $APP_NAME"
log "=============================================================="
