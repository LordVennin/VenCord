import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

function extractFunctionSource(file: string, functionName: string): string {
  const markers = [`async function ${functionName}(`, `function ${functionName}(`];
  const start = markers.map((marker) => file.indexOf(marker)).find((value) => value >= 0) ?? -1;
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
  `
${extractFunctionSource(indexHtml, "getInboundDropDiagnostics")}
${extractFunctionSource(indexHtml, "incrementInboundDropCounter")}
${extractFunctionSource(indexHtml, "buildInboundDropStatusBadge")}
${extractFunctionSource(indexHtml, "shouldShowInboundDropStatusBadge")}
return {
  getInboundDropDiagnostics,
  incrementInboundDropCounter,
  buildInboundDropStatusBadge,
  shouldShowInboundDropStatusBadge,
};
`
)();

const { getInboundDropDiagnostics, incrementInboundDropCounter, buildInboundDropStatusBadge, shouldShowInboundDropStatusBadge } = bootstrap as {
  getInboundDropDiagnostics: (session: unknown) => { dropCounters: { replay: number; quarantine: number; decrypt: number; senderFilterMiss: number }; lastStatus: string };
  incrementInboundDropCounter: (dropCounters: { replay: number; quarantine: number; decrypt: number; senderFilterMiss: number }, reason: string) => void;
  buildInboundDropStatusBadge: (dropCounters: unknown) => string;
  shouldShowInboundDropStatusBadge: (nextMessagesLength: number, envelopeCount: number, inboundDropStatusBadge: string) => boolean;
};

test("drop counters increment for known inbound branches", () => {
  const diagnostics = getInboundDropDiagnostics({});
  incrementInboundDropCounter(diagnostics.dropCounters, "replay");
  incrementInboundDropCounter(diagnostics.dropCounters, "quarantine");
  incrementInboundDropCounter(diagnostics.dropCounters, "decrypt");
  incrementInboundDropCounter(diagnostics.dropCounters, "senderFilterMiss");

  assert.deepEqual(diagnostics.dropCounters, {
    replay: 1,
    quarantine: 1,
    decrypt: 1,
    senderFilterMiss: 1,
  });
});

test("drop status badge is compact and includes all counters", () => {
  const status = buildInboundDropStatusBadge({ replay: 1, quarantine: 2, decrypt: 0, senderFilterMiss: 3 });
  assert.equal(status, "Inbound drops: replay=1 quarantine=2 decrypt=0 sender_filter_miss=3");
});

test("UI diagnostic status is shown only for envelope-returned empty-decrypt polls", () => {
  const status = "Inbound drops: replay=1 quarantine=2 decrypt=0 sender_filter_miss=0";
  assert.equal(shouldShowInboundDropStatusBadge(0, 2, status), true);
  assert.equal(shouldShowInboundDropStatusBadge(1, 2, status), false);
  assert.equal(shouldShowInboundDropStatusBadge(0, 0, status), false);
  assert.equal(shouldShowInboundDropStatusBadge(0, 2, ""), false);
});

test("persisted inbound diagnostics metadata is normalized", () => {
  const diagnostics = getInboundDropDiagnostics({
    inboundDropDiagnostics: {
      dropCounters: {
        replay: 4,
        quarantine: 5,
        decrypt: 6,
        senderFilterMiss: 7,
      },
      lastStatus: "Inbound drops: replay=4 quarantine=5 decrypt=6 sender_filter_miss=7",
      lastUpdatedAt: 1700000000000,
    },
  });

  assert.deepEqual(diagnostics.dropCounters, {
    replay: 4,
    quarantine: 5,
    decrypt: 6,
    senderFilterMiss: 7,
  });
  assert.match(diagnostics.lastStatus, /Inbound drops: replay=4/);
});
