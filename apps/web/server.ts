import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const port = Number(process.env.PORT ?? 3000);
const apiBase = process.env.API_BASE_URL ?? "http://localhost:3001";

const appRoutes = new Set(["/", "/register", "/login"]);

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url && appRoutes.has(new URL(req.url, `http://localhost:${port}`).pathname)) {
    const html = await readFile(new URL("./index.html", import.meta.url), "utf-8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    try {
      const response = await fetch(`${apiBase}/health`);
      const body = await response.text();
      res.writeHead(response.status, { "Content-Type": "application/json" });
      res.end(body);
    } catch {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error" }));
    }
    return;
  }

  if (req.method === "POST" && req.url === "/auth/register") {
    try {
      const requestBody = await new Promise<string>((resolve, reject) => {
        let body = "";

        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 1_000_000) {
            reject(new Error("request body too large"));
          }
        });

        req.on("end", () => resolve(body));
        req.on("error", reject);
      });

      const response = await fetch(`${apiBase}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: requestBody,
      });

      const body = await response.text();
      res.writeHead(response.status, { "Content-Type": "application/json" });
      res.end(body);
    } catch {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_error", message: "failed to contact auth service" }));
    }

    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(port, () => {
  console.log(`Web app listening on http://localhost:${port}`);
});
