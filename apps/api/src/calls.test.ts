import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { fetchLiveRooms, mintCallToken, mintRoomAdminToken, mintRoomListToken, roomForDm, roomForGroup } from "./calls.ts";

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

test("room-admin token is scoped to exactly one room", () => {
  const token = mintRoomAdminToken(config, "group:g1", 1_700_000_000);
  const claims = decodeSegment(token.split(".")[1]) as Record<string, any>;
  assert.deepEqual(claims.video, { roomAdmin: true, room: "group:g1" });
  assert.equal(claims.exp - 1_700_000_000, 60);
});

// fetchLiveRooms talks to LiveKit over fetch; stub it to check the shape it
// produces and the tokens it presents.
async function withFetch<T>(handler: (url: string, init: RequestInit) => Response | Promise<Response>, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => handler(String(url), init ?? {})) as typeof fetch;

  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("live rooms carry participant identities from a per-room admin listing", async () => {
  const seen: Array<{ method: string; grant: Record<string, unknown>; body: unknown }> = [];
  const rooms = await withFetch((url, init) => {
    const method = url.split("/").pop() ?? "";
    const token = String((init.headers as Record<string, string>).Authorization).replace("Bearer ", "");
    const grant = (decodeSegment(token.split(".")[1]) as Record<string, any>).video;
    seen.push({ method, grant, body: JSON.parse(String(init.body)) });

    if (method === "ListRooms") {
      return jsonResponse({ rooms: [{ name: "group:g1", numParticipants: 2 }, { name: "dm:a|b", num_participants: 0 }] });
    }

    return jsonResponse({ participants: [{ identity: "harry" }, { identity: "ginny" }, { identity: "" }] });
  }, () => fetchLiveRooms(config));

  assert.deepEqual(rooms, [{ name: "group:g1", participants: 2, members: ["harry", "ginny"] }]);
  assert.deepEqual(seen[0].grant, { roomList: true });
  assert.deepEqual(seen[1], { method: "ListParticipants", grant: { roomAdmin: true, room: "group:g1" }, body: { room: "group:g1" } });
  // The empty room was filtered before any participant listing was attempted.
  assert.equal(seen.length, 2);
});

test("a failed participant listing keeps the room, just without names", async () => {
  const rooms = await withFetch((url) => {
    if (url.endsWith("ListRooms")) {
      return jsonResponse({ rooms: [{ name: "group:g1", numParticipants: 3 }] });
    }

    return jsonResponse({ msg: "nope" }, 500);
  }, () => fetchLiveRooms(config));

  assert.deepEqual(rooms, [{ name: "group:g1", participants: 3, members: [] }]);
});

test("a failed room listing means no live rooms", async () => {
  const rooms = await withFetch(() => jsonResponse({}, 503), () => fetchLiveRooms(config));
  assert.deepEqual(rooms, []);
});
