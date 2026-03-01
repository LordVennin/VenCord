import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const API_PORT = 3902;
const API_BASE = `http://127.0.0.1:${API_PORT}`;

async function waitForServer(timeoutMs = 5000): Promise<void> {
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${API_BASE}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // server not up yet
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error("timed out waiting for API server");
}

test("POST /auth/login returns JWT payload and INVALID_CREDENTIALS for bad credentials", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });


  const embeddedLoginResponse = await fetch(`${API_BASE}/login`);
  assert.equal(embeddedLoginResponse.status, 200);
  const embeddedLoginHtml = await embeddedLoginResponse.text();
  assert.match(embeddedLoginHtml, /<title>Auth App<\/title>/);
  assert.match(embeddedLoginHtml, /id="root"/);

  const registerResponse = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "login_user",
      displayName: "Login User",
      password: "supersecret",
    }),
  });

  assert.equal(registerResponse.status, 201);

  const successResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "LOGIN_USER",
      password: "supersecret",
    }),
  });

  assert.equal(successResponse.status, 200);
  const sessionCookie = successResponse.headers.get("set-cookie") || "";
  assert.match(sessionCookie, /session_token=/);

  const successBody = (await successResponse.json()) as Record<string, unknown>;
  assert.equal(successBody.tokenType, "Bearer");
  assert.equal(typeof successBody.accessToken, "string");
  assert.equal(typeof successBody.expiresIn, "number");
  assert.deepEqual(successBody.meta, {
    capabilities: {
      prekeysEnabled: false,
      prekeys: false,
      prekeyAlgorithm: "x25519",
    },
  });
  assert.deepEqual(successBody.user, {
    id: (successBody.user as Record<string, string>).id,
    username: "login_user",
    displayName: "Login User",
  });

  const meResponse = await fetch(`${API_BASE}/me`, {
    headers: {
      Authorization: `Bearer ${successBody.accessToken as string}`,
    },
  });

  assert.equal(meResponse.status, 200);
  const meBody = (await meResponse.json()) as Record<string, unknown>;
  assert.equal(meBody.id, (successBody.user as Record<string, string>).id);
  assert.equal(meBody.username, "login_user");
  assert.equal(meBody.displayName, "Login User");
  assert.deepEqual(meBody.meta, {
    capabilities: {
      prekeysEnabled: false,
      prekeys: false,
      prekeyAlgorithm: "x25519",
    },
  });

  const authMeResponse = await fetch(`${API_BASE}/auth/me`, {
    headers: {
      Authorization: `Bearer ${successBody.accessToken as string}`,
    },
  });

  assert.equal(authMeResponse.status, 200);
  const authMeBody = (await authMeResponse.json()) as Record<string, unknown>;
  assert.equal(authMeBody.id, (successBody.user as Record<string, string>).id);
  assert.equal(authMeBody.username, "login_user");
  assert.equal(authMeBody.displayName, "Login User");
  assert.deepEqual(authMeBody.meta, {
    capabilities: {
      prekeysEnabled: false,
      prekeys: false,
      prekeyAlgorithm: "x25519",
    },
  });

  const cookieMeResponse = await fetch(`${API_BASE}/auth/me`, {
    headers: {
      cookie: sessionCookie,
    },
  });

  assert.equal(cookieMeResponse.status, 200);
  const cookieMeBody = (await cookieMeResponse.json()) as Record<string, unknown>;
  assert.equal(cookieMeBody.id, (successBody.user as Record<string, string>).id);
  assert.equal(cookieMeBody.username, "login_user");
  assert.equal(cookieMeBody.displayName, "Login User");
  assert.deepEqual(cookieMeBody.meta, {
    capabilities: {
      prekeysEnabled: false,
      prekeys: false,
      prekeyAlgorithm: "x25519",
    },
  });

  const wrongPasswordResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "login_user",
      password: "wrongpassword",
    }),
  });

  assert.equal(wrongPasswordResponse.status, 401);
  assert.deepEqual(await wrongPasswordResponse.json(), { error: "INVALID_CREDENTIALS" });

  const unknownUserResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "missing_user",
      password: "supersecret",
    }),
  });

  assert.equal(unknownUserResponse.status, 401);
  assert.deepEqual(await unknownUserResponse.json(), { error: "INVALID_CREDENTIALS" });
});
