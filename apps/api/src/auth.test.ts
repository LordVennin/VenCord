import assert from "node:assert/strict";
import test from "node:test";

import { authenticateRequest, createSessionToken, requireAuth, verifySessionToken } from "./auth.ts";

test("session token roundtrip verifies claims", () => {
  const issuedAt = 1_700_000_000;
  const { accessToken } = createSessionToken(
    {
      id: "u1",
      username: "test_user",
      displayName: "Test User",
    },
    issuedAt,
    3600
  );

  const session = verifySessionToken(accessToken, issuedAt + 1);
  assert.deepEqual(session, {
    userId: "u1",
    username: "test_user",
    displayName: "Test User",
    issuedAt,
    expiresAt: issuedAt + 3600,
  });

  assert.equal(verifySessionToken(accessToken, issuedAt + 3600), null);
});

test("authenticateRequest and requireAuth handle bearer tokens", () => {
  const { accessToken } = createSessionToken({
    id: "u2",
    username: "auth_user",
    displayName: "Auth User",
  });

  const authorizedRequest = {
    headers: {
      authorization: `Bearer ${accessToken}`,
    },
  };

  const authenticated = authenticateRequest(authorizedRequest as never);
  assert.equal(authenticated?.username, "auth_user");

  let statusCode = 0;
  let responseBody = "";

  const unauthorizedRequest = { headers: {} };
  const mockResponse = {
    writeHead: (status: number) => {
      statusCode = status;
    },
    end: (body: string) => {
      responseBody = body;
    },
  };

  const session = requireAuth(unauthorizedRequest as never, mockResponse as never);
  assert.equal(session, null);
  assert.equal(statusCode, 401);
  assert.deepEqual(JSON.parse(responseBody), { error: "UNAUTHORIZED" });
});
