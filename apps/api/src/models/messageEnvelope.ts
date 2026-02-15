import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export const MESSAGE_ENVELOPE_VERSION = "v1" as const;
export const AES_GCM_ALGORITHM_VERSION = "aead-aes-256-gcm-v1" as const;
export const CHACHA20_POLY1305_ALGORITHM_VERSION = "aead-chacha20-poly1305-v1" as const;

export type MessageAlgorithmVersion = typeof AES_GCM_ALGORITHM_VERSION | typeof CHACHA20_POLY1305_ALGORITHM_VERSION;

export type ImmutableMessageMetadata = {
  conversationId: string;
  senderId: string;
  messageId: string;
  timestampBucket: string;
};

export type MessageEnvelope = {
  envelopeVersion: typeof MESSAGE_ENVELOPE_VERSION;
  algorithmVersion: MessageAlgorithmVersion;
  senderDeviceId: string;
  keySessionRef: string;
  nonce: string;
  ciphertext: string;
  authTag: string;
  aad: ImmutableMessageMetadata;
};

export class MessageEnvelopeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessageEnvelopeValidationError";
  }
}

function getCipherName(algorithmVersion: MessageAlgorithmVersion): "aes-256-gcm" | "chacha20-poly1305" {
  return algorithmVersion === AES_GCM_ALGORITHM_VERSION ? "aes-256-gcm" : "chacha20-poly1305";
}

function normalizeUtf8(value: string): string {
  return value.normalize("NFC");
}

function canonicalizeAad(aad: ImmutableMessageMetadata): Buffer {
  return Buffer.from(
    JSON.stringify({
      conversationId: normalizeUtf8(aad.conversationId),
      senderId: normalizeUtf8(aad.senderId),
      messageId: normalizeUtf8(aad.messageId),
      timestampBucket: normalizeUtf8(aad.timestampBucket),
    }),
    "utf8",
  );
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new MessageEnvelopeValidationError(`${field} must be a non-empty string`);
  }

  return value;
}

function decodeBase64(value: string, field: string): Buffer {
  try {
    const decoded = Buffer.from(value, "base64");
    if (decoded.length === 0) {
      throw new Error("empty");
    }

    return decoded;
  } catch {
    throw new MessageEnvelopeValidationError(`${field} must be valid base64`);
  }
}

function validateEnvelopeShape(envelope: MessageEnvelope): void {
  if (!envelope || typeof envelope !== "object") {
    throw new MessageEnvelopeValidationError("envelope must be an object");
  }

  assertNonEmptyString(envelope.envelopeVersion, "envelopeVersion");
  assertNonEmptyString(envelope.algorithmVersion, "algorithmVersion");
  assertNonEmptyString(envelope.senderDeviceId, "senderDeviceId");
  assertNonEmptyString(envelope.keySessionRef, "keySessionRef");
  assertNonEmptyString(envelope.nonce, "nonce");
  assertNonEmptyString(envelope.ciphertext, "ciphertext");
  assertNonEmptyString(envelope.authTag, "authTag");

  if (envelope.envelopeVersion !== MESSAGE_ENVELOPE_VERSION) {
    throw new MessageEnvelopeValidationError(`unsupported envelopeVersion: ${envelope.envelopeVersion}`);
  }

  if (envelope.algorithmVersion !== AES_GCM_ALGORITHM_VERSION && envelope.algorithmVersion !== CHACHA20_POLY1305_ALGORITHM_VERSION) {
    throw new MessageEnvelopeValidationError(`unsupported algorithmVersion: ${envelope.algorithmVersion}`);
  }

  assertNonEmptyString(envelope.aad?.conversationId, "aad.conversationId");
  assertNonEmptyString(envelope.aad?.senderId, "aad.senderId");
  assertNonEmptyString(envelope.aad?.messageId, "aad.messageId");
  assertNonEmptyString(envelope.aad?.timestampBucket, "aad.timestampBucket");
}

export function deriveSessionKey(rootSecret: Buffer, keySessionRef: string, context = "message-encryption"): Buffer {
  const salt = Buffer.from(`session:${keySessionRef}`, "utf8");
  const info = Buffer.from(context, "utf8");
  return Buffer.from(hkdfSync("sha256", rootSecret, salt, info, 32));
}

export function encryptMessageEnvelope(
  plaintext: string,
  input: {
    algorithmVersion: MessageAlgorithmVersion;
    senderDeviceId: string;
    keySessionRef: string;
    aad: ImmutableMessageMetadata;
    sessionKey: Buffer;
  },
): MessageEnvelope {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(getCipherName(input.algorithmVersion), input.sessionKey, nonce, {
    authTagLength: 16,
  });

  const aadBytes = canonicalizeAad(input.aad);
  cipher.setAAD(aadBytes);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    envelopeVersion: MESSAGE_ENVELOPE_VERSION,
    algorithmVersion: input.algorithmVersion,
    senderDeviceId: input.senderDeviceId,
    keySessionRef: input.keySessionRef,
    nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    authTag: authTag.toString("base64"),
    aad: input.aad,
  };
}

export function decryptMessageEnvelope(
  envelope: MessageEnvelope,
  input: {
    expectedConversationId: string;
    expectedSenderId: string;
    expectedMessageId: string;
    expectedTimestampBucket: string;
    expectedSenderDeviceId: string;
    expectedKeySessionRef: string;
    sessionKey: Buffer;
  },
): string {
  validateEnvelopeShape(envelope);

  if (envelope.senderDeviceId !== input.expectedSenderDeviceId) {
    throw new MessageEnvelopeValidationError("senderDeviceId mismatch");
  }

  if (envelope.keySessionRef !== input.expectedKeySessionRef) {
    throw new MessageEnvelopeValidationError("keySessionRef mismatch");
  }

  if (envelope.aad.conversationId !== input.expectedConversationId) {
    throw new MessageEnvelopeValidationError("aad.conversationId mismatch");
  }

  if (envelope.aad.senderId !== input.expectedSenderId) {
    throw new MessageEnvelopeValidationError("aad.senderId mismatch");
  }

  if (envelope.aad.messageId !== input.expectedMessageId) {
    throw new MessageEnvelopeValidationError("aad.messageId mismatch");
  }

  if (envelope.aad.timestampBucket !== input.expectedTimestampBucket) {
    throw new MessageEnvelopeValidationError("aad.timestampBucket mismatch");
  }

  const nonce = decodeBase64(envelope.nonce, "nonce");
  const ciphertext = decodeBase64(envelope.ciphertext, "ciphertext");
  const authTag = decodeBase64(envelope.authTag, "authTag");

  if (nonce.length !== 12) {
    throw new MessageEnvelopeValidationError("nonce must decode to 12 bytes");
  }

  if (authTag.length !== 16) {
    throw new MessageEnvelopeValidationError("authTag must decode to 16 bytes");
  }

  try {
    const decipher = createDecipheriv(getCipherName(envelope.algorithmVersion), input.sessionKey, nonce, {
      authTagLength: 16,
    });

    decipher.setAAD(canonicalizeAad(envelope.aad));
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString("utf8");
  } catch {
    throw new MessageEnvelopeValidationError("invalid authentication tag or ciphertext");
  }
}

export function verifyEnvelopeBeforePersistence(
  envelope: MessageEnvelope,
  verification: {
    expectedConversationId: string;
    expectedSenderId: string;
    expectedMessageId: string;
    expectedTimestampBucket: string;
    expectedSenderDeviceId: string;
    expectedKeySessionRef: string;
    sessionKey: Buffer;
  },
): void {
  decryptMessageEnvelope(envelope, verification);
}
