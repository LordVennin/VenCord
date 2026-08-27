import type { DatabaseSync } from "node:sqlite";

// "Indefinite" is stored as a far-future timestamp rather than NULL so every
// check is the same comparison — `value IS NOT NULL AND value > now` — for both
// per-conversation mutes and global do-not-disturb.
export const INDEFINITE_UNTIL = "9999-12-31T23:59:59.999Z";

export class MuteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MuteValidationError";
  }
}

const MAX_CONVERSATION_KEY_LENGTH = 128;

// Parses an optional "until" from a request body: absent/null means
// indefinite, otherwise it must be a valid future-or-past ISO timestamp.
export function parseMuteUntil(value: unknown): string {
  if (value === undefined || value === null || value === "") {
    return INDEFINITE_UNTIL;
  }

  if (typeof value !== "string") {
    throw new MuteValidationError("until must be an ISO timestamp string");
  }

  const parsed = new Date(value);

  if (Number.isNaN(parsed.getTime())) {
    throw new MuteValidationError("until must be a valid ISO timestamp");
  }

  return parsed.toISOString();
}

export function validateConversationKey(value: string): string {
  const key = value.trim().toLowerCase();

  if (!key || key.length > MAX_CONVERSATION_KEY_LENGTH) {
    throw new MuteValidationError("conversation key must be 1-128 characters");
  }

  return key;
}

export type MuteState = {
  conversations: Array<{ key: string; until: string }>;
  dndUntil: string | null;
};

// Muting lives on the server so a silenced conversation never sends a push at
// all. Client-side suppression would still wake the device — and because Web
// Push is userVisibleOnly, a woken worker that shows nothing eventually gets
// the browser's own "site updated in background" notification instead.
export class MuteRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  mute(userId: string, conversationKey: string, until: string, now = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO conversation_mutes (user_id, conversation_key, muted_until, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, conversation_key) DO UPDATE SET muted_until = excluded.muted_until`
      )
      .run(userId, conversationKey, until, now.toISOString());
  }

  unmute(userId: string, conversationKey: string): void {
    this.db
      .prepare("DELETE FROM conversation_mutes WHERE user_id = ? AND conversation_key = ?")
      .run(userId, conversationKey);
  }

  setDnd(userId: string, until: string | null): void {
    this.db.prepare("UPDATE users SET dnd_until = ? WHERE id = ?").run(until, userId);
  }

  // Drops mutes whose deadline has passed so the list a client sees is live.
  private sweepExpired(userId: string, nowIso: string): void {
    this.db
      .prepare("DELETE FROM conversation_mutes WHERE user_id = ? AND muted_until <= ?")
      .run(userId, nowIso);
  }

  getState(userId: string, now = new Date()): MuteState {
    const nowIso = now.toISOString();
    this.sweepExpired(userId, nowIso);

    const rows = this.db
      .prepare("SELECT conversation_key, muted_until FROM conversation_mutes WHERE user_id = ?")
      .all(userId) as Array<{ conversation_key: string; muted_until: string }>;

    const dndRow = this.db.prepare("SELECT dnd_until FROM users WHERE id = ?").get(userId) as
      | { dnd_until: string | null }
      | undefined;
    const dndUntil = dndRow?.dnd_until ?? null;

    return {
      conversations: rows.map((row) => ({ key: row.conversation_key, until: row.muted_until })),
      dndUntil: dndUntil && dndUntil > nowIso ? dndUntil : null,
    };
  }

  // True when a push to this user about this conversation should be skipped:
  // either global do-not-disturb is on, or this conversation is muted.
  isSilenced(userId: string, conversationKey: string, now = new Date()): boolean {
    const nowIso = now.toISOString();
    const dndRow = this.db.prepare("SELECT dnd_until FROM users WHERE id = ?").get(userId) as
      | { dnd_until: string | null }
      | undefined;

    if (dndRow?.dnd_until && dndRow.dnd_until > nowIso) {
      return true;
    }

    const muteRow = this.db
      .prepare("SELECT muted_until FROM conversation_mutes WHERE user_id = ? AND conversation_key = ?")
      .get(userId, conversationKey.trim().toLowerCase()) as { muted_until: string } | undefined;

    return Boolean(muteRow && muteRow.muted_until > nowIso);
  }
}
