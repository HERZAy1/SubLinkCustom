#!/bin/sh
# =============================================================================
# SubLinkCustom —— 卸载脚本（Debian / root 运行，可重复执行）
#
#   仅卸载服务、保留数据与密钥（安全默认）:
#       su -c 'sh /opt/sublink-custom/deploy/uninstall.sh'
#
#   连数据、密钥、系统用户一起清掉（不可恢复，需 --yes 或交互确认）:
#       su -c 'sh /opt/sublink-custom/deploy/uninstall.sh --purge --yes'
#
#   默认举止:
#     - 停止 + disable 服务，删单元文件
#     - 删除 /opt/sublink-custom 与 /opt/sublink-custom.releases（--keep-code 可保留）
#     - 保留 /var/lib/sublink-custom（数据）与 /etc/sublink-custom.env（含 APP_SECRET）
#   加 --purge 才会删数据/密钥/系统用户；--purge-backups 才会删 /var/backups 里的备份。
# =============================================================================
set -eu

APP_NAME="sublink-custom"
APP_USER="sublink"
APP_GROUP="sublink"
APP_DIR="/opt/sublink-custom"
RELEASES_DIR="/opt/sublink-custom.releases"
DATA_DIR="/var/lib/sublink-custom"
ENV_FILE="/etc/sublink-custom.env"
UNIT_DIR="/etc/systemd/system"
UNIT_FILE="$UNIT_DIR/$APP_NAME.service"
BACKUP_DIR="/var/backups"
BACKUP_PREFIX="sublink-custom"

PURGE=0
PURGE_BACKUPS=0
KEEP_CODE=0
ASSUME_YES=0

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

usage() {
  cat <<'USAGE'
SubLinkCustom 卸载脚本（root）

用法:
  sh deploy/uninstall.sh [选项]

选项:
  -h, --help        显示本帮助
      --keep-code   保留 /opt/sublink-custom（只停服务、删单元）
      --purge       同时删除数据目录、环境变量文件、系统用户 sublink（不可恢复）
      --purge-backups  同时删除 /var/backups/sublink-custom-*.tar.gz
      --yes         非交互确认（脚本管道/CI 里必须显式给）

安全提示:
  默认不删 /var/lib/sublink-custom 与 /etc/sublink-custom.env。
  理由：环境文件里的 APP_SECRET 是加密订阅源 URL 的密钥，删了数据就再也解不开。
  真要彻底清理请用 --purge。
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --purge) PURGE=1 ;;
    --purge-backups) PURGE_BACKUPS=1 ;;
    --keep-code) KEEP_CODE=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -*) die "未知选项: $1（用 --help 查看用法）" ;;
    *) die "意外的参数: $1（本脚本不接收位置参数）" ;;
  esac
  shift
done

step "1/6 预检查"
[ "$(id -u)" = "0" ] || die "必须以 root 运行（目标机没有 sudo：先 su - 再执行）"
ok "root 已确认"

if [ "$PURGE" -eq 1 ] && [ "$ASSUME_YES" -eq 0 ]; then
  if [ -t 0 ]; then
    log "即将删除数据目录 $DATA_DIR、环境文件 $ENV_FILE 和系统用户 $APP_USER。"
    printf '确认继续？输入 yes 回车：'
    read -r _ans || _ans=""
    [ "$_ans" = "yes" ] || die "已取消"
  else
    die "--purge 在非交互环境需要显式 --yes（管道/ssh 执行时无法读取确认）"
  fi
fi

step "2/6 停止并 disable 服务"
if [ -f "$UNIT_FILE" ] || systemctl list-unit-files "$APP_NAME.service" >/dev/null 2>&1; then
  systemctl stop "$APP_NAME" >/dev/null 2>&1 || warn "systemctl stop 失败（可能本来就没在跑）"
  systemctl disable "$APP_NAME" >/dev/null 2>&1 || warn "systemctl disable 失败（可能本来就没 enable）"
  ok "服务已停止并 disable"
else
  log "  未发现 $APP_NAME.service，跳过"
fi

step "3/6 删除 systemd 单元"
if [ -f "$UNIT_FILE" ]; then
  rm -f "$UNIT_FILE"
  systemctl daemon-reload
  systemctl reset-failed "$APP_NAME" >/dev/null 2>&1 || true
  ok "已删除 $UNIT_FILE"
else
  log "  单元文件不存在，跳过"
fi

step "4/6 删除代码目录"
if [ "$KEEP_CODE" -eq 1 ]; then
  log "  --keep-code：保留 $APP_DIR 与 $RELEASES_DIR"
else
  rm -rf "$APP_DIR"
  rm -rf "$RELEASES_DIR"
  # 清掉可能残留的临时目录
  for _stale in /opt/sublink-custom.stage.* /opt/sublink-custom.update.* /opt/sublink-custom.old.* /opt/sublink-custom.broken.*; do
    if [ -d "$_stale" ]; then rm -rf "$_stale"; fi
  done
  ok "已删除 $APP_DIR、$RELEASES_DIR"
fi

step "5/6 数据与密钥"
if [ "$PURGE" -eq 1 ]; then
  rm -rf "$DATA_DIR"
  ok "已删除数据目录 $DATA_DIR"
  if [ -f "$ENV_FILE" ]; then
    rm -f "$ENV_FILE"
    # 顺手清掉历史备份的 env 副本
    for _bak in "$ENV_FILE".bak.*; do
      if [ -f "$_bak" ]; then rm -f "$_bak"; fi
    done
    ok "已删除 $ENV_FILE 及其 .bak 备份"
  fi
  if getent passwd "$APP_USER" >/dev/null 2>&1 || grep -q "^$APP_USER:" /etc/passwd 2>/dev/null; then
    if userdel "$APP_USER" >/dev/null 2>&1; then ok "已删除系统用户 $APP_USER"; else warn "userdel $APP_USER 失败，请手动处理"; fi
  fi
  if getent group "$APP_GROUP" >/dev/null 2>&1 || grep -q "^$APP_GROUP:" /etc/group 2>/dev/null; then
    if groupdel "$APP_GROUP" >/dev/null 2>&1; then ok "已删除用户组 $APP_GROUP"; else warn "groupdel $APP_GROUP 失败（可能仍有文件属主引用），请手动处理"; fi
  fi
else
  log "  保留数据目录 $DATA_DIR 与环境文件 $ENV_FILE（如需删除加 --purge）"
fi

step "6/6 备份归档"
if [ "$PURGE_BACKUPS" -eq 1 ]; then
  _n=0
  for _f in "$BACKUP_DIR"/$BACKUP_PREFIX-*.tar.gz; do
    if [ -f "$_f" ]; then rm -f "$_f"; _n=$(( _n + 1 )); fi
  done
  ok "已删除 $_n 份备份"
else
  log "  保留 $BACKUP_DIR/$BACKUP_PREFIX-*.tar.gz（如需删除加 --purge-backups）"
fi

printf '\n'
log "=============================================================="
ok "卸载完成"
if [ "$PURGE" -eq 1 ]; then
  log "  数据 / 密钥 / 系统用户：已清除"
else
  log "  数据目录    : $DATA_DIR （保留）"
  log "  环境文件    : $ENV_FILE （保留，含 APP_SECRET）"
  log "  重新安装只需: sh deploy/install.sh  （会自动接手现有数据）"
fi
log "  残留检查:"
log "    systemctl status $APP_NAME    # 应报 Unit not found"
log "    ls -la /opt | grep sublink    # 应为空"
log "=============================================================="
