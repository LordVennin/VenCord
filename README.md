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

## Firewall and CORS reminders

- Allow inbound firewall rules for the selected API/Web ports on the host machine.
- If clients are on another machine, ensure API CORS policy includes the remote web origin.
