FROM --platform=$BUILDPLATFORM ghcr.io/pnpm/pnpm:12.21.0 AS pnpm
FROM --platform=$BUILDPLATFORM node:26.13.1-bookworm-slim AS build
WORKDIR /workspace
ENV CI=true

COPY --from=pnpm /opt/pnpm/pnpm /usr/local/bin/pnpm

# Install dependencies from workspace manifests alone. Source edits then leave
# this layer cached, while lockfile or dependency changes still invalidate it.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/engine/package.json packages/engine/package.json
COPY packages/test-scenarios/package.json packages/test-scenarios/package.json
COPY packages/tooling-config/package.json packages/tooling-config/package.json
RUN --mount=type=cache,target=/root/.local/share/pnpm/store --mount=type=cache,target=/root/.cache/pnpm \
    pnpm install --frozen-lockfile --no-runtime --filter enoki --filter @enoki/api... --filter @enoki/web...

# Copy only the sources that build the center and its shared libraries.
COPY packages/tooling-config packages/tooling-config
COPY packages/core packages/core
COPY packages/db packages/db
COPY packages/engine packages/engine
COPY packages/test-scenarios packages/test-scenarios
COPY apps/api apps/api
COPY apps/web apps/web

RUN pnpm exec turbo run build --filter @enoki/api --filter @enoki/web
RUN --mount=type=cache,target=/root/.local/share/pnpm/store --mount=type=cache,target=/root/.cache/pnpm \
    pnpm --filter @enoki/api deploy --prod --prefer-offline --no-runtime /app

FROM node:26.13.1-bookworm-slim AS runtime
WORKDIR /app
COPY --from=build /app ./
COPY --from=build /workspace/apps/web/dist ./web

ENV NODE_ENV=production \
    ENOKI_DB_PATH=/data/enoki.db \
    ENOKI_WEB_ROOT=/app/web
RUN install -d -o node -g node -m 0700 /data
VOLUME ["/data"]
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --start-interval=250ms \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT ?? 3000) + '/api/health').then(r => { process.exitCode = r.ok ? 0 : 1 }, () => { process.exitCode = 1 })"]
STOPSIGNAL SIGTERM
CMD ["node", "dist/server.js"]
