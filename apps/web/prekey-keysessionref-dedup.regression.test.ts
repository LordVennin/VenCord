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
${extractFunctionSource(indexHtml, "buildPrekeySessionRefSuffix")}
${extractFunctionSource(indexHtml, "buildPrekeyOtpkSessionRefSuffix")}
${extractFunctionSource(indexHtml, "appendPrekeyOtpkSessionRefSuffix")}
${extractFunctionSource(indexHtml, "appendPrekeySessionRefSuffix")}
return {
  appendPrekeySessionRefSuffix,
  appendPrekeyOtpkSessionRefSuffix,
};
`
)();

const { appendPrekeySessionRefSuffix, appendPrekeyOtpkSessionRefSuffix } = bootstrap as {
  appendPrekeySessionRefSuffix: (base: string, prekeyRecord: { signedPrekeyKeyId?: number; oneTimePrekeyKeyId?: number }) => string;
  appendPrekeyOtpkSessionRefSuffix: (base: string, prekeyRecord: { signedPrekeyKeyId?: number; oneTimePrekeyKeyId?: number }) => string;
};

test("does not duplicate signed+one-time prekey suffix when already present", () => {
  const prekeyRecord = { signedPrekeyKeyId: 1, oneTimePrekeyKeyId: 1 };
  const existing = "prekey:x25519:device:1:epoch:0:spk:1:otpk:1";

  const withPrekeySuffix = appendPrekeySessionRefSuffix(existing, prekeyRecord);
  const withOtpkSuffix = appendPrekeyOtpkSessionRefSuffix(withPrekeySuffix, prekeyRecord);

  assert.equal(withPrekeySuffix, existing);
  assert.equal(withOtpkSuffix, existing);
});

