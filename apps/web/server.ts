import { createServer, type IncomingMessage } from "node:http";
import { readFile } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";

const rawHost = (process.env.WEB_HOST ?? process.env.HOST ?? "0.0.0.0").trim();
const host = rawHost || "0.0.0.0";
const port = Number((process.env.WEB_PORT ?? process.env.PORT ?? "3000").trim());
const apiBase = process.env.API_BASE_URL ?? "http://localhost:3001";

type CookieSameSite = "Strict" | "Lax" | "None";

type SessionCookieConfig = {
  name: string;
  path: string;
  sameSite: CookieSameSite;
  domain?: string;
  secure: boolean;
};

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) {
    return false;
  }

  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function getCookieSameSite(value: string | undefined): CookieSameSite {
  if (!value) {
    return "Strict";
  }

  const normalized = value.trim().toLowerCase();

  if (normalized === "lax") {
    return "Lax";
  }

  if (normalized === "none") {
    return "None";
  }

  return "Strict";
}

function getSessionCookieConfig(isHttpsRequest: boolean): SessionCookieConfig {
  const forceSecure = isTruthyEnv(process.env.COOKIE_SECURE);

  return {
    name: process.env.SESSION_COOKIE_NAME?.trim() || "session_token",
    path: process.env.COOKIE_PATH?.trim() || "/",
    sameSite: getCookieSameSite(process.env.COOKIE_SAME_SITE),
    domain: process.env.COOKIE_DOMAIN?.trim() || undefined,
    secure: forceSecure || isHttpsRequest,
  };
}

const publicAppRoutes = new Set(["/", "/register", "/login"]);
const guardedAppRoutes = new Set(["/app", "/device-setup"]);
const appRoutes = new Set([...publicAppRoutes, ...guardedAppRoutes]);

type SessionPayload = {
  sub: string;
  username: string;
  displayName: string;
  exp: number;
};

function getJwtSecret(): string {
  return process.env.JWT_SECRET ?? "dev-insecure-secret";
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) {
    return {};
  }

  return cookieHeader.split(";").reduce<Record<string, string>>((cookies, part) => {
    const [name, ...valueParts] = part.trim().split("=");
    if (!name || valueParts.length === 0) {
      return cookies;
    }

    cookies[name] = decodeURIComponent(valueParts.join("="));
    return cookies;
  }, {});
}

function getSessionCookieName(): string {
  return process.env.SESSION_COOKIE_NAME?.trim() || "session_token";
}

function getSessionToken(req: IncomingMessage): string {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[getSessionCookieName()] ?? "";
}

function respondUnauthorized(res: import("node:http").ServerResponse): void {
  res.writeHead(401, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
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
}

function safeEqualStrings(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);

  if (aBuffer.length !== bBuffer.length) {
    return false;
  }

  return timingSafeEqual(aBuffer, bBuffer);
}

function readSessionFromToken(token: string): SessionPayload | null {
  const [encodedHeader, encodedPayload, signature] = token.split(".");

  if (!encodedHeader || !encodedPayload || !signature) {
    return null;
  }

  const unsignedToken = `${encodedHeader}.${encodedPayload}`;
  const expectedSignature = createHmac("sha256", getJwtSecret()).update(unsignedToken).digest("base64url");

  if (!safeEqualStrings(signature, expectedSignature)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as SessionPayload;

    if (
      typeof payload.sub !== "string" ||
      typeof payload.username !== "string" ||
      typeof payload.displayName !== "string" ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }

    if (payload.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

function buildSessionCookie(accessToken: string, expiresIn: number, isHttpsRequest: boolean): string {
  const config = getSessionCookieConfig(isHttpsRequest);
  const maxAge = Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : 3600;

  const cookieParts = [
    `${config.name}=${encodeURIComponent(accessToken)}`,
    "HttpOnly",
    `SameSite=${config.sameSite}`,
    `Path=${config.path}`,
    `Max-Age=${maxAge}`,
  ];

  if (config.domain) {
    cookieParts.push(`Domain=${config.domain}`);
  }

  if (config.secure) {
    cookieParts.push("Secure");
  }

  return cookieParts.join("; ");
}

function isHttpsRequest(req: IncomingMessage): boolean {
  const forwardedProto = req.headers["x-forwarded-proto"];
  const protocol = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;

  if (typeof protocol === "string" && protocol.toLowerCase().includes("https")) {
    return true;
  }

  return isTruthyEnv(process.env.WEB_HTTPS) || isTruthyEnv(process.env.HTTPS);
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url && appRoutes.has(new URL(req.url, `http://localhost:${port}`).pathname)) {
    const pathname = new URL(req.url, `http://localhost:${port}`).pathname;

    if (guardedAppRoutes.has(pathname)) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[getSessionCookieName()] ?? "";
      const session = token ? readSessionFromToken(token) : null;

      if (!session) {
        res.writeHead(302, { Location: `/login?next=${encodeURIComponent(pathname)}` });
        res.end();
        return;
      }
    }

    const htmlTemplate = await readFile(new URL("./index.html", import.meta.url), "utf-8");
    const html = htmlTemplate
      .replace("__NODE_ENV__", String(process.env.NODE_ENV ?? "production"))
      .replace("__SHOW_PRIVATE_KEY_DEBUG__", String(process.env.VITE_SHOW_PRIVATE_KEY_DEBUG ?? "false"))
      .replace("__ENABLE_PREKEY_SESSIONS__", String(process.env.ENABLE_PREKEY_SESSIONS ?? "false"))
      .replace("__ENABLE_PREKEY_SESSIONS_BOOTSTRAP__", String(process.env.ENABLE_PREKEY_SESSIONS ?? "false"));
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

  if (req.method === "POST" && req.url === "/auth/login") {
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

      const response = await fetch(`${apiBase}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: requestBody,
      });

      const payload = await response.json().catch(() => null);

      if (!response.ok || !payload || typeof payload !== "object") {
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload ?? { error: "login_failed", message: "login failed" }));
        return;
      }

      const accessToken = "accessToken" in payload && typeof payload.accessToken === "string" ? payload.accessToken : "";
      const expiresIn = "expiresIn" in payload && typeof payload.expiresIn === "number" ? payload.expiresIn : 3600;
      const user = "user" in payload ? payload.user : null;

      if (!accessToken) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", message: "failed to establish session" }));
        return;
      }

      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": buildSessionCookie(accessToken, expiresIn, isHttpsRequest(req)),
      });
      res.end(JSON.stringify({ user }));
    } catch {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_error", message: "failed to contact auth service" }));
    }

    return;
  }

  if (req.method === "GET" && req.url === "/auth/me") {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.session_token;

    if (!token) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
      return;
    }

    const session = readSessionFromToken(token);

    if (!session) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        user: {
          id: session.sub,
          username: session.username,
          displayName: session.displayName,
        },
      })
    );
    return;
  }

  if (req.method === "POST" && req.url === "/devices/register") {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.session_token;

    if (!token) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
      return;
    }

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

      const response = await fetch(`${apiBase}/devices/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: requestBody,
      });

      const body = await response.text();
      res.writeHead(response.status, { "Content-Type": "application/json" });
      res.end(body);
    } catch {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_error", message: "failed to register device" }));
    }

    return;
  }


  if (req.method === "GET" && req.url && new URL(req.url, `http://localhost:${port}`).pathname === "/devices/current") {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.session_token;

    if (!token) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
      return;
    }

    try {
      const incomingDeviceIdHeader = req.headers["x-device-id"];
      const deviceId =
        typeof incomingDeviceIdHeader === "string"
          ? incomingDeviceIdHeader.trim()
          : Array.isArray(incomingDeviceIdHeader)
            ? (incomingDeviceIdHeader[0] ?? "").trim()
            : "";
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
      };

      if (deviceId) {
        headers["x-device-id"] = deviceId;
      }

      const response = await fetch(`${apiBase}${req.url}`, {
        headers,
      });

      const body = await response.text();
      res.writeHead(response.status, { "Content-Type": "application/json" });
      res.end(body);
    } catch {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_error", message: "failed to check device status" }));
    }

    return;
  }

  if (req.method === "GET" && req.url && new URL(req.url, `http://localhost:${port}`).pathname === "/devices/mine") {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies.session_token;

    if (!token) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
      return;
    }

    try {
      const incomingDeviceIdHeader = req.headers["x-device-id"];
      const deviceId =
        typeof incomingDeviceIdHeader === "string"
          ? incomingDeviceIdHeader.trim()
          : Array.isArray(incomingDeviceIdHeader)
            ? (incomingDeviceIdHeader[0] ?? "").trim()
            : "";
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
      };

      if (deviceId) {
        headers["x-device-id"] = deviceId;
      }

      const response = await fetch(`${apiBase}${req.url}`, {
        headers,
      });

      const body = await response.text();
      res.writeHead(response.status, { "Content-Type": "application/json" });
      res.end(body);
    } catch {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_error", message: "failed to load devices" }));
    }

    return;
  }


  if (req.method === "GET" && req.url) {
    const pathname = new URL(req.url, `http://localhost:${port}`).pathname;

    if (pathname === "/users" || pathname === "/users/search" || pathname === "/conversations/summaries") {
      const token = getSessionToken(req);

      if (!token) {
        respondUnauthorized(res);
        return;
      }

      try {
        const response = await fetch(`${apiBase}${req.url}`, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        const body = await response.text();
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "upstream_error",
            message: pathname === "/conversations/summaries" ? "failed to load conversation summaries" : "failed to search users",
          })
        );
      }

      return;
    }
  }

  if (req.method === "GET" && req.url) {
    const userDeviceKeysMatch = new URL(req.url, `http://localhost:${port}`).pathname.match(/^\/users\/([^/]+)\/devices\/keys$/);

    if (userDeviceKeysMatch) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies.session_token;

      if (!token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
        return;
      }

      try {
        const response = await fetch(`${apiBase}${req.url}`, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        const body = await response.text();
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", message: "failed to load device keys" }));
      }

      return;
    }
  }


  if ((req.method === "PATCH" || req.method === "DELETE") && req.url) {
    const devicePathMatch = new URL(req.url, `http://localhost:${port}`).pathname.match(/^\/devices\/([^/]+)$/);

    if (devicePathMatch) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies.session_token;

      if (!token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
        return;
      }

      try {
        const requestBody =
          req.method === "PATCH"
            ? await new Promise<string>((resolve, reject) => {
                let body = "";

                req.on("data", (chunk) => {
                  body += chunk;
                  if (body.length > 1_000_000) {
                    reject(new Error("request body too large"));
                  }
                });

                req.on("end", () => resolve(body));
                req.on("error", reject);
              })
            : undefined;

        const response = await fetch(`${apiBase}${req.url}`, {
          method: req.method,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: requestBody,
        });

        const body = await response.text();
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", message: "failed to update device" }));
      }

      return;
    }
  }

  if (req.method === "POST" && req.url) {
    const deviceRevokeMatch = new URL(req.url, `http://localhost:${port}`).pathname.match(/^\/devices\/([^/]+)\/revoke$/);

    if (deviceRevokeMatch) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies.session_token;

      if (!token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
        return;
      }

      try {
        const response = await fetch(`${apiBase}${req.url}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        const body = await response.text();
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", message: "failed to revoke device" }));
      }

      return;
    }
  }


  if (req.method === "POST" && req.url) {
    const deviceKeysMatch = new URL(req.url, `http://localhost:${port}`).pathname.match(/^\/devices\/([^/]+)\/keys$/);

    if (deviceKeysMatch) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies.session_token;

      if (!token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
        return;
      }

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

        const response = await fetch(`${apiBase}${req.url}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: requestBody,
        });

        const body = await response.text();
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", message: "failed to save device key" }));
      }

      return;
    }
  }

  if ((req.method === "GET" || req.method === "POST") && req.url) {
    const pathname = new URL(req.url, `http://localhost:${port}`).pathname;
    const devicePrekeysMatch = req.method === "POST" ? pathname.match(/^\/devices\/([^/]+)\/prekeys$/) : null;
    const prekeyBundleMatch = req.method === "GET" ? pathname.match(/^\/users\/([^/]+)\/prekey-bundle$/) : null;
    const claimOneTimePrekeyMatch =
      req.method === "POST" ? pathname.match(/^\/users\/([^/]+)\/one-time-prekey\/claim$/) : null;

    if (devicePrekeysMatch || prekeyBundleMatch || claimOneTimePrekeyMatch) {
      const token = getSessionToken(req);

      if (!token) {
        respondUnauthorized(res);
        return;
      }

      try {
        const requestBody = req.method === "POST" ? await readRequestBody(req) : undefined;
        const incomingDeviceIdHeader = req.headers["x-device-id"];
        const deviceId =
          typeof incomingDeviceIdHeader === "string"
            ? incomingDeviceIdHeader.trim()
            : Array.isArray(incomingDeviceIdHeader)
              ? (incomingDeviceIdHeader[0] ?? "").trim()
              : "";
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
        };

        if (req.method === "POST") {
          headers["Content-Type"] = "application/json";
        }

        if (deviceId) {
          headers["x-device-id"] = deviceId;
        }

        const response = await fetch(`${apiBase}${req.url}`, {
          method: req.method,
          headers,
          body: requestBody,
        });

        const body = await response.text();
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", message: "failed to proxy prekey request" }));
      }

      return;
    }
  }


  if ((req.method === "GET" || req.method === "POST") && req.url) {
    const conversationActionMatch = new URL(req.url, `http://localhost:${port}`).pathname.match(
      /^\/conversations\/([^/]+)\/(handshake|messages)$/
    );

    if (conversationActionMatch) {
      const token = getSessionToken(req);

      if (!token) {
        respondUnauthorized(res);
        return;
      }

      try {
        const requestBody = req.method === "POST" ? await readRequestBody(req) : undefined;
        const incomingDeviceIdHeader = req.headers["x-device-id"];
        const deviceId =
          typeof incomingDeviceIdHeader === "string"
            ? incomingDeviceIdHeader.trim()
            : Array.isArray(incomingDeviceIdHeader)
              ? (incomingDeviceIdHeader[0] ?? "").trim()
              : "";
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        };

        if (deviceId) {
          headers["x-device-id"] = deviceId;
        }

        const response = await fetch(`${apiBase}${req.url}`, {
          method: req.method,
          headers,
          body: requestBody,
        });

        const body = await response.text();
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", message: "failed to proxy conversation request" }));
      }

      return;
    }
  }

  if (req.method === "GET" && req.url) {
    const deviceInboxMatch = new URL(req.url, `http://localhost:${port}`).pathname.match(/^\/devices\/([^/]+)\/inbox$/);

    if (deviceInboxMatch) {
      const token = getSessionToken(req);

      if (!token) {
        respondUnauthorized(res);
        return;
      }

      try {
        const incomingDeviceIdHeader = req.headers["x-device-id"];
        const deviceId =
          typeof incomingDeviceIdHeader === "string"
            ? incomingDeviceIdHeader.trim()
            : Array.isArray(incomingDeviceIdHeader)
              ? (incomingDeviceIdHeader[0] ?? "").trim()
              : "";
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
        };

        if (deviceId) {
          headers["x-device-id"] = deviceId;
        }

        const response = await fetch(`${apiBase}${req.url}`, {
          headers,
        });

        const body = await response.text();
        res.writeHead(response.status, { "Content-Type": "application/json" });
        res.end(body);
      } catch {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_error", message: "failed to load device inbox" }));
      }

      return;
    }
  }



  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(port, host, () => {
  console.log(`Web app listening on http://${host}:${port} (host="${host}")`);
});
