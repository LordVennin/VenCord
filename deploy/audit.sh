#!/usr/bin/env bash
# Venpoint self-audit: verifies the security posture that tends to rot.
# Run as root on the server, any time: bash /opt/venpoint/app/deploy/audit.sh
# Exits 0 with all checks listed as PASS/WARN/FAIL; FAILs deserve action.
set -u

ENV_FILE=/etc/venpoint/venpoint.env
PASS=0; WARN=0; FAIL=0

ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
warn() { printf '  \033[33mWARN\033[0m %s\n' "$1"; WARN=$((WARN+1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

echo "== Network exposure =="
# Everything listening on a public interface must be on the expected list:
# sshd (22), caddy (80/443 tcp+udp), livekit rtc (7881 tcp, media udp).
UNEXPECTED=$(ss -Hlntup 2>/dev/null | awk '{print $1" "$5" "$7}' \
  | grep -vE '127\.0\.0\.1|\[::1\]' \
  | grep -vE ':22 |:80 |:443 |:7881 |:(5[0-9]{4}|60000) ' \
  | grep -vE 'systemd-resolve|chronyd' || true)
if [ -z "$UNEXPECTED" ]; then
  ok "only expected ports are listening publicly (22, 80, 443, 7881, media UDP)"
else
  bad "unexpected public listeners:"; echo "$UNEXPECTED" | sed 's/^/       /'
fi

command -v ufw >/dev/null && ufw status | grep -q "Status: active" \
  && ok "ufw firewall active" || bad "ufw is not active"

echo "== SSH =="
if sshd -T 2>/dev/null | grep -qi "^passwordauthentication no"; then
  ok "password login disabled (keys only)"
else
  bad "password SSH login is still enabled — re-run setup.sh after installing a key"
fi
sshd -T 2>/dev/null | grep -qiE "^permitrootlogin (prohibit-password|no)" \
  && ok "root login is key-only" || warn "PermitRootLogin should be prohibit-password"

echo "== Secrets =="
if [ -f "$ENV_FILE" ]; then
  PERMS=$(stat -c %a "$ENV_FILE")
  [ "$PERMS" = "600" ] && ok "venpoint.env is mode 600" || bad "venpoint.env is mode $PERMS (want 600)"
  grep -q '^JWT_SECRET=dev-insecure-secret' "$ENV_FILE" \
    && bad "JWT_SECRET is the dev default" || ok "JWT_SECRET is a real secret"
  INVITE=$(grep '^INVITE_CODE=' "$ENV_FILE" | cut -d= -f2)
  [ -n "$INVITE" ] && ok "registration is invite-gated" || warn "INVITE_CODE empty — anyone can register"
  ADMINS=$(grep '^ADMIN_USERNAMES=' "$ENV_FILE" | cut -d= -f2)
  [ -n "$ADMINS" ] && ok "admin account(s) configured: $ADMINS" || warn "ADMIN_USERNAMES empty — no one can ban abusers"
else
  bad "$ENV_FILE missing"
fi
[ -f /etc/venpoint/livekit.yaml ] && {
  LKPERMS=$(stat -c %a /etc/venpoint/livekit.yaml)
  [ "$LKPERMS" = "640" ] && ok "livekit.yaml is mode 640" || warn "livekit.yaml is mode $LKPERMS (want 640)"
}

echo "== Services =="
for svc in venpoint livekit caddy; do
  if systemctl is-active --quiet "$svc"; then
    RUNAS=$(systemctl show -p User --value "$svc")
    [ "$RUNAS" != "root" ] && [ -n "$RUNAS" ] \
      && ok "$svc running as '$RUNAS'" \
      || { [ "$svc" = caddy ] && ok "caddy running (drops privileges itself)" || bad "$svc runs as root"; }
  else
    bad "$svc is not running"
  fi
done

echo "== Application =="
HEALTH=$(curl -fsS --max-time 5 http://127.0.0.1:3001/health 2>/dev/null)
[ "$HEALTH" = '{"ok":true}' ] && ok "API healthy" || bad "API health check failed"
REG=$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:3001/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"audit_probe_x","displayName":"x","password":"audit-probe-pass"}')
if [ -n "${INVITE:-}" ]; then
  [ "$REG" = "403" ] && ok "registration without invite code is rejected" \
    || bad "registration gate not enforcing (got HTTP $REG)"
fi
grep -q '^RATE_LIMITS=off' "$ENV_FILE" 2>/dev/null \
  && warn "rate limits are DISABLED in production" || ok "rate limits enabled"

echo "== Updates & backups =="
[ -f /etc/apt/apt.conf.d/20auto-upgrades ] && ok "unattended security updates on" || warn "unattended-upgrades not configured"
LATEST_BACKUP=$(ls -t /var/backups/venpoint/api-*.sqlite.gz 2>/dev/null | head -1)
if [ -n "$LATEST_BACKUP" ]; then
  AGE_H=$(( ($(date +%s) - $(stat -c %Y "$LATEST_BACKUP")) / 3600 ))
  [ "$AGE_H" -lt 48 ] && ok "latest backup is ${AGE_H}h old" || warn "latest backup is ${AGE_H}h old (expect <48h)"
else
  warn "no local backups found yet (first cron run is 03:17 UTC)"
fi

echo
printf '%d passed, %d warnings, %d failed\n' "$PASS" "$WARN" "$FAIL"
[ "$FAIL" -eq 0 ] || echo "Address FAILs above; WARNs are judgement calls."
