import { createHmac } from "node:crypto";

// LiveKit access tokens are ordinary HS256 JWTs signed with the API secret —
// small enough that the server mints them with node:crypto instead of pulling
// in the server SDK. The token authorizes exactly one room; WHO may get a
// token for WHICH room is decided by the caller (friendship / membership),
// not here.

export type CallsConfig = {
  apiKey: string;
  apiSecret: string;
  wsUrl: string;
};

export function loadCallsConfig(): CallsConfig | null {
  const apiKey = (process.env.LIVEKIT_API_KEY ?? "").trim();
  const apiSecret = (process.env.LIVEKIT_API_SECRET ?? "").trim();
  const wsUrl = (process.env.LIVEKIT_WS_URL ?? "").trim();
  return apiKey && apiSecret && wsUrl ? { apiKey, apiSecret, wsUrl } : null;
}

const TOKEN_TTL_SECONDS = 6 * 60 * 60; // long calls reconnect on the same token

function encodeSegment(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function mintCallToken(
  config: CallsConfig,
  room: string,
  identity: string,
  displayName: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: config.apiKey,
    sub: identity,
    jti: identity,
    nbf: nowSeconds - 10,
    exp: nowSeconds + TOKEN_TTL_SECONDS,
    name: displayName,
    video: {
      room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    },
  };
  const unsigned = `${encodeSegment(header)}.${encodeSegment(payload)}`;
  const signature = createHmac("sha256", config.apiSecret).update(unsigned).digest("base64url");
  return `${unsigned}.${signature}`;
}

// Deterministic room names so both ends of a conversation land in the same
// room. Group rooms are keyed by group id; DM rooms by the sorted username
// pair (usernames are [a-z0-9_]+, so "|" can never appear in one).
export function roomForGroup(groupId: string): string {
  return `group:${groupId}`;
}

export function roomForDm(usernameA: string, usernameB: string): string {
  const [low, high] = [usernameA, usernameB].sort();
  return `dm:${low}|${high}`;
}
