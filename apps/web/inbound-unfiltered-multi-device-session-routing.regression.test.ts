import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

function extractFunctionSource(file: string, functionName: string): string {
  const markers = [`async function ${functionName}(`, `function ${functionName}(`];
  const start = markers.map((marker) => file.indexOf(marker)).find((value) => value >= 0) ?? -1;
  if (start < 0) {
    throw new Error(`Unable to find ${functionName} in index.html`);
  }

  const signatureStart = file.indexOf("(", start);
  if (signatureStart < 0) {
    throw new Error(`Unable to find signature for ${functionName}`);
  }

  let signatureDepth = 0;
  let signatureEnd = -1;
  for (let index = signatureStart; index < file.length; index += 1) {
    const char = file[index];
    if (char === "(") {
      signatureDepth += 1;
    } else if (char === ")") {
      signatureDepth -= 1;
      if (signatureDepth === 0) {
        signatureEnd = index;
        break;
      }
    }
  }

  if (signatureEnd < 0) {
    throw new Error(`Unable to find end of signature for ${functionName}`);
  }

  const bodyStart = file.indexOf("{", signatureEnd);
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
${extractFunctionSource(indexHtml, "resolveInboundRemoteSenderDeviceId")}
return { resolveInboundRemoteSenderDeviceId };
`
)();

const { resolveInboundRemoteSenderDeviceId } = bootstrap as {
  resolveInboundRemoteSenderDeviceId: (entry: unknown, selectedRecipientDeviceId?: string) => string;
};

test("regression: mixed-device unfiltered fallback routes each envelope to its effective sender-device session", async () => {
  const selectedRecipientDeviceId = "sender-stale-ui-selection";
  const localDeviceId = "receiver-device";
  const conversationId = "conv-1";

  const envelopes = [
    { senderDeviceId: "sender-device-a", envelope: { aad: { messageId: "m-a" }, senderDeviceId: "sender-device-a" } },
    { senderDeviceId: "sender-device-b", envelope: { aad: { messageId: "m-b" }, senderDeviceId: "sender-device-b" } },
  ];

  const sessionStore = new Map([
    ["sender-device-a", { stage: "established", key: "session-a" }],
    ["sender-device-b", { stage: "established", key: "session-b" }],
  ]);

  const readCalls: Array<string> = [];
  const decryptCalls: Array<string> = [];

  for (const entry of envelopes) {
    const effectiveRemoteSenderDeviceId = resolveInboundRemoteSenderDeviceId(entry, selectedRecipientDeviceId);
    assert.notEqual(effectiveRemoteSenderDeviceId, selectedRecipientDeviceId);

    readCalls.push(effectiveRemoteSenderDeviceId);
    const session = sessionStore.get(effectiveRemoteSenderDeviceId);
    assert.ok(session);

    decryptCalls.push((session as { key: string }).key);
  }

  assert.deepEqual(readCalls, ["sender-device-a", "sender-device-b"]);
  assert.deepEqual(decryptCalls, ["session-a", "session-b"]);
  assert.equal(readCalls.includes(selectedRecipientDeviceId), false);
});

test("regression: rebinding fallback uses envelope senderDeviceId when top-level senderDeviceId is absent", () => {
  const selectedRecipientDeviceId = "sender-device-old";
  const reboundSenderDeviceId = "sender-device-new";

  const entry = {
    envelope: {
      senderDeviceId: reboundSenderDeviceId,
      aad: { messageId: "msg-after-rebind" },
    },
  };

  const resolved = resolveInboundRemoteSenderDeviceId(entry, selectedRecipientDeviceId);
  assert.equal(resolved, reboundSenderDeviceId);
  assert.notEqual(resolved, selectedRecipientDeviceId);
});
