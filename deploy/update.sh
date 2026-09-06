#!/usr/bin/env bash
# Deploy the latest main: pull, install, rebuild web, restart, verify.
set -euo pipefail
cd /opt/venpoint/app
git pull --ff-only
npm ci --no-audit --no-fund
npm run build --workspace web

# Built-in games live in their own repos; clone on first run, pull after.
MTG_DIR=/opt/venpoint/games/mtg
if [ -d "$MTG_DIR/.git" ]; then
  git -C "$MTG_DIR" pull --ff-only
else
  mkdir -p /opt/venpoint/games
  git clone https://github.com/LordVennin/mtg-plugin-venpoint "$MTG_DIR"
fi

# Keep the edge config in sync with the repo template (domain preserved
# from the live file), so Caddy changes ship with normal deploys.
DOMAIN=$(grep -m1 -oE '^[A-Za-z0-9.-]+\.[a-z]+' /etc/caddy/Caddyfile || true)
if [ -n "$DOMAIN" ]; then
  sed "s/__DOMAIN__/$DOMAIN/g" deploy/Caddyfile > /tmp/Caddyfile.rendered
  if ! cmp -s /tmp/Caddyfile.rendered /etc/caddy/Caddyfile; then
    cp /tmp/Caddyfile.rendered /etc/caddy/Caddyfile
    systemctl reload caddy
    echo "caddy config updated + reloaded"
  fi
  rm -f /tmp/Caddyfile.rendered
fi

systemctl restart venpoint
sleep 1
curl -fsS http://127.0.0.1:3001/health && echo " — healthy"
