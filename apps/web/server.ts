import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const port = Number(process.env.PORT ?? 3000);
const apiBase = process.env.API_BASE_URL ?? "http://localhost:3001";

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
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

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(port, () => {
  console.log(`Web app listening on http://localhost:${port}`);
});
