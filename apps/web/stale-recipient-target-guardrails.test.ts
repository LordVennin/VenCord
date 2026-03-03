import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Browser, type Page } from "playwright";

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

async function registerUser(apiBase: string, username: string): Promise<void> {
  const response = await fetch(`${apiBase}/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, displayName: username, password: "supersecret" }),
  });
  assert.equal(response.status, 201);
}

async function login(apiBase: string, username: string, installationId: string): Promise<string> {
  const response = await fetch(`${apiBase}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "supersecret", installationId }),
  });
  assert.equal(response.status, 200);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

async function registerDevice(apiBase: string, token: string, installationId: string, deviceName: string): Promise<string> {
  const response = await fetch(`${apiBase}/devices/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ installationId, deviceName }),
  });
  assert.equal(response.status, 201);
  return ((await response.json()) as { deviceId: string }).deviceId;
}

async function uploadDeviceKey(apiBase: string, token: string, deviceId: string, suffix: string): Promise<void> {
  const response = await fetch(`${apiBase}/devices/${encodeURIComponent(deviceId)}/keys`, {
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

async function touchLastSeen(apiBase: string, token: string, installationId: string, deviceId: string): Promise<void> {
  const response = await fetch(`${apiBase}/devices/mine?installationId=${encodeURIComponent(installationId)}`, {
    headers: { Authorization: `Bearer ${token}`, "x-device-id": deviceId },
  });
  assert.equal(response.status, 200);
}

async function loginAndReachApp(page: Page, webBase: string, username: string): Promise<void> {
  await page.goto(`${webBase}/login`, { waitUntil: "domcontentloaded" });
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

async function setupConversation(page: Page, recipientUsername: string): Promise<void> {
  await page.fill('input[placeholder="Search by username or display name"]', recipientUsername);
  await page.waitForSelector(`.search-result-item:has-text("@${recipientUsername}")`);
  await page.locator(`.search-result-item:has-text("@${recipientUsername}") button:has-text("Start conversation")`).click();
  await page.waitForSelector(`.conversation-list-item:has-text("@${recipientUsername}")`);
  await page.locator(`.conversation-list-item:has-text("@${recipientUsername}")`).click();
  await page.waitForSelector('textarea[placeholder="Write encrypted message"]');
}

async function chooseRecipientDevice(page: Page, deviceId: string): Promise<void> {
  await page.evaluate((id) => {
    const select = Array.from(document.querySelectorAll("select")).find((entry) =>
      Array.from(entry.options).some((option) => option.value === id)
    );
    if (!(select instanceof HTMLSelectElement)) {
      throw new Error("recipient device select not found");
    }
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, deviceId);
}

async function forceStaleClock(page: Page): Promise<void> {
  await page.evaluate(() => {
    const originalNow = Date.now.bind(Date);
    Date.now = () => originalNow() + 11 * 60 * 1000;
  });
}

async function setupScenario(t: test.TestContext, apiPort: number, webPort: number) {
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const webBase = `http://127.0.0.1:${webPort}`;
  const tempDir = mkdtempSync(join(tmpdir(), `web-stale-guardrail-db-${apiPort}-`));
  const databasePath = join(tempDir, "api.sqlite");

  const apiProcess = spawn("node", ["--experimental-strip-types", "apps/api/src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(apiPort),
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
      PORT: String(webPort),
      API_BASE_URL: apiBase,
      ENABLE_PREKEY_SESSIONS: "true",
      JWT_SECRET: "test-secret",
    },
    stdio: "pipe",
  });

  let browser: Browser | null = null;

  t.after(async () => {
    apiProcess.kill("SIGTERM");
    webProcess.kill("SIGTERM");
    if (browser) {
      await browser.close();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  await waitForOk(`${apiBase}/health`);
  await waitForOk(`${webBase}/login`);

  const sender = `sender_${Date.now()}`;
  const recipient = `recipient_${Date.now()}`;
  await registerUser(apiBase, sender);
  await registerUser(apiBase, recipient);

  const recipientToken = await login(apiBase, recipient, "recipient-installation-primary");
  const staleDeviceId = await registerDevice(apiBase, recipientToken, "recipient-installation-primary", "Recipient Laptop");
  await uploadDeviceKey(apiBase, recipientToken, staleDeviceId, "stale");

  await new Promise((resolve) => setTimeout(resolve, 1200));

  const recentDeviceId = await registerDevice(apiBase, recipientToken, "recipient-installation-mobile", "Recipient Phone");
  await uploadDeviceKey(apiBase, recipientToken, recentDeviceId, "recent");
  await touchLastSeen(apiBase, recipientToken, "recipient-installation-mobile", recentDeviceId);

  browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext()).newPage();
  await loginAndReachApp(page, webBase, sender);
  await setupConversation(page, recipient);

  return { page, staleDeviceId, recentDeviceId };
}

test("stale target warning appears and allows intentional send on selected device", async (t) => {
  const { page, staleDeviceId } = await setupScenario(t, 3931, 3930);

  await chooseRecipientDevice(page, staleDeviceId);
  await forceStaleClock(page);

  let confirmMessage = "";
  page.once("dialog", async (dialog) => {
    confirmMessage = dialog.message();
    await dialog.accept();
  });

  await page.fill('textarea[placeholder="Write encrypted message"]', "hello stale target");
  await page.click('button:has-text("Queue encrypted")');

  await page.waitForSelector(`text=Last send targeted device: ${staleDeviceId}`);
  assert.match(confirmMessage, /This device hasn't been seen recently; send anyway\?/);
  assert.match(confirmMessage, /Press OK to keep multi-device targeting/);
});

test("stale target warning cancel switches to most recently active device and sends", async (t) => {
  const { page, staleDeviceId, recentDeviceId } = await setupScenario(t, 3933, 3932);

  await chooseRecipientDevice(page, staleDeviceId);
  await forceStaleClock(page);

  page.once("dialog", async (dialog) => {
    assert.match(dialog.message(), /This device hasn't been seen recently; send anyway\?/);
    await dialog.dismiss();
  });

  await page.fill('textarea[placeholder="Write encrypted message"]', "switch me");
  await page.click('button:has-text("Queue encrypted")');

  await page.waitForSelector(`text=Last send targeted device: ${recentDeviceId}`);
  await page.waitForSelector("text=Switched send target to most recently active device");
});
