# yuan-claw Agent 沙箱镜像：云上 Agent 平台的每用户容器运行时。
# 构建（在 yuan-claw 仓库根目录）：
#   docker build -f docker/sandbox.Dockerfile -t yc-agent-sandbox:latest .
# 运行由 yuan-claw-cloud 编排器负责（挂载、硬化、网络策略都在编排层），
# 手动冒烟：
#   docker run --rm -p 13000:3000 -e YUAN_CLAW_WEB_HOST=0.0.0.0 \
#     -v /tmp/yc-smoke-state:/home/agent/.yuan-claw yc-agent-sandbox:latest
#   （state 目录里需先放好含 MODEL_API_KEY 的 settings.json）

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --registry=https://registry.npmmirror.com
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm run build:web:ui

FROM node:24-slim
# skill 脚本与文件分析常用的运行时/CLI；不装 sudo，容器内非 root 无提权路径
# apt 换阿里云源（兼容 bookworm 的 sources.list 与 trixie 的 deb822 格式）
RUN set -eu; \
    for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
        if [ -f "$f" ]; then \
            sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' "$f"; \
        fi; \
    done; \
    apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 python3-pip git ca-certificates curl \
        poppler-utils qpdf pandoc \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -u 10001 agent
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --registry=https://registry.npmmirror.com && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/web-dist ./web-dist
USER agent
ENV NODE_ENV=production \
    YUAN_CLAW_WEB_HOST=0.0.0.0 \
    PORT=3000
EXPOSE 3000
CMD ["node", "dist/web/server.js"]