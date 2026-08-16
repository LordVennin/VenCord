import { defineConfig } from "vite";

// All API calls go to /api/* and are proxied to the API server in dev, so the
// browser only ever talks to one origin and no hand-rolled proxy is needed.
export default defineConfig({
  server: {
    host: process.env.WEB_HOST ?? "127.0.0.1",
    port: Number(process.env.WEB_PORT ?? 3000),
    proxy: {
      "/api": {
        target: process.env.API_ORIGIN ?? "http://127.0.0.1:3001",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
