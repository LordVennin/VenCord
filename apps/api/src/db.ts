import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB_PATH = "./data/api.sqlite";

export function resolveDatabasePath(configuredPath = process.env.DATABASE_PATH ?? DEFAULT_DB_PATH): string {
  return resolve(configuredPath);
}

function ensureDevicesInstallationId(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(devices)").all() as Array<{ name: string }>;
  const hasInstallationId = columns.some((column) => column.name === "installation_id");

  if (!hasInstallationId) {
    db.exec("ALTER TABLE devices ADD COLUMN installation_id TEXT;");
    db.exec("UPDATE devices SET installation_id = id WHERE installation_id IS NULL OR installation_id = '';");
  }
}

export function createDatabase(configuredPath?: string): DatabaseSync {
  const dbPath = resolveDatabasePath(configuredPath);
  mkdirSync(dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      installation_id TEXT,
      device_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  ensureDevicesInstallationId(db);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_user_installation_active
    ON devices(user_id, installation_id)
    WHERE revoked_at IS NULL;
  `);

  return db;
}
