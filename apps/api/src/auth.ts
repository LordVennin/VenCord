import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

type TokenPayload = {
  sub: string;
  username: string;
  displayName: string;
  iat: number;
  exp: number;
};

export type AuthenticatedSession = {
  userId: string;
  username: string;
  displayName: string;
  issuedAt: number;
  expiresAt: number;
};

// Sessions slide: tokens live 7 days, and any authenticated request on a
// token older than the refresh threshold gets a fresh one (X-Refreshed-Token
// header). Active users therefore never re-login; only 7 idle days log out.
const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

function getSessionTtlSeconds(): number {
  const configured = Number(process.env.SESSION_TTL_SECONDS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_SESSION_TTL_SECONDS;
}

function getJwtSecret(): string {
  return process.env.JWT_SECRET ?? "dev-insecure-secret";
}

function encodeBase64Url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

function decodeBase64Url(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

function sign(unsignedToken: string): string {
  return createHmac("sha256", getJwtSecret()).update(unsignedToken).digest("base64url");
}

function safeEqualStrings(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);

  if (aBuffer.length !== bBuffer.length) {
    return false;
  }

  return timingSafeEqual(aBuffer, bBuffer);
}

export function createSessionToken(
  user: { id: string; username: string; displayName: string },
  nowSeconds = Math.floor(Date.now() / 1000),
  ttlSeconds = getSessionTtlSeconds()
): { accessToken: string; expiresIn: number } {
  const header = { alg: "HS256", typ: "JWT" };
  const payload: TokenPayload = {
    sub: user.id,
    username: user.username,
    displayName: user.displayName,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };

  const encodedHeader = encodeBase64Url(JSON.stringify(header));
  const encodedPayload = encodeBase64Url(JSON.stringify(payload));
  const unsignedToken = `${encodedHeader}.${encodedPayload}`;
  const signature = sign(unsignedToken);

  return {
    accessToken: `${unsignedToken}.${signature}`,
    expiresIn: ttlSeconds,
  };
}

export function verifySessionToken(token: string, nowSeconds = Math.floor(Date.now() / 1000)): AuthenticatedSession | null {
  const [encodedHeader, encodedPayload, signature] = token.split(".");

  if (!encodedHeader || !encodedPayload || !signature) {
    return null;
  }

  const unsignedToken = `${encodedHeader}.${encodedPayload}`;

  if (!safeEqualStrings(signature, sign(unsignedToken))) {
    return null;
  }

  try {
    const payload = JSON.parse(decodeBase64Url(encodedPayload)) as TokenPayload;

    if (
      typeof payload.sub !== "string" ||
      typeof payload.username !== "string" ||
      typeof payload.displayName !== "string" ||
      typeof payload.iat !== "number" ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }

    if (payload.exp <= nowSeconds) {
      return null;
    }

    return {
      userId: payload.sub,
      username: payload.username,
      displayName: payload.displayName,
      issuedAt: payload.iat,
      expiresAt: payload.exp,
    };
  } catch {
    return null;
  }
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

function extractBearerToken(req: IncomingMessage): string | null {
  const authorization = req.headers.authorization;

  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }

  const token = authorization.slice("Bearer ".length).trim();
  return token || null;
}

export function authenticateRequest(req: IncomingMessage): AuthenticatedSession | null {
  const bearerToken = extractBearerToken(req);

  if (bearerToken) {
    return verifySessionToken(bearerToken);
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[getSessionCookieName()] ?? "";

  return cookieToken ? verifySessionToken(cookieToken) : null;
}

export function requireAuth(req: IncomingMessage, res: ServerResponse): AuthenticatedSession | null {
  const session = authenticateRequest(req);

  if (!session) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "UNAUTHORIZED" }));
    return null;
  }

  return session;
}
