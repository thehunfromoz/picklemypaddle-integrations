# syntax=docker/dockerfile:1.7
# Runs on the builder's own architecture: the production dependencies are plain JavaScript (no
# native modules; sharp is a development dependency and is pruned), so the same node_modules and
# dist serve amd64 and arm64 and the arm64 build doesn't run the TypeScript build under emulation
# (SCRUM-109).
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml* ./
RUN if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# SCRUM-121: the Markdown that `pnpm build` renders into dist/guides, which the admin serves.
COPY docs ./docs
RUN pnpm build && pnpm prune --prod

FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/thehunfromoz/picklemypaddle-integrations" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production
# The runtime needs only node: drop the bundled npm/corepack (unused, and the usual
# source of scanner findings).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn*
# SCRUM-66: paddle photos are processed by the libvips command-line tools. Alpine builds them for
# the baseline x86-64 CPU, so they run on home-server's older processor, where sharp's prebuilt
# binaries (which need x86-64-v2) crashed the service on 26 Oct 2026. sharp is a development
# dependency only and is never in this image.
# Take every Alpine security fix published since node:22-alpine was built (Trivy fails the image on
# each HIGH finding, e.g. busybox and OpenSSL on 3 Dec 2026, fixed in Alpine but not yet in the
# base). Alpine builds for the baseline CPU of each architecture, so this is safe on home-server too.
RUN apk upgrade --no-cache && apk add --no-cache vips-tools
ENV IMAGE_ENGINE=vips
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Processed paddle photos (SCRUM-66) go on a private named volume mounted here. Creating the folder
# owned by the service user means a new, empty volume starts out writable by it (and by no one else).
RUN mkdir -p /data/photos && chown node:node /data/photos && chmod 700 /data/photos
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:${PORT:-8080}/healthz || exit 1
CMD ["node", "dist/server.js"]
