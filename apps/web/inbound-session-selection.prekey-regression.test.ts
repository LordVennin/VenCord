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

  const bodyStart = file.indexOf("{", start);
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
${extractFunctionSource(indexHtml, "readStoredPrekeyRecord")}
${extractFunctionSource(indexHtml, "buildPrekeySessionRefSuffix")}
${extractFunctionSource(indexHtml, "buildExpectedInboundPrekeySessionRefPrefix")}
${extractFunctionSource(indexHtml, "normalizeInboundPrekeySessionRefVariants")}
${extractFunctionSource(indexHtml, "resolveEstablishedSessionByInboundKeySessionRef")}
${extractFunctionSource(indexHtml, "doesEstablishedSessionMatchInboundPrekeyContext")}
${extractFunctionSource(indexHtml, "incrementInboundDropCounter")}
${extractFunctionSource(indexHtml, "isInboundPrekeyFallbackRecoveryError")}
${extractFunctionSource(indexHtml, "attemptInboundHandshakeRecovery")}
return {
  doesEstablishedSessionMatchInboundPrekeyContext,
  resolveEstablishedSessionByInboundKeySessionRef,
  normalizeInboundPrekeySessionRefVariants,
  incrementInboundDropCounter,
  isInboundPrekeyFallbackRecoveryError,
  attemptInboundHandshakeRecovery,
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
