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
${extractFunctionSource(indexHtml, "normalizeLocalPrekeyMaintenanceState")}
${extractFunctionSource(indexHtml, "validateLocalPrekeyStateConsistency")}
return {
  validateLocalPrekeyStateConsistency,
};
`
)();

const { validateLocalPrekeyStateConsistency } = bootstrap as {
  validateLocalPrekeyStateConsistency: (
    state: unknown,
    options: { currentSignedPrekeyKeyId?: number; activeOneTimePrekeyKeyIds?: number[] }
  ) => {
    missingSignedPrekeyPrivate: boolean;
    missingActiveOneTimePrekeyPrivateIds: number[];
    consistent: boolean;
  };
};

test("returns consistent when signed and active one-time private entries exist", () => {
  const state = {
    signedPrekey: { keyId: 44 },
    signedPrekeyPrivateById: {
      "44": { privateKeyJwk: { kty: "OKP" } },
    },
    oneTimePrekeyPrivateById: {
      "7": { privateKeyJwk: { kty: "OKP" } },
      "8": { privateKeyJwk: { kty: "OKP" } },
    },
  };

  const result = validateLocalPrekeyStateConsistency(state, {
    activeOneTimePrekeyKeyIds: [7, 8],
  });

  assert.equal(result.missingSignedPrekeyPrivate, false);
  assert.deepEqual(result.missingActiveOneTimePrekeyPrivateIds, []);
  assert.equal(result.consistent, true);
});

test("flags missing signed prekey private entry for current signed prekey id", () => {
  const state = {
    signedPrekey: { keyId: 99 },
    signedPrekeyPrivateById: {},
  };

  const result = validateLocalPrekeyStateConsistency(state, {});

  assert.equal(result.missingSignedPrekeyPrivate, true);
  assert.equal(result.consistent, false);
});

test("flags missing active one-time prekey private ids referenced by recent sessions", () => {
  const state = {
    signedPrekey: { keyId: 11 },
    signedPrekeyPrivateById: {
      "11": { privateKeyJwk: { kty: "OKP" } },
    },
    oneTimePrekeyPrivateById: {
      "2": { privateKeyJwk: { kty: "OKP" } },
    },
  };

  const result = validateLocalPrekeyStateConsistency(state, {
    activeOneTimePrekeyKeyIds: [2, 3, 4],
  });

  assert.deepEqual(result.missingActiveOneTimePrekeyPrivateIds, [3, 4]);
  assert.equal(result.consistent, false);
});
