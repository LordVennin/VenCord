import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Default lives next to the api package, NOT relative to process.cwd(), so
// launching the server from any working directory hits the same database.
const DEFAULT_DB_PATH = fileURLToPath(new URL("../data/api.sqlite", import.meta.url));

export function resolveDatabasePath(configuredPath = process.env.DATABASE_PATH ?? DEFAULT_DB_PATH): string {
  return resolve(configuredPath);
}

export function createDatabase(configuredPath?: string): DatabaseSync {
  const dbPath = resolveDatabasePath(configuredPath);

  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  // Replaced or removed data (profile and group pictures, wallpapers,
  // nameplates, …) is overwritten with zeros, not left behind in free
  // space where a copy of the file could still reveal it. The write-ahead
  // log is cut back after each checkpoint so old page copies don't linger
  // there either.
  db.exec("PRAGMA secure_delete = ON;");
  db.exec("PRAGMA journal_size_limit = 4194304;");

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

  const userColumns = db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;

  if (!userColumns.some((column) => column.name === "banned_at")) {
    db.exec("ALTER TABLE users ADD COLUMN banned_at TEXT;");
  }

  if (!userColumns.some((column) => column.name === "dnd_until")) {
    db.exec("ALTER TABLE users ADD COLUMN dnd_until TEXT;");
  }

  // Profiles: a short status line and a small avatar, stored inline — at a
  // couple hundred KB max, SQLite handles these fine and they share the
  // volume with everything else. Both are plain server-side metadata, like
  // display names: visible to any authenticated user, never encrypted.
  if (!userColumns.some((column) => column.name === "status_text")) {
    db.exec("ALTER TABLE users ADD COLUMN status_text TEXT;");
    db.exec("ALTER TABLE users ADD COLUMN avatar BLOB;");
    db.exec("ALTER TABLE users ADD COLUMN avatar_type TEXT;");
    db.exec("ALTER TABLE users ADD COLUMN avatar_updated_at TEXT;");
  }

  // Profile page: a short bio and a wide banner image, same inline storage
  // and trust boundary as avatars.
  if (!userColumns.some((column) => column.name === "bio")) {
    db.exec("ALTER TABLE users ADD COLUMN bio TEXT;");
    db.exec("ALTER TABLE users ADD COLUMN banner BLOB;");
    db.exec("ALTER TABLE users ADD COLUMN banner_type TEXT;");
    db.exec("ALTER TABLE users ADD COLUMN banner_updated_at TEXT;");
  }

  // Profile v2: a personal accent color and free-form label/value fields
  // (stored as a JSON array, validated at the route).
  if (!userColumns.some((column) => column.name === "accent_color")) {
    db.exec("ALTER TABLE users ADD COLUMN accent_color TEXT;");
    db.exec("ALTER TABLE users ADD COLUMN profile_fields TEXT;");
  }

  // Profile effects: an animation preset for the avatar and one for chat
  // bubbles, each an id from a fixed list (validated at the route).
  if (!userColumns.some((column) => column.name === "avatar_effect")) {
    db.exec("ALTER TABLE users ADD COLUMN avatar_effect TEXT;");
    db.exec("ALTER TABLE users ADD COLUMN bubble_effect TEXT;");
  }

  // Nameplate: a wide image behind the user's row in friends' chat lists.
  // Image positions: where each profile image is anchored when cropped to
  // its frame ({ avatar: [x, y], banner: [x, y], nameplate: [x, y] }, in %).
  if (!userColumns.some((column) => column.name === "nameplate")) {
    db.exec("ALTER TABLE users ADD COLUMN nameplate BLOB;");
    db.exec("ALTER TABLE users ADD COLUMN nameplate_type TEXT;");
    db.exec("ALTER TABLE users ADD COLUMN nameplate_updated_at TEXT;");
    db.exec("ALTER TABLE users ADD COLUMN image_positions TEXT;");
  }

  // Appear offline: while set, /presence reports this user as offline —
  // nothing else changes (messages, calls, and streams work as usual).
  if (!userColumns.some((column) => column.name === "appear_offline")) {
    db.exec("ALTER TABLE users ADD COLUMN appear_offline INTEGER NOT NULL DEFAULT 0;");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_devices_user ON devices (user_id);
  `);

  // One active device per (user, installation): createOrReturnActive's
  // INSERT OR IGNORE depends on this uniqueness to reuse devices — without
  // it every login minted a fresh device, splitting one client across many
  // device identities. Existing duplicates are revoked (keeping the most
  // recently seen) before the partial unique index is created.
  db.exec(`
    UPDATE devices SET revoked_at = '${new Date().toISOString()}'
    WHERE revoked_at IS NULL AND installation_id IS NOT NULL AND id NOT IN (
      SELECT id FROM (
        SELECT id, MAX(last_seen_at) FROM devices
        WHERE revoked_at IS NULL AND installation_id IS NOT NULL
        GROUP BY user_id, installation_id
      )
    );
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_user_installation
    ON devices (user_id, installation_id)
    WHERE revoked_at IS NULL;
  `);

  // Signal prekey bundles: the server only stores public material, opaque to it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_signal_bundles (
      device_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      registration_id INTEGER NOT NULL,
      identity_key TEXT NOT NULL,
      signed_prekey_id INTEGER NOT NULL,
      signed_prekey_public TEXT NOT NULL,
      signed_prekey_signature TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices (id),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS one_time_prekeys (
      device_id TEXT NOT NULL,
      key_id INTEGER NOT NULL,
      public_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (device_id, key_id),
      FOREIGN KEY (device_id) REFERENCES devices (id)
    );
  `);

  // Per-device mailbox. seq is globally monotonic (AUTOINCREMENT), so a
  // per-device "afterSeq" cursor is strictly ordered and gap-safe. Rows are
  // deleted on ack; the server never retains delivered ciphertext.
  db.exec(`
    CREATE TABLE IF NOT EXISTS mailbox_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient_device_id TEXT NOT NULL,
      sender_user_id TEXT NOT NULL,
      sender_username TEXT NOT NULL,
      sender_device_id TEXT NOT NULL,
      message_type INTEGER NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (recipient_device_id) REFERENCES devices (id)
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_mailbox_recipient ON mailbox_messages (recipient_device_id, seq);
  `);

  // Encrypted attachment blobs: metadata here, ciphertext files on disk next
  // to the database (so both live on the same persistent volume).
  db.exec(`
    CREATE TABLE IF NOT EXISTS blobs (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY (owner_user_id) REFERENCES users (id)
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_blobs_owner ON blobs (owner_user_id);
  `);

  // Group chats: id + name + membership only. Message content never lands
  // here — group messages fan out through the same per-device encrypted
  // mailboxes as DMs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      creator_user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (creator_user_id) REFERENCES users (id)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS group_members (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (group_id, user_id),
      FOREIGN KEY (group_id) REFERENCES groups (id),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members (user_id);
  `);

  const groupColumns = db.prepare("PRAGMA table_info(groups)").all() as Array<{ name: string }>;

  if (!groupColumns.some((column) => column.name === "avatar")) {
    db.exec("ALTER TABLE groups ADD COLUMN avatar BLOB;");
    db.exec("ALTER TABLE groups ADD COLUMN avatar_type TEXT;");
    db.exec("ALTER TABLE groups ADD COLUMN avatar_updated_at TEXT;");
  }

  // Shared group wallpaper: one image plus its display options (JSON),
  // same trust boundary as the group picture.
  if (!groupColumns.some((column) => column.name === "wallpaper")) {
    db.exec("ALTER TABLE groups ADD COLUMN wallpaper BLOB;");
    db.exec("ALTER TABLE groups ADD COLUMN wallpaper_type TEXT;");
    db.exec("ALTER TABLE groups ADD COLUMN wallpaper_updated_at TEXT;");
    db.exec("ALTER TABLE groups ADD COLUMN wallpaper_options TEXT;");
  }

  // Shared group nameplate: the picture behind the group's row in every
  // member's chat list, plus where it is anchored ([x, y] in %).
  if (!groupColumns.some((column) => column.name === "nameplate")) {
    db.exec("ALTER TABLE groups ADD COLUMN nameplate BLOB;");
    db.exec("ALTER TABLE groups ADD COLUMN nameplate_type TEXT;");
    db.exec("ALTER TABLE groups ADD COLUMN nameplate_updated_at TEXT;");
    db.exec("ALTER TABLE groups ADD COLUMN nameplate_position TEXT;");
  }

  // Friendships: the consent layer for who may contact whom. One row per
  // pair (lower user id first); pending = an open request from requested_by.
  db.exec(`
    CREATE TABLE IF NOT EXISTS friendships (
      user_low_id TEXT NOT NULL,
      user_high_id TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      accepted_at TEXT,
      PRIMARY KEY (user_low_id, user_high_id),
      FOREIGN KEY (user_low_id) REFERENCES users (id),
      FOREIGN KEY (user_high_id) REFERENCES users (id)
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_friendships_high ON friendships (user_high_id);
  `);

  // Per-conversation mutes. conversation_key is the other party's username for
  // a DM (and will be the group id once groups exist).
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_mutes (
      user_id TEXT NOT NULL,
      conversation_key TEXT NOT NULL,
      muted_until TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, conversation_key),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  // Web Push subscriptions, one per device. Deleted with the device, and
  // pruned whenever the push service reports the endpoint is gone.
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      device_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices (id),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  // Per-user storage for built-in games (deck lists, preferences). Keyed by
  // account so quotas stick to people, not anonymous visitors.
  db.exec(`
    CREATE TABLE IF NOT EXISTS game_data (
      user_id TEXT NOT NULL,
      game_id TEXT NOT NULL,
      data_key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, game_id, data_key),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );

    CREATE TABLE IF NOT EXISTS emotes (
      user_id TEXT NOT NULL,
      emote_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      bytes BLOB NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, emote_id),
      FOREIGN KEY (user_id) REFERENCES users (id)
    );
  `);

  // One-time cleanup for databases created before secure_delete: VACUUM
  // rebuilds the file without the free space older deletions left behind.
  // (Attachments live in files, so the database is small and this is quick.)
  if (dbPath !== ":memory:") {
    db.exec("CREATE TABLE IF NOT EXISTS maintenance (task TEXT PRIMARY KEY, done_at TEXT NOT NULL);");
    const purged = db.prepare("SELECT 1 FROM maintenance WHERE task = 'secure-delete-vacuum'").get();

    if (!purged) {
      db.exec("VACUUM;");
      db.prepare("INSERT INTO maintenance (task, done_at) VALUES ('secure-delete-vacuum', ?)").run(new Date().toISOString());
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    }
  }

  return db;
}
