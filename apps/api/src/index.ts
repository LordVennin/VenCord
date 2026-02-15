import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { createSessionToken, requireAuth } from "./auth.ts";
import { createDatabase } from "./db.ts";
import { DeviceInputValidationError, DeviceRepository } from "./models/device.ts";
import { DeviceKeyRepository } from "./models/deviceKey.ts";
import { DuplicateUsernameError, UserInputValidationError, UserRepository } from "./models/user.ts";

const rawHost = (process.env.API_HOST ?? process.env.HOST ?? "0.0.0.0").trim();
const host = rawHost || "0.0.0.0";
const port = Number((process.env.API_PORT ?? process.env.PORT ?? "3001").trim());
const db = createDatabase();
const userRepository = new UserRepository(db);
const deviceRepository = new DeviceRepository(db);
const deviceKeyRepository = new DeviceKeyRepository(db);

const PASSWORD_HASHING_ALGORITHM = "scrypt";
const SALT_BYTES = 16;
const KEY_BYTES = 64;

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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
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

function sendValidationError(res: ServerResponse, details: ValidationErrorDetail[], defaultMessage = "Validation failed"): void {
  sendJson(res, 400, {
    code: "VALIDATION_ERROR",
    message: defaultMessage,
    errors: details,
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


const server = createServer(async (req, res) => {
  const requestUrl = new URL(req.url ?? "/", `http://localhost:${port}`);

  if (req.method === "GET" && requestUrl.pathname === "/health") {
    sendJson(res, 200, { status: "ok" });
    return;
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

      sendJson(res, 200, {
        tokenType: "Bearer",
        accessToken,
        expiresIn,
        user: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
        },
      });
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


  if (req.method === "GET" && requestUrl.pathname === "/me") {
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
