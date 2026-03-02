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

type UserSetup = { token: string; deviceId: string; installationId: string };

test("prekey upload requires auth and validates device ownership", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "true",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const setupUser = async (username: string): Promise<UserSetup> => {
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

  const alice = await setupUser("alice");
  const bob = await setupUser("bob");

  const missingAuth = await fetch(`${API_BASE}/devices/${alice.deviceId}/prekeys?installationId=${alice.installationId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signedPrekey: { keyId: 1, algorithm: "x25519", publicKey: "spk", signature: "sig" }, oneTimePrekeys: [] }),
  });
  assert.equal(missingAuth.status, 401);

  const wrongOwner = await fetch(`${API_BASE}/devices/${alice.deviceId}/prekeys?installationId=${bob.installationId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bob.token}`,
      "x-device-id": bob.deviceId,
    },
    body: JSON.stringify({ signedPrekey: { keyId: 1, algorithm: "x25519", publicKey: "spk", signature: "sig" }, oneTimePrekeys: [] }),
  });

  assert.equal(wrongOwner.status, 409);
});

test("one-time prekey claim is atomic and idempotent", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "true",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const setupUser = async (username: string): Promise<UserSetup> => {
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

  const upload = await fetch(`${API_BASE}/devices/${recipient.deviceId}/prekeys?installationId=${recipient.installationId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${recipient.token}`,
      "x-device-id": recipient.deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 9, algorithm: "x25519", publicKey: "recipient-signed", signature: "recipient-sig" },
      oneTimePrekeys: [{ keyId: 301, algorithm: "x25519", publicKey: "recipient-otpk-1" }],
    }),
  });
  assert.equal(upload.status, 200);

  const first = await fetch(`${API_BASE}/users/recipient/prekey-bundle?installationId=${sender.installationId}&claimId=claim-1`, {
    headers: { Authorization: `Bearer ${sender.token}`, "x-device-id": sender.deviceId },
  });
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as { oneTimePrekey: { keyId: number; algorithm: string } | null };
  assert.equal(firstBody.oneTimePrekey?.keyId, 301);
  assert.equal(firstBody.oneTimePrekey?.algorithm, "x25519");

  const retry = await fetch(`${API_BASE}/users/recipient/prekey-bundle?installationId=${sender.installationId}&claimId=claim-1`, {
    headers: { Authorization: `Bearer ${sender.token}`, "x-device-id": sender.deviceId },
  });
  assert.equal(retry.status, 200);
  const retryBody = (await retry.json()) as { oneTimePrekey: { keyId: number } | null };
  assert.equal(retryBody.oneTimePrekey?.keyId, 301);

  const secondClaim = await fetch(`${API_BASE}/users/recipient/prekey-bundle?installationId=${sender.installationId}&claimId=claim-2`, {
    headers: { Authorization: `Bearer ${sender.token}`, "x-device-id": sender.deviceId },
  });
  assert.equal(secondClaim.status, 200);
  const secondBody = (await secondClaim.json()) as { oneTimePrekey: { keyId: number } | null };
  assert.equal(secondBody.oneTimePrekey, null);
});

test("prekey bundle returns expected shape and empty-pool fallback", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "true",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const setupUser = async (username: string): Promise<UserSetup> => {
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

  const bob = await setupUser("bob2");
  const alice = await setupUser("alice2");

  const upload = await fetch(`${API_BASE}/devices/${bob.deviceId}/prekeys?installationId=${bob.installationId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bob.token}`,
      "x-device-id": bob.deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 5, algorithm: "x25519", publicKey: "bob-signed", signature: "bob-sig" },
      oneTimePrekeys: [],
    }),
  });
  assert.equal(upload.status, 200);

  const bundle = await fetch(`${API_BASE}/users/bob2/prekey-bundle?installationId=${alice.installationId}&claimId=bundle-claim-1`, {
    headers: { Authorization: `Bearer ${alice.token}`, "x-device-id": alice.deviceId },
  });

  assert.equal(bundle.status, 200);
  const body = (await bundle.json()) as {
    recipientDeviceId: string;
    identityKey: unknown;
    signedPrekey: { keyId: number; algorithm: string; publicKey: string; signature: string; status: string } | null;
    oneTimePrekey: { keyId: number; algorithm: string; publicKey: string; status: string } | null;
    meta: { capabilities: { prekeysEnabled: boolean; prekeys: boolean; prekeyAlgorithm: string } };
  };

  assert.equal(body.recipientDeviceId, bob.deviceId);
  assert.equal(body.signedPrekey?.keyId, 5);
  assert.equal(body.signedPrekey?.status, "current");
  assert.equal(body.signedPrekey?.algorithm, "x25519");
  assert.equal(body.oneTimePrekey, null);
  assert.equal(body.meta.capabilities.prekeysEnabled, true);
  assert.equal(body.meta.capabilities.prekeys, true);
  assert.equal(body.meta.capabilities.prekeyAlgorithm, "x25519");
});


test("prekey claim idempotency is bound to requester + recipient and validates claimId", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "true",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const setupUser = async (username: string): Promise<UserSetup> => {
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

  const recipientA = await setupUser("recipienta");
  const recipientB = await setupUser("recipientb");
  const sender = await setupUser("senderx");

  for (const recipient of [recipientA, recipientB]) {
    const upload = await fetch(`${API_BASE}/devices/${recipient.deviceId}/prekeys?installationId=${recipient.installationId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${recipient.token}`,
        "x-device-id": recipient.deviceId,
      },
      body: JSON.stringify({
        signedPrekey: { keyId: 1, algorithm: "x25519", publicKey: `${recipient.deviceId}-signed`, signature: "sig" },
        oneTimePrekeys: [{ keyId: 201, algorithm: "x25519", publicKey: `${recipient.deviceId}-otpk-1` }],
      }),
    });
    assert.equal(upload.status, 200);
  }

  const invalidClaim = await fetch(`${API_BASE}/users/recipienta/prekey-bundle?installationId=${sender.installationId}&claimId=bad claim`, {
    headers: { Authorization: `Bearer ${sender.token}`, "x-device-id": sender.deviceId },
  });
  assert.equal(invalidClaim.status, 400);

  const firstClaim = await fetch(`${API_BASE}/users/recipienta/prekey-bundle?installationId=${sender.installationId}&claimId=stable-claim`, {
    headers: { Authorization: `Bearer ${sender.token}`, "x-device-id": sender.deviceId },
  });
  assert.equal(firstClaim.status, 200);

  const reusedAgainstDifferentRecipient = await fetch(`${API_BASE}/users/recipientb/prekey-bundle?installationId=${sender.installationId}&claimId=stable-claim`, {
    headers: { Authorization: `Bearer ${sender.token}`, "x-device-id": sender.deviceId },
  });
  assert.equal(reusedAgainstDifferentRecipient.status, 400);
});

test("prekey upload enforces strict algorithm and required fields", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "true",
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
    body: JSON.stringify({ username: "strictuser", displayName: "strictuser", password: "supersecret" }),
  });

  const loginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "strictuser", password: "supersecret", installationId: "strict-install" }),
  });
  const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

  const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ deviceName: "strictdevice", installationId: "strict-install" }),
  });
  const deviceId = ((await deviceResponse.json()) as { deviceId: string }).deviceId;

  const invalidAlgorithm = await fetch(`${API_BASE}/devices/${deviceId}/prekeys?installationId=strict-install`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-device-id": deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 2, algorithm: "p256", publicKey: "spk", signature: "sig" },
      oneTimePrekeys: [{ keyId: 200, algorithm: "x25519", publicKey: "otp-1" }],
    }),
  });
  assert.equal(invalidAlgorithm.status, 400);
  const invalidAlgorithmBody = (await invalidAlgorithm.json()) as { errors?: Array<{ message?: string }> };
  assert.match(invalidAlgorithmBody.errors?.[0]?.message ?? "", /signedPrekey\.algorithm must be "x25519"/);

  const missingAlgorithm = await fetch(`${API_BASE}/devices/${deviceId}/prekeys?installationId=strict-install`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-device-id": deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 2, publicKey: "spk", signature: "sig" },
      oneTimePrekeys: [{ keyId: 200, algorithm: "x25519", publicKey: "otp-1" }],
    }),
  });
  assert.equal(missingAlgorithm.status, 400);
});

test("dedicated one-time prekey claim endpoint is single-consume under concurrency", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "true",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const setupUser = async (username: string): Promise<UserSetup> => {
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

  const recipient = await setupUser("claimrecip");
  const sender = await setupUser("claimsender");

  const upload = await fetch(`${API_BASE}/devices/${recipient.deviceId}/prekeys?installationId=${recipient.installationId}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${recipient.token}`,
      "x-device-id": recipient.deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 1, algorithm: "x25519", publicKey: "r-signed", signature: "r-sig" },
      oneTimePrekeys: [{ keyId: 71, algorithm: "x25519", publicKey: "r-otpk-71" }],
    }),
  });
  assert.equal(upload.status, 200);

  const claimReq = (claimId: string) =>
    fetch(`${API_BASE}/users/claimrecip/one-time-prekey/claim?installationId=${sender.installationId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sender.token}`,
        "x-device-id": sender.deviceId,
      },
      body: JSON.stringify({ recipientDeviceId: recipient.deviceId, claimId }),
    });

  const [c1, c2] = await Promise.all([claimReq("claim-concurrent-1"), claimReq("claim-concurrent-2")]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);

  const b1 = (await c1.json()) as { oneTimePrekey: { keyId: number } | null };
  const b2 = (await c2.json()) as { oneTimePrekey: { keyId: number } | null };

  const claimedCount = Number(Boolean(b1.oneTimePrekey)) + Number(Boolean(b2.oneTimePrekey));
  assert.equal(claimedCount, 1);
});


test("prekey health and policy metadata are exposed for device owner context", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "true",
      PREKEY_OTPK_LOW_WATERMARK: "2",
      PREKEY_OTPK_TARGET_POOL_SIZE: "5",
      PREKEY_SIGNED_PREKEY_MAX_AGE_DAYS: "1",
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
    body: JSON.stringify({ username: "healthowner", displayName: "healthowner", password: "supersecret" }),
  });

  const loginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "healthowner", password: "supersecret", installationId: "health-install" }),
  });
  const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

  const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ deviceName: "health-device", installationId: "health-install" }),
  });
  const deviceId = ((await deviceResponse.json()) as { deviceId: string }).deviceId;

  const currentBefore = await fetch(`${API_BASE}/devices/current?installationId=health-install`, {
    headers: { Authorization: `Bearer ${token}`, "x-device-id": deviceId },
  });
  assert.equal(currentBefore.status, 200);
  const currentBeforeBody = (await currentBefore.json()) as {
    prekeyHealth: { remainingUnusedOneTimePrekeys: number; needsRefill?: boolean; needsSignedPrekeyRotation?: boolean } | null;
    meta: { prekeyPolicy: { oneTimePrekeys: { lowWatermark: number; targetPoolSize: number } } };
  };

  assert.equal(currentBeforeBody.meta.prekeyPolicy.oneTimePrekeys.lowWatermark, 2);
  assert.equal(currentBeforeBody.meta.prekeyPolicy.oneTimePrekeys.targetPoolSize, 5);
  assert.equal(currentBeforeBody.prekeyHealth?.remainingUnusedOneTimePrekeys, 0);
  assert.equal(currentBeforeBody.prekeyHealth?.needsRefill, true);
  assert.equal(currentBeforeBody.prekeyHealth?.needsSignedPrekeyRotation, true);

  const upload = await fetch(`${API_BASE}/devices/${deviceId}/prekeys?installationId=health-install`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-device-id": deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 44, algorithm: "x25519", publicKey: "health-signed", signature: "health-sig" },
      oneTimePrekeys: [
        { keyId: 5001, algorithm: "x25519", publicKey: "health-otpk-1" },
        { keyId: 5002, algorithm: "x25519", publicKey: "health-otpk-2" },
        { keyId: 5003, algorithm: "x25519", publicKey: "health-otpk-3" },
      ],
    }),
  });
  assert.equal(upload.status, 200);
  const uploadBody = (await upload.json()) as {
    prekeyHealth: { remainingUnusedOneTimePrekeys: number; needsRefill?: boolean; needsSignedPrekeyRotation?: boolean };
  };
  assert.equal(uploadBody.prekeyHealth.remainingUnusedOneTimePrekeys, 3);
  assert.equal(uploadBody.prekeyHealth.needsRefill, false);
  assert.equal(uploadBody.prekeyHealth.needsSignedPrekeyRotation, false);
});
