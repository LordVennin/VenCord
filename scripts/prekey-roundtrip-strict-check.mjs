import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const apiPort = Number(process.env.PREKEY_RT_API_PORT ?? 3401);
const webPort = Number(process.env.PREKEY_RT_WEB_PORT ?? 3400);
const apiBaseUrl = `http://127.0.0.1:${apiPort}`;
const webBaseUrl = `http://127.0.0.1:${webPort}`;

function spawnServer(command, args, extraEnv) {
  return spawn(command, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      ...extraEnv,
    },
  });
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
      // still booting
    }

    await delay(250);
  }

  throw new Error(`Timeout waiting for ${label} at ${url}`);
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

async function loginAndSetup(page, { username, password, deviceName }) {
  await page.goto(`${webBaseUrl}/login`, { waitUntil: "domcontentloaded" });
  await page.fill('input[name="username"]', username);
  await page.fill('input[name="password"]', password);
  await page.click('button[type="submit"]');

  await page.waitForURL((url) => {
    const path = url.pathname;
    return path === "/app" || path === "/device-setup";
  });

  if (page.url().endsWith("/device-setup")) {
    await page.fill('input[name="deviceName"]', deviceName);
    await page.click('button[type="submit"]');
    await page.waitForURL("**/app", { timeout: 15_000 });
  }

  await page.waitForSelector('.algorithm-chip:has-text("Public key format: spki/base64")');
}

async function openConversationWithUser(page, username) {
  const searchInput = page.getByLabel("Search users");
  await searchInput.fill(username);
  await page.waitForSelector(`.search-result-item:has-text("@${username}")`);
  await page.locator(`.search-result-item:has-text("@${username}") button:has-text("Start conversation")`).click();
  await page.waitForSelector(`.conversation-list-item:has-text("@${username}")`);
  await page.locator(`.conversation-list-item:has-text("@${username}")`).first().click();
  await page.waitForSelector(`.conversation-list-item.active:has-text("@${username}")`);
}

async function sendEncryptedMessage(page, text) {
  await page.fill("textarea", text);
  const queueButton = page.getByRole("button", { name: "Queue encrypted" });
  await queueButton.click();
  await page.waitForFunction(
    (msg) => Array.from(document.querySelectorAll(".message-item")).some((entry) => entry.textContent?.includes(msg)),
    text,
    { timeout: 20_000 }
  );
}

async function syncUntilMessage(page, expectedText) {
  const syncButton = page.getByRole("button", { name: "Sync inbound" });

  for (let attempt = 0; attempt < 25; attempt += 1) {
    await syncButton.click();
    const matching = page.locator(".message-item", { hasText: expectedText });
    if ((await matching.count()) > 0) {
      return;
    }

    await delay(300);
  }

  throw new Error(`Timed out waiting for inbound message containing: ${expectedText}`);
}

function attachErrorCapture(page, bucket) {
  page.on("console", (message) => {
    if (message.type() !== "error") {
      return;
    }

    bucket.push(`console: ${message.text()}`);
  });

  page.on("pageerror", (error) => {
    bucket.push(`pageerror: ${error.message}`);
  });
}

async function runStrictRoundTripCheck() {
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
    const password = "roundtrip-pass-123";
    const sender = { username: `rt_sender_${timestamp}`, displayName: "Roundtrip Sender", password };
    const receiver = { username: `rt_receiver_${timestamp}`, displayName: "Roundtrip Receiver", password };

    await registerUserViaApi(sender);
    await registerUserViaApi(receiver);

    const browser = await chromium.launch({ headless: true });
    const senderContext = await browser.newContext();
    const receiverContext = await browser.newContext();
    const senderPage = await senderContext.newPage();
    const receiverPage = await receiverContext.newPage();
    const senderErrors = [];
    const receiverErrors = [];

    attachErrorCapture(senderPage, senderErrors);
    attachErrorCapture(receiverPage, receiverErrors);

    try {
      await loginAndSetup(senderPage, { username: sender.username, password, deviceName: "Sender Device" });
      await loginAndSetup(receiverPage, { username: receiver.username, password, deviceName: "Receiver Device" });

      await openConversationWithUser(senderPage, receiver.username);
      await openConversationWithUser(receiverPage, sender.username);

      const firstMessage = `strict prekey message ${timestamp}`;
      await sendEncryptedMessage(senderPage, firstMessage);
      await syncUntilMessage(receiverPage, firstMessage);

      const replyMessage = `strict reply ${timestamp}`;
      await sendEncryptedMessage(receiverPage, replyMessage);
      await syncUntilMessage(senderPage, replyMessage);

      const combinedErrors = [...senderErrors, ...receiverErrors];
      const missingFieldsErrors = combinedErrors.filter((entry) => entry.includes("missing fields"));

      if (missingFieldsErrors.length > 0) {
        throw new Error(`Observed missing fields error(s): ${missingFieldsErrors.join(" | ")}`);
      }

      console.log("Strict prekey round-trip passed: sender bootstrap, receiver decrypt, sender reply decrypt succeeded.");
    } finally {
      await senderContext.close();
      await receiverContext.close();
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

runStrictRoundTripCheck().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
