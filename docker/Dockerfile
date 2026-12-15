# Multi-stage build for production efficiency and security
# Using slim (Debian-based) instead of Alpine for better ARM64 compatibility
# Exact official Node 24.22.1 multi-platform image; exact age exception: #2452 (6481615082).
# Apply supported Trixie fixes to every target, including the migration builder.
FROM node@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS node-base
RUN apt-get update && apt-get install -y --no-install-recommends \
    apt=3.0.4 \
    libapt-pkg7.0=3.0.4 \
    libc-bin=2.41-12+deb13u5 \
    libc6=2.41-12+deb13u5 \
    libssl3t64=3.5.10-1~deb13u1 \
    openssl-provider-legacy=3.5.10-1~deb13u1 \
    openssl=3.5.10-1~deb13u1 \
    perl-base=5.40.1-6+deb13u1 \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

FROM node-base AS builder

# Install build dependencies for better cross-platform compatibility
# These are especially important for ARM64 builds
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Deterministic build-only leaf fixes; preserve npm core and npm/npx callers.
COPY docker/global-npm-security-patches.json docker/global-npm-vendor-patches.json scripts/ci/prepare-global-npm.mjs scripts/ci/stage-global-npm-vendor-patches.mjs scripts/ci/check-global-npm-cache.cjs scripts/ci/smoke-global-npm.mjs /tmp/npm-tooling/
RUN node /tmp/npm-tooling/prepare-global-npm.mjs \
    && node --test /tmp/npm-tooling/check-global-npm-cache.cjs \
    && node /tmp/npm-tooling/smoke-global-npm.mjs \
    && rm -rf /tmp/npm-tooling

# Copy package files and local workspace packages
COPY package*.json ./
COPY tsconfig.json ./
COPY drizzle.config.ts ./
COPY packages/ ./packages/

# Install dependencies (includes local @dollhousemcp/safety package)
# Retry transient npm registry failures that occasionally show up in CI builders.
RUN npm ci --ignore-scripts \
    --fetch-retries=5 \
    --fetch-retry-factor=2 \
    --fetch-retry-mintimeout=20000 \
    --fetch-retry-maxtimeout=120000

# Copy source code
COPY src/ ./src/
COPY data/personas/ ./data/personas/
COPY data/skills/ ./data/skills/
COPY data/templates/ ./data/templates/
COPY scripts/ ./scripts/
COPY oauth-state-coordinator.mjs oauth-state-coordinator.d.mts ./

# Build the application
RUN npm run build

# npm can materialize workspace build tools even with --omit=dev. Prepare the
# complete runtime dependency tree before copying it into any final image layer.
# Keep the complete builder target unchanged for CI/migrations.
FROM node-base AS runtime-dependencies
WORKDIR /app

# Deterministic build-only leaf fixes; preserve npm core and npm/npx callers.
COPY docker/global-npm-security-patches.json docker/global-npm-vendor-patches.json scripts/ci/prepare-global-npm.mjs scripts/ci/stage-global-npm-vendor-patches.mjs scripts/ci/check-global-npm-cache.cjs scripts/ci/smoke-global-npm.mjs /tmp/npm-tooling/
RUN node /tmp/npm-tooling/prepare-global-npm.mjs \
    && node --test /tmp/npm-tooling/check-global-npm-cache.cjs \
    && node /tmp/npm-tooling/smoke-global-npm.mjs \
    && rm -rf /tmp/npm-tooling
COPY package*.json ./
COPY --from=builder /app/packages ./packages
COPY scripts/ci/prepare-safety-runtime.mjs /tmp/prepare-safety-runtime.mjs
RUN npm ci --omit=dev --ignore-scripts \
    --fetch-retries=5 \
    --fetch-retry-factor=2 \
    --fetch-retry-mintimeout=20000 \
    --fetch-retry-maxtimeout=120000 \
    && node /tmp/prepare-safety-runtime.mjs \
    && npm cache clean --force

# Production stage with security hardening
# Using slim (Debian-based) instead of Alpine for better ARM64 compatibility
# Prepare owned runtime assets in the full builder environment. The final
# image uses no package manager or shell.
FROM node-base AS runtime-assets
WORKDIR /app
COPY package*.json ./
COPY --from=runtime-dependencies /app/node_modules ./node_modules
COPY --from=runtime-dependencies /app/packages ./packages
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/data/HASHES.json ./data/HASHES.json
COPY --from=builder /app/data/personas ./data/personas
COPY --from=builder /app/data/skills ./data/skills
COPY --from=builder /app/data/templates ./data/templates
COPY --from=builder /app/oauth-state-coordinator.mjs ./oauth-state-coordinator.mjs
COPY oauth-helper.mjs ./oauth-helper.mjs
COPY scripts/permission-hook-profile.mjs scripts/permission-hook-diagnostics.mjs scripts/recoverable-file-write-lock.mjs ./scripts/
RUN rm -rf ./dist/test ./dist/__tests__ ./dist/**/*.test.js ./dist/**/*.spec.js \
    && mkdir -p /app/tmp /app/logs /app/.memory-upgrade-control /home/dollhouse \
    && chmod -R 750 /app \
    && chmod 700 /app/tmp /app/logs /app/.memory-upgrade-control /home/dollhouse \
    && chown -R 1001:1001 /app /home/dollhouse \
    && printf 'root:x:0:0:root:/root:/sbin/nologin\ndollhouse:x:1001:1001:Dollhouse:/home/dollhouse:/sbin/nologin\n' > /tmp/runtime-passwd \
    && printf 'root:x:0:\ndollhouse:x:1001:\n' > /tmp/runtime-group

# Stage the exact signed-index security package and its complete payload.
# The final image receives neither APT nor package-management executables.
FROM node-base AS runtime-security
USER 0:0
RUN mkdir -m 0700 /root/zlib-runtime && mkdir -m 0700 /root/zlib-runtime/download
WORKDIR /root/zlib-runtime/download
RUN apt-get update && apt-get download 'zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1' \
    && set -- zlib1g_*.deb && test "$#" -eq 1 && test -f "$1" \
    && mv "$1" zlib.deb
COPY scripts/ci/stage-zlib-runtime.mjs /root/zlib-runtime/stage-zlib-runtime.mjs
RUN node /root/zlib-runtime/stage-zlib-runtime.mjs

# Distroless Node 24 Debian 13; immutable multi-platform index. Its age and
# signature/source qualification remain release gates, not implied by this pin.
FROM gcr.io/distroless/nodejs24-debian13@sha256:b8cec4b2f2126ff7bd034ec9ac207ffb3272667dfdc48376e3b035d3270549ba AS production
COPY --from=runtime-security /root/zlib-runtime/overlay/ /
COPY --from=runtime-assets --chown=1001:1001 /app /app
COPY --from=runtime-security --chown=1001:1001 --chmod=0640 /root/zlib-runtime/receipt.json /app/.zlib-runtime-receipt.json
COPY --from=runtime-assets --chown=1001:1001 /home/dollhouse /home/dollhouse
COPY --from=runtime-assets /tmp/runtime-passwd /etc/passwd
COPY --from=runtime-assets /tmp/runtime-group /etc/group
# COPY may materialize destination directories with default modes. Normalize
# only the six fixed directories using Node, with no shell or package manager.
USER 0:0
RUN ["/nodejs/bin/node", "-e", "const fs=require('node:fs'); for (const [p,m] of [['/app',0o750],['/app/dist',0o750],['/app/tmp',0o700],['/app/logs',0o700],['/app/.memory-upgrade-control',0o700],['/home/dollhouse',0o700]]) { const s=fs.lstatSync(p); if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('Unsafe runtime directory: '+p); fs.chownSync(p,1001,1001); fs.chmodSync(p,m); const v=fs.lstatSync(p); if (!v.isDirectory() || v.uid!==1001 || v.gid!==1001 || (v.mode&0o777)!==m) throw new Error('Runtime directory verification failed: '+p); }"]
WORKDIR /app
USER 1001:1001
# Clear the base entrypoint so the existing node command and overrides work.
ENTRYPOINT []
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://localhost:'+(process.env.DOLLHOUSE_HTTP_PORT||3000)+'/healthz').then(r=>r.ok?process.exit(0):process.exit(1)).catch(()=>process.exit(1))"]

# Add security labels for container metadata
LABEL org.dollhousemcp.memory-upgrade-drain="v2"
LABEL security.non-root="true" \
      security.no-new-privileges="true" \
      security.read-only-root="true"

# Set environment variables with security considerations
ENV NODE_ENV=production \
    PERSONAS_DIR=/app/data/personas \
    NODE_OPTIONS="--max-old-space-size=256" \
    DOLLHOUSE_DISABLE_UPDATES=true \
    DOLLHOUSE_SECURITY_MODE=strict \
    DOLLHOUSE_PORTFOLIO_DIR=/app/tmp/portfolio \
    DOLLHOUSE_CACHE_DIR=/app/tmp/cache \
    HOME=/home/dollhouse \
    PATH="/app/node_modules/.bin:/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Default command with explicit platform handling
CMD ["node", "--trace-warnings", "dist/index.js"]

# Dedicated non-server image: only SQL and Drizzle's journal are added.
FROM production AS migration
COPY --chown=1001:1001 src/database/migrations/*.sql /app/src/database/migrations/
COPY --chown=1001:1001 src/database/migrations/meta/_journal.json /app/src/database/migrations/meta/_journal.json
HEALTHCHECK NONE
CMD ["node", "dist/cli/migrate-database.js"]

# Keep a plain `docker build` selecting the server, not the maintenance image.
FROM production AS default-production
