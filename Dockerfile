###############################################################################
# SubLinkCustom —— 多阶段构建
#
#   docker build -t <dockerhub 用户名>/sublink-custom:0.1.0 .
#   docker run -d --name sublink-custom -p 127.0.0.1:8080:8080 \
#     -e APP_PASSWORD='<强口令>' -e APP_SECRET="$(openssl rand -hex 32)" \
#     -v sublink-data:/var/lib/sublink-custom \
#     <dockerhub 用户名>/sublink-custom:0.1.0
#
# 最终镜像 = node:22-alpine + 单文件 bundle（运行时零 node_modules），约 190 MB。
#
# 注意：这里故意**不用** `# syntax=docker/dockerfile:1`——那行会让 docker 先去
# Docker Hub 拉一个 frontend 镜像，在拉不到 Docker Hub 的网络里（国内常见）第一步就挂。
# 本文件只用经典指令，任何 Docker 20+ 都能直接构建。
###############################################################################

# ------------------------------------------------------------------ 构建阶段 ---
FROM node:22-alpine AS builder
WORKDIR /app

# pnpm 10：pnpm-workspace.yaml 里的 allowBuilds 是 v10 语法（esbuild 需要 postinstall）
RUN npm install -g pnpm@10
ENV CI=true

# 先只复制依赖清单，利用 layer 缓存：改源码不会重装依赖
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# 再复制源码与构建配置：esbuild 打服务端，vite 打前端。
# 注意产物落在 artifacts/dist（脚本刻意把中间产物统一收进 artifacts/），运行阶段再改名为 dist/。
COPY tsconfig.json vite.config.ts ./
COPY src ./src
COPY scripts ./scripts
COPY catalog ./catalog
RUN node scripts/build.mjs

# 构建自检：缺任何一个都说明前面的步骤其实没成功，这里就失败，别把坏镜像推出去
RUN test -f artifacts/dist/server.mjs \
 && test -f artifacts/dist/sync.mjs \
 && test -f artifacts/dist/reset-security.mjs \
 && test -f artifacts/dist/public/index.html

# ------------------------------------------------------------------ 运行阶段 ---
FROM node:22-alpine AS runtime

LABEL org.opencontainers.image.title="SubLinkCustom" \
      org.opencontainers.image.description="机场订阅 → 自选分流规则 → mihomo 订阅链接" \
      org.opencontainers.image.source="https://github.com/HERZAy1/SubLinkCustom"

# 容器里必须监听 0.0.0.0，否则端口映射不进来（宿主机侧仍建议只绑 127.0.0.1，前面放反代）
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/var/lib/sublink-custom \
    LOG_LEVEL=info \
    SYNC_ON_START=true \
    TZ=Asia/Shanghai

# tzdata 只为了让日志时间戳是本地时间（node 有 TZ 但没有 tzdata 时会退回 UTC）
RUN apk add --no-cache tzdata

WORKDIR /app
# 构建脚本把产物写在 artifacts/dist，装进镜像时改回 dist/（与 systemd 部署布局一致）
COPY --from=builder /app/artifacts/dist ./dist
COPY package.json ./
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# 非 root 运行；uid/gid 固定 10001，bind mount 时宿主机照着 chown 即可
RUN addgroup -g 10001 -S splink \
 && adduser -u 10001 -S -G splink -h /app -s /sbin/nologin splink \
 && mkdir -p "$DATA_DIR" \
 && chown -R splink:splink /app "$DATA_DIR" \
 && chmod 0755 /usr/local/bin/docker-entrypoint.sh

USER splink
VOLUME ["/var/lib/sublink-custom"]
EXPOSE 8080

# `/healthz` 在「仅动态码」模式下会被 HTTP 基本认证挡成 401，那也算活着；
# 429 表示限流生效但进程健康，同样放行。
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD node -e 'fetch("http://127.0.0.1:"+(process.env.PORT||8080)+"/healthz").then(r=>process.exit([200,401,429].includes(r.status)?0:1)).catch(()=>process.exit(1))'

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "dist/server.mjs"]
