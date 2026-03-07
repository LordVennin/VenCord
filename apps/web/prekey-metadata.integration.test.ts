import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, type Page } from "playwright";

const API_PORT = 3911;
const WEB_PORT = 3910;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const WEB_BASE = `http://127.0.0.1:${WEB_PORT}`;

async function waitForOk(url: string, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch {
      // server booting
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

async function selectFirstRecipientDevice(page: Page): Promise<void> {
  await page.waitForSelector('select');
  await page.evaluate(() => {
    const select = Array.from(document.querySelectorAll("select")).find((entry) =>
      Array.from(entry.options).some((option) => option.value)
    );
    if (!select) {
      throw new Error("Recipient device selector was unavailable.");
    }

    const first = Array.from(select.options).find((option) => option.value);
    if (!first) {
      throw new Error("No selectable recipient device found.");
    }

    select.value = first.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

test("recipient sees first inbound conversation in sidebar without manual start and can sync/decrypt", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "web-prekey-test-db-"));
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
  const receiver = `receiver_${Date.now()}`;
  await registerUser(sender);
  await registerUser(receiver);

  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
  });

  const senderContext = await browser.newContext();
  const receiverContext = await browser.newContext();
  const senderPage = await senderContext.newPage();
  const receiverPage = await receiverContext.newPage();

  await loginAndReachApp(senderPage, sender);
  await loginAndReachApp(receiverPage, receiver);

  await senderPage.fill('input[placeholder="Search by username or display name"]', receiver);
  await senderPage.waitForSelector(`.search-result-item:has-text("@${receiver}")`);
  await senderPage.locator(`.search-result-item:has-text("@${receiver}") button:has-text("Start conversation")`).click();
  await senderPage.waitForSelector(`.conversation-list-item:has-text("@${receiver}")`);
  await senderPage.locator(`.conversation-list-item:has-text("@${receiver}")`).click();
  await selectFirstRecipientDevice(senderPage);

  const outboundRequestPromise = senderPage.waitForRequest((request) => {
    if (request.method() !== "POST") return false;
    if (!/\/conversations\/[^/]+\/messages/.test(new URL(request.url()).pathname)) return false;
    const payload = request.postDataJSON() as { envelope?: { metadata?: { prekeySession?: boolean } } };
    return payload?.envelope?.metadata?.prekeySession === true;
  });

  await senderPage.fill('textarea[placeholder="Write encrypted message"]', "bootstrap hello");
  await senderPage.click('button:has-text("Queue encrypted")');
  const outboundRequest = await outboundRequestPromise;
  const outboundBody = outboundRequest.postDataJSON() as {
    envelope?: {
      metadata?: {
        prekeyMetadataVersion?: number;
        prekey?: {
          metadataVersion?: number;
          algorithm?: string;
          senderEphemeralPublicKey?: string;
          signedPrekeyKeyId?: number;
          oneTimePrekeyKeyId?: number;
          establishedSession?: {
            metadataVersion?: number;
            algorithm?: string;
            senderEphemeralPublicKey?: string;
            signedPrekeyKeyId?: number;
            oneTimePrekeyKeyId?: number;
          };
        };
      };
      prekeyBootstrap?: {
        algorithm?: string;
        senderEphemeralPublicKey?: string;
        signedPrekeyKeyId?: number;
        oneTimePrekeyKeyId?: number;
        establishedSession?: {
          metadataVersion?: number;
          algorithm?: string;
          senderEphemeralPublicKey?: string;
          signedPrekeyKeyId?: number;
          oneTimePrekeyKeyId?: number;
        };
      };
    };
  };

  assert.equal(outboundBody.envelope?.metadata?.prekeyMetadataVersion, 1);
  assert.equal(outboundBody.envelope?.metadata?.prekey?.metadataVersion, 1);
  assert.equal(outboundBody.envelope?.metadata?.prekey?.algorithm, "x25519");
  assert.equal(typeof outboundBody.envelope?.metadata?.prekey?.senderEphemeralPublicKey, "string");
  assert.equal(typeof outboundBody.envelope?.metadata?.prekey?.signedPrekeyKeyId, "number");
  assert.equal(outboundBody.envelope?.prekeyBootstrap?.algorithm, "x25519");
  assert.equal(typeof outboundBody.envelope?.prekeyBootstrap?.senderEphemeralPublicKey, "string");
  assert.equal(typeof outboundBody.envelope?.prekeyBootstrap?.signedPrekeyKeyId, "number");

  const secondSenderOutboundRequestPromise = senderPage.waitForRequest((request) => {
    if (request.method() !== "POST") return false;
    if (!/\/conversations\/[^/]+\/messages/.test(new URL(request.url()).pathname)) return false;
    const payload = request.postDataJSON() as { envelope?: { metadata?: { prekeySession?: boolean } } };
    return payload?.envelope?.metadata?.prekeySession !== true;
  });
  await senderPage.fill('textarea[placeholder="Write encrypted message"]', "post-bootstrap sender follow-up");
  await senderPage.click('button:has-text("Queue encrypted")');
  const secondSenderOutboundBody = (await secondSenderOutboundRequestPromise).postDataJSON() as {
    envelope?: {
      keySessionRef?: string;
      metadata?: {
        prekeySession?: boolean;
        prekeyMetadataVersion?: number;
        prekey?: unknown;
      };
      prekeyBootstrap?: unknown;
    };
  };

  assert.equal(secondSenderOutboundBody.envelope?.metadata?.prekeySession, undefined);
  assert.equal(secondSenderOutboundBody.envelope?.metadata?.prekeyMetadataVersion, undefined);
  assert.equal(secondSenderOutboundBody.envelope?.metadata?.prekey, undefined);
  assert.equal(secondSenderOutboundBody.envelope?.prekeyBootstrap, undefined);
  assert.equal(typeof secondSenderOutboundBody.envelope?.keySessionRef, "string");
  assert.equal(secondSenderOutboundBody.envelope?.keySessionRef?.includes(":spk:"), false);
  assert.equal(secondSenderOutboundBody.envelope?.keySessionRef?.includes(":otpk:"), false);

  assert.equal(outboundBody.envelope?.metadata?.prekey?.establishedSession?.metadataVersion, 1);
  assert.equal(outboundBody.envelope?.metadata?.prekey?.establishedSession?.algorithm, "x25519");
  assert.equal(
    outboundBody.envelope?.metadata?.prekey?.establishedSession?.senderEphemeralPublicKey,
    outboundBody.envelope?.metadata?.prekey?.senderEphemeralPublicKey
  );
  assert.equal(
    outboundBody.envelope?.metadata?.prekey?.establishedSession?.signedPrekeyKeyId,
    outboundBody.envelope?.metadata?.prekey?.signedPrekeyKeyId
  );

  assert.equal(outboundBody.envelope?.prekeyBootstrap?.establishedSession?.metadataVersion, 1);
  assert.equal(outboundBody.envelope?.prekeyBootstrap?.establishedSession?.algorithm, "x25519");
  assert.equal(
    outboundBody.envelope?.prekeyBootstrap?.establishedSession?.senderEphemeralPublicKey,
    outboundBody.envelope?.prekeyBootstrap?.senderEphemeralPublicKey
  );
  assert.equal(
    outboundBody.envelope?.prekeyBootstrap?.establishedSession?.signedPrekeyKeyId,
    outboundBody.envelope?.prekeyBootstrap?.signedPrekeyKeyId
  );

  const metadataOtpk = outboundBody.envelope?.metadata?.prekey?.oneTimePrekeyKeyId;
  if (typeof metadataOtpk === "number") {
    assert.equal(outboundBody.envelope?.metadata?.prekey?.establishedSession?.oneTimePrekeyKeyId, metadataOtpk);
    assert.equal(outboundBody.envelope?.prekeyBootstrap?.oneTimePrekeyKeyId, metadataOtpk);
    assert.equal(outboundBody.envelope?.prekeyBootstrap?.establishedSession?.oneTimePrekeyKeyId, metadataOtpk);
  }

  await receiverPage.waitForSelector(`.conversation-list-item:has-text("@${sender}")`, { timeout: 20_000 });
  await receiverPage.waitForFunction((expectedSender) => {
    const activeConversation = document.querySelector(".conversation-list-item.active");
    const conversationIdLabel = Array.from(document.querySelectorAll(".timestamp")).find((entry) => entry.textContent?.startsWith("Conversation ID:"));
    return Boolean(
      activeConversation?.textContent?.includes(`@${expectedSender}`) &&
      conversationIdLabel &&
      !conversationIdLabel.textContent?.includes("Unavailable")
    );
  }, sender);
  await selectFirstRecipientDevice(receiverPage);
  await receiverPage.click('button:has-text("Sync inbound")');
  await receiverPage.waitForSelector('.message-item:not(.me):has-text("bootstrap hello")', { timeout: 20_000 });

  await assert.rejects(
    receiverPage.waitForSelector('button:has-text("Reset encrypted session")', { timeout: 1_500 }),
    /Timeout/
  );

  await receiverPage.fill('textarea[placeholder="Write encrypted message"]', "bootstrap reply");
  const receiverOutboundRequestPromise = receiverPage.waitForRequest((request) => {
    if (request.method() !== "POST") return false;
    if (!/\/conversations\/[^/]+\/messages/.test(new URL(request.url()).pathname)) return false;
    const payload = request.postDataJSON() as { envelope?: { metadata?: { prekeySession?: boolean } } };
    return payload?.envelope?.metadata?.prekeySession !== true;
  });
  await receiverPage.click('button:has-text("Queue encrypted")');
  const receiverOutboundBody = receiverOutboundRequestPromise.then((request) =>
    request.postDataJSON() as {
      envelope?: {
        keySessionRef?: string;
        metadata?: {
          prekeySession?: boolean;
          prekeyMetadataVersion?: number;
          prekey?: unknown;
        };
      };
    }
  );
  const receiverOutboundEnvelope = (await receiverOutboundBody).envelope;
  assert.equal(receiverOutboundEnvelope?.metadata?.prekeySession, undefined);
  assert.equal(receiverOutboundEnvelope?.metadata?.prekeyMetadataVersion, undefined);
  assert.equal(receiverOutboundEnvelope?.metadata?.prekey, undefined);
  assert.equal(typeof receiverOutboundEnvelope?.keySessionRef, "string");
  assert.equal(receiverOutboundEnvelope?.keySessionRef?.includes(":spk:"), false);
  assert.equal(receiverOutboundEnvelope?.keySessionRef?.includes(":otpk:"), false);

  await senderPage.click('button:has-text("Sync inbound")');
  await senderPage.waitForSelector('.message-item:not(.me):has-text("bootstrap reply")', { timeout: 20_000 });

  await senderContext.close();
  await receiverContext.close();
});

test("both users sending first messages concurrently reconciles sessions without decrypt drift", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "web-prekey-race-test-db-"));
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

  const alice = `alice_${Date.now()}`;
  const bob = `bob_${Date.now()}`;
  await registerUser(alice);
  await registerUser(bob);

  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
  });

  const aliceContext = await browser.newContext();
  const bobContext = await browser.newContext();
  const alicePage = await aliceContext.newPage();
  const bobPage = await bobContext.newPage();

  await loginAndReachApp(alicePage, alice);
  await loginAndReachApp(bobPage, bob);

  await alicePage.fill('input[placeholder="Search by username or display name"]', bob);
  await alicePage.waitForSelector(`.search-result-item:has-text("@${bob}")`);
  await alicePage.locator(`.search-result-item:has-text("@${bob}") button:has-text("Start conversation")`).click();
  await alicePage.waitForSelector(`.conversation-list-item:has-text("@${bob}")`);
  await alicePage.locator(`.conversation-list-item:has-text("@${bob}")`).click();
  await selectFirstRecipientDevice(alicePage);

  await bobPage.waitForSelector(`.conversation-list-item:has-text("@${alice}")`, { timeout: 20_000 });
  await bobPage.locator(`.conversation-list-item:has-text("@${alice}")`).click();
  await selectFirstRecipientDevice(bobPage);

  const aliceSendResponsePromise = alicePage.waitForResponse((response) => {
    if (response.request().method() !== "POST") return false;
    return /\/conversations\/[^/]+\/messages/.test(new URL(response.url()).pathname);
  });
  const bobSendResponsePromise = bobPage.waitForResponse((response) => {
    if (response.request().method() !== "POST") return false;
    return /\/conversations\/[^/]+\/messages/.test(new URL(response.url()).pathname);
  });

  await alicePage.fill('textarea[placeholder="Write encrypted message"]', "alice first");
  await bobPage.fill('textarea[placeholder="Write encrypted message"]', "bob first");
  await Promise.all([
    alicePage.click('button:has-text("Queue encrypted")'),
    bobPage.click('button:has-text("Queue encrypted")'),
  ]);

  const aliceSendResponse = await aliceSendResponsePromise;
  const bobSendResponse = await bobSendResponsePromise;
  assert.ok(aliceSendResponse.ok());
  assert.ok(bobSendResponse.ok());

  const aliceSendRequestBody = aliceSendResponse.request().postDataJSON() as {
    receiverDeviceId: string;
    messageId: string;
    envelope: {
      keySessionRef: string;
      senderDeviceId: string;
    };
  };
  const bobSendRequestBody = bobSendResponse.request().postDataJSON() as {
    receiverDeviceId: string;
    messageId: string;
    envelope: {
      keySessionRef: string;
      senderDeviceId: string;
    };
  };

  const aliceSendPayload = (await aliceSendResponse.json()) as {
    ack: string;
    storeStatus: string;
    conversationId: string;
    receiverDeviceId: string;
    storedMessageId: string;
  };
  const bobSendPayload = (await bobSendResponse.json()) as {
    ack: string;
    storeStatus: string;
    conversationId: string;
    receiverDeviceId: string;
    storedMessageId: string;
  };

  assert.equal(aliceSendPayload.ack, "stored");
  assert.equal(bobSendPayload.ack, "stored");
  assert.ok(typeof aliceSendPayload.storeStatus === "string" && aliceSendPayload.storeStatus.length > 0);
  assert.ok(typeof bobSendPayload.storeStatus === "string" && bobSendPayload.storeStatus.length > 0);

  const bobInstallationId = new URL(bobSendResponse.url()).searchParams.get("installationId") ?? "";
  assert.ok(bobInstallationId.length > 0);

  const pollDiagnostics: Array<{ attempt: number; filteredCount: number; unfilteredCount: number }> = [];
  const maxZeroPollAttempts = 5;
  let observedNonZeroPoll = false;

  for (let attempt = 1; attempt <= maxZeroPollAttempts; attempt += 1) {
    const filteredPollResponse = await bobContext.request.get(
      `${WEB_BASE}/conversations/${encodeURIComponent(aliceSendPayload.conversationId)}/messages?installationId=${encodeURIComponent(
        bobInstallationId
      )}&senderDeviceId=${encodeURIComponent(aliceSendRequestBody.envelope.senderDeviceId)}&consume=false`
    );
    assert.equal(filteredPollResponse.status(), 200);
    const filteredPollBody = (await filteredPollResponse.json()) as { count: number };

    const unfilteredPollResponse = await bobContext.request.get(
      `${WEB_BASE}/conversations/${encodeURIComponent(aliceSendPayload.conversationId)}/messages?installationId=${encodeURIComponent(
        bobInstallationId
      )}&consume=false`
    );
    assert.equal(unfilteredPollResponse.status(), 200);
    const unfilteredPollBody = (await unfilteredPollResponse.json()) as { count: number };

    pollDiagnostics.push({
      attempt,
      filteredCount: filteredPollBody.count,
      unfilteredCount: unfilteredPollBody.count,
    });

    if (filteredPollBody.count > 0 || unfilteredPollBody.count > 0) {
      observedNonZeroPoll = true;
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  t.diagnostic(
    `[prekey-race-observability] senderDeviceId=${aliceSendRequestBody.envelope.senderDeviceId} receiverDeviceId=${aliceSendRequestBody.receiverDeviceId} messageId=${aliceSendRequestBody.messageId} keySessionRef=${aliceSendRequestBody.envelope.keySessionRef} filteredPollCounts=${pollDiagnostics
      .map(({ attempt, filteredCount }) => `${attempt}:${filteredCount}`)
      .join(",")} unfilteredPollCounts=${pollDiagnostics.map(({ attempt, unfilteredCount }) => `${attempt}:${unfilteredCount}`).join(",")}`
  );
  t.diagnostic(
    `[prekey-race-observability] senderDeviceId=${bobSendRequestBody.envelope.senderDeviceId} receiverDeviceId=${bobSendRequestBody.receiverDeviceId} messageId=${bobSendRequestBody.messageId} keySessionRef=${bobSendRequestBody.envelope.keySessionRef} storeStatus=${bobSendPayload.storeStatus}`
  );

  assert.ok(
    observedNonZeroPoll,
    `Receiver polls stayed at zero for ${maxZeroPollAttempts} attempts despite sender store success=${aliceSendPayload.storeStatus}. Diagnostics=${JSON.stringify(
      pollDiagnostics
    )}`
  );

  await Promise.all([
    alicePage.click('button:has-text("Sync inbound")'),
    bobPage.click('button:has-text("Sync inbound")'),
  ]);

  await alicePage.waitForSelector('.message-item:not(.me):has-text("bob first")', { timeout: 20_000 });
  await bobPage.waitForSelector('.message-item:not(.me):has-text("alice first")', { timeout: 20_000 });
  await assert.rejects(
    alicePage.waitForSelector('text=stale legacy envelope quarantined; ask sender to resend this message.', { timeout: 1_500 }),
    /Timeout/
  );
  await assert.rejects(
    bobPage.waitForSelector('text=stale legacy envelope quarantined; ask sender to resend this message.', { timeout: 1_500 }),
    /Timeout/
  );
  await assert.rejects(alicePage.waitForSelector('text=Session keys are out of sync', { timeout: 1_500 }), /Timeout/);
  await assert.rejects(bobPage.waitForSelector('text=Session keys are out of sync', { timeout: 1_500 }), /Timeout/);
  await assert.rejects(
    alicePage.waitForSelector('text=Unable to decrypt inbound message. Session keys are out of sync; re-initiate the conversation handshake.', { timeout: 1_500 }),
    /Timeout/
  );
  await assert.rejects(
    bobPage.waitForSelector('text=Unable to decrypt inbound message. Session keys are out of sync; re-initiate the conversation handshake.', { timeout: 1_500 }),
    /Timeout/
  );

  await alicePage.fill('textarea[placeholder="Write encrypted message"]', "alice second");
  await bobPage.fill('textarea[placeholder="Write encrypted message"]', "bob second");
  await Promise.all([
    alicePage.click('button:has-text("Queue encrypted")'),
    bobPage.click('button:has-text("Queue encrypted")'),
  ]);

  await Promise.all([
    alicePage.click('button:has-text("Sync inbound")'),
    bobPage.click('button:has-text("Sync inbound")'),
  ]);

  await alicePage.waitForSelector('.message-item:not(.me):has-text("bob second")', { timeout: 20_000 });
  await bobPage.waitForSelector('.message-item:not(.me):has-text("alice second")', { timeout: 20_000 });

  await Promise.all([
    alicePage.click('button:has-text("Sync inbound")'),
    bobPage.click('button:has-text("Sync inbound")'),
  ]);

  const alicePeerMessageCount = await alicePage.locator('.message-item:not(.me)').count();
  const bobPeerMessageCount = await bobPage.locator('.message-item:not(.me)').count();
  assert.equal(alicePeerMessageCount, 2);
  assert.equal(bobPeerMessageCount, 2);

  await aliceContext.close();
  await bobContext.close();
});


test("receiver quarantines missing prekey material once, then self-heals and decrypts without duplicate quarantine increments", async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), "web-prekey-repair-test-db-"));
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

  const sender = `repair_sender_${Date.now()}`;
  const receiver = `repair_receiver_${Date.now()}`;
  await registerUser(sender);
  await registerUser(receiver);

  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
  });

  const senderContext = await browser.newContext();
  const receiverContext = await browser.newContext();
  const senderPage = await senderContext.newPage();
  const receiverPage = await receiverContext.newPage();

  await loginAndReachApp(senderPage, sender);
  await loginAndReachApp(receiverPage, receiver);

  await senderPage.fill('input[placeholder="Search by username or display name"]', receiver);
  await senderPage.waitForSelector(`.search-result-item:has-text("@${receiver}")`);
  await senderPage.locator(`.search-result-item:has-text("@${receiver}") button:has-text("Start conversation")`).click();
  await senderPage.waitForSelector(`.conversation-list-item:has-text("@${receiver}")`);
  await senderPage.locator(`.conversation-list-item:has-text("@${receiver}")`).click();
  await selectFirstRecipientDevice(senderPage);

  await receiverPage.waitForSelector(`.conversation-list-item:has-text("@${sender}")`, { timeout: 20_000 });
  await receiverPage.locator(`.conversation-list-item:has-text("@${sender}")`).click();
  await selectFirstRecipientDevice(receiverPage);

  const outboundSendResponsePromise = senderPage.waitForResponse((response) => {
    if (response.request().method() !== "POST") return false;
    if (!/\/conversations\/[^/]+\/messages/.test(new URL(response.url()).pathname)) return false;
    const payload = response.request().postDataJSON() as { envelope?: { metadata?: { prekeySession?: boolean } } };
    return payload?.envelope?.metadata?.prekeySession === true;
  });

  await senderPage.fill('textarea[placeholder="Write encrypted message"]', "repair bootstrap hello");
  await senderPage.click('button:has-text("Queue encrypted")');
  const outboundSendResponse = await outboundSendResponsePromise;
  assert.ok(outboundSendResponse.ok());
  const outboundSendPayload = (await outboundSendResponse.json()) as {
    storeOutcome?: string;
    storeStatus?: string;
    ack?: string;
    conversationId: string;
  };
  assert.equal(outboundSendPayload.ack, "stored");
  assert.equal(outboundSendPayload.storeOutcome ?? outboundSendPayload.storeStatus, "inserted/new");

  const outboundBody = outboundSendResponse.request().postDataJSON() as {
    envelope?: {
      senderDeviceId?: string;
      metadata?: {
        prekey?: {
          signedPrekeyKeyId?: number;
          oneTimePrekeyKeyId?: number;
        };
      };
    };
  };

  const receiverInstallationId = new URL(outboundSendResponse.url()).searchParams.get("installationId") ?? "";
  assert.ok(receiverInstallationId.length > 0, "expected receiver installationId on outbound send URL");

  const preTamperPollResponse = await receiverContext.request.get(
    `${WEB_BASE}/conversations/${encodeURIComponent(outboundSendPayload.conversationId)}/messages?installationId=${encodeURIComponent(
      receiverInstallationId
    )}&senderDeviceId=${encodeURIComponent(outboundBody.envelope?.senderDeviceId ?? "")}&consume=false`
  );
  assert.equal(preTamperPollResponse.status(), 200);
  const preTamperPollBody = (await preTamperPollResponse.json()) as { count: number };
  assert.equal(preTamperPollBody.count, 1);

  const signedPrekeyKeyId = outboundBody.envelope?.metadata?.prekey?.signedPrekeyKeyId;
  assert.equal(typeof signedPrekeyKeyId, "number");

  await receiverPage.evaluate(({ inboundSignedPrekeyKeyId, inboundOneTimePrekeyKeyId }) => {
    const storage = window.localStorage;
    const maintenanceKey = Object.keys(storage).find((key) => key.startsWith("device_prekey_maintenance_v1:"));
    if (!maintenanceKey) {
      throw new Error("Missing local prekey maintenance state in localStorage.");
    }

    const raw = storage.getItem(maintenanceKey);
    if (!raw) {
      throw new Error("Missing local prekey maintenance payload.");
    }

    const state = JSON.parse(raw) as {
      signedPrekeyPrivateById?: Record<string, unknown>;
      oneTimePrekeyPrivateById?: Record<string, unknown>;
    };

    if (!state || typeof state !== "object") {
      throw new Error("Malformed local prekey maintenance state.");
    }

    if (!state.signedPrekeyPrivateById || typeof state.signedPrekeyPrivateById !== "object") {
      throw new Error("Missing signedPrekeyPrivateById bucket.");
    }

    delete state.signedPrekeyPrivateById[String(inboundSignedPrekeyKeyId)];

    if (typeof inboundOneTimePrekeyKeyId === "number") {
      if (!state.oneTimePrekeyPrivateById || typeof state.oneTimePrekeyPrivateById !== "object") {
        throw new Error("Missing oneTimePrekeyPrivateById bucket.");
      }
      delete state.oneTimePrekeyPrivateById[String(inboundOneTimePrekeyKeyId)];
    }

    storage.setItem(maintenanceKey, JSON.stringify(state));
  }, {
    inboundSignedPrekeyKeyId: signedPrekeyKeyId,
    inboundOneTimePrekeyKeyId: outboundBody.envelope?.metadata?.prekey?.oneTimePrekeyKeyId,
  });


  const consistencyWarnings: string[] = [];
  receiverPage.on("console", (message) => {
    if (message.type() !== "warning") return;
    const text = message.text();
    if (text.includes("[local-prekey-consistency-warning]")) {
      consistencyWarnings.push(text);
    }
  });

  await receiverPage.reload({ waitUntil: "domcontentloaded" });
  await receiverPage.waitForSelector('text=1:1 conversation');
  await receiverPage.waitForSelector('.warning-box:has-text("Local prekey state inconsistency detected")', { timeout: 20_000 });
  assert.ok(consistencyWarnings.length > 0, "expected console warning when local prekey inconsistency is induced");
  await receiverPage.evaluate(() => {
    const original = (window as unknown as { runDevicePrekeyMaintenance?: unknown }).runDevicePrekeyMaintenance;
    if (typeof original !== "function") {
      throw new Error("runDevicePrekeyMaintenance is unavailable for self-heal simulation.");
    }
    (window as unknown as { __prekeyRepairOriginal?: unknown }).__prekeyRepairOriginal = original;
    (window as unknown as { runDevicePrekeyMaintenance: (...args: unknown[]) => Promise<unknown> }).runDevicePrekeyMaintenance =
      async (...args: unknown[]) => {
        const state = window.localStorage;
        const key = "__prekey_repair_fail_once";
        const alreadyFailed = state.getItem(key) === "1";
        if (alreadyFailed) {
          return (original as (...innerArgs: unknown[]) => Promise<unknown>)(...args);
        }
        state.setItem(key, "1");
        return { status: "error", message: "forced one-shot repair failure" };
      };
  });

  const readInboundDropStatus = async () =>
    receiverPage.evaluate(() => {
      const badge = Array.from(document.querySelectorAll(".status-badge.warning")).find((entry) =>
        entry.textContent?.includes("Inbound drops:")
      );
      return badge?.textContent?.trim() || "";
    });

  const readInboundDropCounters = async () =>
    receiverPage.evaluate(async () => {
      const conversationIdLine = Array.from(document.querySelectorAll(".timestamp")).find((entry) =>
        entry.textContent?.startsWith("Conversation ID:")
      )?.textContent;
      const conversationId = conversationIdLine?.replace("Conversation ID:", "").trim();
      const remoteDeviceId = (document.querySelector("select") as HTMLSelectElement | null)?.value || "";
      const localDeviceId = (window as unknown as { readStoredDeviceId?: () => string }).readStoredDeviceId?.() || "";
      if (!conversationId || !remoteDeviceId || !localDeviceId) {
        return null;
      }
      const readStoredHandshakeSession = (window as unknown as {
        readStoredHandshakeSession?: (conversationId: string, localDeviceId: string, remoteDeviceId: string) => Promise<{
          inboundDropDiagnostics?: { dropCounters?: Record<string, number> };
        } | null>;
      }).readStoredHandshakeSession;
      if (typeof readStoredHandshakeSession !== "function") {
        return null;
      }
      const session = await readStoredHandshakeSession(conversationId, localDeviceId, remoteDeviceId);
      return session?.inboundDropDiagnostics?.dropCounters ?? null;
    });

  await receiverPage.click('button:has-text("Sync inbound")');
  await receiverPage.waitForSelector('.status-badge.warning:has-text("quarantine_top=missing_signed_prekey_private")', { timeout: 20_000 });

  const initialDropStatus = await readInboundDropStatus();
  assert.match(initialDropStatus, /quarantine_top=missing_signed_prekey_private/);
  assert.match(initialDropStatus, /quarantine_subtype=missing_signed_prekey_private/);
  const initialDropCounters = await readInboundDropCounters();
  assert.ok(initialDropCounters, "expected inbound drop diagnostics after first quarantine");
  assert.equal(initialDropCounters.quarantine_missing_signed_prekey_private, 1);
  assert.equal(initialDropCounters.missing_signed_prekey_private, 1);

  await receiverPage.evaluate(() => {
    const replacement = (window as unknown as { __prekeyRepairOriginal?: unknown }).__prekeyRepairOriginal;
    if (typeof replacement === "function") {
      (window as unknown as { runDevicePrekeyMaintenance?: unknown }).runDevicePrekeyMaintenance = replacement;
    }
  });

  const repairUploadPromise = receiverPage.waitForRequest((request) => {
    if (request.method() !== "POST") return false;
    return /\/devices\/[^/]+\/prekeys/.test(new URL(request.url()).pathname);
  });

  await receiverPage.click('button:has-text("Sync inbound")');
  await repairUploadPromise;
  await receiverPage.waitForSelector('.message-item:not(.me):has-text("repair bootstrap hello")', { timeout: 20_000 });

  const receiverPeerMessageCount = await receiverPage.locator('.message-item:not(.me)').count();
  assert.equal(receiverPeerMessageCount, 1);

  const firstQuarantineCount = Number(initialDropCounters.quarantine || 0);
  await receiverPage.click('button:has-text("Sync inbound")');
  await receiverPage.click('button:has-text("Sync inbound")');
  const secondDropCounters = await readInboundDropCounters();
  assert.ok(secondDropCounters, "expected inbound drop diagnostics after successful self-heal");
  const secondQuarantineCount = Number(secondDropCounters.quarantine || 0);

  assert.equal(secondDropCounters.quarantine_missing_signed_prekey_private, 1);
  assert.equal(secondDropCounters.missing_signed_prekey_private, 1);
  assert.equal(secondQuarantineCount, firstQuarantineCount);
  const stabilizedDropStatus = await readInboundDropStatus();
  assert.match(stabilizedDropStatus, /quarantine_top=missing_signed_prekey_private/);

  const stabilizedPeerMessageCount = await receiverPage.locator('.message-item:not(.me)').count();
  assert.equal(stabilizedPeerMessageCount, 1);

  await senderContext.close();
  await receiverContext.close();
});
