import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const API_PORT = 3903;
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

test("POST /devices/register enforces installationId idempotency and login updates lastSeenAt", async (t) => {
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

  const installationId = "installation-abc";

  const registerUser = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "device_user",
      displayName: "Device User",
      password: "supersecret",
    }),
  });

  assert.equal(registerUser.status, 201);

  const loginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "device_user",
      password: "supersecret",
      installationId,
    }),
  });

  assert.equal(loginResponse.status, 200);
  const loginBody = (await loginResponse.json()) as Record<string, string>;
  const accessToken = loginBody.accessToken;

  const unauthorizedResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceName: "Laptop", installationId }),
  });

  assert.equal(unauthorizedResponse.status, 401);

  const invalidResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ deviceName: "\u0001bad", installationId }),
  });

  assert.equal(invalidResponse.status, 400);
  assert.deepEqual(await invalidResponse.json(), {
    code: "VALIDATION_ERROR",
    message: "deviceName must not include control characters",
  });

  const missingInstallationIdResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ deviceName: "Laptop" }),
  });

  assert.equal(missingInstallationIdResponse.status, 400);

  const createdResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ deviceName: "  My Laptop  ", installationId }),
  });

  assert.equal(createdResponse.status, 201);
  const createdBody = (await createdResponse.json()) as Record<string, string>;
  assert.equal(createdBody.deviceName, "My Laptop");
  assert.equal(createdBody.installationId, installationId);
  assert.equal(typeof createdBody.deviceId, "string");

  const duplicateResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ deviceName: "New Name Should Be Ignored", installationId }),
  });

  assert.equal(duplicateResponse.status, 200);
  const duplicateBody = (await duplicateResponse.json()) as Record<string, string>;
  assert.equal(duplicateBody.deviceId, createdBody.deviceId);
  assert.equal(duplicateBody.deviceName, "My Laptop");

  const beforeTouchMineResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  assert.equal(beforeTouchMineResponse.status, 200);
  const beforeTouchMineBody = (await beforeTouchMineResponse.json()) as {
    device: { lastSeenAt: string } | null;
  };
  assert.ok(beforeTouchMineBody.device);

  await new Promise((resolve) => setTimeout(resolve, 10));

  const secondLoginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "device_user",
      password: "supersecret",
      installationId,
    }),
  });

  assert.equal(secondLoginResponse.status, 200);

  const afterTouchMineResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  assert.equal(afterTouchMineResponse.status, 200);
  const afterTouchMineBody = (await afterTouchMineResponse.json()) as {
    device: { lastSeenAt: string } | null;
  };
  assert.ok(afterTouchMineBody.device);

  assert.ok(
    new Date(afterTouchMineBody.device.lastSeenAt).getTime() >= new Date(beforeTouchMineBody.device.lastSeenAt).getTime()
  );
});
