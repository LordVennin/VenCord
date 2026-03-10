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

  let signatureDepth = 0;
  let bodyStart = -1;
  for (let i = start; i < file.length; i += 1) {
    const char = file[i];
    if (char === "(") {
      signatureDepth += 1;
    } else if (char === ")") {
      signatureDepth -= 1;
    } else if (char === "{" && signatureDepth === 0) {
      bodyStart = i;
      break;
    }
  }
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

function extractBetween(file: string, startMarker: string, endMarker: string): string {
  const start = file.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`Unable to find marker: ${startMarker}`);
  }
  const end = file.indexOf(endMarker, start);
  if (end < 0) {
    throw new Error(`Unable to find marker: ${endMarker}`);
  }
  return file.slice(start, end).trimEnd();
}

const indexHtml = readFileSync(join(process.cwd(), "apps/web/index.html"), "utf8");
(globalThis as Record<string, unknown>).X25519_WEBCRYPTO_NAME = "X25519";

const bootstrap = new Function(
  "X25519_WEBCRYPTO_NAME",
  "INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_RECORD",
  "INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_PRIVATE",
  "INBOUND_PREKEY_RECOVERY_SUBTYPE_MALFORMED_SIGNED_PREKEY_KEY_ID",
  "INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_OTPK_PRIVATE",
  "INBOUND_PREKEY_RECOVERY_SUBTYPE_RETIRED_OTPK_REUSE",
  "INBOUND_PREKEY_DEBUG_REASON_RETIRED_OTPK_REPLAY_WINDOW",
  `
${extractFunctionSource(indexHtml, "normalizeLocalPrekeyMaintenanceState")}
${extractFunctionSource(indexHtml, "compareInboundPrekeyMetadataAgainstLocalState")}
${extractFunctionSource(indexHtml, "resolveInboundPrekeyRecoverySubtype")}
${extractFunctionSource(indexHtml, "createInboundPrekeyFallbackRecoveryError")}
${extractBetween(indexHtml, "async function deriveResponderSessionFromInboundPrekeyEnvelope(", "\n\n      function isInboundPrekeyFallbackRecoveryError")}
return {
  deriveResponderSessionFromInboundPrekeyEnvelope,
  resolveInboundPrekeyRecoverySubtype,
};
`
 )(
  "X25519",
  "missing_signed_prekey_record",
  "missing_signed_prekey_private",
  "malformed_signed_prekey_key_id",
  "missing_otpk_private",
  "retired_otpk_reuse",
  "retired_otpk_replay_window"
);

const { deriveResponderSessionFromInboundPrekeyEnvelope, resolveInboundPrekeyRecoverySubtype } = bootstrap as {
  deriveResponderSessionFromInboundPrekeyEnvelope: (
    conversationId: string,
    localDeviceId: string,
    remoteDeviceId: string,
    senderFingerprint: string,
    envelope: unknown,
    envelopeOrigin: string
  ) => Promise<unknown>;
  resolveInboundPrekeyRecoverySubtype: (error: unknown) => string;
};

test("signed-prekey rotation: inbound envelope can derive with retained historical private key", async () => {
  const calls: string[] = [];
  let persistedSession: unknown = null;

  (globalThis as Record<string, unknown>).getInboundPrekeyBootstrapMetadata = () => ({
    indicated: true,
    strictMetadataVersion: 1,
    shouldEnforceStrictMetadata: false,
    establishedSession: null,
    metadataClass: "legacy_prekey_metadata",
    envelopeId: "e1",
    keySessionRef: "ks1",
    senderEphemeralPublicKey: "sender-pub-b64",
    signedPrekeyKeyId: 17,
    oneTimePrekeyKeyId: null,
    prekeyAlgorithm: "x25519",
  });
  (globalThis as Record<string, unknown>).assertCanonicalPrekeyAlgorithm = (algorithm: string) => algorithm;
  (globalThis as Record<string, unknown>).reloadAndNormalizeLocalPrekeyMaintenanceState = () => ({
    signedPrekey: { keyId: 99 },
    signedPrekeyPrivateById: {
      "17": { privateKeyJwk: { kty: "OKP", crv: "X25519", d: "old-d" } },
      "99": { privateKeyJwk: { kty: "OKP", crv: "X25519", d: "new-d" } },
    },
    oneTimePrekeyPrivateById: {},
  });
  (globalThis as Record<string, unknown>).fromBase64 = (value: string) => new Uint8Array([value.length]);
  (globalThis as Record<string, unknown>).deriveConversationSymmetricMaterial = async () => ({ cipherKey: "ck", macKey: "mk" });
  (globalThis as Record<string, unknown>).resolveEstablishedSessionByInboundKeySessionRef = async () => null;
  (globalThis as Record<string, unknown>).doesEstablishedSessionMatchInboundPrekeyContext = () => false;
  (globalThis as Record<string, unknown>).saveLocalPrekeyMaintenanceState = () => {};
  (globalThis as Record<string, unknown>).saveStoredHandshakeSession = async (
    _conversationId: string,
    _localDeviceId: string,
    _remoteDeviceId: string,
    session: unknown
  ) => {
    persistedSession = session;
  };

  const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
  const originalDeriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);

  (crypto.subtle as { importKey: typeof crypto.subtle.importKey }).importKey = async (format: string, keyData: unknown, algorithm: unknown, extractable: boolean, keyUsages: KeyUsage[]) => {
    if (format === "jwk") {
      calls.push(`import-jwk:${String((keyData as { d?: string })?.d || "")}`);
    }
    return { format, keyData, algorithm, extractable, keyUsages } as unknown as CryptoKey;
  };
  (crypto.subtle as { deriveBits: typeof crypto.subtle.deriveBits }).deriveBits = async () => new Uint8Array(32).buffer;
  (crypto.subtle as { digest: typeof crypto.subtle.digest }).digest = async () => new Uint8Array(32).buffer;

  const established = (await deriveResponderSessionFromInboundPrekeyEnvelope("c1", "local-a", "remote-b", "fp", {}, "queue_replay")) as {
    stage: string;
    prekeyRecord: { signedPrekeyKeyId: number };
  };

  assert.equal(established.stage, "established");
  assert.equal(established.prekeyRecord.signedPrekeyKeyId, 17);
  assert.equal((established.prekeyRecord as { localSignedPrekeyKeyIdAtBootstrap?: number | null }).localSignedPrekeyKeyIdAtBootstrap, 99);
  assert.equal((persistedSession as { prekeyRecord?: { signedPrekeyKeyId?: number } })?.prekeyRecord?.signedPrekeyKeyId, 17);
  assert.ok(calls.includes("import-jwk:old-d"));

  (crypto.subtle as { importKey: typeof crypto.subtle.importKey }).importKey = originalImportKey;
  (crypto.subtle as { deriveBits: typeof crypto.subtle.deriveBits }).deriveBits = originalDeriveBits;
  (crypto.subtle as { digest: typeof crypto.subtle.digest }).digest = originalDigest;
});

test("malformed inbound signed prekey key id throws explicit recovery subtype", async () => {
  (globalThis as Record<string, unknown>).getInboundPrekeyBootstrapMetadata = () => ({
    indicated: true,
    strictMetadataVersion: 1,
    shouldEnforceStrictMetadata: true,
    establishedSession: null,
    metadataClass: "strict_prekey_metadata",
    envelopeId: "e2",
    keySessionRef: "ks2",
    senderEphemeralPublicKey: "sender-pub-b64",
    signedPrekeyKeyId: null,
    oneTimePrekeyKeyId: null,
    prekeyAlgorithm: "x25519",
  });

  await assert.rejects(
    deriveResponderSessionFromInboundPrekeyEnvelope("c1", "local-a", "remote-b", "fp", {}, "queue_replay"),
    (error: Error & { inboundPrekeyRecoverySubtype?: string }) => {
      assert.equal(error.inboundPrekeyRecoverySubtype, "malformed_signed_prekey_key_id");
      assert.match(error.message, /malformed or missing signed prekey key id/);
      return true;
    }
  );
});

test("bootstrap envelopes reusing retired OTPK context classify second failure as retired_otpk_reuse", async () => {
  let envelopeCallCount = 0;

  (globalThis as Record<string, unknown>).getInboundPrekeyBootstrapMetadata = () => {
    envelopeCallCount += 1;
    return {
      indicated: true,
      strictMetadataVersion: 1,
      shouldEnforceStrictMetadata: false,
      establishedSession: null,
      metadataClass: "legacy_prekey_metadata",
      envelopeId: `e-reuse-${envelopeCallCount}`,
      keySessionRef: "hs-reuse:epoch:0:spk:17:otpk:23",
      senderEphemeralPublicKey: "sender-pub-b64",
      signedPrekeyKeyId: 17,
      oneTimePrekeyKeyId: 23,
      prekeyAlgorithm: "x25519",
    };
  };
  (globalThis as Record<string, unknown>).assertCanonicalPrekeyAlgorithm = (algorithm: string) => algorithm;
  (globalThis as Record<string, unknown>).reloadAndNormalizeLocalPrekeyMaintenanceState = () => ({
    signedPrekey: { keyId: 17 },
    signedPrekeyPrivateById: {
      "17": { privateKeyJwk: { kty: "OKP", crv: "X25519", d: "spk-d" } },
    },
    oneTimePrekeyPrivateById: {
      "23": {
        privateKeyJwk: { kty: "OKP", crv: "X25519", d: "otpk-d" },
        retiredAt: "2024-01-01T00:00:00.000Z",
      },
    },
  });
  (globalThis as Record<string, unknown>).fromBase64 = (value: string) => new Uint8Array([value.length]);
  (globalThis as Record<string, unknown>).deriveConversationSymmetricMaterial = async () => ({ cipherKey: "ck", macKey: "mk" });
  (globalThis as Record<string, unknown>).resolveEstablishedSessionByInboundKeySessionRef = async () => ({ stage: "established", handshakeId: "hs-other" });
  (globalThis as Record<string, unknown>).doesEstablishedSessionMatchInboundPrekeyContext = () => false;
  (globalThis as Record<string, unknown>).saveLocalPrekeyMaintenanceState = () => {};
  (globalThis as Record<string, unknown>).saveStoredHandshakeSession = async () => {};

  const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
  const originalDeriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);

  (crypto.subtle as { importKey: typeof crypto.subtle.importKey }).importKey = async (
    _format: string,
    _keyData: unknown,
    _algorithm: unknown,
    _extractable: boolean,
    _keyUsages: KeyUsage[]
  ) => ({}) as CryptoKey;
  (crypto.subtle as { deriveBits: typeof crypto.subtle.deriveBits }).deriveBits = async () => new Uint8Array(32).buffer;
  (crypto.subtle as { digest: typeof crypto.subtle.digest }).digest = async () => new Uint8Array(32).buffer;

  let firstError: Error & { inboundPrekeyRecoverySubtype?: string } | null = null;
  let secondError: Error & { inboundPrekeyRecoverySubtype?: string } | null = null;

  try {
    await deriveResponderSessionFromInboundPrekeyEnvelope("c1", "local-a", "remote-b", "fp", {}, "queue_replay");
  } catch (error) {
    firstError = error as Error & { inboundPrekeyRecoverySubtype?: string };
  }

  try {
    await deriveResponderSessionFromInboundPrekeyEnvelope("c1", "local-a", "remote-b", "fp", {}, "queue_replay");
  } catch (error) {
    secondError = error as Error & { inboundPrekeyRecoverySubtype?: string };
  }

  assert.ok(firstError, "expected first bootstrap envelope to fail");
  assert.ok(secondError, "expected second bootstrap envelope to fail");
  assert.equal(resolveInboundPrekeyRecoverySubtype(firstError), "retired_otpk_reuse");
  assert.equal(resolveInboundPrekeyRecoverySubtype(secondError), "retired_otpk_reuse");
  assert.notEqual(resolveInboundPrekeyRecoverySubtype(secondError), "missing_prekey_material");

  (crypto.subtle as { importKey: typeof crypto.subtle.importKey }).importKey = originalImportKey;
  (crypto.subtle as { deriveBits: typeof crypto.subtle.deriveBits }).deriveBits = originalDeriveBits;
  (crypto.subtle as { digest: typeof crypto.subtle.digest }).digest = originalDigest;
});
