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
${extractFunctionSource(indexHtml, "fetchConversationEnvelopesWithFallback")}
return {
  fetchConversationEnvelopesWithFallback,
};
`
)();

const { fetchConversationEnvelopesWithFallback } = bootstrap as {
  fetchConversationEnvelopesWithFallback: (
    fetchConversationEnvelopes: (senderDeviceId?: string) => Promise<{ count: number; envelopes: Array<{ envelope: { aad: { messageId: string } } }> }> ,
    preferredSenderDeviceId: string
  ) => Promise<{ count: number; envelopes: Array<{ envelope: { aad: { messageId: string } } }>; usedFallbackUnfilteredFetch: boolean }>;
};

test("regression: stale sender-device selection retries unfiltered and still returns messages from another sender device", async () => {
  const senderPrimaryDeviceId = "sender-primary";
  const senderSecondaryDeviceId = "sender-secondary";
  const staleReceiverSelectedSenderDeviceId = "sender-removed";

  const envelopesBySenderDeviceId = new Map<string, Array<{ envelope: { aad: { messageId: string } } }>>([
    [senderPrimaryDeviceId, [{ envelope: { aad: { messageId: "msg-primary" } } }]],
    [senderSecondaryDeviceId, [{ envelope: { aad: { messageId: "msg-secondary" } } }]],
  ]);

  const calls: Array<string> = [];
  const fetchConversationEnvelopes = async (senderDeviceId?: string) => {
    calls.push(senderDeviceId || "");

    if (senderDeviceId) {
      return {
        count: envelopesBySenderDeviceId.get(senderDeviceId)?.length ?? 0,
        envelopes: envelopesBySenderDeviceId.get(senderDeviceId) ?? [],
      };
    }

    const unfilteredEnvelopes = [...(envelopesBySenderDeviceId.get(senderPrimaryDeviceId) ?? []), ...(envelopesBySenderDeviceId.get(senderSecondaryDeviceId) ?? [])];
    return {
      count: unfilteredEnvelopes.length,
      envelopes: unfilteredEnvelopes,
    };
  };

  const result = await fetchConversationEnvelopesWithFallback(fetchConversationEnvelopes, staleReceiverSelectedSenderDeviceId);

  assert.deepEqual(calls, [staleReceiverSelectedSenderDeviceId, ""]);
  assert.equal(result.usedFallbackUnfilteredFetch, true);
  assert.equal(result.count, 2);
  assert.deepEqual(
    result.envelopes.map((entry) => entry.envelope.aad.messageId),
    ["msg-primary", "msg-secondary"]
  );

  const dedupedIds = new Set<string>(["msg-primary"]);
  const nonDuplicateVisibleMessages = result.envelopes.filter((entry) => !dedupedIds.has(entry.envelope.aad.messageId));
  assert.deepEqual(nonDuplicateVisibleMessages.map((entry) => entry.envelope.aad.messageId), ["msg-secondary"]);
});
