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

  let serverStdout = "";
  serverProcess.stdout.on("data", (chunk) => {
    serverStdout += chunk.toString();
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


  const createKeyResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(String(createdBody.deviceId))}/keys`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      publicKey: "fake-spki-base64",
      algorithm: { name: "RSA-PSS", hash: "SHA-256" },
      fingerprint: "fake-fingerprint",
    }),
  });

  assert.equal(createKeyResponse.status, 201);
  const createKeyBody = (await createKeyResponse.json()) as { keyStatus: { present: boolean; fingerprint: string }; created: boolean };
  assert.equal(createKeyBody.keyStatus.present, true);
  assert.equal(createKeyBody.keyStatus.fingerprint, "fake-fingerprint");
  assert.equal(createKeyBody.created, true);

  const updateKeyResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(String(createdBody.deviceId))}/keys`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      publicKey: "fake-spki-base64-v2",
      algorithm: { name: "RSA-PSS", hash: "SHA-256" },
      fingerprint: "fake-fingerprint-v2",
    }),
  });

  assert.equal(updateKeyResponse.status, 200);
  const updateKeyBody = (await updateKeyResponse.json()) as { keyStatus: { present: boolean; fingerprint: string }; created: boolean };
  assert.equal(updateKeyBody.keyStatus.present, true);
  assert.equal(updateKeyBody.keyStatus.fingerprint, "fake-fingerprint-v2");
  assert.equal(updateKeyBody.created, false);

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
    device: { deviceId: string; installationId: string; keyStatus?: { present?: boolean; fingerprint?: string } } | null;
  };
  assert.equal(currentKnownBody.registered, true);
  assert.equal(currentKnownBody.isCurrentDevice, true);
  assert.equal(currentKnownBody.matchesInstallationId, true);
  assert.equal(currentKnownBody.deviceId, createdBody.deviceId);
  assert.equal(currentKnownBody.device?.deviceId, createdBody.deviceId);
  assert.equal(currentKnownBody.device?.installationId, installationId);
  assert.equal(currentKnownBody.device?.keyStatus?.present, true);
  assert.equal(currentKnownBody.device?.keyStatus?.fingerprint, "fake-fingerprint-v2");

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
  const mineResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-device-id": String(createdBody.deviceId),
    },
  });

  assert.equal(mineResponse.status, 200);
  const mineBody = (await mineResponse.json()) as {
    devices: Array<{
      deviceId: string;
      deviceName: string;
      createdAt: string;
      lastSeenAt: string;
      isCurrentDevice: boolean;
      keyStatus?: { present?: boolean; fingerprint?: string };
    }>;
    count: number;
    empty: boolean;
    message?: string;
  };

  assert.equal(mineBody.empty, false);
  assert.equal(mineBody.count, 2);

  const currentEntry = mineBody.devices.find((entry) => entry.deviceId === createdBody.deviceId);
  assert.equal(currentEntry?.keyStatus?.present, true);
  assert.equal(currentEntry?.keyStatus?.fingerprint, "fake-fingerprint-v2");
  assert.equal(mineBody.devices.length, 2);
  assert.equal(mineBody.devices[0]?.deviceId, secondInstallationBody.deviceId);
  assert.equal(mineBody.devices[0]?.isCurrentDevice, false);
  assert.equal(mineBody.devices[1]?.deviceId, createdBody.deviceId);
  assert.equal(mineBody.devices[1]?.isCurrentDevice, true);
  assert.equal(typeof mineBody.devices[0]?.createdAt, "string");
  assert.equal(typeof mineBody.devices[0]?.lastSeenAt, "string");

  const mineWithoutInstallationResponse = await fetch(`${API_BASE}/devices/mine`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-device-id": String(createdBody.deviceId),
    },
  });

  assert.equal(mineWithoutInstallationResponse.status, 400);
  assert.deepEqual(await mineWithoutInstallationResponse.json(), {
    code: "VALIDATION_ERROR",
    message: "Validation failed",
    errors: [{ field: "installationId", message: "installationId query param is required" }],
  });

  const mineMissingDeviceIdResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  assert.equal(mineMissingDeviceIdResponse.status, 400);
  assert.deepEqual(await mineMissingDeviceIdResponse.json(), {
    code: "DEVICE_ID_REQUIRED",
    message: "x-device-id header is required for device-scoped endpoints",
  });

  const secondUserMineResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: {
      Authorization: `Bearer ${secondUserToken}`,
      "x-device-id": String(createdBody.deviceId),
    },
  });

  assert.equal(secondUserMineResponse.status, 409);
  assert.deepEqual(await secondUserMineResponse.json(), {
    code: "DEVICE_CONTEXT_MISMATCH",
    message: "Provided deviceId does not match the authenticated user/device installation context",
  });

  const installationMismatchResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(secondInstallationId)}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-device-id": String(createdBody.deviceId),
    },
  });

  assert.equal(installationMismatchResponse.status, 409);
  assert.deepEqual(await installationMismatchResponse.json(), {
    code: "DEVICE_CONTEXT_MISMATCH",
    message: "Provided deviceId does not match the authenticated user/device installation context",
  });

  assert.match(serverStdout, /Route audit[\s\S]*route: '\/auth\/login'[\s\S]*outcome: 'success'[\s\S]*installationId: 'installation-abc'/);
  assert.match(serverStdout, /Route audit[\s\S]*route: '\/devices\/register'[\s\S]*outcome: 'success'[\s\S]*installationId: 'installation-abc'[\s\S]*deviceId: '[^']+'/);
  assert.match(serverStdout, /Route audit[\s\S]*route: '\/devices\/register'[\s\S]*outcome: 'success'[\s\S]*installationId: 'installation-def'[\s\S]*deviceId: '[^']+'/);
});

test("PATCH /devices/:id and revoke endpoints update state and block future device-scoped access", async (t) => {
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

  const installationId = "installation-rename-revoke";

  await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "rename_revoke_user",
      displayName: "Rename Revoke User",
      password: "supersecret",
    }),
  });

  const loginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "rename_revoke_user",
      password: "supersecret",
      installationId,
    }),
  });
  assert.equal(loginResponse.status, 200);
  const accessToken = ((await loginResponse.json()) as Record<string, string>).accessToken;

  const registerResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ deviceName: "Original Name", installationId }),
  });
  assert.equal(registerResponse.status, 201);
  const registered = (await registerResponse.json()) as { deviceId: string };

  const renameResponse = await fetch(`${API_BASE}/devices/${registered.deviceId}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ deviceName: "Renamed Device" }),
  });
  assert.equal(renameResponse.status, 200);
  const renamedBody = (await renameResponse.json()) as Record<string, string | boolean | null>;
  assert.equal(renamedBody.deviceName, "Renamed Device");
  assert.equal(renamedBody.renamed, true);

  const revokeResponse = await fetch(`${API_BASE}/devices/${registered.deviceId}/revoke`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });
  assert.equal(revokeResponse.status, 200);
  const revokedBody = (await revokeResponse.json()) as Record<string, string | boolean | null>;
  assert.equal(revokedBody.revoked, true);
  assert.equal(typeof revokedBody.revokedAt, "string");

  const deviceScopedAfterRevoke = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-device-id": registered.deviceId,
    },
  });

  assert.equal(deviceScopedAfterRevoke.status, 409);
  assert.deepEqual(await deviceScopedAfterRevoke.json(), {
    code: "DEVICE_CONTEXT_MISMATCH",
    message: "Provided deviceId does not match the authenticated user/device installation context",
  });

  const revokeAgainDelete = await fetch(`${API_BASE}/devices/${registered.deviceId}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  assert.equal(revokeAgainDelete.status, 404);
});


test("GET /users/:username/devices/keys requires auth and only returns active device public keys", async (t) => {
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

  await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "peer_owner",
      displayName: "Peer Owner",
      password: "supersecret",
    }),
  });

  await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "peer_reader",
      displayName: "Peer Reader",
      password: "supersecret",
    }),
  });

  const ownerLoginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "peer_owner",
      password: "supersecret",
      installationId: "peer-owner-installation-1",
    }),
  });
  assert.equal(ownerLoginResponse.status, 200);
  const ownerToken = ((await ownerLoginResponse.json()) as Record<string, string>).accessToken;

  const readerLoginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "peer_reader",
      password: "supersecret",
    }),
  });
  assert.equal(readerLoginResponse.status, 200);
  const readerToken = ((await readerLoginResponse.json()) as Record<string, string>).accessToken;

  const deviceOneResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ deviceName: "Owner Phone", installationId: "peer-owner-installation-1" }),
  });
  assert.equal(deviceOneResponse.status, 201);
  const deviceOne = (await deviceOneResponse.json()) as { deviceId: string };

  const deviceTwoResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({ deviceName: "Owner Tablet", installationId: "peer-owner-installation-2" }),
  });
  assert.equal(deviceTwoResponse.status, 201);
  const deviceTwo = (await deviceTwoResponse.json()) as { deviceId: string };

  const createDeviceOneKey = await fetch(`${API_BASE}/devices/${encodeURIComponent(deviceOne.deviceId)}/keys`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      publicKey: "peer-owner-key-1",
      algorithm: { name: "Ed25519" },
      fingerprint: "peer-owner-fingerprint-1",
    }),
  });
  assert.equal(createDeviceOneKey.status, 201);

  const createDeviceTwoKey = await fetch(`${API_BASE}/devices/${encodeURIComponent(deviceTwo.deviceId)}/keys`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      publicKey: "peer-owner-key-2",
      algorithm: { name: "Ed25519" },
      fingerprint: "peer-owner-fingerprint-2",
    }),
  });
  assert.equal(createDeviceTwoKey.status, 201);

  const revokeDeviceTwoResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(deviceTwo.deviceId)}/revoke`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ownerToken}`,
    },
  });
  assert.equal(revokeDeviceTwoResponse.status, 200);

  const unauthorizedResponse = await fetch(`${API_BASE}/users/${encodeURIComponent("peer_owner")}/devices/keys`);
  assert.equal(unauthorizedResponse.status, 401);

  const keysResponse = await fetch(`${API_BASE}/users/${encodeURIComponent("peer_owner")}/devices/keys`, {
    headers: {
      Authorization: `Bearer ${readerToken}`,
    },
  });

  assert.equal(keysResponse.status, 200);
  const keysBody = (await keysResponse.json()) as {
    username: string;
    count: number;
    keys: Array<Record<string, unknown>>;
  };

  assert.equal(keysBody.username, "peer_owner");
  assert.equal(keysBody.count, 1);
  assert.equal(keysBody.keys.length, 1);

  const peerKey = keysBody.keys[0];
  assert.deepEqual(Object.keys(peerKey).sort(), ["algorithm", "createdAt", "deviceId", "fingerprint", "isLikelyCurrent", "lastSeenAt", "publicKey", "updatedAt"]);
  assert.equal(peerKey.deviceId, deviceOne.deviceId);
  assert.equal(peerKey.publicKey, "peer-owner-key-1");
  assert.deepEqual(peerKey.algorithm, { name: "Ed25519" });
  assert.equal(peerKey.fingerprint, "peer-owner-fingerprint-1");
  assert.equal(typeof peerKey.lastSeenAt, "string");
  assert.equal(typeof peerKey.createdAt, "string");
  assert.equal(typeof peerKey.isLikelyCurrent, "boolean");
  assert.equal(typeof peerKey.updatedAt, "string");
});
