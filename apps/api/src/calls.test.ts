import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { mintCallToken, mintRoomListToken, roomForDm, roomForGroup } from "./calls.ts";

const config = { apiKey: "test-key", apiSecret: "test-secret", wsUrl: "ws://127.0.0.1:7880" };

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

test("call token is a valid HS256 JWT with a single-room video grant", () => {
  const now = 1_700_000_000;
  const token = mintCallToken(config, "group:g1", "alice", "Alice", now);
  const [header, payload, signature] = token.split(".");

  assert.deepEqual(decodeSegment(header), { alg: "HS256", typ: "JWT" });

  const claims = decodeSegment(payload) as Record<string, any>;
  assert.equal(claims.iss, "test-key");
  assert.equal(claims.sub, "alice");
  assert.equal(claims.name, "Alice");
  assert.equal(claims.nbf, now - 10);
  assert.equal(claims.exp, now + 6 * 60 * 60);
  assert.deepEqual(claims.video, {
    room: "group:g1",
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });

  const expected = createHmac("sha256", config.apiSecret).update(`${header}.${payload}`).digest("base64url");
  assert.equal(signature, expected);
});

test("dm room name is order-independent; group room is keyed by id", () => {
  assert.equal(roomForDm("zoe", "abe"), roomForDm("abe", "zoe"));
  assert.equal(roomForDm("abe", "zoe"), "dm:abe|zoe");
  assert.equal(roomForGroup("g42"), "group:g42");
});

test("room-list token grants listing only", () => {
  const token = mintRoomListToken(config, 1_700_000_000);
  const claims = decodeSegment(token.split(".")[1]) as Record<string, any>;
  assert.deepEqual(claims.video, { roomList: true });
  assert.equal(claims.exp - 1_700_000_000, 60);
});
