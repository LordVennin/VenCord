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
      // server not ready yet
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error("timed out waiting for API server");
}

type RegisteredUser = {
  userId: string;
  username: string;
  token: string;
  deviceId: string;
  installationId: string;
};

async function registerUser(username: string): Promise<RegisteredUser> {
  const installationId = `${username}-install-1`;

  const registerResponse = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, displayName: `${username} display`, password: "supersecret" }),
  });

  assert.equal(registerResponse.status, 201);
  const registerBody = (await registerResponse.json()) as { id: string; username: string };

  const loginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "supersecret", installationId }),
  });

  assert.equal(loginResponse.status, 200);
  const loginBody = (await loginResponse.json()) as { accessToken: string };

  const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${loginBody.accessToken}`,
    },
    body: JSON.stringify({ deviceName: `${username}-device`, installationId }),
  });

  assert.equal(deviceResponse.status, 201);
  const deviceBody = (await deviceResponse.json()) as { deviceId: string };

  return {
    userId: registerBody.id,
    username: registerBody.username,
    token: loginBody.accessToken,
    deviceId: deviceBody.deviceId,
    installationId,
  };
}


async function postHandshake(sender: RegisteredUser, receiver: RegisteredUser, conversationId: string, handshakeId: string): Promise<void> {
  const response = await fetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}/handshake?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify({
      recipientDeviceId: receiver.deviceId,
      handshakeId,
      stage: "offer",
      payload: { identityKey: "abc" },
    }),
  });

  assert.equal(response.status, 201);
}
async function postEnvelope(sender: RegisteredUser, receiver: RegisteredUser, conversationId: string, messageId: string): Promise<void> {
  const response = await fetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify({
      receiverDeviceId: receiver.deviceId,
      envelope: {
        envelopeVersion: "v1",
        algorithmVersion: "aead-aes-256-gcm-v1",
        senderDeviceId: sender.deviceId,
        keySessionRef: `${sender.deviceId}:0`,
        nonce: "bm9uY2U=",
        ciphertext: "Y2lwaGVydGV4dA==",
        authTag: "YXV0aA==",
        aad: {
          conversationId,
          senderId: sender.deviceId,
          messageId,
          timestampBucket: "2026-03-06T12:00Z",
        },
        ratchet: {
          messageCounter: 1,
          receiveCounterHint: 0,
          keyEpoch: 0,
        },
      },
    }),
  });

  assert.equal(response.status, 201);
}

test("GET /conversations/summaries returns 200 and canonicalized summaries for authenticated users", async (t) => {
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

  const alice = await registerUser("alice_summaries");
  const bob = await registerUser("bob_summaries");

  await postEnvelope(alice, bob, " DM:Alice_Summaries:Bob_Summaries ", "msg-alice-bob");

  const summariesResponse = await fetch(`${API_BASE}/conversations/summaries`, {
    headers: { Authorization: `Bearer ${alice.token}` },
  });

  assert.equal(summariesResponse.status, 200);
  assert.match(summariesResponse.headers.get("content-type") ?? "", /application\/json/);

  const summariesBody = (await summariesResponse.json()) as {
    conversations: Array<{
      conversationId: string;
      username: string;
      displayName: string;
      updatedAt: string;
      presence?: string;
    }>;
  };

  assert.ok(Array.isArray(summariesBody.conversations));
  assert.equal(summariesBody.conversations.length, 1);
  assert.equal(summariesBody.conversations[0]?.conversationId, "dm:alice_summaries:bob_summaries");
  assert.equal(summariesBody.conversations[0]?.username, "bob_summaries");
  assert.equal(summariesBody.conversations[0]?.displayName, "bob_summaries display");
  assert.equal(typeof summariesBody.conversations[0]?.updatedAt, "string");
  const summary = summariesBody.conversations[0] ?? {};
  assert.equal(typeof summary.conversationId, "string");
  assert.equal(typeof summary.username, "string");
  assert.equal(typeof summary.displayName, "string");
  assert.equal(typeof summary.updatedAt, "string");
  assert.deepEqual(Object.keys(summary).sort(), ["conversationId", "displayName", "presence", "updatedAt", "username"]);

  const canonicalizedId = summariesBody.conversations[0]?.conversationId ?? "";
  assert.equal(canonicalizedId, canonicalizedId.trim().toLowerCase());
});



test("GET /conversations/summaries is built from server handshake data when no message envelopes exist", async (t) => {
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

  const alice = await registerUser("alice_handshake_only");
  const bob = await registerUser("bob_handshake_only");

  await postHandshake(alice, bob, "DM:ALICE_HANDSHAKE_ONLY:BOB_HANDSHAKE_ONLY", "hs-only");

  const summariesResponse = await fetch(`${API_BASE}/conversations/summaries`, {
    headers: { Authorization: `Bearer ${alice.token}` },
  });

  assert.equal(summariesResponse.status, 200);
  const summariesBody = (await summariesResponse.json()) as {
    conversations: Array<{
      conversationId: string;
      username: string;
      displayName: string;
      updatedAt: string;
    }>;
  };

  assert.equal(summariesBody.conversations.length, 1);
  assert.equal(summariesBody.conversations[0]?.conversationId, "dm:alice_handshake_only:bob_handshake_only");
  assert.equal(summariesBody.conversations[0]?.username, "bob_handshake_only");
  assert.equal(summariesBody.conversations[0]?.displayName, "bob_handshake_only display");
  assert.equal(typeof summariesBody.conversations[0]?.updatedAt, "string");
});

test("GET /conversations/summaries requires authentication", async (t) => {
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

  const response = await fetch(`${API_BASE}/conversations/summaries`);

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "UNAUTHORIZED" });
});

test("GET /conversations/summaries returns empty list when user has no server conversations", async (t) => {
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

  const emptyUser = await registerUser("empty_summaries");

  const emptySummariesResponse = await fetch(`${API_BASE}/conversations/summaries`, {
    headers: { Authorization: `Bearer ${emptyUser.token}` },
  });

  assert.equal(emptySummariesResponse.status, 200);
  const emptySummariesBody = (await emptySummariesResponse.json()) as { conversations: unknown[] };
  assert.deepEqual(emptySummariesBody, { conversations: [] });
});

test("GET /conversations/summaries does not leak other users conversations", async (t) => {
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

  const alice = await registerUser("alice_private");
  const bob = await registerUser("bob_private");
  const charlie = await registerUser("charlie_private");

  await postEnvelope(alice, bob, "DM:ALICE_PRIVATE:BOB_PRIVATE", "msg-ab");
  await postEnvelope(bob, alice, " dm:bob_private:alice_private ", "msg-ba");
  await postHandshake(alice, bob, "DM:ALICE_PRIVATE:BOB_PRIVATE", "hs-ab");
  await postEnvelope(charlie, bob, "DM:CHARLIE_PRIVATE:BOB_PRIVATE", "msg-cb");

  const aliceSummariesResponse = await fetch(`${API_BASE}/conversations/summaries`, {
    headers: { Authorization: `Bearer ${alice.token}` },
  });

  assert.equal(aliceSummariesResponse.status, 200);
  const aliceSummariesBody = (await aliceSummariesResponse.json()) as {
    conversations: Array<{ conversationId: string }>;
  };

  assert.equal(aliceSummariesBody.conversations.length, 1);
  assert.equal(aliceSummariesBody.conversations[0]?.conversationId, "dm:alice_private:bob_private");
  assert.ok(!aliceSummariesBody.conversations.some((entry) => entry.conversationId.includes("charlie_private")));
});
