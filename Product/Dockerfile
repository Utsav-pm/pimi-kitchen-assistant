FROM node:24.21.0-bookworm-slim@sha256:51b1100cc2a83d370c6a60952e3f2989c8a43159d0e38586e090f3b3326efefd AS runtime-base
USER root
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg openssl \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    && printf '%s\n' 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main' > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends postgresql-client-18 \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v2.26.0/cloud-sql-proxy.linux.amd64 -o /usr/local/bin/cloud-sql-proxy \
    && printf '%s\n' 'a38fe97690a27490e60a7945a8a178186ff9464abb81fe2bc652a3f773443387  /usr/local/bin/cloud-sql-proxy' | sha256sum -c - \
    && chmod 755 /usr/local/bin/cloud-sql-proxy
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
ENV NODE_ENV=production KITCHEN_DATA_DIR=/tmp/pimi PIMI_RUNTIME=worker PORT=8080 PIMI_INTERNAL_PORT=8443 PIMI_POSTGRES_BIN=/usr/lib/postgresql/18/bin
USER node

FROM runtime-base AS runtime
COPY src ./src
COPY migrations ./migrations
EXPOSE 8080 8443
CMD ["node", "src/cloud-entry.ts"]

FROM runtime-base AS test
USER root
ARG DEBIAN_FRONTEND=noninteractive
ARG UCF_FORCE_CONFFOLD=1
RUN install -d /etc/postgresql-common \
    && printf '%s\n' 'create_main_cluster = false' > /etc/postgresql-common/createcluster.conf \
    && printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d && chmod 755 /usr/sbin/policy-rc.d \
    && apt-get update && apt-get install -y --no-install-recommends postgresql-18 \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=development PIMI_RUNTIME=""
RUN npm ci --include=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
COPY test ./test
COPY tsconfig.json ./
COPY scripts/container-tests.ts scripts/internal-certificates.ts scripts/acceptance-budget.ts ./scripts/
COPY scripts/release-ledger.ts scripts/pimi-copies.ts scripts/git-release.ts scripts/fresh-household.ts scripts/sender-switch.ts ./scripts/
USER node
CMD ["node", "scripts/container-tests.ts"]
