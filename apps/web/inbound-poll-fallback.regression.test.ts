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
${extractFunctionSource(indexHtml, "buildInboundEmptyFetchDiagnostic")}
return {
  fetchConversationEnvelopesWithFallback,
  buildInboundEmptyFetchDiagnostic,
};
`
)();

const { fetchConversationEnvelopesWithFallback, buildInboundEmptyFetchDiagnostic } = bootstrap as {
  fetchConversationEnvelopesWithFallback: (
    fetchConversationEnvelopes: (senderDeviceId?: string) => Promise<{ count: number; envelopes: Array<{ envelope: { aad: { messageId: string } } }> }> ,
    preferredSenderDeviceId: string,
    options?: { preferUnfilteredFirst?: boolean }
  ) => Promise<{ count: number; envelopes: Array<{ envelope: { aad: { messageId: string } } }>; modeUsed: "filtered" | "unfiltered"; usedFallbackUnfilteredFetch: boolean }>;
  buildInboundEmptyFetchDiagnostic: (args: {
    envelopeCount: number;
    hasDeliveredBadge: boolean;
    conversationId: string;
    selectedSenderDeviceId: string;
    localDeviceId: string;
    usedFallbackUnfilteredFetch: boolean;
  }) =>
    | {
        debugStatus: string;
        uiHint: string;
        debugPayload: {
          conversationId: string;
          selectedSenderDeviceId: string;
          localDeviceId: string;
          hasDeliveredBadge: boolean;
          usedFallbackUnfilteredFetch: boolean;
          envelopeCount: number;
        };
      }
    | null;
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
  assert.equal(result.modeUsed, "unfiltered");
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

test("diagnostic: empty inbound results with delivered badge include filter context and tester hint", () => {
  const diagnostic = buildInboundEmptyFetchDiagnostic({
    envelopeCount: 0,
    hasDeliveredBadge: true,
    conversationId: "conv-123",
    selectedSenderDeviceId: "sender-device-5",
    localDeviceId: "local-device-9",
    usedFallbackUnfilteredFetch: true,
  });

  assert.ok(diagnostic);
  assert.equal(
    diagnostic.debugStatus,
    "Inbox empty after poll (conversationId=conv-123, senderDeviceFilter=sender-device-5, unfilteredRetry=yes)."
  );
  assert.equal(diagnostic.uiHint, "No envelopes for selected sender device; try unfiltered inbox fetch.");
  assert.deepEqual(diagnostic.debugPayload, {
    conversationId: "conv-123",
    selectedSenderDeviceId: "sender-device-5",
    localDeviceId: "local-device-9",
    hasDeliveredBadge: true,
    usedFallbackUnfilteredFetch: true,
    envelopeCount: 0,
  });
});

test("diagnostic: non-empty or no-delivered-badge results do not emit empty-inbox diagnostic", () => {
  assert.equal(
    buildInboundEmptyFetchDiagnostic({
      envelopeCount: 1,
      hasDeliveredBadge: true,
      conversationId: "conv-123",
      selectedSenderDeviceId: "sender-device-5",
      localDeviceId: "local-device-9",
      usedFallbackUnfilteredFetch: false,
    }),
    null
  );
  assert.equal(
    buildInboundEmptyFetchDiagnostic({
      envelopeCount: 0,
      hasDeliveredBadge: false,
      conversationId: "conv-123",
      selectedSenderDeviceId: "sender-device-5",
      localDeviceId: "local-device-9",
      usedFallbackUnfilteredFetch: false,
    }),
    null
  );
});


test("regression: delivered empty streak path defaults to unfiltered mode and still receives sender-device mismatch messages", async () => {
  const selectedRecipientDeviceId = "sender-device-1";
  const actualSenderDeviceId = "sender-device-2";

  const calls: Array<string> = [];
  const fetchConversationEnvelopes = async (senderDeviceId?: string) => {
    calls.push(senderDeviceId || "");

    if (senderDeviceId) {
      return {
        count: 0,
        envelopes: [],
      };
    }

    return {
      count: 1,
      envelopes: [{ envelope: { aad: { messageId: "msg-from-device-2" } } }],
    };
  };

  const result = await fetchConversationEnvelopesWithFallback(fetchConversationEnvelopes, selectedRecipientDeviceId, {
    preferUnfilteredFirst: true,
  });

  assert.deepEqual(calls, [""]);
  assert.equal(result.modeUsed, "unfiltered");
  assert.equal(result.usedFallbackUnfilteredFetch, false);
  assert.equal(result.count, 1);
  assert.deepEqual(result.envelopes.map((entry) => entry.envelope.aad.messageId), ["msg-from-device-2"]);
  assert.notEqual(selectedRecipientDeviceId, actualSenderDeviceId);
});
