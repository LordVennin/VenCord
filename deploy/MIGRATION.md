# Venpoint VPS deployment & Railway cutover

One-time runbook for moving from Railway to the Vultr box at `venpoint.fyi`.

## 0. Prerequisites (already done if you followed along)

- DNS at Porkbun: `A @ -> <server IP>` and `A www -> <server IP>` (parked
  records deleted).
- SSH key access to the server confirmed (`ssh root@<ip>` with no password
  prompt).

## 1. First deploy

```bash
ssh root@<server-ip>
git clone https://github.com/LordVennin/VenCord.git /opt/venpoint/app
bash /opt/venpoint/app/deploy/setup.sh
```

The script is idempotent — if anything fails (or you change DNS later),
fix the cause and re-run it. It installs Node 22 and Caddy, creates the
`venpoint` service user, builds the web app, generates `JWT_SECRET` /
VAPID keys / an `INVITE_CODE` **on the server** (they exist nowhere
else), configures HTTPS, firewall, nightly backups, unattended security
updates, and — once an SSH key is present — disables password login.

If the repo is private, the script prints deploy-key instructions and
exits; follow them and re-run.

## 2. Verify

- `https://venpoint.fyi` loads (first TLS issuance can take ~a minute;
  `journalctl -u caddy -f` shows progress).
- Register an account using the invite code the script printed
  (`grep INVITE_CODE /etc/venpoint/venpoint.env` to see it again).
- Put your username in `ADMIN_USERNAMES=` in `/etc/venpoint/venpoint.env`,
  then `systemctl restart venpoint`.
- Send yourself a message from two browsers; check push notifications.

## 3. Cutover (fresh start — deliberate)

The domain change moves everyone to a new browser origin, so client-side
state (Signal sessions, history, push subscriptions) cannot follow from
the Railway origin no matter what the server does. Rather than migrating
the server database for a handful of testers, start clean:

1. Tell testers the new URL + invite code; everyone re-registers,
   re-friends, re-groups (minutes of effort at current scale).
2. Phone users: remove the old installed PWA, install the new one from
   `venpoint.fyi`, re-allow notifications.
3. Once everyone has moved, **delete the Railway service** so a stale
   copy isn't left running with open registration.

## 4. GitHub repo rename (optional, any time)

GitHub → repo Settings → rename `VenCord` → `venpoint`. Old clone URLs
redirect, so the server's `git pull` keeps working; update the remote at
your leisure: `git -C /opt/venpoint/app remote set-url origin https://github.com/LordVennin/venpoint.git`.

## Adding voice calls to an existing server

`setup.sh` is idempotent — voice arrived after the first deploy, so just:

```bash
cd /opt/venpoint/app && git pull --ff-only
bash deploy/setup.sh
```

This installs the pinned LiveKit build, generates its API key/secret into
`/etc/venpoint/livekit.yaml` (and appends them to `venpoint.env`), starts the
`livekit` service, and routes `wss://<domain>/livekit` through Caddy. The
firewall ports (7881/tcp, 50000-60000/udp) were already open from the first
run. Verify with `systemctl status livekit` and a test call between two
browsers.

## Day-2 operations

| Task | Command (as root) |
|---|---|
| Ship the latest main | `bash /opt/venpoint/app/deploy/update.sh` |
| Logs (live) | `journalctl -u venpoint -f` (app) / `journalctl -u livekit -f` (calls) |
| Restart app | `systemctl restart venpoint` |
| Change invite code | edit `/etc/venpoint/venpoint.env`, restart |
| Backups | nightly 03:17 UTC → `/var/backups/venpoint` (14-day retention) |
| Restore a backup | stop app; `gunzip -c api-<stamp>.sqlite.gz > /var/lib/venpoint/api.sqlite`; fix ownership `chown venpoint:venpoint`; start app |
| Disk/memory check | `df -h /` and `free -m` |
| Security self-audit | `bash /opt/venpoint/app/deploy/audit.sh` |

Secrets live only in `/etc/venpoint/venpoint.env` (mode 600). Never commit
that file or paste its contents anywhere.
