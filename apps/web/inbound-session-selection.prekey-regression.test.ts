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
const bootstrap = new Function(
  `
${extractFunctionSource(indexHtml, "readStoredPrekeyRecord")}
${extractFunctionSource(indexHtml, "buildPrekeySessionRefSuffix")}
${extractFunctionSource(indexHtml, "buildExpectedInboundPrekeySessionRefPrefix")}
${extractFunctionSource(indexHtml, "doesEstablishedSessionMatchInboundPrekeyContext")}
return {
  doesEstablishedSessionMatchInboundPrekeyContext,
};
`
)();

const { doesEstablishedSessionMatchInboundPrekeyContext } = bootstrap as {
  doesEstablishedSessionMatchInboundPrekeyContext: (session: unknown, inboundPrekeyMetadata: unknown) => boolean;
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
