import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const apiPort = Number(process.env.SMOKE_API_PORT ?? 3301);
const webPort = Number(process.env.SMOKE_WEB_PORT ?? 3300);
const apiBaseUrl = `http://127.0.0.1:${apiPort}`;
const webBaseUrl = `http://127.0.0.1:${webPort}`;
const forbiddenConsoleFragment = "can't access lexical declaration";

function spawnServer(command, args, extraEnv) {
  const child = spawn(command, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      ...extraEnv,
    },
  });

  return child;
}

async function waitForOk(url, label) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < 30_000) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // service is still booting
    }

    await delay(250);
  }

  throw new Error(`Timeout waiting for ${label} at ${url}`);
}

function summarizeFirstException(exceptions) {
  if (exceptions.length === 0) {
    return "none";
  }

  const first = exceptions[0];
  return `${first.route} :: ${first.message}`;
}

async function registerUserViaApi({ username, displayName, password }) {
  const response = await fetch(`${apiBaseUrl}/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, displayName, password }),
  });

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(body?.message || `Unable to register user ${username}.`);
  }
}

async function ensureOnAppHome(page) {
  await page.goto(`${webBaseUrl}/app`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1000);

  if (page.url().endsWith("/device-setup")) {
    await page.fill('input[name="deviceName"]', "Smoke Device");
    await page.click('button[type="submit"]');
    await page.waitForURL("**/app", { timeout: 15_000 });
    await page.waitForTimeout(500);
  }
}

async function runSmokeCheck() {
  const apiProcess = spawnServer("node", ["--experimental-strip-types", "apps/api/src/index.ts"], {
    HOST: "127.0.0.1",
    PORT: String(apiPort),
  });

  const webProcess = spawnServer("node", ["--experimental-strip-types", "apps/web/server.ts"], {
    HOST: "127.0.0.1",
    PORT: String(webPort),
    API_BASE_URL: apiBaseUrl,
  });

  const children = [apiProcess, webProcess];

  try {
    await waitForOk(`${apiBaseUrl}/health`, "api");
    await waitForOk(`${webBaseUrl}/login`, "web");

    const timestamp = Date.now();
    const password = "smoke-pass-123";
    const primaryUser = { username: `smoke_${timestamp}`, displayName: "Smoke Primary", password };
    const userA = { username: `smoke_a_${timestamp}`, displayName: "Smoke User A", password };
    const userB = { username: `smoke_b_${timestamp}`, displayName: "Smoke User B", password };

    await registerUserViaApi(primaryUser);
    await registerUserViaApi(userA);
    await registerUserViaApi(userB);

    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage();
      const exceptions = [];
      const consoleErrors = [];

      page.on("pageerror", (error) => {
        exceptions.push({
          route: new URL(page.url()).pathname || "(unknown)",
          message: error.message,
        });
      });

      page.on("console", (message) => {
        if (message.type() !== "error") {
          return;
        }

        const text = message.text();
        const route = page.url() ? new URL(page.url()).pathname : "(unknown)";
        const item = { route, message: text };
        consoleErrors.push(item);
        exceptions.push(item);
      });

      await page.goto(`${webBaseUrl}/login`, { waitUntil: "domcontentloaded" });
      await page.fill('input[name="username"]', primaryUser.username);
      await page.fill('input[name="password"]', primaryUser.password);
      await page.click('button[type="submit"]');

      await page.waitForURL((url) => {
        const path = url.pathname;
        return path === "/app" || path === "/device-setup";
      });

      await ensureOnAppHome(page);

      await page.waitForSelector('.algorithm-chip:has-text("Public key format: spki/base64")');
      const hasExpectedPublicKeyFormatChip =
        (await page.locator('.algorithm-chip:has-text("Public key format: spki/base64")').count()) > 0;

      if (!hasExpectedPublicKeyFormatChip) {
        throw new Error('[smoke:/app] expected "Public key format: spki/base64" algorithm chip when key material is present');
      }

      const searchInput = page.getByLabel("Search users");
      await searchInput.fill(userA.username);
      await page.waitForSelector(`.search-result-item:has-text("@${userA.username}")`);
      await page.locator(`.search-result-item:has-text("@${userA.username}") button:has-text("Start conversation")`).click();

      await searchInput.fill(userB.username);
      await page.waitForSelector(`.search-result-item:has-text("@${userB.username}")`);
      await page.locator(`.search-result-item:has-text("@${userB.username}") button:has-text("Start conversation")`).click();

      const sidebarA = page.locator(`.conversation-list-item:has-text("@${userA.username}")`);
      const sidebarB = page.locator(`.conversation-list-item:has-text("@${userB.username}")`);
      await sidebarA.waitFor();
      await sidebarB.waitFor();

      const sidebarItems = page.locator('.conversation-list-item');
      if ((await sidebarItems.count()) < 2) {
        throw new Error('[smoke:/app] expected at least two pending conversations in sidebar before sending messages');
      }

      await sidebarA.click();
      await page.waitForSelector(`.conversation-list-item.active:has-text("@${userA.username}")`);
      await sidebarB.click();
      await page.waitForSelector(`.conversation-list-item.active:has-text("@${userB.username}")`);
      await sidebarA.click();
      await page.waitForSelector(`.conversation-list-item.active:has-text("@${userA.username}")`);
      await sidebarA.waitFor();
      await sidebarB.waitFor();

      const lexicalDeclarationError = consoleErrors.find((entry) =>
        entry.message.toLowerCase().includes(forbiddenConsoleFragment)
      );

      if (lexicalDeclarationError) {
        throw new Error(
          `[smoke:/app] forbidden console error: ${lexicalDeclarationError.route} :: ${lexicalDeclarationError.message}`
        );
      }

      if (exceptions.length > 0) {
        throw new Error(`[smoke:/app] first exception: ${summarizeFirstException(exceptions)}`);
      }

      console.log("Smoke check passed: /app loaded with stable pending sidebar conversations.");
    } finally {
      await browser.close();
    }
  } finally {
    for (const child of children) {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    }
  }
}

runSmokeCheck().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
