import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

function extractFunctionSource(file: string, functionName: string): string {
  const asyncMarker = `async function ${functionName}(`;
  const plainMarker = `function ${functionName}(`;
  const start = file.indexOf(asyncMarker) >= 0 ? file.indexOf(asyncMarker) : file.indexOf(plainMarker);
  if (start < 0) {
    throw new Error(`Unable to find ${functionName} in index.html`);
  }

  const paramsStart = file.indexOf("(", start);
  if (paramsStart < 0) {
    throw new Error(`Unable to find parameter list for ${functionName}`);
  }

  let paramsDepth = 0;
  let paramsEnd = paramsStart;
  for (; paramsEnd < file.length; paramsEnd += 1) {
    const char = file[paramsEnd];
    if (char === "(") {
      paramsDepth += 1;
    } else if (char === ")") {
      paramsDepth -= 1;
      if (paramsDepth === 0) {
        paramsEnd += 1;
        break;
      }
    }
  }

  const bodyStart = file.indexOf("{", paramsEnd);
  if (bodyStart < 0) {
    throw new Error(`Unable to find body for ${functionName}`);
  }

  let depth = 0;
  let end = bodyStart;
  for (; end < file.length; end += 1) {
    const char = file[end];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        end += 1;
        break;
      }
    }
  }

  return file.slice(start, end);
}

const indexHtml = readFileSync(join(process.cwd(), "apps/web/index.html"), "utf8");
const bootstrap = new Function(
  `
const INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_RECORD = "missing_signed_prekey_record";
const INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_PRIVATE = "missing_signed_prekey_private";
const INBOUND_PREKEY_RECOVERY_SUBTYPE_MALFORMED_SIGNED_PREKEY_KEY_ID = "malformed_signed_prekey_key_id";
const INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_OTPK_PRIVATE = "missing_otpk_private";
const INBOUND_PREKEY_RECOVERY_SUBTYPE_RETIRED_OTPK_REUSE = "retired_otpk_reuse";
const INBOUND_PREKEY_RECOVERY_SUBTYPE_RETIRED_OTPK_REPLAY_WINDOW = "retired_otpk_replay_window";
const INBOUND_PREKEY_TRACKED_MISSING_PREKEY_SUBTYPES = [
  INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_RECORD,
  INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_PRIVATE,
  INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_OTPK_PRIVATE,
  INBOUND_PREKEY_RECOVERY_SUBTYPE_RETIRED_OTPK_REUSE,
];
${extractFunctionSource(indexHtml, "readStoredPrekeyRecord")}
${extractFunctionSource(indexHtml, "buildPrekeySessionRefSuffix")}
${extractFunctionSource(indexHtml, "buildExpectedInboundPrekeySessionRefPrefix")}
${extractFunctionSource(indexHtml, "normalizeInboundPrekeySessionRefVariants")}
${extractFunctionSource(indexHtml, "resolveEstablishedSessionByInboundKeySessionRef")}
${extractFunctionSource(indexHtml, "doesEstablishedSessionMatchInboundPrekeyContext")}
${extractFunctionSource(indexHtml, "normalizeInboundQuarantineBookkeeping")}
${extractFunctionSource(indexHtml, "buildInboundQuarantinePairKey")}
${extractFunctionSource(indexHtml, "recordInboundQuarantinePair")}
${extractFunctionSource(indexHtml, "incrementInboundDropCounter")}
${extractFunctionSource(indexHtml, "resolveInboundPrekeyRecoverySubtype")}
${extractFunctionSource(indexHtml, "isInboundPrekeyFallbackRecoveryError")}
${extractFunctionSource(indexHtml, "attemptInboundHandshakeRecovery")}
${extractFunctionSource(indexHtml, "buildInboundRecoveryAttemptMarker")}
${extractFunctionSource(indexHtml, "markInboundRecoveryAttempt")}
return {
  doesEstablishedSessionMatchInboundPrekeyContext,
  resolveEstablishedSessionByInboundKeySessionRef,
  normalizeInboundPrekeySessionRefVariants,
  incrementInboundDropCounter,
  isInboundPrekeyFallbackRecoveryError,
  attemptInboundHandshakeRecovery,
  buildInboundRecoveryAttemptMarker,
  markInboundRecoveryAttempt,
};
`
)();

const {
  doesEstablishedSessionMatchInboundPrekeyContext,
  resolveEstablishedSessionByInboundKeySessionRef,
  normalizeInboundPrekeySessionRefVariants,
  incrementInboundDropCounter,
  isInboundPrekeyFallbackRecoveryError,
  attemptInboundHandshakeRecovery,
  buildInboundRecoveryAttemptMarker,
  markInboundRecoveryAttempt,
} = bootstrap as {
  doesEstablishedSessionMatchInboundPrekeyContext: (session: unknown, inboundPrekeyMetadata: unknown) => boolean;
  resolveEstablishedSessionByInboundKeySessionRef: (
    conversationId: string,
    localDeviceId: string,
    remoteDeviceId: string,
    inboundPrekeyMetadata: unknown,
    currentSession: unknown
  ) => Promise<unknown>;
  normalizeInboundPrekeySessionRefVariants: (keySessionRef: unknown) => string[];
  incrementInboundDropCounter: (dropCounters: Record<string, number>, reason: string) => void;
  isInboundPrekeyFallbackRecoveryError: (error: unknown) => boolean;
  attemptInboundHandshakeRecovery: (
    conversationId: string,
    localDeviceId: string,
    remoteDeviceId: string,
    remoteIdentityPublicJwk: unknown,
    installationId: string
  ) => Promise<unknown>;
  buildInboundRecoveryAttemptMarker: (envelopeId: unknown, keySessionRef: unknown, remoteSenderDeviceId: unknown) => string;
  markInboundRecoveryAttempt: (recoveryAttemptMarkers: Set<string>, recoveryAttemptMarker: string) => boolean;
};

function establishedSession(overrides: Record<string, unknown> = {}) {
  return {
    stage: "established",
    handshakeId: "hs-a",
    ratchet: { keyEpoch: 0 },
    prekeyRecord: {
      recipientDeviceId: "device-1",
      algorithm: "x25519",
      senderEphemeralPublicKey: "pub-a",
      signedPrekeyKeyId: 17,
      oneTimePrekeyKeyId: 23,
    },
    ...overrides,
  };
}

test("simultaneous first-send: established session mismatch is detected from inbound prekey metadata", () => {
  const session = establishedSession();
  const inboundPrekeyMetadata = {
    indicated: true,
    keySessionRef: "hs-b:epoch:0:spk:19:otpk:77",
    prekeyAlgorithm: "x25519",
    signedPrekeyKeyId: 19,
    oneTimePrekeyKeyId: 77,
    senderEphemeralPublicKey: "pub-b",
    establishedSession: {
      algorithm: "x25519",
      signedPrekeyKeyId: 19,
      oneTimePrekeyKeyId: 77,
      senderEphemeralPublicKey: "pub-b",
    },
  };

  assert.equal(doesEstablishedSessionMatchInboundPrekeyContext(session, inboundPrekeyMetadata), false);
});

test("cross-device sender change: inbound key-session/prekey metadata mismatch is detected for established session", () => {
  const session = establishedSession();
  const inboundPrekeyMetadata = {
    indicated: true,
    keySessionRef: "hs-a:epoch:0:spk:99:otpk:100",
    prekeyAlgorithm: "x25519",
    signedPrekeyKeyId: 99,
    oneTimePrekeyKeyId: 100,
    senderEphemeralPublicKey: "pub-other-device",
    establishedSession: {
      algorithm: "x25519",
      signedPrekeyKeyId: 99,
      oneTimePrekeyKeyId: 100,
      senderEphemeralPublicKey: "pub-other-device",
    },
  };

  assert.equal(doesEstablishedSessionMatchInboundPrekeyContext(session, inboundPrekeyMetadata), false);
});

test("matching established inbound metadata remains compatible", () => {
  const session = establishedSession();
  const inboundPrekeyMetadata = {
    indicated: true,
    keySessionRef: "hs-a:epoch:0:spk:17:otpk:23",
    prekeyAlgorithm: "x25519",
    signedPrekeyKeyId: 17,
    oneTimePrekeyKeyId: 23,
    senderEphemeralPublicKey: "pub-a",
    establishedSession: {
      algorithm: "x25519",
      signedPrekeyKeyId: 17,
      oneTimePrekeyKeyId: 23,
      senderEphemeralPublicKey: "pub-a",
    },
  };

  assert.equal(doesEstablishedSessionMatchInboundPrekeyContext(session, inboundPrekeyMetadata), true);
});



test("inbound prekey keySessionRef variant reuses established session and avoids quarantine increment", async () => {
  const storedSession = establishedSession();
  (globalThis as Record<string, unknown>).readStoredHandshakeSession = async () => storedSession;

  const inboundPrekeyMetadata = {
    indicated: true,
    keySessionRef: "hs-a:epoch:0:spk:17",
    prekeyAlgorithm: "x25519",
    signedPrekeyKeyId: 17,
    establishedSession: {
      algorithm: "x25519",
      signedPrekeyKeyId: 17,
      senderEphemeralPublicKey: "pub-a",
    },
  };

  const variants = normalizeInboundPrekeySessionRefVariants(inboundPrekeyMetadata.keySessionRef);
  assert.ok(variants.includes("hs-a:epoch:0:spk:17"));
  assert.ok(variants.includes("hs-a:epoch:0"));

  let sessionForEnvelope: unknown = null;
  const sessionMatchesInboundPrekeyContext = doesEstablishedSessionMatchInboundPrekeyContext(sessionForEnvelope, inboundPrekeyMetadata);
  const shouldDeriveResponderSessionFromInboundPrekeyEnvelope =
    inboundPrekeyMetadata.indicated && (!sessionForEnvelope || (sessionForEnvelope as { stage?: string }).stage !== "established" || !sessionMatchesInboundPrekeyContext);

  assert.equal(shouldDeriveResponderSessionFromInboundPrekeyEnvelope, true);

  if (shouldDeriveResponderSessionFromInboundPrekeyEnvelope) {
    sessionForEnvelope = await resolveEstablishedSessionByInboundKeySessionRef(
      "conv-1",
      "local-1",
      "remote-1",
      inboundPrekeyMetadata,
      sessionForEnvelope
    );
  }

  const dropCounters = { quarantine: 0 };
  if (!sessionForEnvelope || (sessionForEnvelope as { stage?: string }).stage !== "established") {
    incrementInboundDropCounter(dropCounters, "quarantine");
  }

  assert.equal((sessionForEnvelope as { handshakeId?: string }).handshakeId, "hs-a");
  assert.equal(dropCounters.quarantine, 0);
});

test("fallback-required prekey errors are classified for handshake recovery", () => {
  assert.equal(
    isInboundPrekeyFallbackRecoveryError(new Error("Prekey storage migration required: missing local signed prekey private material")),
    true
  );
  assert.equal(
    isInboundPrekeyFallbackRecoveryError(new Error("Inbound prekey envelope referenced retired one-time prekey key id 41; fallback to explicit handshake required.")),
    true
  );
  assert.equal(isInboundPrekeyFallbackRecoveryError(new Error("Handshake identity signature verification failed.")), false);
});

test("fallback required triggers explicit handshake recovery attempt instead of permanent inbound failure", async () => {
  const calls: string[] = [];
  let persistedSession: Record<string, unknown> | null = null;

  (globalThis as Record<string, unknown>).createHandshakeInitPayload = async () => {
    calls.push("create-init");
    return { handshakeId: "hs-recovery" };
  };
  (globalThis as Record<string, unknown>).postConversationHandshakeEvent = async (_conversationId: string, _installationId: string, payload: { stage: string }) => {
    calls.push(`post:${payload.stage}`);
  };
  (globalThis as Record<string, unknown>).listConversationHandshakeEvents = async (_conversationId: string, _installationId: string, _remoteDeviceId: string, stage: string) => {
    calls.push(`list:${stage}`);
    if (stage === "response") {
      return [{ handshakeId: "hs-recovery", payload: { handshakeId: "hs-recovery" } }];
    }
    return [];
  };
  (globalThis as Record<string, unknown>).completeHandshakeWithResponse = async () => {
    calls.push("complete-response");
    persistedSession = { stage: "established", handshakeId: "hs-recovery" };
  };
  (globalThis as Record<string, unknown>).respondToHandshakePayload = async () => {
    calls.push("respond-init");
    return { responsePayload: { handshakeId: "hs-recovery" } };
  };
  (globalThis as Record<string, unknown>).readStoredHandshakeSession = async () => {
    calls.push("read-session");
    return persistedSession;
  };
  (globalThis as Record<string, unknown>).saveStoredHandshakeSession = async () => {
    calls.push("save-session");
  };

  const recovered = await attemptInboundHandshakeRecovery("c1", "local-a", "remote-b", { kty: "RSA" }, "install-x");

  assert.deepEqual(recovered, { stage: "established", handshakeId: "hs-recovery" });
  assert.deepEqual(calls, [
    "create-init",
    "post:init",
    "list:response",
    "complete-response",
    "read-session",
    "save-session",
  ]);
});


test("missing prekey envelope recovery success retries decrypt once without quarantine increment", async () => {
  const markers = new Set<string>();
  const dropCounters = { quarantine_recovery_unresolved: 0 };
  const marker = buildInboundRecoveryAttemptMarker("env-1", "hs-1:epoch:0:spk:11", "remote-1");

  let recoveryCalls = 0;
  let decryptCalls = 0;

  const attemptRecovery = async () => {
    recoveryCalls += 1;
    return { stage: "established", handshakeId: "hs-1", ratchet: {} };
  };

  const decrypt = async (_session: unknown) => {
    decryptCalls += 1;
    if (decryptCalls === 1) {
      throw new Error("Prekey storage migration required: missing local signed prekey private material");
    }
    return { plaintext: "ok", counter: 3, keyEpoch: 0, skippedMessageKeys: [] };
  };

  let sessionForEnvelope: unknown = { stage: "established", handshakeId: "hs-0", ratchet: {} };

  try {
    await decrypt(sessionForEnvelope);
  } catch (error) {
    if (!isInboundPrekeyFallbackRecoveryError(error)) {
      throw error;
    }

    const didMarkRecoveryAttempt = markInboundRecoveryAttempt(markers, marker);
    if (didMarkRecoveryAttempt) {
      sessionForEnvelope = await attemptRecovery();
    }

    if ((sessionForEnvelope as { stage?: string }).stage === "established") {
      await decrypt(sessionForEnvelope);
    } else {
      incrementInboundDropCounter(dropCounters, "quarantine_recovery_unresolved");
    }
  }

  assert.equal(recoveryCalls, 1);
  assert.equal(decryptCalls, 2);
  assert.equal(dropCounters.quarantine_recovery_unresolved, 0);
  assert.equal(markers.has(marker), true);
});

test("missing prekey envelope increments quarantine only on terminal recovery+retry failure", async () => {
  const markers = new Set<string>();
  const dropCounters = { quarantine_recovery_unresolved: 0 };
  const marker = buildInboundRecoveryAttemptMarker("env-2", "hs-2:epoch:0:spk:22", "remote-1");

  let recoveryCalls = 0;

  const attemptRecovery = async () => {
    recoveryCalls += 1;
    return { stage: "established", handshakeId: "hs-2", ratchet: {} };
  };

  const decrypt = async () => {
    throw new Error("Inbound prekey envelope referenced retired one-time prekey key id 41; fallback to explicit handshake required.");
  };

  let sessionForEnvelope: unknown = { stage: "established", handshakeId: "hs-0", ratchet: {} };

  try {
    await decrypt();
  } catch (error) {
    if (!isInboundPrekeyFallbackRecoveryError(error)) {
      throw error;
    }

    if (markInboundRecoveryAttempt(markers, marker)) {
      sessionForEnvelope = await attemptRecovery();
    }

    if ((sessionForEnvelope as { stage?: string }).stage === "established") {
      try {
        await decrypt();
      } catch {
        incrementInboundDropCounter(dropCounters, "quarantine_recovery_unresolved");
      }
    } else {
      incrementInboundDropCounter(dropCounters, "quarantine_recovery_unresolved");
    }
  }

  assert.equal(recoveryCalls, 1);
  assert.equal(dropCounters.quarantine_recovery_unresolved, 1);
  assert.equal(markInboundRecoveryAttempt(markers, marker), false);
});


test("retired OTPK replay-window envelopes sharing context recover via session path without terminal quarantine increments", async () => {
  const dropCounters = { quarantine_recovery_unresolved: 0 };
  const recoveryMarkers = new Set<string>();
  const envelopeIds = ["env-replay-1", "env-replay-2"];
  const keySessionRef = "hs-replay:epoch:0:spk:31:otpk:90";
  const remoteSenderDeviceId = "remote-1";

  let recoveryCalls = 0;
  let decryptCalls = 0;
  let sessionForEnvelope: unknown = { stage: "established", handshakeId: "hs-legacy", ratchet: {} };

  for (const envelopeId of envelopeIds) {
    try {
      if (envelopeId === "env-replay-1") {
        const error = new Error("Inbound prekey envelope referenced retired one-time prekey key id 90; fallback to explicit handshake required.");
        (error as Error & { inboundPrekeyRecoverySubtype?: string; inboundPrekeyRecoverableReason?: string }).inboundPrekeyRecoverySubtype =
          "retired_otpk_replay_window";
        (error as Error & { inboundPrekeyRecoverableReason?: string }).inboundPrekeyRecoverableReason = "retired_otpk_replay_window";
        throw error;
      }
    } catch (error) {
      if (!isInboundPrekeyFallbackRecoveryError(error)) {
        throw error;
      }

      const marker = buildInboundRecoveryAttemptMarker(envelopeId, keySessionRef, remoteSenderDeviceId);
      if (markInboundRecoveryAttempt(recoveryMarkers, marker)) {
        recoveryCalls += 1;
        sessionForEnvelope = { stage: "established", handshakeId: "hs-replay", ratchet: {} };
      }
    }

    if ((sessionForEnvelope as { stage?: string }).stage === "established") {
      decryptCalls += 1;
      continue;
    }

    incrementInboundDropCounter(dropCounters, "quarantine_recovery_unresolved");
  }

  assert.equal(recoveryCalls, 1);
  assert.equal(decryptCalls, 2);
  assert.equal(dropCounters.quarantine_recovery_unresolved, 0);
});
