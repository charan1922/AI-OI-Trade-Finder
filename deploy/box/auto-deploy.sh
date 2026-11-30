#!/usr/bin/env bash
# Box auto-deploy — pulls ghcr :latest (built on a `prod` push) and restarts the
# container ONLY when it is safe. Runs from root's cron (every minute on the box).
# Installed at /opt/projectr/auto-deploy.sh — this repo copy is the source of truth;
# copy it to the box by hand (see docs/aws-deployment/08-everyday-commands.md).
#
# SAFETY (a deploy restarts the app — must never interrupt an OPEN trade):
#   1. Never while any auto-trade position is open/placing/pending  ← the ONE
#      hard line (restarting mid-trade could break live stop/exit management).
#   2. Only when the pulled :latest image differs from the image the RUNNING
#      CONTAINER uses.
# NOTE: deploys ARE allowed during market hours — the position guard is the real
# safety line, not the clock. With no trade on, a restart only risks missing one
# 5-min scan cycle (self-heals next tick). Every decision is logged.
#
# 2026-11-30 fix: step 2 used to compare the :latest TAG's digest before and after
# `docker pull`. Once the tag had been pulled without recreating the container (a
# manual pull, or a run interrupted between pull and recreate), "before" already
# equalled "after", so every later run logged "no-op: already on latest" while the
# container kept running the OLD image — forever. It now compares the running
# container's image ID with the pulled tag's image ID.

set -euo pipefail
IMAGE="ghcr.io/charan1922/project-r-simulator:latest"
LOG=/opt/projectr/deploy.log
say() { echo "$(TZ=Asia/Kolkata date '+%Y-%m-%d %H:%M:%S IST') | $*" >> "$LOG"; }

# 1. Open-position guard (the hard line) — read the app DB directly (read-only).
# The check lives in /opt/projectr/checkopen.js (copied into the container each
# run) — inline `node -e` broke on nested shell quoting and made every run skip.
OPEN=$(sudo docker cp /opt/projectr/checkopen.js projectr:/tmp/checkopen.js >/dev/null 2>&1 \
  && sudo docker exec projectr node /tmp/checkopen.js 2>/dev/null || echo "ERR")
if [ "$OPEN" = "ERR" ]; then
  say "skip: could not read open-position count (container down?) — not deploying"
  exit 0
fi
if [ "$OPEN" != "0" ]; then
  say "skip: $OPEN position(s) open/placing/pending — not restarting"
  exit 0
fi

# 2. Is the pulled :latest a different image from the one the container RUNS?
RUNNING=$(sudo docker inspect --format '{{.Image}}' projectr 2>/dev/null || echo none)
sudo docker pull "$IMAGE" >/dev/null 2>&1 || { say "skip: pull failed (registry unreachable)"; exit 0; }
LATEST=$(sudo docker image inspect --format '{{.Id}}' "$IMAGE" 2>/dev/null || echo none)
LATEST_DIGEST=$(sudo docker image inspect --format '{{index .RepoDigests 0}}' "$IMAGE" 2>/dev/null | sed 's/.*@//' || echo none)
if [ "$RUNNING" = "$LATEST" ]; then
  say "no-op: container already runs latest ($LATEST_DIGEST)"
  exit 0
fi

# 3. Deploy.
say "DEPLOY: container $RUNNING -> $LATEST ($LATEST_DIGEST) (recreating container)"
sudo docker stop projectr >/dev/null 2>&1 || true
sudo docker rm projectr   >/dev/null 2>&1 || true
sudo docker run -d --name projectr \
  --restart unless-stopped \
  --env-file /opt/projectr/.env \
  -v /opt/projectr/data:/app/data \
  -p 5001:5001 \
  "$IMAGE" >/dev/null
sleep 12
CODE=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:5001/login || echo 000)
say "DEPLOY done: login HTTP $CODE"
sudo docker image prune -f >/dev/null 2>&1 || true
