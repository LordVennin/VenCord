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
${extractFunctionSource(indexHtml, "fetchConversationEnvelopesWithFallback")}
${extractFunctionSource(indexHtml, "shouldIncrementInboundFallbackBadge")}
return { fetchConversationEnvelopesWithFallback, shouldIncrementInboundFallbackBadge };
`
)();

const { fetchConversationEnvelopesWithFallback, shouldIncrementInboundFallbackBadge } = bootstrap as {
  fetchConversationEnvelopesWithFallback: (
    fetchConversationEnvelopes: (senderDeviceId?: string) => Promise<{ count: number; envelopes: Array<{ envelope: { aad: { messageId: string } } }> }>,
    preferredSenderDeviceId: string,
    options?: { preferUnfilteredFirst?: boolean }
  ) => Promise<{ count: number; envelopes: Array<{ envelope: { aad: { messageId: string } } }>; modeUsed: "filtered" | "unfiltered"; usedFallbackUnfilteredFetch: boolean }>;
  shouldIncrementInboundFallbackBadge: (params: {
    usedFallbackUnfilteredFetch: boolean;
    envelopeCount: number;
    senderFilterMissCountBefore: number;
    senderFilterMissCountAfter: number;
  }) => boolean;
};

test("regression: device rebinding still allows inbound after selecting conversation again", async () => {
  const staleSenderDeviceId = "sender-device-old";
  const reboundSenderDeviceId = "sender-device-new";

  const messageByDevice: Record<string, Array<{ envelope: { aad: { messageId: string } } }>> = {
    [reboundSenderDeviceId]: [{ envelope: { aad: { messageId: "msg-after-rebind" } } }],
  };

  const firstSelectionCalls: string[] = [];
  const firstSelectionFetcher = async (senderDeviceId?: string) => {
    firstSelectionCalls.push(senderDeviceId || "");
    if (senderDeviceId) {
      return { count: messageByDevice[senderDeviceId]?.length ?? 0, envelopes: messageByDevice[senderDeviceId] ?? [] };
    }
    return { count: messageByDevice[reboundSenderDeviceId].length, envelopes: messageByDevice[reboundSenderDeviceId] };
  };

  const firstSelectionResult = await fetchConversationEnvelopesWithFallback(firstSelectionFetcher, staleSenderDeviceId);
  assert.deepEqual(firstSelectionCalls, [staleSenderDeviceId, ""]);
  assert.equal(firstSelectionResult.count, 1);
  assert.equal(firstSelectionResult.modeUsed, "unfiltered");

  const secondSelectionCalls: string[] = [];
  const secondSelectionFetcher = async (senderDeviceId?: string) => {
    secondSelectionCalls.push(senderDeviceId || "");
    if (senderDeviceId) {
      return { count: messageByDevice[senderDeviceId]?.length ?? 0, envelopes: messageByDevice[senderDeviceId] ?? [] };
    }
    return { count: messageByDevice[reboundSenderDeviceId].length, envelopes: messageByDevice[reboundSenderDeviceId] };
  };

  const secondSelectionResult = await fetchConversationEnvelopesWithFallback(secondSelectionFetcher, reboundSenderDeviceId);
  assert.deepEqual(secondSelectionCalls, [reboundSenderDeviceId]);
  assert.equal(secondSelectionResult.count, 1);
  assert.equal(secondSelectionResult.modeUsed, "filtered");
  assert.deepEqual(secondSelectionResult.envelopes.map((entry) => entry.envelope.aad.messageId), ["msg-after-rebind"]);
});


test("fallback badge: fallback-used + zero envelopes does not increment", () => {
  const shouldIncrement = shouldIncrementInboundFallbackBadge({
    usedFallbackUnfilteredFetch: true,
    envelopeCount: 0,
    senderFilterMissCountBefore: 7,
    senderFilterMissCountAfter: 7,
  });

  assert.equal(shouldIncrement, false);
});

test("fallback badge: fallback-used + envelopes found increments", () => {
  const shouldIncrement = shouldIncrementInboundFallbackBadge({
    usedFallbackUnfilteredFetch: true,
    envelopeCount: 1,
    senderFilterMissCountBefore: 7,
    senderFilterMissCountAfter: 8,
  });

  assert.equal(shouldIncrement, true);
});
