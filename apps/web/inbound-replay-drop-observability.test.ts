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
  `
const MAX_REPLAY_DROP_DIAGNOSTIC_ENTRIES = 10;
${extractFunctionSource(indexHtml, "isReplayCounterRejectionMessage")}
${extractFunctionSource(indexHtml, "buildReplayDropStatusLine")}
${extractFunctionSource(indexHtml, "recordInboundReplayDrop")}
return {
  isReplayCounterRejectionMessage,
  buildReplayDropStatusLine,
  recordInboundReplayDrop,
};
`
);

test("replay drop diagnostics produce explicit status line and persisted metadata payload", () => {
  const { isReplayCounterRejectionMessage, recordInboundReplayDrop } = bootstrap() as {
    isReplayCounterRejectionMessage: (message: string) => boolean;
    recordInboundReplayDrop: (
      replayDropDiagnostics: unknown,
      envelope: unknown,
      session: unknown,
      localReplayDropCount: number,
      consecutiveReplayDropCount: number
    ) => {
      statusLine: string;
      replayDropDiagnostics: { totalDrops: number; consecutiveDrops: number; recentDrops: Array<{ messageId: string }> };
    };
  };

  assert.equal(isReplayCounterRejectionMessage("Replay rejection: duplicate or stale message counter."), true);

  const report = recordInboundReplayDrop(
    { totalDrops: 4, consecutiveDrops: 1, recentDrops: [] },
    {
      aad: { messageId: "msg-17" },
      keySessionRef: "session:alpha",
      ratchet: { messageCounter: 7 },
    },
    {
      ratchet: { receiveCounter: 6 },
    },
    2,
    2
  );

  assert.match(report.statusLine, /\[inbound-replay-drop\] messageId=msg-17 keySessionRef=session:alpha counter=7 localReceiveCounter=6 localReplayDropCount=2/);
  assert.equal(report.replayDropDiagnostics.totalDrops, 5);
  assert.equal(report.replayDropDiagnostics.consecutiveDrops, 2);
  assert.equal(report.replayDropDiagnostics.recentDrops[0]?.messageId, "msg-17");
});
