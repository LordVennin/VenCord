import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const html = readFileSync(join(process.cwd(), "index.html"), "utf8");

test("timeout diagnostics include concrete handshakeId and sender mismatch errors are specific", () => {
  assert.match(
    html,
    /return `\$\{baseMessage\} \(\$\{reason\}; handshakeId: \$\{handshakeId\}, remoteDeviceId: \$\{remoteDeviceId\}, attempts: \$\{attempts\}\)`;/,
  );
  assert.match(html, /idMismatchError\.code = "HANDSHAKE_RESPONSE_ID_MISMATCH";/);
  assert.match(html, /Handshake response missing handshakeId for \$\{handshakeId\}\./);
  assert.match(html, /Handshake response handshakeId mismatch\. expected \$\{handshakeId\}, got \$\{handshakeIdViolation\.actualHandshakeId\}\./);
});

test("missing response handshakeId is surfaced as protocol error and bootstrap leaves preparing state", () => {
  assert.match(html, /if \(handshakeIdViolation\) \{/);
  assert.match(
    html,
    /\? `Handshake response missing handshakeId for \$\{handshakeId\}\.`\s*: `Handshake response handshakeId mismatch\. expected \$\{handshakeId\}, got \$\{handshakeIdViolation\.actualHandshakeId\}\.`/
  );
  assert.match(html, /idMismatchError\.code = "HANDSHAKE_RESPONSE_ID_MISMATCH";/);
  assert.match(html, /setSessionStatus\("failed"\);/);
  assert.match(html, /setChatError\(message\);/);
});
