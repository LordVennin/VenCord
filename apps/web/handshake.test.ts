import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("timeout diagnostics include concrete handshakeId and sender mismatch errors are specific", () => {
  const html = readFileSync(join(process.cwd(), "index.html"), "utf8");

  assert.match(
    html,
    /return `\$\{baseMessage\} \(\$\{reason\}; handshakeId: \$\{handshakeId\}, remoteDeviceId: \$\{remoteDeviceId\}, attempts: \$\{attempts\}\)`;/,
  );
  assert.match(html, /idMismatchError\.code = "HANDSHAKE_RESPONSE_ID_MISMATCH";/);
  assert.match(html, /Handshake response missing handshakeId for \$\{handshakeId\}\./);
  assert.match(html, /Handshake response handshakeId mismatch\. expected \$\{handshakeId\}, got \$\{handshakeIdViolation\.actualHandshakeId\}\./);
});
