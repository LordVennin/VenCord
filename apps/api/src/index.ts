import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { promisify } from "node:util";

import { createSessionToken } from "./auth.ts";
import { DuplicateUsernameError, UserInputValidationError, UserTable } from "./models/user.ts";

const port = Number(process.env.PORT ?? 3001);
const userTable = new UserTable();
const execFileAsync = promisify(execFile);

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

async function hashPasswordWithBcrypt(password: string): Promise<string> {
  const script = [
    "import crypt",
    "import sys",
    "password = sys.argv[1]",
    "print(crypt.crypt(password, crypt.mksalt(crypt.METHOD_BLOWFISH)))",
  ].join("\n");

  try {
    const { stdout } = await execFileAsync("python3", ["-c", script, password], {
      maxBuffer: 1024 * 1024,
    });

    const passwordHash = stdout.trim();

    if (!passwordHash.startsWith("$2") || passwordHash.length < 32) {
      throw new PasswordHashingError();
    }

    return passwordHash;
  } catch {
    throw new PasswordHashingError();
  }
}

async function verifyPasswordWithBcrypt(password: string, passwordHash: string): Promise<boolean> {
  const script = [
    "import crypt",
    "import sys",
    "password = sys.argv[1]",
    "password_hash = sys.argv[2]",
    "print('1' if crypt.crypt(password, password_hash) == password_hash else '0')",
  ].join("\n");

  try {
    const { stdout } = await execFileAsync("python3", ["-c", script, password, passwordHash], {
      maxBuffer: 1024 * 1024,
    });

    return stdout.trim() === "1";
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
      const passwordHash = await hashPasswordWithBcrypt(password);

      const createdUser = userTable.create({
        id: randomUUID(),
        username,
        displayName,
        passwordHash,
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
      const user = userTable.getByUsername(username);

      if (!user) {
        sendJson(res, 401, { error: "INVALID_CREDENTIALS" });
        return;
      }

      const passwordIsValid = await verifyPasswordWithBcrypt(password, user.passwordHash);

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

  sendJson(res, 404, { error: "Not Found" });
});

server.listen(port, () => {
  console.log(`API listening on http://localhost:${port}`);
});
