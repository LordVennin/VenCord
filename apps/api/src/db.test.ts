import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createDatabase } from "./db.ts";

test("createDatabase migrates legacy unique user_id constraint to user_id+installation_id", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "api-db-migration-"));
  const dbPath = join(tempDir, "api.sqlite");

  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  legacyDb.exec(`
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      installation_id TEXT,
      device_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  legacyDb.exec(`
    INSERT INTO users (id, username, display_name, password_hash, created_at)
    VALUES ('u1', 'user1', 'User One', 'hash', '2024-01-01T00:00:00.000Z');
  `);

  legacyDb.exec(`
    INSERT INTO devices (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
    VALUES ('d1', 'u1', 'inst-1', 'Laptop', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL);
  `);
  legacyDb.close();

  const migratedDb = createDatabase(dbPath);

  migratedDb.exec(`
    INSERT INTO devices (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
    VALUES ('d2', 'u1', 'inst-2', 'Phone', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL);
  `);

  assert.throws(() => {
    migratedDb.exec(`
      INSERT INTO devices (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
      VALUES ('d3', 'u1', 'inst-2', 'Duplicate Phone', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z', NULL);
    `);
  });

  const devicesCount = migratedDb.prepare("SELECT count(*) AS count FROM devices WHERE user_id = 'u1'").get() as { count: number };
  assert.equal(devicesCount.count, 2);

  migratedDb.close();
  rmSync(tempDir, { recursive: true, force: true });
});
