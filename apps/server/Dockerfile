FROM node:24-slim@sha256:e0e989b967dacc279681ed81774b2ce9eeebbb0efb8e0c427573235bebf1eda1 AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

WORKDIR /repo

RUN corepack enable

# Workspace prepare scripts and dependency patches are needed during install.
COPY . .
RUN pnpm install --frozen-lockfile

ARG SOURCE_DATE_EPOCH=0
ARG REVISION=unknown
ARG VERSION=0.0.0

RUN SOURCE_DATE_EPOCH="$SOURCE_DATE_EPOCH" REVISION="$REVISION" VERSION="$VERSION" \
  node scripts/build-server-image.mjs --stage /image-rootfs

# The server runs on the Bun the root package.json pins as a devDependency
# ("bun": "runtime:<version>"); scripts/build-server-image.mjs refuses any other
# version or binary. The image's user `bun` is uid 1000, and its `node` falls back
# to Bun, so an older release's host can still start this image's exec tasks with
# `node dist/exec.js`.
FROM oven/bun:1.4.4-slim@sha256:13b43f8bb2c63f5d89c56205c4279b85620363296a00ada33ff7ad568f3688e7 AS runner

ARG VERSION=0.0.0
ARG REVISION=unknown
ARG SOURCE_DATE_EPOCH=0

LABEL org.opencontainers.image.source="https://github.com/allisonmahmood/patchy-cloud" \
  org.opencontainers.image.licenses="UNLICENSED" \
  org.opencontainers.image.version="$VERSION" \
  org.opencontainers.image.revision="$REVISION" \
  io.patchy.source-date-epoch="$SOURCE_DATE_EPOCH"

ENV NODE_ENV=production
ENV PORT=3000
ENV PATCHY_STORAGE_DIR=/data/patches

WORKDIR /app

COPY --from=builder /image-rootfs/app/ ./
COPY --from=builder --chown=bun:bun /image-rootfs/data/ /data/

VOLUME ["/data"]

USER bun

EXPOSE 3000

# Exec tasks override the command with ["bun", "dist/exec.js"]; one-off fleet
# operations, such as a deploy's promote, with ["bun", "dist/fleet.js", ...].
CMD ["bun", "dist/start.js"]
