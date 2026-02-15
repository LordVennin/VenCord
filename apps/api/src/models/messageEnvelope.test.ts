import { strict as assert } from "node:assert";
import test from "node:test";

import {
  AES_GCM_ALGORITHM_VERSION,
  CHACHA20_POLY1305_ALGORITHM_VERSION,
  MessageEnvelopeValidationError,
  decryptMessageEnvelope,
  deriveSessionKey,
  encryptMessageEnvelope,
  verifyEnvelopeBeforePersistence,
} from "./messageEnvelope.ts";

const rootSecret = Buffer.from("f34f2a7f4d4cebc15369b117fa2a7060f4ec29f8fef36ddd587f26dc2ca7cb95", "hex");
const keySessionRef = "session-2026-02-15";
const sessionKey = deriveSessionKey(rootSecret, keySessionRef);

const immutableMetadata = {
  conversationId: "conversation-1",
  senderId: "user-1",
  messageId: "msg-1",
  timestampBucket: "2026-02-15T16:00Z",
};

test("encrypts/decrypts envelope with AES-GCM and validates immutable metadata via AAD", () => {
  const envelope = encryptMessageEnvelope("hello secure world", {
    algorithmVersion: AES_GCM_ALGORITHM_VERSION,
    senderDeviceId: "device-1",
    keySessionRef,
    aad: immutableMetadata,
    sessionKey,
  });

  const plaintext = decryptMessageEnvelope(envelope, {
    expectedConversationId: immutableMetadata.conversationId,
    expectedSenderId: immutableMetadata.senderId,
    expectedMessageId: immutableMetadata.messageId,
    expectedTimestampBucket: immutableMetadata.timestampBucket,
    expectedSenderDeviceId: "device-1",
    expectedKeySessionRef: keySessionRef,
    sessionKey,
  });

  assert.equal(plaintext, "hello secure world");
});

test("supports ChaCha20-Poly1305 envelopes", () => {
  const envelope = encryptMessageEnvelope("chacha message", {
    algorithmVersion: CHACHA20_POLY1305_ALGORITHM_VERSION,
    senderDeviceId: "device-2",
    keySessionRef,
    aad: {
      ...immutableMetadata,
      messageId: "msg-2",
    },
    sessionKey,
  });

  const plaintext = decryptMessageEnvelope(envelope, {
    expectedConversationId: immutableMetadata.conversationId,
    expectedSenderId: immutableMetadata.senderId,
    expectedMessageId: "msg-2",
    expectedTimestampBucket: immutableMetadata.timestampBucket,
    expectedSenderDeviceId: "device-2",
    expectedKeySessionRef: keySessionRef,
    sessionKey,
  });

  assert.equal(plaintext, "chacha message");
});

test("rejects message if auth tag is tampered before persistence", () => {
  const envelope = encryptMessageEnvelope("tamper check", {
    algorithmVersion: AES_GCM_ALGORITHM_VERSION,
    senderDeviceId: "device-1",
    keySessionRef,
    aad: {
      ...immutableMetadata,
      messageId: "msg-3",
    },
    sessionKey,
  });

  const tampered = {
    ...envelope,
    authTag: Buffer.from("00".repeat(16), "hex").toString("base64"),
  };

  assert.throws(
    () =>
      verifyEnvelopeBeforePersistence(tampered, {
        expectedConversationId: immutableMetadata.conversationId,
        expectedSenderId: immutableMetadata.senderId,
        expectedMessageId: "msg-3",
        expectedTimestampBucket: immutableMetadata.timestampBucket,
        expectedSenderDeviceId: "device-1",
        expectedKeySessionRef: keySessionRef,
        sessionKey,
      }),
    (error: unknown) => error instanceof MessageEnvelopeValidationError && error.message.includes("invalid authentication tag"),
  );
});

test("rejects malformed envelope before persistence", () => {
  assert.throws(
    () =>
      decryptMessageEnvelope(
        {
          envelopeVersion: "v1",
          algorithmVersion: AES_GCM_ALGORITHM_VERSION,
          senderDeviceId: "device-1",
          keySessionRef,
          nonce: "bad-base64-!",
          ciphertext: "AQID",
          authTag: "AQID",
          aad: immutableMetadata,
        },
        {
          expectedConversationId: immutableMetadata.conversationId,
          expectedSenderId: immutableMetadata.senderId,
          expectedMessageId: immutableMetadata.messageId,
          expectedTimestampBucket: immutableMetadata.timestampBucket,
          expectedSenderDeviceId: "device-1",
          expectedKeySessionRef: keySessionRef,
          sessionKey,
        },
      ),
    (error: unknown) => error instanceof MessageEnvelopeValidationError,
  );
});
