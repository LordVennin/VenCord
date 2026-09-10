import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// Personal emote/sticker library. Unlike attachments these never expire —
// they ARE the user's collection — so they live in their own table with
// tight quotas instead of the TTL'd blob store. Images are stored as the
// server receives them (same trust boundary as avatars): sends of an emote
// still travel as ordinary end-to-end encrypted attachments.
// 2MB per emote: animated GIFs can't be downscaled without freezing them,
// and real-world GIFs are typically 1-2MB — the original 512KB cap made
// GIF emotes effectively impossible.
export const MAX_EMOTE_BYTES = 2 * 1024 * 1024;
export const MAX_EMOTES_PER_USER = 80;
export const MAX_EMOTE_TOTAL_BYTES_PER_USER = 32 * 1024 * 1024;
export const MAX_EMOTE_NAME_LENGTH = 32;
export const EMOTE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export class EmoteQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmoteQuotaError";
  }
}

export type EmoteSummary = { emoteId: string; name: string; mimeType: string; size: number; createdAt: string };

export class EmoteRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  list(userId: string): EmoteSummary[] {
    const rows = this.db
      .prepare(
        "SELECT emote_id, name, mime_type, LENGTH(bytes) AS size, created_at FROM emotes WHERE user_id = ? ORDER BY name, created_at"
      )
      .all(userId) as Array<{ emote_id: string; name: string; mime_type: string; size: number; created_at: string }>;
    return rows.map((row) => ({
      emoteId: row.emote_id,
      name: row.name,
      mimeType: row.mime_type,
      size: row.size,
      createdAt: row.created_at,
    }));
  }

  read(userId: string, emoteId: string): { bytes: Uint8Array; mimeType: string; name: string } | null {
    const row = this.db
      .prepare("SELECT bytes, mime_type, name FROM emotes WHERE user_id = ? AND emote_id = ?")
      .get(userId, emoteId) as { bytes: Uint8Array; mime_type: string; name: string } | undefined;
    return row ? { bytes: row.bytes, mimeType: row.mime_type, name: row.name } : null;
  }

  create(userId: string, name: string, mimeType: string, bytes: Uint8Array): EmoteSummary {
    if (bytes.length > MAX_EMOTE_BYTES) {
      throw new EmoteQuotaError(`Emotes are limited to ${Math.round(MAX_EMOTE_BYTES / 1024 / 1024)} MB each.`);
    }

    const existing = this.db
      .prepare("SELECT COUNT(*) AS emotes, COALESCE(SUM(LENGTH(bytes)), 0) AS bytes FROM emotes WHERE user_id = ?")
      .get(userId) as { emotes: number; bytes: number };

    if (existing.emotes + 1 > MAX_EMOTES_PER_USER) {
      throw new EmoteQuotaError(`You can keep at most ${MAX_EMOTES_PER_USER} emotes — delete one first.`);
    }

    if (existing.bytes + bytes.length > MAX_EMOTE_TOTAL_BYTES_PER_USER) {
      throw new EmoteQuotaError(
        `Your emote library is limited to ${Math.round(MAX_EMOTE_TOTAL_BYTES_PER_USER / 1024 / 1024)} MB — delete one first.`
      );
    }

    const emoteId = randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare("INSERT INTO emotes (user_id, emote_id, name, mime_type, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(userId, emoteId, name, mimeType, bytes, createdAt);
    return { emoteId, name, mimeType, size: bytes.length, createdAt };
  }

  rename(userId: string, emoteId: string, name: string): boolean {
    const result = this.db.prepare("UPDATE emotes SET name = ? WHERE user_id = ? AND emote_id = ?").run(name, userId, emoteId);
    return result.changes > 0;
  }

  delete(userId: string, emoteId: string): boolean {
    const result = this.db.prepare("DELETE FROM emotes WHERE user_id = ? AND emote_id = ?").run(userId, emoteId);
    return result.changes > 0;
  }
}
