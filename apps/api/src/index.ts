import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";

import { createSessionToken, requireAuth } from "./auth.ts";
import { createDatabase } from "./db.ts";
import { DeviceInputValidationError, DeviceRepository } from "./models/device.ts";
import { DeviceKeyRepository } from "./models/deviceKey.ts";
import type { MessageEnvelope, RatchetMetadata } from "./models/messageEnvelope.ts";
import { MessageEnvelopeValidationError } from "./models/messageEnvelope.ts";
import { RatchetSessionRepository } from "./models/ratchetSession.ts";
import { DuplicateUsernameError, UserInputValidationError, UserRepository } from "./models/user.ts";
import { calculateUserPresenceFromDevices } from "./presence.ts";

const rawHost = (process.env.API_HOST ?? process.env.HOST ?? "0.0.0.0").trim();
const host = rawHost || "0.0.0.0";
const port = Number((process.env.API_PORT ?? process.env.PORT ?? "3001").trim());
const db = createDatabase();
const userRepository = new UserRepository(db);
const deviceRepository = new DeviceRepository(db);
const deviceKeyRepository = new DeviceKeyRepository(db);
const ratchetSessionRepository = new RatchetSessionRepository(db);

const PASSWORD_HASHING_ALGORITHM = "scrypt";
const SALT_BYTES = 16;
const KEY_BYTES = 64;

const webAppPaths = new Set(["/", "/login", "/register", "/app", "/device-setup"]);
const PREKEYS_ENABLED = (process.env.PREKEYS_ENABLED ?? "false").trim().toLowerCase() === "true";
const ENABLE_PREKEY_SESSIONS = String(process.env.ENABLE_PREKEY_SESSIONS ?? "false").trim().toLowerCase();
const CANONICAL_PREKEY_ALGORITHM = "x25519";
const PREKEY_OTPK_LOW_WATERMARK = Number.parseInt(process.env.PREKEY_OTPK_LOW_WATERMARK ?? "10", 10);
const PREKEY_OTPK_TARGET_POOL_SIZE = Number.parseInt(process.env.PREKEY_OTPK_TARGET_POOL_SIZE ?? "100", 10);
const PREKEY_SIGNED_PREKEY_MAX_AGE_DAYS = Number.parseInt(process.env.PREKEY_SIGNED_PREKEY_MAX_AGE_DAYS ?? "30", 10);
const PREKEY_SIGNED_PREKEY_MAX_AGE_MS = Math.max(PREKEY_SIGNED_PREKEY_MAX_AGE_DAYS, 1) * 24 * 60 * 60 * 1000;
const RECIPIENT_DEVICE_LIKELY_CURRENT_WINDOW_SECONDS = Number.parseInt(
  process.env.RECIPIENT_DEVICE_LIKELY_CURRENT_WINDOW_SECONDS ?? "300",
  10,
);
const NODE_ENV = (process.env.NODE_ENV ?? "").trim().toLowerCase();
const IS_DEV_OR_TEST_MODE = NODE_ENV === "development" || NODE_ENV === "test";
const DEV_ADMIN_TOKEN = (process.env.DEV_ADMIN_TOKEN ?? "").trim();

function getPrekeyPolicy() {
  return {
    oneTimePrekeys: {
      lowWatermark: Math.max(PREKEY_OTPK_LOW_WATERMARK, 0),
      targetPoolSize: Math.max(PREKEY_OTPK_TARGET_POOL_SIZE, 1),
    },
    signedPrekey: {
      maxAgeDays: Math.max(PREKEY_SIGNED_PREKEY_MAX_AGE_DAYS, 1),
    },
  };
}

function getDevicePrekeyHealth(userId: string, deviceId: string): {
  remainingUnusedOneTimePrekeys: number;
  needsRefill?: boolean;
  needsSignedPrekeyRotation?: boolean;
} {
  const remainingUnusedOneTimePrekeysRow = db.prepare(
    `
      SELECT COUNT(*) as count
      FROM device_one_time_prekeys
      WHERE user_id = ?
        AND device_id = ?
        AND status = 'unused'
    `,
  ).get(userId, deviceId) as { count: number };

  const signedPrekeyRow = db.prepare(
    `
      SELECT created_at as createdAt
      FROM device_signed_prekeys
      WHERE user_id = ?
        AND device_id = ?
        AND status = 'current'
      LIMIT 1
    `,
  ).get(userId, deviceId) as { createdAt: string } | undefined;

  const policy = getPrekeyPolicy();
  const needsSignedPrekeyRotation = signedPrekeyRow
    ? Date.now() - Date.parse(signedPrekeyRow.createdAt) >= PREKEY_SIGNED_PREKEY_MAX_AGE_MS
    : true;

  return {
    remainingUnusedOneTimePrekeys: remainingUnusedOneTimePrekeysRow.count,
    needsRefill: remainingUnusedOneTimePrekeysRow.count < policy.oneTimePrekeys.lowWatermark,
    needsSignedPrekeyRotation,
  };
}

function buildResponseMeta(): {
  capabilities: { prekeysEnabled: boolean; prekeys: boolean; prekeyAlgorithm: string };
  prekeyPolicy: {
    oneTimePrekeys: { lowWatermark: number; targetPoolSize: number };
    signedPrekey: { maxAgeDays: number };
  };
} {
  return {
    capabilities: {
      prekeysEnabled: PREKEYS_ENABLED,
      prekeys: PREKEYS_ENABLED,
      prekeyAlgorithm: CANONICAL_PREKEY_ALGORITHM,
    },
    prekeyPolicy: getPrekeyPolicy(),
  };
}

function isLikelyCurrentRecipientDevice(lastSeenAt: Date, now = new Date()): boolean {
  if (!(lastSeenAt instanceof Date) || Number.isNaN(lastSeenAt.getTime())) {
    return false;
  }

  const configuredWindowSeconds = Number.isFinite(RECIPIENT_DEVICE_LIKELY_CURRENT_WINDOW_SECONDS)
    ? RECIPIENT_DEVICE_LIKELY_CURRENT_WINDOW_SECONDS
    : 300;
  const windowSeconds = Math.max(configuredWindowSeconds, 30);
  return now.getTime() - lastSeenAt.getTime() <= windowSeconds * 1000;
}


async function serveEmbeddedWebApp(res: ServerResponse): Promise<boolean> {
  try {
    const htmlTemplate = await readFile(new URL("../../web/index.html", import.meta.url), "utf-8");
    const html = htmlTemplate
      .replace("__NODE_ENV__", String(process.env.NODE_ENV ?? "production"))
      .replace("__SHOW_PRIVATE_KEY_DEBUG__", String(process.env.VITE_SHOW_PRIVATE_KEY_DEBUG ?? "false"))
      .replace("__ENABLE_PREKEY_SESSIONS__", ENABLE_PREKEY_SESSIONS)
      .replace("__ENABLE_PREKEY_SESSIONS_BOOTSTRAP__", ENABLE_PREKEY_SESSIONS);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return true;
  } catch (error) {
    console.error("Unable to serve embedded web app", error);
    sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Unable to load web app shell." });
    return false;
  }
}

class PasswordHashingError extends Error {
  constructor() {
    super("failed to hash password");
    this.name = "PasswordHashingError";
  }
}

class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadRequestError";
  }
}

type ValidationErrorDetail = {
  field: string;
  message: string;
};

type RegisterRequestBody = {
  username?: unknown;
  displayName?: unknown;
  password?: unknown;
};

type LoginRequestBody = {
  username?: unknown;
  password?: unknown;
  installationId?: unknown;
};

type DeviceRegisterRequestBody = {
  deviceName?: unknown;
  installationId?: unknown;
};

type DeviceRenameRequestBody = {
  deviceName?: unknown;
};

type DevDeleteMessageEnvelopeRequestBody = {
  quarantineId?: unknown;
  conversationId?: unknown;
  receiverDeviceId?: unknown;
  messageId?: unknown;
  messageIdPattern?: unknown;
  keySessionRefPattern?: unknown;
};

type DeviceKeyRequestBody = {
  publicKey?: unknown;
  algorithm?: unknown;
  fingerprint?: unknown;
};

type RequestAuditFields = {
  userId: string;
  deviceId: string | null;
  installationId: string | null;
  ip: string | null;
  userAgent: string | null;
};

type RouteOutcome = "success" | "invalid_input" | "invalid_credentials" | "device_context_mismatch" | "internal_error";

type ConversationSummaryRow = {
  conversationId: string;
  username: string | null;
  displayName: string | null;
  updatedAt: string;
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}


function buildSessionCookie(accessToken: string, expiresIn: number): string {
  const maxAge = Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : 3600;
  const cookieName = process.env.SESSION_COOKIE_NAME?.trim() || "session_token";

  return [
    `${cookieName}=${encodeURIComponent(accessToken)}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${maxAge}`,
  ].join("; ");
}

function hashPassword(password: string): string {
  try {
    const salt = randomBytes(SALT_BYTES).toString("hex");
    const derivedKey = scryptSync(password, salt, KEY_BYTES).toString("hex");

    return `${PASSWORD_HASHING_ALGORITHM}$${salt}$${derivedKey}`;
  } catch (error) {
    console.error("Password hashing failed", {
      algorithm: PASSWORD_HASHING_ALGORITHM,
      message: error instanceof Error ? error.message : String(error),
      error,
    });
    throw new PasswordHashingError();
  }
}

function verifyPassword(password: string, passwordHash: string): boolean {
  try {
    const [algorithm, salt, expectedHex] = passwordHash.split("$");

    if (algorithm !== PASSWORD_HASHING_ALGORITHM || !salt || !expectedHex) {
      return false;
    }

    const expected = Buffer.from(expectedHex, "hex");
    const computed = scryptSync(password, salt, expected.length);

    if (expected.length !== computed.length) {
      return false;
    }

    return timingSafeEqual(expected, computed);
  } catch {
    return false;
  }
}

async function parseJsonBody(req: IncomingMessage): Promise<unknown> {
  let rawBody = "";

  for await (const chunk of req) {
    rawBody += chunk;

    if (rawBody.length > 1_000_000) {
      throw new BadRequestError("request body too large");
    }
  }

  if (!rawBody) {
    throw new BadRequestError("request body must not be empty");
  }

  try {
    return JSON.parse(rawBody);
  } catch {
    throw new BadRequestError("request body must be valid JSON");
  }
}

function validateDevDeleteMessageEnvelopePayload(body: unknown):
  | { quarantineId: string; conversationId?: never; receiverDeviceId?: never; messageId?: never }
  | {
      quarantineId?: never;
      conversationId: string;
      receiverDeviceId: string;
      messageId?: string;
      messageIdPattern?: string;
      keySessionRefPattern?: string;
    } {
  if (!body || typeof body !== "object") {
    throw new BadRequestError("request body must be an object");
  }

  const { quarantineId, conversationId, receiverDeviceId, messageId, messageIdPattern, keySessionRefPattern } = body as DevDeleteMessageEnvelopeRequestBody;

  if (typeof quarantineId === "string" && quarantineId.trim()) {
    return { quarantineId: quarantineId.trim() };
  }

  if (typeof conversationId !== "string" || !conversationId.trim()) {
    throw new BadRequestError("conversationId is required when quarantineId is not provided");
  }

  if (typeof receiverDeviceId !== "string" || !receiverDeviceId.trim()) {
    throw new BadRequestError("receiverDeviceId is required when quarantineId is not provided");
  }

  if (messageId !== undefined && (typeof messageId !== "string" || !messageId.trim())) {
    throw new BadRequestError("messageId must be a non-empty string when provided");
  }

  if (messageIdPattern !== undefined && (typeof messageIdPattern !== "string" || !messageIdPattern.trim())) {
    throw new BadRequestError("messageIdPattern must be a non-empty string when provided");
  }

  if (keySessionRefPattern !== undefined && (typeof keySessionRefPattern !== "string" || !keySessionRefPattern.trim())) {
    throw new BadRequestError("keySessionRefPattern must be a non-empty string when provided");
  }

  if (
    (typeof messageId !== "string" || !messageId.trim()) &&
    (typeof messageIdPattern !== "string" || !messageIdPattern.trim()) &&
    (typeof keySessionRefPattern !== "string" || !keySessionRefPattern.trim())
  ) {
    throw new BadRequestError("Provide at least one of messageId, messageIdPattern, or keySessionRefPattern");
  }

  return {
    conversationId: conversationId.trim(),
    receiverDeviceId: receiverDeviceId.trim(),
    messageId: typeof messageId === "string" ? messageId.trim() : undefined,
    messageIdPattern: typeof messageIdPattern === "string" ? messageIdPattern.trim() : undefined,
    keySessionRefPattern: typeof keySessionRefPattern === "string" ? keySessionRefPattern.trim() : undefined,
  };
}

function isDevAdminRequest(req: IncomingMessage): boolean {
  if (!DEV_ADMIN_TOKEN) {
    return false;
  }

  const rawHeader = req.headers["x-dev-admin-token"];
  const token = typeof rawHeader === "string" ? rawHeader.trim() : Array.isArray(rawHeader) ? (rawHeader[0] ?? "").trim() : "";
  return token.length > 0 && token === DEV_ADMIN_TOKEN;
}

function validateRegisterPayload(body: unknown): { username: string; displayName: string; password: string } {
  if (!body || typeof body !== "object") {
    throw new BadRequestError("request body must be an object");
  }

  const { username, displayName, password } = body as RegisterRequestBody;

  if (typeof username !== "string" || !username.trim()) {
    throw new BadRequestError("username is required and must be a non-empty string");
  }

  if (typeof displayName !== "string" || !displayName.trim()) {
    throw new BadRequestError("displayName is required and must be a non-empty string");
  }

  if (typeof password !== "string" || password.length < 8) {
    throw new BadRequestError("password is required and must be at least 8 characters");
  }

  return { username, displayName, password };
}

function validateLoginPayload(body: unknown): { username: string; password: string; installationId: string | null } {
  if (!body || typeof body !== "object") {
    throw new Error("request body must be an object");
  }

  const { username, password, installationId } = body as LoginRequestBody;

  if (typeof username !== "string" || !username.trim()) {
    throw new Error("username is required and must be a non-empty string");
  }

  if (typeof password !== "string" || !password) {
    throw new Error("password is required and must be a non-empty string");
  }

  if (installationId !== undefined && (typeof installationId !== "string" || !installationId.trim())) {
    throw new Error("installationId must be a non-empty string when provided");
  }

  return { username, password, installationId: typeof installationId === "string" ? installationId.trim() : null };
}

function getRequestIp(req: IncomingMessage): string | null {
  const forwardedFor = req.headers["x-forwarded-for"];

  if (typeof forwardedFor === "string") {
    const forwardedIp = forwardedFor.split(",")[0]?.trim();
    if (forwardedIp) {
      return forwardedIp;
    }
  }

  if (Array.isArray(forwardedFor)) {
    const forwardedIp = forwardedFor[0]?.split(",")[0]?.trim();
    if (forwardedIp) {
      return forwardedIp;
    }
  }

  return req.socket.remoteAddress ?? null;
}

function extractAuditFields(req: IncomingMessage, context: { userId: string; installationId: string | null; deviceId: string | null }): RequestAuditFields {
  const userAgentHeader = req.headers["user-agent"];

  return {
    userId: context.userId,
    deviceId: context.deviceId,
    installationId: context.installationId,
    ip: getRequestIp(req),
    userAgent: typeof userAgentHeader === "string" ? userAgentHeader : Array.isArray(userAgentHeader) ? userAgentHeader[0] ?? null : null,
  };
}

function getDeviceIdFromHeader(req: IncomingMessage): string | null {
  const deviceIdHeader = req.headers["x-device-id"];
  const deviceId = typeof deviceIdHeader === "string" ? deviceIdHeader.trim() : Array.isArray(deviceIdHeader) ? (deviceIdHeader[0] ?? "").trim() : "";

  return deviceId || null;
}

function logRouteEvent(
  route: "/auth/login" | "/devices/register" | "/devices/mine" | "/devices/:id" | "/devices/:id/revoke",
  outcome: RouteOutcome,
  req: IncomingMessage,
  context: { userId: string; installationId: string | null; deviceId: string | null },
): void {
  console.info("Route audit", {
    route,
    outcome,
    ...extractAuditFields(req, context),
  });
}

function resolveDeviceContext(req: IncomingMessage, sessionUserId: string, installationId: string): { deviceId: string } | { error: { status: number; code: string; message: string } } {
  const deviceId = getDeviceIdFromHeader(req);

  if (!deviceId) {
    return {
      error: {
        status: 400,
        code: "DEVICE_ID_REQUIRED",
        message: "x-device-id header is required for device-scoped endpoints",
      },
    };
  }

  const device = deviceRepository.findActiveByIdAndUserId(deviceId, sessionUserId);

  if (!device) {
    return {
      error: {
        status: 409,
        code: "DEVICE_CONTEXT_MISMATCH",
        message: "Provided deviceId does not match the authenticated user/device installation context",
      },
    };
  }

  if (device.installationId !== installationId) {
    return {
      error: {
        status: 409,
        code: "DEVICE_CONTEXT_MISMATCH",
        message: "Provided deviceId does not match the authenticated user/device installation context",
      },
    };
  }

  return { deviceId: device.id };
}

function touchDeviceLastSeen(deviceId: string): void {
  deviceRepository.touchLastSeen(deviceId);
}

function sendValidationError(res: ServerResponse, details: ValidationErrorDetail[], defaultMessage = "Validation failed"): void {
  sendJson(res, 400, {
    code: "VALIDATION_ERROR",
    message: defaultMessage,
    errors: details,
  });
}

function parseUserSearchParams(requestUrl: URL): { query: string; limit: number; cursor: string | null } {
  const query = (requestUrl.searchParams.get("q") ?? "").trim();
  const cursor = (requestUrl.searchParams.get("cursor") ?? "").trim() || null;
  const rawLimit = Number(requestUrl.searchParams.get("limit") ?? "10");
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.trunc(rawLimit))) : 10;

  return { query, limit, cursor };
}

function derivePeerUsernameFromConversationId(conversationId: string, localUsername: string): string | null {
  const normalizedConversationId = conversationId.trim().toLowerCase();
  const normalizedLocalUsername = localUsername.trim().toLowerCase();
  const segments = normalizedConversationId.split(":");

  if (segments.length !== 3 || segments[0] !== "dm") {
    return null;
  }

  const firstUsername = (segments[1] ?? "").trim();
  const secondUsername = (segments[2] ?? "").trim();

  if (!firstUsername || !secondUsername) {
    return null;
  }

  if (firstUsername === normalizedLocalUsername && secondUsername !== normalizedLocalUsername) {
    return secondUsername;
  }

  if (secondUsername === normalizedLocalUsername && firstUsername !== normalizedLocalUsername) {
    return firstUsername;
  }

  if (firstUsername !== normalizedLocalUsername) {
    return firstUsername;
  }

  if (secondUsername !== normalizedLocalUsername) {
    return secondUsername;
  }

  return null;
}

function listConversationSummariesForUser(userId: string): ConversationSummaryRow[] {
  const currentUser = userRepository.getById(userId);

  if (!currentUser) {
    return [];
  }

  const interactions = db.prepare(
    `
      SELECT
        interactions.conversation_id AS conversationId,
        MAX(interactions.created_at) AS updatedAt
      FROM (
        SELECT e.conversation_id, e.created_at
        FROM message_envelopes e
        INNER JOIN devices sender_devices ON sender_devices.id = e.sender_device_id
        WHERE sender_devices.user_id = ?

        UNION ALL

        SELECT e.conversation_id, e.created_at
        FROM message_envelopes e
        INNER JOIN devices receiver_devices ON receiver_devices.id = e.receiver_device_id
        WHERE receiver_devices.user_id = ?

        UNION ALL

        SELECT h.conversation_id, h.created_at
        FROM handshake_events h
        INNER JOIN devices sender_devices ON sender_devices.id = h.sender_device_id
        WHERE sender_devices.user_id = ?

        UNION ALL

        SELECT h.conversation_id, h.created_at
        FROM handshake_events h
        INNER JOIN devices recipient_devices ON recipient_devices.id = h.recipient_device_id
        WHERE recipient_devices.user_id = ?
      ) interactions
      WHERE interactions.conversation_id IS NOT NULL
        AND TRIM(interactions.conversation_id) <> ''
      GROUP BY interactions.conversation_id
      ORDER BY datetime(updatedAt) DESC, interactions.conversation_id ASC
    `,
  ).all(userId, userId, userId, userId) as Array<{ conversationId: string; updatedAt: string }>;

  return interactions.map((interaction) => {
    const peerUsername = derivePeerUsernameFromConversationId(interaction.conversationId, currentUser.username);
    const peerUser = peerUsername ? userRepository.getByUsername(peerUsername) : undefined;

    return {
      conversationId: interaction.conversationId,
      username: peerUser?.username ?? peerUsername,
      displayName: peerUser?.displayName ?? peerUsername,
      updatedAt: interaction.updatedAt,
    };
  });
}

function validateDeviceRegisterPayload(body: unknown): { deviceName: string; installationId: string } {
  if (!body || typeof body !== "object") {
    throw new DeviceInputValidationError("body", "request body must be an object");
  }

  const { deviceName, installationId } = body as DeviceRegisterRequestBody;

  if (typeof deviceName !== "string") {
    throw new DeviceInputValidationError("deviceName", "deviceName is required and must be a string");
  }

  if (typeof installationId !== "string" || !installationId.trim()) {
    throw new DeviceInputValidationError("installationId", "installationId is required and must be a non-empty string");
  }

  return { deviceName, installationId: installationId.trim() };
}

function validateDeviceRenamePayload(body: unknown): { deviceName: string } {
  if (!body || typeof body !== "object") {
    throw new DeviceInputValidationError("body", "request body must be an object");
  }

  const { deviceName } = body as DeviceRenameRequestBody;

  if (typeof deviceName !== "string") {
    throw new DeviceInputValidationError("deviceName", "deviceName is required and must be a string");
  }

  return { deviceName };
}

function validateDeviceKeyPayload(body: unknown): {
  publicKey: string;
  algorithm: Record<string, unknown>;
  fingerprint: string;
} {
  if (!body || typeof body !== "object") {
    throw new DeviceInputValidationError("body", "request body must be an object");
  }

  const { publicKey, algorithm, fingerprint } = body as DeviceKeyRequestBody;

  if (typeof publicKey !== "string" || !publicKey.trim()) {
    throw new DeviceInputValidationError("publicKey", "publicKey is required and must be a non-empty string");
  }

  if (!algorithm || typeof algorithm !== "object" || Array.isArray(algorithm)) {
    throw new DeviceInputValidationError("algorithm", "algorithm is required and must be an object");
  }

  if (typeof fingerprint !== "string" || !fingerprint.trim()) {
    throw new DeviceInputValidationError("fingerprint", "fingerprint is required and must be a non-empty string");
  }

  return {
    publicKey: publicKey.trim(),
    algorithm: algorithm as Record<string, unknown>,
    fingerprint: fingerprint.trim(),
  };
}





type HandshakeEventPostBody = {
  recipientDeviceId?: unknown;
  handshakeId?: unknown;
  stage?: unknown;
  payload?: unknown;
};

function validateHandshakeEventPayload(body: unknown): {
  recipientDeviceId: string;
  handshakeId: string;
  stage: string;
  payload: Record<string, unknown>;
} {
  const raw = assertObject(body, "body") as HandshakeEventPostBody;
  const payload = assertObject(raw.payload, "payload");

  return {
    recipientDeviceId: assertString(raw.recipientDeviceId, "recipientDeviceId"),
    handshakeId: assertString(raw.handshakeId, "handshakeId"),
    stage: assertString(raw.stage, "stage"),
    payload,
  };
}

type SignedPrekeyPayload = {
  keyId?: unknown;
  algorithm?: unknown;
  publicKey?: unknown;
  signature?: unknown;
};

type OneTimePrekeyPayload = {
  keyId?: unknown;
  algorithm?: unknown;
  publicKey?: unknown;
};

type DevicePrekeyUploadBody = {
  signedPrekey?: unknown;
  oneTimePrekeys?: unknown;
};

const PREKEY_ID_MIN = 1;
const PREKEY_ID_MAX = 2_147_483_647;

function validatePrekeyClaimId(rawClaimId: string | null): string {
  const claimId = rawClaimId?.trim() ?? "";

  if (!claimId) {
    throw new BadRequestError("claimId query param is required");
  }

  if (claimId.length > 128) {
    throw new BadRequestError("claimId must be 128 characters or fewer");
  }

  if (!/^[a-zA-Z0-9._:-]+$/.test(claimId)) {
    throw new BadRequestError("claimId contains invalid characters");
  }

  return claimId;
}


type OneTimePrekeyClaimBody = {
  recipientDeviceId?: unknown;
  claimId?: unknown;
};

function validateOneTimePrekeyClaimPayload(body: unknown): { recipientDeviceId: string; claimId: string } {
  const payload = assertObject(body, "body") as OneTimePrekeyClaimBody;
  assertExactObjectKeys(payload, ["recipientDeviceId", "claimId"], "body");

  const recipientDeviceId = assertString(payload.recipientDeviceId, "recipientDeviceId");
  const claimId = validatePrekeyClaimId(typeof payload.claimId === "string" ? payload.claimId : null);

  return { recipientDeviceId, claimId };
}
function validateDevicePrekeyUploadPayload(body: unknown): {
  signedPrekey: { keyId: number; algorithm: string; publicKey: string; signature: string };
  oneTimePrekeys: Array<{ keyId: number; algorithm: string; publicKey: string }>;
} {
  const payload = assertObject(body, "body") as DevicePrekeyUploadBody;
  assertExactObjectKeys(payload, ["signedPrekey", "oneTimePrekeys"], "body");

  const signedPrekeyRaw = assertObject(payload.signedPrekey, "signedPrekey") as SignedPrekeyPayload;
  assertExactObjectKeys(signedPrekeyRaw as Record<string, unknown>, ["keyId", "algorithm", "publicKey", "signature"], "signedPrekey");

  const oneTimePrekeysRaw = payload.oneTimePrekeys;

  if (!Array.isArray(oneTimePrekeysRaw)) {
    throw new BadRequestError("oneTimePrekeys must be an array");
  }

  if (oneTimePrekeysRaw.length > 5_000) {
    throw new BadRequestError("oneTimePrekeys exceeds the maximum allowed keys per upload (5000)");
  }

  const oneTimePrekeys = oneTimePrekeysRaw.map((entry, index) => {
    const candidate = assertObject(entry, `oneTimePrekeys[${index}]`) as OneTimePrekeyPayload;
    assertExactObjectKeys(candidate as Record<string, unknown>, ["keyId", "algorithm", "publicKey"], `oneTimePrekeys[${index}]`);

    return {
      keyId: assertPrekeyId(candidate.keyId, `oneTimePrekeys[${index}].keyId`),
      algorithm: assertPrekeyAlgorithm(candidate.algorithm, `oneTimePrekeys[${index}].algorithm`),
      publicKey: assertString(candidate.publicKey, `oneTimePrekeys[${index}].publicKey`),
    };
  });

  const keyIds = new Set<number>();
  for (const prekey of oneTimePrekeys) {
    if (keyIds.has(prekey.keyId)) {
      throw new BadRequestError("oneTimePrekeys contains duplicate keyId values");
    }
    keyIds.add(prekey.keyId);
  }

  return {
    signedPrekey: {
      keyId: assertPrekeyId(signedPrekeyRaw.keyId, "signedPrekey.keyId"),
      algorithm: assertPrekeyAlgorithm(signedPrekeyRaw.algorithm, "signedPrekey.algorithm"),
      publicKey: assertString(signedPrekeyRaw.publicKey, "signedPrekey.publicKey"),
      signature: assertString(signedPrekeyRaw.signature, "signedPrekey.signature"),
    },
    oneTimePrekeys,
  };
}

function assertPrekeyId(value: unknown, field: string): number {
  const keyId = assertSafeInteger(value, field, PREKEY_ID_MIN);

  if (keyId > PREKEY_ID_MAX) {
    throw new BadRequestError(`${field} must be less than or equal to ${PREKEY_ID_MAX}`);
  }

  return keyId;
}

function assertPrekeyAlgorithm(value: unknown, field: string): string {
  const algorithm = assertString(value, field).toLowerCase();

  if (algorithm !== CANONICAL_PREKEY_ALGORITHM) {
    throw new BadRequestError(`${field} must be "${CANONICAL_PREKEY_ALGORITHM}"`);
  }

  return algorithm;
}

type ConversationMessagePostBody = {
  receiverDeviceId?: unknown;
  recipientDeviceId?: unknown;
  envelope?: unknown;
  plaintext?: unknown;
  message?: unknown;
  text?: unknown;
};

function assertSafeInteger(value: unknown, field: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) {
    throw new BadRequestError(`${field} must be a ${min > 0 ? `positive` : `non-negative`} integer`);
  }

  return value as number;
}

function assertObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequestError(`${field} must be an object`);
  }

  return value as Record<string, unknown>;
}

function assertExactObjectKeys(value: Record<string, unknown>, allowedKeys: string[], field: string): void {
  const unknownKeys = Object.keys(value).filter((key) => !allowedKeys.includes(key));

  if (unknownKeys.length > 0) {
    throw new BadRequestError(`${field} contains unsupported fields: ${unknownKeys.join(", ")}`);
  }
}

function assertString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new BadRequestError(`${field} must be a non-empty string`);
  }

  return value.trim();
}

function validateEncryptedEnvelopePayload(body: unknown): {
  receiverDeviceId: string;
  envelope: MessageEnvelope;
  messageId: string;
  timestampBucket: string;
  ratchet: RatchetMetadata;
} {
  const payload = assertObject(body, "body") as ConversationMessagePostBody;

  if (payload.plaintext !== undefined || payload.message !== undefined || payload.text !== undefined) {
    throw new BadRequestError("plaintext fields are not allowed for encrypted message envelopes");
  }

  const receiverDeviceId = assertString(
    payload.receiverDeviceId !== undefined ? payload.receiverDeviceId : payload.recipientDeviceId,
    "receiverDeviceId"
  );
  const envelopeObj = assertObject(payload.envelope, "envelope");

  const aad = assertObject(envelopeObj.aad, "envelope.aad");
  const ratchetObj = assertObject(envelopeObj.ratchet, "envelope.ratchet");

  const messageId = assertString(aad.messageId, "envelope.aad.messageId");
  const timestampBucket = assertString(aad.timestampBucket, "envelope.aad.timestampBucket");

  const envelope = {
    envelopeVersion: assertString(envelopeObj.envelopeVersion, "envelope.envelopeVersion"),
    algorithmVersion: assertString(envelopeObj.algorithmVersion, "envelope.algorithmVersion"),
    senderDeviceId: assertString(envelopeObj.senderDeviceId, "envelope.senderDeviceId"),
    keySessionRef: assertString(envelopeObj.keySessionRef, "envelope.keySessionRef"),
    nonce: assertString(envelopeObj.nonce, "envelope.nonce"),
    ciphertext: assertString(envelopeObj.ciphertext, "envelope.ciphertext"),
    authTag: assertString(envelopeObj.authTag, "envelope.authTag"),
    aad: {
      conversationId: assertString(aad.conversationId, "envelope.aad.conversationId"),
      senderId: assertString(aad.senderId, "envelope.aad.senderId"),
      messageId,
      timestampBucket,
    },
    ratchet: {
      messageCounter: assertSafeInteger(ratchetObj.messageCounter, "envelope.ratchet.messageCounter", 1),
      receiveCounterHint: assertSafeInteger(ratchetObj.receiveCounterHint, "envelope.ratchet.receiveCounterHint", 0),
      keyEpoch: assertSafeInteger(ratchetObj.keyEpoch, "envelope.ratchet.keyEpoch", 0),
    },
  } as MessageEnvelope;

  return {
    receiverDeviceId,
    envelope,
    messageId,
    timestampBucket,
    ratchet: envelope.ratchet as RatchetMetadata,
  };
}

function serializeEnvelopeRecord(record: {
  id: string;
  conversationId: string;
  messageId: string;
  senderDeviceId: string;
  receiverDeviceId: string;
  keySessionRef: string;
  keyEpoch: number;
  messageCounter: number;
  receiveCounterHint: number;
  envelopeVersion: string;
  algorithmVersion: string;
  nonce: string;
  ciphertext: string;
  authTag: string;
  aadJson: string;
  ratchetJson: string | null;
  createdAt: string;
}): Record<string, unknown> {
  return {
    id: record.id,
    conversationId: record.conversationId,
    messageId: record.messageId,
    senderDeviceId: record.senderDeviceId,
    receiverDeviceId: record.receiverDeviceId,
    keySessionRef: record.keySessionRef,
    keyEpoch: record.keyEpoch,
    messageCounter: record.messageCounter,
    receiveCounterHint: record.receiveCounterHint,
    createdAt: record.createdAt,
    envelope: {
      envelopeVersion: record.envelopeVersion,
      algorithmVersion: record.algorithmVersion,
      senderDeviceId: record.senderDeviceId,
      keySessionRef: record.keySessionRef,
      nonce: record.nonce,
      ciphertext: record.ciphertext,
      authTag: record.authTag,
      aad: JSON.parse(record.aadJson),
      ratchet: record.ratchetJson ? JSON.parse(record.ratchetJson) : null,
    },
  };
}

function serializeDevice(device: {
  id: string;
  userId: string;
  installationId: string;
  deviceName: string;
  createdAt: Date;
  lastSeenAt: Date;
  revokedAt?: Date;
}): {
  deviceId: string;
  installationId: string;
  deviceName: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
  keyStatus: {
    present: boolean;
    algorithm: Record<string, unknown> | null;
    fingerprint: string | null;
    updatedAt: string | null;
  };
} {
  const key = deviceKeyRepository.findByDeviceIdAndUserId(device.id, device.userId);

  return {
    deviceId: device.id,
    installationId: device.installationId,
    deviceName: device.deviceName,
    createdAt: device.createdAt.toISOString(),
    lastSeenAt: device.lastSeenAt.toISOString(),
    revokedAt: device.revokedAt ? device.revokedAt.toISOString() : null,
    keyStatus: key
      ? {
          present: true,
          algorithm: key.algorithm,
          fingerprint: key.fingerprint,
          updatedAt: key.updatedAt.toISOString(),
        }
      : {
          present: false,
          algorithm: null,
          fingerprint: null,
          updatedAt: null,
        },
  };
}

function claimOneTimePrekey(params: {
  recipientUserId: string;
  recipientDeviceId: string;
  claimId: string;
  requesterUserId: string;
  requesterDeviceId: string;
}): { keyId: number; algorithm: string; publicKey: string; status: string } | null {
  db.exec("BEGIN IMMEDIATE TRANSACTION;");

  try {
    const existingClaim = db.prepare(
      `
        SELECT claim_id as claimId, recipient_device_id as recipientDeviceId, one_time_prekey_id as oneTimePrekeyId
        FROM prekey_claims
        WHERE requester_device_id = ?
          AND claim_id = ?
        LIMIT 1
      `,
    ).get(params.requesterDeviceId, params.claimId) as
      | { claimId: string; recipientDeviceId: string; oneTimePrekeyId: string | null }
      | undefined;

    if (existingClaim) {
      if (existingClaim.recipientDeviceId !== params.recipientDeviceId) {
        throw new BadRequestError("claimId already used for another recipient device");
      }

      if (!existingClaim.oneTimePrekeyId) {
        db.exec("COMMIT;");
        return null;
      }

      const existingPrekey = db.prepare(
        `
          SELECT key_id as keyId, algorithm, public_key as publicKey, status
          FROM device_one_time_prekeys
          WHERE id = ?
          LIMIT 1
        `,
      ).get(existingClaim.oneTimePrekeyId) as { keyId: number; algorithm: string; publicKey: string; status: string } | undefined;

      db.exec("COMMIT;");
      return existingPrekey ?? null;
    }

    const now = new Date().toISOString();

    const candidate = db.prepare(
      `
        SELECT id, key_id as keyId, algorithm, public_key as publicKey
        FROM device_one_time_prekeys
        WHERE device_id = ?
          AND user_id = ?
          AND status = 'unused'
        ORDER BY created_at ASC
        LIMIT 1
      `,
    ).get(params.recipientDeviceId, params.recipientUserId) as
      | { id: string; keyId: number; algorithm: string; publicKey: string }
      | undefined;

    if (!candidate) {
      db.prepare(
        `
          INSERT INTO prekey_claims (
            id,
            claim_id,
            requester_user_id,
            requester_device_id,
            recipient_user_id,
            recipient_device_id,
            one_time_prekey_id,
            created_at,
            consumed_at
          )
          VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL)
        `,
      ).run(
        randomUUID(),
        params.claimId,
        params.requesterUserId,
        params.requesterDeviceId,
        params.recipientUserId,
        params.recipientDeviceId,
        now,
      );

      db.exec("COMMIT;");
      return null;
    }

    db.prepare(
      `
        UPDATE device_one_time_prekeys
        SET status = 'used',
            reservation_id = ?,
            reserved_for_device_id = ?,
            claimed_by_user_id = ?,
            reserved_at = ?,
            used_at = ?
        WHERE id = ?
          AND status = 'unused'
      `,
    ).run(params.claimId, params.requesterDeviceId, params.requesterUserId, now, now, candidate.id);

    db.prepare(
      `
        INSERT INTO prekey_claims (
          id,
          claim_id,
          requester_user_id,
          requester_device_id,
          recipient_user_id,
          recipient_device_id,
          one_time_prekey_id,
          created_at,
          consumed_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
    ).run(
      randomUUID(),
      params.claimId,
      params.requesterUserId,
      params.requesterDeviceId,
      params.recipientUserId,
      params.recipientDeviceId,
      candidate.id,
      now,
      now,
    );

    db.exec("COMMIT;");

    return {
      keyId: candidate.keyId,
      algorithm: candidate.algorithm,
      publicKey: candidate.publicKey,
      status: "used",
    };
  } catch (error) {
    db.exec("ROLLBACK;");
    throw error;
  }
}

function prekeysFeatureDisabledResponse(res: ServerResponse): void {
  sendJson(res, 404, {
    code: "FEATURE_DISABLED",
    message: "Prekey endpoints are disabled on this server",
    meta: buildResponseMeta(),
  });
}

function logPrekeyBundleEvent(req: IncomingMessage, payload: Record<string, unknown>): void {
  const hasAuthorizationHeader = typeof req.headers.authorization === "string" && req.headers.authorization.trim().length > 0;
  const hasCookieHeader = typeof req.headers.cookie === "string" && req.headers.cookie.trim().length > 0;
  console.info("Prekey bundle request", {
    path: req.url ?? "",
    method: req.method ?? "",
    hasAuthorizationHeader,
    hasCookieHeader,
    requestDeviceId: getDeviceIdFromHeader(req),
    ...payload,
  });
}



const server = createServer(async (req, res) => {
  const requestUrl = new URL(req.url ?? "/", `http://localhost:${port}`);

  if (req.method === "GET" && webAppPaths.has(requestUrl.pathname)) {
    await serveEmbeddedWebApp(res);
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/health") {
    sendJson(res, 200, { status: "ok", meta: buildResponseMeta() });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/dev/ratchet/message-envelopes/delete") {
    if (!IS_DEV_OR_TEST_MODE) {
      sendJson(res, 403, { code: "DEV_ONLY_ENDPOINT", message: "This endpoint is only available in development/test mode." });
      return;
    }

    if (!isDevAdminRequest(req)) {
      sendJson(res, 403, { code: "FORBIDDEN", message: "Missing or invalid dev admin token." });
      return;
    }

    try {
      const body = await parseJsonBody(req);
      const payload = validateDevDeleteMessageEnvelopePayload(body);
      const result = "quarantineId" in payload
        ? ratchetSessionRepository.deleteEnvelopeAndOrderingForDebug({
            envelopeId: payload.quarantineId,
          })
        : ratchetSessionRepository.deleteLegacyEnvelopeRowsForReceiver({
            conversationId: payload.conversationId,
            receiverDeviceId: payload.receiverDeviceId,
            messageIdPattern: payload.messageId ?? payload.messageIdPattern,
            keySessionRefPattern: payload.keySessionRefPattern,
          });

      sendJson(res, 200, {
        ok: true,
        removedEnvelopes: result.removedEnvelopes,
        removedOrderingRows: result.removedOrderingRows,
      });
      return;
    } catch (error) {
      if (error instanceof BadRequestError) {
        sendJson(res, 400, { code: "VALIDATION_ERROR", message: error.message });
        return;
      }

      console.error("Unexpected error during dev envelope deletion", error);
      sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
      return;
    }
  }

  if (req.method === "POST" && requestUrl.pathname === "/auth/register") {
    try {
      const body = await parseJsonBody(req);
      const { username, displayName, password } = validateRegisterPayload(body);
      const passwordHash = hashPassword(password);

      const createdUser = userRepository.create({
        id: randomUUID(),
        username,
        displayName,
        passwordHash,
      });

      console.info("User registered", {
        userId: createdUser.id,
        username: createdUser.username,
        passwordHashLength: createdUser.passwordHash.length,
      });

      sendJson(res, 201, { id: createdUser.id, username: createdUser.username });
      return;
    } catch (error) {
      if (error instanceof DuplicateUsernameError) {
        sendJson(res, 409, { code: "USERNAME_TAKEN", message: "Username is already taken." });
        return;
      }

      if (error instanceof BadRequestError || error instanceof UserInputValidationError) {
        sendJson(res, 400, { code: "VALIDATION_ERROR", message: error.message });
        return;
      }

      if (error instanceof PasswordHashingError) {
        console.error("Password hashing failed during registration", error);
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
        return;
      }

      console.error("Unexpected error during registration", error);

      sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
      return;
    }
  }

  if (req.method === "POST" && requestUrl.pathname === "/auth/login") {
    try {
      const body = await parseJsonBody(req);
      const { username, password, installationId } = validateLoginPayload(body);
      const user = userRepository.getByUsername(username);

      if (!user) {
        logRouteEvent("/auth/login", "invalid_credentials", req, {
          userId: "unknown",
          deviceId: null,
          installationId,
        });
        sendJson(res, 401, { error: "INVALID_CREDENTIALS" });
        return;
      }

      const passwordIsValid = verifyPassword(password, user.passwordHash);

      if (!passwordIsValid) {
        logRouteEvent("/auth/login", "invalid_credentials", req, {
          userId: user.id,
          deviceId: null,
          installationId,
        });
        sendJson(res, 401, { error: "INVALID_CREDENTIALS" });
        return;
      }

      logRouteEvent("/auth/login", "success", req, {
        userId: user.id,
        deviceId: null,
        installationId,
      });

      const { accessToken, expiresIn } = createSessionToken(user);

      const responseBody = {
        tokenType: "Bearer",
        accessToken,
        expiresIn,
        user: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
        },
        meta: buildResponseMeta(),
      };

      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": buildSessionCookie(accessToken, expiresIn),
      });
      res.end(JSON.stringify(responseBody));
      return;
    } catch (error) {
      if (error instanceof Error) {
        logRouteEvent("/auth/login", "invalid_input", req, {
          userId: "unknown",
          deviceId: null,
          installationId: null,
        });
        sendJson(res, 400, { error: "invalid_input", message: error.message });
        return;
      }

      logRouteEvent("/auth/login", "internal_error", req, {
        userId: "unknown",
        deviceId: null,
        installationId: null,
      });

      sendJson(res, 500, { error: "internal_error", message: "internal server error" });
      return;
    }
  }


  if (req.method === "GET" && (requestUrl.pathname === "/users" || requestUrl.pathname === "/users/search")) {
    const session = requireAuth(req, res);

    if (!session) {
      return;
    }

    const { query, limit, cursor } = parseUserSearchParams(requestUrl);
    const result = userRepository.search({
      query,
      limit,
      cursor,
      excludeUserId: session.userId,
    });

    const usersWithPresence = result.users.map((entry) => {
      const presence = calculateUserPresenceFromDevices(deviceRepository.listActiveByUserId(entry.id));

      return {
        userId: entry.id,
        username: entry.username,
        displayName: entry.displayName,
        presence,
      };
    });

    sendJson(res, 200, {
      query,
      limit,
      cursor,
      nextCursor: result.nextCursor,
      users: usersWithPresence,
    });
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/conversations/summaries") {
    const session = requireAuth(req, res);

    if (!session) {
      return;
    }

    const conversations = listConversationSummariesForUser(session.userId)
      .map((summary) => {
        const conversationId = summary.conversationId.trim().toLowerCase();
        const username = typeof summary.username === "string" ? summary.username.trim().toLowerCase() : "";
        const displayName = typeof summary.displayName === "string" && summary.displayName.trim() ? summary.displayName.trim() : username;
        const updatedAt = typeof summary.updatedAt === "string" && summary.updatedAt.trim() ? summary.updatedAt : new Date().toISOString();

        return {
          conversationId,
          username,
          displayName,
          updatedAt,
        };
      })
      .filter((entry) => entry.conversationId);

    sendJson(res, 200, {
      conversations,
    });
    return;
  }

  if (req.method === "GET" && (requestUrl.pathname === "/me" || requestUrl.pathname === "/auth/me")) {
    const session = requireAuth(req, res);

    if (!session) {
      return;
    }

    const user = userRepository.getById(session.userId);

    if (!user) {
      sendJson(res, 404, { error: "USER_NOT_FOUND" });
      return;
    }

    sendJson(res, 200, {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      meta: buildResponseMeta(),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/devices/register") {
    const session = requireAuth(req, res);

    if (!session) {
      return;
    }

    try {
      const body = await parseJsonBody(req);
      const { deviceName, installationId } = validateDeviceRegisterPayload(body);

      const registrationResult = deviceRepository.createOrReturnActive({
        id: randomUUID(),
        userId: session.userId,
        installationId,
        deviceName,
      });

      const statusCode = registrationResult.created ? 201 : 200;
      const device = registrationResult.device;

      logRouteEvent("/devices/register", "success", req, {
        userId: session.userId,
        deviceId: device.id,
        installationId: device.installationId,
      });

      sendJson(res, statusCode, {
        ...serializeDevice(device),
        registered: true,
        isCurrentDevice: true,
        matchesInstallationId: true,
        created: registrationResult.created,
      });
      return;
    } catch (error) {
      if (error instanceof DeviceInputValidationError) {
        logRouteEvent("/devices/register", "invalid_input", req, {
          userId: session.userId,
          deviceId: null,
          installationId: null,
        });
        sendValidationError(res, [{ field: error.field, message: error.message }]);
        return;
      }

      if (error instanceof BadRequestError) {
        logRouteEvent("/devices/register", "invalid_input", req, {
          userId: session.userId,
          deviceId: null,
          installationId: null,
        });
        sendValidationError(res, [{ field: "body", message: error.message }]);
        return;
      }

      console.error("Unexpected error during device registration", error);
      logRouteEvent("/devices/register", "internal_error", req, {
        userId: session.userId,
        deviceId: null,
        installationId: null,
      });
      sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
      return;
    }
  }


  if (req.method === "POST") {
    const deviceKeysMatch = requestUrl.pathname.match(/^\/devices\/([^/]+)\/keys$/);

    if (deviceKeysMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "UNAUTHENTICATED",
        });
        return;
      }

      const device = deviceRepository.findActiveByIdAndUserId(deviceKeysMatch[1] ?? "", session.userId);

      if (!device) {
        sendJson(res, 404, { code: "DEVICE_NOT_FOUND", message: "Device not found." });
        return;
      }

      try {
        const body = await parseJsonBody(req);
        const payload = validateDeviceKeyPayload(body);
        const result = deviceKeyRepository.upsert({
          deviceId: device.id,
          userId: session.userId,
          publicKey: payload.publicKey,
          algorithm: payload.algorithm,
          fingerprint: payload.fingerprint,
        });

        sendJson(res, result.created ? 201 : 200, {
          deviceId: device.id,
          keyStatus: {
            present: true,
            algorithm: result.key.algorithm,
            fingerprint: result.key.fingerprint,
            updatedAt: result.key.updatedAt.toISOString(),
          },
          created: result.created,
        });
        return;
      } catch (error) {
        if (error instanceof DeviceInputValidationError) {
          sendValidationError(res, [{ field: error.field, message: error.message }]);
          return;
        }

        if (error instanceof BadRequestError) {
          sendValidationError(res, [{ field: "body", message: error.message }]);
          return;
        }

        console.error("Unexpected error during device key upsert", error);
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
        return;
      }
    }
  }


  if (req.method === "POST") {
    const devicePrekeysMatch = requestUrl.pathname.match(/^\/devices\/([^/]+)\/prekeys$/);

    if (devicePrekeysMatch) {
      if (!PREKEYS_ENABLED) {
        prekeysFeatureDisabledResponse(res);
        return;
      }

      const session = requireAuth(req, res);

      if (!session) {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "UNAUTHENTICATED",
        });
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
        return;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext || deviceContext.deviceId !== (devicePrekeysMatch[1] ?? "")) {
        sendJson(res, 409, {
          code: "DEVICE_CONTEXT_MISMATCH",
          message: "Provided deviceId does not match the authenticated user/device installation context",
          meta: buildResponseMeta(),
        });
        return;
      }

      try {
        const body = await parseJsonBody(req);
        const payload = validateDevicePrekeyUploadPayload(body);
        const now = new Date().toISOString();

        db.exec("BEGIN TRANSACTION;");

        db.prepare(
          `
            UPDATE device_signed_prekeys
            SET status = 'rotated', rotated_at = ?
            WHERE device_id = ?
              AND user_id = ?
              AND status = 'current'
          `,
        ).run(now, deviceContext.deviceId, session.userId);

        db.prepare(
          `
            INSERT INTO device_signed_prekeys (
              id,
              device_id,
              user_id,
              key_id,
              algorithm,
              public_key,
              signature,
              created_at,
              rotated_at,
              used_at,
              status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'current')
            ON CONFLICT(device_id, key_id) DO UPDATE SET
              algorithm = excluded.algorithm,
              public_key = excluded.public_key,
              signature = excluded.signature,
              status = 'current',
              rotated_at = NULL,
              used_at = NULL
          `,
        ).run(
          randomUUID(),
          deviceContext.deviceId,
          session.userId,
          payload.signedPrekey.keyId,
          payload.signedPrekey.algorithm,
          payload.signedPrekey.publicKey,
          payload.signedPrekey.signature,
          now,
        );

        const insertOneTime = db.prepare(
          `
            INSERT INTO device_one_time_prekeys (
              id,
              device_id,
              user_id,
              key_id,
              algorithm,
              public_key,
              created_at,
              reserved_at,
              used_at,
              status,
              reservation_id,
              reserved_for_device_id
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'unused', NULL, NULL)
            ON CONFLICT(device_id, key_id) DO UPDATE SET
              algorithm = excluded.algorithm,
              public_key = excluded.public_key,
              status = 'unused',
              reservation_id = NULL,
              reserved_for_device_id = NULL,
              reserved_at = NULL,
              used_at = NULL
          `,
        );

        for (const prekey of payload.oneTimePrekeys) {
          insertOneTime.run(randomUUID(), deviceContext.deviceId, session.userId, prekey.keyId, prekey.algorithm, prekey.publicKey, now);
        }

        db.exec("COMMIT;");

        const prekeyHealth = getDevicePrekeyHealth(session.userId, deviceContext.deviceId);

        sendJson(res, 200, {
          deviceId: deviceContext.deviceId,
          signedPrekey: {
            keyId: payload.signedPrekey.keyId,
            createdAt: now,
            status: "current",
          },
          oneTimePrekeys: {
            uploaded: payload.oneTimePrekeys.length,
            available: prekeyHealth.remainingUnusedOneTimePrekeys,
          },
          prekeyHealth,
          meta: buildResponseMeta(),
        });
        return;
      } catch (error) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // no transaction
        }

        if (error instanceof BadRequestError) {
          sendValidationError(res, [{ field: "body", message: error.message }]);
          return;
        }

        console.error("Unexpected error during prekey upload", error);
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error.", meta: buildResponseMeta() });
        return;
      }
    }
  }


  if (req.method === "POST") {
    const claimOneTimePrekeyMatch = requestUrl.pathname.match(/^\/users\/([^/]+)\/one-time-prekey\/claim$/);

    if (claimOneTimePrekeyMatch) {
      if (!PREKEYS_ENABLED) {
        prekeysFeatureDisabledResponse(res);
        return;
      }

      const session = requireAuth(req, res);

      if (!session) {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "UNAUTHENTICATED",
        });
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
        return;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext) {
        sendJson(res, deviceContext.error.status, {
          code: deviceContext.error.code,
          message: deviceContext.error.message,
          meta: buildResponseMeta(),
        });
        return;
      }

      logPrekeyBundleEvent(req, {
        outcome: "validated_sender_context",
        code: "SENDER_DEVICE_CONTEXT_RESOLVED",
        installationId,
        claimId,
        senderDeviceId: deviceContext.deviceId,
      });

      const username = decodeURIComponent(claimOneTimePrekeyMatch[1] ?? "").trim();
      const recipientUser = userRepository.getByUsername(username);

      if (!recipientUser) {
        sendJson(res, 404, { code: "USER_NOT_FOUND", message: "User not found.", meta: buildResponseMeta() });
        return;
      }

      try {
        const body = await parseJsonBody(req);
        const payload = validateOneTimePrekeyClaimPayload(body);

        const recipientDevice = deviceRepository.findActiveByIdAndUserId(payload.recipientDeviceId, recipientUser.id);

        if (!recipientDevice) {
          sendJson(res, 404, {
            code: "RECIPIENT_DEVICE_NOT_FOUND",
            message: "Recipient device not found.",
            meta: buildResponseMeta(),
          });
          return;
        }

        const oneTimePrekey = claimOneTimePrekey({
          recipientUserId: recipientUser.id,
          recipientDeviceId: recipientDevice.id,
          claimId: payload.claimId,
          requesterUserId: session.userId,
          requesterDeviceId: deviceContext.deviceId,
        });

        sendJson(res, 200, {
          username: recipientUser.username,
          recipientDeviceId: recipientDevice.id,
          claimId: payload.claimId,
          oneTimePrekey,
          meta: buildResponseMeta(),
        });
        return;
      } catch (error) {
        if (error instanceof BadRequestError) {
          sendValidationError(res, [{ field: "body", message: error.message }]);
          return;
        }

        console.error("Unexpected error during one-time prekey claim", error);
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error.", meta: buildResponseMeta() });
        return;
      }
    }
  }

  if (req.method === "GET") {
    const userPrekeyBundleMatch = requestUrl.pathname.match(/^\/users\/([^/]+)\/prekey-bundle$/);

    if (userPrekeyBundleMatch) {
      if (!PREKEYS_ENABLED) {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "PREKEYS_DISABLED",
        });
        prekeysFeatureDisabledResponse(res);
        return;
      }

      const session = requireAuth(req, res);

      if (!session) {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "UNAUTHENTICATED",
        });
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "INSTALLATION_ID_REQUIRED",
        });
        sendJson(res, 400, {
          code: "INSTALLATION_ID_REQUIRED",
          message: "installationId query param is required",
          errors: [{ field: "installationId", message: "installationId query param is required" }],
          meta: buildResponseMeta(),
        });
        return;
      }

      let claimId: string;

      try {
        claimId = validatePrekeyClaimId(requestUrl.searchParams.get("claimId"));
      } catch (error) {
        if (error instanceof BadRequestError) {
          logPrekeyBundleEvent(req, {
            outcome: "rejected",
            code: "INVALID_CLAIM_ID",
            installationId,
            claimId: requestUrl.searchParams.get("claimId") ?? null,
            detail: error.message,
          });
          sendJson(res, 400, {
            code: "INVALID_CLAIM_ID",
            message: error.message,
            errors: [{ field: "claimId", message: error.message }],
            meta: buildResponseMeta(),
          });
          return;
        }

        throw error;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext) {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "DEVICE_CONTEXT_MISMATCH",
          installationId,
          claimId,
          recipientDeviceId: requestUrl.searchParams.get("recipientDeviceId")?.trim() ?? "",
          detailCode: deviceContext.error.code,
        });
        sendJson(res, deviceContext.error.status, {
          code: "DEVICE_CONTEXT_MISMATCH",
          message: deviceContext.error.message,
          detailCode: deviceContext.error.code,
          meta: buildResponseMeta(),
        });
        return;
      }

      logPrekeyBundleEvent(req, {
        outcome: "validated_sender_context",
        code: "SENDER_DEVICE_CONTEXT_RESOLVED",
        installationId,
        claimId,
        senderDeviceId: deviceContext.deviceId,
      });

      const username = decodeURIComponent(userPrekeyBundleMatch[1] ?? "").trim();
      const recipientUser = userRepository.getByUsername(username);

      if (!recipientUser) {
        sendJson(res, 404, { code: "USER_NOT_FOUND", message: "User not found.", meta: buildResponseMeta() });
        return;
      }

      const requestedRecipientDeviceId = requestUrl.searchParams.get("recipientDeviceId")?.trim() ?? "";
      const recipientDevices = deviceRepository.listActiveByUserId(recipientUser.id);
      const recipientDevice = requestedRecipientDeviceId
        ? recipientDevices.find((device) => device.id === requestedRecipientDeviceId)
        : recipientDevices[0];

      if (!recipientDevice) {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "RECIPIENT_DEVICE_NOT_FOUND",
          installationId,
          claimId,
          recipientDeviceId: requestedRecipientDeviceId,
        });
        sendJson(res, 404, {
          code: "RECIPIENT_DEVICE_NOT_FOUND",
          message: "Recipient device not found.",
          meta: buildResponseMeta(),
        });
        return;
      }

      logPrekeyBundleEvent(req, {
        outcome: "validated_recipient_context",
        code: "RECIPIENT_DEVICE_FOUND",
        installationId,
        claimId,
        recipientDeviceId: recipientDevice.id,
      });

      const identityKey = deviceKeyRepository.findByDeviceIdAndUserId(recipientDevice.id, recipientUser.id);

      const signedPrekey = db.prepare(
        `
          SELECT id, key_id as keyId, algorithm, public_key as publicKey, signature, created_at as createdAt, status
          FROM device_signed_prekeys
          WHERE device_id = ?
            AND user_id = ?
            AND status = 'current'
          LIMIT 1
        `,
      ).get(recipientDevice.id, recipientUser.id) as
        | { id: string; keyId: number; algorithm: string; publicKey: string; signature: string; createdAt: string; status: string }
        | undefined;

      if (signedPrekey) {
        db.prepare(
          `
            UPDATE device_signed_prekeys
            SET served_count = served_count + 1,
                last_served_at = ?
            WHERE id = ?
          `,
        ).run(new Date().toISOString(), signedPrekey.id);
      } else {
        logPrekeyBundleEvent(req, {
          outcome: "rejected",
          code: "RECIPIENT_SIGNED_PREKEY_MISSING",
          installationId,
          claimId,
          recipientDeviceId: recipientDevice.id,
        });
        sendJson(res, 409, {
          code: "RECIPIENT_SIGNED_PREKEY_MISSING",
          message: "Recipient device is missing a current signed prekey.",
          meta: buildResponseMeta(),
        });
        return;
      }

      let oneTimePrekey: { keyId: number; algorithm: string; publicKey: string; status: string } | null;

      try {
        oneTimePrekey = claimOneTimePrekey({
          recipientUserId: recipientUser.id,
          recipientDeviceId: recipientDevice.id,
          claimId,
          requesterUserId: session.userId,
          requesterDeviceId: deviceContext.deviceId,
        });
      } catch (error) {
        if (error instanceof BadRequestError) {
          logPrekeyBundleEvent(req, {
            outcome: "rejected",
            code: "INVALID_CLAIM_ID",
            installationId,
            claimId,
            recipientDeviceId: recipientDevice.id,
            detail: error.message,
          });
          sendValidationError(res, [{ field: "claimId", message: error.message }]);
          return;
        }

        throw error;
      }

      logPrekeyBundleEvent(req, {
        outcome: "success",
        code: "OK",
        installationId,
        claimId,
        recipientDeviceId: recipientDevice.id,
      });
      sendJson(res, 200, {
        username: recipientUser.username,
        recipientDeviceId: recipientDevice.id,
        claimId,
        identityKey: identityKey
          ? {
              publicKey: identityKey.publicKey,
              algorithm: identityKey.algorithm,
              fingerprint: identityKey.fingerprint,
              updatedAt: identityKey.updatedAt.toISOString(),
            }
          : null,
        signedPrekey: signedPrekey
          ? {
              keyId: signedPrekey.keyId,
              algorithm: signedPrekey.algorithm,
              publicKey: signedPrekey.publicKey,
              signature: signedPrekey.signature,
              createdAt: signedPrekey.createdAt,
              status: signedPrekey.status,
            }
          : null,
        oneTimePrekey,
        meta: buildResponseMeta(),
      });
      return;
    }
  }

  if (req.method === "GET") {
    const userDeviceKeysMatch = requestUrl.pathname.match(/^\/users\/([^/]+)\/devices\/keys$/);

    if (userDeviceKeysMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      const username = decodeURIComponent(userDeviceKeysMatch[1] ?? "").trim();

      if (!username) {
        sendValidationError(res, [{ field: "username", message: "username path param is required" }]);
        return;
      }

      const user = userRepository.getByUsername(username);

      if (!user) {
        sendJson(res, 404, { code: "USER_NOT_FOUND", message: "User not found." });
        return;
      }

      const activeDevices = deviceRepository.listActiveByUserId(user.id);
      const activeDevicesById = new Map(activeDevices.map((device) => [device.id, device]));
      const now = new Date();
      const publicKeys = deviceKeyRepository
        .listPublicByDeviceIdsAndUserId(
          activeDevices.map((device) => device.id),
          user.id,
        )
        .map((key) => {
          const matchingDevice = activeDevicesById.get(key.deviceId);
          return {
            deviceId: key.deviceId,
            publicKey: key.publicKey,
            algorithm: key.algorithm,
            fingerprint: key.fingerprint,
            updatedAt: key.updatedAt.toISOString(),
            lastSeenAt: matchingDevice?.lastSeenAt?.toISOString() ?? null,
            createdAt: matchingDevice?.createdAt?.toISOString(),
            isLikelyCurrent: matchingDevice ? isLikelyCurrentRecipientDevice(matchingDevice.lastSeenAt, now) : false,
          };
        });

      sendJson(res, 200, {
        username: user.username,
        keys: publicKeys,
        count: publicKeys.length,
      });
      return;
    }
  }

  if (req.method === "GET" && requestUrl.pathname === "/devices/current") {
    const session = requireAuth(req, res);

    if (!session) {
      return;
    }

    const installationId = requestUrl.searchParams.get("installationId")?.trim();

    if (!installationId) {
      sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
      return;
    }

    const device = deviceRepository.findActiveByUserIdAndInstallationId(session.userId, installationId);

    sendJson(res, 200, {
      registered: Boolean(device),
      isCurrentDevice: Boolean(device),
      matchesInstallationId: Boolean(device),
      device: device
        ? {
            ...serializeDevice(device),
          }
        : null,
      deviceId: device?.id ?? null,
      prekeyHealth: device && PREKEYS_ENABLED ? getDevicePrekeyHealth(session.userId, device.id) : null,
      meta: buildResponseMeta(),
    });
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/devices/mine") {
    const session = requireAuth(req, res);

    if (!session) {
      return;
    }

    const installationId = requestUrl.searchParams.get("installationId")?.trim();

    if (!installationId) {
      sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
      return;
    }

    const deviceContext = resolveDeviceContext(req, session.userId, installationId);

    if ("error" in deviceContext) {
      logRouteEvent("/devices/mine", "device_context_mismatch", req, {
        userId: session.userId,
        deviceId: getDeviceIdFromHeader(req),
        installationId,
      });
      sendJson(res, deviceContext.error.status, {
        code: deviceContext.error.code,
        message: deviceContext.error.message,
      });
      return;
    }

    const activeDevices = deviceRepository.listActiveByUserId(session.userId);
    touchDeviceLastSeen(deviceContext.deviceId);

    const deviceKeysById = deviceKeyRepository.listByDeviceIdsAndUserId(activeDevices.map((device) => device.id), session.userId);

    const devices = activeDevices.map((device) => {
      const key = deviceKeysById.get(device.id);

      return {
        deviceId: device.id,
        deviceName: device.deviceName,
        createdAt: device.createdAt.toISOString(),
        lastSeenAt: device.lastSeenAt.toISOString(),
        isCurrentDevice: device.id === deviceContext.deviceId,
        keyStatus: key
          ? {
              present: true,
              algorithm: key.algorithm,
              fingerprint: key.fingerprint,
              updatedAt: key.updatedAt.toISOString(),
            }
          : {
              present: false,
              algorithm: null,
              fingerprint: null,
              updatedAt: null,
            },
      };
    });

    sendJson(res, 200, {
      devices,
      count: devices.length,
      empty: devices.length === 0,
      message: devices.length === 0 ? "No active devices found for this user." : undefined,
    });
    return;
  }

  if (req.method === "POST") {
    const conversationHandshakeMatch = requestUrl.pathname.match(/^\/conversations\/([^/]+)\/handshake$/);
    const conversationAckMatch = requestUrl.pathname.match(/^\/conversations\/([^/]+)\/messages\/ack$/);

    if (conversationHandshakeMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
        return;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext) {
        sendJson(res, deviceContext.error.status, {
          code: deviceContext.error.code,
          message: deviceContext.error.message,
        });
        return;
      }

      touchDeviceLastSeen(deviceContext.deviceId);

      try {
        const body = await parseJsonBody(req);
        const { recipientDeviceId, handshakeId, stage, payload } = validateHandshakeEventPayload(body);
        const conversationId = decodeURIComponent(conversationHandshakeMatch[1] ?? "").trim();

        if (!conversationId) {
          throw new BadRequestError("conversation id is required");
        }

        if (recipientDeviceId === deviceContext.deviceId) {
          throw new BadRequestError("recipientDeviceId must not match sender device");
        }

        const recipientDevice = deviceRepository.findActiveById(recipientDeviceId);

        if (!recipientDevice) {
          sendJson(res, 404, { code: "RECEIVER_DEVICE_NOT_FOUND", message: "Receiver device not found." });
          return;
        }

        const createdAt = new Date().toISOString();
        db.prepare(
          `
            INSERT INTO handshake_events (
              id,
              conversation_id,
              sender_device_id,
              recipient_device_id,
              handshake_id,
              stage,
              payload_json,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `,
        ).run(randomUUID(), conversationId, deviceContext.deviceId, recipientDeviceId, handshakeId, stage, JSON.stringify(payload), createdAt);

        sendJson(res, 201, {
          ack: "stored",
          conversationId,
          senderDeviceId: deviceContext.deviceId,
          recipientDeviceId,
          handshakeId,
          stage,
          createdAt,
        });
        return;
      } catch (error) {
        if (error instanceof BadRequestError) {
          sendValidationError(res, [{ field: "body", message: error.message }]);
          return;
        }

        console.error("Unexpected error storing handshake event", error);
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
        return;
      }
    }

    if (conversationAckMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
        return;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext) {
        sendJson(res, deviceContext.error.status, {
          code: deviceContext.error.code,
          message: deviceContext.error.message,
        });
        return;
      }

      touchDeviceLastSeen(deviceContext.deviceId);

      try {
        const body = await parseJsonBody(req);
        const conversationId = decodeURIComponent(conversationAckMatch[1] ?? "").trim();
        const cursorToken = typeof body?.cursor === "string" ? body.cursor.trim() : "";

        if (!conversationId) {
          throw new BadRequestError("conversation id is required");
        }

        if (!cursorToken) {
          throw new BadRequestError("cursor is required");
        }

        const committedCursor = ratchetSessionRepository.commitDeliveryCursorFromToken({
          receiverDeviceId: deviceContext.deviceId,
          conversationId,
          cursorToken,
        });

        sendJson(res, 200, {
          ack: "committed",
          receiverDeviceId: committedCursor.receiverDeviceId,
          senderDeviceId: committedCursor.senderDeviceId,
          conversationId: committedCursor.conversationId,
          cursor: Buffer.from(JSON.stringify(committedCursor), "utf-8").toString("base64url"),
          updatedAt: committedCursor.updatedAt,
        });
        return;
      } catch (error) {
        if (error instanceof BadRequestError) {
          sendValidationError(res, [{ field: "body", message: error.message }]);
          return;
        }

        if (error instanceof Error && error.message.includes("cursor")) {
          sendValidationError(res, [{ field: "cursor", message: "Invalid cursor token." }]);
          return;
        }

        console.error("Unexpected error committing encrypted envelope cursor", error);
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
        return;
      }
    }

    const conversationMessageMatch = requestUrl.pathname.match(/^\/conversations\/([^/]+)\/messages$/);

    if (conversationMessageMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
        return;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext) {
        sendJson(res, deviceContext.error.status, {
          code: deviceContext.error.code,
          message: deviceContext.error.message,
        });
        return;
      }

      touchDeviceLastSeen(deviceContext.deviceId);

      try {
        const body = await parseJsonBody(req);
        const { receiverDeviceId, envelope, messageId, timestampBucket, ratchet } = validateEncryptedEnvelopePayload(body);
        const conversationId = decodeURIComponent(conversationMessageMatch[1] ?? "").trim();
        console.info("[message-store-query]", {
          conversationId,
          receiverDeviceId,
          senderDeviceId: deviceContext.deviceId,
          messageId,
          keySessionRef: envelope?.keySessionRef || "",
        });
        console.info("[message-post-correlation]", {
          conversationId,
          messageId,
          receiverDeviceId,
        });

        if (!conversationId) {
          throw new BadRequestError("conversation id is required");
        }

        if (receiverDeviceId === deviceContext.deviceId) {
          throw new BadRequestError("receiverDeviceId must not match sender device");
        }

        const receiverDevice = deviceRepository.findActiveById(receiverDeviceId);

        if (!receiverDevice) {
          sendJson(res, 404, { code: "RECEIVER_DEVICE_NOT_FOUND", message: "Receiver device not found." });
          return;
        }

        if (envelope.aad.conversationId !== conversationId) {
          throw new BadRequestError("immutable metadata mismatch: conversationId");
        }

        if (envelope.senderDeviceId !== deviceContext.deviceId) {
          throw new BadRequestError("immutable metadata mismatch: senderDeviceId");
        }

        if (envelope.aad.senderId !== deviceContext.deviceId) {
          throw new BadRequestError("immutable metadata mismatch: aad.senderId");
        }

        if (envelope.aad.messageId !== messageId) {
          throw new BadRequestError("immutable metadata mismatch: messageId");
        }

        if (envelope.aad.timestampBucket !== timestampBucket) {
          throw new BadRequestError("immutable metadata mismatch: timestampBucket");
        }

        if (envelope.keySessionRef.trim().length === 0) {
          throw new BadRequestError("envelope.keySessionRef is required");
        }

        console.info("[message-store-attempt]", {
          conversationId,
          senderDeviceId: deviceContext.deviceId,
          receiverDeviceId,
          messageId,
          keySessionRef: envelope.keySessionRef,
        });

        const existingEnvelope = ratchetSessionRepository.findEncryptedEnvelopeByMessage({
          conversationId,
          keySessionRef: envelope.keySessionRef,
          receiverDeviceId,
          messageId,
        });

        if (
          !existingEnvelope &&
          ratchetSessionRepository.isMessageCounterReplay({
            receiverDeviceId,
            senderDeviceId: deviceContext.deviceId,
            keySessionRef: envelope.keySessionRef,
            messageCounter: ratchet.messageCounter,
          })
        ) {
          sendJson(res, 409, {
            code: "MESSAGE_COUNTER_REPLAY",
            message: "messageCounter already recorded for this sender/receiver session",
          });
          return;
        }

        const storeResult = ratchetSessionRepository.storeEncryptedEnvelope({
          conversationId,
          messageId,
          senderDeviceId: deviceContext.deviceId,
          receiverDeviceId,
          keySessionRef: envelope.keySessionRef,
          keyEpoch: ratchet.keyEpoch,
          messageCounter: ratchet.messageCounter,
          receiveCounterHint: ratchet.receiveCounterHint,
          envelopeVersion: envelope.envelopeVersion,
          algorithmVersion: envelope.algorithmVersion,
          nonce: envelope.nonce,
          ciphertext: envelope.ciphertext,
          authTag: envelope.authTag,
          aadJson: JSON.stringify(envelope.aad),
          ratchetJson: envelope.ratchet ? JSON.stringify(envelope.ratchet) : null,
        });

        if (storeResult.storeStatus === "inserted/new") {
          ratchetSessionRepository.recordDeliveryMetadata({
            conversationId,
            messageId,
            senderDeviceId: deviceContext.deviceId,
            receiverDeviceId,
            keySessionRef: envelope.keySessionRef,
            keyEpoch: ratchet.keyEpoch,
            messageCounter: ratchet.messageCounter,
            receiveCounterHint: ratchet.receiveCounterHint,
          });
        }

        const isIdempotent = storeResult.storeStatus === "duplicate/idempotent";
        const statusCode = isIdempotent ? 200 : 201;

        console.info("[message-store-result]", {
          conversationId,
          senderDeviceId: deviceContext.deviceId,
          receiverDeviceId,
          messageId,
          keySessionRef: envelope.keySessionRef,
          storeOutcome: storeResult.storeStatus,
        });

        sendJson(res, statusCode, {
          ack: "stored",
          idempotent: isIdempotent,
          storeStatus: storeResult.storeStatus,
          storedMessageId: storeResult.record.messageId,
          serverTimestamp: storeResult.record.createdAt,
          conversationId,
          receiverDeviceId,
        });
        return;
      } catch (error) {
        if (error instanceof BadRequestError || error instanceof MessageEnvelopeValidationError) {
          sendValidationError(res, [{ field: "body", message: error.message }]);
          return;
        }

        console.error("Unexpected error storing encrypted envelope", error);
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
        return;
      }
    }
  }

  if (req.method === "GET") {
    const conversationHandshakeMatch = requestUrl.pathname.match(/^\/conversations\/([^/]+)\/handshake$/);

    if (conversationHandshakeMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
        return;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext) {
        sendJson(res, deviceContext.error.status, {
          code: deviceContext.error.code,
          message: deviceContext.error.message,
        });
        return;
      }

      touchDeviceLastSeen(deviceContext.deviceId);

      const conversationId = decodeURIComponent(conversationHandshakeMatch[1] ?? "").trim();
      const senderDeviceId = requestUrl.searchParams.get("senderDeviceId")?.trim();
      const stage = requestUrl.searchParams.get("stage")?.trim();

      const rows = db
        .prepare(
          `
            SELECT
              id,
              conversation_id as conversationId,
              sender_device_id as senderDeviceId,
              recipient_device_id as recipientDeviceId,
              handshake_id as handshakeId,
              stage,
              payload_json as payloadJson,
              created_at as createdAt
            FROM handshake_events
            WHERE conversation_id = ?
              AND recipient_device_id = ?
              AND (? = '' OR sender_device_id = ?)
              AND (? = '' OR stage = ?)
            ORDER BY created_at ASC
          `,
        )
        .all(conversationId, deviceContext.deviceId, senderDeviceId ?? "", senderDeviceId ?? "", stage ?? "", stage ?? "") as Array<{
        id: string;
        conversationId: string;
        senderDeviceId: string;
        recipientDeviceId: string;
        handshakeId: string;
        stage: string;
        payloadJson: string;
        createdAt: string;
      }>;

      sendJson(res, 200, {
        conversationId,
        recipientDeviceId: deviceContext.deviceId,
        count: rows.length,
        events: rows.map((row) => ({
          id: row.id,
          conversationId: row.conversationId,
          senderDeviceId: row.senderDeviceId,
          recipientDeviceId: row.recipientDeviceId,
          handshakeId: row.handshakeId,
          stage: row.stage,
          payload: JSON.parse(row.payloadJson),
          createdAt: row.createdAt,
        })),
      });
      return;
    }

    const conversationMessageMatch = requestUrl.pathname.match(/^\/conversations\/([^/]+)\/messages$/);

    if (conversationMessageMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
        return;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext) {
        sendJson(res, deviceContext.error.status, {
          code: deviceContext.error.code,
          message: deviceContext.error.message,
        });
        return;
      }

      touchDeviceLastSeen(deviceContext.deviceId);

      const conversationId = decodeURIComponent(conversationMessageMatch[1] ?? "").trim();
      // senderDeviceId is optional: applying it can narrow reads to one sender device and
      // may hide valid envelopes in multi-device sender scenarios.
      const senderDeviceId = requestUrl.searchParams.get("senderDeviceId")?.trim();

      const cursorToken = requestUrl.searchParams.get("cursor")?.trim();
      const consume = requestUrl.searchParams.get("consume")?.trim().toLowerCase() !== "false";

      try {
        console.info("[message-list-query]", {
          conversationId,
          receiverDeviceId: deviceContext.deviceId,
          senderDeviceId: senderDeviceId || undefined,
          cursorToken: cursorToken || undefined,
          consume,
        });

        const result = ratchetSessionRepository.listEncryptedEnvelopesForReceiver({
          receiverDeviceId: deviceContext.deviceId,
          conversationId,
          senderDeviceId: senderDeviceId || undefined,
          cursorToken: cursorToken || undefined,
          consume,
        });

        console.info("[message-list-result]", {
          conversationId,
          receiverDeviceId: deviceContext.deviceId,
          senderDeviceId: senderDeviceId || undefined,
          rowCount: result.envelopes.length,
          consume,
        });
        console.info("[message-list-correlation]", {
          conversationId,
          messageIds: result.envelopes.map((envelope) => envelope.messageId),
          receiverDeviceId: deviceContext.deviceId,
          senderDeviceIdFilter: senderDeviceId || undefined,
          rowCount: result.envelopes.length,
        });

        sendJson(res, 200, {
          conversationId,
          receiverDeviceId: deviceContext.deviceId,
          count: result.envelopes.length,
          cursor: result.nextCursorToken,
          envelopes: result.envelopes.map((envelope) => serializeEnvelopeRecord(envelope)),
        });
        return;
      } catch (error) {
        if (error instanceof Error && error.message.includes("cursor")) {
          sendValidationError(res, [{ field: "cursor", message: "Invalid cursor token." }]);
          return;
        }

        throw error;
      }
    }

    const inboxMatch = requestUrl.pathname.match(/^\/devices\/([^/]+)\/inbox$/);

    if (inboxMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      const installationId = requestUrl.searchParams.get("installationId")?.trim();

      if (!installationId) {
        sendValidationError(res, [{ field: "installationId", message: "installationId query param is required" }]);
        return;
      }

      const deviceContext = resolveDeviceContext(req, session.userId, installationId);

      if ("error" in deviceContext) {
        sendJson(res, deviceContext.error.status, {
          code: deviceContext.error.code,
          message: deviceContext.error.message,
        });
        return;
      }

      touchDeviceLastSeen(deviceContext.deviceId);

      const requestedDeviceId = (inboxMatch[1] ?? "").trim();

      if (requestedDeviceId !== deviceContext.deviceId) {
        sendJson(res, 409, {
          code: "DEVICE_CONTEXT_MISMATCH",
          message: "Provided deviceId does not match the authenticated user/device installation context",
        });
        return;
      }

      const conversationId = requestUrl.searchParams.get("conversationId")?.trim();
      // Optional filter. Prefer omitting this when callers need envelopes across sender devices.
      const senderDeviceId = requestUrl.searchParams.get("senderDeviceId")?.trim();

      const cursorToken = requestUrl.searchParams.get("cursor")?.trim();
      const consume = requestUrl.searchParams.get("consume")?.trim().toLowerCase() !== "false";

      try {
        const result = ratchetSessionRepository.listEncryptedEnvelopesForReceiver({
          receiverDeviceId: requestedDeviceId,
          conversationId: conversationId || undefined,
          senderDeviceId: senderDeviceId || undefined,
          cursorToken: cursorToken || undefined,
          consume,
        });

        console.info("[device-inbox-poll-correlation]", {
          localDeviceId: deviceContext.deviceId,
          responseReceiverDeviceId: requestedDeviceId,
          count: result.envelopes.length,
        });

        sendJson(res, 200, {
          receiverDeviceId: requestedDeviceId,
          count: result.envelopes.length,
          cursor: result.nextCursorToken,
          envelopes: result.envelopes.map((envelope) => serializeEnvelopeRecord(envelope)),
        });
        return;
      } catch (error) {
        if (error instanceof Error && error.message.includes("cursor")) {
          sendValidationError(res, [{ field: "cursor", message: "Invalid cursor token." }]);
          return;
        }

        throw error;
      }
    }
  }

  if (req.method === "PATCH") {
    const deviceRenameMatch = requestUrl.pathname.match(/^\/devices\/([^/]+)$/);

    if (deviceRenameMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      try {
        const body = await parseJsonBody(req);
        const { deviceName } = validateDeviceRenamePayload(body);
        const renamedDevice = deviceRepository.renameActiveByIdAndUserId(deviceRenameMatch[1] ?? "", session.userId, deviceName);

        if (!renamedDevice) {
          sendJson(res, 404, { code: "DEVICE_NOT_FOUND", message: "Device not found." });
          return;
        }

        logRouteEvent("/devices/:id", "success", req, {
          userId: session.userId,
          deviceId: renamedDevice.id,
          installationId: renamedDevice.installationId,
        });

        sendJson(res, 200, {
          ...serializeDevice(renamedDevice),
          renamed: true,
        });
        return;
      } catch (error) {
        if (error instanceof DeviceInputValidationError) {
          logRouteEvent("/devices/:id", "invalid_input", req, {
            userId: session.userId,
            deviceId: deviceRenameMatch[1] ?? null,
            installationId: null,
          });
          sendValidationError(res, [{ field: error.field, message: error.message }]);
          return;
        }

        if (error instanceof BadRequestError) {
          logRouteEvent("/devices/:id", "invalid_input", req, {
            userId: session.userId,
            deviceId: deviceRenameMatch[1] ?? null,
            installationId: null,
          });
          sendValidationError(res, [{ field: "body", message: error.message }]);
          return;
        }

        console.error("Unexpected error during device rename", error);
        logRouteEvent("/devices/:id", "internal_error", req, {
          userId: session.userId,
          deviceId: deviceRenameMatch[1] ?? null,
          installationId: null,
        });
        sendJson(res, 500, { code: "INTERNAL_ERROR", message: "Internal server error." });
        return;
      }
    }
  }

  if (req.method === "POST" || req.method === "DELETE") {
    const revokeMatch = req.method === "POST" ? requestUrl.pathname.match(/^\/devices\/([^/]+)\/revoke$/) : requestUrl.pathname.match(/^\/devices\/([^/]+)$/);

    if (revokeMatch) {
      const session = requireAuth(req, res);

      if (!session) {
        return;
      }

      const revokedDevice = deviceRepository.revokeByIdAndUserId(revokeMatch[1] ?? "", session.userId);

      if (!revokedDevice) {
        sendJson(res, 404, { code: "DEVICE_NOT_FOUND", message: "Device not found." });
        return;
      }

      logRouteEvent("/devices/:id/revoke", "success", req, {
        userId: session.userId,
        deviceId: revokedDevice.id,
        installationId: revokedDevice.installationId,
      });

      sendJson(res, 200, {
        ...serializeDevice(revokedDevice),
        revoked: true,
      });
      return;
    }
  }


  sendJson(res, 404, { error: "Not Found" });
});

server.listen(port, host, () => {
  console.log(`API listening on http://${host}:${port} (host="${host}")`);
});
