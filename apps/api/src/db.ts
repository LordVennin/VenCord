import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DB_PATH = "./data/api.sqlite";
const CANONICAL_PREKEY_ALGORITHM = "x25519";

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

function ensureColumnExists(db: DatabaseSync, tableName: string, columnName: string, ddl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  const hasColumn = columns.some((column) => column.name === columnName);

  if (!hasColumn) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${ddl};`);
  }
}

function ensurePrekeyMetadataColumns(db: DatabaseSync): void {
  ensureColumnExists(db, "device_signed_prekeys", "algorithm", `algorithm TEXT NOT NULL DEFAULT '${CANONICAL_PREKEY_ALGORITHM}'`);
  ensureColumnExists(db, "device_signed_prekeys", "last_served_at", "last_served_at TEXT");
  ensureColumnExists(db, "device_signed_prekeys", "served_count", "served_count INTEGER NOT NULL DEFAULT 0");
  ensureColumnExists(db, "device_one_time_prekeys", "algorithm", `algorithm TEXT NOT NULL DEFAULT '${CANONICAL_PREKEY_ALGORITHM}'`);
  ensureColumnExists(db, "device_one_time_prekeys", "claimed_by_user_id", "claimed_by_user_id TEXT");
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


  db.exec(`
    CREATE TABLE IF NOT EXISTS ratchet_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      peer_device_id TEXT NOT NULL,
      base_key_session_ref TEXT NOT NULL,
      active_key_session_ref TEXT NOT NULL,
      key_epoch INTEGER NOT NULL,
      send_counter INTEGER NOT NULL,
      receive_counter INTEGER NOT NULL,
      send_chain_key TEXT NOT NULL,
      receive_chain_key TEXT NOT NULL,
      skipped_message_keys TEXT NOT NULL,
      last_rotation_at TEXT NOT NULL,
      rotation_interval_messages INTEGER NOT NULL,
      rotation_interval_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users (id),
      FOREIGN KEY (device_id) REFERENCES devices (id),
      FOREIGN KEY (peer_device_id) REFERENCES devices (id)
    );
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ratchet_sessions_device_pair
    ON ratchet_sessions(device_id, peer_device_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS message_delivery_ordering (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sender_device_id TEXT NOT NULL,
      receiver_device_id TEXT NOT NULL,
      key_session_ref TEXT NOT NULL,
      key_epoch INTEGER NOT NULL,
      message_counter INTEGER NOT NULL,
      receive_counter_hint INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (sender_device_id) REFERENCES devices (id),
      FOREIGN KEY (receiver_device_id) REFERENCES devices (id)
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_message_delivery_ordering_receiver_sender_counter
    ON message_delivery_ordering(receiver_device_id, sender_device_id, message_counter);
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_message_delivery_ordering_conversation_session_receiver_message
    ON message_delivery_ordering(conversation_id, key_session_ref, receiver_device_id, message_id);
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_message_delivery_ordering_session_counter
    ON message_delivery_ordering(receiver_device_id, sender_device_id, key_session_ref, message_counter);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS message_envelopes (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      sender_device_id TEXT NOT NULL,
      receiver_device_id TEXT NOT NULL,
      key_session_ref TEXT NOT NULL,
      key_epoch INTEGER NOT NULL,
      message_counter INTEGER NOT NULL,
      receive_counter_hint INTEGER NOT NULL,
      envelope_version TEXT NOT NULL,
      algorithm_version TEXT NOT NULL,
      nonce TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      aad_json TEXT NOT NULL,
      ratchet_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (sender_device_id) REFERENCES devices (id),
      FOREIGN KEY (receiver_device_id) REFERENCES devices (id)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS message_delivery_cursors (
      receiver_device_id TEXT NOT NULL,
      sender_device_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      last_envelope_created_at TEXT NOT NULL,
      last_envelope_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (receiver_device_id, sender_device_id, conversation_id),
      FOREIGN KEY (sender_device_id) REFERENCES devices (id),
      FOREIGN KEY (receiver_device_id) REFERENCES devices (id)
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_message_delivery_cursors_receiver
    ON message_delivery_cursors(receiver_device_id, conversation_id, sender_device_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS handshake_events (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      sender_device_id TEXT NOT NULL,
      recipient_device_id TEXT NOT NULL,
      handshake_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (sender_device_id) REFERENCES devices (id),
      FOREIGN KEY (recipient_device_id) REFERENCES devices (id)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS device_signed_prekeys (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      key_id INTEGER NOT NULL,
      algorithm TEXT NOT NULL,
      public_key TEXT NOT NULL,
      signature TEXT NOT NULL,
      created_at TEXT NOT NULL,
      rotated_at TEXT,
      used_at TEXT,
      last_served_at TEXT,
      served_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices (id),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_device_signed_prekeys_device_key
    ON device_signed_prekeys(device_id, key_id);
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_device_signed_prekeys_user_device_key
    ON device_signed_prekeys(user_id, device_id, key_id);
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_device_signed_prekeys_device_current
    ON device_signed_prekeys(device_id)
    WHERE status = 'current';
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS device_one_time_prekeys (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      key_id INTEGER NOT NULL,
      algorithm TEXT NOT NULL,
      public_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      reserved_at TEXT,
      used_at TEXT,
      status TEXT NOT NULL,
      reservation_id TEXT,
      reserved_for_device_id TEXT,
      claimed_by_user_id TEXT,
      FOREIGN KEY (device_id) REFERENCES devices (id),
      FOREIGN KEY (user_id) REFERENCES users (id),
      FOREIGN KEY (reserved_for_device_id) REFERENCES devices (id),
      FOREIGN KEY (claimed_by_user_id) REFERENCES users (id)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS prekey_claims (
      id TEXT PRIMARY KEY,
      claim_id TEXT NOT NULL,
      requester_user_id TEXT NOT NULL,
      requester_device_id TEXT NOT NULL,
      recipient_user_id TEXT NOT NULL,
      recipient_device_id TEXT NOT NULL,
      one_time_prekey_id TEXT,
      created_at TEXT NOT NULL,
      consumed_at TEXT,
      FOREIGN KEY (requester_user_id) REFERENCES users (id),
      FOREIGN KEY (requester_device_id) REFERENCES devices (id),
      FOREIGN KEY (recipient_user_id) REFERENCES users (id),
      FOREIGN KEY (recipient_device_id) REFERENCES devices (id),
      FOREIGN KEY (one_time_prekey_id) REFERENCES device_one_time_prekeys (id)
    );
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_prekey_claims_requester_claim
    ON prekey_claims(requester_device_id, claim_id);
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_prekey_claims_recipient_created
    ON prekey_claims(recipient_device_id, created_at DESC);
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_device_one_time_prekeys_device_key
    ON device_one_time_prekeys(device_id, key_id);
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_device_one_time_prekeys_user_device_key
    ON device_one_time_prekeys(user_id, device_id, key_id);
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_device_one_time_prekeys_reservation
    ON device_one_time_prekeys(reservation_id)
    WHERE reservation_id IS NOT NULL;
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_device_one_time_prekeys_unused
    ON device_one_time_prekeys(device_id, created_at)
    WHERE status = 'unused';
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_handshake_events_conversation_recipient_created
    ON handshake_events(conversation_id, recipient_device_id, created_at DESC);
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_message_envelopes_conversation_session_receiver_message
    ON message_envelopes(conversation_id, key_session_ref, receiver_device_id, message_id);
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_message_envelopes_session_counter
    ON message_envelopes(receiver_device_id, sender_device_id, key_session_ref, message_counter);
  `);

  ensureDevicesInstallationId(db);
  migrateDevicesUniqueConstraint(db);
  ensurePrekeyMetadataColumns(db);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_user_installation_active
    ON devices(user_id, installation_id)
    WHERE revoked_at IS NULL;
  `);

  return db;
}
