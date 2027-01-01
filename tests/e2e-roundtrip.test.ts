// Full-stack roundtrip: spawns the real API server, then drives two real
// Signal clients (the same SignalService the browser uses) through
// register → device → key publish → claim → encrypt → mailbox → decrypt.
//
// Run from the repo root:  npm run test:e2e

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { MAX_BLOB_BYTES } from "../apps/api/src/models/blobs.ts";
import { decryptAttachment, encryptAttachment } from "../apps/web/src/attachments.ts";
import { SignalService } from "../apps/web/src/signal/service.ts";
import { MapBackend, SignalProtocolStore } from "../apps/web/src/signal/store.ts";

// Throwaway VAPID keypair and a real P-256 subscription key, used only by the
// push test below. RFC 8291 does an ECDH against p256dh, so it must be a valid
// curve point rather than an arbitrary string.
const VAPID_PUBLIC_KEY = "BEENRVfTOpVpe-RrcK0Sdu6jh79T8jKSblKW4ZtQCX8K3MAK0V9ehr9NAxPSIxzDg_lFEjiMORR4t_2z_B2MISk";
const VAPID_PRIVATE_KEY = "k4fio2l_7YUDOk_aEGFQodDinj9CsHyIy_qbP_PYSHQ";
const SUBSCRIPTION_P256DH = "BDgeI_7TqXSX57ki3zw7H21oh86J4q09sRYwYmiHghWdE9ewTulzb4Vqe8m7uKBDk1qQvQFAhEKuf8fePVW5i_M";
const SUBSCRIPTION_AUTH = "Y6-kBgs9UJqN-AGURF5Z1Q";

const API_PORT = 3911;
const API_BASE = `http://127.0.0.1:${API_PORT}`;

let apiProcess: ChildProcess | null = null;
let dataDir = "";

async function waitForServer(timeoutMs = 15000): Promise<void> {
  const started = Date.now();

  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${API_BASE}/health`);

      if (response.ok) {
        return;
      }
    } catch {
      // not up yet
    }

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }

  throw new Error("API server did not become ready in time.");
}

type Json = Record<string, any>;

function clientFor(tokenRef: { token: string }) {
  const request = async (method: string, path: string, body?: unknown): Promise<Json> => {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(tokenRef.token ? { Authorization: `Bearer ${tokenRef.token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const payload = (await response.json().catch(() => ({}))) as Json;

    if (!response.ok) {
      const error = new Error(`${method} ${path} failed (${response.status}): ${payload.code ?? "?"} ${payload.message ?? ""}`) as Error & {
        status: number;
        code: unknown;
        details: Json;
      };
      error.status = response.status;
      error.code = payload.code;
      error.details = payload;
      throw error;
    }

    return payload;
  };

  return {
    request,
    // The subset of ApiClient that SignalService uses, backed by plain fetch.
    signalAdapter: {
      uploadBundle: (deviceId: string, bundle: unknown) => request("PUT", `/devices/${deviceId}/keys`, bundle),
      topUpOneTimePreKeys: (deviceId: string, oneTimePreKeys: unknown) =>
        request("POST", `/devices/${deviceId}/keys/one-time`, { oneTimePreKeys }),
      claimPrekeyBundle: (username: string, deviceId: string) =>
        request("GET", `/users/${username}/devices/${deviceId}/prekey-bundle`),
    },
  };
}

type Actor = {
  username: string;
  deviceId: string;
  token: string;
  signal: SignalService;
  store: SignalProtocolStore;
  api: ReturnType<typeof clientFor>;
};

async function createActor(username: string): Promise<Actor> {
  const tokenRef = { token: "" };
  const api = clientFor(tokenRef);

  await api.request("POST", "/auth/register", { username, displayName: username, password: "correct-horse-battery" });
  const login = await api.request("POST", "/auth/login", { username, password: "correct-horse-battery" });
  tokenRef.token = login.token as string;

  const device = await api.request("POST", "/devices", { deviceName: `${username}-laptop`, installationId: `${username}-install-1` });
  const deviceId = device.device.id as string;

  const store = new SignalProtocolStore(new MapBackend());
  const signal = new SignalService(store, api.signalAdapter as any);
  await signal.rememberLocalDeviceId(deviceId);
  await signal.ensurePublishedBundle(deviceId, false, 0);

  return { username, deviceId, token: tokenRef.token, signal, store, api };
}

// Messaging now requires consent: request from one side, accept from the
// other. Every test that exchanges messages establishes this first.
async function befriend(a: Actor, b: Actor): Promise<void> {
  await a.api.request("POST", "/friends/requests", { username: b.username });
  await b.api.request("POST", `/friends/requests/${a.username}/accept`);
}

async function deliver(from: Actor, to: Actor, text: string): Promise<void> {
  const encrypted = await from.signal.encryptTo(to.username, to.deviceId, text);
  await from.api.request("POST", "/messages", { senderDeviceId: from.deviceId, messages: [encrypted] });
}

async function receiveAll(actor: Actor, afterSeq: number): Promise<{ texts: string[]; maxSeq: number }> {
  const result = await actor.api.request("GET", `/devices/${actor.deviceId}/messages?afterSeq=${afterSeq}`);
  const texts: string[] = [];
  let maxSeq = afterSeq;

  for (const message of result.messages as Json[]) {
    maxSeq = Math.max(maxSeq, message.seq as number);
    texts.push(await actor.signal.decryptFrom(message.senderDeviceId, message.messageType, message.body));
  }

  return { texts, maxSeq };
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "venpoint-e2e-"));
  apiProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "..", "apps", "api", "src", "index.ts")],
    {
      env: {
        ...process.env,
        API_PORT: String(API_PORT),
        DATABASE_PATH: join(dataDir, "api.sqlite"),
        JWT_SECRET: "e2e-test-secret",
        ADMIN_USERNAMES: "root_admin",
        // The suite registers dozens of accounts from one IP; production
        // limits are exercised against a dedicated server below instead.
        RATE_LIMITS: "off",
      },
      stdio: ["ignore", "inherit", "inherit"],
    }
  );
  await waitForServer();
});

after(() => {
  apiProcess?.kill("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
});

test("two clients exchange encrypted messages in both directions", async () => {
  const alice = await createActor("alice");
  const bob = await createActor("bob");
  await befriend(alice, bob);

  // Alice → Bob bootstraps the session via a claimed prekey bundle.
  await deliver(alice, bob, "hello bob");
  const bobInbox = await receiveAll(bob, 0);
  assert.deepEqual(bobInbox.texts, ["hello bob"]);

  // Bob → Alice rides the established session back.
  await deliver(bob, alice, "hey alice");
  await deliver(bob, alice, "how are you?");
  const aliceInbox = await receiveAll(alice, 0);
  assert.deepEqual(aliceInbox.texts, ["hey alice", "how are you?"]);

  // Continued conversation, multiple messages per direction.
  await deliver(alice, bob, "doing great");
  await deliver(alice, bob, "want to test acks?");
  const bobSecondBatch = await receiveAll(bob, bobInbox.maxSeq);
  assert.deepEqual(bobSecondBatch.texts, ["doing great", "want to test acks?"]);

  // Ack deletes from the mailbox: a re-fetch from seq 0 must be empty.
  await bob.api.request("DELETE", `/devices/${bob.deviceId}/messages?upToSeq=${bobSecondBatch.maxSeq}`);
  const bobAfterAck = await bob.api.request("GET", `/devices/${bob.deviceId}/messages?afterSeq=0`);
  assert.deepEqual(bobAfterAck.messages, []);
});

test("one-time prekeys are consumed and never handed out twice", async () => {
  const carol = await createActor("carol");
  const dave = await createActor("dave");
  await befriend(carol, dave);

  const first = await carol.api.signalAdapter.claimPrekeyBundle(dave.username, dave.deviceId);
  const second = await carol.api.signalAdapter.claimPrekeyBundle(dave.username, dave.deviceId);

  assert.ok(first.bundle.preKey, "first claim should include a one-time prekey");
  assert.ok(second.bundle.preKey, "second claim should include a one-time prekey");
  assert.notEqual(first.bundle.preKey.keyId, second.bundle.preKey.keyId, "one-time prekeys must be single-use");
  assert.equal(second.bundle.remainingOneTimePreKeys, first.bundle.remainingOneTimePreKeys - 1);
});

test("SSE stream pings the recipient when mail arrives", async () => {
  const grace = await createActor("grace");
  const henry = await createActor("henry");
  await befriend(grace, henry);

  const abort = new AbortController();

  try {
    const stream = await fetch(`${API_BASE}/devices/${henry.deviceId}/events`, {
      headers: { Authorization: `Bearer ${henry.token}` },
      signal: abort.signal,
    });
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get("content-type"), "text/event-stream");

    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();

    const readUntil = async (predicate: (chunk: string) => boolean, timeoutMs: number): Promise<string> => {
      let seen = "";
      const deadline = Date.now() + timeoutMs;

      while (Date.now() < deadline) {
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_, rejectPromise) =>
            setTimeout(() => rejectPromise(new Error("timed out waiting for SSE data")), deadline - Date.now())
          ),
        ]);

        if (result.done) {
          break;
        }

        seen += decoder.decode(result.value, { stream: true });

        if (predicate(seen)) {
          return seen;
        }
      }

      throw new Error(`SSE stream never matched; saw: ${seen}`);
    };

    await readUntil((chunk) => chunk.includes('"connected"'), 5000);

    await deliver(grace, henry, "ping via sse");
    await readUntil((chunk) => chunk.includes('"mailbox"'), 5000);

    const inbox = await receiveAll(henry, 0);
    assert.deepEqual(inbox.texts, ["ping via sse"]);
  } finally {
    abort.abort();
  }
});

test("long-poll holds until mail arrives, then answers immediately", async () => {
  const mia = await createActor("mia");
  const noah = await createActor("noah");
  await befriend(mia, noah);

  // Quiet mailbox + short wait → empty response after roughly the wait time.
  const quietStart = Date.now();
  const quiet = await noah.api.request("GET", `/devices/${noah.deviceId}/messages?afterSeq=0&waitMs=1000`);
  const quietElapsed = Date.now() - quietStart;
  assert.deepEqual(quiet.messages, []);
  assert.ok(quietElapsed >= 900, `should have held ~1s, held ${quietElapsed}ms`);

  // Parked long-poll answered the moment mail lands, not at the timeout.
  const parked = noah.api.request("GET", `/devices/${noah.deviceId}/messages?afterSeq=0&waitMs=20000`);
  const sendStart = Date.now();
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  await deliver(mia, noah, "instant via long-poll");
  const result = await parked;
  const elapsed = Date.now() - sendStart;
  assert.equal(result.messages.length, 1);
  assert.ok(elapsed < 5000, `long-poll should answer promptly after delivery, took ${elapsed}ms`);

  const plaintext = await noah.signal.decryptFrom(
    result.messages[0].senderDeviceId,
    result.messages[0].messageType,
    result.messages[0].body
  );
  assert.equal(plaintext, "instant via long-poll");
});

test("attachments roundtrip encrypted, verify integrity, and enforce the size cap", async () => {
  const olivia = await createActor("olivia");
  const pete = await createActor("pete");
  await befriend(olivia, pete);

  // A recognizable binary payload (not valid UTF-8, exercises raw bytes).
  const original = new Uint8Array(256 * 1024);
  for (let i = 0; i < original.length; i += 1) {
    original[i] = (i * 31 + 7) % 256;
  }

  const encrypted = await encryptAttachment(original.buffer);
  const uploadResponse = await fetch(`${API_BASE}/blobs`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", Authorization: `Bearer ${olivia.token}` },
    body: encrypted.ciphertext,
  });
  assert.equal(uploadResponse.status, 201);
  const uploaded = (await uploadResponse.json()) as { blobId: string; expiresAt: string };

  // The pointer travels through the ratchet like any message.
  const pointerPayload = JSON.stringify({
    v: 1,
    kind: "attachment",
    attachment: { blobId: uploaded.blobId, key: encrypted.key, iv: encrypted.iv, hash: encrypted.hash, name: "mod.bin", mimeType: "application/octet-stream", size: original.length },
  });
  await deliver(olivia, pete, pointerPayload);
  const inbox = await receiveAll(pete, 0);
  const received = JSON.parse(inbox.texts[0]);
  assert.equal(received.kind, "attachment");

  // Pete downloads and decrypts; bytes must match exactly.
  const downloadResponse = await fetch(`${API_BASE}/blobs/${received.attachment.blobId}`, {
    headers: { Authorization: `Bearer ${pete.token}` },
  });
  assert.equal(downloadResponse.status, 200);
  const ciphertext = await downloadResponse.arrayBuffer();
  const decrypted = await decryptAttachment(ciphertext, received.attachment.key, received.attachment.iv, received.attachment.hash);
  assert.deepEqual(new Uint8Array(decrypted), original);

  // A tampered ciphertext must fail the integrity check, not decrypt.
  const tampered = new Uint8Array(ciphertext.slice(0));
  tampered[100] ^= 0xff;
  await assert.rejects(
    () => decryptAttachment(tampered.buffer, received.attachment.key, received.attachment.iv, received.attachment.hash),
    /integrity/i
  );

  // One byte over the per-file cap → rejected with 413. Uses the server's
  // own constant so a limit change can't silently outdate this test again.
  const oversized = new Uint8Array(MAX_BLOB_BYTES + 1);
  const rejected = await fetch(`${API_BASE}/blobs`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", Authorization: `Bearer ${olivia.token}` },
    body: oversized,
  });
  assert.equal(rejected.status, 413);
});

test("game storage is per-account, quota-capped, and auth-gated", async () => {
  const nora = await createActor("nora");
  const oscar = await createActor("oscar");

  // Save + read back a deck under nora's account.
  await nora.api.request("PUT", "/games/mtg/storage/decks", { value: JSON.stringify({ cube: ["Lightning Bolt"] }) });
  const back = await nora.api.request("GET", "/games/mtg/storage/decks");
  assert.ok((back.value as string).includes("Lightning Bolt"));

  // Storage is per account: oscar sees nothing under the same key.
  let missing: unknown;
  try {
    await oscar.api.request("GET", "/games/mtg/storage/decks");
  } catch (error) {
    missing = error;
  }
  assert.equal((missing as { status: number }).status, 404);

  // The listing names the caller (games use this to label decks).
  const listing = await nora.api.request("GET", "/games/mtg/storage");
  assert.equal(listing.username, "nora");
  assert.equal((listing.entries as unknown[]).length, 1);

  // An oversize entry is refused with the quota code.
  let oversize: unknown;
  try {
    await nora.api.request("PUT", "/games/mtg/storage/huge", { value: "x".repeat(64 * 1024 + 1) });
  } catch (error) {
    oversize = error;
  }
  assert.equal((oversize as { status: number; code: string }).status, 413);

  // No anonymous writes: an unauthenticated PUT is rejected.
  const anonymous = await fetch(`${API_BASE}/games/mtg/storage/decks`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value: "spam" }),
  });
  assert.equal(anonymous.status, 401);

  // Delete round-trips.
  await nora.api.request("DELETE", "/games/mtg/storage/decks");
  const afterDelete = await nora.api.request("GET", "/games/mtg/storage");
  assert.equal((afterDelete.entries as unknown[]).length, 0);
});

test("profile bio and banner: friend-visible, limits enforced, ETag reads", async () => {
  const zola = await createActor("zola");
  const zeke = await createActor("zeke");
  await befriend(zola, zeke);

  // Bio round-trips (newlines allowed) and reaches the friend listing.
  const bioText = "casts spells\nowns too many dice";
  await zola.api.request("PUT", "/users/me/bio", { bio: bioText });
  const mine = await zola.api.request("GET", "/me/profile");
  assert.equal(mine.bio, bioText);
  const zekeFriends = await zeke.api.request("GET", "/friends");
  const zolaEntry = (zekeFriends.friends as Array<{ username: string; bio: string | null }>).find(
    (entry) => entry.username === "zola"
  );
  assert.equal(zolaEntry?.bio, bioText);

  // Oversize and control characters are refused.
  let tooLong: unknown;
  try {
    await zola.api.request("PUT", "/users/me/bio", { bio: "x".repeat(401) });
  } catch (error) {
    tooLong = error;
  }
  assert.equal((tooLong as { status: number }).status, 400);
  let controlChars: unknown;
  try {
    await zola.api.request("PUT", "/users/me/bio", { bio: "sneaky\u0007bell" });
  } catch (error) {
    controlChars = error;
  }
  assert.equal((controlChars as { status: number }).status, 400);

  // Banner uploads like an avatar and reads back with ETag revalidation.
  // Real container signatures: the server now checks bytes against the declared type.
  const bannerBytes = new Uint8Array([82, 73, 70, 70, 12, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 32, 0, 0, 0, 0]); // RIFF….WEBPVP8
  const put = await fetch(`${API_BASE}/users/me/banner`, {
    method: "PUT",
    headers: { "Content-Type": "image/webp", Authorization: `Bearer ${zola.token}` },
    body: bannerBytes,
  });
  assert.equal(put.status, 200);
  const read = await fetch(`${API_BASE}/users/zola/banner`, {
    headers: { Authorization: `Bearer ${zeke.token}` },
  });
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("content-type"), "image/webp");
  assert.deepEqual(new Uint8Array(await read.arrayBuffer()), bannerBytes);
  const etag = read.headers.get("etag");
  const revalidated = await fetch(`${API_BASE}/users/zola/banner`, {
    headers: { Authorization: `Bearer ${zeke.token}`, "If-None-Match": etag! },
  });
  assert.equal(revalidated.status, 304);

  // Accent + custom fields round-trip to the friend listing.
  await zola.api.request("PUT", "/users/me/accent", { accent: "#A1B2C3" });
  await zola.api.request("PUT", "/users/me/fields", {
    fields: [
      { label: "Timezone", value: "CST" },
      { label: "Favorite deck", value: "Grixis nonsense" },
    ],
  });
  const refreshed = await zeke.api.request("GET", "/friends");
  const zolaAgain = (
    refreshed.friends as Array<{ username: string; accentColor: string | null; fields: Array<{ label: string; value: string }> }>
  ).find((entry) => entry.username === "zola");
  assert.equal(zolaAgain?.accentColor, "#A1B2C3");
  assert.deepEqual(zolaAgain?.fields, [
    { label: "Timezone", value: "CST" },
    { label: "Favorite deck", value: "Grixis nonsense" },
  ]);

  // Profile effects round-trip to the friend listing and to the own profile.
  await zola.api.request("PUT", "/users/me/effects", { avatar: "rainbow", bubble: "neon" });
  const withEffects = (
    (await zeke.api.request("GET", "/friends")).friends as Array<{ username: string; avatarEffect: string | null; bubbleEffect: string | null }>
  ).find((entry) => entry.username === "zola");
  assert.equal(withEffects?.avatarEffect, "rainbow");
  assert.equal(withEffects?.bubbleEffect, "neon");
  const ownEffects = await zola.api.request("GET", "/me/profile");
  assert.equal(ownEffects.avatarEffect, "rainbow");
  await zola.api.request("PUT", "/users/me/effects", { avatar: null, bubble: "neon" });
  assert.equal((await zola.api.request("GET", "/me/profile")).avatarEffect, null);

  // Nameplate + image positions: friends see a version and the anchors;
  // a new upload re-centres that image; nonsense positions are refused.
  const plateBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
  const plateUp = await fetch(`${API_BASE}/users/me/nameplate`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Authorization: `Bearer ${zola.token}` },
    body: plateBytes,
  });
  assert.equal(plateUp.status, 200);
  await zola.api.request("PUT", "/users/me/image-position", { kind: "nameplate", x: 12.34, y: 150 });
  await zola.api.request("PUT", "/users/me/image-position", { kind: "avatar", x: 0, y: 40 });
  type Placed = { username: string; nameplateVersion: string | null; imagePositions: Record<string, [number, number]> };
  const placed = ((await zeke.api.request("GET", "/friends")).friends as Placed[]).find((entry) => entry.username === "zola");
  assert.ok(placed?.nameplateVersion);
  assert.deepEqual(placed?.imagePositions, { nameplate: [12.3, 100], avatar: [0, 40] });
  const plateRead = await fetch(`${API_BASE}/users/zola/nameplate`, { headers: { Authorization: `Bearer ${zeke.token}` } });
  assert.deepEqual(new Uint8Array(await plateRead.arrayBuffer()), plateBytes);
  const ownProfile = await zola.api.request("GET", "/me/profile");
  assert.equal(ownProfile.hasNameplate, true);
  const plateAgain = await fetch(`${API_BASE}/users/me/nameplate`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Authorization: `Bearer ${zola.token}` },
    body: plateBytes,
  });
  assert.equal(plateAgain.status, 200);
  assert.deepEqual((await zola.api.request("GET", "/me/profile")).imagePositions, { avatar: [0, 40] });
  await zola.api.request("DELETE", "/users/me/nameplate");
  assert.equal(((await zeke.api.request("GET", "/friends")).friends as Placed[]).find((entry) => entry.username === "zola")?.nameplateVersion, null);
  const fakePlate = await fetch(`${API_BASE}/users/me/nameplate`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Authorization: `Bearer ${zola.token}` },
    body: new TextEncoder().encode("<svg onload=alert(1)>"),
  });
  assert.equal(fakePlate.status, 400);

  // Bad accent, unknown effect ids, bad positions, too many fields, oversize labels: refused.
  for (const bad of [
    ["/users/me/accent", { accent: "red" }],
    ["/users/me/effects", { avatar: "x\" onload=alert(1)", bubble: null }],
    ["/users/me/effects", { avatar: null, bubble: "glow fx-ava-fire" }],
    ["/users/me/image-position", { kind: "background-image", x: 1, y: 1 }],
    ["/users/me/image-position", { kind: "banner", x: "left", y: 1 }],
    ["/users/me/fields", { fields: Array.from({ length: 5 }, (_, i) => ({ label: `l${i}`, value: "v" })) }],
    ["/users/me/fields", { fields: [{ label: "x".repeat(25), value: "v" }] }],
  ] as const) {
    let refused: unknown;
    try {
      await zola.api.request("PUT", bad[0], bad[1]);
    } catch (error) {
      refused = error;
    }
    assert.equal((refused as { status: number }).status, 400, `expected 400 for ${JSON.stringify(bad[1])}`);
  }

  // GIFs are accepted for banners and avatars (animated profiles).
  const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]);
  for (const path of ["/users/me/banner", "/users/me/avatar"]) {
    const gifPut = await fetch(`${API_BASE}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "image/gif", Authorization: `Bearer ${zola.token}` },
      body: gifBytes,
    });
    assert.equal(gifPut.status, 200, `gif upload to ${path}`);
  }

  // Delete restores the 404 baseline.
  await zola.api.request("DELETE", "/users/me/banner");
  const gone = await fetch(`${API_BASE}/users/zola/banner`, {
    headers: { Authorization: `Bearer ${zeke.token}` },
  });
  assert.equal(gone.status, 404);
});

test("emote library: per-account CRUD with quotas and byte-exact reads", async () => {
  const ursa = await createActor("ursa");
  const vern = await createActor("vern");

  // Upload a tiny image (the server checks the declared mime AND that the bytes carry its signature).
  const pixels = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]); // full PNG signature + filler
  const created = await fetch(`${API_BASE}/me/emotes?name=blob`, {
    method: "POST",
    headers: { "Content-Type": "image/png", Authorization: `Bearer ${ursa.token}` },
    body: pixels,
  });
  assert.equal(created.status, 201);
  const emote = (await created.json()) as { emoteId: string; name: string };
  assert.equal(emote.name, "blob");

  // Listed and read back byte-exact by the owner.
  const listing = await ursa.api.request("GET", "/me/emotes");
  assert.equal((listing.emotes as unknown[]).length, 1);
  const back = await fetch(`${API_BASE}/me/emotes/${emote.emoteId}`, {
    headers: { Authorization: `Bearer ${ursa.token}` },
  });
  assert.equal(back.status, 200);
  assert.equal(back.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await back.arrayBuffer()), pixels);

  // Strictly per-account: another user gets 404 on the same id.
  const foreign = await fetch(`${API_BASE}/me/emotes/${emote.emoteId}`, {
    headers: { Authorization: `Bearer ${vern.token}` },
  });
  assert.equal(foreign.status, 404);

  // By-reference fetch (how reaction emotes too large to inline reach
  // recipients): any signed-in user with the id reads the owner's emote
  // byte-exact; anonymous and wrong-id requests do not.
  const byRef = await fetch(`${API_BASE}/users/ursa/emotes/${emote.emoteId}`, {
    headers: { Authorization: `Bearer ${vern.token}` },
  });
  assert.equal(byRef.status, 200);
  assert.equal(byRef.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await byRef.arrayBuffer()), pixels);
  const byRefAnonymous = await fetch(`${API_BASE}/users/ursa/emotes/${emote.emoteId}`);
  assert.equal(byRefAnonymous.status, 401);
  const byRefWrongId = await fetch(`${API_BASE}/users/ursa/emotes/not-a-real-id`, {
    headers: { Authorization: `Bearer ${vern.token}` },
  });
  assert.equal(byRefWrongId.status, 404);
  const byRefWrongOwner = await fetch(`${API_BASE}/users/vern/emotes/${emote.emoteId}`, {
    headers: { Authorization: `Bearer ${vern.token}` },
  });
  assert.equal(byRefWrongOwner.status, 404);

  // Rename round-trips.
  await ursa.api.request("PATCH", `/me/emotes/${emote.emoteId}`, { name: "blobby" });
  const renamed = await ursa.api.request("GET", "/me/emotes");
  assert.equal((renamed.emotes as Array<{ name: string }>)[0].name, "blobby");

  // Non-image mime and oversize bodies are refused.
  const badMime = await fetch(`${API_BASE}/me/emotes?name=nope`, {
    method: "POST",
    headers: { "Content-Type": "text/html", Authorization: `Bearer ${ursa.token}` },
    body: pixels,
  });
  assert.equal(badMime.status, 400);
  const oversize = await fetch(`${API_BASE}/me/emotes?name=big`, {
    method: "POST",
    headers: { "Content-Type": "image/gif", Authorization: `Bearer ${ursa.token}` },
    body: new Uint8Array(2 * 1024 * 1024 + 1),
  });
  assert.equal(oversize.status, 413);

  // No anonymous writes.
  const anonymous = await fetch(`${API_BASE}/me/emotes?name=spam`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: pixels,
  });
  assert.equal(anonymous.status, 401);

  // Delete round-trips.
  await ursa.api.request("DELETE", `/me/emotes/${emote.emoteId}`);
  const after = await ursa.api.request("GET", "/me/emotes");
  assert.equal((after.emotes as unknown[]).length, 0);
});

test("safety numbers match on both sides after a session is established", async () => {
  const ivy = await createActor("ivy");
  const jack = await createActor("jack");
  await befriend(ivy, jack);

  await deliver(ivy, jack, "hi jack");
  await receiveAll(jack, 0);
  await deliver(jack, ivy, "hi ivy");
  await receiveAll(ivy, 0);

  const ivySees = await ivy.signal.getSafetyNumber(jack.deviceId);
  const jackSees = await jack.signal.getSafetyNumber(ivy.deviceId);

  assert.ok(ivySees, "ivy should have a safety number for jack");
  assert.match(ivySees!, /^\d{60}$/, "safety number should be 60 digits");
  assert.equal(ivySees, jackSees, "both sides must compute the identical safety number");
});

test("an identity change is rejected until explicitly accepted, then messages flow again", async () => {
  const kate = await createActor("kate");
  const leo = await createActor("leo");
  await befriend(kate, leo);

  await deliver(leo, kate, "original identity");
  await receiveAll(kate, 0);
  const originalSafetyNumber = await kate.signal.getSafetyNumber(leo.deviceId);

  // Leo "reinstalls": a fresh Signal store generates a new identity key and
  // re-publishes the bundle for the same account/device.
  const leoReborn = new SignalService(new SignalProtocolStore(new MapBackend()), leo.api.signalAdapter as any);
  await leoReborn.rememberLocalDeviceId(leo.deviceId);
  await leoReborn.ensurePublishedBundle(leo.deviceId, false, 0);
  const rebornEncrypted = await leoReborn.encryptTo(kate.username, kate.deviceId, "post-reset message");
  await leo.api.request("POST", "/messages", { senderDeviceId: leo.deviceId, messages: [rebornEncrypted] });

  // Kate must refuse to decrypt under the changed identity.
  const kateSeq = (await kate.api.request("GET", `/devices/${kate.deviceId}/messages?afterSeq=0`)) as {
    messages: Array<{ seq: number; senderDeviceId: string; messageType: number; body: string }>;
  };
  const held = kateSeq.messages[kateSeq.messages.length - 1];
  await assert.rejects(
    () => kate.signal.decryptFrom(held.senderDeviceId, held.messageType, held.body),
    (error: unknown) => SignalService.isIdentityChangeError(error),
    "decryption must fail with an identity-change error"
  );

  // After explicit acceptance the held message decrypts, and the safety
  // number has visibly changed.
  await kate.signal.acceptNewIdentity(leo.deviceId);
  const plaintext = await kate.signal.decryptFrom(held.senderDeviceId, held.messageType, held.body);
  assert.equal(plaintext, "post-reset message");
  const newSafetyNumber = await kate.signal.getSafetyNumber(leo.deviceId);
  assert.notEqual(newSafetyNumber, originalSafetyNumber, "safety number must change with the identity");
});

test("a desynced ratchet self-heals via automatic session reset", async () => {
  const uma = await createActor("uma");
  const vik = await createActor("vik");
  await befriend(uma, vik);

  await deliver(vik, uma, "first");
  const umaInbox1 = await receiveAll(uma, 0);
  await deliver(uma, vik, "second");
  const vikInbox1 = await receiveAll(vik, 0);

  // Simulate a mobile browser killed before persisting ratchet state:
  // snapshot vik's session, let the conversation advance, then roll back.
  const address = `${uma.deviceId}.1`;
  const snapshot = await vik.store.loadSession(address);
  assert.ok(snapshot, "session snapshot should exist");
  await deliver(vik, uma, "third");
  const umaInbox2 = await receiveAll(uma, umaInbox1.maxSeq);
  assert.deepEqual(umaInbox2.texts, ["third"]);
  await vik.store.storeSession(address, snapshot!);

  // vik now sends from the rewound ratchet — uma must fail to decrypt.
  const rolledBack = await vik.signal.encryptTo("uma", uma.deviceId, "post-rollback");
  await vik.api.request("POST", "/messages", { senderDeviceId: vik.deviceId, messages: [rolledBack] });
  const umaMail = (await uma.api.request(
    "GET",
    `/devices/${uma.deviceId}/messages?afterSeq=${umaInbox2.maxSeq}`
  )) as { messages: Array<{ seq: number; senderDeviceId: string; messageType: number; body: string }> };
  const broken = umaMail.messages[umaMail.messages.length - 1];
  await assert.rejects(
    () => uma.signal.decryptFrom(broken.senderDeviceId, broken.messageType, broken.body),
    "rewound ratchet must not decrypt"
  );

  // Recovery: uma resets the session and sends a control ping — a fresh
  // prekey bootstrap that vik's client promotes.
  await uma.signal.resetSession(vik.deviceId);
  const ping = await uma.signal.encryptTo("vik", vik.deviceId, JSON.stringify({ v: 1, kind: "control", action: "session-reset" }));
  assert.equal(ping.messageType, 3, "recovery ping must be a prekey bootstrap");
  await uma.api.request("POST", "/messages", { senderDeviceId: uma.deviceId, messages: [ping] });
  const vikInbox2 = await receiveAll(vik, vikInbox1.maxSeq);
  assert.ok(vikInbox2.texts.some((text) => text.includes("session-reset")));

  // The conversation is healed: vik's next message decrypts normally.
  await deliver(vik, uma, "after-heal");
  const umaMail2 = (await uma.api.request(
    "GET",
    `/devices/${uma.deviceId}/messages?afterSeq=${broken.seq}`
  )) as { messages: Array<{ senderDeviceId: string; messageType: number; body: string }> };
  const healed = umaMail2.messages[umaMail2.messages.length - 1];
  const plaintext = await uma.signal.decryptFrom(healed.senderDeviceId, healed.messageType, healed.body);
  assert.equal(plaintext, "after-heal");
});

test("user lookup requires the exact username — no enumeration by fragment", async () => {
  const tara = await createActor("tara_the_tester");
  const umberto = await createActor("umberto");

  // Fragments and prefixes return nothing: the user base is not enumerable.
  for (const fragment of ["the_test", "tara", "tara_the_teste", "%"]) {
    const result = await umberto.api.request("GET", `/users/search?q=${encodeURIComponent(fragment)}`);
    assert.deepEqual(result.users, [], `fragment '${fragment}' must not match anyone`);
  }

  // The exact username (case-insensitive) resolves.
  const exact = await umberto.api.request("GET", "/users/search?q=TARA_THE_TESTER");
  assert.deepEqual(
    (exact.users as Array<{ username: string }>).map((user) => user.username),
    ["tara_the_tester"]
  );

  // The searcher is excluded from their own results.
  const self = await tara.api.request("GET", "/users/search?q=tara_the_tester");
  assert.deepEqual(self.users, []);
});

test("admins can ban and unban users; bans lock the account out", async () => {
  const admin = await createActor("root_admin");
  const victim = await createActor("banme");
  const bystander = await createActor("bystander");

  // Non-admins get nothing from the admin surface.
  await assert.rejects(() => bystander.api.request("GET", "/admin/users"), /403/);
  await assert.rejects(() => bystander.api.request("POST", "/admin/users/banme/ban"), /403/);

  const listing = await admin.api.request("GET", "/admin/users");
  const adminRow = (listing.users as Array<{ username: string; admin: boolean }>).find(
    (user) => user.username === "root_admin"
  );
  assert.ok(adminRow?.admin, "admin listing should flag the admin account");

  // Admins cannot be banned, even by themselves.
  await assert.rejects(() => admin.api.request("POST", "/admin/users/root_admin/ban"), /CANNOT_BAN_ADMIN/);

  const banned = await admin.api.request("POST", "/admin/users/banme/ban");
  assert.equal(banned.banned, true);

  // A banned account can neither log in nor use its existing token.
  await assert.rejects(
    () => victim.api.request("POST", "/auth/login", { username: "banme", password: "correct-horse-battery" }),
    /BANNED/
  );
  await assert.rejects(() => victim.api.request("GET", "/devices/mine"), /BANNED/);
  await assert.rejects(
    () => victim.api.request("POST", "/messages", { senderDeviceId: victim.deviceId, messages: [] }),
    /BANNED/
  );

  // Unban restores access for the existing token.
  const unbanned = await admin.api.request("POST", "/admin/users/banme/unban");
  assert.equal(unbanned.banned, false);
  const mine = await victim.api.request("GET", "/devices/mine");
  assert.ok((mine.devices as unknown[]).length >= 1);
});

test("users can change their own password", async () => {
  const pat = await createActor("pat");

  await assert.rejects(
    () => pat.api.request("POST", "/auth/change-password", { currentPassword: "wrong-guess", newPassword: "brand-new-password" }),
    /WRONG_PASSWORD/
  );

  await pat.api.request("POST", "/auth/change-password", {
    currentPassword: "correct-horse-battery",
    newPassword: "brand-new-password",
  });

  await assert.rejects(
    () => pat.api.request("POST", "/auth/login", { username: "pat", password: "correct-horse-battery" }),
    /401/
  );
  const login = await pat.api.request("POST", "/auth/login", { username: "pat", password: "brand-new-password" });
  assert.ok(login.token, "new password must log in");
});

test("admins can reset a forgotten password to a temporary one", async () => {
  // root_admin was registered by the ban test earlier in this file.
  const adminRef = { token: "" };
  const adminApi = clientFor(adminRef);
  const adminLogin = await adminApi.request("POST", "/auth/login", {
    username: "root_admin",
    password: "correct-horse-battery",
  });
  adminRef.token = adminLogin.token as string;

  const memo = await createActor("memo");

  await assert.rejects(() => memo.api.request("POST", "/admin/users/root_admin/reset-password"), /403/);
  await assert.rejects(() => adminApi.request("POST", "/admin/users/root_admin/reset-password"), /CANNOT_RESET_ADMIN/);

  const reset = await adminApi.request("POST", "/admin/users/memo/reset-password");
  const tempPassword = reset.tempPassword as string;
  assert.ok(tempPassword.length >= 8, "temp password must be usable");

  await assert.rejects(
    () => memo.api.request("POST", "/auth/login", { username: "memo", password: "correct-horse-battery" }),
    /401/
  );
  const login = await memo.api.request("POST", "/auth/login", { username: "memo", password: tempPassword });
  assert.ok(login.token, "temp password must log in");
});

test("signed prekey rotation republishes without breaking existing sessions", async () => {
  const rob = await createActor("rob");
  const sue = await createActor("sue");
  await befriend(rob, sue);

  await deliver(rob, sue, "before rotation");
  const sueInbox = await receiveAll(sue, 0);
  assert.deepEqual(sueInbox.texts, ["before rotation"]);

  const before = await rob.api.signalAdapter.claimPrekeyBundle(sue.username, sue.deviceId);

  // rotationMs=0 forces the weekly rotation immediately.
  await sue.signal.ensurePublishedBundle(sue.deviceId, true, 50, 0);

  const after = await rob.api.signalAdapter.claimPrekeyBundle(sue.username, sue.deviceId);
  assert.notEqual(
    after.bundle.signedPreKey.keyId,
    before.bundle.signedPreKey.keyId,
    "rotation must publish a new signed prekey"
  );
  assert.equal(after.bundle.identityKey, before.bundle.identityKey, "rotation must never change the identity key");

  // The established ratchet is untouched by rotation.
  await deliver(rob, sue, "after rotation");
  const sueInbox2 = await receiveAll(sue, sueInbox.maxSeq);
  assert.deepEqual(sueInbox2.texts, ["after rotation"]);

  // And a brand-new peer bootstraps cleanly from the rotated bundle.
  const ted = await createActor("ted");
  await befriend(ted, sue);
  await deliver(ted, sue, "fresh session post-rotation");
  const sueInbox3 = await receiveAll(sue, sueInbox2.maxSeq);
  assert.deepEqual(sueInbox3.texts, ["fresh session post-rotation"]);
});

test("sliding sessions and rate limits on a hardened server", async () => {
  const hardenedPort = API_PORT + 2;
  const hardenedDataDir = mkdtempSync(join(tmpdir(), "venpoint-e2e-hardened-"));
  const hardenedProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "..", "apps", "api", "src", "index.ts")],
    {
      env: {
        ...process.env,
        API_PORT: String(hardenedPort),
        DATABASE_PATH: join(hardenedDataDir, "api.sqlite"),
        JWT_SECRET: "e2e-hardened-secret",
        TOKEN_REFRESH_AFTER_SECONDS: "0",
        RATE_LIMIT_LOGIN_FAILURES: "3",
        RATE_LIMIT_REGISTRATIONS_PER_HOUR: "5",
      },
      stdio: ["ignore", "inherit", "inherit"],
    }
  );

  try {
    const base = `http://127.0.0.1:${hardenedPort}`;
    const started = Date.now();

    while (Date.now() - started < 15000) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {
        // not up yet
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }

    const register = (username: string) =>
      fetch(`${base}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, displayName: username, password: "correct-horse-battery" }),
      });
    const login = (username: string, password: string) =>
      fetch(`${base}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });

    // --- Sliding refresh: with the threshold at 0, every authenticated
    // request carries a replacement token, and the replacement works.
    assert.equal((await register("slider")).status, 201);
    const loginResponse = await login("slider", "correct-horse-battery");
    const token = ((await loginResponse.json()) as Json).token as string;

    const authed = await fetch(`${base}/devices/mine`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(authed.status, 200);
    const refreshed = authed.headers.get("x-refreshed-token");
    assert.ok(refreshed, "aged tokens must be refreshed in the response headers");
    const reuse = await fetch(`${base}/devices/mine`, { headers: { Authorization: `Bearer ${refreshed}` } });
    assert.equal(reuse.status, 200, "the refreshed token must authenticate");

    // --- Login throttling: 3 failures lock the pair out, even with the
    // right password; the untouched account is unaffected.
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await login("slider", "wrong-password")).status, 401);
    }
    const lockedOut = await login("slider", "correct-horse-battery");
    assert.equal(lockedOut.status, 429);
    assert.equal(((await lockedOut.json()) as Json).code, "RATE_LIMITED");

    // --- Picture cooldown: one change per picture per 30 s. A rejected file
    // does not start the clock; another kind of picture is unaffected.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    assert.equal((await register("cooldown_user")).status, 201);
    const coolToken = ((await (await login("cooldown_user", "correct-horse-battery")).json()) as Json).token as string;
    const put = (kind: string, body: Uint8Array) =>
      fetch(`${base}/users/me/${kind}`, {
        method: "PUT",
        headers: { "Content-Type": "image/png", Authorization: `Bearer ${coolToken}` },
        body,
      });
    assert.equal((await put("avatar", new TextEncoder().encode("not a png"))).status, 400);
    assert.equal((await put("avatar", png)).status, 200, "a rejected file must not start the cooldown");
    const tooSoon = await put("avatar", png);
    assert.equal(tooSoon.status, 429);
    const tooSoonBody = (await tooSoon.json()) as Json;
    assert.equal(tooSoonBody.code, "IMAGE_COOLDOWN");
    assert.match(String(tooSoonBody.message), /profile picture again in \d+ seconds?/);
    assert.equal((await put("banner", png)).status, 200);

    // --- Registration cap: 5/hour/IP (two used above), the 6th is rejected.
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await register(`filler_${i}`)).status, 201);
    }
    assert.equal((await register("one_too_many")).status, 429);
  } finally {
    hardenedProcess.kill("SIGTERM");
    rmSync(hardenedDataDir, { recursive: true, force: true });
  }
});

test("INVITE_CODE gates registration when configured", async () => {
  const invitePort = API_PORT + 1;
  const inviteDataDir = mkdtempSync(join(tmpdir(), "venpoint-e2e-invite-"));
  const inviteProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "..", "apps", "api", "src", "index.ts")],
    {
      env: {
        ...process.env,
        API_PORT: String(invitePort),
        DATABASE_PATH: join(inviteDataDir, "api.sqlite"),
        JWT_SECRET: "e2e-invite-secret",
        INVITE_CODE: "sesame",
      },
      stdio: ["ignore", "inherit", "inherit"],
    }
  );

  try {
    const inviteBase = `http://127.0.0.1:${invitePort}`;
    const started = Date.now();

    while (Date.now() - started < 15000) {
      try {
        if ((await fetch(`${inviteBase}/health`)).ok) break;
      } catch {
        // not up yet
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }

    const attempt = (body: Json) =>
      fetch(`${inviteBase}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "gated", displayName: "gated", password: "correct-horse-battery", ...body }),
      });

    const noCode = await attempt({});
    assert.equal(noCode.status, 403);
    assert.equal(((await noCode.json()) as Json).code, "INVITE_REQUIRED");

    const wrongCode = await attempt({ inviteCode: "open sesame" });
    assert.equal(wrongCode.status, 403);

    const rightCode = await attempt({ inviteCode: "sesame" });
    assert.equal(rightCode.status, 201);
  } finally {
    inviteProcess.kill("SIGTERM");
    rmSync(inviteDataDir, { recursive: true, force: true });
  }
});

test("re-registering with the same installation reuses the device", async () => {
  const wes = await createActor("wes");

  const first = await wes.api.request("POST", "/devices", { deviceName: "laptop", installationId: "wes-install-fixed" });
  const second = await wes.api.request("POST", "/devices", { deviceName: "laptop", installationId: "wes-install-fixed" });
  assert.equal(first.device.id, second.device.id, "same installation must resolve to the same device");

  // createActor already registered one device; the two calls above add one.
  const listing = await wes.api.request("GET", "/users/wes/devices");
  assert.equal((listing.devices as unknown[]).length, 2, "no duplicate devices per installation");
});

test("profiles: status text and avatars roundtrip with sane limits", async () => {
  const paolo = await createActor("paolo");
  const quill = await createActor("quill");
  await befriend(paolo, quill);

  // Status text appears in the friend's listing.
  await paolo.api.request("PUT", "/users/me/profile", { status: "hacking on venpoint" });
  const quillView = await quill.api.request("GET", "/friends");
  assert.equal(
    (quillView.friends as Array<{ username: string; statusText: string | null }>).find((f) => f.username === "paolo")
      ?.statusText,
    "hacking on venpoint"
  );

  // Clearing works; overlong is rejected.
  await paolo.api.request("PUT", "/users/me/profile", { status: "" });
  const cleared = await quill.api.request("GET", "/friends");
  assert.equal(
    (cleared.friends as Array<{ username: string; statusText: string | null }>).find((f) => f.username === "paolo")
      ?.statusText,
    null
  );
  await assert.rejects(
    () => paolo.api.request("PUT", "/users/me/profile", { status: "x".repeat(101) }),
    /STATUS_TOO_LONG/
  );

  // Avatar upload → byte-identical fetch by a friend, with ETag revalidation.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
  );
  const upload = await fetch(`${API_BASE}/users/me/avatar`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Authorization: `Bearer ${paolo.token}` },
    body: png,
  });
  assert.equal(upload.status, 200);

  const fetched = await fetch(`${API_BASE}/users/paolo/avatar`, {
    headers: { Authorization: `Bearer ${quill.token}` },
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), png, "avatar bytes must roundtrip unchanged");

  const etag = fetched.headers.get("etag");
  assert.ok(etag, "avatar responses must carry an ETag");
  const revalidated = await fetch(`${API_BASE}/users/paolo/avatar`, {
    headers: { Authorization: `Bearer ${quill.token}`, "If-None-Match": etag! },
  });
  assert.equal(revalidated.status, 304, "unchanged avatars revalidate to 304");

  // Unauthenticated fetches are refused; wrong types and giants are rejected.
  const anonymous = await fetch(`${API_BASE}/users/paolo/avatar`);
  assert.equal(anonymous.status, 401);
  // SVG stays rejected (scriptable); GIF became legitimate for animation.
  const wrongType = await fetch(`${API_BASE}/users/me/avatar`, {
    method: "PUT",
    headers: { "Content-Type": "image/svg+xml", Authorization: `Bearer ${paolo.token}` },
    body: png,
  });
  assert.equal(wrongType.status, 400);
  const tooBig = await fetch(`${API_BASE}/users/me/avatar`, {
    method: "PUT",
    headers: { "Content-Type": "image/png", Authorization: `Bearer ${paolo.token}` },
    body: Buffer.alloc(300 * 1024),
  });
  assert.equal(tooBig.status, 413);

  // Deleting the avatar makes fetches 404 again.
  await paolo.api.request("DELETE", "/users/me/avatar");
  const gone = await fetch(`${API_BASE}/users/paolo/avatar`, {
    headers: { Authorization: `Bearer ${quill.token}` },
  });
  assert.equal(gone.status, 404);
});

test("the friend gate: no keys, no mail, no device listings for strangers", async () => {
  const rita = await createActor("rita");
  const stan = await createActor("stan");

  // Strangers: every contact surface is refused.
  await assert.rejects(() => rita.api.request("GET", "/users/stan/devices"), /NOT_FRIENDS/);
  await assert.rejects(
    () => rita.api.signalAdapter.claimPrekeyBundle("stan", stan.deviceId),
    /NOT_FRIENDS/
  );

  // Request/accept lifecycle, and accept is recipient-only.
  const requested = await rita.api.request("POST", "/friends/requests", { username: "stan" });
  assert.equal(requested.outcome, "requested");
  await assert.rejects(
    () => rita.api.request("POST", "/friends/requests/stan/accept"),
    /No incoming request/
  );

  const stanState = await stan.api.request("GET", "/friends");
  assert.deepEqual(
    (stanState.incoming as Array<{ username: string }>).map((entry) => entry.username),
    ["rita"]
  );

  // Still gated while the request is pending.
  await assert.rejects(() => rita.api.request("GET", "/users/stan/devices"), /NOT_FRIENDS/);

  await stan.api.request("POST", "/friends/requests/rita/accept");
  await deliver(rita, stan, "we are friends now");
  const stanInbox = await receiveAll(stan, 0);
  assert.deepEqual(stanInbox.texts, ["we are friends now"]);

  // Unfriending cuts messaging off again, immediately.
  await stan.api.request("DELETE", "/friends/rita");
  await assert.rejects(() => deliver(rita, stan, "too late"), /NOT_FRIENDS/);

  // Mutual requests auto-accept: both asked, nobody should click twice.
  const tess = await createActor("tess");
  const ulla = await createActor("ulla");
  await tess.api.request("POST", "/friends/requests", { username: "ulla" });
  const mutual = await ulla.api.request("POST", "/friends/requests", { username: "tess" });
  assert.equal(mutual.outcome, "accepted");
  await deliver(tess, ulla, "mutual intent");
  assert.deepEqual((await receiveAll(ulla, 0)).texts, ["mutual intent"]);
});

test("group co-members can exchange crypto without being friends", async () => {
  const vera = await createActor("vera");
  const wade = await createActor("wade");
  const xena = await createActor("xena");
  await befriend(vera, wade);
  await befriend(vera, xena);

  // wade and xena are strangers to each other, but share vera's group.
  const created = await vera.api.request("POST", "/groups", { name: "vouch test", members: ["wade", "xena"] });
  const groupId = created.group.id as string;

  // The wire allows the crypto handshake between co-members (the group's
  // encryption cannot bootstrap without it)…
  const claim = await wade.api.signalAdapter.claimPrekeyBundle("xena", xena.deviceId);
  assert.ok(claim.bundle, "co-members must be able to claim each other's bundles");

  // …and a group message from wade reaches xena.
  const payload = JSON.stringify({ v: 1, kind: "text", text: "vouched", group: { id: groupId, name: "vouch test" } });
  const forXena = await wade.signal.encryptTo("xena", xena.deviceId, payload);
  await wade.api.request("POST", "/messages", { senderDeviceId: wade.deviceId, groupId, messages: [forXena] });

  // Group membership rules under the friend gate: wade cannot add his own
  // friend-of-nobody, but CAN add someone from his own friends list even
  // though vera has never heard of them.
  const yuri = await createActor("yuri");
  await assert.rejects(
    () => wade.api.request("POST", `/groups/${groupId}/members`, { username: "yuri" }),
    /NOT_FRIENDS/
  );
  await befriend(wade, yuri);
  const grown = await wade.api.request("POST", `/groups/${groupId}/members`, { username: "yuri" });
  assert.ok((grown.group.members as string[]).includes("yuri"), "the adder's friend joins on the adder's vouch");

  // Creating a group with a non-friend is refused outright.
  await assert.rejects(
    () => wade.api.request("POST", "/groups", { name: "no vouch", members: ["xena"] }),
    /NOT_FRIENDS/
  );
});

test("group chats: membership, encrypted fan-out, and access control", async () => {
  const gwen = await createActor("gwen");
  const hank = await createActor("hank");
  const iris = await createActor("iris");
  const jonty = await createActor("jonty"); // never a member
  await befriend(gwen, hank);
  await befriend(gwen, iris);
  // gwen and jonty are friends — so the prekey claim below succeeds — but
  // jonty is NOT a group member; the group gate must reject him on its own.
  await befriend(gwen, jonty);

  // --- Create; every member sees the same roster.
  const created = await gwen.api.request("POST", "/groups", { name: "game night", members: ["hank", "iris"] });
  const groupId = created.group.id as string;
  assert.deepEqual(created.group.members, ["gwen", "hank", "iris"]);

  const hankGroups = await hank.api.request("GET", "/groups");
  assert.deepEqual(
    (hankGroups.groups as Array<{ id: string }>).map((group) => group.id),
    [groupId]
  );
  const jontyGroups = await jonty.api.request("GET", "/groups");
  assert.deepEqual(jontyGroups.groups, []);

  // --- Unknown members fail creation outright (no silent guessing).
  await assert.rejects(
    () => gwen.api.request("POST", "/groups", { name: "typo club", members: ["hank", "no_such_user"] }),
    /USER_NOT_FOUND/
  );

  // --- Recipients: everyone else's bundled devices, never your own.
  const recipients = await gwen.api.request("GET", "/groups/" + groupId + "/recipients");
  const recipientNames = (recipients.recipients as Array<{ username: string }>).map((entry) => entry.username).sort();
  assert.deepEqual(recipientNames, ["hank", "iris"]);
  await assert.rejects(() => jonty.api.request("GET", "/groups/" + groupId + "/recipients"), /GROUP_NOT_FOUND/);

  // --- Fan-out: one encrypted copy per member device, group tag inside the
  // ratchet, clear-text groupId on the POST for mute/push routing.
  const groupPayload = JSON.stringify({
    v: 1,
    kind: "text",
    text: "who is in tonight?",
    group: { id: groupId, name: "game night" },
  });
  const encrypted = [];

  for (const recipient of recipients.recipients as Array<{ username: string; devices: Array<{ id: string; hasBundle: boolean }> }>) {
    for (const device of recipient.devices) {
      if (device.hasBundle) {
        encrypted.push(await gwen.signal.encryptTo(recipient.username, device.id, groupPayload));
      }
    }
  }

  assert.equal(encrypted.length, 2, "one ciphertext per member device");
  await gwen.api.request("POST", "/messages", { senderDeviceId: gwen.deviceId, groupId, messages: encrypted });

  for (const member of [hank, iris]) {
    const inbox = await member.api.request("GET", `/devices/${member.deviceId}/messages?afterSeq=0`);
    const wire = (inbox.messages as Json[])[0];
    const decrypted = JSON.parse(await member.signal.decryptFrom(wire.senderDeviceId, wire.messageType, wire.body));
    assert.equal(decrypted.text, "who is in tonight?");
    assert.equal(decrypted.group.id, groupId, "the group tag must survive the ratchet");
  }

  // --- A non-member can neither claim group context nor be smuggled in.
  const forJack = await gwen.signal.encryptTo(jonty.username, jonty.deviceId, groupPayload);
  await assert.rejects(
    () => gwen.api.request("POST", "/messages", { senderDeviceId: gwen.deviceId, groupId, messages: [forJack] }),
    /NOT_A_MEMBER/
  );
  await assert.rejects(
    () =>
      jonty.api.request("POST", "/messages", {
        senderDeviceId: jonty.deviceId,
        groupId,
        messages: [forJack],
      }),
    /NOT_A_MEMBER/
  );

  // --- Only the creator removes others; anyone can leave.
  await assert.rejects(
    () => hank.api.request("DELETE", `/groups/${groupId}/members/iris`),
    /FORBIDDEN/
  );
  await iris.api.request("DELETE", `/groups/${groupId}/members/iris`);
  const afterLeave = await gwen.api.request("GET", "/groups/" + groupId + "/recipients");
  assert.deepEqual(
    (afterLeave.recipients as Array<{ username: string }>).map((entry) => entry.username),
    ["hank"]
  );

  // --- Creator removes the last other member, then leaves: the group is gone.
  await gwen.api.request("DELETE", `/groups/${groupId}/members/hank`);
  await gwen.api.request("DELETE", `/groups/${groupId}/members/gwen`);
  const gone = await gwen.api.request("GET", "/groups");
  assert.deepEqual(gone.groups, []);
});

test("group mutes suppress by group id, separate from the sender's DM", async () => {
  const karla = await createActor("karla");
  const leon = await createActor("leon");
  await befriend(karla, leon);

  const created = await karla.api.request("POST", "/groups", { name: "book club", members: ["leon"] });
  const groupId = created.group.id as string;

  // Muting the group must not mute kate's DM, and vice versa.
  await leon.api.request("PUT", `/mutes/group:${groupId}`, {});
  const state = await leon.api.request("GET", "/mutes");
  assert.deepEqual(
    (state.conversations as Array<{ key: string }>).map((entry) => entry.key),
    [`group:${groupId}`]
  );
});

test("mutes and do-not-disturb are stored per user with expiry", async () => {
  const quinn = await createActor("quinn");
  const other = await createActor("quinn_peer");

  const empty = await quinn.api.request("GET", "/mutes");
  assert.deepEqual(empty.conversations, []);
  assert.equal(empty.dndUntil, null);

  // Indefinite mute (no "until").
  const muted = await quinn.api.request("PUT", "/mutes/quinn_peer", {});
  assert.deepEqual(
    (muted.conversations as Array<{ key: string }>).map((entry) => entry.key),
    ["quinn_peer"]
  );

  // Mutes are per user: the other party sees none of this.
  const theirs = await other.api.request("GET", "/mutes");
  assert.deepEqual(theirs.conversations, []);

  // An already-expired mute is swept rather than reported.
  await quinn.api.request("PUT", "/mutes/stale_peer", { until: new Date(Date.now() - 60_000).toISOString() });
  const afterSweep = await quinn.api.request("GET", "/mutes");
  assert.ok(
    !(afterSweep.conversations as Array<{ key: string }>).some((entry) => entry.key === "stale_peer"),
    "expired mutes must not be reported as active"
  );

  await quinn.api.request("DELETE", "/mutes/quinn_peer");
  const unmuted = await quinn.api.request("GET", "/mutes");
  assert.deepEqual(unmuted.conversations, []);

  // Do-not-disturb with a deadline, then cleared.
  const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const dnd = await quinn.api.request("PUT", "/dnd", { until });
  assert.equal(dnd.dndUntil, until);
  const cleared = await quinn.api.request("DELETE", "/dnd");
  assert.equal(cleared.dndUntil, null);

  // Expired do-not-disturb reports as off.
  await quinn.api.request("PUT", "/dnd", { until: new Date(Date.now() - 60_000).toISOString() });
  const expired = await quinn.api.request("GET", "/mutes");
  assert.equal(expired.dndUntil, null);
});

test("typing pings follow the messaging consent rules and store nothing", async () => {
  const tyra = await createActor("tyra");
  const udo = await createActor("udo");
  const vik = await createActor("typing_stranger");
  await befriend(tyra, udo);

  assert.deepEqual(await tyra.api.request("POST", "/typing", { conversation: "udo" }), { ok: true });
  // Not friends, unknown user, and a group you are not in: all refused.
  await assert.rejects(() => vik.api.request("POST", "/typing", { conversation: "udo" }), /NOT_FRIENDS/);
  await assert.rejects(() => tyra.api.request("POST", "/typing", { conversation: "nobody_here" }), /NOT_FRIENDS/);
  await assert.rejects(() => tyra.api.request("POST", "/typing", { conversation: "group:nope" }), /NOT_A_MEMBER/);
  // A ping is not a message: nothing waits in the recipient's mailbox.
  const inbox = await udo.api.request("GET", `/devices/${udo.deviceId}/messages?afterSeq=0`);
  assert.equal(inbox.messages.length, 0);
});

test("push subscriptions are stored, scoped to the device, and cleaned up", async () => {
  const percy = await createActor("percy");

  // The test server runs without VAPID keys configured, so pushes are inert —
  // what matters here is that the subscription lifecycle is sound.
  const key = await percy.api.request("GET", "/push/public-key");
  assert.ok("publicKey" in key, "clients need this to call pushManager.subscribe");

  const subscription = {
    endpoint: "https://push.example.com/endpoint/percy",
    keys: { p256dh: "BExampleP256dhKeyMaterialForTesting", auth: "ExampleAuthSecret" },
  };
  await percy.api.request("PUT", `/devices/${percy.deviceId}/push-subscription`, subscription);

  // Garbage is rejected rather than stored.
  await assert.rejects(
    () => percy.api.request("PUT", `/devices/${percy.deviceId}/push-subscription`, { endpoint: "http://insecure" }),
    /VALIDATION_ERROR/
  );

  // Another account cannot attach a subscription to someone else's device.
  const snoop = await createActor("snoop");
  await assert.rejects(
    () => snoop.api.request("PUT", `/devices/${percy.deviceId}/push-subscription`, subscription),
    /DEVICE_NOT_FOUND/
  );

  // Rotation from the service worker (no session): the old endpoint is the
  // credential. A wrong one is refused; the right one swaps the row.
  const rotated = {
    endpoint: "https://push.example.com/endpoint/percy-rotated",
    keys: { p256dh: "BExampleP256dhKeyMaterialRotated", auth: "ExampleAuthRotated" },
  };
  const rotate = (oldEndpoint: string, sub: unknown) =>
    fetch(`${API_BASE}/push/rotate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ oldEndpoint, subscription: sub }),
    });
  assert.equal((await rotate("https://push.example.com/endpoint/unknown", rotated)).status, 404);
  assert.equal((await rotate(subscription.endpoint, { endpoint: "http://insecure" })).status, 400);
  assert.equal((await rotate(subscription.endpoint, rotated)).status, 200);
  assert.equal((await rotate(subscription.endpoint, rotated)).status, 404, "the old endpoint is spent once rotated");

  await percy.api.request("DELETE", `/devices/${percy.deviceId}/push-subscription`);

  // Removing a device takes its subscription with it.
  const spare = await percy.api.request("POST", "/devices", {
    deviceName: "spare",
    installationId: "percy-spare",
  });
  const spareId = spare.device.id as string;
  await percy.api.request("PUT", `/devices/${spareId}/push-subscription`, subscription);
  await percy.api.request("DELETE", `/devices/${spareId}`);
  await assert.rejects(
    () => percy.api.request("DELETE", `/devices/${spareId}/push-subscription`),
    /DEVICE_NOT_FOUND/
  );
});

test("a configured server pushes only to devices with no live connection", async () => {
  const pushPort = API_PORT + 3;
  const pushServicePort = API_PORT + 4;
  const pushDataDir = mkdtempSync(join(tmpdir(), "venpoint-e2e-push-"));

  // web-push always speaks TLS, so a plain listener can't complete a push.
  // Counting inbound connections is enough — what's under test is our own
  // decision of *whether* to push, not web-push's RFC 8291 implementation.
  let connectionAttempts = 0;
  const pushService = createTcpServer((socket) => {
    connectionAttempts += 1;
    socket.destroy();
  });
  await new Promise<void>((resolvePromise) => pushService.listen(pushServicePort, "127.0.0.1", resolvePromise));

  const pushProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "..", "apps", "api", "src", "index.ts")],
    {
      env: {
        ...process.env,
        API_PORT: String(pushPort),
        DATABASE_PATH: join(pushDataDir, "api.sqlite"),
        JWT_SECRET: "e2e-push-secret",
        RATE_LIMITS: "off",
        VAPID_PUBLIC_KEY: VAPID_PUBLIC_KEY,
        VAPID_PRIVATE_KEY: VAPID_PRIVATE_KEY,
        VAPID_SUBJECT: "mailto:e2e@example.com",
      },
      stdio: ["ignore", "inherit", "inherit"],
    }
  );

  try {
    const base = `http://127.0.0.1:${pushPort}`;
    const started = Date.now();

    while (Date.now() - started < 15000) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {
        // not up yet
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }

    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, json: (await response.json().catch(() => ({}))) as Json };
    };

    const signUp = async (username: string) => {
      await call("", "POST", "/auth/register", { username, displayName: username, password: "correct-horse-battery" });
      const login = await call("", "POST", "/auth/login", { username, password: "correct-horse-battery" });
      const token = login.json.token as string;
      const device = await call(token, "POST", "/devices", { deviceName: username, installationId: `${username}-1` });
      return { token, deviceId: device.json.device.id as string };
    };

    const key = await call("", "GET", "/push/public-key");
    assert.equal(key.json.publicKey, VAPID_PUBLIC_KEY, "a configured server must expose its VAPID public key");

    const sender = await signUp("pusher");
    const receiver = await signUp("pushee");
    await call(sender.token, "POST", "/friends/requests", { username: "pushee" });
    await call(receiver.token, "POST", "/friends/requests/pusher/accept");

    // The recipient device must have a published bundle to be a legal target.
    const store = new SignalProtocolStore(new MapBackend());
    const receiverSignal = new SignalService(store, {
      uploadBundle: (deviceId: string, bundle: unknown) =>
        call(receiver.token, "PUT", `/devices/${deviceId}/keys`, bundle).then((r) => r.json),
      topUpOneTimePreKeys: (deviceId: string, oneTimePreKeys: unknown) =>
        call(receiver.token, "POST", `/devices/${deviceId}/keys/one-time`, { oneTimePreKeys }).then((r) => r.json),
      claimPrekeyBundle: (username: string, deviceId: string) =>
        call(sender.token, "GET", `/users/${username}/devices/${deviceId}/prekey-bundle`).then((r) => r.json),
    } as any);
    await receiverSignal.rememberLocalDeviceId(receiver.deviceId);
    await receiverSignal.ensurePublishedBundle(receiver.deviceId, false, 0);

    await call(receiver.token, "PUT", `/devices/${receiver.deviceId}/push-subscription`, {
      endpoint: `https://127.0.0.1:${pushServicePort}/push/pushee`,
      keys: { p256dh: SUBSCRIPTION_P256DH, auth: SUBSCRIPTION_AUTH },
    });

    const send = (body: string) =>
      call(sender.token, "POST", "/messages", {
        senderDeviceId: sender.deviceId,
        messages: [{ recipientDeviceId: receiver.deviceId, messageType: 3, body }],
      });

    // --- Offline device: a push must be attempted.
    await send("b2ZmbGluZQ==");
    const deadline = Date.now() + 10000;

    while (connectionAttempts === 0 && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }

    assert.ok(connectionAttempts > 0, "a device with no live connection must be pushed");
    const afterOffline = connectionAttempts;

    // --- Connected device: the open stream delivers it, so no push.
    const streamAbort = new AbortController();
    const stream = await fetch(`${base}/devices/${receiver.deviceId}/events`, {
      headers: { Authorization: `Bearer ${receiver.token}` },
      signal: streamAbort.signal,
    });
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    await reader.read(); // the padding/connected preamble means the server has registered us

    try {
      await send("b25saW5l");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
      assert.equal(
        connectionAttempts,
        afterOffline,
        "a device with an open stream must not also be pushed (that would double-notify)"
      );
    } finally {
      streamAbort.abort();
      await reader.cancel().catch(() => {});
    }

    // --- Muted conversation: offline, but silenced at the source.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    const beforeMute = connectionAttempts;
    await call(receiver.token, "PUT", "/mutes/pusher", {});
    await send("bXV0ZWQ=");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
    assert.equal(connectionAttempts, beforeMute, "a muted conversation must not push at all");

    // --- Unmuted again: pushes resume.
    await call(receiver.token, "DELETE", "/mutes/pusher");
    await send("dW5tdXRlZA==");
    const resumeDeadline = Date.now() + 10000;

    while (connectionAttempts === beforeMute && Date.now() < resumeDeadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }

    assert.ok(connectionAttempts > beforeMute, "unmuting must restore pushes");

    // --- Global do-not-disturb silences every conversation.
    const beforeDnd = connectionAttempts;
    await call(receiver.token, "PUT", "/dnd", {});
    await send("ZG5k");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
    assert.equal(connectionAttempts, beforeDnd, "do-not-disturb must suppress pushes");
  } finally {
    pushProcess.kill("SIGTERM");
    await new Promise<void>((resolvePromise) => pushService.close(() => resolvePromise()));
    rmSync(pushDataDir, { recursive: true, force: true });
  }
});

test("devices can be renamed and removed by their owner", async () => {
  const nina = await createActor("nina");
  const extra = await nina.api.request("POST", "/devices", {
    deviceName: "Chrome on Android",
    installationId: "nina-phone",
  });
  const extraId = extra.device.id as string;

  const renamed = await nina.api.request("PATCH", `/devices/${extraId}`, { deviceName: "Nina's phone" });
  assert.equal(renamed.device.deviceName, "Nina's phone");

  // Publishing keys so removal has something to purge.
  const before = await nina.api.request("GET", "/devices/mine");
  assert.equal((before.devices as unknown[]).length, 2);

  await nina.api.request("DELETE", `/devices/${extraId}`);
  const after = await nina.api.request("GET", "/devices/mine");
  assert.deepEqual(
    (after.devices as Array<{ id: string }>).map((device) => device.id),
    [nina.deviceId],
    "removed device must disappear from the owner's list"
  );

  // A removed device is gone for senders too, and its own calls 404.
  const visible = await nina.api.request("GET", "/users/nina/devices");
  assert.ok(!(visible.devices as Array<{ id: string }>).some((device) => device.id === extraId));
  await assert.rejects(() => nina.api.request("PATCH", `/devices/${extraId}`, { deviceName: "zombie" }), /DEVICE_NOT_FOUND/);
  await assert.rejects(() => nina.api.request("DELETE", `/devices/${extraId}`), /DEVICE_NOT_FOUND/);
});

test("one account cannot rename or remove another account's device", async () => {
  const owner = await createActor("owner_acct");
  const intruder = await createActor("intruder_acct");

  await assert.rejects(
    () => intruder.api.request("PATCH", `/devices/${owner.deviceId}`, { deviceName: "hijacked" }),
    /DEVICE_NOT_FOUND/
  );
  await assert.rejects(() => intruder.api.request("DELETE", `/devices/${owner.deviceId}`), /DEVICE_NOT_FOUND/);

  const still = await owner.api.request("GET", "/devices/mine");
  assert.equal((still.devices as unknown[]).length, 1, "owner's device must survive");
});

test("device cap rejects new registrations with the roster instead of evicting", async () => {
  const sam = await createActor("sam");

  // Fill the account to the cap (createActor already registered one).
  for (let i = 0; i < 4; i += 1) {
    await sam.api.request("POST", "/devices", { deviceName: `extra-${i}`, installationId: `extra-install-${i}` });
  }

  // The 6th is refused — nothing is silently signed out — and the error
  // carries the device roster so a client can ask the user to choose.
  let limitError: unknown;

  try {
    await sam.api.request("POST", "/devices", { deviceName: "one-too-many", installationId: "overflow-install" });
  } catch (error) {
    limitError = error;
  }

  assert.ok(limitError, "over-cap registration must be rejected");
  const details = (limitError as { code: string; status: number; details: { devices?: Array<{ id: string; deviceName: string }> } });
  assert.equal(details.code, "DEVICE_LIMIT_REACHED");
  assert.equal(details.status, 409);
  assert.equal(details.details.devices?.length, 5, "the rejection must list the existing devices");
  assert.ok(details.details.devices!.every((device) => device.deviceName !== "one-too-many"));

  // Existing devices are untouched by the failed attempt.
  const before = await sam.api.request("GET", "/users/sam/devices");
  assert.equal((before.devices as unknown[]).length, 5);

  // Removing one (what the client's picker does) lets the registration in.
  const victim = details.details.devices!.find((device) => device.deviceName === "extra-0")!;
  await sam.api.request("DELETE", `/devices/${victim.id}`);
  const registered = await sam.api.request("POST", "/devices", { deviceName: "one-too-many", installationId: "overflow-install" });
  assert.equal((registered.device as { deviceName: string }).deviceName, "one-too-many");

  // Same-installation re-login at the cap is NOT a new device: no rejection.
  const relogin = await sam.api.request("POST", "/devices", { deviceName: "one-too-many", installationId: "overflow-install" });
  assert.equal((relogin.device as { id: string }).id, (registered.device as { id: string }).id);
});

test("a session bootstrapped without a one-time prekey still works", async () => {
  const erin = await createActor("erin");
  const frank = await createActor("frank");
  await befriend(erin, frank);

  // Drain frank's one-time prekey pool.
  let remaining = Number.POSITIVE_INFINITY;

  while (remaining > 0) {
    const claim = await erin.api.signalAdapter.claimPrekeyBundle(frank.username, frank.deviceId);
    remaining = claim.bundle.remainingOneTimePreKeys as number;
  }

  const exhausted = await erin.api.signalAdapter.claimPrekeyBundle(frank.username, frank.deviceId);
  assert.equal(exhausted.bundle.preKey, null, "exhausted pool should degrade to a bundle without a one-time prekey");

  // X3DH still succeeds on signed prekey alone.
  await deliver(erin, frank, "no otpk, still encrypted");
  const inbox = await receiveAll(frank, 0);
  assert.deepEqual(inbox.texts, ["no otpk, still encrypted"]);
});

test("call tokens follow the messaging consent rules", async () => {
  // The main test server has no LIVEKIT_* env: calls report disabled there.
  const casey = await createActor("casey");
  const disabled = await fetch(`${API_BASE}/calls/config`, {
    headers: { Authorization: `Bearer ${casey.token}` },
  });
  assert.equal(((await disabled.json()) as { enabled: boolean }).enabled, false);

  // Dedicated server with calls configured.
  const callsPort = API_PORT + 2;
  const callsDataDir = mkdtempSync(join(tmpdir(), "venpoint-e2e-calls-"));
  const callsProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", join(import.meta.dirname, "..", "apps", "api", "src", "index.ts")],
    {
      env: {
        ...process.env,
        API_PORT: String(callsPort),
        DATABASE_PATH: join(callsDataDir, "api.sqlite"),
        JWT_SECRET: "e2e-calls-secret",
        LIVEKIT_API_KEY: "e2e-lk-key",
        LIVEKIT_API_SECRET: "e2e-lk-secret",
        LIVEKIT_WS_URL: "ws://127.0.0.1:7880",
      },
      stdio: ["ignore", "inherit", "inherit"],
    }
  );

  try {
    const base = `http://127.0.0.1:${callsPort}`;
    const started = Date.now();

    while (Date.now() - started < 15000) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {
        // not up yet
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }

    const signup = async (username: string): Promise<string> => {
      await fetch(`${base}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, displayName: username, password: "correct-horse-battery" }),
      });
      const login = await fetch(`${base}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: "correct-horse-battery" }),
      });
      return ((await login.json()) as { token: string }).token;
    };

    const call = async (token: string, method: string, path: string, body?: Json) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };

    const rita = await signup("rita");
    const sven = await signup("sven");
    const troy = await signup("troy");

    // Config reports enabled.
    assert.equal((await call(rita, "GET", "/calls/config")).body.enabled, true);

    // No SFU is actually running here: live-call presence degrades to empty
    // rather than erroring.
    assert.deepEqual((await call(rita, "GET", "/calls/active")).body.calls, []);

    // Strangers cannot call; unknown users get the same answer (no enumeration).
    assert.equal((await call(rita, "POST", "/calls/token", { conversation: "sven" })).status, 403);
    assert.equal((await call(rita, "POST", "/calls/token", { conversation: "ghost_nobody" })).status, 403);

    // Friends can, and both directions land in the same room.
    await call(rita, "POST", "/friends/requests", { username: "sven" });
    await call(sven, "POST", "/friends/requests/rita/accept");
    const fromRita = await call(rita, "POST", "/calls/token", { conversation: "sven" });
    const fromSven = await call(sven, "POST", "/calls/token", { conversation: "rita" });
    assert.equal(fromRita.status, 200);
    assert.equal(fromRita.body.room, fromSven.body.room);
    assert.equal(fromRita.body.wsUrl, "ws://127.0.0.1:7880");

    // Token carries a grant for exactly that room, signed with the API secret.
    const claims = JSON.parse(Buffer.from((fromRita.body.token as string).split(".")[1], "base64url").toString());
    assert.equal(claims.iss, "e2e-lk-key");
    assert.equal(claims.sub, "rita");
    assert.equal(claims.video.room, fromRita.body.room);

    // Group rooms: members only.
    const group = await call(rita, "POST", "/groups", { name: "call crew", members: ["sven"] });
    const groupId = group.body.group.id as string;
    const member = await call(sven, "POST", "/calls/token", { conversation: `group:${groupId}` });
    assert.equal(member.status, 200);
    assert.equal(member.body.room, `group:${groupId}`);
    assert.equal((await call(troy, "POST", "/calls/token", { conversation: `group:${groupId}` })).status, 403);
  } finally {
    callsProcess.kill("SIGTERM");
    rmSync(callsDataDir, { recursive: true, force: true });
  }
});

test("group identity: any member renames and re-pictures; outsiders get 404", async () => {
  const ursula = await createActor("ursula");
  const vic = await createActor("vic");
  const wren = await createActor("wren");
  await befriend(ursula, vic);

  const created = await ursula.api.request("POST", "/groups", { name: "art club", members: ["vic"] });
  const groupId = (created.group as { id: string }).id;

  // The creator is exposed by username so clients can badge the leader.
  assert.equal((created.group as { creatorUsername: string }).creatorUsername, "ursula");

  // A member who is NOT the creator can rename...
  const renamed = await vic.api.request("PUT", `/groups/${groupId}/name`, { name: "sketch club" });
  assert.equal((renamed.group as { name: string }).name, "sketch club");
  const ursulaView = await ursula.api.request("GET", "/groups");
  assert.equal(
    (ursulaView.groups as Array<{ id: string; name: string }>).find((group) => group.id === groupId)?.name,
    "sketch club"
  );

  // ...and set the picture.
  const pictureBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const upload = await fetch(`${API_BASE}/groups/${groupId}/avatar`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${vic.token}`, "Content-Type": "image/png" },
    body: pictureBytes,
  });
  assert.equal(upload.status, 200);

  const fetched = await fetch(`${API_BASE}/groups/${groupId}/avatar`, {
    headers: { Authorization: `Bearer ${ursula.token}` },
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await fetched.arrayBuffer()), pictureBytes);

  // Outsiders get the same 404 as a nonexistent group — no membership oracle.
  const outsiderRename = await fetch(`${API_BASE}/groups/${groupId}/name`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${wren.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "hijacked" }),
  });
  assert.equal(outsiderRename.status, 404);
  const outsiderAvatar = await fetch(`${API_BASE}/groups/${groupId}/avatar`, {
    headers: { Authorization: `Bearer ${wren.token}` },
  });
  assert.equal(outsiderAvatar.status, 404);

  // Shared wallpaper: any member sets it, every member reads it and its
  // options; options are clamped; outsiders get 404 on every verb.
  type WallpaperView = { id: string; wallpaper: { updatedAt: string; options: Record<string, unknown> } | null };
  const wallpaperOf = async (actor: typeof vic) =>
    ((await actor.api.request("GET", "/groups")).groups as WallpaperView[]).find((group) => group.id === groupId)?.wallpaper;
  assert.equal(await wallpaperOf(ursula), null);
  const optionsEarly = await fetch(`${API_BASE}/groups/${groupId}/wallpaper/options`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${vic.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ dim: 10 }),
  });
  assert.equal(optionsEarly.status, 404);
  const mislabelled = await fetch(`${API_BASE}/groups/${groupId}/wallpaper`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${vic.token}`, "Content-Type": "image/png" },
    body: new TextEncoder().encode("<html><script>alert(1)</script>"),
  });
  assert.equal(mislabelled.status, 400);
  const wallpaperUpload = await fetch(`${API_BASE}/groups/${groupId}/wallpaper`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${vic.token}`, "Content-Type": "image/png" },
    body: pictureBytes,
  });
  assert.equal(wallpaperUpload.status, 200);
  // Animated wallpapers (GIF) are accepted as they are.
  const gifWallpaper = await fetch(`${API_BASE}/groups/${groupId}/wallpaper`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${vic.token}`, "Content-Type": "image/gif" },
    body: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]),
  });
  assert.equal(gifWallpaper.status, 200);
  const backToPng = await fetch(`${API_BASE}/groups/${groupId}/wallpaper`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${vic.token}`, "Content-Type": "image/png" },
    body: pictureBytes,
  });
  assert.equal(backToPng.status, 200);
  await vic.api.request("PUT", `/groups/${groupId}/wallpaper/options`, { dim: 500, fade: 35, blur: -3, fit: "url(evil)" });
  assert.deepEqual((await wallpaperOf(ursula))?.options, { dim: 90, fade: 35, blur: 0, fit: "cover" });
  const wallpaperRead = await fetch(`${API_BASE}/groups/${groupId}/wallpaper`, {
    headers: { Authorization: `Bearer ${ursula.token}` },
  });
  assert.equal(wallpaperRead.status, 200);
  assert.deepEqual(new Uint8Array(await wallpaperRead.arrayBuffer()), pictureBytes);
  const wallpaperTag = wallpaperRead.headers.get("etag");
  assert.ok(wallpaperTag);
  const wallpaperAgain = await fetch(`${API_BASE}/groups/${groupId}/wallpaper`, {
    headers: { Authorization: `Bearer ${ursula.token}`, "If-None-Match": wallpaperTag! },
  });
  assert.equal(wallpaperAgain.status, 304, "an unchanged wallpaper is revalidated, not re-sent");

  for (const [method, path, body] of [
    ["GET", "wallpaper", undefined],
    ["PUT", "wallpaper", pictureBytes],
    ["PUT", "wallpaper/options", JSON.stringify({ dim: 0 })],
    ["DELETE", "wallpaper", undefined],
  ] as const) {
    const outsider = await fetch(`${API_BASE}/groups/${groupId}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${wren.token}`, "Content-Type": typeof body === "string" ? "application/json" : "image/png" },
      body,
    });
    assert.equal(outsider.status, 404, `outsider ${method} ${path}`);
  }

  await ursula.api.request("DELETE", `/groups/${groupId}/wallpaper`);
  assert.equal(await wallpaperOf(vic), null);

  // Shared nameplate: same rules — any member sets/moves/removes it, every
  // member sees the version and anchor, outsiders get 404.
  type NameplateView = { id: string; nameplate: { updatedAt: string; position: [number, number] } | null };
  const nameplateOf = async (actor: typeof vic) =>
    ((await actor.api.request("GET", "/groups")).groups as NameplateView[]).find((group) => group.id === groupId)?.nameplate;
  assert.equal(await nameplateOf(ursula), null);
  const plateUpload = await fetch(`${API_BASE}/groups/${groupId}/nameplate`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${vic.token}`, "Content-Type": "image/png" },
    body: pictureBytes,
  });
  assert.equal(plateUpload.status, 200);
  assert.deepEqual((await nameplateOf(ursula))?.position, [50, 50]);
  await ursula.api.request("PUT", `/groups/${groupId}/nameplate/position`, { x: 20, y: 140 });
  assert.deepEqual((await nameplateOf(vic))?.position, [20, 100]);
  const plateRead = await fetch(`${API_BASE}/groups/${groupId}/nameplate`, { headers: { Authorization: `Bearer ${ursula.token}` } });
  assert.deepEqual(new Uint8Array(await plateRead.arrayBuffer()), pictureBytes);
  const plateAgain = await fetch(`${API_BASE}/groups/${groupId}/nameplate`, {
    headers: { Authorization: `Bearer ${ursula.token}`, "If-None-Match": plateRead.headers.get("etag")! },
  });
  assert.equal(plateAgain.status, 304);

  for (const [method, path, body] of [
    ["GET", "nameplate", undefined],
    ["PUT", "nameplate", pictureBytes],
    ["PUT", "nameplate/position", JSON.stringify({ x: 1, y: 1 })],
    ["DELETE", "nameplate", undefined],
  ] as const) {
    const outsider = await fetch(`${API_BASE}/groups/${groupId}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${wren.token}`, "Content-Type": typeof body === "string" ? "application/json" : "image/png" },
      body,
    });
    assert.equal(outsider.status, 404, `outsider ${method} ${path}`);
  }

  await vic.api.request("DELETE", `/groups/${groupId}/nameplate`);
  assert.equal(await nameplateOf(ursula), null);
});

test("presence: online means a live event stream, visible to friends only", async () => {
  const xandra = await createActor("xandra");
  const yusuf = await createActor("yusuf");
  const zed = await createActor("zed");
  await befriend(xandra, yusuf);

  // Nobody is connected yet: everyone reads as offline.
  const before = await xandra.api.request("GET", "/presence");
  assert.deepEqual(before.online, []);

  // Yusuf opens a real event stream (what the browser keeps open).
  const controller = new AbortController();
  const stream = await fetch(`${API_BASE}/devices/${yusuf.deviceId}/events`, {
    headers: { Authorization: `Bearer ${yusuf.token}` },
    signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));

  try {
    // The friend sees yusuf online...
    const during = await xandra.api.request("GET", "/presence");
    assert.deepEqual(during.online, ["yusuf"]);

    // ...but a stranger sees nothing at all.
    const strangerView = await zed.api.request("GET", "/presence");
    assert.deepEqual(strangerView.online, []);

    // Appear offline hides yusuf even while his stream stays connected,
    // round-trips through the profile, and only booleans are accepted.
    await yusuf.api.request("PUT", "/users/me/appear-offline", { enabled: true });
    const hidden = await xandra.api.request("GET", "/presence");
    assert.deepEqual(hidden.online, []);
    const profile = await yusuf.api.request("GET", "/me/profile");
    assert.equal(profile.appearOffline, true);
    const badValue = await fetch(`${API_BASE}/users/me/appear-offline`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${yusuf.token}` },
      body: JSON.stringify({ enabled: "yes" }),
    });
    assert.equal(badValue.status, 400);

    // Switching it back off restores live presence immediately.
    await yusuf.api.request("PUT", "/users/me/appear-offline", { enabled: false });
    const visibleAgain = await xandra.api.request("GET", "/presence");
    assert.deepEqual(visibleAgain.online, ["yusuf"]);
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
  }

  await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  const after = await xandra.api.request("GET", "/presence");
  assert.deepEqual(after.online, []);
});

// Cross-account boundaries the other tests don't pin down directly: a
// forged or altered session token buys nothing, and one account's emotes,
// game storage and friendships are unreachable from another.
test("session tokens are tamper-proof and foreign resources stay out of reach", async () => {
  const ana = await createActor("ana_bound");
  const bo = await createActor("bo_bound");
  const auth = (token: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, ...extra });
  const status = async (token: string, method: string, path: string, body?: unknown) =>
    (
      await fetch(`${API_BASE}${path}`, {
        method,
        headers: auth(token, body !== undefined ? { "Content-Type": "application/json" } : {}),
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    ).status;

  // Token tampering: a rewritten subject, an unsigned "alg: none" token, and
  // a clipped signature are all refused; the untouched token still works.
  const [header, payload, signature] = ana.token.split(".");
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  assert.equal(await status(`${header}.${b64({ ...claims, sub: bo.username, username: bo.username })}.${signature}`, "GET", "/me/profile"), 401);
  assert.equal(await status(`${b64({ alg: "none", typ: "JWT" })}.${payload}.`, "GET", "/me/profile"), 401);
  assert.equal(await status(`${header}.${payload}.${signature.slice(0, -4)}`, "GET", "/me/profile"), 401);
  assert.equal(await status(ana.token, "GET", "/me/profile"), 200);

  // Emotes: another account cannot rename or delete yours, even knowing the id.
  const created = await fetch(`${API_BASE}/me/emotes?name=mine`, {
    method: "POST",
    headers: auth(ana.token, { "Content-Type": "image/png" }),
    body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 9, 9, 9]),
  });
  const { emoteId } = (await created.json()) as { emoteId: string };
  assert.equal(await status(bo.token, "PATCH", `/me/emotes/${emoteId}`, { name: "stolen" }), 404);
  assert.equal(await status(bo.token, "DELETE", `/me/emotes/${emoteId}`), 404);
  const stillMine = await ana.api.request("GET", "/me/emotes");
  assert.deepEqual((stillMine.emotes as Array<{ name: string }>).map((e) => e.name), ["mine"]);

  // Game storage: namespaced per account — same key, separate values.
  await ana.api.request("PUT", "/games/mtg/storage/decks", { value: "ana's decks" });
  assert.equal(await status(bo.token, "GET", "/games/mtg/storage/decks"), 404);
  await bo.api.request("PUT", "/games/mtg/storage/decks", { value: "bo's decks" });
  assert.equal((await ana.api.request("GET", "/games/mtg/storage/decks")).value, "ana's decks");

  // Blobs are end-to-end encrypted ciphertext under an unguessable id: any
  // signed-in user holding the id can fetch the bytes (only the intended
  // recipient holds the key), and a made-up id is simply not found.
  const upload = await fetch(`${API_BASE}/blobs`, {
    method: "POST",
    headers: auth(ana.token, { "Content-Type": "application/octet-stream" }),
    body: new Uint8Array([1, 2, 3, 4]),
  });
  const { blobId } = (await upload.json()) as { blobId: string };
  assert.equal(await status(bo.token, "GET", `/blobs/${blobId}`), 200);
  assert.equal(await status(bo.token, "GET", "/blobs/not-a-real-blob-id"), 404);

  // Friendship cannot be conjured by "accepting" a request nobody sent.
  assert.ok((await status(bo.token, "POST", `/friends/requests/${ana.username}/accept`)) >= 400);
  const friendsOfBo = await bo.api.request("GET", "/friends");
  assert.equal((friendsOfBo.friends as Array<{ username: string }>).some((f) => f.username === ana.username), false);

  await ana.api.request("DELETE", `/me/emotes/${emoteId}`);
});
