# Build from the root of the repository: docker build --file docker/worker.Dockerfile .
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

# Debian's archive as it was at this moment. A version of a single package cannot be pinned, because Debian deletes it
# when the next one appears.
FROM node:22.23.4-trixie-slim@sha256:be1e2a3dc2c4fd68cdfadad2a696a280e0d2749098bee509230174d72fb768c6 AS system
ARG DEBIAN_SNAPSHOT=20261228T000000Z
RUN printf '%s\n' \
    "deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg check-valid-until=no] http://snapshot.debian.org/archive/debian/$DEBIAN_SNAPSHOT trixie main" \
    "deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg check-valid-until=no] http://snapshot.debian.org/archive/debian-security/$DEBIAN_SNAPSHOT trixie-security main" \
    > /etc/apt/sources.list \
  && rm --force /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install --yes --no-install-recommends openssh-client python3 sshpass \
  && rm --recursive --force /var/lib/apt/lists/*

FROM system AS ansible
RUN apt-get update && apt-get install --yes --no-install-recommends python3-venv
COPY bootstrap/requirements.txt ./
RUN python3 -m venv /opt/ansible \
  && /opt/ansible/bin/pip install --no-cache-dir --require-hashes --only-binary=:all: --requirement requirements.txt

FROM system
WORKDIR /app
# Ansible does not start without a folder it can write to, and Fleet's containers can only write to /tmp and /data.
ENV NODE_ENV=production \
    FLEET_DATA_DIRECTORY=/data \
    FLEET_LOCATION_DATABASE_ADDRESS=https://download.db-ip.com/free/dbip-city-lite-{month}.mmdb.gz \
    ANSIBLE_HOME=/tmp/ansible \
    PATH=/opt/ansible/bin:$PATH
RUN install --directory --owner=node --group=node --mode=0700 /data
COPY package.json ./
COPY drizzle ./drizzle
COPY --from=ansible /opt/ansible /opt/ansible
COPY --from=packages /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
VOLUME /data
CMD ["node", "dist/worker/main.js"]
