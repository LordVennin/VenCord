import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB_PATH = "./data/api.sqlite";

export function resolveDatabasePath(configuredPath = process.env.DATABASE_PATH ?? DEFAULT_DB_PATH): string {
  return resolve(configuredPath);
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

  return db;
}
