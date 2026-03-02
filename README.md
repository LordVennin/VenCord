# VenCord Monorepo

## Quick start (Windows/Linux)

Run both API and Web dev services from the repository root.

### Windows (PowerShell or CMD)

```powershell
.\start-dev.bat
```

### Linux/macOS (bash)

```bash
chmod +x start-dev.sh && ./start-dev.sh
```

### Optional npm alias

You can also run:

```bash
npm run dev:all
```

## ZeroTier / remote host testing

Both startup scripts expose editable host and port variables at the top:

- `WEB_HOST` / `WEB_PORT`
- `API_HOST` / `API_PORT`

For ZeroTier testing, set hosts to the interface you want to bind to (for example your ZeroTier-assigned IP) or keep `0.0.0.0` to bind all interfaces.

Examples:

- `WEB_HOST=10.147.20.5`
- `API_HOST=10.147.20.5`

Then start services and access them remotely via:

- `http://<WEB_HOST>:<WEB_PORT>`
- `http://<API_HOST>:<API_PORT>`

### Cookie/security environment settings for remote testing

The web server cookie is configurable so local localhost development keeps working without HTTPS, while remote/ZeroTier tests can opt into stricter behavior.

- `COOKIE_SECURE=true` forces the session cookie to include `Secure` even if TLS is terminated upstream.
- `COOKIE_SAME_SITE` sets `SameSite` (`Strict` default, or `Lax` / `None`).
- `COOKIE_DOMAIN` optionally scopes the session cookie domain for shared hostnames/subdomains.
- `COOKIE_PATH` overrides cookie path (`/` by default).
- `SESSION_COOKIE_NAME` overrides the cookie name (`session_token` by default).
- `ENABLE_PREKEY_SESSIONS=true` (required for embedded/API-served web mode) enables the prekey session runtime flag injected into the embedded web app (`window.__APP_RUNTIME_ENV__.enablePrekeySessions` / `PREKEY_SESSION_FEATURE_FLAG`). The startup scripts now default this to `true` and pass it to both API and web processes unless overridden.
- `PREKEYS_ENABLED=true` enables API prekey endpoints (`/users/:username/prekey-bundle`, claim/upload paths). The startup scripts now default this to `true` and pass it to the API process unless overridden.
- Standalone/static web mode also supports fallback runtime overrides so `PREKEY_SESSION_FEATURE_FLAG` is never left as an unreplaced build token: `?prekeyFeatureFlag=true|false` (or `?enablePrekeySessions=true|false`) and `window.__APP_RUNTIME_ENV_BOOTSTRAP__ = { enablePrekeySessions: true|false }`.
- `WEB_HTTPS=true` (or `HTTPS=true`) can be set when the app is effectively running behind HTTPS so cookies are marked secure in forwarded/proxied setups.

Example hardened ZeroTier/remote config:

```bash
COOKIE_SECURE=true
COOKIE_SAME_SITE=Strict
WEB_HTTPS=true
```

## Firewall and CORS reminders

- Allow inbound firewall rules for the selected API/Web ports on the host machine.
- If clients are on another machine, ensure API CORS policy includes the remote web origin.
