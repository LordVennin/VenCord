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
const maxEntriesMatch = indexHtml.match(/const STALE_LEGACY_PREKEY_QUARANTINE_MAX_ENTRIES = (\d+);/);
const ttlMatch = indexHtml.match(/const STALE_LEGACY_PREKEY_QUARANTINE_TTL_MS = ([^;]+);/);
const prefixMatch = indexHtml.match(/const STALE_LEGACY_PREKEY_QUARANTINE_STORAGE_PREFIX = "([^"]+)";/);
assert.ok(maxEntriesMatch);
assert.ok(ttlMatch);
assert.ok(prefixMatch);

const bootstrap = new Function(
  "window",
  "STALE_LEGACY_PREKEY_QUARANTINE_MAX_ENTRIES",
  "STALE_LEGACY_PREKEY_QUARANTINE_TTL_MS",
  "STALE_LEGACY_PREKEY_QUARANTINE_STORAGE_PREFIX",
  "normalizeOutboundQueue",
  "readStoredHandshakeSession",
  "clearStoredHandshakeSession",
  "readStoredPrekeyRecord",
  "queueDeviceKeyUpdateResetNotice",
  "LOCAL_ENCRYPTION_RESET_BANNER_MESSAGE",
  `
${extractFunctionSource(indexHtml, "getStaleLegacyPrekeyQuarantineStorageKey")}
${extractFunctionSource(indexHtml, "normalizeStaleLegacyPrekeyEnvelopeIds")}
${extractFunctionSource(indexHtml, "readPersistedStaleLegacyPrekeyEnvelopeIds")}
${extractFunctionSource(indexHtml, "savePersistedStaleLegacyPrekeyEnvelopeIds")}
${extractFunctionSource(indexHtml, "resetLocalEncryptionStateForConversationPair")}
return {
  getStaleLegacyPrekeyQuarantineStorageKey,
  readPersistedStaleLegacyPrekeyEnvelopeIds,
  savePersistedStaleLegacyPrekeyEnvelopeIds,
  resetLocalEncryptionStateForConversationPair,
};
`
);

test("reset encrypted session also clears persisted stale legacy quarantine storage", async () => {
  const storage = new Map<string, string>();
  const calls: Array<{ key: string; value: unknown }> = [];
  const fakeWindow = {
    localStorage: {
      getItem(key: string) {
        return storage.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        storage.set(key, value);
      },
      removeItem(key: string) {
        calls.push({ key, value: "removed" });
        storage.delete(key);
      },
    },
  } as any;

  const api = bootstrap(
    fakeWindow,
    Number(maxEntriesMatch?.[1]),
    Number(new Function(`return (${ttlMatch?.[1]});`)()),
    prefixMatch?.[1],
    (session: any) => session?.outboundQueue ?? [],
    async () => ({ outboundQueue: [{ state: "queued", keySessionRef: "k1" }, { state: "delivered" }] }),
    async () => undefined,
    () => ({ some: "prekey" }),
    () => undefined,
    "local encryption state reset; next send will establish a fresh session."
  ) as any;

  const storageKey = api.getStaleLegacyPrekeyQuarantineStorageKey("c1", "l1", "r1");
  storage.set(storageKey, JSON.stringify([{ id: "envelope:m1", firstSeenAtMs: Date.now(), lastSeenAtMs: Date.now(), hitCount: 1 }]));

  await api.resetLocalEncryptionStateForConversationPair("c1", "l1", "r1");

  assert.equal(storage.has(storageKey), false);
  assert.ok(calls.some((entry) => entry.key === storageKey));
});
