import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";

const API_PORT = 3904;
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


type AuthenticatedDevice = { token: string; installationId: string; deviceId: string };

async function assertMessageTargetIntegrity(params: {
  apiBase: string;
  databasePath: string;
  conversationId: string;
  messageId: string;
  senderDeviceId: string;
  receiver: AuthenticatedDevice;
}): Promise<void> {
  const db = new DatabaseSync(params.databasePath, { readOnly: true });
  try {
    const envelopeRowCount = Number(
      (
        db
          .prepare(
            `
              SELECT COUNT(*) as count
              FROM message_envelopes
              WHERE conversation_id = ?
                AND message_id = ?
                AND receiver_device_id = ?
            `,
          )
          .get(params.conversationId, params.messageId, params.receiver.deviceId) as { count: number }
      ).count,
    );
    assert.equal(envelopeRowCount, 1, `expected exactly one envelope row for receiver ${params.receiver.deviceId}`);

    const fetchConversationMessages = async (senderDeviceIdFilter?: string) => {
      const query = new URLSearchParams({
        installationId: params.receiver.installationId,
        consume: "false",
      });
      if (senderDeviceIdFilter) {
        query.set("senderDeviceId", senderDeviceIdFilter);
      }

      const response = await fetch(`${params.apiBase}/conversations/${encodeURIComponent(params.conversationId)}/messages?${query.toString()}`, {
        headers: {
          Authorization: `Bearer ${params.receiver.token}`,
          "x-device-id": params.receiver.deviceId,
        },
      });
      assert.equal(response.status, 200);
      return (await response.json()) as { envelopes: Array<{ messageId: string }> };
    };

    const filteredBody = await fetchConversationMessages(params.senderDeviceId);
    const unfilteredBody = await fetchConversationMessages();

    const filteredMatches = filteredBody.envelopes.filter((envelope) => envelope.messageId === params.messageId).length;
    const unfilteredMatches = unfilteredBody.envelopes.filter((envelope) => envelope.messageId === params.messageId).length;

    assert.equal(filteredMatches, 1, "expected target message to be visible with senderDeviceId filter before ack commit");
    assert.equal(unfilteredMatches, 1, "expected target message to be visible without senderDeviceId filter before ack commit");
  } finally {
    db.close();
  }
}

test("message envelope ingest and inbox retrieval enforce metadata, auth/device checks, and deterministic ack", async (t) => {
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

  const registerUser = async (username: string) => {
    const registerResponse = await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });

    assert.equal(registerResponse.status, 201);

    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId: `${username}-install-1` }),
    });

    assert.equal(loginResponse.status, 200);
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceName: `${username}-device`, installationId: `${username}-install-1` }),
    });

    assert.equal(deviceResponse.status, 201);
    const device = (await deviceResponse.json()) as { deviceId: string };

    return { token, deviceId: device.deviceId, installationId: `${username}-install-1` };
  };

  const sender = await registerUser("sender_user");
  const receiver = await registerUser("receiver_user");

  const receiverSecondInstallationId = "receiver_user-install-2";
  const receiverSecondLoginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "receiver_user", password: "supersecret", installationId: receiverSecondInstallationId }),
  });
  assert.equal(receiverSecondLoginResponse.status, 200);
  const receiverSecondToken = ((await receiverSecondLoginResponse.json()) as { accessToken: string }).accessToken;

  const receiverDeviceBResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${receiverSecondToken}`,
    },
    body: JSON.stringify({ deviceName: "receiver-device-b", installationId: receiverSecondInstallationId }),
  });
  assert.equal(receiverDeviceBResponse.status, 201);
  const receiverDeviceB = (await receiverDeviceBResponse.json()) as { deviceId: string };

  const invalidPlaintextResponse = await fetch(`${API_BASE}/conversations/conv-1/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify({ plaintext: "nope", receiverDeviceId: receiver.deviceId, envelope: {} }),
  });

  assert.equal(invalidPlaintextResponse.status, 400);

  const missingReceiverResponse = await fetch(`${API_BASE}/conversations/conv-1/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify({
      envelope: {
        envelopeVersion: "v1",
        algorithmVersion: "aead-aes-256-gcm-v1",
        senderDeviceId: sender.deviceId,
        keySessionRef: "session-a:epoch:0",
        nonce: "bm9uY2Utb25l",
        ciphertext: "Y2lwaGVydGV4dC1vbmU=",
        authTag: "YXV0aC10YWctb25l",
        aad: {
          conversationId: "conv-1",
          senderId: sender.deviceId,
          messageId: "msg-missing-receiver",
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

  assert.equal(missingReceiverResponse.status, 400);

  const envelopeBody = {
    receiverDeviceId: receiver.deviceId,
    envelope: {
      envelopeVersion: "v1",
      algorithmVersion: "aead-aes-256-gcm-v1",
      senderDeviceId: sender.deviceId,
      keySessionRef: "session-a:epoch:0",
      nonce: "bm9uY2Utb25l",
      ciphertext: "Y2lwaGVydGV4dC1vbmU=",
      authTag: "YXV0aC10YWctb25l",
      aad: {
        conversationId: "conv-1",
        senderId: sender.deviceId,
        messageId: "msg-1",
        timestampBucket: "2026-03-06T12:00Z",
      },
      ratchet: {
        messageCounter: 1,
        receiveCounterHint: 0,
        keyEpoch: 0,
      },
    },
  };

  const firstStoreResponse = await fetch(`${API_BASE}/conversations/conv-1/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify(envelopeBody),
  });

  assert.equal(firstStoreResponse.status, 201);
  const firstStoreBody = (await firstStoreResponse.json()) as { storedMessageId: string; serverTimestamp: string; idempotent: boolean; storeStatus: string };
  assert.equal(firstStoreBody.storedMessageId, "msg-1");
  assert.equal(firstStoreBody.idempotent, false);
  assert.equal(firstStoreBody.storeStatus, "inserted/new");

  const retryStoreResponse = await fetch(`${API_BASE}/conversations/conv-1/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify(envelopeBody),
  });

  assert.equal(retryStoreResponse.status, 200);
  const retryStoreBody = (await retryStoreResponse.json()) as { storedMessageId: string; serverTimestamp: string; idempotent: boolean; storeStatus: string };
  assert.equal(retryStoreBody.storedMessageId, "msg-1");
  assert.equal(retryStoreBody.idempotent, true);
  assert.equal(retryStoreBody.storeStatus, "duplicate/idempotent");
  assert.equal(retryStoreBody.serverTimestamp, firstStoreBody.serverTimestamp);

  const conversationInboxResponse = await fetch(`${API_BASE}/conversations/conv-1/messages?installationId=${encodeURIComponent(receiver.installationId)}&consume=false`, {
    headers: {
      Authorization: `Bearer ${receiver.token}`,
      "x-device-id": receiver.deviceId,
    },
  });

  assert.equal(conversationInboxResponse.status, 200);
  const conversationInboxBody = (await conversationInboxResponse.json()) as {
    count: number;
    envelopes: Array<{ messageId: string; envelope: { aad: { messageId: string } } }>;
  };
  assert.ok(conversationInboxBody.count >= 1);
  assert.equal(conversationInboxBody.envelopes[0]?.messageId, "msg-1");
  assert.equal(conversationInboxBody.envelopes[0]?.envelope.aad.messageId, "msg-1");

  await assertMessageTargetIntegrity({
    apiBase: API_BASE,
    databasePath,
    conversationId: "conv-1",
    messageId: "msg-1",
    senderDeviceId: sender.deviceId,
    receiver,
  });

  const deviceInboxResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(receiver.deviceId)}/inbox?installationId=${encodeURIComponent(receiver.installationId)}`, {
    headers: {
      Authorization: `Bearer ${receiver.token}`,
      "x-device-id": receiver.deviceId,
    },
  });

  assert.equal(deviceInboxResponse.status, 200);
  const deviceInboxBody = (await deviceInboxResponse.json()) as { count: number };
  assert.equal(deviceInboxBody.count, 1);

  const receiverDeviceBConversationPollResponse = await fetch(
    `${API_BASE}/conversations/conv-1/messages?installationId=${encodeURIComponent(receiverSecondInstallationId)}&consume=false`,
    {
      headers: {
        Authorization: `Bearer ${receiverSecondToken}`,
        "x-device-id": receiverDeviceB.deviceId,
      },
    },
  );

  assert.equal(receiverDeviceBConversationPollResponse.status, 200);
  const receiverDeviceBConversationPollBody = (await receiverDeviceBConversationPollResponse.json()) as {
    receiverDeviceId: string;
    count: number;
    envelopes: Array<{ messageId: string }>;
  };
  console.log("[test-device-correlation] conversation poll", {
    targetedReceiverDeviceId: receiver.deviceId,
    polledAsDeviceId: receiverDeviceB.deviceId,
    responseReceiverDeviceId: receiverDeviceBConversationPollBody.receiverDeviceId,
    count: receiverDeviceBConversationPollBody.count,
  });
  assert.equal(receiverDeviceBConversationPollBody.receiverDeviceId, receiverDeviceB.deviceId);
  assert.equal(receiverDeviceBConversationPollBody.count, 0);
  assert.equal(receiverDeviceBConversationPollBody.envelopes.length, 0);

  const receiverDeviceBInboxResponse = await fetch(
    `${API_BASE}/devices/${encodeURIComponent(receiverDeviceB.deviceId)}/inbox?installationId=${encodeURIComponent(receiverSecondInstallationId)}`,
    {
      headers: {
        Authorization: `Bearer ${receiverSecondToken}`,
        "x-device-id": receiverDeviceB.deviceId,
      },
    },
  );
  assert.equal(receiverDeviceBInboxResponse.status, 200);
  const receiverDeviceBInboxBody = (await receiverDeviceBInboxResponse.json()) as { receiverDeviceId: string; count: number };
  console.log("[test-device-correlation] inbox poll", {
    targetedReceiverDeviceId: receiver.deviceId,
    polledAsDeviceId: receiverDeviceB.deviceId,
    responseReceiverDeviceId: receiverDeviceBInboxBody.receiverDeviceId,
    count: receiverDeviceBInboxBody.count,
  });
  assert.equal(receiverDeviceBInboxBody.receiverDeviceId, receiverDeviceB.deviceId);
  assert.equal(receiverDeviceBInboxBody.count, 0);

  const wrongMetadataResponse = await fetch(`${API_BASE}/conversations/conv-2/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify(envelopeBody),
  });

  assert.equal(wrongMetadataResponse.status, 400);
});


test("inbox consume semantics require explicit ack commit and cursor survives restart", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const startServer = () =>
    spawn("node", ["--experimental-strip-types", "src/index.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(API_PORT),
        DATABASE_PATH: databasePath,
        JWT_SECRET: "test-secret",
      },
      stdio: "pipe",
    });

  let serverProcess = startServer();
  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const registerUser = async (username: string) => {
    const installationId = `${username}-install-1`;
    const registerResponse = await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });
    assert.equal(registerResponse.status, 201);

    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId }),
    });
    assert.equal(loginResponse.status, 200);
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceName: `${username}-device`, installationId }),
    });

    assert.equal(deviceResponse.status, 201);
    const { deviceId } = (await deviceResponse.json()) as { deviceId: string };

    return { token, installationId, deviceId };
  };

  const sender = await registerUser(`sender_${Date.now()}`);
  const receiver = await registerUser(`receiver_${Date.now()}`);

  for (let i = 1; i <= 2; i += 1) {
    const response = await fetch(`${API_BASE}/conversations/conv-consume/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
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
          keySessionRef: "session-a:epoch:0",
          nonce: `nonce-${i}`,
          ciphertext: `ciphertext-${i}`,
          authTag: `tag-${i}`,
          aad: {
            conversationId: "conv-consume",
            senderId: sender.deviceId,
            messageId: `msg-${i}`,
            timestampBucket: "2026-03-06T12:00Z",
          },
          ratchet: {
            messageCounter: i,
            receiveCounterHint: i - 1,
            keyEpoch: 0,
          },
        },
      }),
    });
    assert.equal(response.status, 201);
  }

  const firstFetch = await fetch(
    `${API_BASE}/devices/${encodeURIComponent(receiver.deviceId)}/inbox?installationId=${encodeURIComponent(receiver.installationId)}&conversationId=conv-consume&senderDeviceId=${encodeURIComponent(sender.deviceId)}&consume=false`,
    {
      headers: {
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
    },
  );

  assert.equal(firstFetch.status, 200);
  const firstBody = (await firstFetch.json()) as { count: number; cursor: string | null };
  assert.equal(firstBody.count, 2);
  assert.equal(typeof firstBody.cursor, "string");

  const secondFetchWithoutAck = await fetch(
    `${API_BASE}/devices/${encodeURIComponent(receiver.deviceId)}/inbox?installationId=${encodeURIComponent(receiver.installationId)}&conversationId=conv-consume&senderDeviceId=${encodeURIComponent(sender.deviceId)}&consume=false`,
    {
      headers: {
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
    },
  );
  assert.equal(secondFetchWithoutAck.status, 200);
  const secondBodyWithoutAck = (await secondFetchWithoutAck.json()) as { count: number };
  assert.equal(secondBodyWithoutAck.count, 2);

  const ackResponse = await fetch(
    `${API_BASE}/conversations/conv-consume/messages/ack?installationId=${encodeURIComponent(receiver.installationId)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
      body: JSON.stringify({ cursor: firstBody.cursor }),
    },
  );

  assert.equal(ackResponse.status, 200);

  const thirdFetchAfterAck = await fetch(
    `${API_BASE}/devices/${encodeURIComponent(receiver.deviceId)}/inbox?installationId=${encodeURIComponent(receiver.installationId)}&conversationId=conv-consume&senderDeviceId=${encodeURIComponent(sender.deviceId)}&consume=false`,
    {
      headers: {
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
    },
  );

  assert.equal(thirdFetchAfterAck.status, 200);
  const thirdBodyAfterAck = (await thirdFetchAfterAck.json()) as { count: number };
  assert.equal(thirdBodyAfterAck.count, 0);

  const duplicateAckResponse = await fetch(
    `${API_BASE}/conversations/conv-consume/messages/ack?installationId=${encodeURIComponent(receiver.installationId)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
      body: JSON.stringify({ cursor: firstBody.cursor }),
    },
  );
  assert.equal(duplicateAckResponse.status, 200);

  serverProcess.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 250));
  serverProcess = startServer();
  await waitForServer();

  const postRestartFetch = await fetch(
    `${API_BASE}/devices/${encodeURIComponent(receiver.deviceId)}/inbox?installationId=${encodeURIComponent(receiver.installationId)}&conversationId=conv-consume&senderDeviceId=${encodeURIComponent(sender.deviceId)}&consume=false`,
    {
      headers: {
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
    },
  );

  assert.equal(postRestartFetch.status, 200);
  const postRestartBody = (await postRestartFetch.json()) as { count: number };
  assert.equal(postRestartBody.count, 0);

  const withCursorFetch = await fetch(
    `${API_BASE}/devices/${encodeURIComponent(receiver.deviceId)}/inbox?installationId=${encodeURIComponent(receiver.installationId)}&cursor=${encodeURIComponent(firstBody.cursor as string)}&consume=false`,
    {
      headers: {
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
    },
  );

  assert.equal(withCursorFetch.status, 200);
  const withCursorBody = (await withCursorFetch.json()) as { count: number };
  assert.equal(withCursorBody.count, 0);
});



test("sender can store encrypted message while recipient is offline and recipient receives after next login", async (t) => {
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

  const registerUser = async (username: string, installationId: string) => {
    const registerResponse = await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });

    assert.equal(registerResponse.status, 201);

    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId }),
    });

    assert.equal(loginResponse.status, 200);
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceName: `${username}-device`, installationId }),
    });

    assert.equal(deviceResponse.status, 201);
    const device = (await deviceResponse.json()) as { deviceId: string };

    return { token, deviceId: device.deviceId, installationId };
  };

  const sender = await registerUser("offline_sender", "sender-install-1");
  const receiver = await registerUser("offline_receiver", "receiver-install-1");

  const sendWhileOfflineResponse = await fetch(`${API_BASE}/conversations/offline-conv/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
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
        keySessionRef: "session-offline:epoch:0",
        nonce: "bm9uY2Utb2ZmbGluZS0x",
        ciphertext: "Y2lwaGVydGV4dC1vZmZsaW5lLTE=",
        authTag: "YXV0aC10YWctb2ZmbGluZS0x",
        aad: {
          conversationId: "offline-conv",
          senderId: sender.deviceId,
          messageId: "offline-msg-1",
          timestampBucket: "2026-03-06T12:10Z",
        },
        ratchet: {
          messageCounter: 1,
          receiveCounterHint: 0,
          keyEpoch: 0,
        },
      },
    }),
  });

  assert.equal(sendWhileOfflineResponse.status, 201);

  // Recipient comes back online later and logs in again with the same installation/device.
  const reloginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "offline_receiver", password: "supersecret", installationId: receiver.installationId }),
  });
  assert.equal(reloginResponse.status, 200);
  const reloginToken = ((await reloginResponse.json()) as { accessToken: string }).accessToken;

  const inboxResponse = await fetch(`${API_BASE}/conversations/offline-conv/messages?installationId=${encodeURIComponent(receiver.installationId)}&senderDeviceId=${encodeURIComponent(sender.deviceId)}`, {
    headers: {
      Authorization: `Bearer ${reloginToken}`,
      "x-device-id": receiver.deviceId,
    },
  });

  assert.equal(inboxResponse.status, 200);
  const inboxBody = (await inboxResponse.json()) as {
    count: number;
    envelopes: Array<{ messageId: string; envelope: { aad: { messageId: string } } }>;
  };

  assert.equal(inboxBody.count, 1);
  assert.equal(inboxBody.envelopes[0]?.messageId, "offline-msg-1");
  assert.equal(inboxBody.envelopes[0]?.envelope.aad.messageId, "offline-msg-1");
});

test("prekey bundle claim is idempotent across retries and can be linked to an encrypted envelope delivery", async (t) => {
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

  const registerUser = async (username: string, installationId: string) => {
    const registerResponse = await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });

    assert.equal(registerResponse.status, 201);

    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId }),
    });

    assert.equal(loginResponse.status, 200);
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceName: `${username}-device`, installationId }),
    });

    assert.equal(deviceResponse.status, 201);
    const device = (await deviceResponse.json()) as { deviceId: string };

    return { username, token, deviceId: device.deviceId, installationId };
  };

  const sender = await registerUser("prekey_sender", "prekey-sender-install");
  const recipient = await registerUser("prekey_recipient", "prekey-recipient-install");

  const unauthenticatedUploadResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(recipient.deviceId)}/prekeys?installationId=${encodeURIComponent(recipient.installationId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signedPrekey: { keyId: 1, algorithm: "x25519", publicKey: "spk", signature: "sig" }, oneTimePrekeys: [] }),
  });

  assert.equal(unauthenticatedUploadResponse.status, 401);

  const uploadResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(recipient.deviceId)}/prekeys?installationId=${encodeURIComponent(recipient.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${recipient.token}`,
      "x-device-id": recipient.deviceId,
    },
    body: JSON.stringify({
      signedPrekey: {
        keyId: 42,
        algorithm: "x25519",
        publicKey: "signed-public-key",
        signature: "signed-signature",
      },
      oneTimePrekeys: [
        { keyId: 101, algorithm: "x25519", publicKey: "otpk-101" },
        { keyId: 102, algorithm: "x25519", publicKey: "otpk-102" },
      ],
    }),
  });

  assert.equal(uploadResponse.status, 200);

  const firstClaimId = "claim-prekey-1";
  const firstBundleResponse = await fetch(
    `${API_BASE}/users/${encodeURIComponent(recipient.username)}/prekey-bundle?installationId=${encodeURIComponent(sender.installationId)}&claimId=${encodeURIComponent(firstClaimId)}&recipientDeviceId=${encodeURIComponent(recipient.deviceId)}`,
    {
      headers: {
        Authorization: `Bearer ${sender.token}`,
        "x-device-id": sender.deviceId,
      },
    },
  );

  assert.equal(firstBundleResponse.status, 200);
  const firstBundleBody = (await firstBundleResponse.json()) as {
    recipientDeviceId: string;
    claimId: string;
    identityKey: null;
    signedPrekey: { keyId: number; publicKey: string; signature: string; status: string };
    oneTimePrekey: { keyId: number; publicKey: string; status: string } | null;
    meta: { capabilities: { prekeysEnabled: boolean; prekeys: boolean } };
  };

  assert.equal(firstBundleBody.recipientDeviceId, recipient.deviceId);
  assert.equal(firstBundleBody.claimId, firstClaimId);
  assert.equal(firstBundleBody.identityKey, null);
  assert.equal(firstBundleBody.signedPrekey.keyId, 42);
  assert.equal(firstBundleBody.signedPrekey.publicKey, "signed-public-key");
  assert.equal(firstBundleBody.signedPrekey.signature, "signed-signature");
  assert.equal(firstBundleBody.signedPrekey.status, "current");
  assert.equal(firstBundleBody.meta.capabilities.prekeysEnabled, true);
  assert.equal(firstBundleBody.meta.capabilities.prekeys, true);
  assert.ok(firstBundleBody.oneTimePrekey);
  const firstOneTimeKey = firstBundleBody.oneTimePrekey;

  const repeatedClaimResponse = await fetch(
    `${API_BASE}/users/${encodeURIComponent(recipient.username)}/prekey-bundle?installationId=${encodeURIComponent(sender.installationId)}&claimId=${encodeURIComponent(firstClaimId)}&recipientDeviceId=${encodeURIComponent(recipient.deviceId)}`,
    {
      headers: {
        Authorization: `Bearer ${sender.token}`,
        "x-device-id": sender.deviceId,
      },
    },
  );

  assert.equal(repeatedClaimResponse.status, 200);
  const repeatedClaimBody = (await repeatedClaimResponse.json()) as {
    claimId: string;
    oneTimePrekey: { keyId: number; publicKey: string; status: string } | null;
  };
  assert.equal(repeatedClaimBody.claimId, firstClaimId);
  assert.deepEqual(repeatedClaimBody.oneTimePrekey, firstOneTimeKey);

  const prekeyLinkedSessionRef = `x3dh:${firstClaimId}:spk:${firstBundleBody.signedPrekey.keyId}:otpk:${firstOneTimeKey?.keyId ?? "none"}`;
  assert.ok(prekeyLinkedSessionRef.includes(`:${firstClaimId}:`));
  assert.ok(prekeyLinkedSessionRef.endsWith(`:otpk:${firstOneTimeKey?.keyId ?? "none"}`));

  const sendResponse = await fetch(`${API_BASE}/conversations/prekey-conv/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify({
      receiverDeviceId: recipient.deviceId,
      envelope: {
        envelopeVersion: "v1",
        algorithmVersion: "aead-aes-256-gcm-v1",
        senderDeviceId: sender.deviceId,
        keySessionRef: prekeyLinkedSessionRef,
        nonce: "bm9uY2UtcHJla2V5LTE=",
        ciphertext: "Y2lwaGVydGV4dC1wcmVrZXktMQ==",
        authTag: "YXV0aC10YWctcHJla2V5LTE=",
        aad: {
          conversationId: "prekey-conv",
          senderId: sender.deviceId,
          messageId: "prekey-msg-1",
          timestampBucket: "2026-03-06T14:00Z",
        },
        ratchet: {
          messageCounter: 1,
          receiveCounterHint: 0,
          keyEpoch: 0,
        },
      },
    }),
  });

  assert.equal(sendResponse.status, 201);

  const recipientInboxResponse = await fetch(
    `${API_BASE}/devices/${encodeURIComponent(recipient.deviceId)}/inbox?installationId=${encodeURIComponent(recipient.installationId)}&conversationId=${encodeURIComponent("prekey-conv")}&senderDeviceId=${encodeURIComponent(sender.deviceId)}&consume=false`,
    {
      headers: {
        Authorization: `Bearer ${recipient.token}`,
        "x-device-id": recipient.deviceId,
      },
    },
  );

  assert.equal(recipientInboxResponse.status, 200);
  const recipientInboxBody = (await recipientInboxResponse.json()) as {
    count: number;
    envelopes: Array<{
      messageId: string;
      keySessionRef: string;
      keyEpoch: number;
      messageCounter: number;
      receiveCounterHint: number;
      createdAt: string;
      envelope: { aad: { messageId: string } };
    }>;
  };

  assert.equal(recipientInboxBody.count, 1);
  assert.equal(recipientInboxBody.envelopes[0]?.messageId, "prekey-msg-1");
  assert.equal(recipientInboxBody.envelopes[0]?.envelope.aad.messageId, "prekey-msg-1");
  assert.equal(recipientInboxBody.envelopes[0]?.messageCounter, 1);
  assert.equal(recipientInboxBody.envelopes[0]?.receiveCounterHint, 0);
  assert.equal(recipientInboxBody.envelopes[0]?.keyEpoch, 0);
  assert.equal(
    recipientInboxBody.envelopes[0]?.keySessionRef,
    prekeyLinkedSessionRef,
  );
  assert.ok(Date.parse(recipientInboxBody.envelopes[0]?.createdAt ?? "") > 0);

  const secondClaimResponse = await fetch(
    `${API_BASE}/users/${encodeURIComponent(recipient.username)}/prekey-bundle?installationId=${encodeURIComponent(sender.installationId)}&claimId=claim-prekey-2&recipientDeviceId=${encodeURIComponent(recipient.deviceId)}`,
    {
      headers: {
        Authorization: `Bearer ${sender.token}`,
        "x-device-id": sender.deviceId,
      },
    },
  );

  assert.equal(secondClaimResponse.status, 200);
  const secondClaimBody = (await secondClaimResponse.json()) as {
    oneTimePrekey: { keyId: number; publicKey: string; status: string } | null;
  };

  assert.ok(secondClaimBody.oneTimePrekey);
  assert.notDeepEqual(secondClaimBody.oneTimePrekey, firstOneTimeKey);

  const exhaustedClaimResponse = await fetch(
    `${API_BASE}/users/${encodeURIComponent(recipient.username)}/prekey-bundle?installationId=${encodeURIComponent(sender.installationId)}&claimId=claim-prekey-3&recipientDeviceId=${encodeURIComponent(recipient.deviceId)}`,
    {
      headers: {
        Authorization: `Bearer ${sender.token}`,
        "x-device-id": sender.deviceId,
      },
    },
  );

  assert.equal(exhaustedClaimResponse.status, 200);
  const exhaustedClaimBody = (await exhaustedClaimResponse.json()) as {
    claimId: string;
    oneTimePrekey: { keyId: number; publicKey: string; status: string } | null;
  };

  assert.equal(exhaustedClaimBody.claimId, "claim-prekey-3");
  assert.equal(exhaustedClaimBody.oneTimePrekey, null);

  const fallbackSessionRef = `x3dh:${exhaustedClaimBody.claimId}:spk:${firstBundleBody.signedPrekey.keyId}:otpk:none`;
  assert.ok(fallbackSessionRef.endsWith(":otpk:none"));

  const fallbackSendResponse = await fetch(`${API_BASE}/conversations/prekey-conv/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify({
      receiverDeviceId: recipient.deviceId,
      envelope: {
        envelopeVersion: "v1",
        algorithmVersion: "aead-aes-256-gcm-v1",
        senderDeviceId: sender.deviceId,
        keySessionRef: fallbackSessionRef,
        nonce: "bm9uY2UtcHJla2V5LWZhbGxiYWNrLTE=",
        ciphertext: "Y2lwaGVydGV4dC1wcmVrZXktZmFsbGJhY2stMQ==",
        authTag: "YXV0aC10YWctcHJla2V5LWZhbGxiYWNrLTE=",
        aad: {
          conversationId: "prekey-conv",
          senderId: sender.deviceId,
          messageId: "prekey-msg-fallback-1",
          timestampBucket: "2026-03-06T14:01Z",
        },
        ratchet: {
          messageCounter: 2,
          receiveCounterHint: 1,
          keyEpoch: 0,
        },
      },
    }),
  });

  assert.equal(fallbackSendResponse.status, 201);

  const recipientInboxAfterFallbackResponse = await fetch(
    `${API_BASE}/devices/${encodeURIComponent(recipient.deviceId)}/inbox?installationId=${encodeURIComponent(recipient.installationId)}&conversationId=${encodeURIComponent("prekey-conv")}&senderDeviceId=${encodeURIComponent(sender.deviceId)}`,
    {
      headers: {
        Authorization: `Bearer ${recipient.token}`,
        "x-device-id": recipient.deviceId,
      },
    },
  );

  assert.equal(recipientInboxAfterFallbackResponse.status, 200);
  const recipientInboxAfterFallbackBody = (await recipientInboxAfterFallbackResponse.json()) as {
    count: number;
    envelopes: Array<{ messageId: string; keySessionRef: string }>;
  };

  assert.equal(recipientInboxAfterFallbackBody.count, 2);
  const fallbackEnvelope = recipientInboxAfterFallbackBody.envelopes.find((envelope) => envelope.messageId === "prekey-msg-fallback-1");
  assert.ok(fallbackEnvelope);
  assert.equal(fallbackEnvelope?.keySessionRef, fallbackSessionRef);

  const handshakePollResponse = await fetch(
    `${API_BASE}/conversations/${encodeURIComponent("prekey-conv")}/handshake?installationId=${encodeURIComponent(recipient.installationId)}&senderDeviceId=${encodeURIComponent(sender.deviceId)}`,
    {
      headers: {
        Authorization: `Bearer ${recipient.token}`,
        "x-device-id": recipient.deviceId,
      },
    },
  );

  assert.equal(handshakePollResponse.status, 200);
  const handshakePollBody = (await handshakePollResponse.json()) as { count: number };
  assert.equal(handshakePollBody.count, 0);
});

test("prekey endpoints return feature-disabled error with capability metadata when PREKEYS_ENABLED is false", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "false",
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
    body: JSON.stringify({ username: "disabled_sender", displayName: "disabled_sender", password: "supersecret" }),
  });
  assert.equal(registerResponse.status, 201);

  const loginResponse = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "disabled_sender", password: "supersecret", installationId: "disabled-install" }),
  });
  assert.equal(loginResponse.status, 200);
  const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

  const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ deviceName: "disabled-device", installationId: "disabled-install" }),
  });
  assert.equal(deviceResponse.status, 201);
  const deviceId = ((await deviceResponse.json()) as { deviceId: string }).deviceId;

  const uploadResponse = await fetch(`${API_BASE}/devices/${encodeURIComponent(deviceId)}/prekeys?installationId=disabled-install`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-device-id": deviceId,
    },
    body: JSON.stringify({
      signedPrekey: { keyId: 10, algorithm: "x25519", publicKey: "spk", signature: "sig" },
      oneTimePrekeys: [{ keyId: 11, algorithm: "x25519", publicKey: "otpk" }],
    }),
  });

  assert.equal(uploadResponse.status, 404);
  const uploadBody = (await uploadResponse.json()) as {
    code: string;
    meta: { capabilities: { prekeysEnabled: boolean; prekeys: boolean } };
  };
  assert.equal(uploadBody.code, "FEATURE_DISABLED");
  assert.equal(uploadBody.meta.capabilities.prekeysEnabled, false);
  assert.equal(uploadBody.meta.capabilities.prekeys, false);
});


test("conversation summaries endpoint returns canonical conversation rows for authenticated user", async (t) => {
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

  const registerUser = async (username: string, installationSuffix: string) => {
    const registerResponse = await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });

    assert.equal(registerResponse.status, 201);

    const installationId = `${username}-${installationSuffix}`;
    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId }),
    });

    assert.equal(loginResponse.status, 200);
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceName: `${username}-device`, installationId }),
    });

    assert.equal(deviceResponse.status, 201);
    const device = (await deviceResponse.json()) as { deviceId: string };

    return { token, deviceId: device.deviceId, installationId };
  };

  const alpha = await registerUser("alpha_user", "install-1");
  const beta = await registerUser("beta_user", "install-1");
  const gamma = await registerUser("gamma_user", "install-1");

  const envelopeToBeta = {
    receiverDeviceId: beta.deviceId,
    envelope: {
      envelopeVersion: "v1",
      algorithmVersion: "aead-aes-256-gcm-v1",
      senderDeviceId: alpha.deviceId,
      keySessionRef: "session-ab:epoch:0",
      nonce: "bm9uY2UtYWI=",
      ciphertext: "Y2lwaGVydGV4dC1hYg==",
      authTag: "YXV0aC10YWctYWI=",
      aad: {
        conversationId: "DM:Alpha_User:Beta_User",
        senderId: alpha.deviceId,
        messageId: "ab-1",
        timestampBucket: "2026-03-06T13:00Z",
      },
      ratchet: {
        messageCounter: 1,
        receiveCounterHint: 0,
        keyEpoch: 0,
      },
    },
  };

  const storeResponse = await fetch(`${API_BASE}/conversations/${encodeURIComponent("DM:Alpha_User:Beta_User")}/messages?installationId=${encodeURIComponent(alpha.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${alpha.token}`,
      "x-device-id": alpha.deviceId,
    },
    body: JSON.stringify(envelopeToBeta),
  });

  assert.equal(storeResponse.status, 201);

  const handshakeResponse = await fetch(`${API_BASE}/conversations/${encodeURIComponent("DM:alpha_user:gamma_user")}/handshake?installationId=${encodeURIComponent(alpha.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${alpha.token}`,
      "x-device-id": alpha.deviceId,
    },
    body: JSON.stringify({
      recipientDeviceId: gamma.deviceId,
      handshakeId: "hs-alpha-gamma",
      stage: "init",
      payload: {
        version: 1,
      },
    }),
  });

  assert.equal(handshakeResponse.status, 201);

  const unauthenticatedResponse = await fetch(`${API_BASE}/conversations/summaries`);
  assert.equal(unauthenticatedResponse.status, 401);

  const summariesResponse = await fetch(`${API_BASE}/conversations/summaries`, {
    headers: {
      Authorization: `Bearer ${alpha.token}`,
    },
  });

  assert.equal(summariesResponse.status, 200);
  const summariesBody = (await summariesResponse.json()) as {
    conversations: Array<{ conversationId: string; username: string; displayName: string; updatedAt: string }>;
  };

  assert.equal(Array.isArray(summariesBody.conversations), true);
  assert.equal(summariesBody.conversations.length, 2);

  for (const row of summariesBody.conversations) {
    assert.equal(row.conversationId, row.conversationId.trim().toLowerCase());
    assert.match(row.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  }

  const ids = summariesBody.conversations.map((row) => row.conversationId);
  assert.deepEqual(ids.sort(), ["dm:alpha_user:beta_user", "dm:alpha_user:gamma_user"]);

  const betaSummary = summariesBody.conversations.find((row) => row.conversationId === "dm:alpha_user:beta_user");
  assert.equal(betaSummary?.username, "beta_user");

  const gammaSummary = summariesBody.conversations.find((row) => row.conversationId === "dm:alpha_user:gamma_user");
  assert.equal(gammaSummary?.username, "gamma_user");

  const betaSummariesResponse = await fetch(`${API_BASE}/conversations/summaries`, {
    headers: {
      Authorization: `Bearer ${beta.token}`,
    },
  });

  assert.equal(betaSummariesResponse.status, 200);
  const betaSummariesBody = (await betaSummariesResponse.json()) as {
    conversations: Array<{ conversationId: string; username: string; displayName: string; updatedAt: string }>;
  };

  const alphaSummaryForBeta = betaSummariesBody.conversations.find((row) => row.conversationId === "dm:alpha_user:beta_user");
  assert.equal(alphaSummaryForBeta?.username, "alpha_user");
});

test("dev envelope cleanup endpoint is forbidden in production mode", async (t) => {
  const apiPort = 3906;
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-prod-cleanup-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(apiPort),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      NODE_ENV: "production",
      DEV_ADMIN_TOKEN: "cleanup-secret",
    },
    stdio: "pipe",
  });

  const waitForLocalServer = async (timeoutMs = 5000): Promise<void> => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      try {
        const response = await fetch(`${apiBase}/health`);
        if (response.ok) {
          return;
        }
      } catch {
        // server not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("timed out waiting for API server");
  };

  await waitForLocalServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const cleanupResponse = await fetch(`${apiBase}/dev/ratchet/message-envelopes/delete`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-dev-admin-token": "cleanup-secret",
    },
    body: JSON.stringify({
      conversationId: "conv-1",
      receiverDeviceId: "device-1",
      messageIdPattern: "legacy-%",
    }),
  });

  assert.equal(cleanupResponse.status, 403);
  const body = (await cleanupResponse.json()) as { code: string };
  assert.equal(body.code, "DEV_ONLY_ENDPOINT");
});

test("dev envelope cleanup endpoint works in test mode with admin token", async (t) => {
  const apiPort = 3907;
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-dev-cleanup-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(apiPort),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      NODE_ENV: "test",
      DEV_ADMIN_TOKEN: "cleanup-secret",
    },
    stdio: "pipe",
  });

  const waitForLocalServer = async (timeoutMs = 5000): Promise<void> => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      try {
        const response = await fetch(`${apiBase}/health`);
        if (response.ok) {
          return;
        }
      } catch {
        // server not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("timed out waiting for API server");
  };

  await waitForLocalServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const registerUser = async (username: string) => {
    const installationId = `${username}-install-1`;
    const registerResponse = await fetch(`${apiBase}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });
    assert.equal(registerResponse.status, 201);

    const loginResponse = await fetch(`${apiBase}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId }),
    });
    assert.equal(loginResponse.status, 200);

    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;
    const deviceResponse = await fetch(`${apiBase}/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceName: `${username}-device`, installationId }),
    });
    assert.equal(deviceResponse.status, 201);

    const device = (await deviceResponse.json()) as { deviceId: string };
    return { token, deviceId: device.deviceId, installationId };
  };

  const sender = await registerUser("cleanup_sender");
  const receiver = await registerUser("cleanup_receiver");

  const storeResponse = await fetch(`${apiBase}/conversations/conv-cleanup/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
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
        keySessionRef: "legacy:epoch:1",
        nonce: "bm9uY2U=",
        ciphertext: "Y2lwaGVydGV4dA==",
        authTag: "YXV0aA==",
        aad: {
          conversationId: "conv-cleanup",
          senderId: sender.deviceId,
          messageId: "legacy-msg-1",
          timestampBucket: "2026-03-06T12:00Z",
        },
        ratchet: {
          messageCounter: 1,
          receiveCounterHint: 0,
          keyEpoch: 1,
        },
      },
    }),
  });
  assert.equal(storeResponse.status, 201);

  const cleanupResponse = await fetch(`${apiBase}/dev/ratchet/message-envelopes/delete`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-dev-admin-token": "cleanup-secret",
    },
    body: JSON.stringify({
      conversationId: "conv-cleanup",
      receiverDeviceId: receiver.deviceId,
      messageIdPattern: "legacy-msg-%",
      keySessionRefPattern: "legacy:%",
    }),
  });

  assert.equal(cleanupResponse.status, 200);
  const cleanupBody = (await cleanupResponse.json()) as { removedEnvelopes: number; removedOrderingRows: number };
  assert.equal(cleanupBody.removedEnvelopes, 1);
  assert.equal(cleanupBody.removedOrderingRows, 1);
});

test("conversation inbox retrieval falls back to unfiltered reads for mixed sender devices", async (t) => {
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

  const registerAccount = async (username: string) => {
    const registerResponse = await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });

    assert.equal(registerResponse.status, 201);
  };

  const loginAndRegisterDevice = async (username: string, installationId: string, deviceName: string) => {
    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId }),
    });

    assert.equal(loginResponse.status, 200);
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const deviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceName, installationId }),
    });

    assert.equal(deviceResponse.status, 201);
    const device = (await deviceResponse.json()) as { deviceId: string };

    return { token, installationId, deviceId: device.deviceId };
  };

  await registerAccount("mixed_sender_user");
  await registerAccount("mixed_receiver_user");

  const senderPrimary = await loginAndRegisterDevice("mixed_sender_user", "mixed-sender-install-1", "sender-primary");
  const senderSecondary = await loginAndRegisterDevice("mixed_sender_user", "mixed-sender-install-2", "sender-secondary");
  const receiver = await loginAndRegisterDevice("mixed_receiver_user", "mixed-receiver-install-1", "receiver-primary");

  const postEnvelope = async (sender: { token: string; installationId: string; deviceId: string }, messageId: string, counter: number) => {
    const response = await fetch(`${API_BASE}/conversations/conv-mixed/messages?installationId=${encodeURIComponent(sender.installationId)}`, {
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
          keySessionRef: "mixed:epoch:0",
          nonce: "bm9uY2U=",
          ciphertext: "Y2lwaGVydGV4dA==",
          authTag: "YXV0aA==",
          aad: {
            conversationId: "conv-mixed",
            senderId: sender.deviceId,
            messageId,
            timestampBucket: "2026-03-06T12:00Z",
          },
          ratchet: {
            messageCounter: counter,
            receiveCounterHint: 0,
            keyEpoch: 0,
          },
        },
      }),
    });

    assert.equal(response.status, 201);
  };

  await postEnvelope(senderPrimary, "mixed-msg-1", 1);
  await postEnvelope(senderSecondary, "mixed-msg-2", 2);

  const filteredFetch = await fetch(
    `${API_BASE}/conversations/conv-mixed/messages?installationId=${encodeURIComponent(receiver.installationId)}&senderDeviceId=${encodeURIComponent(senderPrimary.deviceId)}&consume=false`,
    {
      headers: {
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
    }
  );

  assert.equal(filteredFetch.status, 200);
  const filteredBody = (await filteredFetch.json()) as { count: number; envelopes: Array<{ senderDeviceId: string }> };
  assert.equal(filteredBody.count, 1);
  assert.equal(filteredBody.envelopes[0]?.senderDeviceId, senderPrimary.deviceId);

  const unfilteredFetch = await fetch(`${API_BASE}/conversations/conv-mixed/messages?installationId=${encodeURIComponent(receiver.installationId)}&consume=false`, {
    headers: {
      Authorization: `Bearer ${receiver.token}`,
      "x-device-id": receiver.deviceId,
    },
  });

  assert.equal(unfilteredFetch.status, 200);
  const unfilteredBody = (await unfilteredFetch.json()) as { count: number; envelopes: Array<{ senderDeviceId: string }> };
  assert.equal(unfilteredBody.count, 2);
  assert.deepEqual(
    new Set(unfilteredBody.envelopes.map((envelope) => envelope.senderDeviceId)),
    new Set([senderPrimary.deviceId, senderSecondary.deviceId])
  );
});
