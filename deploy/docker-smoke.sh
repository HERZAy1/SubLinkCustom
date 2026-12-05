#!/bin/sh
# 镜像自检：起一个临时容器，把「健康检查、非 root、登录、安全头、数据卷可写、TOTP 密钥加密落盘、
# 重置 CLI」跑一遍。用完删容器与临时卷，不动任何现有数据。
#
#   sh deploy/docker-smoke.sh <镜像名:tag> [宿主端口]
#
# 口令/密钥优先取环境变量 APP_PASSWORD / APP_SECRET，不给就现场随机生成。
set -eu

IMAGE="${1:?用法: sh deploy/docker-smoke.sh <镜像名:tag> [宿主端口]}"
PORT="${2:-18081}"
NAME="sublink-smoke-$$"
PW="${APP_PASSWORD:-smoke-password-12345}"
SECRET="${APP_SECRET:-$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')}"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

fail() { echo "FAIL  $*" >&2; exit 1; }
pass() { echo "PASS  $*"; }

echo "==> 启动容器（镜像 $IMAGE，宿主端口 $PORT）"
# 与 docker-compose.yml 同级加固：只读根文件系统、丢全部 capability、禁止提权
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8080" \
  --read-only --tmpfs /tmp:rw,size=64m \
  --cap-drop ALL --security-opt no-new-privileges:true \
  -e APP_PASSWORD="$PW" -e APP_SECRET="$SECRET" \
  -e SYNC_ON_START=false \
  "$IMAGE" >/dev/null

# 等健康检查变 healthy（最多 90 秒；首次启动要拉规则清单会慢一点）
i=0
status=starting
while [ "$i" -lt 90 ]; do
  status=$(docker inspect -f '{{.State.Health.Status}}' "$NAME" 2>/dev/null || echo starting)
  [ "$status" = "healthy" ] && break
  [ "$status" = "unhealthy" ] && fail "容器进入 unhealthy"
  i=$((i + 1))
  sleep 1
done
[ "$status" = "healthy" ] || fail "90 秒内没变 healthy（当前 $status）"
pass "HEALTHCHECK 通过（healthy）"

uid=$(docker exec "$NAME" id -u)
[ "$uid" = "10001" ] || fail "进程不是 uid 10001（实际 $uid）"
pass "以非 root 运行（uid=$uid）"

# 只读根文件系统：/app 不可写才说明 read_only 生效
if docker exec "$NAME" sh -c 'touch /app/.smoke-probe 2>/dev/null'; then
  fail "根文件系统可写（应只读）"
fi
pass "根文件系统只读（/app 不可写）"

hz=$(docker exec "$NAME" node -e 'fetch("http://127.0.0.1:8080/healthz").then(r=>r.text()).then(t=>process.stdout.write(t))')
echo "     healthz: $hz"
echo "$hz" | grep -q '"ok":true' || fail "/healthz 没有 ok:true"
pass "/healthz 正常（匿名只回最小信息）"

# 安全头 + 登录 + 安全配置接口 + 建一台 TOTP 设备（触发落盘）
if ! docker exec "$NAME" node -e '
const base = "http://127.0.0.1:8080";
const pw = process.env.APP_PASSWORD;
(async () => {
  const home = await fetch(base + "/");
  const h = home.headers;
  if (!h.get("content-security-policy")) return console.error("NO_CSP"), process.exit(1);
  if (h.get("x-content-type-options") !== "nosniff") return console.error("NO_NOSNIFF"), process.exit(1);
  if (h.get("x-frame-options") !== "DENY") return console.error("NO_FRAME"), process.exit(1);

  const login = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: pw }),
  });
  if (login.status !== 204) return console.error("LOGIN_" + login.status), process.exit(1);
  const cookie = (login.headers.getSetCookie() || []).join("").split(";")[0];

  const sec = await fetch(base + "/api/security", { headers: { cookie } });
  if (sec.status !== 200) return console.error("SEC_" + sec.status), process.exit(1);
  const view = await sec.json();
  console.log("     loginMode=" + view.loginMode + " passwordSource=" + view.passwordSource);

  const dev = await fetch(base + "/api/security/totp/devices", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ label: "smoke" }),
  });
  if (dev.status !== 201 && dev.status !== 200) return console.error("DEVICE_" + dev.status), process.exit(1);
  const created = await dev.json();
  if (!/^otpauth:\/\/totp\//.test(created.otpauthUri)) return console.error("NO_OTPAUTH"), process.exit(1);
  console.log("SMOKE_OK");
})();
' 2>&1 | tee /tmp/sublink-smoke.log | grep -q SMOKE_OK; then
  cat /tmp/sublink-smoke.log
  fail "安全头 / 登录 / 安全配置接口 / TOTP 设备创建异常"
fi
grep -q 'loginMode=' /tmp/sublink-smoke.log && cat /tmp/sublink-smoke.log | sed -n 's/^     /     /p'
pass "安全响应头 + 登录 204 + /api/security 200 + TOTP 设备创建"

# 密钥必须加密落盘：文件里出现 secretEnc 的 v1 密文，且不能有明文密钥字段
DATA_IN_CONTAINER=/var/lib/sublink-custom/security.json
docker exec "$NAME" test -f "$DATA_IN_CONTAINER" || fail "$DATA_IN_CONTAINER 没落盘（数据卷不可写？）"
docker exec "$NAME" sh -c "grep -q 'secretEnc' $DATA_IN_CONTAINER" || fail "security.json 里没有 secretEnc"
if docker exec "$NAME" sh -c "grep -qE '\"secret\"[[:space:]]*:' $DATA_IN_CONTAINER"; then
  fail "security.json 里出现了明文 secret 字段"
fi
pass "数据卷可写，TOTP 密钥以密文落盘（无明文字段）"

docker exec "$NAME" node dist/reset-security.mjs >/dev/null 2>&1 || fail "reset-security.mjs 执行失败"
pass "dist/reset-security.mjs 可执行（设备丢光时的恢复路径）"

echo
echo "全部通过。要看界面：docker run 后访问 http://127.0.0.1:$PORT/ （口令 $PW）"
