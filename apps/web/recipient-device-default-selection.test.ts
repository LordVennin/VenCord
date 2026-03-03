import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Page } from "playwright";

const API_PORT = 3921;
const WEB_PORT = 3920;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const WEB_BASE = `http://127.0.0.1:${WEB_PORT}`;

async function waitForOk(url: string, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // booting
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function registerUser(username: string): Promise<void> {
  const response = await fetch(`${API_BASE}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
  });
  assert.equal(response.status, 201);
}

async function login(username: string, installationId: string): Promise<string> {
  const response = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "supersecret", installationId }),
  });
  assert.equal(response.status, 200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

async function registerDevice(token: string, installationId: string, deviceName: string): Promise<string> {
  const response = await fetch(`${API_BASE}/devices/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ installationId, deviceName }),
  });
  assert.equal(response.status, 201);
  return ((await response.json()) as { deviceId: string }).deviceId;
}

async function uploadDeviceKey(token: string, deviceId: string, suffix: string): Promise<void> {
  const response = await fetch(`${API_BASE}/devices/${encodeURIComponent(deviceId)}/keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      publicKey: `recipient-pub-${suffix}`,
      algorithm: { name: "Ed25519" },
      fingerprint: `recipient-fp-${suffix}`,
    }),
  });
  assert.equal(response.status, 201);
}

async function touchLastSeen(token: string, installationId: string, deviceId: string): Promise<void> {
  const response = await fetch(`${API_BASE}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: { Authorization: `Bearer ${token}`, "x-device-id": deviceId },
  });
  assert.equal(response.status, 200);
}

async function loginAndReachApp(page: Page, username: string): Promise<void> {
  await page.goto(`${WEB_BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.fill('input[name="username"]', username);
  await page.fill('input[name="password"]', "supersecret");
  await page.click('button[type="submit"]');
  await page.waitForURL((url) => url.pathname === "/app" || url.pathname === "/device-setup", { timeout: 20_000 });

  if (page.url().includes("/device-setup")) {
    await page.fill('input[name="deviceName"]', `${username}-device`);
    await page.click('button[type="submit"]');
    await page.waitForURL("**/app", { timeout: 20_000 });
  }

  await page.waitForSelector('text=1:1 conversation');
}

test("recipient device default selection prefers most recently seen active device", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "web-recipient-device-selection-test-db-"));
  const databasePath = join(tempDir, "api.sqlite");

  const apiProcess = spawn("node", ["--experimental-strip-types", "apps/api/src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(API_PORT),
      DATABASE_PATH: databasePath,
      JWT_SECRET: "test-secret",
      PREKEYS_ENABLED: "true",
    },
    stdio: "pipe",
  });

  const webProcess = spawn("node", ["--experimental-strip-types", "apps/web/server.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(WEB_PORT),
      API_BASE_URL: API_BASE,
      ENABLE_PREKEY_SESSIONS: "true",
      JWT_SECRET: "test-secret",
    },
    stdio: "pipe",
  });

  t.after(() => {
    apiProcess.kill("SIGTERM");
    webProcess.kill("SIGTERM");
    rmSync(tempDir, { recursive: true, force: true });
  });

  await waitForOk(`${API_BASE}/health`);
  await waitForOk(`${WEB_BASE}/login`);

  const sender = `sender_${Date.now()}`;
  const recipient = `recipient_${Date.now()}`;

  await registerUser(sender);
  await registerUser(recipient);

  const recipientToken = await login(recipient, "recipient-installation-primary");
  const staleDeviceId = await registerDevice(recipientToken, "recipient-installation-primary", "Recipient Laptop");
  await uploadDeviceKey(recipientToken, staleDeviceId, "stale");

  await new Promise((resolve) => setTimeout(resolve, 1200));

  const recentDeviceId = await registerDevice(recipientToken, "recipient-installation-mobile", "Recipient Phone");
  await uploadDeviceKey(recipientToken, recentDeviceId, "recent");
  await touchLastSeen(recipientToken, "recipient-installation-mobile", recentDeviceId);

  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
  });

  const senderContext = await browser.newContext();
  const senderPage = await senderContext.newPage();

  await loginAndReachApp(senderPage, sender);

  await senderPage.fill('input[placeholder="Search by username or display name"]', recipient);
  await senderPage.waitForSelector(`.search-result-item:has-text("@${recipient}")`);
  await senderPage.locator(`.search-result-item:has-text("@${recipient}") button:has-text("Start conversation")`).click();
  await senderPage.waitForSelector(`.conversation-list-item:has-text("@${recipient}")`);
  await senderPage.locator(`.conversation-list-item:has-text("@${recipient}")`).click();

  await senderPage.waitForFunction(() => {
    const select = Array.from(document.querySelectorAll("select")).find((entry) =>
      Array.from(entry.options).some((option) => option.value)
    );
    return Boolean(select && select.value);
  });

  const selectedDeviceId = await senderPage.evaluate(() => {
    const select = Array.from(document.querySelectorAll("select")).find((entry) =>
      Array.from(entry.options).some((option) => option.value)
    );
    return select?.value || "";
  });

  assert.equal(selectedDeviceId, recentDeviceId);
});
