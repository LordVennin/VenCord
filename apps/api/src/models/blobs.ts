import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

// Attachment ciphertext store. The server only ever sees encrypted bytes —
// the AES key travels inside the Signal-encrypted message, so a blob is
// unreadable without being one of the message's recipients.
// Sized for the VPS (60 GB NVMe, ~15 users): even everyone at quota is
// ~8 GB, and the 14-day TTL keeps steady-state well below that. Per-file
// stays small on purpose (and because uploads buffer in RAM on a 2 GB box).
export const MAX_BLOB_BYTES = 10 * 1024 * 1024;
export const BLOB_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const PER_USER_BLOB_QUOTA_BYTES = 550 * 1024 * 1024;

export class BlobQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlobQuotaError";
  }
}

export type StoredBlob = {
  id: string;
  ownerUserId: string;
  size: number;
  createdAt: string;
  expiresAt: string;
};

export class BlobRepository {
  private readonly db: DatabaseSync;
  private readonly blobDir: string;

  constructor(db: DatabaseSync, blobDir: string) {
    this.db = db;
    this.blobDir = blobDir;
    mkdirSync(blobDir, { recursive: true });
  }

  private filePath(id: string): string {
    return join(this.blobDir, id);
  }

  usedBytesForUser(ownerUserId: string): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM blobs WHERE owner_user_id = ?").get(ownerUserId) as
      | { total: number }
      | undefined;

    return row?.total ?? 0;
  }

  create(ownerUserId: string, bytes: Buffer, now = new Date()): StoredBlob {
    if (this.usedBytesForUser(ownerUserId) + bytes.length > PER_USER_BLOB_QUOTA_BYTES) {
      throw new BlobQuotaError(
        `Attachment storage quota exceeded (${Math.round(PER_USER_BLOB_QUOTA_BYTES / 1024 / 1024)} MB per user). Older attachments expire automatically.`
      );
    }

    const id = randomUUID().replaceAll("-", "");
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + BLOB_TTL_MS).toISOString();

    writeFileSync(this.filePath(id), bytes);

    try {
      this.db
        .prepare("INSERT INTO blobs (id, owner_user_id, size, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, ownerUserId, bytes.length, createdAt, expiresAt);
    } catch (error) {
      rmSync(this.filePath(id), { force: true });
      throw error;
    }

    return { id, ownerUserId, size: bytes.length, createdAt, expiresAt };
  }

  // Returns the ciphertext, treating expired blobs as gone (and cleaning
  // them up opportunistically).
  read(id: string, now = new Date()): Buffer | undefined {
    const row = this.db.prepare("SELECT id, expires_at FROM blobs WHERE id = ?").get(id) as
      | { id: string; expires_at: string }
      | undefined;

    if (!row) {
      return undefined;
    }

    if (row.expires_at <= now.toISOString() || !existsSync(this.filePath(id))) {
      this.delete(id);
      return undefined;
    }

    return readFileSync(this.filePath(id));
  }

  delete(id: string): void {
    rmSync(this.filePath(id), { force: true });
    this.db.prepare("DELETE FROM blobs WHERE id = ?").run(id);
  }

  sweepExpired(now = new Date()): number {
    const rows = this.db.prepare("SELECT id FROM blobs WHERE expires_at <= ?").all(now.toISOString()) as Array<{ id: string }>;

    for (const row of rows) {
      this.delete(row.id);
    }

    return rows.length;
  }
}
