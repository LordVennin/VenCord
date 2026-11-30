#!/usr/bin/env bash
# Venpoint VPS bootstrap — Ubuntu 24.04, run as root. Idempotent: safe to
# re-run after a failure or to converge config; existing secrets in
# /etc/venpoint/venpoint.env are never regenerated.
set -euo pipefail

DOMAIN="${DOMAIN:-venpoint.fyi}"
REPO_URL="${REPO_URL:-https://github.com/LordVennin/VenCord.git}"
APP_DIR=/opt/venpoint/app
DATA_DIR=/var/lib/venpoint
ENV_FILE=/etc/venpoint/venpoint.env
BACKUP_DIR=/var/backups/venpoint

say() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }

[ "$(id -u)" = 0 ] || { echo "Run as root." >&2; exit 1; }

say "Base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git ufw sqlite3 unattended-upgrades >/dev/null

say "Node 22 (NodeSource)"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
node --version

say "Caddy (official repo)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi
caddy version

say "Service user + directories"
id venpoint >/dev/null 2>&1 || useradd --system --home-dir /opt/venpoint --shell /usr/sbin/nologin venpoint
mkdir -p "$APP_DIR" "$DATA_DIR" "$BACKUP_DIR" /etc/venpoint
chown venpoint:venpoint "$DATA_DIR"

say "Fetch application"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only
else
  if ! git ls-remote "$REPO_URL" >/dev/null 2>&1; then
    cat >&2 <<'MSG'
Cannot reach the repository. If it is private, create a read-only deploy key:
  ssh-keygen -t ed25519 -f /root/.ssh/venpoint_deploy -N '' -C venpoint-server
  cat /root/.ssh/venpoint_deploy.pub   # add at GitHub -> repo Settings -> Deploy keys
  echo 'Host github.com
    IdentityFile /root/.ssh/venpoint_deploy' >> /root/.ssh/config
then re-run with: REPO_URL=git@github.com:LordVennin/VenCord.git bash deploy/setup.sh
MSG
    exit 1
  fi
  git clone "$REPO_URL" "$APP_DIR"
fi

say "Install dependencies + build web app"
cd "$APP_DIR"
npm ci --no-audit --no-fund
npm run build --workspace web

say "Environment file"
if [ ! -f "$ENV_FILE" ]; then
  JWT_SECRET=$(openssl rand -hex 32)
  INVITE_CODE=$(openssl rand -hex 4)
  VAPID_JSON=$(node -e 'const k=require("web-push").generateVAPIDKeys();console.log(k.publicKey+" "+k.privateKey)')
  VAPID_PUBLIC=${VAPID_JSON%% *}
  VAPID_PRIVATE=${VAPID_JSON##* }
  cat > "$ENV_FILE" <<ENVEOF
NODE_ENV=production
API_HOST=127.0.0.1
PORT=3001
TRUST_PROXY=1
DATABASE_PATH=$DATA_DIR/api.sqlite
BLOB_DIR=$DATA_DIR/blobs
JWT_SECRET=$JWT_SECRET
# Registration gate — share this code with people you invite (change any time):
INVITE_CODE=$INVITE_CODE
# Comma-separated usernames that get admin rights. Register your account first,
# then put its username here and: systemctl restart venpoint
ADMIN_USERNAMES=
VAPID_PUBLIC_KEY=$VAPID_PUBLIC
VAPID_PRIVATE_KEY=$VAPID_PRIVATE
VAPID_SUBJECT=https://$DOMAIN
ENVEOF
  chmod 600 "$ENV_FILE"
  echo "Wrote $ENV_FILE (secrets generated on this machine only)."
else
  echo "$ENV_FILE exists — leaving it untouched."
fi

say "systemd service"
sed "s|__APP_DIR__|$APP_DIR|g" deploy/venpoint.service > /etc/systemd/system/venpoint.service
systemctl daemon-reload
systemctl enable --now venpoint
systemctl restart venpoint

say "MTG Draft Companion (static game + room relay)"
MTG_DIR=/opt/venpoint/games/mtg
if [ -d "$MTG_DIR/.git" ]; then
  git -C "$MTG_DIR" pull --ff-only
else
  mkdir -p /opt/venpoint/games
  git clone https://github.com/LordVennin/mtg-plugin-venpoint "$MTG_DIR"
fi
(cd "$MTG_DIR" && npm ci --omit=dev --no-audit --no-fund)
install -m 644 deploy/mtg-relay.service /etc/systemd/system/mtg-relay.service
systemctl daemon-reload
systemctl enable --now mtg-relay
systemctl restart mtg-relay

say "Caddy (HTTPS for $DOMAIN)"
sed "s|__DOMAIN__|$DOMAIN|g" deploy/Caddyfile > /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl reload caddy

say "LiveKit (voice calls)"
LIVEKIT_VERSION=1.9.11
if ! /usr/local/bin/livekit-server --version 2>/dev/null | grep -q "$LIVEKIT_VERSION"; then
  curl -fsSL -o /tmp/livekit.tar.gz \
    "https://github.com/livekit/livekit/releases/download/v${LIVEKIT_VERSION}/livekit_${LIVEKIT_VERSION}_linux_amd64.tar.gz"
  tar -xzf /tmp/livekit.tar.gz -C /usr/local/bin livekit-server
  rm -f /tmp/livekit.tar.gz
fi
/usr/local/bin/livekit-server --version

id livekit >/dev/null 2>&1 || useradd --system --shell /usr/sbin/nologin livekit

if [ ! -f /etc/venpoint/livekit.yaml ]; then
  LIVEKIT_KEY="lk_$(openssl rand -hex 8)"
  LIVEKIT_SECRET=$(openssl rand -hex 32)
  cat > /etc/venpoint/livekit.yaml <<LKEOF
# Signal/API port: loopback-only via firewall; Caddy proxies /livekit here.
port: 7880
rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 60000
  # Self-discover the address to advertise in ICE candidates. On Vultr the
  # public IP is directly on the interface, so this resolves to itself.
  use_external_ip: true
keys:
  $LIVEKIT_KEY: $LIVEKIT_SECRET
# Speaking-indicator responsiveness: level updates every 200ms smoothed
# over 2 intervals (defaults 400ms/2 lag the ring ~a second behind the
# voice), with a slightly more sensitive threshold for quiet mics.
audio:
  active_level: 40
  min_percentile: 40
  update_interval: 200
  smooth_intervals: 2
logging:
  level: info
LKEOF
  chown root:livekit /etc/venpoint/livekit.yaml
  chmod 640 /etc/venpoint/livekit.yaml
else
  LIVEKIT_KEY=$(awk '/^keys:/{getline; gsub(/[: ].*$/,""); gsub(/^ +/,""); print; exit}' /etc/venpoint/livekit.yaml)
  LIVEKIT_SECRET=$(awk '/^keys:/{getline; sub(/^[^:]*: */,""); print; exit}' /etc/venpoint/livekit.yaml)
  echo "/etc/venpoint/livekit.yaml exists — leaving it untouched."
fi

# The API mints call tokens with the same key pair; append to an env file
# created by an earlier run of this script if the vars are missing.
if ! grep -q '^LIVEKIT_API_KEY=' "$ENV_FILE"; then
  cat >> "$ENV_FILE" <<ENVEOF
LIVEKIT_API_KEY=$LIVEKIT_KEY
LIVEKIT_API_SECRET=$LIVEKIT_SECRET
LIVEKIT_WS_URL=wss://$DOMAIN/livekit
ENVEOF
  echo "Added LiveKit credentials to $ENV_FILE."
fi

# Presence queries (which rooms are live) go server-to-server on loopback.
if ! grep -q '^LIVEKIT_HTTP_URL=' "$ENV_FILE"; then
  echo 'LIVEKIT_HTTP_URL=http://127.0.0.1:7880' >> "$ENV_FILE"
fi

install -m 644 deploy/livekit.service /etc/systemd/system/livekit.service
systemctl daemon-reload
systemctl enable --now livekit
systemctl restart livekit venpoint

say "Firewall"
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null            # ACME + redirect to HTTPS
ufw allow 443/tcp >/dev/null           # app
ufw allow 443/udp >/dev/null           # HTTP/3
ufw allow 7881/tcp >/dev/null          # LiveKit (voice batch; nothing listens yet)
ufw allow 50000:60000/udp >/dev/null   # LiveKit media (voice batch)
ufw --force enable >/dev/null
ufw status | sed 's/^/  /'

say "Daily backups (03:17 UTC, 14-day retention)"
install -m 755 deploy/backup.sh /usr/local/bin/venpoint-backup
echo '17 3 * * * root /usr/local/bin/venpoint-backup' > /etc/cron.d/venpoint-backup

say "Automatic security updates"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'APTEOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APTEOF

say "SSH hardening"
if [ -s /root/.ssh/authorized_keys ]; then
  cat > /etc/ssh/sshd_config.d/60-venpoint.conf <<'SSHEOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
SSHEOF
  systemctl reload ssh
  echo "Password SSH login disabled (key-only from now on)."
else
  echo "WARNING: no key in /root/.ssh/authorized_keys — leaving password auth ON." >&2
  echo "Add your key (ssh-copy-id), then re-run this script." >&2
fi

say "Health check"
sleep 1
curl -fsS http://127.0.0.1:3001/health && echo
systemctl --no-pager --lines=0 status venpoint | head -3

say "Done"
echo "App:          https://$DOMAIN  (may take ~1 min for the TLS certificate on first run)"
echo "Invite code:  $(grep ^INVITE_CODE= "$ENV_FILE" | cut -d= -f2)"
echo "Next:         register your account, then set ADMIN_USERNAMES in $ENV_FILE"
echo "              and: systemctl restart venpoint"
