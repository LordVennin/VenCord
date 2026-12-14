import type { DatabaseSync } from "node:sqlite";
import { parseImagePositions, type ImagePositions } from "./user.ts";

// Friendships are the consent layer: the server refuses to hand out key
// bundles or accept mail between users who are neither friends nor members of
// a shared group. One row per pair, stored with the lower user id first so a
// relationship can never exist twice in opposite directions. A pending row is
// a request (requested_by says who asked); deleting the row is decline,
// cancel, and unfriend all at once — re-requesting afterwards is allowed and
// rate limiting curbs abuse of that.

type FriendEntry = {
  username: string;
  displayName: string;
  statusText: string | null;
  bio: string | null;
  accentColor: string | null;
  avatarEffect: string | null;
  bubbleEffect: string | null;
  imagePositions: ImagePositions;
  nameplateVersion: string | null;
  fields: Array<{ label: string; value: string }>;
};

function parseFields(raw: string | null): Array<{ label: string; value: string }> {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((entry) => entry && typeof entry.label === "string" && typeof entry.value === "string")
      : [];
  } catch {
    return [];
  }
}

export type FriendState = {
  friends: FriendEntry[];
  incoming: FriendEntry[];
  outgoing: FriendEntry[];
};

export class FriendValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FriendValidationError";
  }
}

function orderPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export class FriendRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private pairRow(
    userA: string,
    userB: string
  ): { status: string; requested_by: string } | undefined {
    const [low, high] = orderPair(userA, userB);
    return this.db
      .prepare("SELECT status, requested_by FROM friendships WHERE user_low_id = ? AND user_high_id = ?")
      .get(low, high) as { status: string; requested_by: string } | undefined;
  }

  areFriends(userA: string, userB: string): boolean {
    return this.pairRow(userA, userB)?.status === "accepted";
  }

  // Sends a request. A mutual request (they already asked us) is treated as
  // acceptance — both people wanted it, no reason to make them click twice.
  request(fromUserId: string, toUserId: string, now = new Date()): "requested" | "accepted" {
    if (fromUserId === toUserId) {
      throw new FriendValidationError("You cannot friend yourself.");
    }

    const existing = this.pairRow(fromUserId, toUserId);

    if (existing?.status === "accepted") {
      throw new FriendValidationError("You are already friends.");
    }

    if (existing && existing.requested_by === fromUserId) {
      throw new FriendValidationError("Request already sent.");
    }

    const [low, high] = orderPair(fromUserId, toUserId);

    if (existing) {
      // Their request to us is still pending: mutual intent, accept it.
      this.db
        .prepare(
          "UPDATE friendships SET status = 'accepted', accepted_at = ? WHERE user_low_id = ? AND user_high_id = ?"
        )
        .run(now.toISOString(), low, high);
      return "accepted";
    }

    this.db
      .prepare(
        `INSERT INTO friendships (user_low_id, user_high_id, requested_by, status, created_at)
         VALUES (?, ?, ?, 'pending', ?)`
      )
      .run(low, high, fromUserId, now.toISOString());
    return "requested";
  }

  // Only the person who did NOT send the request can accept it.
  accept(userId: string, otherUserId: string, now = new Date()): void {
    const existing = this.pairRow(userId, otherUserId);

    if (!existing || existing.status === "accepted" || existing.requested_by === userId) {
      throw new FriendValidationError("No incoming request from that user.");
    }

    const [low, high] = orderPair(userId, otherUserId);
    this.db
      .prepare(
        "UPDATE friendships SET status = 'accepted', accepted_at = ? WHERE user_low_id = ? AND user_high_id = ?"
      )
      .run(now.toISOString(), low, high);
  }

  // Decline, cancel, or unfriend — the pair row simply goes away.
  remove(userA: string, userB: string): boolean {
    const [low, high] = orderPair(userA, userB);
    const result = this.db
      .prepare("DELETE FROM friendships WHERE user_low_id = ? AND user_high_id = ?")
      .run(low, high);
    return result.changes > 0;
  }

  listFor(userId: string): FriendState {
    const rows = this.db
      .prepare(
        `SELECT f.status, f.requested_by, u.username, u.display_name, u.status_text, u.bio, u.accent_color, u.profile_fields, u.avatar_effect, u.bubble_effect, u.image_positions, u.nameplate_updated_at
         FROM friendships f
         JOIN users u ON u.id = CASE WHEN f.user_low_id = ? THEN f.user_high_id ELSE f.user_low_id END
         WHERE f.user_low_id = ? OR f.user_high_id = ?
         ORDER BY u.username ASC`
      )
      .all(userId, userId, userId) as Array<{
      status: string;
      requested_by: string;
      username: string;
      display_name: string;
      status_text: string | null;
      bio: string | null;
      accent_color: string | null;
      profile_fields: string | null;
      avatar_effect: string | null;
      bubble_effect: string | null;
      image_positions: string | null;
      nameplate_updated_at: string | null;
    }>;

    const state: FriendState = { friends: [], incoming: [], outgoing: [] };

    for (const row of rows) {
      const entry = {
        username: row.username,
        displayName: row.display_name,
        statusText: row.status_text,
        bio: row.bio,
        accentColor: row.accent_color,
        avatarEffect: row.avatar_effect,
        bubbleEffect: row.bubble_effect,
        imagePositions: parseImagePositions(row.image_positions),
        nameplateVersion: row.nameplate_updated_at,
        fields: parseFields(row.profile_fields),
      };

      if (row.status === "accepted") {
        state.friends.push(entry);
      } else if (row.requested_by === userId) {
        state.outgoing.push(entry);
      } else {
        state.incoming.push(entry);
      }
    }

    return state;
  }

  // Accepted friends only, as user ids — the audience for profile-change pings.
  friendUserIds(userId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT CASE WHEN user_low_id = ? THEN user_high_id ELSE user_low_id END AS other
         FROM friendships
         WHERE (user_low_id = ? OR user_high_id = ?) AND status = 'accepted'`
      )
      .all(userId, userId, userId) as Array<{ other: string }>;

    return rows.map((row) => row.other);
  }

  // The single wire-level contact rule: friends, or members of at least one
  // common group. The group leg exists because co-members must be able to
  // exchange prekey claims and session-heal pings for the group's encryption
  // to work — the UI still only offers DM conversations with friends.
  canContact(userA: string, userB: string): boolean {
    if (userA === userB) {
      return true;
    }

    if (this.areFriends(userA, userB)) {
      return true;
    }

    return (
      this.db
        .prepare(
          `SELECT 1 FROM group_members a
           JOIN group_members b ON b.group_id = a.group_id
           WHERE a.user_id = ? AND b.user_id = ?
           LIMIT 1`
        )
        .get(userA, userB) !== undefined
    );
  }
}
