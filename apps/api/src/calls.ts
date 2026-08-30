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

// Admin token for LiveKit's own API — grants room listing only, nothing else.
export function mintRoomListToken(config: CallsConfig, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: config.apiKey,
    sub: "venpoint-api",
    nbf: nowSeconds - 10,
    exp: nowSeconds + 60,
    video: { roomList: true },
  };
  const unsigned = `${encodeSegment(header)}.${encodeSegment(payload)}`;
  const signature = createHmac("sha256", config.apiSecret).update(unsigned).digest("base64url");
  return `${unsigned}.${signature}`;
}

export type LiveRoom = { name: string; participants: number };

// Ask LiveKit which rooms currently exist. Server-to-server on loopback in
// production (LIVEKIT_HTTP_URL); falls back to deriving http(s) from the
// public ws URL. Any failure means "no live rooms" — presence is a nicety,
// never a reason to break the app.
export async function fetchLiveRooms(config: CallsConfig): Promise<LiveRoom[]> {
  const httpUrl =
    (process.env.LIVEKIT_HTTP_URL ?? "").trim() || config.wsUrl.replace(/^ws(s?):\/\//, "http$1://");

  try {
    const response = await fetch(`${httpUrl}/twirp/livekit.RoomService/ListRooms`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mintRoomListToken(config)}`,
      },
      body: "{}",
      signal: AbortSignal.timeout(3000),
    });

    if (!response.ok) {
      return [];
    }

    const data = (await response.json()) as {
      rooms?: Array<{ name?: string; numParticipants?: number; num_participants?: number }>;
    };

    return (data.rooms ?? [])
      .map((room) => ({
        name: room.name ?? "",
        participants: Number(room.numParticipants ?? room.num_participants ?? 0),
      }))
      .filter((room) => room.name && room.participants > 0);
  } catch {
    return [];
  }
}
