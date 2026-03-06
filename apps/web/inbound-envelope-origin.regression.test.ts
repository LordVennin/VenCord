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
${extractFunctionSource(indexHtml, "resolveEnvelopeOrigin")}
return { resolveEnvelopeOrigin };
`
)();

const { resolveEnvelopeOrigin } = bootstrap as {
  resolveEnvelopeOrigin: (entry: unknown, fallback?: string) => string;
};

test("treats missing origin/source as caller fallback and supports fresh_inbox_fetch fallback", () => {
  assert.equal(resolveEnvelopeOrigin({}, "fresh_inbox_fetch"), "fresh_inbox_fetch");
  assert.equal(resolveEnvelopeOrigin(undefined, "fresh_inbox_fetch"), "fresh_inbox_fetch");
});

test("still recognizes explicit queue or replay markers", () => {
  assert.equal(resolveEnvelopeOrigin({ origin: "queue_replay" }, "fresh_inbox_fetch"), "queue_replay");
  assert.equal(resolveEnvelopeOrigin({ source: "replay" }, "fresh_inbox_fetch"), "queue_replay");
});
