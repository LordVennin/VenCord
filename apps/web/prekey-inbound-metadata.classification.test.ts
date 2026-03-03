import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

function extractFunctionSource(file: string, functionName: string): string {
  const marker = `function ${functionName}(`;
  const start = file.indexOf(marker);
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
const strictVersionMatch = indexHtml.match(/const PREKEY_ENVELOPE_METADATA_STRICT_VERSION = (\d+);/);
assert.ok(strictVersionMatch, "strict metadata version constant must exist");

const bootstrap = new Function(
  "PREKEY_ENVELOPE_METADATA_STRICT_VERSION",
  `
${extractFunctionSource(indexHtml, "extractSignedPrekeyKeyIdFromSessionRef")}
${extractFunctionSource(indexHtml, "extractOneTimePrekeyKeyIdFromSessionRef")}
${extractFunctionSource(indexHtml, "getInboundPrekeyBootstrapMetadata")}
${extractFunctionSource(indexHtml, "isLegacyInvalidStrictPrekeyEnvelope")}
return {
  getInboundPrekeyBootstrapMetadata,
  isLegacyInvalidStrictPrekeyEnvelope,
};
`
)(Number(strictVersionMatch[1]));

const { getInboundPrekeyBootstrapMetadata, isLegacyInvalidStrictPrekeyEnvelope } = bootstrap as {
  getInboundPrekeyBootstrapMetadata: (envelope: unknown) => any;
  isLegacyInvalidStrictPrekeyEnvelope: (metadata: unknown) => boolean;
};

test("prekey keySessionRef without strict metadata is explicitly classified as legacy", () => {
  const metadata = getInboundPrekeyBootstrapMetadata({
    keySessionRef: "session-a:epoch:0:spk:17",
    aad: { messageId: "m-legacy" },
    metadata: {},
  });

  assert.equal(metadata.indicated, true);
  assert.equal(metadata.strictMetadataVersion, null);
  assert.equal(metadata.metadataClass, "legacy_prekey_metadata");
  assert.equal(isLegacyInvalidStrictPrekeyEnvelope(metadata), false);
});

test("strict metadata version + missing establishedSession is a hard schema error", () => {
  const metadata = getInboundPrekeyBootstrapMetadata({
    keySessionRef: "session-a:epoch:0:spk:17",
    aad: { messageId: "m-strict-missing" },
    metadata: {
      prekeyMetadataVersion: 1,
      prekey: {
        metadataVersion: 1,
        algorithm: "x25519",
        senderEphemeralPublicKey: "base64-pub",
        signedPrekeyKeyId: 17,
      },
    },
  });

  assert.equal(metadata.metadataClass, "strict_prekey_metadata");
  assert.equal(metadata.shouldEnforceStrictMetadata, true);
  assert.equal(metadata.establishedSession, null);
  assert.equal(isLegacyInvalidStrictPrekeyEnvelope(metadata), true);
});

test("strict metadata version + full establishedSession schema takes success path", () => {
  const metadata = getInboundPrekeyBootstrapMetadata({
    keySessionRef: "session-a:epoch:0:spk:17:otpk:33",
    aad: { messageId: "m-strict-valid" },
    metadata: {
      prekeyMetadataVersion: 1,
      prekey: {
        metadataVersion: 1,
        establishedSession: {
          metadataVersion: 1,
          algorithm: "x25519",
          senderEphemeralPublicKey: "base64-pub",
          signedPrekeyKeyId: 17,
          oneTimePrekeyKeyId: 33,
        },
      },
    },
  });

  assert.equal(metadata.metadataClass, "strict_prekey_metadata");
  assert.equal(metadata.shouldEnforceStrictMetadata, true);
  assert.equal(metadata.establishedSession?.algorithm, "x25519");
  assert.equal(metadata.signedPrekeyKeyId, 17);
  assert.equal(metadata.oneTimePrekeyKeyId, 33);
  assert.equal(isLegacyInvalidStrictPrekeyEnvelope(metadata), false);
});
