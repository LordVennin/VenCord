import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDatabase } from "../db.ts";
import { RatchetSessionRepository } from "./ratchetSession.ts";

test("persists ratchet session state per device pair and records delivery ordering metadata", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-ratchet-session-"));
  const dbPath = join(tempDir, "api.sqlite");
  const db = createDatabase(dbPath);

  db.exec(`
    INSERT INTO users (id, username, display_name, password_hash, created_at)
    VALUES ('u1', 'user1', 'User One', 'hash', '2024-01-01T00:00:00.000Z');
  `);

  db.exec(`
    INSERT INTO devices (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
    VALUES
      ('d1', 'u1', 'inst-1', 'Laptop', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL),
      ('d2', 'u1', 'inst-2', 'Phone', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL),
      ('d3', 'u1', 'inst-3', 'Tablet', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL);
  `);

  const repository = new RatchetSessionRepository(db);

  repository.upsertSession({
    userId: "u1",
    deviceId: "d1",
    peerDeviceId: "d2",
    baseKeySessionRef: "session-1",
    activeKeySessionRef: "session-1:epoch:0",
    keyEpoch: 0,
    sendCounter: 2,
    receiveCounter: 1,
    sendChainKey: Buffer.from("send-chain").toString("base64"),
    receiveChainKey: Buffer.from("recv-chain").toString("base64"),
    skippedMessageKeys: JSON.stringify({ 3: Buffer.from("k3").toString("base64") }),
    lastRotationAt: "2026-01-01T00:00:00.000Z",
    rotationIntervalMessages: 50,
    rotationIntervalMs: 3600000,
  });

  const saved = repository.findByDevicePair("d1", "d2");
  assert.ok(saved);
  assert.equal(saved?.sendCounter, 2);

  repository.recordDeliveryMetadata({
    conversationId: "c1",
    messageId: "m1",
    senderDeviceId: "d1",
    receiverDeviceId: "d2",
    keySessionRef: "session-1:epoch:0",
    keyEpoch: 0,
    messageCounter: 1,
    receiveCounterHint: 0,
  });

  repository.recordDeliveryMetadata({
    conversationId: "c1",
    messageId: "m2",
    senderDeviceId: "d1",
    receiverDeviceId: "d2",
    keySessionRef: "session-1:epoch:0",
    keyEpoch: 0,
    messageCounter: 2,
    receiveCounterHint: 0,
  });

  const pending = repository.listPendingDeliveryMetadata({
    receiverDeviceId: "d2",
    senderDeviceId: "d1",
    afterMessageCounter: 1,
  });

  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.messageId, "m2");

  assert.equal(
    repository.hasMessageIdReplay({
      conversationId: "c1",
      keySessionRef: "session-1:epoch:0",
      receiverDeviceId: "d2",
      messageId: "m2",
    }),
    true,
  );

  assert.equal(
    repository.isMessageCounterReplay({
      receiverDeviceId: "d2",
      senderDeviceId: "d1",
      keySessionRef: "session-1:epoch:0",
      messageCounter: 2,
    }),
    true,
  );

  repository.storeEncryptedEnvelope({
    conversationId: "c1",
    messageId: "m2",
    senderDeviceId: "d1",
    receiverDeviceId: "d2",
    keySessionRef: "session-1:epoch:0",
    keyEpoch: 0,
    messageCounter: 2,
    receiveCounterHint: 1,
    envelopeVersion: "v1",
    algorithmVersion: "aead-aes-256-gcm-v1",
    nonce: "bm9uY2U=",
    ciphertext: "Y2lwaGVydGV4dA==",
    authTag: "YXV0aA==",
    aadJson: '{"conversationId":"c1"}',
    ratchetJson: '{"messageCounter":2}',
  });

  repository.storeEncryptedEnvelope({
    conversationId: "c1",
    messageId: "m2",
    senderDeviceId: "d1",
    receiverDeviceId: "d3",
    keySessionRef: "session-2:epoch:0",
    keyEpoch: 0,
    messageCounter: 1,
    receiveCounterHint: 0,
    envelopeVersion: "v1",
    algorithmVersion: "aead-aes-256-gcm-v1",
    nonce: "bm9uY2UtMg==",
    ciphertext: "Y2lwaGVydGV4dC0y",
    authTag: "YXV0aC0y",
    aadJson: '{"conversationId":"c1"}',
    ratchetJson: '{"messageCounter":1}',
  });

  const fanOutForD2 = repository.listEncryptedEnvelopesForReceiver({
    receiverDeviceId: "d2",
  });

  assert.equal(fanOutForD2.length, 1);
  assert.equal(fanOutForD2[0]?.ciphertext, "Y2lwaGVydGV4dA==");

  const fanOutForD3 = repository.listEncryptedEnvelopesForReceiver({
    receiverDeviceId: "d3",
  });

  assert.equal(fanOutForD3.length, 1);
  assert.equal(fanOutForD3[0]?.keySessionRef, "session-2:epoch:0");

  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test("listEncryptedEnvelopesForReceiver filters by optional sender and conversation", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-ratchet-session-list-envelopes-"));
  const dbPath = join(tempDir, "api.sqlite");
  const db = createDatabase(dbPath);

  db.exec(`
    INSERT INTO users (id, username, display_name, password_hash, created_at)
    VALUES ('u1', 'user1', 'User One', 'hash', '2024-01-01T00:00:00.000Z');
  `);

  db.exec(`
    INSERT INTO devices (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
    VALUES
      ('d1', 'u1', 'inst-1', 'Laptop', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL),
      ('d2', 'u1', 'inst-2', 'Phone', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL),
      ('d3', 'u1', 'inst-3', 'Tablet', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL);
  `);

  const repository = new RatchetSessionRepository(db);

  repository.storeEncryptedEnvelope({
    conversationId: "c1",
    messageId: "m1",
    senderDeviceId: "d1",
    receiverDeviceId: "d2",
    keySessionRef: "session-1:epoch:0",
    keyEpoch: 0,
    messageCounter: 1,
    receiveCounterHint: 0,
    envelopeVersion: "v1",
    algorithmVersion: "aead-aes-256-gcm-v1",
    nonce: "nonce-1",
    ciphertext: "cipher-1",
    authTag: "tag-1",
    aadJson: '{"conversationId":"c1"}',
    ratchetJson: null,
  });

  repository.storeEncryptedEnvelope({
    conversationId: "c2",
    messageId: "m2",
    senderDeviceId: "d1",
    receiverDeviceId: "d2",
    keySessionRef: "session-1:epoch:1",
    keyEpoch: 1,
    messageCounter: 2,
    receiveCounterHint: 1,
    envelopeVersion: "v1",
    algorithmVersion: "aead-aes-256-gcm-v1",
    nonce: "nonce-2",
    ciphertext: "cipher-2",
    authTag: "tag-2",
    aadJson: '{"conversationId":"c2"}',
    ratchetJson: null,
  });

  repository.storeEncryptedEnvelope({
    conversationId: "c1",
    messageId: "m3",
    senderDeviceId: "d3",
    receiverDeviceId: "d2",
    keySessionRef: "session-2:epoch:0",
    keyEpoch: 0,
    messageCounter: 1,
    receiveCounterHint: 0,
    envelopeVersion: "v1",
    algorithmVersion: "aead-aes-256-gcm-v1",
    nonce: "nonce-3",
    ciphertext: "cipher-3",
    authTag: "tag-3",
    aadJson: '{"conversationId":"c1"}',
    ratchetJson: null,
  });

  const filtered = repository.listEncryptedEnvelopesForReceiver({
    receiverDeviceId: "d2",
    senderDeviceId: "d1",
    conversationId: "c1",
  });

  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.messageId, "m1");

  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test("listEncryptedEnvelopesForReceiver supports cursor and limit with stable ordering", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-ratchet-session-cursor-list-"));
  const dbPath = join(tempDir, "api.sqlite");
  const db = createDatabase(dbPath);

  db.exec(`
    INSERT INTO users (id, username, display_name, password_hash, created_at)
    VALUES ('u1', 'user1', 'User One', 'hash', '2024-01-01T00:00:00.000Z');
  `);

  db.exec(`
    INSERT INTO devices (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
    VALUES
      ('d1', 'u1', 'inst-1', 'Laptop', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL),
      ('d2', 'u1', 'inst-2', 'Phone', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL);
  `);

  const repository = new RatchetSessionRepository(db);

  repository.storeEncryptedEnvelope({
    conversationId: "c1",
    messageId: "m1",
    senderDeviceId: "d1",
    receiverDeviceId: "d2",
    keySessionRef: "session-1:epoch:0",
    keyEpoch: 0,
    messageCounter: 1,
    receiveCounterHint: 0,
    envelopeVersion: "v1",
    algorithmVersion: "aead-aes-256-gcm-v1",
    nonce: "nonce-1",
    ciphertext: "cipher-1",
    authTag: "tag-1",
    aadJson: '{"conversationId":"c1"}',
    ratchetJson: null,
  });

  repository.storeEncryptedEnvelope({
    conversationId: "c1",
    messageId: "m2",
    senderDeviceId: "d1",
    receiverDeviceId: "d2",
    keySessionRef: "session-1:epoch:0",
    keyEpoch: 0,
    messageCounter: 2,
    receiveCounterHint: 1,
    envelopeVersion: "v1",
    algorithmVersion: "aead-aes-256-gcm-v1",
    nonce: "nonce-2",
    ciphertext: "cipher-2",
    authTag: "tag-2",
    aadJson: '{"conversationId":"c1"}',
    ratchetJson: null,
  });

  const nextPage = repository.listEncryptedEnvelopesForReceiver({
    receiverDeviceId: "d2",
    senderDeviceId: "d1",
    conversationId: "c1",
    afterMessageId: "m1",
    limit: 1,
  });

  assert.equal(nextPage.length, 1);
  assert.equal(nextPage[0]?.messageId, "m2");

  const cursorMiss = repository.listEncryptedEnvelopesForReceiver({
    receiverDeviceId: "d2",
    senderDeviceId: "d1",
    conversationId: "c1",
    afterMessageId: "missing",
    limit: 1,
  });

  assert.equal(cursorMiss.length, 0);

  const recent = repository.listRecentEncryptedEnvelopesForReceiver({
    receiverDeviceId: "d2",
    senderDeviceId: "d1",
    conversationId: "c1",
    limit: 1,
  });

  assert.equal(recent.length, 1);
  assert.equal(recent[0]?.messageId, "m2");

  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});
