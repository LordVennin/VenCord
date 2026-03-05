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
const bootstrap = new Function(
  `
${extractFunctionSource(indexHtml, "resolveInboundRecipientDeviceRecord")}
return { resolveInboundRecipientDeviceRecord };
`
)();

const { resolveInboundRecipientDeviceRecord } = bootstrap as {
  resolveInboundRecipientDeviceRecord: (
    effectiveRemoteSenderDeviceId: string,
    recipientDevices: Array<{ deviceId: string; fingerprint?: string }>,
    selectedRecipientDeviceId: string
  ) => { deviceId: string; fingerprint?: string } | null;
};

test("uses per-envelope sender device record when available", () => {
  const recipients = [
    { deviceId: "sender-device-selected", fingerprint: "fp-selected" },
    { deviceId: "sender-device-unfiltered", fingerprint: "fp-unfiltered" },
  ];

  const resolved = resolveInboundRecipientDeviceRecord("sender-device-unfiltered", recipients, "sender-device-selected");

  assert.equal(resolved?.deviceId, "sender-device-unfiltered");
  assert.equal(resolved?.fingerprint, "fp-unfiltered");
});

test("falls back to selected recipient record when envelope sender is unknown", () => {
  const recipients = [{ deviceId: "sender-device-selected", fingerprint: "fp-selected" }];

  const resolved = resolveInboundRecipientDeviceRecord("unknown-device", recipients, "sender-device-selected");

  assert.equal(resolved?.deviceId, "sender-device-selected");
  assert.equal(resolved?.fingerprint, "fp-selected");
});
