import type { DatabaseSync } from "node:sqlite";

// Per-user storage for built-in games (deck lists, saved settings). Sized
// for text payloads: quotas stick to the ACCOUNT, so one person can't spam
// the store — there is no anonymous write path at all.
export const MAX_GAME_VALUE_BYTES = 64 * 1024;
export const MAX_GAME_KEYS_PER_USER = 32;
export const MAX_GAME_TOTAL_BYTES_PER_USER = 512 * 1024;
export const GAME_ID_PATTERN = /^[a-z0-9-]{1,32}$/;
export const GAME_KEY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export class GameDataQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GameDataQuotaError";
  }
}

export class GameDataRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(userId: string, gameId: string, key: string): { value: string; updatedAt: string } | null {
    const row = this.db
      .prepare("SELECT value, updated_at FROM game_data WHERE user_id = ? AND game_id = ? AND data_key = ?")
      .get(userId, gameId, key) as { value: string; updated_at: string } | undefined;
    return row ? { value: row.value, updatedAt: row.updated_at } : null;
  }

  list(userId: string, gameId: string): Array<{ key: string; bytes: number; updatedAt: string }> {
    const rows = this.db
      .prepare("SELECT data_key, LENGTH(CAST(value AS BLOB)) AS bytes, updated_at FROM game_data WHERE user_id = ? AND game_id = ? ORDER BY data_key")
      .all(userId, gameId) as Array<{ data_key: string; bytes: number; updated_at: string }>;
    return rows.map((row) => ({ key: row.data_key, bytes: row.bytes, updatedAt: row.updated_at }));
  }

  set(userId: string, gameId: string, key: string, value: string): void {
    const valueBytes = Buffer.byteLength(value, "utf8");

    if (valueBytes > MAX_GAME_VALUE_BYTES) {
      throw new GameDataQuotaError(`An entry is limited to ${Math.round(MAX_GAME_VALUE_BYTES / 1024)} KB.`);
    }

    const existing = this.db
      .prepare(
        "SELECT COUNT(*) AS keys, COALESCE(SUM(LENGTH(CAST(value AS BLOB))), 0) AS bytes FROM game_data WHERE user_id = ? AND game_id = ? AND data_key != ?"
      )
      .get(userId, gameId, key) as { keys: number; bytes: number };

    if (existing.keys + 1 > MAX_GAME_KEYS_PER_USER) {
      throw new GameDataQuotaError(`You can store at most ${MAX_GAME_KEYS_PER_USER} entries per game.`);
    }

    if (existing.bytes + valueBytes > MAX_GAME_TOTAL_BYTES_PER_USER) {
      throw new GameDataQuotaError(
        `Game storage is limited to ${Math.round(MAX_GAME_TOTAL_BYTES_PER_USER / 1024)} KB per user — delete an old entry first.`
      );
    }

    this.db
      .prepare(
        `INSERT INTO game_data (user_id, game_id, data_key, value, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, game_id, data_key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(userId, gameId, key, value, new Date().toISOString());
  }

  delete(userId: string, gameId: string, key: string): boolean {
    const result = this.db
      .prepare("DELETE FROM game_data WHERE user_id = ? AND game_id = ? AND data_key = ?")
      .run(userId, gameId, key);
    return result.changes > 0;
  }
}
