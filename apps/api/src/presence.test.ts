import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { calculateUserPresenceFromDevices } from "./presence.ts";

const API_PORT = 3905;
const apiDir = dirname(fileURLToPath(import.meta.url));
const apiRootDir = join(apiDir, "..");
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

function buildDevice(id: string, iso: string) {
  return {
    id,
    userId: "u-1",
    installationId: `install-${id}`,
    deviceName: id,
    createdAt: new Date(iso),
    lastSeenAt: new Date(iso),
  };
}

test("calculateUserPresenceFromDevices handles threshold boundary and multi-device behavior", () => {
  const now = new Date("2026-01-01T00:01:00.000Z");

  const exactlyAtThreshold = calculateUserPresenceFromDevices([buildDevice("d-1", "2026-01-01T00:00:00.000Z")], {
    now,
    onlineWindowSeconds: 60,
  });
  assert.equal(exactlyAtThreshold.status, "online");
  assert.equal(exactlyAtThreshold.lastSeenAt, "2026-01-01T00:00:00.000Z");

  const beyondThreshold = calculateUserPresenceFromDevices([buildDevice("d-2", "2026-01-01T00:00:00.000Z")], {
    now: new Date("2026-01-01T00:01:00.001Z"),
    onlineWindowSeconds: 60,
  });
  assert.equal(beyondThreshold.status, "offline");
  assert.equal(beyondThreshold.lastSeenAt, "2026-01-01T00:00:00.000Z");

  const multiDevice = calculateUserPresenceFromDevices(
    [buildDevice("d-older", "2026-01-01T00:00:10.000Z"), buildDevice("d-active", "2026-01-01T00:00:50.000Z")],
    {
      now,
      onlineWindowSeconds: 20,
    },
  );
  assert.equal(multiDevice.status, "online");
  assert.equal(multiDevice.lastSeenAt, "2026-01-01T00:00:50.000Z");

  const noDevices = calculateUserPresenceFromDevices([], { now, onlineWindowSeconds: 60 });
  assert.equal(noDevices.status, "offline");
  assert.equal(noDevices.lastSeenAt, null);
});

test("presence from /users/search updates from authenticated activity and treats any active device as online", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: apiRootDir,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PRESENCE_ONLINE_WINDOW_SECONDS: "1",
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const registerAndLogin = async (username: string, installationId: string) => {
    const registerResponse = await fetch(`${API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
    });
    assert.ok(registerResponse.status === 201 || registerResponse.status === 409);

    const loginResponse = await fetch(`${API_BASE}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: "supersecret", installationId }),
    });
    assert.equal(loginResponse.status, 200);
    const token = ((await loginResponse.json()) as { accessToken: string }).accessToken;

    const registerDeviceResponse = await fetch(`${API_BASE}/devices/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ installationId, deviceName: `${username}-${installationId}` }),
    });

    assert.equal(registerDeviceResponse.status, 201);

    const device = (await registerDeviceResponse.json()) as { deviceId: string };
    return { token, deviceId: device.deviceId, installationId };
  };

  const alice = await registerAndLogin("alice_presence", "alice-install-1");
  const bobFirst = await registerAndLogin("bob_presence", "bob-install-1");
  const bobSecond = await registerAndLogin("bob_presence", "bob-install-2");

  const search = async (): Promise<{ status: string; lastSeenAt: string | null }> => {
    const response = await fetch(`${API_BASE}/users/search?q=bob_presence&limit=8`, {
      headers: {
        Authorization: `Bearer ${alice.token}`,
      },
    });

    assert.equal(response.status, 200);

    const body = (await response.json()) as { users: Array<{ username: string; presence: { status: string; lastSeenAt: string | null } }> };
    const bob = body.users.find((entry) => entry.username === "bob_presence");
    assert.ok(bob);
    return bob.presence;
  };

  const firstSearch = await search();
  assert.equal(firstSearch.status, "online");

  await new Promise((resolve) => setTimeout(resolve, 1200));

  const secondSearch = await search();
  assert.equal(secondSearch.status, "offline");
  assert.ok(secondSearch.lastSeenAt);

  const touchViaMineResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(bobFirst.installationId)}`, {
    headers: {
      Authorization: `Bearer ${bobFirst.token}`,
      "x-device-id": bobFirst.deviceId,
    },
  });

  assert.equal(touchViaMineResponse.status, 200);

  const thirdSearch = await search();
  assert.equal(thirdSearch.status, "online");

  await new Promise((resolve) => setTimeout(resolve, 1200));

  const touchSecondDeviceResponse = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(bobSecond.installationId)}`, {
    headers: {
      Authorization: `Bearer ${bobSecond.token}`,
      "x-device-id": bobSecond.deviceId,
    },
  });

  assert.equal(touchSecondDeviceResponse.status, 200);

  const fourthSearch = await search();
  assert.equal(fourthSearch.status, "online");
});
