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
  "conversationId",
  "normalizeOutboundQueue",
  "saveStoredHandshakeSession",
  "ensureEstablishedSession",
  "flushQueuedOutboundMessages",
  "isRecoverableSessionErrorMessage",
  `
${extractFunctionSource(indexHtml, "extractOutboundPrekeyBootstrapSuffix")}
${extractFunctionSource(indexHtml, "getOutboundBootstrapStuckDetails")}
${extractFunctionSource(indexHtml, "queueContainsRecoverableFailure")}
${extractFunctionSource(indexHtml, "flushQueueWithSessionRecovery")}
return {
  getOutboundBootstrapStuckDetails,
  flushQueueWithSessionRecovery,
};
`
);

test("sender guard detects stale prekey bootstrap refs, resets session, and retries once with non-bootstrap context", async () => {
  const savedSessions: any[] = [];
  const ensureCalls: any[] = [];
  const flushCalls: any[] = [];

  const normalizeOutboundQueue = (session: any) => (Array.isArray(session?.outboundQueue) ? session.outboundQueue : []);

  const api = bootstrap(
    "conv-1",
    normalizeOutboundQueue,
    async (_conversationId: string, _localDeviceId: string, _remoteDeviceId: string, session: any) => {
      savedSessions.push(session);
    },
    async (_localDeviceId: string, _remoteDeviceId: string, _remotePublicJwk: unknown, _installationId: string, options: any) => {
      ensureCalls.push(options);
      return {
        session: {
          stage: "established",
          handshakeId: "hs-fresh",
          outboundQueue: [
            { state: "queued", keySessionRef: "hs-fresh:epoch:0", messageId: "m1" },
            { state: "queued", keySessionRef: "hs-fresh:epoch:0", messageId: "m2" },
          ],
        },
      };
    },
    async (_conversationId: string, _localDeviceId: string, _remoteDeviceId: string, _installationId: string, session: any) => {
      flushCalls.push(session);
      return {
        delivered: 2,
        failed: 0,
        pending: 0,
        session,
      };
    },
    () => false
  ) as {
    getOutboundBootstrapStuckDetails: (session: any) => { isBootstrapStuck: boolean; consecutiveCount: number; keySessionRefSuffix: string };
    flushQueueWithSessionRecovery: (...args: any[]) => Promise<any>;
  };

  const staleSession = {
    stage: "established",
    handshakeId: "prekey:x25519:remote-1:17",
    outboundQueue: [
      { state: "queued", keySessionRef: "prekey:x25519:remote-1:17:spk:17:otpk:31", messageId: "m1" },
      { state: "queued", keySessionRef: "prekey:x25519:remote-1:17:spk:17:otpk:31", messageId: "m2" },
    ],
  };

  const stuckDetails = api.getOutboundBootstrapStuckDetails(staleSession);
  assert.equal(stuckDetails.isBootstrapStuck, true);
  assert.equal(stuckDetails.keySessionRefSuffix, ":spk:17:otpk:31");

  const result = await api.flushQueueWithSessionRecovery("local-1", "remote-1", {}, "inst-1", {
    recipientUsername: "alice",
    messageId: "m2",
    session: staleSession,
  });

  assert.equal(savedSessions.length, 1, "bootstrap-stuck recovery should persist a controlled stale reset before ensure");
  assert.equal(ensureCalls.length, 1, "bootstrap-stuck recovery should establish exactly one fresh session context");
  assert.equal(ensureCalls[0].forceDisablePrekeyBootstrap, true, "guard must force handshake fallback for the recovery attempt");
  assert.equal(flushCalls.length, 1, "guard should retry queued send exactly once after reset");
  assert.equal(flushCalls[0].handshakeId, "hs-fresh");
  assert.equal(flushCalls[0].outboundQueue[0].keySessionRef.startsWith("prekey:"), false);
  assert.equal(result.delivered, 2);
  assert.equal(result.bootstrapStuckRecovery, true);
});
