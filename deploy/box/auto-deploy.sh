#!/usr/bin/env bash
# Box auto-deploy — pulls ghcr :latest (built on a `prod` push) and restarts the
# container as soon as a new image exists. Runs from root's cron (every minute on the box).
# Installed at /opt/projectr/auto-deploy.sh — this repo copy is the source of truth;
# copy it to the box by hand (see docs/aws-deployment/08-everyday-commands.md).
#
# POLICY (operator 2026-12-09): deploy IMMEDIATELY, including while a trade is open.
#   1. Open positions are only LOGGED (see step 1), never a reason to skip. Before
#      this date the script refused to restart with any position open/placing/
#      pending, which held a finished build back for hours on trading days.
#   2. A deploy happens only when the pulled :latest image differs from the image
#      the RUNNING CONTAINER uses.
# The position guard restarts with the app and re-checks open trades on its first
# tick (FastGuard, every 15s). Every decision is logged. The time between a push to
# `prod` and a deploy is GitHub's image build (~6-10 min) plus <=60s for this cron.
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

# 1. Open positions — LOGGED ONLY, no longer a gate (operator 2026-12-09: "make
# deployment immediate … even when trade is open"). The position guard restarts with
# the app and re-checks open trades on its first tick (FastGuard, every 15s), so a
# restart costs a few seconds of unattended stops, not a lost position. The count is
# still read (checkopen.js) so deploy.log shows what was open at each restart. A
# container that is down or unreadable no longer blocks a deploy either.
OPEN=$(sudo docker cp /opt/projectr/checkopen.js projectr:/tmp/checkopen.js >/dev/null 2>&1 \
  && sudo docker exec projectr node /tmp/checkopen.js 2>/dev/null || echo "unknown")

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
say "DEPLOY: container $RUNNING -> $LATEST ($LATEST_DIGEST) (open positions: $OPEN) (recreating container)"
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
