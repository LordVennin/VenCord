#!/usr/bin/env bash

set -euo pipefail

# =========================
# Editable config variables
# =========================
WEB_HOST="${WEB_HOST:-0.0.0.0}"
WEB_PORT="${WEB_PORT:-3000}"
API_HOST="${API_HOST:-0.0.0.0}"
API_PORT="${API_PORT:-3001}"
ENABLE_PREKEY_SESSIONS="${ENABLE_PREKEY_SESSIONS:-true}"
PREKEYS_ENABLED="${PREKEYS_ENABLED:-true}"

API_HOST="$(echo "$API_HOST" | xargs)"
WEB_HOST="$(echo "$WEB_HOST" | xargs)"

log() {
  printf '[start-dev] %s\n' "$1"
}

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    log "Error: '$1' is not installed or not available in PATH."
    log "Install Node.js (includes npm) from https://nodejs.org/ and run this script again."
    exit 1
  fi
}

cleanup() {
  log 'Caught interrupt signal. Stopping services...'

  if [[ -n "${API_PID:-}" ]] && kill -0 "$API_PID" >/dev/null 2>&1; then
    kill "$API_PID" >/dev/null 2>&1 || true
  fi

  if [[ -n "${WEB_PID:-}" ]] && kill -0 "$WEB_PID" >/dev/null 2>&1; then
    kill "$WEB_PID" >/dev/null 2>&1 || true
  fi

  wait || true
  log 'All services stopped.'
}

trap cleanup INT TERM

require_command node
require_command npm

if [[ ! -d node_modules ]]; then
  log 'Dependencies missing (node_modules not found). Running npm install...'
  npm install
else
  log 'Dependencies already installed. Skipping npm install.'
fi

log "Web URL: http://${WEB_HOST}:${WEB_PORT}"
log "API URL: http://${API_HOST}:${API_PORT}"
log "WEB_HOST delimiter check: [${WEB_HOST}]"
log "API_HOST delimiter check: [${API_HOST}]"
log "ENABLE_PREKEY_SESSIONS: [${ENABLE_PREKEY_SESSIONS}]"
log "PREKEYS_ENABLED: [${PREKEYS_ENABLED}]"

API_HOST="$API_HOST" API_PORT="$API_PORT" ENABLE_PREKEY_SESSIONS="$ENABLE_PREKEY_SESSIONS" PREKEYS_ENABLED="$PREKEYS_ENABLED" npm run start:api &
API_PID=$!

WEB_HOST="$WEB_HOST" WEB_PORT="$WEB_PORT" ENABLE_PREKEY_SESSIONS="$ENABLE_PREKEY_SESSIONS" npm run start:web &
WEB_PID=$!

log 'Both services started. Press Ctrl+C to stop.'
wait
