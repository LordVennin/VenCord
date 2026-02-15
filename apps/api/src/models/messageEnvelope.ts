import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export const MESSAGE_ENVELOPE_VERSION = "v1" as const;
export const AES_GCM_ALGORITHM_VERSION = "aead-aes-256-gcm-v1" as const;
export const CHACHA20_POLY1305_ALGORITHM_VERSION = "aead-chacha20-poly1305-v1" as const;

export const DEFAULT_KEY_ROTATION_MESSAGE_INTERVAL = 50;
export const DEFAULT_KEY_ROTATION_PERIOD_MS = 6 * 60 * 60 * 1000;
const MAX_OUT_OF_ORDER_WINDOW = 500;

export type MessageAlgorithmVersion = typeof AES_GCM_ALGORITHM_VERSION | typeof CHACHA20_POLY1305_ALGORITHM_VERSION;

export type ImmutableMessageMetadata = {
  conversationId: string;
  senderId: string;
  messageId: string;
  timestampBucket: string;
};

export type RatchetMetadata = {
  messageCounter: number;
  receiveCounterHint: number;
  keyEpoch: number;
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
  ratchet?: RatchetMetadata;
};

export type RatchetSessionState = {
  baseKeySessionRef: string;
  activeKeySessionRef: string;
  rootSecret: Buffer;
  sendCounter: number;
  receiveCounter: number;
  keyEpoch: number;
  sendChainKey: Buffer;
  receiveChainKey: Buffer;
  skippedMessageKeys: Record<number, string>;
  lastRotationAt: number;
  rotationIntervalMessages: number;
  rotationIntervalMs: number;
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

  if (envelope.ratchet) {
    if (!Number.isSafeInteger(envelope.ratchet.messageCounter) || envelope.ratchet.messageCounter < 1) {
      throw new MessageEnvelopeValidationError("ratchet.messageCounter must be a positive integer");
    }

    if (!Number.isSafeInteger(envelope.ratchet.receiveCounterHint) || envelope.ratchet.receiveCounterHint < 0) {
      throw new MessageEnvelopeValidationError("ratchet.receiveCounterHint must be a non-negative integer");
    }

    if (!Number.isSafeInteger(envelope.ratchet.keyEpoch) || envelope.ratchet.keyEpoch < 0) {
      throw new MessageEnvelopeValidationError("ratchet.keyEpoch must be a non-negative integer");
    }
  }
}

export function deriveSessionKey(rootSecret: Buffer, keySessionRef: string, context = "message-encryption"): Buffer {
  const salt = Buffer.from(`session:${keySessionRef}`, "utf8");
  const info = Buffer.from(context, "utf8");
  return Buffer.from(hkdfSync("sha256", rootSecret, salt, info, 32));
}

function deriveEpochChainKey(rootSecret: Buffer, baseKeySessionRef: string, epoch: number): Buffer {
  return deriveSessionKey(rootSecret, `${baseKeySessionRef}:epoch:${epoch}`, "chain-key");
}

function derivePerMessageKey(chainKey: Buffer, counter: number): Buffer {
  return Buffer.from(hkdfSync("sha256", chainKey, Buffer.from(`counter:${counter}`, "utf8"), Buffer.from("message-key", "utf8"), 32));
}

function advanceChainKey(chainKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", chainKey, Buffer.alloc(0), Buffer.from("chain-step", "utf8"), 32));
}

function shouldRotateSessionKey(state: RatchetSessionState, now: number): boolean {
  const elapsed = now - state.lastRotationAt;
  const hitMessageLimit = state.sendCounter > 0 && state.sendCounter % state.rotationIntervalMessages === 0;
  const hitTimeLimit = elapsed >= state.rotationIntervalMs;
  return hitMessageLimit || hitTimeLimit;
}

function rotateSendingChain(state: RatchetSessionState, now = Date.now()): void {
  state.keyEpoch += 1;
  state.activeKeySessionRef = `${state.baseKeySessionRef}:epoch:${state.keyEpoch}`;
  state.sendChainKey = deriveEpochChainKey(state.rootSecret, state.baseKeySessionRef, state.keyEpoch);
  state.sendCounter = 0;
  state.lastRotationAt = now;
}

export function createRatchetSessionState(input: {
  rootSecret: Buffer;
  baseKeySessionRef: string;
  sendCounter?: number;
  receiveCounter?: number;
  keyEpoch?: number;
  rotationIntervalMessages?: number;
  rotationIntervalMs?: number;
  lastRotationAt?: number;
  skippedMessageKeys?: Record<number, string>;
}): RatchetSessionState {
  const keyEpoch = input.keyEpoch ?? 0;
  return {
    baseKeySessionRef: input.baseKeySessionRef,
    activeKeySessionRef: `${input.baseKeySessionRef}:epoch:${keyEpoch}`,
    rootSecret: input.rootSecret,
    sendCounter: input.sendCounter ?? 0,
    receiveCounter: input.receiveCounter ?? 0,
    keyEpoch,
    sendChainKey: deriveEpochChainKey(input.rootSecret, input.baseKeySessionRef, keyEpoch),
    receiveChainKey: deriveEpochChainKey(input.rootSecret, input.baseKeySessionRef, keyEpoch),
    skippedMessageKeys: input.skippedMessageKeys ?? {},
    lastRotationAt: input.lastRotationAt ?? Date.now(),
    rotationIntervalMessages: input.rotationIntervalMessages ?? DEFAULT_KEY_ROTATION_MESSAGE_INTERVAL,
    rotationIntervalMs: input.rotationIntervalMs ?? DEFAULT_KEY_ROTATION_PERIOD_MS,
  };
}

export function encryptMessageEnvelope(
  plaintext: string,
  input: {
    algorithmVersion: MessageAlgorithmVersion;
    senderDeviceId: string;
    keySessionRef: string;
    aad: ImmutableMessageMetadata;
    sessionKey: Buffer;
    ratchet?: RatchetMetadata;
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
    ratchet: input.ratchet,
  };
}

export function encryptMessageEnvelopeWithRatchet(
  plaintext: string,
  input: {
    algorithmVersion: MessageAlgorithmVersion;
    senderDeviceId: string;
    aad: ImmutableMessageMetadata;
    session: RatchetSessionState;
    now?: number;
  },
): MessageEnvelope {
  const now = input.now ?? Date.now();
  if (shouldRotateSessionKey(input.session, now)) {
    rotateSendingChain(input.session, now);
  }

  const nextCounter = input.session.sendCounter + 1;
  const messageKey = derivePerMessageKey(input.session.sendChainKey, nextCounter);

  const envelope = encryptMessageEnvelope(plaintext, {
    algorithmVersion: input.algorithmVersion,
    senderDeviceId: input.senderDeviceId,
    keySessionRef: input.session.activeKeySessionRef,
    aad: input.aad,
    sessionKey: messageKey,
    ratchet: {
      messageCounter: nextCounter,
      receiveCounterHint: input.session.receiveCounter,
      keyEpoch: input.session.keyEpoch,
    },
  });

  input.session.sendCounter = nextCounter;
  input.session.sendChainKey = advanceChainKey(input.session.sendChainKey);
  return envelope;
}

function restoreSkippedMessageKey(state: RatchetSessionState, messageCounter: number): Buffer | null {
  const cached = state.skippedMessageKeys[messageCounter];
  if (!cached) {
    return null;
  }

  delete state.skippedMessageKeys[messageCounter];
  return Buffer.from(cached, "base64");
}

function storeSkippedMessageKey(state: RatchetSessionState, messageCounter: number, key: Buffer): void {
  state.skippedMessageKeys[messageCounter] = key.toString("base64");

  const counters = Object.keys(state.skippedMessageKeys)
    .map((value) => Number.parseInt(value, 10))
    .filter((value) => Number.isSafeInteger(value))
    .sort((a, b) => a - b);

  while (counters.length > MAX_OUT_OF_ORDER_WINDOW) {
    const oldestCounter = counters.shift();
    if (oldestCounter !== undefined) {
      delete state.skippedMessageKeys[oldestCounter];
    }
  }
}

function recoverEpochIfRequired(state: RatchetSessionState, targetEpoch: number): void {
  if (targetEpoch < state.keyEpoch) {
    throw new MessageEnvelopeValidationError("received envelope from stale key epoch");
  }

  if (targetEpoch === state.keyEpoch) {
    return;
  }

  state.keyEpoch = targetEpoch;
  state.activeKeySessionRef = `${state.baseKeySessionRef}:epoch:${state.keyEpoch}`;
  state.receiveChainKey = deriveEpochChainKey(state.rootSecret, state.baseKeySessionRef, state.keyEpoch);
  state.receiveCounter = 0;
  state.skippedMessageKeys = {};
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

export function decryptMessageEnvelopeWithRatchet(
  envelope: MessageEnvelope,
  input: {
    expectedConversationId: string;
    expectedSenderId: string;
    expectedMessageId: string;
    expectedTimestampBucket: string;
    expectedSenderDeviceId: string;
    session: RatchetSessionState;
  },
): string {
  validateEnvelopeShape(envelope);

  if (!envelope.ratchet) {
    throw new MessageEnvelopeValidationError("ratchet metadata is required");
  }

  recoverEpochIfRequired(input.session, envelope.ratchet.keyEpoch);

  const expectedSessionRef = `${input.session.baseKeySessionRef}:epoch:${envelope.ratchet.keyEpoch}`;
  const restoredKey = restoreSkippedMessageKey(input.session, envelope.ratchet.messageCounter);

  let sessionKey = restoredKey;

  if (!sessionKey) {
    if (envelope.ratchet.messageCounter <= input.session.receiveCounter) {
      throw new MessageEnvelopeValidationError("message counter already processed and key not cached");
    }

    if (envelope.ratchet.messageCounter - input.session.receiveCounter > MAX_OUT_OF_ORDER_WINDOW) {
      throw new MessageEnvelopeValidationError("message counter gap is too large");
    }

    while (input.session.receiveCounter + 1 < envelope.ratchet.messageCounter) {
      const skippedCounter = input.session.receiveCounter + 1;
      const skippedKey = derivePerMessageKey(input.session.receiveChainKey, skippedCounter);
      storeSkippedMessageKey(input.session, skippedCounter, skippedKey);
      input.session.receiveChainKey = advanceChainKey(input.session.receiveChainKey);
      input.session.receiveCounter = skippedCounter;
    }

    const targetCounter = input.session.receiveCounter + 1;
    sessionKey = derivePerMessageKey(input.session.receiveChainKey, targetCounter);
    input.session.receiveChainKey = advanceChainKey(input.session.receiveChainKey);
    input.session.receiveCounter = targetCounter;
  }

  return decryptMessageEnvelope(envelope, {
    expectedConversationId: input.expectedConversationId,
    expectedSenderId: input.expectedSenderId,
    expectedMessageId: input.expectedMessageId,
    expectedTimestampBucket: input.expectedTimestampBucket,
    expectedSenderDeviceId: input.expectedSenderDeviceId,
    expectedKeySessionRef: expectedSessionRef,
    sessionKey,
  });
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
