#!/usr/bin/env bash
# Deploy the latest main: pull, install, rebuild web, restart, verify.
set -euo pipefail
cd /opt/venpoint/app
git pull --ff-only
npm ci --no-audit --no-fund
npm run build --workspace web
systemctl restart venpoint
sleep 1
curl -fsS http://127.0.0.1:3001/health && echo " — healthy"
