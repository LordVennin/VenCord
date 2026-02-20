import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const API_PORT = 3905;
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

test("prekey upload validates auth and payload shape", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_CAPABILITY_ENABLED: "true",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const registerResponse = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "alice", displayName: "alice", password: "supersecret" }),
  });
  assert.equal(registerResponse.status, 201);

  const loginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "supersecret", installationId: "alice-install" }),
  });
  assert.equal(loginResponse.status, 200);
  const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

  const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ deviceName: "alice-device", installationId: "alice-install" }),
  });
  assert.equal(deviceResponse.status, 201);
  const deviceId = ((await deviceResponse.json()) as { deviceId: string }).deviceId;

  const missingAuthResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(deviceId)}/prekeys?installationId=alice-install`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(missingAuthResponse.status, 401);

  const invalidPayloadResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(deviceId)}/prekeys?installationId=alice-install`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-device-id": deviceId,
    },
    body: JSON.stringify({ signedPrekey: { keyId: 1, publicKey: "spk", signature: "sig" }, oneTimePrekeys: {} }),
  });

  assert.equal(invalidPayloadResponse.status, 400);

  const validPayloadResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(deviceId)}/prekeys?installationId=alice-install`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-device-id": deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 7, publicKey: "alice-signed", signature: "alice-signature" },
      oneTimePrekeys: [{ keyId: 101, publicKey: "alice-otpk-1" }],
    }),
  });

  assert.equal(validPayloadResponse.status, 200);
  const validPayloadBody = (await validPayloadResponse.json()) as {
    signedPrekey: { keyId: number; status: string };
    oneTimePrekeys: { uploaded: number; available: number };
    meta: { capabilities: { prekeys: boolean } };
  };
  assert.equal(validPayloadBody.signedPrekey.keyId, 7);
  assert.equal(validPayloadBody.signedPrekey.status, "current");
  assert.equal(validPayloadBody.oneTimePrekeys.uploaded, 1);
  assert.equal(validPayloadBody.meta.capabilities.prekeys, true);
});

test("bundle retrieval returns expected per-device shape", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_CAPABILITY_ENABLED: "true",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const setupUser = async (username: string) => {
    await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });

    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId: `${username}-install` }),
    });
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ deviceName: `${username}-device`, installationId: `${username}-install` }),
    });
    const deviceId = ((await deviceResponse.json()) as { deviceId: string }).deviceId;

    return { token, deviceId, installationId: `${username}-install` };
  };

  const bob = await setupUser("bob");
  const alice = await setupUser("alice2");

  const uploadResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(bob.deviceId)}/prekeys?installationId=${encodeURIComponent(bob.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bob.token}`,
      "x-device-id": bob.deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 5, publicKey: "bob-signed", signature: "bob-sig" },
      oneTimePrekeys: [
        { keyId: 201, publicKey: "bob-otpk-1" },
        { keyId: 202, publicKey: "bob-otpk-2" },
      ],
    }),
  });
  assert.equal(uploadResponse.status, 200);

  const bundleResponse = await fetch(`${API_BASE}/users/bob/prekeys/bundles`, {
    headers: { Authorization: `Bearer ${alice.token}` },
  });

  assert.equal(bundleResponse.status, 200);
  const bundleBody = (await bundleResponse.json()) as {
    bundles: Array<{ deviceId: string; signedPrekey: { keyId: number; status: string } | null; oneTimePrekeysAvailable: number }>;
    meta: { capabilities: { prekeys: boolean } };
  };

  assert.equal(bundleBody.meta.capabilities.prekeys, true);
  assert.equal(bundleBody.bundles.length, 1);
  assert.equal(bundleBody.bundles[0]?.deviceId, bob.deviceId);
  assert.equal(bundleBody.bundles[0]?.signedPrekey?.keyId, 5);
  assert.equal(bundleBody.bundles[0]?.signedPrekey?.status, "current");
  assert.equal(bundleBody.bundles[0]?.oneTimePrekeysAvailable, 2);
});

test("one-time prekeys are consumed once with idempotent reservation", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_CAPABILITY_ENABLED: "true",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const setupUser = async (username: string) => {
    await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });

    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId: `${username}-install` }),
    });
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ deviceName: `${username}-device`, installationId: `${username}-install` }),
    });
    const deviceId = ((await deviceResponse.json()) as { deviceId: string }).deviceId;

    return { token, deviceId, installationId: `${username}-install` };
  };

  const recipient = await setupUser("recipient");
  const sender = await setupUser("sender");

  await fetch(`${API_BASE}/devices/${encodeURIComponent(recipient.deviceId)}/prekeys?installationId=${encodeURIComponent(recipient.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${recipient.token}`,
      "x-device-id": recipient.deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 8, publicKey: "recipient-signed", signature: "recipient-sig" },
      oneTimePrekeys: [{ keyId: 301, publicKey: "recipient-otpk-1" }],
    }),
  });

  const reserveRequest = {
    reservationId: "reservation-1",
    requesterDeviceId: sender.deviceId,
    recipientDeviceIds: [recipient.deviceId],
  };

  const firstReserveResponse = await fetch(`${API_BASE}/users/recipient/prekeys/reserve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
    },
    body: JSON.stringify(reserveRequest),
  });

  assert.equal(firstReserveResponse.status, 200);
  const firstReserveBody = (await firstReserveResponse.json()) as {
    bundles: Array<{ oneTimePrekey: { keyId: number; publicKey: string; status: string } | null }>;
  };
  assert.equal(firstReserveBody.bundles[0]?.oneTimePrekey?.keyId, 301);
  assert.equal(firstReserveBody.bundles[0]?.oneTimePrekey?.status, "used");

  const retryReserveResponse = await fetch(`${API_BASE}/users/recipient/prekeys/reserve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
    },
    body: JSON.stringify(reserveRequest),
  });

  assert.equal(retryReserveResponse.status, 200);
  const retryReserveBody = (await retryReserveResponse.json()) as {
    bundles: Array<{ oneTimePrekey: { keyId: number; publicKey: string; status: string } | null }>;
  };
  assert.equal(retryReserveBody.bundles[0]?.oneTimePrekey?.keyId, 301);

  const secondReservationResponse = await fetch(`${API_BASE}/users/recipient/prekeys/reserve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
    },
    body: JSON.stringify({
      reservationId: "reservation-2",
      requesterDeviceId: sender.deviceId,
      recipientDeviceIds: [recipient.deviceId],
    }),
  });

  assert.equal(secondReservationResponse.status, 200);
  const secondReservationBody = (await secondReservationResponse.json()) as {
    bundles: Array<{ oneTimePrekey: { keyId: number; publicKey: string; status: string } | null }>;
  };
  assert.equal(secondReservationBody.bundles[0]?.oneTimePrekey, null);
});
