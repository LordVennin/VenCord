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

type SQLiteIndex = {
  name: string;
  unique: 0 | 1;
  origin: "c" | "u" | "pk";
};

type SQLiteIndexColumn = {
  name: string;
};

function getDevicesUserIdOnlyUniqueIndexes(db: DatabaseSync): SQLiteIndex[] {
  const indexes = db.prepare("PRAGMA index_list(devices)").all() as SQLiteIndex[];

  return indexes.filter((index) => {
    if (index.unique !== 1) {
      return false;
    }

    const columns = db.prepare(`PRAGMA index_info(${index.name})`).all() as SQLiteIndexColumn[];
    return columns.length === 1 && columns[0]?.name === "user_id";
  });
}

function migrateDevicesUniqueConstraint(db: DatabaseSync): void {
  const legacyIndexes = getDevicesUserIdOnlyUniqueIndexes(db);
  const hasLegacyTableConstraint = legacyIndexes.some((index) => index.origin === "u");

  if (hasLegacyTableConstraint) {
    db.exec("BEGIN TRANSACTION;");

    try {
      db.exec(`
        CREATE TABLE devices_rebuild (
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

      db.exec(`
        INSERT INTO devices_rebuild (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
        SELECT id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at FROM devices;
      `);

      db.exec("DROP TABLE devices;");
      db.exec("ALTER TABLE devices_rebuild RENAME TO devices;");
      db.exec("COMMIT;");
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  } else {
    for (const index of legacyIndexes) {
      db.exec(`DROP INDEX IF EXISTS ${index.name};`);
    }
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

  db.exec(`
    CREATE TABLE IF NOT EXISTS device_keys (
      device_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      algorithm_json TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices (id),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  ensureDevicesInstallationId(db);
  migrateDevicesUniqueConstraint(db);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_user_installation_active
    ON devices(user_id, installation_id)
    WHERE revoked_at IS NULL;
  `);

  return db;
}
