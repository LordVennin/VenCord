import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

function extractFunctionSource(file: string, functionName: string): string {
  const marker = `function ${functionName}(`;
  const asyncMarker = `async function ${functionName}(`;
  let start = file.indexOf(asyncMarker);
  if (start < 0) start = file.indexOf(marker);
  if (start < 0) throw new Error(`Unable to find ${functionName}`);
  const bodyStart = file.indexOf("{", start);
  let depth = 0;
  let end = bodyStart;
  for (; end < file.length; end += 1) {
    const char = file[end];
    if (char === "{") depth += 1;
    else if (char === "}") {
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
  "PREKEY_BRANCH_OUTCOME_SUCCEEDED",
  `
${extractFunctionSource(indexHtml, "didEffectiveSessionUsePrekeyBootstrap")}
return {
  didEffectiveSessionUsePrekeyBootstrap,
};
`
);

test("existing established prekey session keeps prekey bootstrap status during queue flush", () => {
  const { didEffectiveSessionUsePrekeyBootstrap } = bootstrap("succeeded") as {
    didEffectiveSessionUsePrekeyBootstrap: (session: unknown, ensuredResult: unknown) => boolean;
  };

  const usedPrekeyBootstrap = didEffectiveSessionUsePrekeyBootstrap(
    {
      stage: "established",
      prekeyBranchOutcome: "succeeded",
      keys: { sendKey: "a", receiveKey: "b" },
    },
    {
      // Existing session path can leave this false because no new session was created in this call.
      usedPrekeyBootstrap: false,
      createdSessionInCall: false,
    }
  );

  const flushResult = { delivered: 2 };
  const statusMessage = usedPrekeyBootstrap
    ? `Encrypted (prekey bootstrap). Delivered ${flushResult.delivered} queued message(s) to server.`
    : `Encrypted (handshake fallback). Delivered ${flushResult.delivered} queued message(s) to server.`;

  assert.equal(
    statusMessage,
    "Encrypted (prekey bootstrap). Delivered 2 queued message(s) to server.",
    "Existing established prekey sessions should not regress to handshake fallback status labels."
  );
});
