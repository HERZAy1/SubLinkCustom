#!/bin/sh
# =============================================================================
# SubLinkCustom —— 数据备份脚本（Debian / root 运行，可重复执行）
#
#   用法:
#       su -
#       sh /opt/sublink-custom/deploy/backup.sh                    # 常规备份（跳过 rules/ 缓存）
#       sh /opt/sublink-custom/deploy/backup.sh --with-rules       # 连规则缓存一起备份
#       sh /opt/sublink-custom/deploy/backup.sh --with-env         # 附带 /etc/sublink-custom.env（含密钥！）
#
#   产物: /var/backups/sublink-custom-YYYYmmdd-HHMMSS.tar.gz（默认保留最近 7 份）
#
#   包的布局（固定）:
#       data/...                       # 原 /var/lib/sublink-custom 的内容
#       etc/sublink-custom.env         # 仅 --with-env 时存在（600）
#       SUBLINK_BACKUP_INFO.txt        # 时间/主机/是否含 rules、env/版本
#
#   恢复见 docs/deploy.md「备份与恢复」。注意：APP_SECRET 丢了，已加密的订阅源 URL 就解不开，
#   所以做整机迁移时务必加 --with-env 并把包放到安全位置。
# =============================================================================
set -eu

DATA_DIR="/var/lib/sublink-custom"
ENV_FILE="/etc/sublink-custom.env"
APP_DIR="/opt/sublink-custom"
DEST="/var/backups"
PREFIX="sublink-custom"
KEEP=7
WITH_RULES=0
WITH_ENV=0
STAGE=""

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

cleanup() { if [ -n "${STAGE:-}" ] && [ -d "$STAGE" ]; then rm -rf "$STAGE"; fi }
trap cleanup EXIT INT TERM HUP

usage() {
  cat <<'USAGE'
SubLinkCustom 备份脚本（root）

用法:
  sh deploy/backup.sh [选项]

选项:
  -h, --help        显示本帮助
      --with-rules  连 data/rules/（规则缓存，可重建、体积大）一起备份
      --with-env    把 /etc/sublink-custom.env 一并打进包里（含 APP_SECRET，注意包的保管）
      --dest DIR    备份目录（默认 /var/backups）
      --keep N      保留最近 N 份（默认 7）
      --keep=0      不自动清理旧备份

说明:
  默认只备份 subscriptions.json / profiles.json / catalog-state.json 等状态文件，
  排除 rules/ 缓存（重新同步即可恢复）。目标机没有 cron，建议用 systemd timer 定时跑，
  示例见 docs/deploy.md。
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --with-rules) WITH_RULES=1 ;;
    --with-env) WITH_ENV=1 ;;
    --dest)
      shift; [ $# -gt 0 ] || die "--dest 缺少参数"; DEST="$1" ;;
    --dest=*) DEST="${1#--dest=}" ;;
    --keep)
      shift; [ $# -gt 0 ] || die "--keep 缺少参数"; KEEP="$1" ;;
    --keep=*) KEEP="${1#--keep=}" ;;
    -*) die "未知选项: $1（用 --help 查看用法）" ;;
    *) die "意外的参数: $1（本脚本不接收位置参数）" ;;
  esac
  shift
done

step "1/5 预检查"
[ "$(id -u)" = "0" ] || die "必须以 root 运行（目标机没有 sudo：先 su - 再执行）"
have tar || die "找不到 tar"
case "$KEEP" in ''|*[!0-9]*) die "--keep 必须是非负整数" ;; esac
[ -d "$DATA_DIR" ] || die "数据目录不存在: $DATA_DIR（服务还没装？）"
if [ "$WITH_ENV" -eq 1 ] && [ ! -f "$ENV_FILE" ]; then
  die "--with-env 指定了但 $ENV_FILE 不存在"
fi
ok "数据目录 $DATA_DIR 存在；tar $(tar --version 2>/dev/null | head -n 1)"

step "2/5 准备 staging"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT="$DEST/$PREFIX-$STAMP.tar.gz"
mkdir -p "$DEST"
STAGE=$(mktemp -d)
mkdir -p "$STAGE/data"
if [ "$WITH_ENV" -eq 1 ]; then mkdir -p "$STAGE/etc"; fi

_for_reason=""
for _item in "$DATA_DIR"/* "$DATA_DIR"/.[!.]*; do
  [ -e "$_item" ] || continue
  _name=$(basename "$_item")
  if [ "$WITH_RULES" -eq 0 ] && [ "$_name" = "rules" ]; then
    _for_reason="${_for_reason}rules "
    continue
  fi
  cp -a "$_item" "$STAGE/data/" || die "复制失败: $_item"
done
if [ "$WITH_ENV" -eq 1 ]; then
  cp -p "$ENV_FILE" "$STAGE/etc/sublink-custom.env"
  chmod 600 "$STAGE/etc/sublink-custom.env"
fi
_ver=""
if [ -f "$APP_DIR/VERSION" ]; then _ver=$(head -n 1 "$APP_DIR/VERSION"); fi
{
  printf 'created_at=%s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')"
  printf 'host=%s\n' "$(hostname 2>/dev/null || echo unknown)"
  printf 'data_dir=%s\n' "$DATA_DIR"
  printf 'with_rules=%s\n' "$WITH_RULES"
  printf 'with_env=%s\n' "$WITH_ENV"
  printf 'app_version=%s\n' "${_ver:-unknown}"
  printf 'excluded=%s\n' "${_for_reason:-none}"
} > "$STAGE/SUBLINK_BACKUP_INFO.txt"
ok "已收集数据${_for_reason:+（排除: $_for_reason）}"

step "3/5 打包"
_members="data"
if [ "$WITH_ENV" -eq 1 ]; then _members="data etc"; fi
# 一次打完，不做压缩流追加（GNU tar 不支持 -r 压缩包，bsdtar 行为也不同）
# shellcheck disable=SC2086
tar -czf "$OUT" -C "$STAGE" $_members SUBLINK_BACKUP_INFO.txt || die "打包失败"
chmod 600 "$OUT"
tar -tzf "$OUT" >/dev/null 2>&1 || die "备份包自检失败: $OUT"
if ! tar -tzf "$OUT" | grep -q 'data/'; then die "备份包内没有 data/ 成员: $OUT"; fi
if [ "$WITH_ENV" -eq 1 ] && ! tar -tzf "$OUT" | grep -q 'etc/sublink-custom.env'; then
  die "备份包内没有 etc/sublink-custom.env（--with-env 失败）"
fi
_size=$(wc -c < "$OUT" | tr -d ' ')
ok "已生成 $OUT (${_size} 字节, 600)"

step "4/5 清理旧备份（保留最近 $KEEP 份）"
if [ "$KEEP" -gt 0 ]; then
  _idx=0
  for _f in $(ls -1t "$DEST"/$PREFIX-*.tar.gz 2>/dev/null); do
    _idx=$(( _idx + 1 ))
    if [ "$_idx" -gt "$KEEP" ]; then
      rm -f "$_f"
      log "  删除旧备份: $(basename "$_f")"
    fi
  done
  ok "当前保留 $(ls -1 "$DEST"/$PREFIX-*.tar.gz 2>/dev/null | wc -l | tr -d ' ') 份"
else
  log "  --keep=0，不清理"
fi

step "5/5 完成"
printf '\n'
log "=============================================================="
ok "备份完成: $OUT"
log "  成员预览（前 10 条）:"
tar -tzf "$OUT" 2>/dev/null | head -n 10 | sed 's/^/    /'
log ""
log "  恢复（见 docs/deploy.md）:"
log "    systemctl stop sublink-custom"
log "    sh /opt/sublink-custom/deploy/backup.sh     # 先做一次现网备份"
log "    mkdir -p /tmp/slc-restore && tar -xzf $OUT -C /tmp/slc-restore"
log "    cp -a /tmp/slc-restore/data/. $DATA_DIR/"
log "    chown -R sublink:sublink $DATA_DIR && systemctl start sublink-custom"
if [ "$WITH_ENV" -eq 0 ]; then
  log ""
  warn "本包未包含 $ENV_FILE。整机迁移/重装时必须另行备份它，否则 APP_SECRET 丢失将无法解密订阅源。"
  log "    建议: sh deploy/backup.sh --with-env"
fi
log "=============================================================="
