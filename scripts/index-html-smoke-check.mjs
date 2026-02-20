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

      const username = `smoke_${Date.now()}`;
      const password = "smoke-pass-123";

      await page.goto(`${webBaseUrl}/register`, { waitUntil: "domcontentloaded" });
      await page.fill('input[name="username"]', username);
      await page.fill('input[name="displayName"]', "Smoke Test");
      await page.fill('input[name="password"]', password);
      await page.click('button[type="submit"]');
      await page.waitForURL("**/login**", { timeout: 15_000 });

      await page.fill('input[name="username"]', username);
      await page.fill('input[name="password"]', password);
      await page.click('button[type="submit"]');

      await page.waitForURL((url) => {
        const path = url.pathname;
        return path === "/app" || path === "/device-setup";
      });

      await page.goto(`${webBaseUrl}/app`, { waitUntil: "networkidle" });
      await page.waitForTimeout(1000);

      if (page.url().endsWith("/device-setup")) {
        await page.fill('input[name="deviceName"]', "Smoke Device");
        await page.click('button[type="submit"]');
        await page.waitForURL("**/app", { timeout: 15_000 });
        await page.waitForTimeout(500);
      }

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

      console.log("Smoke check passed: /app loaded after login with no page-level exceptions.");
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
