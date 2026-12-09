# syntax=docker/dockerfile:1
#
# Multi-stage image for Project-R-simulator (Next.js 16, App Router).
#
# WHY multi-stage: the native data layer (better-sqlite3, @duckdb/node-api) needs
# a C/C++ toolchain (python3/make/g++) to COMPILE at install time — but NOT to
# RUN, once the .node binaries exist. The previous single-stage image baked that
# ~250-300MB compiler into the image the box PULLS on every deploy. Here the
# toolchain lives ONLY in the `builder` stage; `runtime` copies the already-built
# node_modules + app onto a clean base, so the deploy image is that much smaller
# with byte-identical runtime behaviour.
#
# Still the FULL node_modules, NOT `output: standalone`, on purpose: standalone's
# file tracing drops the native modules (kept external via serverExternalPackages)
# and the runtime fs reads of lib/data/*.json. Both stages share the SAME base
# (node:24-trixie-slim), so the compiled native binaries copied across are
# ABI/arch-compatible — the one rule that makes copying node_modules safe.

# ---- Stage 1: builder — has the compiler; produces node_modules + .next -------
FROM node:24-trixie-slim AS builder

# Build toolchain for native modules, in case a prebuilt binary isn't published
# for this platform. openssl is Prisma's dependency.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/* \
  && npm i -g pnpm@12

ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

# Deps first for layer caching. pnpm-workspace.yaml carries the `allowBuilds`
# allowlist that lets better-sqlite3 / @duckdb/node-api / prisma run their
# native build scripts (pnpm 10+ blocks them otherwise).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# No browser in this image (2026-12-10). Chromium for the TradeFinder capture
# runs ONLY in the tf-worker systemd service on the host, which has its own
# Playwright and Chromium in /opt/tf-worker (deploy/tf-worker/README.md). The app
# never launches a browser (lib/tf-live/browser.ts only tracks the worker), so the
# ~680MB /ms-playwright copy plus Chromium's OS libraries were dead weight on
# every build and pull.

# Source + build. No secrets are needed at build time — lib/env.ts treats every
# var as optional, and the pages are client-rendered.
COPY . .
# NEXT_SKIP_BUILD_TYPECHECK: types are checked by CI's validate job (see
# next.config.ts), so the image build skips that duplicate ~30s step.
RUN pnpm prisma generate --config prisma/prisma.config.ts \
  && NEXT_SKIP_BUILD_TYPECHECK=1 pnpm build

# ---- Stage 2: runtime — no compiler; just runs the built app ------------------
FROM node:24-trixie-slim AS runtime

# Runtime needs ONLY openssl (Prisma query engine) + ca-certificates + pnpm (the
# start command below uses `pnpm prisma db push` / `pnpm exec next start`). The
# C/C++ toolchain is deliberately ABSENT — that absence IS the size saving.
#
# `apt-get upgrade` pulls Debian's security fixes that landed after the base tag
# was cut (Trivy 2026-12-09: libc6, openssl, libzstd1, libdbus all had fixed
# versions the image did not carry).
RUN apt-get update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/* \
  && npm i -g pnpm@12

ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production
WORKDIR /app

# npm is deleted: nothing at runtime calls it (pnpm, installed above, runs
# standalone), and the bundled npm carried tar@7.5.22 — 22 HIGH CVEs in Trivy
# 2026-12-09.
RUN rm -rf /root/.npm /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# The whole built working tree from the builder: node_modules (compiled .node
# binaries + the generated Prisma client), .next, source, and the package files.
# Same base OS/arch as the builder, so those native binaries load unchanged.
# LAST on purpose — it is the layer that changes every commit, so everything
# expensive above it stays cached.
COPY --from=builder /app ./

# CMD invokes this before every app boot. Fail the image build—not production
# startup—if a future .dockerignore change drops the required migration again.
RUN test -f /app/scripts/migrate-option-chain-table.ts

# Guarantee the mount point exists even if the volume is ever detached; the real
# persistent volume is mounted over this at start time.
RUN mkdir -p /app/data

EXPOSE 5001
# Start sequence (the volume is mounted at runtime, so all of this sees it):
#   1. One-time DB import hook — if project-r.db.import exists on the volume
#      swap it into place BEFORE anything opens the DB. Corruption-safe (nothing
#      holds the file yet), and harmless when the import file is absent. Clears
#      stale WAL/SHM so the new DB opens clean. Left in permanently so future
#      migrations can upload a fresh project-r.db.import and then redeploy.
#   2. `prisma db push` — ONLY when the DB file doesn't exist yet (fresh-volume
#      bootstrap). On an existing/migrated DB we skip it: the Prisma-modeled
#      tables are already there, and db push would try to DROP the app's
#      runtime-created raw-SQL tables (backtest_*, bhavcopy_*_expiry,
#      market_holidays, feature_toggles, …) to match the schema — destroying
#      real data. The app creates those raw tables itself at runtime
#      (CREATE TABLE IF NOT EXISTS).
#   3. Boot Next on the configured $PORT (5001 by default on AWS).
#   2b. One-time R-Factor V2 retirement (2026-08-11): copy the option-chain
#       evidence to its new table, drop the three rfactor_v2_* tables, and drop
#       the rFactorV2* columns off live_urgency_eod. Idempotent — a no-op on
#       every boot after the first, and on a fresh DB. Runs HERE because the
#       app's runtime CREATE TABLE only adds the new table; it cannot retire the
#       old ones, and `db push` must never be used for this (it would drop the
#       raw-SQL runtime tables not declared in schema.prisma).
#       Deliberately NON-FATAL: if it fails the app still serves correctly (the
#       new table is created at runtime; the old ones merely linger), and a
#       trading server must not refuse to boot over a cleanup step. It logs
#       loudly so a failure is visible rather than silent.
CMD ["sh", "-c", "if [ -f /app/data/project-r.db.import ]; then echo '[import] swapping migrated DB into place'; rm -f /app/data/project-r.db /app/data/project-r.db-wal /app/data/project-r.db-shm; mv /app/data/project-r.db.import /app/data/project-r.db; fi; if [ ! -f /app/data/project-r.db ]; then echo '[schema] fresh DB - running prisma db push'; pnpm prisma db push --config prisma/prisma.config.ts; else echo '[schema] existing DB - skipping db push'; fi; pnpm exec tsx scripts/migrate-option-chain-table.ts || echo '[migrate] option-chain migration FAILED - app continues, old rfactor_v2_* tables may remain'; pnpm exec next start -p ${PORT:-5001} -H 0.0.0.0"]
