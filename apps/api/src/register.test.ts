import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const API_PORT = 3901;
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

test("POST /auth/register validates input and enforces unique username", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const serverProcess = spawn("node", ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
    },
    stdio: "pipe",
  });

  await waitForServer();

  t.after(() => {
    serverProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  const createdResponse = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "Test_User",
      displayName: "Test User",
      password: "supersecret",
    }),
  });

  assert.equal(createdResponse.status, 201);
  const createdBody = (await createdResponse.json()) as Record<string, string>;
  assert.equal(Object.keys(createdBody).length, 2);
  assert.equal(createdBody.username, "test_user");
  assert.ok(createdBody.id);

  const duplicateResponse = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "test_user",
      displayName: "Duplicate",
      password: "supersecret",
    }),
  });

  assert.equal(duplicateResponse.status, 409);
  assert.deepEqual(await duplicateResponse.json(), {
    code: "USERNAME_TAKEN",
    message: "Username is already taken.",
  });

  const invalidResponse = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "ab",
      displayName: "",
      password: "123",
    }),
  });

  assert.equal(invalidResponse.status, 400);
  assert.deepEqual(await invalidResponse.json(), {
    code: "VALIDATION_ERROR",
    message: "displayName is required and must be a non-empty string",
  });
});
