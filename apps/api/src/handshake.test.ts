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

test("handshake events preserve handshakeId for init/response and reject malformed response handshakeId", async (t) => {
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

  const sender = await registerUser("hs_sender");
  const receiver = await registerUser("hs_receiver");
  const conversationId = "conv-hs-1";
  const handshakeId = "hs-roundtrip-123";

  const initPayload = {
    version: "v1",
    handshakeId,
    conversationId,
    stage: "init",
    senderDeviceId: sender.deviceId,
    recipientDeviceId: receiver.deviceId,
  };

  const initResponse = await fetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}/handshake?installationId=${encodeURIComponent(sender.installationId)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sender.token}`,
      "x-device-id": sender.deviceId,
    },
    body: JSON.stringify({
      recipientDeviceId: receiver.deviceId,
      handshakeId,
      stage: "init",
      payload: initPayload,
    }),
  });

  assert.equal(initResponse.status, 201);
  const initBody = (await initResponse.json()) as { handshakeId: string };
  assert.equal(initBody.handshakeId, handshakeId);

  const responsePayload = {
    ...initPayload,
    stage: "response",
    senderDeviceId: receiver.deviceId,
    recipientDeviceId: sender.deviceId,
  };

  const responseEventResponse = await fetch(
    `${API_BASE}/conversations/${encodeURIComponent(conversationId)}/handshake?installationId=${encodeURIComponent(receiver.installationId)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
      body: JSON.stringify({
        recipientDeviceId: sender.deviceId,
        handshakeId,
        stage: "response",
        payload: responsePayload,
      }),
    }
  );

  assert.equal(responseEventResponse.status, 201);
  const responseBody = (await responseEventResponse.json()) as { handshakeId: string };
  assert.equal(responseBody.handshakeId, handshakeId);

  const listForSenderResponse = await fetch(
    `${API_BASE}/conversations/${encodeURIComponent(conversationId)}/handshake?installationId=${encodeURIComponent(sender.installationId)}&senderDeviceId=${encodeURIComponent(receiver.deviceId)}&stage=response`,
    {
      headers: {
        Authorization: `Bearer ${sender.token}`,
        "x-device-id": sender.deviceId,
      },
    }
  );

  assert.equal(listForSenderResponse.status, 200);
  const listBody = (await listForSenderResponse.json()) as {
    count: number;
    events: Array<{ handshakeId: string; payload: { handshakeId?: string } }>;
  };
  assert.equal(listBody.count, 1);
  assert.equal(listBody.events[0]?.handshakeId, handshakeId);
  assert.equal(listBody.events[0]?.payload.handshakeId, handshakeId);

  const missingHandshakeIdResponse = await fetch(
    `${API_BASE}/conversations/${encodeURIComponent(conversationId)}/handshake?installationId=${encodeURIComponent(receiver.installationId)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
      body: JSON.stringify({
        recipientDeviceId: sender.deviceId,
        stage: "response",
        payload: responsePayload,
      }),
    }
  );

  assert.equal(missingHandshakeIdResponse.status, 400);
  const missingHandshakeIdBody = (await missingHandshakeIdResponse.json()) as {
    errors: Array<{ field: string; message: string }>;
  };
  assert.equal(missingHandshakeIdBody.errors[0]?.field, "body");
  assert.equal(missingHandshakeIdBody.errors[0]?.message, "handshakeId must be a non-empty string");


  const missingCanonicalFieldResponse = await fetch(
    `${API_BASE}/conversations/${encodeURIComponent(conversationId)}/handshake?installationId=${encodeURIComponent(receiver.installationId)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
      body: JSON.stringify({
        recipientDeviceId: sender.deviceId,
        handshakeId,
        stage: "response",
        payload: {
          ...responsePayload,
          senderDeviceId: "",
        },
      }),
    }
  );

  assert.equal(missingCanonicalFieldResponse.status, 400);
  const missingCanonicalFieldBody = (await missingCanonicalFieldResponse.json()) as {
    errors: Array<{ field: string; message: string }>;
  };
  assert.equal(missingCanonicalFieldBody.errors[0]?.message, "payload.senderDeviceId must be a non-empty string");

  const mismatchedHandshakeIdResponse = await fetch(
    `${API_BASE}/conversations/${encodeURIComponent(conversationId)}/handshake?installationId=${encodeURIComponent(receiver.installationId)}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${receiver.token}`,
        "x-device-id": receiver.deviceId,
      },
      body: JSON.stringify({
        recipientDeviceId: sender.deviceId,
        handshakeId: "hs-mismatch-from-event",
        stage: "response",
        payload: {
          ...responsePayload,
          handshakeId,
        },
      }),
    }
  );

  assert.equal(mismatchedHandshakeIdResponse.status, 400);
  const mismatchedHandshakeIdBody = (await mismatchedHandshakeIdResponse.json()) as {
    errors: Array<{ field: string; message: string }>;
  };
  assert.equal(mismatchedHandshakeIdBody.errors[0]?.field, "body");
  assert.equal(
    mismatchedHandshakeIdBody.errors[0]?.message,
    "handshakeId mismatch between event (hs-mismatch-from-event) and payload (hs-roundtrip-123)"
  );

  const listAfterMismatchResponse = await fetch(
    `${API_BASE}/conversations/${encodeURIComponent(conversationId)}/handshake?installationId=${encodeURIComponent(sender.installationId)}&senderDeviceId=${encodeURIComponent(receiver.deviceId)}&stage=response`,
    {
      headers: {
        Authorization: `Bearer ${sender.token}`,
        "x-device-id": sender.deviceId,
      },
    }
  );

  assert.equal(listAfterMismatchResponse.status, 200);
  const listAfterMismatchBody = (await listAfterMismatchResponse.json()) as {
    count: number;
    events: Array<{ handshakeId: string }>;
  };
  assert.equal(listAfterMismatchBody.count, 1);
  assert.equal(listAfterMismatchBody.events[0]?.handshakeId, handshakeId);
});
