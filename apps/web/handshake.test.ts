import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const html = readFileSync(join(process.cwd(), "index.html"), "utf8");

test("protocol helpers enforce canonical handshake payload fields", () => {
  assert.match(html, /function validateHandshakeProtocolPayload\(payload, expectedStage\) \{/);
  assert.match(html, /Handshake payload missing required version\./);
  assert.match(html, /Handshake payload missing required identifiers\./);
  assert.match(html, /HANDSHAKE_PROTOCOL_ERROR/);
});

test("timeout diagnostics include concrete handshakeId and sender mismatch errors are specific", () => {
  assert.match(
    html,
    /return `\$\{baseMessage\} \(\$\{reason\}; phase: \$\{lastObservedPhase\}; handshakeId: \$\{handshakeId\}, remoteDeviceId: \$\{remoteDeviceId\}, attempts: \$\{attempts\}\)`;/,
  );
  assert.match(html, /protocolCode: "HANDSHAKE_RESPONSE_ID_MISMATCH"/);
  assert.match(html, /Handshake response missing handshakeId for \$\{handshakeId\}\./);
  assert.match(html, /Handshake response handshakeId mismatch\. expected \$\{handshakeId\}, got \$\{handshakeIdViolation\.actualHandshakeId\}\./);
});

test("missing response handshakeId is surfaced as protocol error and bootstrap leaves preparing state", () => {
  assert.match(html, /if \(handshakeIdViolation\) \{/);
  assert.match(
    html,
    /\? `Handshake response missing handshakeId for \$\{handshakeId\}\.`\s*: `Handshake response handshakeId mismatch\. expected \$\{handshakeId\}, got \$\{handshakeIdViolation\.actualHandshakeId\}\.`/
  );
  assert.match(html, /if \(isHandshakeProtocolError\(error\)\) \{/);
  assert.match(html, /setSessionStatus\("failed"\);/);
  assert.match(html, /setChatError\(message\);/);
});

test("response event post is blocked when responsePayload.handshakeId is missing", () => {
  assert.match(html, /const responsePayloadHandshakeId = typeof payload\?\.payload\?\.handshakeId === "string" \? payload\.payload\.handshakeId\.trim\(\) : "";/);
  assert.match(html, /if \(!responseHandshakeId \|\| !responsePayloadHandshakeId\) \{/);
});


test("bootstrap + responder orchestration enforces idempotency, single-flight, and persisted diagnostics", () => {
  assert.match(html, /const bootstrapSingleFlightRef = React\.useRef\(new Map\(\)\);/);
  assert.match(html, /const processedHandshakeIdsRef = React\.useRef\(readProcessedHandshakeIds\(\)\);/);
  assert.match(html, /persistProcessedHandshakeIds\(processedHandshakeIdsRef\.current\);/);
  assert.match(html, /const HANDSHAKE_RESPONSE_MAX_RETRY_ATTEMPTS = 8;/);
  assert.match(html, /if \(elapsedFromCreatedAt > HANDSHAKE_RESPONSE_MAX_RETRY_WINDOW_MS \|\| timeoutAttempt >= HANDSHAKE_RESPONSE_MAX_RETRY_ATTEMPTS\) \{/);
  assert.match(html, /while \(isCurrentRun\(\) && elapsedMs <= HANDSHAKE_RESPONSE_MAX_RETRY_WINDOW_MS && attempt < HANDSHAKE_RESPONSE_MAX_RETRY_ATTEMPTS\) \{/);
  assert.match(html, /markHandshakeProcessed\(conversationId, senderDeviceId, handshakeId\);/);
  assert.match(html, /processedHandshakeIdsRef\.current\.delete\(getHandshakeProcessKey\(conversationId, senderDeviceId, handshakeId\)\);/);
  assert.match(html, /diagnostics: \{\s*handshakeId: pendingRecord\.handshakeId,\s*attempts: timeoutAttempt,\s*lastInitEventAt,\s*lastResponseEventAt,\s*lastFallbackResponseEventAt,\s*lastObservedPhase:/);
  assert.match(html, /stage: "failed"/);
});

test("timeout reason text distinguishes missing responder acknowledgment", () => {
  assert.match(html, /return "Init was posted, but peer response worker never acknowledged";/);
  assert.match(html, /return "Init event not yet observed by peer device responder";/);
});


test("handshake diagnostics phases are recorded for sender and recipient and surfaced in debug panel", () => {
  assert.match(html, /phase: "init_posted"/);
  assert.match(html, /phase: "response_seen"/);
  assert.match(html, /phase: "response_applied"/);
  assert.match(html, /phase: "init_seen"/);
  assert.match(html, /phase: "response_posted"/);
  assert.match(html, /resolveHandshakeLastObservedPhase\(/);
  assert.match(html, /Last 5 events for active conversation/);
});
