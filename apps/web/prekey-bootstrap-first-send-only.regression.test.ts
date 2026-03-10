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
  "CANONICAL_PREKEY_ALGORITHM",
  "PREKEY_BRANCH_OUTCOME_SUCCEEDED",
  `
${extractFunctionSource(indexHtml, "readStoredPrekeyRecord")}
${extractFunctionSource(indexHtml, "buildQueuedPrekeyBootstrapMetadata")}
return {
  buildQueuedPrekeyBootstrapMetadata,
};
`
)(Number(strictVersionMatch[1]), "x25519", "prekey_succeeded");

const { buildQueuedPrekeyBootstrapMetadata } = bootstrap as {
  buildQueuedPrekeyBootstrapMetadata: (session: unknown) => any;
};

test("prekey bootstrap metadata is only emitted before first encrypted send", () => {
  const baseSession = {
    prekeyBranchOutcome: "prekey_succeeded",
    ratchet: { sendCounter: 0 },
    prekeyRecord: {
      recipientDeviceId: "device-b",
      senderEphemeralPublicKey: "ephemeral-key",
      signedPrekeyKeyId: 7,
      oneTimePrekeyKeyId: 11,
      claimId: "claim-12345678",
    },
  };

  const beforeFirstSend = buildQueuedPrekeyBootstrapMetadata(baseSession);
  assert.equal(beforeFirstSend?.signedPrekeyKeyId, 7);
  assert.equal(beforeFirstSend?.oneTimePrekeyKeyId, 11);

  const afterFirstSend = buildQueuedPrekeyBootstrapMetadata({
    ...baseSession,
    ratchet: { sendCounter: 1 },
  });
  assert.equal(afterFirstSend, null);
});
