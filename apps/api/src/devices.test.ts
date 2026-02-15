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

test("POST /devices/register enforces installationId idempotency and login remains non-device-scoped", async (t) => {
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
    }),
  });

  assert.equal(loginResponse.status, 200);
  const loginBody = (await loginResponse.json()) as Record<string, string>;
  const accessToken = loginBody.accessToken;

  const secondUserRegister = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "other_user",
      displayName: "Other User",
      password: "supersecret",
    }),
  });

  assert.equal(secondUserRegister.status, 201);

  const secondUserLogin = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "other_user",
      password: "supersecret",
    }),
  });

  assert.equal(secondUserLogin.status, 200);
  const secondUserToken = ((await secondUserLogin.json()) as Record<string, string>).accessToken;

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
    message: "Validation failed",
    errors: [{ field: "deviceName", message: "deviceName must not include control characters" }],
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
  const createdBody = (await createdResponse.json()) as Record<string, string | boolean>;
  assert.equal(createdBody.deviceName, "My Laptop");
  assert.equal(createdBody.installationId, installationId);
  assert.equal(typeof createdBody.deviceId, "string");
  assert.equal(createdBody.registered, true);
  assert.equal(createdBody.isCurrentDevice, true);
  assert.equal(createdBody.matchesInstallationId, true);
  assert.equal(createdBody.created, true);
  assert.equal(typeof createdBody.createdAt, "string");
  assert.equal(typeof createdBody.lastSeenAt, "string");

  const duplicateResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ deviceName: "New Name Should Be Ignored", installationId }),
  });

  assert.equal(duplicateResponse.status, 200);
  const duplicateBody = (await duplicateResponse.json()) as Record<string, string | boolean>;
  assert.equal(duplicateBody.deviceId, createdBody.deviceId);
  assert.equal(duplicateBody.deviceName, "My Laptop");
  assert.equal(duplicateBody.created, false);

  const secondInstallationId = "installation-def";
  const secondInstallationResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ deviceName: "Workstation", installationId: secondInstallationId }),
  });

  assert.equal(secondInstallationResponse.status, 201);
  const secondInstallationBody = (await secondInstallationResponse.json()) as Record<string, string | boolean>;
  assert.equal(secondInstallationBody.deviceName, "Workstation");
  assert.equal(secondInstallationBody.installationId, secondInstallationId);
  assert.equal(secondInstallationBody.registered, true);
  assert.equal(secondInstallationBody.created, true);
  assert.notEqual(secondInstallationBody.deviceId, createdBody.deviceId);


  const currentMissingInstallationResponse = await fetch(`${API_BASE}/devices/current`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  assert.equal(currentMissingInstallationResponse.status, 400);
  assert.deepEqual(await currentMissingInstallationResponse.json(), {
    code: "VALIDATION_ERROR",
    message: "Validation failed",
    errors: [{ field: "installationId", message: "installationId query param is required" }],
  });

  const currentKnownResponse = await fetch(`${API_BASE}/devices/current?installationId=${encodeURIComponent(installationId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  assert.equal(currentKnownResponse.status, 200);
  const currentKnownBody = (await currentKnownResponse.json()) as {
    registered: boolean;
    isCurrentDevice: boolean;
    matchesInstallationId: boolean;
    deviceId: string | null;
    device: { deviceId: string; installationId: string } | null;
  };
  assert.equal(currentKnownBody.registered, true);
  assert.equal(currentKnownBody.isCurrentDevice, true);
  assert.equal(currentKnownBody.matchesInstallationId, true);
  assert.equal(currentKnownBody.deviceId, createdBody.deviceId);
  assert.equal(currentKnownBody.device?.deviceId, createdBody.deviceId);
  assert.equal(currentKnownBody.device?.installationId, installationId);

  const currentUnknownResponse = await fetch(`${API_BASE}/devices/current?installationId=${encodeURIComponent("installation-other")}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  assert.equal(currentUnknownResponse.status, 200);
  assert.deepEqual(await currentUnknownResponse.json(), {
    registered: false,
    isCurrentDevice: false,
    matchesInstallationId: false,
    device: null,
    deviceId: null,
  });
  const beforeTouchMineMissingHeaderResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  assert.equal(beforeTouchMineMissingHeaderResponse.status, 400);
  assert.deepEqual(await beforeTouchMineMissingHeaderResponse.json(), {
    code: "DEVICE_ID_REQUIRED",
    message: "x-device-id header is required for device-scoped endpoints",
    forceReregister: false,
  });

  const beforeTouchMineResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-device-id": createdBody.deviceId,
    },
  });
  assert.equal(beforeTouchMineResponse.status, 200);
  const beforeTouchMineBody = (await beforeTouchMineResponse.json()) as {
    device: { lastSeenAt: string } | null;
  };
  assert.ok(beforeTouchMineBody.device);

  await new Promise((resolve) => setTimeout(resolve, 10));


  const missingDeviceHeaderLoginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "device_user",
      password: "supersecret",
      installationId,
    }),
  });

  assert.equal(missingDeviceHeaderLoginResponse.status, 200);

  const afterTouchMineResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-device-id": createdBody.deviceId,
    },
  });
  assert.equal(afterTouchMineResponse.status, 200);
  const afterTouchMineBody = (await afterTouchMineResponse.json()) as {
    device: { lastSeenAt: string } | null;
  };
  assert.ok(afterTouchMineBody.device);

  assert.equal(afterTouchMineBody.device.lastSeenAt, beforeTouchMineBody.device.lastSeenAt);

  const mineWrongOwnerResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: {
      Authorization: `Bearer ${secondUserToken}`,
      "x-device-id": createdBody.deviceId,
    },
  });

  assert.equal(mineWrongOwnerResponse.status, 403);

  const mineMismatchedInstallationResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent("different-installation")}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-device-id": createdBody.deviceId,
    },
  });

  assert.equal(mineMismatchedInstallationResponse.status, 409);
  assert.deepEqual(await mineMismatchedInstallationResponse.json(), {
    code: "DEVICE_CONTEXT_MISMATCH",
    message: "installationId does not match the registered device context; re-register this device",
    forceReregister: true,
  });
});
