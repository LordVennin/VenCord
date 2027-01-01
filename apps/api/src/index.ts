import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { createSessionToken, requireAuth, type AuthenticatedSession } from "./auth.ts";
import { createDatabase } from "./db.ts";
import { DeviceEventBus } from "./events.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import { DeviceInputValidationError, DeviceRepository } from "./models/device.ts";
import {
  DuplicateUsernameError,
  UserInputValidationError,
  UserRepository,
  normalizeUsername,
  IMAGE_KINDS,
  type ImageKind,
} from "./models/user.ts";
import {
  MailboxRepository,
  MailboxValidationError,
  clampFetchLimit,
  validateOutboundMessages,
} from "./models/mailbox.ts";
import {
  PrekeyRepository,
  PrekeyValidationError,
  validateOneTimePreKeysInput,
  validateSignalBundleInput,
} from "./models/prekeys.ts";
import { BlobQuotaError, BlobRepository, MAX_BLOB_BYTES, PER_USER_BLOB_QUOTA_BYTES } from "./models/blobs.ts";
import { imageBytesMatch } from "./image-signature.ts";
import { newestInstallers, parseInstallerName } from "./desktop-updates.ts";
import { GAME_ID_PATTERN, GAME_KEY_PATTERN, GameDataQuotaError, GameDataRepository } from "./models/gamedata.ts";
import {
  EMOTE_MIME_TYPES,
  EmoteQuotaError,
  EmoteRepository,
  MAX_EMOTE_BYTES,
  MAX_EMOTE_NAME_LENGTH,
} from "./models/emotes.ts";
import { fetchLiveRooms, loadCallsConfig, mintCallToken, roomForDm, roomForGroup, type LiveRoom } from "./calls.ts";
import { PushService, PushValidationError, validatePushSubscription } from "./push.ts";
import { MuteRepository, MuteValidationError, parseMuteUntil, validateConversationKey } from "./models/mutes.ts";
import { GroupRepository, GroupValidationError, MAX_GROUP_MEMBERS, normalizeWallpaperOptions, validateGroupName } from "./models/groups.ts";
import { FriendRepository, FriendValidationError } from "./models/friends.ts";
import { resolveDatabasePath } from "./db.ts";
import { dirname } from "node:path";

const port = Number(process.env.API_PORT ?? process.env.PORT ?? 3001);
const host = process.env.API_HOST ?? "127.0.0.1";

const db = createDatabase();
const users = new UserRepository(db);
const devices = new DeviceRepository(db);
const prekeys = new PrekeyRepository(db);
const mailbox = new MailboxRepository(db);
const eventBus = new DeviceEventBus();
const blobs = new BlobRepository(db, process.env.BLOB_DIR ?? join(dirname(resolveDatabasePath()), "blobs"));
const gameData = new GameDataRepository(db);
const emotes = new EmoteRepository(db);
const push = new PushService(db);
const mutes = new MuteRepository(db);
const groups = new GroupRepository(db);
const friends = new FriendRepository(db);

blobs.sweepExpired();
setInterval(() => blobs.sweepExpired(), 60 * 60 * 1000).unref();

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LONG_POLL_WAIT_MS = 25_000;
// Devices that vanish (cleared browser storage, abandoned installs) would
// otherwise pile up forever, bloating every sender's fan-out and the Verify
// panel. Idle devices are retired on the owner's next device registration.
const DEVICE_IDLE_REVOKE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_DEVICES_PER_USER = 5;

// Production single-process mode: when the built web app exists (or
// WEB_DIST_DIR points at one), this server also serves it, so a deployment
// is one process on one port with the client calling same-origin /api/*.
const webDistDir = resolvePath(
  process.env.WEB_DIST_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url))
);
const serveWebApp = existsSync(join(webDistDir, "index.html"));

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function serveStaticFile(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (!serveWebApp || (req.method !== "GET" && req.method !== "HEAD")) {
    return false;
  }

  // /games/* is served by the edge (Caddy) from the game repos, never by
  // this process. If such a request reaches Node the edge config is stale —
  // fail loudly instead of confusingly serving the app shell.
  if (pathname.startsWith("/games/")) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Game not routed: the edge (Caddy) /games config is missing. Re-run deploy/update.sh and check 'caddy config updated + reloaded'.");
    return true;
  }

  const requested = resolvePath(join(webDistDir, pathname === "/" ? "index.html" : decodeURIComponent(pathname)));

  // A missing build asset must be a real 404. Answering with the app shell
  // (as for page URLs below) hands HTML to a <script> or stylesheet request:
  // after a deploy, a phone still holding the old page asked for a script
  // that no longer existed, got HTML back, and sat on a blank screen.
  if (pathname.startsWith("/assets/") && !(requested.startsWith(webDistDir) && existsSync(requested) && statSync(requested).isFile())) {
    res.writeHead(404, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
    res.end("Not found");
    return true;
  }

  // SPA fallback: unknown paths (and anything escaping the dist dir) get
  // index.html so client-side state survives reloads on any URL.
  const filePath =
    requested.startsWith(webDistDir) && existsSync(requested) && statSync(requested).isFile()
      ? requested
      : join(webDistDir, "index.html");

  const isHashedAsset = filePath.includes(`${join(webDistDir, "assets")}`);
  res.writeHead(200, {
    "Content-Type": STATIC_MIME_TYPES[extname(filePath)] ?? "application/octet-stream",
    "Cache-Control": isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache",
  });

  if (req.method === "HEAD") {
    res.end();
    return true;
  }

  createReadStream(filePath).pipe(res);
  return true;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    totalBytes += buffer.length;

    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body too large.");
    }

    chunks.push(buffer);
  }

  if (totalBytes === 0) {
    return {};
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
}

// Streams a raw (non-JSON) body with the size cap enforced mid-stream, so an
// oversized upload is rejected without buffering the whole thing.
async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    totalBytes += buffer.length;

    if (totalBytes > maxBytes) {
      const limit = maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / 1024 / 1024)} MB` : `${Math.round(maxBytes / 1024)} KB`;
      throw new HttpError(413, "BLOB_TOO_LARGE", `Uploads of this kind are limited to ${limit}.`);
    }

    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

// An uploaded image must really be the format its Content-Type claims; the
// declared type decides how it is served back, so a mislabelled file (HTML
// pretending to be a PNG, say) is refused rather than stored.
function requireImageBytes(bytes: Uint8Array, mimeType: string, what: string): void {
  if (!imageBytesMatch(bytes, mimeType)) {
    throw new HttpError(400, "IMAGE_MISMATCH", `That ${what} is not a valid ${mimeType.split("/")[1]?.toUpperCase() ?? "image"} file.`);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

// Admins are configured server-side (comma-separated usernames), never
// through the API. An optional invite code gates registration so bans can't
// be dodged by re-registering.
const adminUsernames = new Set(
  (process.env.ADMIN_USERNAMES ?? "")
    .split(",")
    .map((name) => normalizeUsername(name.trim()))
    .filter(Boolean)
);
const inviteCode = (process.env.INVITE_CODE ?? "").trim();

function isAdmin(session: AuthenticatedSession): boolean {
  return adminUsernames.has(session.username);
}

// ---------------------------------------------------------------------------
// Rate limiting (in-memory sliding windows; per-process, which is fine for a
// single-instance deployment). RATE_LIMITS=off disables everything — the E2E
// suite uses that so bulk account creation doesn't trip the register limit.
// ---------------------------------------------------------------------------

const rateLimitsDisabled = (process.env.RATE_LIMITS ?? "").trim().toLowerCase() === "off";
// Only trust X-Forwarded-For behind a reverse proxy (TRUST_PROXY=1) —
// otherwise clients could spoof their way past per-IP limits.
const trustProxy = process.env.TRUST_PROXY === "1";

function envLimit(name: string, fallback: number): number {
  const configured = Number(process.env[name]);
  return Number.isFinite(configured) && configured > 0 ? configured : fallback;
}

const LOGIN_FAILURE_LIMIT = envLimit("RATE_LIMIT_LOGIN_FAILURES", 10);
const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const REGISTER_LIMIT_PER_HOUR = envLimit("RATE_LIMIT_REGISTRATIONS_PER_HOUR", 30);
const MESSAGES_LIMIT_PER_MINUTE = envLimit("RATE_LIMIT_MESSAGES_PER_MINUTE", 120);
const BLOBS_LIMIT_PER_MINUTE = envLimit("RATE_LIMIT_BLOBS_PER_MINUTE", 30);
const FRIEND_REQUESTS_PER_HOUR = envLimit("RATE_LIMIT_FRIEND_REQUESTS_PER_HOUR", 20);
const AVATAR_UPLOADS_PER_HOUR = envLimit("RATE_LIMIT_AVATAR_UPLOADS_PER_HOUR", 10);
// Clients downscale to ~192px before uploading; this cap is a backstop, not
// the expected size.
const MAX_AVATAR_BYTES = 256 * 1024;
const MAX_BANNER_BYTES = 1024 * 1024;
const MAX_NAMEPLATE_BYTES = 512 * 1024;
const MAX_WALLPAPER_BYTES = 2 * 1024 * 1024;
const WALLPAPER_UPLOADS_PER_HOUR = envLimit("RATE_LIMIT_WALLPAPER_UPLOADS_PER_HOUR", 20);
const WALLPAPER_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_BIO_LENGTH = 400;
const MAX_PROFILE_FIELDS = 4;
const MAX_FIELD_LABEL_LENGTH = 24;
const MAX_FIELD_VALUE_LENGTH = 80;
// GIF joined for animated avatars/banners; the client keeps animated
// originals instead of canvas-resizing them (which would freeze them).
const AVATAR_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_STATUS_LENGTH = 100;

const rateBuckets = new Map<string, number[]>();

setInterval(() => {
  const cutoff = Date.now() - 60 * 60 * 1000;

  for (const [key, bucket] of rateBuckets) {
    if (bucket.every((timestamp) => timestamp <= cutoff)) {
      rateBuckets.delete(key);
    }
  }
}, 10 * 60 * 1000).unref();

function clientIp(req: IncomingMessage): string {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();

    if (first) {
      return first;
    }
  }

  return req.socket.remoteAddress ?? "unknown";
}

function countRecent(key: string, windowMs: number): number {
  const now = Date.now();
  const fresh = (rateBuckets.get(key) ?? []).filter((timestamp) => timestamp > now - windowMs);
  rateBuckets.set(key, fresh);
  return fresh.length;
}

function recordEvent(key: string): void {
  const bucket = rateBuckets.get(key) ?? [];
  bucket.push(Date.now());
  rateBuckets.set(key, bucket);
}

// Counts the request against the limit, throwing 429 once the window is full.
function takeRateLimit(key: string, limit: number, windowMs: number): void {
  if (rateLimitsDisabled) {
    return;
  }

  if (countRecent(key, windowMs) >= limit) {
    const oldest = rateBuckets.get(key)?.[0] ?? Date.now();
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - Date.now()) / 1000));
    throw new HttpError(429, "RATE_LIMITED", `Too many requests. Try again in ${retryAfterSeconds}s.`);
  }

  recordEvent(key);
}

// Any authenticated request on a token older than this gets a replacement in
// the X-Refreshed-Token response header, so sessions slide with activity.
const TOKEN_REFRESH_AFTER_SECONDS = (() => {
  const configured = Number(process.env.TOKEN_REFRESH_AFTER_SECONDS);
  return Number.isFinite(configured) && configured >= 0 ? configured : 60 * 60;
})();

// Auth plus ban enforcement: a banned account is rejected on every
// authenticated call, not just at login.
function requireActiveSession(req: IncomingMessage, res: ServerResponse): AuthenticatedSession | null {
  const session = requireAuth(req, res);

  if (!session) {
    return null;
  }

  const user = users.getById(session.userId);

  if (!user) {
    sendJson(res, 401, { code: "UNAUTHORIZED", message: "Account no longer exists." });
    return null;
  }

  if (user.bannedAt) {
    sendJson(res, 403, { code: "BANNED", message: "This account has been banned." });
    return null;
  }

  if (Math.floor(Date.now() / 1000) - session.issuedAt >= TOKEN_REFRESH_AFTER_SECONDS) {
    res.setHeader("X-Refreshed-Token", createSessionToken(user).accessToken);
  }

  return session;
}

function requireAdminSession(req: IncomingMessage, res: ServerResponse): AuthenticatedSession | null {
  const session = requireActiveSession(req, res);

  if (!session) {
    return null;
  }

  if (!isAdmin(session)) {
    sendJson(res, 403, { code: "FORBIDDEN", message: "Admin access required." });
    return null;
  }

  return session;
}

function requireOwnedDevice(session: AuthenticatedSession, deviceId: string) {
  const device = devices.findActiveByIdAndUserId(deviceId, session.userId);

  if (!device) {
    throw new HttpError(404, "DEVICE_NOT_FOUND", "Device not found for this account.");
  }

  return device;
}

// Purges a retired device's bundle, prekey pool, push subscription, and
// undelivered mail — nothing may keep encrypting to it.
function purgeDevice(deviceId: string): void {
  prekeys.deleteAllForDevice(deviceId);
  mailbox.deleteAllForDevice(deviceId);
  push.delete(deviceId);
}

// Revokes a user's long-idle devices (abandoned installs, cleared browser
// profiles). The active-device CAP is no longer enforced here: hitting it
// rejects the new registration with the device list, so the user chooses
// what to sign out instead of the oldest device silently dying.
function revokeIdleDevices(userId: string, keepDeviceId: string): void {
  const idleCutoff = Date.now() - DEVICE_IDLE_REVOKE_MS;

  for (const device of devices.listActiveByUserId(userId)) {
    if (device.id !== keepDeviceId && device.lastSeenAt.getTime() < idleCutoff) {
      devices.revokeByIdAndUserId(device.id, userId);
      purgeDevice(device.id);
    }
  }
}

function serializeDevice(device: { id: string; deviceName: string; createdAt: Date; lastSeenAt: Date }) {
  return {
    id: device.id,
    deviceName: device.deviceName,
    createdAt: device.createdAt.toISOString(),
    lastSeenAt: device.lastSeenAt.toISOString(),
  };
}

type RouteHandler = (context: {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  url: URL;
}) => Promise<void> | void;

type Route = {
  method: string;
  pattern: RegExp;
  paramNames: string[];
  handler: RouteHandler;
};

const routes: Route[] = [];

function route(method: string, path: string, handler: RouteHandler): void {
  const paramNames: string[] = [];
  const pattern = new RegExp(
    `^${path
      .split("/")
      .map((segment) => {
        if (segment.startsWith(":")) {
          paramNames.push(segment.slice(1));
          return "([^/]+)";
        }

        return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("/")}$`
  );

  routes.push({ method, pattern, paramNames, handler });
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

route("GET", "/health", ({ res }) => {
  sendJson(res, 200, { ok: true });
});

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

route("POST", "/auth/register", async ({ req, res }) => {
  takeRateLimit(`register:${clientIp(req)}`, REGISTER_LIMIT_PER_HOUR, 60 * 60 * 1000);
  const body = asRecord(await readJsonBody(req));
  const password = typeof body.password === "string" ? body.password : "";

  if (inviteCode && (typeof body.inviteCode !== "string" || body.inviteCode.trim() !== inviteCode)) {
    throw new HttpError(403, "INVITE_REQUIRED", "Registration requires a valid invite code.");
  }

  if (password.length < 8 || password.length > 256) {
    throw new HttpError(400, "INVALID_PASSWORD", "password must be between 8 and 256 characters.");
  }

  const user = users.create({
    id: randomUUID(),
    username: typeof body.username === "string" ? body.username : "",
    displayName: typeof body.displayName === "string" && body.displayName.trim() ? body.displayName : String(body.username ?? ""),
    passwordHash: hashPassword(password),
  });

  sendJson(res, 201, { user: { id: user.id, username: user.username, displayName: user.displayName } });
});

route("POST", "/auth/login", async ({ req, res }) => {
  const body = asRecord(await readJsonBody(req));
  const username = typeof body.username === "string" ? normalizeUsername(body.username) : "";
  const password = typeof body.password === "string" ? body.password : "";

  // Failure-only throttle: repeated wrong passwords lock the (ip, username)
  // pair out for the window; a successful login clears the count.
  const failureKey = `login:${clientIp(req)}:${username}`;

  if (!rateLimitsDisabled && countRecent(failureKey, LOGIN_FAILURE_WINDOW_MS) >= LOGIN_FAILURE_LIMIT) {
    throw new HttpError(429, "RATE_LIMITED", "Too many failed login attempts. Try again later.");
  }

  const user = username ? users.getByUsername(username) : undefined;

  if (!user || !verifyPassword(password, user.passwordHash)) {
    recordEvent(failureKey);
    throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid username or password.");
  }

  rateBuckets.delete(failureKey);

  if (user.bannedAt) {
    throw new HttpError(403, "BANNED", "This account has been banned.");
  }

  const token = createSessionToken(user);
  sendJson(res, 200, {
    token: token.accessToken,
    expiresIn: token.expiresIn,
    user: { id: user.id, username: user.username, displayName: user.displayName },
  });
});

// Password changes only gate the account — E2E keys live in the browser and
// are untouched, so this never affects existing conversations.
route("POST", "/auth/change-password", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
  const user = users.getById(session.userId);

  if (!user || !verifyPassword(currentPassword, user.passwordHash)) {
    throw new HttpError(403, "WRONG_PASSWORD", "Current password is incorrect.");
  }

  if (newPassword.length < 8 || newPassword.length > 256) {
    throw new HttpError(400, "INVALID_PASSWORD", "password must be between 8 and 256 characters.");
  }

  users.setPasswordHash(user.username, hashPassword(newPassword));
  sendJson(res, 200, { ok: true });
});

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

route("GET", "/users/search", ({ req, res, url }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  // Exact-username lookup only: the user base must not be enumerable.
  const query = url.searchParams.get("q")?.trim() ?? "";
  const match = query ? users.findPublicByExactUsername(query, session.userId) : undefined;
  sendJson(res, 200, { users: match ? [match] : [] });
});

// ---------------------------------------------------------------------------
// Admin (usernames from ADMIN_USERNAMES; never grantable via the API)
// ---------------------------------------------------------------------------

route("GET", "/admin/users", ({ req, res }) => {
  const session = requireAdminSession(req, res);

  if (!session) {
    return;
  }

  sendJson(res, 200, {
    users: users.listAll().map((user) => ({
      username: user.username,
      displayName: user.displayName,
      createdAt: user.createdAt.toISOString(),
      banned: Boolean(user.bannedAt),
      admin: adminUsernames.has(user.username),
    })),
  });
});

route("POST", "/admin/users/:username/ban", ({ req, res, params }) => {
  const session = requireAdminSession(req, res);

  if (!session) {
    return;
  }

  const username = normalizeUsername(decodeURIComponent(params.username));

  if (adminUsernames.has(username)) {
    throw new HttpError(400, "CANNOT_BAN_ADMIN", "Admins cannot be banned; remove them from ADMIN_USERNAMES first.");
  }

  const user = users.setBanned(username, true);

  if (!user) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }

  sendJson(res, 200, { username: user.username, banned: true });
});

route("POST", "/admin/users/:username/unban", ({ req, res, params }) => {
  const session = requireAdminSession(req, res);

  if (!session) {
    return;
  }

  const user = users.setBanned(normalizeUsername(decodeURIComponent(params.username)), false);

  if (!user) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }

  sendJson(res, 200, { username: user.username, banned: false });
});

// Recovery for forgotten passwords: the admin gets a one-off temporary
// password to hand to the user, who should change it after logging in.
// Admin accounts are excluded so one admin can't take over another.
route("POST", "/admin/users/:username/reset-password", ({ req, res, params }) => {
  const session = requireAdminSession(req, res);

  if (!session) {
    return;
  }

  const username = normalizeUsername(decodeURIComponent(params.username));

  if (adminUsernames.has(username)) {
    throw new HttpError(400, "CANNOT_RESET_ADMIN", "Admin passwords can only be changed by their owner.");
  }

  const user = users.getByUsername(username);

  if (!user) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }

  const tempPassword = `temp-${randomBytes(9).toString("base64url")}`;
  users.setPasswordHash(username, hashPassword(tempPassword));
  sendJson(res, 200, { username: user.username, tempPassword });
});

route("GET", "/users/:username/devices", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const user = users.getByUsername(normalizeUsername(decodeURIComponent(params.username)));

  if (!user) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }

  // Consent gate: device listings (the DM fan-out surface) exist only
  // between friends or co-members of a group.
  if (!friends.canContact(session.userId, user.id)) {
    throw new HttpError(403, "NOT_FRIENDS", "You can only message friends. Send them a friend request first.");
  }

  const activeDevices = devices.listActiveByUserId(user.id).map((device) => ({
    ...serializeDevice(device),
    hasBundle: prekeys.hasBundle(device.id),
  }));

  sendJson(res, 200, {
    user: { id: user.id, username: user.username, displayName: user.displayName },
    devices: activeDevices,
  });
});

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

route("POST", "/devices", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const installationId = typeof body.installationId === "string" && body.installationId ? body.installationId : randomUUID();
  const { device, created } = devices.createOrReturnActive({
    id: randomUUID(),
    userId: session.userId,
    installationId,
    deviceName: typeof body.deviceName === "string" && body.deviceName.trim() ? body.deviceName : "Unnamed device",
  });

  revokeIdleDevices(session.userId, device.id);

  // A brand-new device that pushes the account over the cap does not evict
  // anything: it is rolled back (nothing has encrypted to it yet) and the
  // client gets the roster to ask the user which device to sign out.
  if (created) {
    const active = devices.listActiveByUserId(session.userId);

    if (active.length > MAX_ACTIVE_DEVICES_PER_USER) {
      devices.revokeByIdAndUserId(device.id, session.userId);
      purgeDevice(device.id);
      sendJson(res, 409, {
        code: "DEVICE_LIMIT_REACHED",
        message: `This account already has ${MAX_ACTIVE_DEVICES_PER_USER} devices. Remove one to sign in here.`,
        devices: active.filter((candidate) => candidate.id !== device.id).map(serializeDevice),
      });
      return;
    }
  }

  sendJson(res, created ? 201 : 200, { device: serializeDevice(device) });
});

route("GET", "/devices/mine", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  sendJson(res, 200, {
    devices: devices.listActiveByUserId(session.userId).map((device) => ({
      ...serializeDevice(device),
      hasBundle: prekeys.hasBundle(device.id),
      oneTimePreKeyCount: prekeys.countOneTimePreKeys(device.id),
    })),
  });
});

// ---------------------------------------------------------------------------
// Per-user game storage: built-in games (same origin, so they hold the
// session token) store deck lists and settings against the ACCOUNT. Quotas
// per user per game; there is no anonymous write path, which is the whole
// anti-spam story. Values are opaque strings to the server.
// ---------------------------------------------------------------------------
function requireGamePath(gameId: string, key?: string): void {
  if (!GAME_ID_PATTERN.test(gameId)) {
    throw new HttpError(400, "BAD_GAME_ID", "Unknown game id.");
  }

  if (key !== undefined && !GAME_KEY_PATTERN.test(key)) {
    throw new HttpError(400, "BAD_GAME_KEY", "Keys are 1-64 chars of letters, digits, dot, dash, underscore.");
  }
}

route("GET", "/games/:gameId/storage", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  requireGamePath(params.gameId);
  sendJson(res, 200, { entries: gameData.list(session.userId, params.gameId), username: session.username });
});

route("GET", "/games/:gameId/storage/:key", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  requireGamePath(params.gameId, params.key);
  const entry = gameData.get(session.userId, params.gameId, params.key);

  if (!entry) {
    throw new HttpError(404, "GAME_DATA_NOT_FOUND", "No such entry.");
  }

  sendJson(res, 200, entry);
});

route("PUT", "/games/:gameId/storage/:key", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  requireGamePath(params.gameId, params.key);
  takeRateLimit(`gamedata:${session.userId}`, 60, 60 * 1000);
  const body = asRecord(await readJsonBody(req));

  if (typeof body.value !== "string") {
    throw new HttpError(400, "BAD_VALUE", "Body must be {\"value\": string}.");
  }

  try {
    gameData.set(session.userId, params.gameId, params.key, body.value);
  } catch (error) {
    if (error instanceof GameDataQuotaError) {
      throw new HttpError(413, "GAME_DATA_QUOTA", error.message);
    }

    throw error;
  }

  sendJson(res, 200, { saved: params.key });
});

route("DELETE", "/games/:gameId/storage/:key", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  requireGamePath(params.gameId, params.key);

  if (!gameData.delete(session.userId, params.gameId, params.key)) {
    throw new HttpError(404, "GAME_DATA_NOT_FOUND", "No such entry.");
  }

  sendJson(res, 200, { removed: params.key });
});

// ---------------------------------------------------------------------------
// Personal emote/sticker library: persistent (never TTL'd like attachments)
// and strictly per-account — only the owner can list, read, or change their
// emotes. Stored as received, like avatars; sending an emote into a chat
// still goes through the normal end-to-end encrypted attachment path.
// ---------------------------------------------------------------------------
function requireEmoteName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";

  if (name.length === 0 || name.length > MAX_EMOTE_NAME_LENGTH || /[\u0000-\u001F\u007F]/.test(name)) {
    throw new HttpError(400, "BAD_EMOTE_NAME", `Emote names are 1-${MAX_EMOTE_NAME_LENGTH} printable characters.`);
  }

  return name;
}

route("GET", "/me/emotes", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  sendJson(res, 200, { emotes: emotes.list(session.userId) });
});

route("GET", "/me/emotes/:emoteId", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const emote = emotes.read(session.userId, params.emoteId);

  if (!emote) {
    throw new HttpError(404, "EMOTE_NOT_FOUND", "No such emote.");
  }

  res.writeHead(200, {
    "Content-Type": emote.mimeType,
    "Content-Length": emote.bytes.length,
    "Cache-Control": "private, max-age=86400",
  });
  res.end(emote.bytes);
});

route("POST", "/me/emotes", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  takeRateLimit(`emotes:${session.userId}`, 30, 60 * 1000);
  const name = requireEmoteName(new URL(req.url ?? "/", "http://localhost").searchParams.get("name"));
  const mimeType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();

  if (!EMOTE_MIME_TYPES.has(mimeType)) {
    throw new HttpError(400, "UNSUPPORTED_EMOTE_TYPE", "Emotes must be PNG, JPEG, GIF, or WebP.");
  }

  const bytes = await readRawBody(req, MAX_EMOTE_BYTES);

  if (bytes.length === 0) {
    throw new HttpError(400, "EMPTY_EMOTE", "Emote body is empty.");
  }

  requireImageBytes(bytes, mimeType, "emote");

  try {
    sendJson(res, 201, emotes.create(session.userId, name, mimeType, bytes));
  } catch (error) {
    if (error instanceof EmoteQuotaError) {
      throw new HttpError(413, "EMOTE_QUOTA", error.message);
    }

    throw error;
  }
});

route("PATCH", "/me/emotes/:emoteId", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const name = requireEmoteName(body.name);

  if (!emotes.rename(session.userId, params.emoteId, name)) {
    throw new HttpError(404, "EMOTE_NOT_FOUND", "No such emote.");
  }

  sendJson(res, 200, { renamed: params.emoteId, name });
});

route("DELETE", "/me/emotes/:emoteId", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  if (!emotes.delete(session.userId, params.emoteId)) {
    throw new HttpError(404, "EMOTE_NOT_FOUND", "No such emote.");
  }

  sendJson(res, 200, { removed: params.emoteId });
});

// Fetch one emote from another user's library, by id. This is how reaction
// emotes too large to inline in the encrypted payload reach recipients at
// full resolution. The emote id is an unguessable capability the owner
// shared by reacting with it — the library itself stays unlistable to
// anyone but its owner.
route("GET", "/users/:username/emotes/:emoteId", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const owner = users.getByUsername(decodeURIComponent(params.username));
  const emote = owner ? emotes.read(owner.id, params.emoteId) : null;

  if (!emote) {
    throw new HttpError(404, "EMOTE_NOT_FOUND", "No such emote.");
  }

  // An emote id's bytes never change (rename keeps them, delete 404s), so
  // clients may cache the response for as long as they like.
  res.writeHead(200, {
    "Content-Type": emote.mimeType,
    "Content-Length": emote.bytes.length,
    "Cache-Control": "private, max-age=31536000, immutable",
  });
  res.end(emote.bytes);
});

// How much of the attachment quota this account is using. Counts only the
// caller's own uploads (what the quota is charged against), never anything
// about other users.
route("GET", "/me/storage", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  sendJson(res, 200, {
    usedBytes: blobs.usedBytesForUser(session.userId),
    quotaBytes: PER_USER_BLOB_QUOTA_BYTES,
    maxFileBytes: MAX_BLOB_BYTES,
  });
});

// ---------------------------------------------------------------------------
// Profiles: a short status line and a small avatar. Plain server-side
// metadata like display names — visible to any authenticated user, never
// encrypted. Message content policy is unaffected.
// ---------------------------------------------------------------------------

// Profile edits ping every friend's connected devices so their UI updates
// live — same mechanism friend requests use.
//
// Each ping makes every friend's devices re-fetch the friend list and the
// changed pictures, so a burst of edits (dragging a picture into place,
// trying banners) is folded: the first change pings at once, later ones
// within PROFILE_PING_INTERVAL share one ping at the end of the interval.
const PROFILE_PING_INTERVAL_MS = rateLimitsDisabled ? 0 : envLimit("PROFILE_PING_INTERVAL_SECONDS", 30) * 1000;
const profilePings = new Map<string, { lastAt: number; timer: ReturnType<typeof setTimeout> | null; username: string }>();

function sendProfilePing(userId: string, username: string): void {
  for (const friendId of friends.friendUserIds(userId)) {
    for (const device of devices.listActiveByUserId(friendId)) {
      eventBus.notify(device.id, `profile:${username}`);
    }
  }
}

function notifyFriendsOfProfileChange(userId: string, username: string): void {
  const state = profilePings.get(userId) ?? { lastAt: 0, timer: null, username };
  state.username = username;
  profilePings.set(userId, state);
  const wait = state.lastAt + PROFILE_PING_INTERVAL_MS - Date.now();

  if (wait <= 0) {
    state.lastAt = Date.now();
    sendProfilePing(userId, username);
    return;
  }

  if (!state.timer) {
    state.timer = setTimeout(() => {
      state.timer = null;
      state.lastAt = Date.now();
      sendProfilePing(userId, state.username);
    }, wait);
    state.timer.unref?.();
  }
}

// Profile pictures (avatar, banner, nameplate): each can be replaced at most
// once per PROFILE_IMAGE_COOLDOWN. Only a successful upload starts the
// clock, so a rejected file can be retried straight away.
const PROFILE_IMAGE_COOLDOWN_MS = envLimit("PROFILE_IMAGE_COOLDOWN_SECONDS", 30) * 1000;
const lastImageChange = new Map<string, number>();

function checkImageCooldown(userId: string, kind: string, label: string): void {
  if (rateLimitsDisabled) {
    return;
  }

  const wait = (lastImageChange.get(`${userId}:${kind}`) ?? 0) + PROFILE_IMAGE_COOLDOWN_MS - Date.now();

  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    throw new HttpError(429, "IMAGE_COOLDOWN", `You can change your ${label} again in ${seconds} second${seconds === 1 ? "" : "s"}.`);
  }
}

function markImageChange(userId: string, kind: string): void {
  lastImageChange.set(`${userId}:${kind}`, Date.now());
}

route("PUT", "/users/me/profile", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const raw = typeof body.status === "string" ? body.status.trim() : "";

  if (raw.length > MAX_STATUS_LENGTH) {
    throw new HttpError(400, "STATUS_TOO_LONG", `Status is limited to ${MAX_STATUS_LENGTH} characters.`);
  }

  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    throw new HttpError(400, "VALIDATION_ERROR", "Status must not include control characters.");
  }

  users.setStatusText(session.userId, raw || null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { status: raw || null });
});

// Bio: a short profile text, newlines allowed. Same audience as the status
// line — it travels in the friends listing, so only friends ever read it.
route("PUT", "/users/me/bio", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const raw = typeof body.bio === "string" ? body.bio.trim() : "";

  if (raw.length > MAX_BIO_LENGTH) {
    throw new HttpError(400, "BIO_TOO_LONG", `Bios are limited to ${MAX_BIO_LENGTH} characters.`);
  }

  if (/[\u0000-\u0009\u000B-\u001F\u007F]/.test(raw)) {
    throw new HttpError(400, "VALIDATION_ERROR", "Bio must not include control characters.");
  }

  users.setBio(session.userId, raw || null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { bio: raw || null });
});

// Own profile fields, for prefilling the editors after a fresh login.
route("GET", "/me/profile", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const extras = users.getProfileExtras(session.userId);
  let fields: Array<{ label: string; value: string }> = [];

  try {
    const parsed = JSON.parse(extras.fieldsJson ?? "[]");
    fields = Array.isArray(parsed) ? parsed : [];
  } catch {
    fields = [];
  }

  sendJson(res, 200, {
    statusText: users.getStatusText(session.userId),
    bio: users.getBio(session.userId),
    accentColor: extras.accentColor,
    imagePositions: users.getImagePositions(session.userId),
    hasNameplate: Boolean(users.getNameplate(session.username)),
    avatarEffect: extras.avatarEffect,
    bubbleEffect: extras.bubbleEffect,
    fields,
    appearOffline: users.getAppearOffline(session.userId),
  });
});

// Appear offline: while enabled, /presence reports this user as offline to
// friends and group co-members. Everything else — message delivery, calls,
// streams — is unaffected.
route("PUT", "/users/me/appear-offline", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));

  if (typeof body.enabled !== "boolean") {
    throw new HttpError(400, "VALIDATION_ERROR", "enabled must be a boolean.");
  }

  users.setAppearOffline(session.userId, body.enabled);
  sendJson(res, 200, { appearOffline: body.enabled });
});

// Accent color: a single hex the profile card and name flags tint with.
route("PUT", "/users/me/accent", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const raw = typeof body.accent === "string" ? body.accent.trim() : "";

  if (raw && !/^#[0-9a-f]{6}$/i.test(raw)) {
    throw new HttpError(400, "BAD_ACCENT", "Accent must be a #rrggbb color.");
  }

  users.setAccentColor(session.userId, raw || null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { accent: raw || null });
});

// Profile effects: an animation preset for the avatar and one for chat
// bubbles. Only ids from these lists are stored — friends' clients turn the
// id into a CSS class, so nothing free-form ever reaches their page.
const AVATAR_EFFECTS = new Set(["glow", "pulse", "rainbow", "fire", "frost"]);
const BUBBLE_EFFECTS = new Set(["glow", "neon", "rainbow", "shimmer", "gradient"]);

route("PUT", "/users/me/effects", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const pick = (value: unknown, allowed: Set<string>, what: string): string | null => {
    if (value === null || value === undefined || value === "") {
      return null;
    }

    if (typeof value !== "string" || !allowed.has(value)) {
      throw new HttpError(400, "BAD_EFFECT", `Unknown ${what} effect.`);
    }

    return value;
  };
  const avatarEffect = pick(body.avatar, AVATAR_EFFECTS, "avatar");
  const bubbleEffect = pick(body.bubble, BUBBLE_EFFECTS, "bubble");

  users.setEffects(session.userId, avatarEffect, bubbleEffect);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { avatarEffect, bubbleEffect });
});

// Free-form profile fields: up to 4 short label/value rows.
route("PUT", "/users/me/fields", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));

  if (!Array.isArray(body.fields) || body.fields.length > MAX_PROFILE_FIELDS) {
    throw new HttpError(400, "BAD_FIELDS", `Fields must be a list of at most ${MAX_PROFILE_FIELDS} entries.`);
  }

  const fields: Array<{ label: string; value: string }> = [];

  for (const entry of body.fields) {
    const record = asRecord(entry);
    const label = typeof record.label === "string" ? record.label.trim() : "";
    const value = typeof record.value === "string" ? record.value.trim() : "";

    if (!label && !value) {
      continue; // blank rows are simply dropped
    }

    if (
      !label ||
      !value ||
      label.length > MAX_FIELD_LABEL_LENGTH ||
      value.length > MAX_FIELD_VALUE_LENGTH ||
      /[\u0000-\u001F\u007F]/.test(label + value)
    ) {
      throw new HttpError(
        400,
        "BAD_FIELDS",
        `Each field needs a label (max ${MAX_FIELD_LABEL_LENGTH} chars) and a value (max ${MAX_FIELD_VALUE_LENGTH} chars), no control characters.`
      );
    }

    fields.push({ label, value });
  }

  users.setProfileFields(session.userId, fields.length > 0 ? JSON.stringify(fields) : null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { fields });
});

route("PUT", "/users/me/banner", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  checkImageCooldown(session.userId, "banner", "banner");
  takeRateLimit(`avatar:${session.userId}`, AVATAR_UPLOADS_PER_HOUR, 60 * 60 * 1000);
  const mimeType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();

  if (!AVATAR_MIME_TYPES.has(mimeType)) {
    throw new HttpError(400, "UNSUPPORTED_BANNER_TYPE", "Banners must be PNG, JPEG, WebP or GIF.");
  }

  const bytes = await readRawBody(req, MAX_BANNER_BYTES);

  if (bytes.length === 0) {
    throw new HttpError(400, "EMPTY_BANNER", "Banner body is empty.");
  }

  requireImageBytes(bytes, mimeType, "banner");

  users.setBanner(session.userId, bytes, mimeType);
  markImageChange(session.userId, "banner");
  users.setImagePosition(session.userId, "banner", null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { ok: true });
});

route("DELETE", "/users/me/banner", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  users.setBanner(session.userId, null, null);
  users.setImagePosition(session.userId, "banner", null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { ok: true });
});

route("GET", "/users/:username/banner", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const banner = users.getBanner(decodeURIComponent(params.username));

  if (!banner) {
    throw new HttpError(404, "NO_BANNER", "No banner set.");
  }

  const etag = `"${banner.updatedAt}"`;

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  res.writeHead(200, {
    "Content-Type": banner.mimeType,
    "Content-Length": banner.bytes.length,
    "Cache-Control": "private, no-cache",
    ETag: etag,
  });
  res.end(Buffer.from(banner.bytes));
});

// Nameplate: a wide image behind your row in friends' chat lists. Same
// rules and audience as the banner.
route("PUT", "/users/me/nameplate", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  checkImageCooldown(session.userId, "nameplate", "nameplate");
  takeRateLimit(`avatar:${session.userId}`, AVATAR_UPLOADS_PER_HOUR, 60 * 60 * 1000);
  const mimeType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();

  if (!AVATAR_MIME_TYPES.has(mimeType)) {
    throw new HttpError(400, "UNSUPPORTED_NAMEPLATE_TYPE", "Nameplates must be PNG, JPEG, WebP or GIF.");
  }

  const bytes = await readRawBody(req, MAX_NAMEPLATE_BYTES);

  if (bytes.length === 0) {
    throw new HttpError(400, "EMPTY_NAMEPLATE", "Nameplate body is empty.");
  }

  requireImageBytes(bytes, mimeType, "nameplate");
  users.setNameplate(session.userId, bytes, mimeType);
  markImageChange(session.userId, "nameplate");
  users.setImagePosition(session.userId, "nameplate", null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { ok: true });
});

route("DELETE", "/users/me/nameplate", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  users.setNameplate(session.userId, null, null);
  users.setImagePosition(session.userId, "nameplate", null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { ok: true });
});

route("GET", "/users/:username/nameplate", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const nameplate = users.getNameplate(decodeURIComponent(params.username));

  if (!nameplate) {
    throw new HttpError(404, "NO_NAMEPLATE", "No nameplate set.");
  }

  const etag = `"${nameplate.updatedAt}"`;

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  res.writeHead(200, {
    "Content-Type": nameplate.mimeType,
    "Content-Length": nameplate.bytes.length,
    "Cache-Control": "private, no-cache",
    ETag: etag,
  });
  res.end(Buffer.from(nameplate.bytes));
});

// Where an image is anchored inside its frame (avatar circle, banner strip,
// nameplate row), as percentages; null puts it back in the centre.
route("PUT", "/users/me/image-position", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const kind = body.kind;

  if (typeof kind !== "string" || !(IMAGE_KINDS as string[]).includes(kind)) {
    throw new HttpError(400, "BAD_IMAGE_KIND", "kind must be avatar, banner or nameplate.");
  }

  let position: [number, number] | null = null;

  if (body.x !== null && body.x !== undefined) {
    const x = Number(body.x);
    const y = Number(body.y);

    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new HttpError(400, "BAD_IMAGE_POSITION", "x and y must be numbers from 0 to 100.");
    }

    position = [Math.round(Math.min(100, Math.max(0, x)) * 10) / 10, Math.round(Math.min(100, Math.max(0, y)) * 10) / 10];
  }

  const positions = users.setImagePosition(session.userId, kind as ImageKind, position);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { imagePositions: positions });
});

route("PUT", "/users/me/avatar", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  checkImageCooldown(session.userId, "avatar", "profile picture");
  takeRateLimit(`avatar:${session.userId}`, AVATAR_UPLOADS_PER_HOUR, 60 * 60 * 1000);
  const mimeType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();

  if (!AVATAR_MIME_TYPES.has(mimeType)) {
    throw new HttpError(400, "UNSUPPORTED_AVATAR_TYPE", "Pictures must be PNG, JPEG, WebP or GIF.");
  }

  const bytes = await readRawBody(req, MAX_AVATAR_BYTES);

  if (bytes.length === 0) {
    throw new HttpError(400, "EMPTY_AVATAR", "Avatar body is empty.");
  }

  requireImageBytes(bytes, mimeType, "avatar");

  users.setAvatar(session.userId, bytes, mimeType);
  markImageChange(session.userId, "avatar");
  users.setImagePosition(session.userId, "avatar", null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { ok: true });
});

route("DELETE", "/users/me/avatar", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  users.setAvatar(session.userId, null, null);
  users.setImagePosition(session.userId, "avatar", null);
  notifyFriendsOfProfileChange(session.userId, session.username);
  sendJson(res, 200, { ok: true });
});

// ETag revalidation keeps repeat views cheap without ever serving a stale
// avatar after a change.
route("GET", "/users/:username/avatar", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const avatar = users.getAvatar(decodeURIComponent(params.username));

  if (!avatar) {
    throw new HttpError(404, "NO_AVATAR", "No avatar set.");
  }

  const etag = `"${avatar.updatedAt}"`;

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  res.writeHead(200, {
    "Content-Type": avatar.mimeType,
    "Content-Length": avatar.bytes.length,
    "Cache-Control": "private, no-cache",
    ETag: etag,
  });
  res.end(Buffer.from(avatar.bytes));
});

// ---------------------------------------------------------------------------
// Friends — the consent layer. The server refuses key bundles and mail
// between users who are neither friends nor co-members of a group, so an
// unaccepted stranger cannot start a conversation at all.
// ---------------------------------------------------------------------------

route("GET", "/friends", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  sendJson(res, 200, friends.listFor(session.userId));
});

route("POST", "/friends/requests", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  takeRateLimit(`friendreq:${session.userId}`, FRIEND_REQUESTS_PER_HOUR, 60 * 60 * 1000);
  const body = asRecord(await readJsonBody(req));
  const username = typeof body.username === "string" ? normalizeUsername(body.username) : "";
  const target = username ? users.getByUsername(username) : undefined;

  if (!target) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }

  const outcome = friends.request(session.userId, target.id);
  // The other side learns immediately: a ping to their connected devices
  // makes their client refresh its friend state.
  for (const device of devices.listActiveByUserId(target.id)) {
    eventBus.notify(device.id, "friends");
  }

  sendJson(res, 200, { outcome, ...friends.listFor(session.userId) });
});

route("POST", "/friends/requests/:username/accept", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const other = users.getByUsername(normalizeUsername(decodeURIComponent(params.username)));

  if (!other) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }

  friends.accept(session.userId, other.id);

  for (const device of devices.listActiveByUserId(other.id)) {
    eventBus.notify(device.id, "friends");
  }

  sendJson(res, 200, friends.listFor(session.userId));
});

// Decline an incoming request, cancel an outgoing one, or unfriend — all the
// same operation: the relationship row is deleted.
route("DELETE", "/friends/:username", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const other = users.getByUsername(normalizeUsername(decodeURIComponent(params.username)));

  if (!other || !friends.remove(session.userId, other.id)) {
    throw new HttpError(404, "NOT_FOUND", "No relationship with that user.");
  }

  for (const device of devices.listActiveByUserId(other.id)) {
    eventBus.notify(device.id, "friends");
  }

  sendJson(res, 200, friends.listFor(session.userId));
});

// ---------------------------------------------------------------------------
// Groups (membership metadata only; message content stays in the encrypted
// per-device mailboxes)
// ---------------------------------------------------------------------------

route("POST", "/groups", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const name = validateGroupName(body.name);
  const memberNames = Array.isArray(body.members) ? body.members : [];

  if (memberNames.length === 0) {
    throw new HttpError(400, "MEMBERS_REQUIRED", "A group needs at least one member besides you.");
  }

  if (memberNames.length + 1 > MAX_GROUP_MEMBERS) {
    throw new HttpError(400, "GROUP_TOO_LARGE", `Groups are limited to ${MAX_GROUP_MEMBERS} members.`);
  }

  // Members are exact usernames — same no-enumeration rule as the contact
  // search, so a typo is an error rather than a guess.
  const memberIds: string[] = [];

  for (const raw of memberNames) {
    const username = typeof raw === "string" ? normalizeUsername(raw) : "";
    const user = username ? users.getByUsername(username) : undefined;

    if (!user) {
      throw new HttpError(404, "USER_NOT_FOUND", `No user named '${typeof raw === "string" ? raw : ""}'.`);
    }

    // Groups start from your own friends; strangers can only arrive later
    // via a member who is friends with them (the adder vouches).
    if (!friends.areFriends(session.userId, user.id)) {
      throw new HttpError(403, "NOT_FRIENDS", `You can only add friends to a group ('${user.username}' is not on your friends list).`);
    }

    memberIds.push(user.id);
  }

  const groupId = randomUUID();
  groups.create(groupId, name, session.userId, memberIds);
  const created = groups.listForUser(session.userId).find((group) => group.id === groupId);
  sendJson(res, 201, { group: created });
});

route("GET", "/groups", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  sendJson(res, 200, { groups: groups.listForUser(session.userId) });
});

route("POST", "/groups/:groupId/members", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);

  if (!groups.isMember(groupId, session.userId)) {
    throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found.");
  }

  const body = asRecord(await readJsonBody(req));
  const username = typeof body.username === "string" ? normalizeUsername(body.username) : "";
  const user = username ? users.getByUsername(username) : undefined;

  if (!user) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }

  if (groups.memberCount(groupId) >= MAX_GROUP_MEMBERS) {
    throw new HttpError(400, "GROUP_TOO_LARGE", `Groups are limited to ${MAX_GROUP_MEMBERS} members.`);
  }

  // Whoever adds vouches: the newcomer must be on the ADDER's friends list.
  // Other members need no relationship with them — that is the point of the
  // vouch model.
  if (!friends.areFriends(session.userId, user.id)) {
    throw new HttpError(403, "NOT_FRIENDS", `You can only add your own friends to a group ('${user.username}' is not on your friends list).`);
  }

  groups.addMember(groupId, user.id);
  sendJson(res, 200, { group: groups.listForUser(session.userId).find((group) => group.id === groupId) });
});

// Leaving is always allowed; removing someone else is the creator's call.
route("DELETE", "/groups/:groupId/members/:username", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  const group = groups.getById(groupId);

  if (!group || !groups.isMember(groupId, session.userId)) {
    throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found.");
  }

  const targetUsername = normalizeUsername(decodeURIComponent(params.username));
  const target = users.getByUsername(targetUsername);

  if (!target || !groups.isMember(groupId, target.id)) {
    throw new HttpError(404, "USER_NOT_FOUND", "That user is not a member of this group.");
  }

  if (target.id !== session.userId && group.creatorUserId !== session.userId) {
    throw new HttpError(403, "FORBIDDEN", "Only the group's creator can remove other members.");
  }

  groups.removeMember(groupId, target.id);
  sendJson(res, 200, { removed: target.username });
});

// Group identity (name + picture) is communal: any member may change it, and
// every member's devices get pinged so the new look lands without a reload.
function requireMembership(groupId: string, userId: string): void {
  if (!groups.isMember(groupId, userId)) {
    throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found.");
  }
}

function notifyGroupMembers(groupId: string): void {
  for (const memberId of groups.memberUserIds(groupId)) {
    for (const device of devices.listActiveByUserId(memberId)) {
      eventBus.notify(device.id, `group-profile:${groupId}`);
    }
  }
}

route("PUT", "/groups/:groupId/name", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  const body = asRecord(await readJsonBody(req));
  const name = validateGroupName(body.name);
  groups.rename(groupId, name);
  notifyGroupMembers(groupId);
  sendJson(res, 200, { group: groups.listForUser(session.userId).find((group) => group.id === groupId) });
});

route("PUT", "/groups/:groupId/avatar", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  takeRateLimit(`avatar:${session.userId}`, AVATAR_UPLOADS_PER_HOUR, 60 * 60 * 1000);
  const mimeType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();

  if (!AVATAR_MIME_TYPES.has(mimeType)) {
    throw new HttpError(400, "UNSUPPORTED_AVATAR_TYPE", "Pictures must be PNG, JPEG, WebP or GIF.");
  }

  const bytes = await readRawBody(req, MAX_AVATAR_BYTES);

  if (bytes.length === 0) {
    throw new HttpError(400, "EMPTY_AVATAR", "Avatar body is empty.");
  }

  requireImageBytes(bytes, mimeType, "avatar");

  groups.setAvatar(groupId, bytes, mimeType);
  notifyGroupMembers(groupId);
  sendJson(res, 200, { ok: true });
});

route("DELETE", "/groups/:groupId/avatar", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  groups.setAvatar(groupId, null, null);
  notifyGroupMembers(groupId);
  sendJson(res, 200, { ok: true });
});

route("GET", "/groups/:groupId/avatar", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  const avatar = groups.getAvatar(groupId);

  if (!avatar) {
    throw new HttpError(404, "NO_AVATAR", "No picture set.");
  }

  const etag = `"${avatar.updatedAt}"`;

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  res.writeHead(200, {
    "Content-Type": avatar.mimeType,
    "Content-Length": avatar.bytes.length,
    ETag: etag,
    "Cache-Control": "private, no-cache",
  });
  res.end(avatar.bytes);
});

// Shared group wallpaper: any member sets it, every member's chat shows it.
// Like the group picture it is plain server-side data, not end-to-end
// encrypted; display options are bounded numbers, never free text.
route("PUT", "/groups/:groupId/wallpaper", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  takeRateLimit(`wallpaper:${session.userId}`, WALLPAPER_UPLOADS_PER_HOUR, 60 * 60 * 1000);
  const mimeType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();

  if (!WALLPAPER_MIME_TYPES.has(mimeType)) {
    throw new HttpError(400, "UNSUPPORTED_WALLPAPER_TYPE", "Wallpapers must be PNG, JPEG, WebP or GIF.");
  }

  const bytes = await readRawBody(req, MAX_WALLPAPER_BYTES);

  if (bytes.length === 0) {
    throw new HttpError(400, "EMPTY_WALLPAPER", "Wallpaper body is empty.");
  }

  requireImageBytes(bytes, mimeType, "wallpaper");
  groups.setWallpaper(groupId, bytes, mimeType);
  notifyGroupMembers(groupId);
  sendJson(res, 200, { ok: true });
});

route("PUT", "/groups/:groupId/wallpaper/options", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  const options = normalizeWallpaperOptions(asRecord(await readJsonBody(req)));

  if (!groups.setWallpaperOptions(groupId, options)) {
    throw new HttpError(404, "NO_WALLPAPER", "This group has no wallpaper yet.");
  }

  notifyGroupMembers(groupId);
  sendJson(res, 200, { options });
});

route("DELETE", "/groups/:groupId/wallpaper", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  groups.setWallpaper(groupId, null, null);
  notifyGroupMembers(groupId);
  sendJson(res, 200, { ok: true });
});

// Shared group nameplate: the picture behind the group's row in every
// member's chat list. Any member sets, moves or removes it; plain
// server-side data like the group picture. One change per 30 s per group.
route("PUT", "/groups/:groupId/nameplate", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  checkImageCooldown(`group:${groupId}`, "nameplate", "group's nameplate");
  const mimeType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();

  if (!AVATAR_MIME_TYPES.has(mimeType)) {
    throw new HttpError(400, "UNSUPPORTED_NAMEPLATE_TYPE", "Nameplates must be PNG, JPEG, WebP or GIF.");
  }

  const bytes = await readRawBody(req, MAX_NAMEPLATE_BYTES);

  if (bytes.length === 0) {
    throw new HttpError(400, "EMPTY_NAMEPLATE", "Nameplate body is empty.");
  }

  requireImageBytes(bytes, mimeType, "nameplate");
  groups.setNameplate(groupId, bytes, mimeType);
  markImageChange(`group:${groupId}`, "nameplate");
  notifyGroupMembers(groupId);
  sendJson(res, 200, { ok: true });
});

route("PUT", "/groups/:groupId/nameplate/position", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  const body = asRecord(await readJsonBody(req));
  let position: [number, number] | null = null;

  if (body.x !== null && body.x !== undefined) {
    const x = Number(body.x);
    const y = Number(body.y);

    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new HttpError(400, "BAD_IMAGE_POSITION", "x and y must be numbers from 0 to 100.");
    }

    position = [Math.round(Math.min(100, Math.max(0, x)) * 10) / 10, Math.round(Math.min(100, Math.max(0, y)) * 10) / 10];
  }

  if (!groups.setNameplatePosition(groupId, position)) {
    throw new HttpError(404, "NO_NAMEPLATE", "This group has no nameplate yet.");
  }

  notifyGroupMembers(groupId);
  sendJson(res, 200, { position: position ?? [50, 50] });
});

route("DELETE", "/groups/:groupId/nameplate", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  groups.setNameplate(groupId, null, null);
  notifyGroupMembers(groupId);
  sendJson(res, 200, { ok: true });
});

route("GET", "/groups/:groupId/nameplate", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  const nameplate = groups.getNameplate(groupId);

  if (!nameplate) {
    throw new HttpError(404, "NO_NAMEPLATE", "No nameplate set.");
  }

  const etag = `"${nameplate.updatedAt}"`;

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  res.writeHead(200, {
    "Content-Type": nameplate.mimeType,
    "Content-Length": nameplate.bytes.length,
    "Cache-Control": "private, no-cache",
    ETag: etag,
  });
  res.end(nameplate.bytes);
});

route("GET", "/groups/:groupId/wallpaper", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);
  requireMembership(groupId, session.userId);
  const wallpaper = groups.getWallpaper(groupId);

  if (!wallpaper) {
    throw new HttpError(404, "NO_WALLPAPER", "No wallpaper set.");
  }

  // Revalidated, not re-sent: an unchanged wallpaper costs a 304, the same
  // as avatars and banners.
  const etag = `"${wallpaper.updatedAt}"`;

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  res.writeHead(200, {
    "Content-Type": wallpaper.mimeType,
    "Content-Length": wallpaper.bytes.length,
    "Cache-Control": "private, no-cache",
    "X-Content-Type-Options": "nosniff",
    ETag: etag,
  });
  res.end(wallpaper.bytes);
});

// The fan-out target list: every other member's active, bundled devices in
// one round trip, so sending to a group is one fetch + N encrypts + one POST.
route("GET", "/groups/:groupId/recipients", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const groupId = decodeURIComponent(params.groupId);

  if (!groups.isMember(groupId, session.userId)) {
    throw new HttpError(404, "GROUP_NOT_FOUND", "Group not found.");
  }

  const recipients = groups
    .memberUserIds(groupId)
    .filter((userId) => userId !== session.userId)
    .map((userId) => {
      const user = users.getById(userId);
      return {
        username: user?.username ?? "",
        devices: devices.listActiveByUserId(userId).map((device) => ({
          id: device.id,
          hasBundle: prekeys.hasBundle(device.id),
        })),
      };
    })
    .filter((entry) => entry.username);

  sendJson(res, 200, { recipients });
});

// ---------------------------------------------------------------------------
// Mutes & do-not-disturb
// ---------------------------------------------------------------------------

route("GET", "/mutes", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  sendJson(res, 200, mutes.getState(session.userId));
});

route("PUT", "/mutes/:conversationKey", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const key = validateConversationKey(decodeURIComponent(params.conversationKey));
  mutes.mute(session.userId, key, parseMuteUntil(body.until));
  sendJson(res, 200, mutes.getState(session.userId));
});

route("DELETE", "/mutes/:conversationKey", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  mutes.unmute(session.userId, validateConversationKey(decodeURIComponent(params.conversationKey)));
  sendJson(res, 200, mutes.getState(session.userId));
});

route("PUT", "/dnd", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  mutes.setDnd(session.userId, parseMuteUntil(body.until));
  sendJson(res, 200, mutes.getState(session.userId));
});

route("DELETE", "/dnd", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  mutes.setDnd(session.userId, null);
  sendJson(res, 200, mutes.getState(session.userId));
});

// Desktop app updates. Installers the owner drops into the downloads folder
// (next to the database: /var/lib/venpoint/downloads in production) are
// listed newest-per-platform and served from here. For installers hosted
// elsewhere, DESKTOP_LATEST_VERSION + DESKTOP_DOWNLOAD_URL in the env file
// take over and the app links there instead.
const desktopDownloadsDir = resolvePath(process.env.DESKTOP_DOWNLOADS_DIR ?? join(dirname(resolveDatabasePath()), "downloads"));

route("GET", "/desktop/latest", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const envVersion = (process.env.DESKTOP_LATEST_VERSION ?? "").trim();
  const envUrl = (process.env.DESKTOP_DOWNLOAD_URL ?? "").trim();

  if (/^\d+\.\d+\.\d+$/.test(envVersion) && /^https:\/\//.test(envUrl)) {
    sendJson(res, 200, { installers: { any: { version: envVersion, url: envUrl } } });
    return;
  }

  let names: string[] = [];

  try {
    names = readdirSync(desktopDownloadsDir);
  } catch {
    // no downloads folder: nothing published
  }

  const installers: Record<string, { version: string; url: string; name: string; size: number }> = {};

  for (const [platform, installer] of Object.entries(newestInstallers(names))) {
    let size = 0;

    try {
      size = statSync(join(desktopDownloadsDir, installer.name)).size;
    } catch {
      // listed a moment ago, gone now: offered without a size
    }

    installers[platform] = {
      version: installer.version,
      url: `/api/desktop/download/${encodeURIComponent(installer.name)}`,
      name: installer.name,
      size,
    };
  }

  sendJson(res, 200, { installers });
});

// The download itself is opened in the system browser, which has no session,
// so it is public. Only files whose names are recognised installer names
// are ever served — the name cannot point outside the folder.
route("GET", "/desktop/download/:name", ({ req, res, params }) => {
  takeRateLimit(`desktop-download:${clientIp(req)}`, 30, 60 * 60 * 1000);
  const installer = parseInstallerName(decodeURIComponent(params.name));
  const filePath = installer ? join(desktopDownloadsDir, installer.name) : "";

  if (!installer || !existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new HttpError(404, "NOT_FOUND", "No such installer.");
  }

  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": statSync(filePath).size,
    "Content-Disposition": `attachment; filename="${installer.name.replace(/"/g, "")}"`,
    "Cache-Control": "no-store",
  });
  createReadStream(filePath).pipe(res);
});

// The client needs this to call pushManager.subscribe(). Null when the server
// has no VAPID keys configured, which the client treats as "push unavailable".
route("GET", "/push/public-key", ({ res }) => {
  sendJson(res, 200, { publicKey: push.publicKey });
});

// Subscription rotation from the service worker (no session available
// there). The old endpoint is the credential; an unknown one is a plain 404.
route("POST", "/push/rotate", async ({ req, res }) => {
  takeRateLimit(`push-rotate:${clientIp(req)}`, 30, 60 * 60 * 1000);
  const body = asRecord(await readJsonBody(req));
  const oldEndpoint = typeof body.oldEndpoint === "string" ? body.oldEndpoint.trim() : "";

  if (!oldEndpoint || oldEndpoint.length > 2048) {
    throw new HttpError(400, "VALIDATION_ERROR", "oldEndpoint is required.");
  }

  const subscription = validatePushSubscription(body.subscription);

  if (!push.rotate(oldEndpoint, subscription)) {
    throw new HttpError(404, "SUBSCRIPTION_NOT_FOUND", "No subscription with that endpoint.");
  }

  sendJson(res, 200, { ok: true });
});

// ---------------------------------------------------------------------------
// Voice calls (LiveKit): the server's only job is minting a room-scoped token
// for conversations the caller is allowed into — media never touches this
// process, it flows through the SFU. Who may join which room reuses the same
// consent rules as messaging.
// ---------------------------------------------------------------------------

// Live rooms are polled by every open client; a short cache keeps that a
// single LiveKit round-trip regardless of how many clients ask. 1.5s (was
// 3s) halves the worst-case lag before a fresh call is visible without
// meaningfully raising LiveKit chatter.
let liveRoomsCache: { at: number; rooms: LiveRoom[] } = { at: 0, rooms: [] };

async function getLiveRooms(): Promise<LiveRoom[]> {
  const config = loadCallsConfig();

  if (!config) {
    return [];
  }

  if (Date.now() - liveRoomsCache.at > 1500) {
    liveRoomsCache = { at: Date.now(), rooms: await fetchLiveRooms(config) };
  }

  return liveRoomsCache.rooms;
}

route("GET", "/calls/active", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  // Only conversations this user belongs to are visible — the same rule as
  // everything else. A live room they are not part of does not exist to them.
  const calls: Array<{ conversation: string; participants: number; members: string[] }> = [];

  for (const room of await getLiveRooms()) {
    if (room.name.startsWith("group:")) {
      const groupId = room.name.slice("group:".length);

      if (groups.isMember(groupId, session.userId)) {
        calls.push({ conversation: `group:${groupId}`, participants: room.participants, members: room.members });
      }
    } else if (room.name.startsWith("dm:")) {
      const pair = room.name.slice("dm:".length).split("|");

      if (pair.includes(session.username)) {
        const other = pair[0] === session.username ? pair[1] : pair[0];
        calls.push({ conversation: other, participants: room.participants, members: room.members });
      }
    }
  }

  sendJson(res, 200, { calls });
});

// Presence, deliberately minimal: a boolean per visible user (friends and
// group co-members), derived from live event-stream connections. No last-seen
// timestamps, no history — nothing to mine.
route("GET", "/presence", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const visibleIds = new Set<string>(friends.friendUserIds(session.userId));

  for (const group of groups.listForUser(session.userId)) {
    for (const memberId of groups.memberUserIds(group.id)) {
      visibleIds.add(memberId);
    }
  }

  visibleIds.delete(session.userId);
  const online: string[] = [];

  for (const userId of visibleIds) {
    // Appear-offline wins over a live connection: the user reads as
    // offline no matter how many devices are connected.
    const connected =
      !users.getAppearOffline(userId) &&
      devices.listActiveByUserId(userId).some((device) => eventBus.isConnected(device.id));

    if (connected) {
      const user = users.getById(userId);

      if (user) {
        online.push(user.username);
      }
    }
  }

  sendJson(res, 200, { online });
});

route("GET", "/calls/config", ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  sendJson(res, 200, { enabled: loadCallsConfig() !== null });
});

// Typing pings. Ephemeral by design: nothing is stored, nothing is pushed,
// and only devices with a live stream hear it. The server learns that a
// user is typing to someone it already knows they talk to — the same
// metadata a sent message reveals — and never any text. Same consent rules
// as messaging.
route("POST", "/typing", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  takeRateLimit(`typing:${session.userId}`, 40, 60 * 1000);
  const body = asRecord(await readJsonBody(req));
  const conversation = typeof body.conversation === "string" ? body.conversation.trim() : "";
  let recipientUserIds: string[];
  let scope = "";

  if (conversation.startsWith("group:")) {
    const groupId = conversation.slice("group:".length);

    if (!groups.getById(groupId) || !groups.isMember(groupId, session.userId)) {
      throw new HttpError(403, "NOT_A_MEMBER", "You are not a member of that group.");
    }

    recipientUserIds = groups.memberUserIds(groupId).filter((id) => id !== session.userId);
    scope = groupId;
  } else {
    const username = normalizeUsername(conversation);
    const target = username ? users.getByUsername(username) : undefined;

    if (!target || !friends.canContact(session.userId, target.id)) {
      throw new HttpError(403, "NOT_FRIENDS", "You can only message people you are friends with.");
    }

    recipientUserIds = [target.id];
  }

  for (const userId of recipientUserIds) {
    for (const device of devices.listActiveByUserId(userId)) {
      eventBus.notify(device.id, `typing:${session.username}|${scope}`);
    }
  }

  sendJson(res, 200, { ok: true });
});

route("POST", "/calls/token", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const config = loadCallsConfig();

  if (!config) {
    throw new HttpError(503, "CALLS_DISABLED", "Voice calls are not configured on this server.");
  }

  const body = asRecord(await readJsonBody(req));
  const conversation = typeof body.conversation === "string" ? body.conversation.trim() : "";

  if (!conversation) {
    throw new HttpError(400, "BAD_REQUEST", "conversation is required.");
  }

  let room: string;

  if (conversation.startsWith("group:")) {
    const groupId = conversation.slice("group:".length);
    const group = groups.getById(groupId);

    if (!group || !groups.isMember(groupId, session.userId)) {
      throw new HttpError(403, "NOT_A_MEMBER", "You are not a member of that group.");
    }

    room = roomForGroup(groupId);
  } else {
    // Same answer for "no such user" and "not allowed": no enumeration.
    const username = normalizeUsername(conversation);
    const target = username ? users.getByUsername(username) : undefined;

    if (!target || !friends.canContact(session.userId, target.id)) {
      throw new HttpError(403, "NOT_FRIENDS", "You can only call people you can message.");
    }

    room = roomForDm(session.username, target.username);
  }

  const token = mintCallToken(config, room, session.username, session.displayName);
  // A token means a join is imminent: drop the live-rooms cache once the SFU
  // has had a moment to register it, so callees' polls see the call in ~1s
  // instead of riding out a stale cached "no rooms".
  // Everyone who could join gets a nudge once the SFU has the room, so the
  // green join bar appears from a push instead of a lucky poll.
  const nudgeUserIds = conversation.startsWith("group:")
    ? groups.memberUserIds(conversation.slice("group:".length))
    : [session.userId, users.getByUsername(normalizeUsername(conversation))?.id].filter(
        (value): value is string => Boolean(value)
      );
  setTimeout(() => {
    liveRoomsCache.at = 0;

    for (const userId of nudgeUserIds) {
      for (const device of devices.listActiveByUserId(userId)) {
        eventBus.notify(device.id, "call-activity");
      }
    }
  }, 1200);
  sendJson(res, 200, { token, wsUrl: config.wsUrl, room });
});

route("PUT", "/devices/:deviceId/push-subscription", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const device = requireOwnedDevice(session, params.deviceId);
  push.save(device.id, session.userId, validatePushSubscription(await readJsonBody(req)));
  sendJson(res, 200, { ok: true });
});

route("DELETE", "/devices/:deviceId/push-subscription", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const device = requireOwnedDevice(session, params.deviceId);
  push.delete(device.id);
  sendJson(res, 200, { ok: true });
});

// Renaming exists because the auto-generated name ("Chrome on Android") can't
// tell two identical browsers apart.
route("PATCH", "/devices/:deviceId", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const body = asRecord(await readJsonBody(req));
  const deviceName = typeof body.deviceName === "string" ? body.deviceName : "";
  const device = devices.renameActiveByIdAndUserId(params.deviceId, session.userId, deviceName);

  if (!device) {
    throw new HttpError(404, "DEVICE_NOT_FOUND", "Device not found for this account.");
  }

  sendJson(res, 200, { device: serializeDevice(device) });
});

// Removing a device purges everything that would let it keep participating:
// its published keys (so no one encrypts to it again) and any mail still
// queued for it. The device's own next API call 404s, which logs it out.
route("DELETE", "/devices/:deviceId", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const device = devices.revokeByIdAndUserId(params.deviceId, session.userId);

  if (!device) {
    throw new HttpError(404, "DEVICE_NOT_FOUND", "Device not found for this account.");
  }

  prekeys.deleteAllForDevice(device.id);
  mailbox.deleteAllForDevice(device.id);
  push.delete(device.id);
  sendJson(res, 200, { removed: device.id });
});

// ---------------------------------------------------------------------------
// Prekey bundles
// ---------------------------------------------------------------------------

route("PUT", "/devices/:deviceId/keys", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const device = requireOwnedDevice(session, params.deviceId);
  const bundle = validateSignalBundleInput(await readJsonBody(req));
  prekeys.replaceBundle(device.id, session.userId, bundle);
  devices.touchLastSeen(device.id);
  sendJson(res, 200, { ok: true, oneTimePreKeyCount: prekeys.countOneTimePreKeys(device.id) });
});

route("POST", "/devices/:deviceId/keys/one-time", async ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const device = requireOwnedDevice(session, params.deviceId);

  if (!prekeys.hasBundle(device.id)) {
    throw new HttpError(409, "NO_BUNDLE", "Upload a full key bundle before topping up one-time prekeys.");
  }

  const parsed = validateOneTimePreKeysInput(await readJsonBody(req));
  prekeys.addOneTimePreKeys(device.id, parsed);
  devices.touchLastSeen(device.id);
  sendJson(res, 200, { ok: true, oneTimePreKeyCount: prekeys.countOneTimePreKeys(device.id) });
});

route("GET", "/users/:username/devices/:deviceId/prekey-bundle", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const user = users.getByUsername(normalizeUsername(decodeURIComponent(params.username)));

  if (!user) {
    throw new HttpError(404, "USER_NOT_FOUND", "User not found.");
  }

  // Consent gate: no key material for strangers — without a bundle, a
  // session (and therefore a message) cannot even be constructed.
  if (!friends.canContact(session.userId, user.id)) {
    throw new HttpError(403, "NOT_FRIENDS", "You can only message friends. Send them a friend request first.");
  }

  const device = devices.findActiveByIdAndUserId(params.deviceId, user.id);

  if (!device) {
    throw new HttpError(404, "DEVICE_NOT_FOUND", "Recipient device not found.");
  }

  const bundle = prekeys.claimBundle(device.id);

  if (!bundle) {
    throw new HttpError(404, "NO_BUNDLE", "Recipient device has not published a key bundle yet.");
  }

  sendJson(res, 200, { deviceId: device.id, bundle });
});

// ---------------------------------------------------------------------------
// Mailbox
// ---------------------------------------------------------------------------

route("POST", "/messages", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  takeRateLimit(`messages:${session.userId}`, MESSAGES_LIMIT_PER_MINUTE, 60 * 1000);
  const body = asRecord(await readJsonBody(req));
  const senderDeviceId = typeof body.senderDeviceId === "string" ? body.senderDeviceId : "";
  const senderDevice = devices.findActiveByIdAndUserId(senderDeviceId, session.userId);

  if (!senderDevice) {
    throw new HttpError(403, "SENDER_DEVICE_INVALID", "senderDeviceId must be one of your active devices.");
  }

  // Optional group context. The client's source of truth for grouping is the
  // id INSIDE the encrypted payload; this clear-text copy exists so the
  // server can route mutes and label pushes. It adds nothing the server
  // couldn't already infer from the fan-out pattern.
  const groupId = typeof body.groupId === "string" && body.groupId ? body.groupId : null;
  const group = groupId ? groups.getById(groupId) : null;

  if (groupId && (!group || !groups.isMember(groupId, session.userId))) {
    throw new HttpError(403, "NOT_A_MEMBER", "You are not a member of that group.");
  }

  const groupMemberIds = groupId ? new Set(groups.memberUserIds(groupId)) : null;
  const messages = validateOutboundMessages(body);

  const recipientUserIds = new Map<string, string>();

  for (const message of messages) {
    const recipientDevice = devices.findActiveById(message.recipientDeviceId);

    if (!recipientDevice) {
      throw new HttpError(404, "RECIPIENT_DEVICE_NOT_FOUND", `Unknown recipient device ${message.recipientDeviceId}.`);
    }

    if (groupMemberIds && !groupMemberIds.has(recipientDevice.userId)) {
      throw new HttpError(403, "NOT_A_MEMBER", "Every recipient of a group send must be a member of the group.");
    }

    if (!groupMemberIds && !friends.canContact(session.userId, recipientDevice.userId)) {
      throw new HttpError(403, "NOT_FRIENDS", "You can only message friends. Send them a friend request first.");
    }

    recipientUserIds.set(message.recipientDeviceId, recipientDevice.userId);
  }

  const accepted = mailbox.enqueue(
    { userId: session.userId, username: session.username, deviceId: senderDevice.id },
    messages
  );

  devices.touchLastSeen(senderDevice.id);

  for (const recipientDeviceId of new Set(messages.map((message) => message.recipientDeviceId))) {
    const connected = eventBus.isConnected(recipientDeviceId);
    eventBus.notify(recipientDeviceId, "mailbox");

    // A connected device syncs within milliseconds and raises its own
    // notification; pushing to it as well would double-notify. Push exists
    // for devices that are backgrounded or fully closed.
    if (connected) {
      continue;
    }

    // A muted conversation (or global do-not-disturb) suppresses the push at
    // the source, so the device is never even woken. Unread counts still
    // accrue in-app — muting silences the buzz, not the message. Group
    // conversations mute under "group:<id>", matching the client's key.
    const recipientUserId = recipientUserIds.get(recipientDeviceId);
    const muteKey = group ? `group:${group.id}` : session.username;

    if (recipientUserId && !mutes.isSilenced(recipientUserId, muteKey)) {
      void push.notify(recipientDeviceId, session.username, group ?? undefined);
    }
  }

  sendJson(res, 201, { accepted });
});

// Server-sent events: pings a device when its mailbox gains messages. The
// client reacts by running its normal fetch → decrypt → ack sync; no message
// data travels over this stream.
route("GET", "/devices/:deviceId/events", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const device = requireOwnedDevice(session, params.deviceId);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  // 2KB comment padding defeats intermediaries that buffer the first chunk
  // of a streaming response before flushing it to the client.
  res.write(`: ${" ".repeat(2048)}\n\n`);
  res.write("retry: 3000\n\n");
  res.write(`data: ${JSON.stringify({ event: "connected" })}\n\n`);
  eventBus.subscribe(device.id, res);
  devices.touchLastSeen(device.id);
});

route("GET", "/devices/:deviceId/messages", async ({ req, res, params, url }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const device = requireOwnedDevice(session, params.deviceId);
  const afterSeq = Number(url.searchParams.get("afterSeq") ?? 0);
  const limit = clampFetchLimit(Number(url.searchParams.get("limit") ?? Number.NaN));
  const waitMsRaw = Number(url.searchParams.get("waitMs") ?? 0);
  const waitMs = Number.isSafeInteger(waitMsRaw) ? Math.min(Math.max(waitMsRaw, 0), MAX_LONG_POLL_WAIT_MS) : 0;

  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
    throw new HttpError(400, "INVALID_CURSOR", "afterSeq must be a non-negative integer.");
  }

  devices.touchLastSeen(device.id);

  // Long-poll: hold the request until mail arrives (or timeout / disconnect),
  // so clients whose SSE stream is blocked by a proxy still get instant
  // delivery. The waiter is created before the first query so an enqueue
  // racing this request can never slip through unnoticed.
  const waiter = waitMs > 0 ? eventBus.createMailWaiter(device.id, waitMs, req) : null;
  let messages = mailbox.listAfter(device.id, afterSeq, limit);

  if (waiter && messages.length === 0) {
    await waiter.promise;

    if (res.writableEnded || req.destroyed) {
      return;
    }

    messages = mailbox.listAfter(device.id, afterSeq, limit);
  }

  waiter?.cancel();
  sendJson(res, 200, { messages });
});

route("DELETE", "/devices/:deviceId/messages", ({ req, res, params, url }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const device = requireOwnedDevice(session, params.deviceId);
  const upToSeq = Number(url.searchParams.get("upToSeq") ?? Number.NaN);

  if (!Number.isSafeInteger(upToSeq) || upToSeq < 0) {
    throw new HttpError(400, "INVALID_CURSOR", "upToSeq must be a non-negative integer.");
  }

  sendJson(res, 200, { deleted: mailbox.deleteUpTo(device.id, upToSeq) });
});

// ---------------------------------------------------------------------------
// Attachment blobs (opaque ciphertext; keys travel inside Signal messages)
// ---------------------------------------------------------------------------

route("POST", "/blobs", async ({ req, res }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  takeRateLimit(`blobs:${session.userId}`, BLOBS_LIMIT_PER_MINUTE, 60 * 1000);
  const bytes = await readRawBody(req, MAX_BLOB_BYTES);

  if (bytes.length === 0) {
    throw new HttpError(400, "EMPTY_BLOB", "Attachment body is empty.");
  }

  const stored = blobs.create(session.userId, bytes);
  sendJson(res, 201, { blobId: stored.id, size: stored.size, expiresAt: stored.expiresAt });
});

route("GET", "/blobs/:blobId", ({ req, res, params }) => {
  const session = requireActiveSession(req, res);

  if (!session) {
    return;
  }

  const bytes = blobs.read(params.blobId);

  if (!bytes) {
    throw new HttpError(404, "BLOB_NOT_FOUND", "Attachment not found or expired.");
  }

  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": bytes.length,
    "Cache-Control": "private, max-age=86400",
  });
  res.end(bytes);
});

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) {
    return error;
  }

  if (
    error instanceof UserInputValidationError ||
    error instanceof DeviceInputValidationError ||
    error instanceof PrekeyValidationError ||
    error instanceof PushValidationError ||
    error instanceof MuteValidationError ||
    error instanceof GroupValidationError ||
    error instanceof FriendValidationError ||
    error instanceof MailboxValidationError
  ) {
    return new HttpError(400, "VALIDATION_ERROR", error.message);
  }

  if (error instanceof DuplicateUsernameError) {
    return new HttpError(409, "USERNAME_TAKEN", error.message);
  }

  // decodeURIComponent on a malformed path segment (e.g. a stray "%E0"):
  // the client's fault, not ours.
  if (error instanceof URIError) {
    return new HttpError(400, "BAD_REQUEST", "Malformed URL encoding in the request path.");
  }

  if (error instanceof BlobQuotaError) {
    return new HttpError(413, "BLOB_QUOTA_EXCEEDED", error.message);
  }

  console.error("Unhandled request error:", error);
  return new HttpError(500, "INTERNAL_ERROR", "Internal server error.");
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    // API routes answer both bare (/health — dev proxy strips /api) and
    // prefixed (/api/health — browsers in single-process production mode).
    const isApiPrefixed = url.pathname === "/api" || url.pathname.startsWith("/api/");
    const routePath = isApiPrefixed ? url.pathname.slice("/api".length) || "/" : url.pathname;

    for (const candidate of routes) {
      if (candidate.method !== req.method) {
        continue;
      }

      const match = routePath.match(candidate.pattern);

      if (!match) {
        continue;
      }

      const params: Record<string, string> = {};
      candidate.paramNames.forEach((name, index) => {
        params[name] = match[index + 1] ?? "";
      });

      await candidate.handler({ req, res, params, url });
      return;
    }

    if (!isApiPrefixed && serveStaticFile(req, res, url.pathname)) {
      return;
    }

    sendJson(res, 404, { code: "NOT_FOUND", message: "Route not found." });
  } catch (error) {
    const httpError = toHttpError(error);

    if (!res.headersSent) {
      sendJson(res, httpError.status, { code: httpError.code, message: httpError.message });
    } else {
      res.end();
    }
  }
});

server.listen(port, host, () => {
  console.log(`API listening on http://${host}:${port}`);
  console.log(serveWebApp ? `Serving web app from ${webDistDir}` : "Web app dist not found — API-only mode (use the Vite dev server for the UI).");
});
