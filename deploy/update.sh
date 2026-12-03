#!/usr/bin/env bash
# Deploy the latest main: pull, install, rebuild web, restart, verify.
set -euo pipefail
cd /opt/venpoint/app
git pull --ff-only
# Bash keeps running the copy it started with, so a pull that changed this
# script would run the OLD steps (with the NEW repo files). Restart once on
# the freshly pulled version.
if [ -z "${VENPOINT_UPDATE_REEXEC:-}" ]; then
  VENPOINT_UPDATE_REEXEC=1 exec bash deploy/update.sh "$@"
fi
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
# The game's room relay (WebSocket, behind Caddy at /games/mtg/ws).
(cd "$MTG_DIR" && npm ci --omit=dev --no-audit --no-fund)
if ! cmp -s deploy/mtg-relay.service /etc/systemd/system/mtg-relay.service; then
  install -m 644 deploy/mtg-relay.service /etc/systemd/system/mtg-relay.service
  systemctl daemon-reload
  systemctl enable mtg-relay
fi
systemctl restart mtg-relay

# Keep the edge config in sync with the repo template, so Caddy changes
# ship with normal deploys. The domain comes from the env file's
# VAPID_SUBJECT (written by setup.sh) — deterministic, unlike parsing the
# live Caddyfile — with the Caddyfile itself as fallback.
DOMAIN=$(grep -m1 '^VAPID_SUBJECT=' /etc/venpoint/venpoint.env 2>/dev/null | sed 's|.*https://||' || true)
[ -z "$DOMAIN" ] && DOMAIN=$(grep -m1 -oE '^[A-Za-z0-9][A-Za-z0-9.-]*\.[a-z]+' /etc/caddy/Caddyfile || true)
if [ -n "$DOMAIN" ]; then
  sed "s|__DOMAIN__|$DOMAIN|g" deploy/Caddyfile > /tmp/Caddyfile.rendered
  if ! cmp -s /tmp/Caddyfile.rendered /etc/caddy/Caddyfile; then
    cp /tmp/Caddyfile.rendered /etc/caddy/Caddyfile
    systemctl reload caddy
    echo "caddy config updated + reloaded (domain: $DOMAIN)"
  fi
  rm -f /tmp/Caddyfile.rendered
else
  echo "WARNING: could not determine the domain — /etc/caddy/Caddyfile NOT updated." >&2
fi

# One-time: installs that predate the audio block get the faster
# speaking-indicator tuning (see setup.sh). Restarting livekit drops any
# call that is live at that exact moment — once, on this update.
LK_YAML=/etc/venpoint/livekit.yaml
if [ -f "$LK_YAML" ] && ! grep -q '^audio:' "$LK_YAML"; then
  cat >> "$LK_YAML" <<'LKAUDIO'
audio:
  active_level: 40
  min_percentile: 40
  update_interval: 200
  smooth_intervals: 2
LKAUDIO
  systemctl restart livekit
  echo "livekit audio-level tuning added (faster speaking indicator)"
fi

systemctl restart venpoint
sleep 1
curl -fsS http://127.0.0.1:3001/health && echo " — healthy"
systemctl is-active --quiet mtg-relay && echo "mtg relay — running" || echo "WARNING: mtg-relay is not running (journalctl -u mtg-relay)" >&2
