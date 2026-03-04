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
  let signatureDepth = 0;
  let signatureEnd = -1;
  for (let index = signatureStart; index < file.length; index += 1) {
    const char = file[index];
    if (char === "(") signatureDepth += 1;
    if (char === ")") {
      signatureDepth -= 1;
      if (signatureDepth === 0) {
        signatureEnd = index;
        break;
      }
    }
  }

  const bodyStart = file.indexOf("{", signatureEnd);
  let depth = 0;
  let end = bodyStart;
  for (; end < file.length; end += 1) {
    const char = file[end];
    if (char === "{") depth += 1;
    if (char === "}") {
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
${extractFunctionSource(indexHtml, "getInboundCursorCommitToken")}
${extractFunctionSource(indexHtml, "commitInboundCursorIfNeeded")}
return { getInboundCursorCommitToken, commitInboundCursorIfNeeded };
`,
)();

const { getInboundCursorCommitToken, commitInboundCursorIfNeeded } = bootstrap as {
  getInboundCursorCommitToken: (nextMessagesLength: number, inboundCursorToken: string | null) => string | null;
  commitInboundCursorIfNeeded: (args: {
    conversationId: string;
    installationId: string;
    localDeviceId: string;
    cursorToken: string | null;
  }) => Promise<void>;
};

test("failed decrypt path does not emit commit token", () => {
  assert.equal(getInboundCursorCommitToken(0, "cursor-1"), null);
  assert.equal(getInboundCursorCommitToken(0, null), null);
});

test("successful decrypt emits cursor token exactly once for commit", async () => {
  const fetchCalls: Array<{ url: string; method?: string; body?: string }> = [];
  const fakeFetch = async (url: string, options?: { method?: string; body?: string }) => {
    fetchCalls.push({ url, method: options?.method, body: options?.body });
    return {
      ok: true,
      json: async () => ({}),
    };
  };

  (globalThis as { fetch: typeof fetch }).fetch = fakeFetch as typeof fetch;
  const token = getInboundCursorCommitToken(1, "cursor-1");
  await commitInboundCursorIfNeeded({
    conversationId: "conv-1",
    installationId: "inst-1",
    localDeviceId: "device-1",
    cursorToken: token,
  });

  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0]?.url ?? "", /\/conversations\/conv-1\/messages\/ack\?installationId=inst-1/);
  assert.equal(fetchCalls[0]?.method, "POST");
  assert.equal(fetchCalls[0]?.body, JSON.stringify({ cursor: "cursor-1" }));
});

test("retry after transient commit failure succeeds", async () => {
  let callCount = 0;
  const fakeFetch = async () => {
    callCount += 1;
    if (callCount === 1) {
      return {
        ok: false,
        json: async () => ({ message: "transient" }),
      };
    }

    return {
      ok: true,
      json: async () => ({}),
    };
  };

  (globalThis as { fetch: typeof fetch }).fetch = fakeFetch as typeof fetch;

  const token = getInboundCursorCommitToken(1, "cursor-retry");
  await assert.rejects(
    commitInboundCursorIfNeeded({
      conversationId: "conv-1",
      installationId: "inst-1",
      localDeviceId: "device-1",
      cursorToken: token,
    }),
    /transient/,
  );

  await assert.doesNotReject(
    commitInboundCursorIfNeeded({
      conversationId: "conv-1",
      installationId: "inst-1",
      localDeviceId: "device-1",
      cursorToken: token,
    }),
  );
  assert.equal(callCount, 2);
});
