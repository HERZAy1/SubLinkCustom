#!/bin/sh
# 容器入口：先做环境体检（宁可启动失败，也别带病运行），再把控制权交给 node。
# 它不改任何配置，只做「缺了就一定出事」的检查。
set -eu

DATA_DIR="${DATA_DIR:-/var/lib/sublink-custom}"

if [ -z "${APP_SECRET:-}" ]; then
  cat >&2 <<'EOF'
[entrypoint] 缺少 APP_SECRET，已拒绝启动。

  APP_SECRET 用于加密订阅源 URL 与 TOTP 密钥（AES-256-GCM）。
  容器重建后如果它变了，已存订阅会解不开（表现为订阅列表里的 URL 为空）。
  生成一个并长期固定下来：

      openssl rand -hex 32

  然后传给容器：
      docker run -e APP_SECRET=<上面那串> ...
  或写进 compose 的 env_file / .env。

  确实想让它随机生成（仅限一次性试用、且不介意丢订阅）时：
      docker run -e APP_SECRET="$(openssl rand -hex 32)" ...
EOF
  exit 1
fi

if [ "${APP_PASSWORD:-}" = "passwd123" ]; then
  echo "[entrypoint] 警告：APP_PASSWORD 还是内置默认值，公网可达前务必换掉（设置页或环境变量）" >&2
fi

if ! mkdir -p "$DATA_DIR" 2>/dev/null; then
  echo "[entrypoint] 数据目录无法创建：$DATA_DIR（检查挂载点与权限）" >&2
  exit 1
fi

if [ ! -w "$DATA_DIR" ]; then
  cat >&2 <<EOF
[entrypoint] 数据目录不可写：$DATA_DIR

  · 用**命名卷**时不用管：首次挂载会继承镜像里 /var/lib/sublink-custom 的属主（10001）。
  · 用 **bind mount** 时请在宿主机执行：
        chown -R 10001:10001 <宿主机目录>
  · 想改用其他用户运行时，用 --user 覆盖，并保证该用户对数据目录可写。
EOF
  exit 1
fi

exec "$@"
