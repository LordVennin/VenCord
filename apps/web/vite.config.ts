import { defineConfig, type PluginOption } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";

// WebCrypto (which libsignal needs) only exists on secure origins: localhost
// is fine, but remote testers hitting a LAN/mesh IP over plain http get no
// crypto.subtle. WEB_HTTPS=true serves a self-signed cert so remote browsers
// become a secure origin after a one-time certificate warning.
const useHttps = (process.env.WEB_HTTPS ?? "").toLowerCase() === "true";

// Vite rejects requests with unrecognized Host headers (DNS-rebinding
// protection), which blocks access through a tunnel or reverse proxy.
// WEB_ALLOWED_HOSTS is a comma-separated list; a leading dot allows a whole
// suffix (e.g. ".trycloudflare.com" for Cloudflare quick tunnels).
const allowedHosts = (process.env.WEB_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean);

// All API calls go to /api/* and are proxied to the API server in dev, so the
// browser only ever talks to one origin and no hand-rolled proxy is needed.
export default defineConfig({
  plugins: useHttps ? [basicSsl() as PluginOption] : [],
  server: {
    host: process.env.WEB_HOST ?? "127.0.0.1",
    port: Number(process.env.WEB_PORT ?? 3000),
    ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
    proxy: {
      "/api": {
        target: process.env.API_ORIGIN ?? "http://127.0.0.1:3001",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
