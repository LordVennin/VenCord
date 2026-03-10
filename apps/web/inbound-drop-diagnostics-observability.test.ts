import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

function extractFunctionSource(file: string, functionName: string): string {
  const markers = [`async function ${functionName}(`, `function ${functionName}(`];
  const start = markers.map((marker) => file.indexOf(marker)).find((value) => value >= 0) ?? -1;
  if (start < 0) throw new Error(`Unable to find ${functionName}`);

  const paramsStart = file.indexOf("(", start);
  if (paramsStart < 0) {
    throw new Error(`Unable to find parameter list for ${functionName}`);
  }

  let paramsDepth = 0;
  let paramsEnd = paramsStart;
  for (; paramsEnd < file.length; paramsEnd += 1) {
    const char = file[paramsEnd];
    if (char === "(") {
      paramsDepth += 1;
    } else if (char === ")") {
      paramsDepth -= 1;
      if (paramsDepth === 0) {
        paramsEnd += 1;
        break;
      }
    }
  }

  const bodyStart = file.indexOf("{", paramsEnd);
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
const INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_RECORD = "missing_signed_prekey_record";
const INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_PRIVATE = "missing_signed_prekey_private";
const INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_OTPK_PRIVATE = "missing_otpk_private";
const INBOUND_PREKEY_RECOVERY_SUBTYPE_RETIRED_OTPK_REUSE = "retired_otpk_reuse";
const INBOUND_PREKEY_TRACKED_MISSING_PREKEY_SUBTYPES = [
  INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_RECORD,
  INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_SIGNED_PREKEY_PRIVATE,
  INBOUND_PREKEY_RECOVERY_SUBTYPE_MISSING_OTPK_PRIVATE,
  INBOUND_PREKEY_RECOVERY_SUBTYPE_RETIRED_OTPK_REUSE,
];
const INBOUND_QUARANTINE_PAIR_MAX_ENTRIES = 500;
const INBOUND_QUARANTINE_PAIR_TTL_MS = 1000 * 60 * 15;
${extractFunctionSource(indexHtml, "buildInboundQuarantinePairKey")}
${extractFunctionSource(indexHtml, "normalizeInboundQuarantineBookkeeping")}
${extractFunctionSource(indexHtml, "recordInboundQuarantinePair")}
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
  getInboundDropDiagnostics: (session: unknown) => {
    dropCounters: {
      replay: number;
      quarantine: number;
      quarantine_missing_prekey_material: number;
      quarantine_missing_signed_prekey_record: number;
      quarantine_missing_signed_prekey_private: number;
      quarantine_missing_otpk_private: number;
      quarantine_retired_otpk_reuse: number;
      quarantine_legacy_strict_schema: number;
      quarantine_recovery_unresolved: number;
      missing_signed_prekey_record: number;
      missing_signed_prekey_private: number;
      missing_otpk_private: number;
      retired_otpk_reuse: number;
      decrypt: number;
      senderFilterMiss: number;
    };
    lastStatus: string;
  };
  incrementInboundDropCounter: (
    dropCounters: {
      replay: number;
      quarantine: number;
      quarantine_missing_prekey_material: number;
      quarantine_missing_signed_prekey_record: number;
      quarantine_missing_signed_prekey_private: number;
      quarantine_missing_otpk_private: number;
      quarantine_retired_otpk_reuse: number;
      quarantine_legacy_strict_schema: number;
      quarantine_recovery_unresolved: number;
      missing_signed_prekey_record: number;
      missing_signed_prekey_private: number;
      missing_otpk_private: number;
      retired_otpk_reuse: number;
      decrypt: number;
      senderFilterMiss: number;
    },
    reason: string
  ) => void;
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
    quarantine_missing_prekey_material: 0,
    quarantine_missing_signed_prekey_record: 0,
    quarantine_missing_signed_prekey_private: 0,
    quarantine_missing_otpk_private: 0,
    quarantine_retired_otpk_reuse: 0,
    quarantine_legacy_strict_schema: 0,
    quarantine_recovery_unresolved: 0,
    missing_signed_prekey_record: 0,
    missing_signed_prekey_private: 0,
    missing_otpk_private: 0,
    retired_otpk_reuse: 0,
    quarantineEvents: 1,
    decrypt: 1,
    senderFilterMiss: 1,
  });
});

test("drop status badge is compact and includes all counters", () => {
  const status = buildInboundDropStatusBadge({ replay: 1, quarantine: 2, decrypt: 0, senderFilterMiss: 3 });
  assert.equal(status, "Inbound drops: replay=1 quarantine_unique=2 quarantine_events=2 decrypt=0 sender_filter_miss=3");
});

test("quarantine subreasons increment and dominant reason is rendered", () => {
  const diagnostics = getInboundDropDiagnostics({});

  incrementInboundDropCounter(diagnostics.dropCounters, "quarantine_missing_signed_prekey_private", {
    quarantineReasonSubtype: "missing_signed_prekey_private",
  });
  incrementInboundDropCounter(diagnostics.dropCounters, "quarantine_retired_otpk_reuse", {
    quarantineReasonSubtype: "retired_otpk_reuse",
  });
  incrementInboundDropCounter(diagnostics.dropCounters, "quarantine_retired_otpk_reuse", {
    quarantineReasonSubtype: "retired_otpk_reuse",
  });

  assert.equal(diagnostics.dropCounters.quarantine, 3);
  assert.equal(diagnostics.dropCounters.quarantine_missing_signed_prekey_private, 1);
  assert.equal(diagnostics.dropCounters.quarantine_retired_otpk_reuse, 2);
  assert.equal(diagnostics.dropCounters.missing_signed_prekey_private, 1);
  assert.equal(diagnostics.dropCounters.retired_otpk_reuse, 2);

  const status = buildInboundDropStatusBadge(diagnostics.dropCounters);
  assert.equal(
    status,
    "Inbound drops: replay=0 quarantine_unique=3 quarantine_events=3 decrypt=0 sender_filter_miss=0 quarantine_top=retired_otpk_reuse:2"
  );
});

test("UI diagnostic status is shown only for envelope-returned empty-decrypt polls", () => {
  const status = "Inbound drops: replay=1 quarantine_unique=2 quarantine_events=2 decrypt=0 sender_filter_miss=0";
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
        quarantine_missing_prekey_material: 2,
        quarantine_missing_signed_prekey_record: 1,
        quarantine_missing_signed_prekey_private: 2,
        quarantine_missing_otpk_private: 1,
        quarantine_retired_otpk_reuse: 1,
        quarantine_legacy_strict_schema: 1,
        quarantine_recovery_unresolved: 1,
        missing_signed_prekey_record: 1,
        missing_signed_prekey_private: 2,
        missing_otpk_private: 1,
        retired_otpk_reuse: 1,
        decrypt: 6,
        senderFilterMiss: 7,
      },
      lastStatus: "Inbound drops: replay=4 quarantine_unique=5 quarantine_events=8 decrypt=6 sender_filter_miss=7 quarantine_top=missing_signed_prekey_private:2",
      lastUpdatedAt: 1700000000000,
    },
  });

  assert.deepEqual(diagnostics.dropCounters, {
    replay: 4,
    quarantine: 5,
    quarantine_missing_prekey_material: 2,
    quarantine_missing_signed_prekey_record: 1,
    quarantine_missing_signed_prekey_private: 2,
    quarantine_missing_otpk_private: 1,
    quarantine_retired_otpk_reuse: 1,
    quarantine_legacy_strict_schema: 1,
    quarantine_recovery_unresolved: 1,
    missing_signed_prekey_record: 1,
    missing_signed_prekey_private: 2,
    missing_otpk_private: 1,
    retired_otpk_reuse: 1,
    quarantineEvents: 5,
    decrypt: 6,
    senderFilterMiss: 7,
  });
  assert.match(diagnostics.lastStatus, /Inbound drops: replay=4/);
});
