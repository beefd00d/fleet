# Build from the root of the repository: docker build --file docker/web.Dockerfile .
FROM node:22.23.4-trixie-slim@sha256:be1e2a3dc2c4fd68cdfadad2a696a280e0d2749098bee509230174d72fb768c6 AS base
WORKDIR /app
RUN corepack enable
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM base AS packages
RUN pnpm install --frozen-lockfile --prod

FROM node:22.23.4-trixie-slim@sha256:be1e2a3dc2c4fd68cdfadad2a696a280e0d2749098bee509230174d72fb768c6
WORKDIR /app
ENV NODE_ENV=production \
    FLEET_DATA_DIRECTORY=/data \
    FLEET_HOST=0.0.0.0 \
    FLEET_PORT=8080 \
    FLEET_TRUSTED_PROXIES=gateway
# A new volume takes over the owner of this folder.
RUN install --directory --owner=node --group=node --mode=0700 /data
COPY package.json ./
COPY drizzle ./drizzle
COPY data ./data
COPY --from=packages /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=1s \
  CMD ["node", "--eval", "fetch(`http://127.0.0.1:${process.env.FLEET_PORT}/healthz`).then(({ ok }) => process.exit(ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/web/main.js"]
