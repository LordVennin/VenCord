import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { createSessionToken, requireAuth } from "./auth.ts";
import { createDatabase } from "./db.ts";
import { DuplicateUsernameError, UserInputValidationError, UserRepository } from "./models/user.ts";

const port = Number(process.env.PORT ?? 3001);
const db = createDatabase();
const userRepository = new UserRepository(db);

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

type RegisterRequestBody = {
  username?: unknown;
  displayName?: unknown;
  password?: unknown;
};

type LoginRequestBody = {
  username?: unknown;
  password?: unknown;
};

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

function validateLoginPayload(body: unknown): { username: string; password: string } {
  if (!body || typeof body !== "object") {
    throw new Error("request body must be an object");
  }

  const { username, password } = body as LoginRequestBody;

  if (typeof username !== "string" || !username.trim()) {
    throw new Error("username is required and must be a non-empty string");
  }

  if (typeof password !== "string" || !password) {
    throw new Error("password is required and must be a non-empty string");
  }

  return { username, password };
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    sendJson(res, 200, { status: "ok" });
    return;
  }

  if (req.method === "POST" && req.url === "/auth/register") {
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

  if (req.method === "POST" && req.url === "/auth/login") {
    try {
      const body = await parseJsonBody(req);
      const { username, password } = validateLoginPayload(body);
      const user = userRepository.getByUsername(username);

      if (!user) {
        sendJson(res, 401, { error: "INVALID_CREDENTIALS" });
        return;
      }

      const passwordIsValid = verifyPassword(password, user.passwordHash);

      if (!passwordIsValid) {
        sendJson(res, 401, { error: "INVALID_CREDENTIALS" });
        return;
      }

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
        sendJson(res, 400, { error: "invalid_input", message: error.message });
        return;
      }

      sendJson(res, 500, { error: "internal_error", message: "internal server error" });
      return;
    }
  }


  if (req.method === "GET" && req.url === "/me") {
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

  sendJson(res, 404, { error: "Not Found" });
});

server.listen(port, () => {
  console.log(`API listening on http://localhost:${port}`);
});
