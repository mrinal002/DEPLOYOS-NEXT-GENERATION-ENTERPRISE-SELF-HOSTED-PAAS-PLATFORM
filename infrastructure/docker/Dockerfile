# syntax=docker/dockerfile:1
# Build one image with: docker build -f infrastructure/docker/Dockerfile --target api|agent|dashboard .
FROM node:22.24.0-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.34.10
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --offline --frozen-lockfile
RUN pnpm turbo run build --filter=@deployos/api --filter=@deployos/agent --filter=@deployos/dashboard
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter @deployos/api deploy --config.inject-workspace-packages=true --prod --offline /out/api \
 && pnpm --filter @deployos/agent deploy --config.inject-workspace-packages=true --prod --offline /out/agent \
 && node /out/api/node_modules/@deployos/database/prisma-cli.cjs generate \
 && rm -rf /out/*/src

FROM node:22.24.0-bookworm-slim AS api
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/api ./
USER node
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=5s --start-period=40s --retries=6 CMD ["node", "-e", "fetch('http://127.0.0.1:4000/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]

FROM docker:29.10.2-cli AS docker-cli

# The agent controls Docker on its host, so it needs root and the socket. It never runs repository code itself.
FROM node:22.24.0-alpine AS agent
RUN apk add --no-cache git tar
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/agent ./
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=4 CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.HEALTH_PORT||4100)).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]

FROM nginxinc/nginx-unprivileged:1.31.7-alpine AS dashboard
COPY infrastructure/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/apps/dashboard/dist /usr/share/nginx/html
HEALTHCHECK --interval=15s --timeout=3s CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/favicon.svg"]
