# Venpoint

End-to-end encrypted messaging built on the **Signal protocol** (X3DH + Double Ratchet) via
[`@privacyresearch/libsignal-protocol-typescript`](https://www.npmjs.com/package/@privacyresearch/libsignal-protocol-typescript).
The server is a dumb, zero-knowledge mailbox: it stores public key bundles and undelivered
ciphertext, and nothing else. All cryptography happens in the client.

> This is a ground-up rebuild. The previous hand-rolled protocol implementation (static-key
> "ratchet", custom session-ref matching, quarantine/recovery machinery) was removed in its
> entirety — see the git history for the archaeology.

## Layout

```
apps/api   Node HTTP API (no framework) + SQLite via node:sqlite
  src/index.ts          routes: auth, devices, prekey bundles, mailbox
  src/models/prekeys.ts bundle storage + atomic one-time-prekey claims
  src/models/mailbox.ts per-device mailbox (monotonic seq, delete-on-ack)
apps/web   Vite + TypeScript browser client (no framework)
  src/signal/store.ts   libsignal StorageType over IndexedDB
  src/signal/service.ts identity/prekey publishing, encrypt/decrypt
  src/main.ts           UI + inbound poll loop
tests/     full-stack E2E: real API + two real Signal clients
```

## Run it

```bash
npm install
npm run dev:api    # API on http://127.0.0.1:3001
npm run dev:web    # Web on http://127.0.0.1:3000 (proxies /api → API)
```

Open http://127.0.0.1:3000 in two browser profiles (or one normal + one private window),
register two users, and message them at each other.

Environment (all optional in dev):

| Variable        | Default                      | Purpose                          |
|-----------------|------------------------------|----------------------------------|
| `API_PORT`      | `3001`                       | API listen port                  |
| `API_HOST`      | `127.0.0.1`                  | API bind address                 |
| `WEB_PORT`      | `3000`                       | Vite dev server port             |
| `WEB_HOST`      | `127.0.0.1`                  | Vite bind address                |
| `API_ORIGIN`    | `http://127.0.0.1:3001`      | Proxy target for `/api`          |
| `JWT_SECRET`    | `dev-insecure-secret`        | Set a real one outside dev       |
| `DATABASE_PATH` | `apps/api/data/api.sqlite`   | Resolved relative to the api app, not cwd |
| `ADMIN_USERNAMES` | *(none)*                   | Comma-separated usernames who get the admin panel (list users, ban/unban, reset passwords) |
| `INVITE_CODE`   | *(none)*                     | When set, registration requires this code |
| `SESSION_TTL_SECONDS` | 7 days                 | Session lifetime; sessions slide, so only this much *idle* time logs you out |
| `TOKEN_REFRESH_AFTER_SECONDS` | 1 hour         | How old a token must be before a request refreshes it |
| `TRUST_PROXY`   | off                          | Set `1` behind a reverse proxy (Railway, Cloudflare) so rate limits see real client IPs |
| `RATE_LIMITS`   | on                           | Set `off` to disable all rate limiting (dev/test only) |
| `RATE_LIMIT_LOGIN_FAILURES` | 10 / 15 min      | Failed logins per (IP, username) before lockout |
| `RATE_LIMIT_REGISTRATIONS_PER_HOUR` | 30       | Registrations per IP per hour |
| `RATE_LIMIT_MESSAGES_PER_MINUTE` | 120         | Message sends per user per minute |
| `RATE_LIMIT_BLOBS_PER_MINUTE` | 30             | Attachment uploads per user per minute |
| `RATE_LIMIT_FRIEND_REQUESTS_PER_HOUR` | 20     | Friend requests per user per hour |
| `RATE_LIMIT_AVATAR_UPLOADS_PER_HOUR` | 10      | Avatar uploads per user per hour |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | *(none)* | Web Push keypair; push is disabled unless both are set |
| `VAPID_SUBJECT` | `mailto:admin@example.com`   | Contact URI sent to push services |

## Moderation & access control

- **Admins** are defined only by `ADMIN_USERNAMES` (e.g. `ADMIN_USERNAMES=yourname`);
  there is no way to grant admin through the API or UI. Admins get a 🛡 Admin panel in
  the sidebar to list users and ban/unban them. A banned account is rejected at login
  *and* on every API call with its existing token, and admins themselves can't be banned.
- **User lookup is exact-match only**: the "Add contact" box resolves a username only if
  typed exactly (case-insensitive), so the user base can't be enumerated by searching
  fragments.
- **`INVITE_CODE`** (optional) gates registration: when set, new accounts must supply the
  code (the register form shows an invite field — it's safe to share the code with the
  people you invite). Existing accounts are unaffected.
- **Forgotten passwords**: admins can hit "Reset PW" in the admin panel to get a one-off
  temporary password to hand to the user, who should then change it under ⚙ Settings.
  Password changes never touch E2E keys (those live in the browser), so conversations
  and safety numbers are unaffected.

## Mobile & notifications

The layout collapses to a single pane below 720px: the contact list, or the open
conversation with a back button in its header. Conversations sort by most recent
activity, unread counts show as badges (plus the tab title and, for an installed
PWA, the home-screen icon badge), and days are separated in long conversations.

Notifications go through a service worker (`apps/web/public/sw.js`) because mobile
browsers reject the page-level `Notification` constructor outright. The worker has
no fetch handler, so it never caches anything and a redeploy can't be served stale.

### Web Push

With `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` set, the server wakes devices
that have **no live connection** — backgrounded or fully closed — so a phone is
notified without the app being open. Generate a keypair once:

```bash
node -e "console.log(require('web-push').generateVAPIDKeys())"
```

Devices with an open stream are deliberately *not* pushed: they sync within
milliseconds and raise their own notification, so pushing them too would
double-notify.

The push payload contains **only the sender's username** — never message
content — and is encrypted to the subscription's own keys (RFC 8291), so the
push service can't read even that. The woken client syncs and decrypts locally
as usual. Push is a wake signal, not a delivery mechanism: the mailbox remains
the source of truth, so a dropped push delays a notification but never loses a
message.

Notifications coalesce per sender. A backlog draining at once — a device that
was offline, or a fresh login — raises one notification per person ("ginny — 3
new messages") rather than one per message.

Notifications are **content-free by default**: they say who sent something,
never what it says — matching pushes, which physically cannot contain content
(the service worker can't decrypt). Message previews are an opt-in, per-device
toggle under ⚙ Settings, so a lock screen or shared desktop shows nothing
unless that device's owner chose otherwise.

Remaining limits:

- **iOS only allows notifications for installed PWAs** (16.4+): Share → Add to
  Home Screen, then grant permission from the installed app. In a plain Safari
  tab, iOS shows nothing.
- Push delivery is best-effort and subject to OS battery optimization.

## Profiles

⚙ Settings has a Profile section: an avatar (picked images are center-cropped
and downscaled to a small square **in the browser** before upload, so a phone
photo becomes a few KB of WebP) and a status line (100 chars). Everyone renders
with an avatar either way — users without one get a colored initial derived
from their username.

Profiles are **plain server-side metadata, like display names**: visible to any
authenticated user, never encrypted, and deliberately outside the E2E boundary —
message content policy is unaffected. Profile changes propagate to friends'
open clients live, over the same event stream that delivers friend requests.
Avatar uploads are rate-limited (`RATE_LIMIT_AVATAR_UPLOADS_PER_HOUR`, default
10) and capped at 256 KB server-side.

## Friends — the consent layer

Messaging requires mutual consent: you search someone's **exact** username, send
a friend request, and nothing can happen until they accept. This is enforced on
the server, not hidden in the UI — for anyone who is neither your friend nor a
co-member of one of your groups, the server refuses to hand out your key
bundles, list your devices, or accept mail addressed to you. A stranger cannot
even construct a message to you, which is spam *prevention* rather than
filtering: nothing lands on your device, nothing pushes, nothing costs battery.

Requests appear in an inbox above the conversation list (accept / decline);
requests you sent show there too (cancel). If two people request each other,
the second request auto-accepts. Unfriending (DELETE /friends/:username) cuts
messaging off again immediately. Friend requests are rate-limited
(`RATE_LIMIT_FRIEND_REQUESTS_PER_HOUR`, default 20).

One deliberate wire-level exception: **co-members of a group** can exchange
prekey claims and session-heal pings even when not friends — the group's
encryption cannot bootstrap between them otherwise. The UI still only offers DM
conversations with friends.

> Deploying this on an existing server logs nobody out and deletes nothing, but
> existing conversation pairs must re-add each other (send + accept one request)
> before they can message again — the server has no record of who historically
> talked to whom, by design.

## Group chats

**👥 New group** in the sidebar creates a group by picking members from your
friends list (up to 16 members). Group messages are **exactly as end-to-end encrypted as DMs**: the
sender's client encrypts a separate copy for every member device through the
same pairwise Signal ratchets — the server never gains a decryption path. The
group id a recipient trusts travels *inside* the ratchet, so grouping is
authenticated by the sender; the server only stores the group's name and
member list (metadata the fan-out pattern would reveal to it anyway).

The **Members** button in a group header shows the roster, adds members, and
offers Leave. Anyone can leave; only the creator can remove others. Membership
follows a **vouch model**: creating a group draws from *your* friends, but any
member can add *their own* friends later — the adder vouches for the newcomer,
who needs no relationship with anyone else in the group (and gains no DM access
to them either). New members see messages sent *after* they joined — history
lives on members' devices, so there is nothing server-side to hand them.
Muting a group works like muting a DM (server-side, push never sent), and
group notifications are titled by the group with the sender in the body.

Verification stays pairwise: to verify group members, open your DM with each
one and compare safety numbers there.

## Muting & do-not-disturb

The 🔔 button in a conversation header mutes it; ⚙ Settings has a global
do-not-disturb with 1 hour / 8 hours / until-you-turn-it-off. Both are stored
**server-side**, which is the point: a muted conversation never sends a push, so
the device is not woken at all. Client-side suppression would still cost the
wake and the battery — and because Web Push is `userVisibleOnly`, a woken worker
that shows nothing eventually gets replaced by the browser's own "site updated
in the background" notification.

Muting silences the buzz, not the message: unread counts still accrue (the badge
just renders dimmed) and nothing is dropped. Timed mutes are swept once they
expire, so the state a client sees is always live.

## Devices

Each browser profile is its own device with its own Signal identity. **⚙ Settings**
in the sidebar lists your active devices with their last-used time, and lets you
rename them (the auto-generated name is derived from the user agent, e.g. "Chrome
on Android") or remove one. Removing a device revokes it, deletes its published
keys so nobody encrypts to it again, and drops any mail still queued for it; that
device is logged out on its next request rather than silently re-registering.

Active devices are capped at **5 per user** — registering a sixth retires the
least-recently-used one, which also keeps abandoned browser profiles from piling
up. Devices idle for 30+ days are retired automatically. You cannot remove the
device you are currently using; log out instead.

## Sessions & key hygiene

- Sessions **slide with activity**: tokens live 7 days, and any API call on a token older
  than an hour gets a fresh one automatically. Active users never see the login screen;
  7 idle days log you out.
- Each device's **signed prekey rotates weekly** (transparent to peers; identity keys and
  safety numbers never change). One-time prekeys are single-use and topped up
  automatically, as before.
- **Rate limits** are on by default: login failures, registrations, message sends, and
  attachment uploads (see the table above). Behind Railway/Cloudflare set `TRUST_PROXY=1`
  so per-IP limits apply to real client addresses instead of the proxy's.

## Remote testing (friends over a mesh VPN / LAN)

Browsers only expose WebCrypto — which libsignal requires — on **secure origins**.
`localhost` qualifies; `http://100.x.x.x:3000` does not. For remote testers, run the web
server with HTTPS and bind both servers to all interfaces:

```bash
API_HOST=0.0.0.0 npm run dev:api
WEB_HOST=0.0.0.0 WEB_HTTPS=true npm run dev:web
```

Testers then open `https://<your-mesh-ip>:3000` and accept the self-signed-certificate
warning once. Set a real `JWT_SECRET` when anyone but you can reach the API, and remember
the API port only needs to be reachable from the web server's machine (the Vite proxy is
the sole API client), so you can leave 3001 firewalled from everyone else.

Identity verification: open a chat and hit **Verify** — both sides should read the same
60-digit safety number (compare over a call or in person). If a contact's key changes, the
app blocks that conversation's inbound messages and refuses sends until you explicitly
accept the new identity; held messages are retried after acceptance.

Install as an app: the site ships a PWA manifest, so Chrome/Edge offer **Install** in the
address bar — testers get a windowed app with its own icon and storage profile. Click
**🔔 Enable notifications** in the sidebar to get desktop notifications for messages that
arrive while you're not looking at that chat (previews are rendered locally and never
leave the device).

### Cloudflare Tunnel (public HTTPS URL, no VPN needed)

A tunnel gives testers a real HTTPS URL with a trusted certificate — no mesh VPN, no
self-signed-cert warning, clean PWA install. Tunnel **only the web port**; the API stays
local behind the Vite proxy. Do **not** set `WEB_HTTPS=true` here — Cloudflare terminates
TLS at its edge and the tunnel encrypts the rest.

```bash
# terminal 1 + 2: run the app (web can stay bound to localhost)
npm run dev:api
WEB_ALLOWED_HOSTS=.trycloudflare.com npm run dev:web

# terminal 3: quick tunnel (no account; prints a random *.trycloudflare.com URL)
cloudflared tunnel --url http://localhost:3000
```

Some tunnels/networks refuse long-lived streaming responses entirely — the statusline then
shows **fallback delivery** (amber) instead of **live**. That mode is still near-instant:
the client long-polls, i.e. parks a request that the server answers the moment mail
arrives, so no proxy buffering can delay it. If cloudflared's log shows QUIC dial
timeouts, `--protocol http2` may also let the SSE stream itself connect.

For a stable URL, use a named tunnel with a domain on Cloudflare and set
`WEB_ALLOWED_HOSTS=chat.yourdomain.com` instead. `WEB_ALLOWED_HOSTS` is comma-separated;
a leading dot allows a whole suffix. Remember a tunnel is the public internet:
set a real `JWT_SECRET`, and consider Cloudflare Access if you want to gate who can even
reach the app (registration is otherwise open to anyone with the URL).

## Deploying (hosted server)

Production is a **single process**: build the web app once and the API serves it, with the
client calling same-origin `/api/*` — no Vite, no proxy, no tunnel required.

```bash
npm run prod        # builds apps/web/dist, then starts the API serving it on :3001
```

Or use the included `Dockerfile` (multi-stage: builds the web app, runs the API):

- **Railway / Fly.io** (easiest): point them at the repo — both auto-detect the Dockerfile.
  Attach a **persistent volume mounted at `/data`** (the SQLite database lives there;
  without a volume every redeploy wipes accounts and keys) and set `JWT_SECRET` to a long
  random value. The platform gives you HTTPS on its domain automatically.
- **Any VPS** (the production setup): `deploy/setup.sh` bootstraps a fresh Ubuntu 24.04
  box end to end — Node 22, Caddy with automatic HTTPS, a sandboxed systemd service,
  firewall, nightly backups, and server-side secret generation. See
  [`deploy/MIGRATION.md`](deploy/MIGRATION.md) for the full runbook. (The `Dockerfile`
  also works anywhere Docker does: `docker build -t venpoint . && docker run -d
  -p 127.0.0.1:3001:3001 -v venpoint-data:/data -e JWT_SECRET=… venpoint`.)

Requirements for any host: Node ≥ 22.5 (for `node:sqlite`) if running without Docker, a
persistent disk, and no idle spin-down (sleeping hosts kill the event stream and cold-start
every conversation). Serverless platforms don't fit this app.

## Desktop app

[`desktop/`](desktop/) holds a thin Electron shell around the hosted web app —
same server, same accounts. It exists chiefly for **screen sharing with system
audio**, which browsers cannot do everywhere (never on Firefox or Linux):
Windows gets OS loopback capture automatically, Linux captures the
PipeWire/Pulse monitor. It is deliberately not an npm workspace so server
builds and CI never download Electron; see its [README](desktop/README.md).

## Tests

```bash
npm test            # unit tests (auth, models)
npm run test:e2e    # spawns the API, runs two real Signal clients through
                    # register → publish keys → claim → encrypt → deliver → decrypt,
                    # including one-time-prekey exhaustion
npm run typecheck   # tsc across both workspaces
```

## How delivery works

- **Keys.** Each device generates a Signal identity + signed prekey + a pool of one-time
  prekeys client-side and publishes only the public halves (`PUT /devices/:id/keys`).
  Claims (`GET /users/:u/devices/:d/prekey-bundle`) pop a one-time prekey atomically inside a
  SQLite `BEGIN IMMEDIATE` transaction — a prekey can never be handed out twice, and an empty
  pool degrades to a bundle without one (X3DH still works, with weaker forward secrecy for
  the first message).
- **Messages.** Senders encrypt per recipient device and post ciphertext to `/messages`.
  Each recipient device fetches `GET /devices/:id/messages?afterSeq=N` — `seq` is a strictly
  monotonic integer, so the cursor cannot skip or duplicate — decrypts, then acks with
  `DELETE …?upToSeq=N`, which deletes the ciphertext server-side. Plaintext history exists
  only in the recipient's IndexedDB.
- **Real-time.** `GET /devices/:id/events` is a server-sent-events stream that pings a
  device when its mailbox gains messages; no message content travels over it. The client
  syncs on every ping and on every (re)connect, with a slow fallback poll as a safety net —
  so a dropped stream delays delivery but can never lose anything.
- **Attachments.** Files are encrypted client-side with a one-off AES-256-GCM key; the
  ciphertext goes to the `/blobs` store (opaque to the server) and the key + a ciphertext
  hash travel inside the ratchet-encrypted message, so recipients verify integrity before
  decrypting. Limits: 10 MB per file, 100 MB live storage per user, blobs expire after
  14 days (recipients keep downloaded copies in their local cache, so expiry only affects
  re-downloads). Images render inline; everything else gets a download button.
- **Sessions.** Entirely libsignal's problem. There is no server-side session state, no
  session-ref matching, no quarantine, no recovery machinery.

## Current limitations (deliberate MVP cuts)

- Identity trust is TOFU (trust-on-first-use); safety numbers let you verify out-of-band,
  and identity-key changes hard-block the conversation until explicitly accepted.
- No signed-prekey rotation schedule yet (one-time prekeys do replenish on login).
- Sending to your *own* other devices (multi-device self-sync) is not implemented; each
  device keeps its own history.
- Attachments are capped at 10 MB (single-shot in-memory encryption). Large files (game
  builds, mods) need chunked streaming crypto and object storage (e.g. R2) — planned.
- An undecryptable inbound message is recorded as a gap and skipped — by design; message
  keys are single-use and there is nothing to "recover".
