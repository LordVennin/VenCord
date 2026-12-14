import type { DatabaseSync } from "node:sqlite";

export type User = {
  id: string;
  username: string;
  displayName: string;
  passwordHash: string;
  createdAt: Date;
  bannedAt?: Date;
};

export type NewUserInput = {
  id: string;
  username: string;
  displayName: string;
  passwordHash: string;
  createdAt?: Date;
};

export class UserInputValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "UserInputValidationError";
    this.field = field;
  }
}

export class DuplicateUsernameError extends Error {
  constructor(username: string) {
    super(`username '${username}' already exists`);
    this.name = "DuplicateUsernameError";
  }
}

const USERNAME_ALLOWED_CHARS = /^[a-z0-9_]+$/;
const DISPLAY_NAME_ALLOWED_CHARS = /^[\p{L}\p{N}_ .'-]+$/u;

const USERNAME_MIN_LENGTH = 3;
const USERNAME_MAX_LENGTH = 32;
const DISPLAY_NAME_MIN_LENGTH = 1;
const DISPLAY_NAME_MAX_LENGTH = 64;
const PASSWORD_HASH_MIN_LENGTH = 32;
const PASSWORD_HASH_MAX_LENGTH = 255;
const ID_MIN_LENGTH = 1;
const ID_MAX_LENGTH = 128;

export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase();
}

function ensureLength(value: string, min: number, max: number, fieldName: string): void {
  if (value.length < min || value.length > max) {
    throw new UserInputValidationError(
      fieldName,
      `${fieldName} length must be between ${min} and ${max} characters`
    );
  }
}

export function validateNewUserInput(input: NewUserInput): User {
  const id = input.id.trim();
  const username = normalizeUsername(input.username);
  const displayName = input.displayName.trim();
  const passwordHash = input.passwordHash.trim();
  const createdAt = input.createdAt ?? new Date();

  ensureLength(id, ID_MIN_LENGTH, ID_MAX_LENGTH, "id");
  ensureLength(username, USERNAME_MIN_LENGTH, USERNAME_MAX_LENGTH, "username");
  ensureLength(displayName, DISPLAY_NAME_MIN_LENGTH, DISPLAY_NAME_MAX_LENGTH, "displayName");
  ensureLength(passwordHash, PASSWORD_HASH_MIN_LENGTH, PASSWORD_HASH_MAX_LENGTH, "passwordHash");

  if (!USERNAME_ALLOWED_CHARS.test(username)) {
    throw new UserInputValidationError(
      "username",
      "username may contain only lowercase letters, numbers, and underscores"
    );
  }

  if (!DISPLAY_NAME_ALLOWED_CHARS.test(displayName)) {
    throw new UserInputValidationError("displayName", "displayName contains unsupported characters");
  }

  if (Number.isNaN(createdAt.getTime())) {
    throw new UserInputValidationError("createdAt", "createdAt must be a valid date");
  }

  return {
    id,
    username,
    displayName,
    passwordHash,
    createdAt,
  };
}

type UserRow = {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  created_at: string;
  banned_at?: string | null;
};

function mapUserRow(row: UserRow): User {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    passwordHash: row.password_hash,
    createdAt: new Date(row.created_at),
    bannedAt: row.banned_at ? new Date(row.banned_at) : undefined,
  };
}

export class UserRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(input: NewUserInput): User {
    const user = validateNewUserInput(input);

    try {
      this.db
        .prepare(
          `INSERT INTO users (id, username, display_name, password_hash, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(user.id, user.username, user.displayName, user.passwordHash, user.createdAt.toISOString());

      return user;
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed: users.username")) {
        throw new DuplicateUsernameError(user.username);
      }

      if (error instanceof Error && error.message.includes("UNIQUE constraint failed: users.id")) {
        throw new Error("user id already exists");
      }

      throw error;
    }
  }

  // Exact-username lookup for starting chats: no substring or prefix
  // matching, so the user base cannot be enumerated through search.
  findPublicByExactUsername(username: string, excludeUserId?: string | null): { id: string; username: string; displayName: string } | undefined {
    const normalized = normalizeUsername(username);

    if (!normalized) {
      return undefined;
    }

    const row = this.db
      .prepare("SELECT id, username, display_name FROM users WHERE username = ? LIMIT 1")
      .get(normalized) as { id: string; username: string; display_name: string } | undefined;

    if (!row || (excludeUserId && row.id === excludeUserId)) {
      return undefined;
    }

    return { id: row.id, username: row.username, displayName: row.display_name };
  }

  setStatusText(userId: string, statusText: string | null): void {
    this.db.prepare("UPDATE users SET status_text = ? WHERE id = ?").run(statusText, userId);
  }

  getStatusText(userId: string): string | null {
    const row = this.db.prepare("SELECT status_text FROM users WHERE id = ?").get(userId) as
      | { status_text: string | null }
      | undefined;
    return row?.status_text ?? null;
  }

  setBio(userId: string, bio: string | null): void {
    this.db.prepare("UPDATE users SET bio = ? WHERE id = ?").run(bio, userId);
  }

  getBio(userId: string): string | null {
    const row = this.db.prepare("SELECT bio FROM users WHERE id = ?").get(userId) as
      | { bio: string | null }
      | undefined;
    return row?.bio ?? null;
  }

  setAccentColor(userId: string, color: string | null): void {
    this.db.prepare("UPDATE users SET accent_color = ? WHERE id = ?").run(color, userId);
  }

  setProfileFields(userId: string, fieldsJson: string | null): void {
    this.db.prepare("UPDATE users SET profile_fields = ? WHERE id = ?").run(fieldsJson, userId);
  }

  setAppearOffline(userId: string, enabled: boolean): void {
    this.db.prepare("UPDATE users SET appear_offline = ? WHERE id = ?").run(enabled ? 1 : 0, userId);
  }

  getAppearOffline(userId: string): boolean {
    const row = this.db.prepare("SELECT appear_offline FROM users WHERE id = ?").get(userId) as
      | { appear_offline: number | null }
      | undefined;
    return Boolean(row?.appear_offline);
  }

  setEffects(userId: string, avatarEffect: string | null, bubbleEffect: string | null): void {
    this.db.prepare("UPDATE users SET avatar_effect = ?, bubble_effect = ? WHERE id = ?").run(avatarEffect, bubbleEffect, userId);
  }

  getProfileExtras(userId: string): {
    accentColor: string | null;
    fieldsJson: string | null;
    avatarEffect: string | null;
    bubbleEffect: string | null;
  } {
    const row = this.db
      .prepare("SELECT accent_color, profile_fields, avatar_effect, bubble_effect FROM users WHERE id = ?")
      .get(userId) as
      | { accent_color: string | null; profile_fields: string | null; avatar_effect: string | null; bubble_effect: string | null }
      | undefined;
    return {
      accentColor: row?.accent_color ?? null,
      fieldsJson: row?.profile_fields ?? null,
      avatarEffect: row?.avatar_effect ?? null,
      bubbleEffect: row?.bubble_effect ?? null,
    };
  }

  setNameplate(userId: string, bytes: Uint8Array | null, mimeType: string | null, now = new Date()): void {
    this.db
      .prepare("UPDATE users SET nameplate = ?, nameplate_type = ?, nameplate_updated_at = ? WHERE id = ?")
      .run(bytes, mimeType, bytes ? now.toISOString() : null, userId);
  }

  getNameplate(username: string): { bytes: Uint8Array; mimeType: string; updatedAt: string } | undefined {
    const row = this.db
      .prepare("SELECT nameplate, nameplate_type, nameplate_updated_at FROM users WHERE username = ?")
      .get(normalizeUsername(username)) as
      | { nameplate: Uint8Array | null; nameplate_type: string | null; nameplate_updated_at: string | null }
      | undefined;

    if (!row?.nameplate || !row.nameplate_type) {
      return undefined;
    }

    return { bytes: row.nameplate, mimeType: row.nameplate_type, updatedAt: row.nameplate_updated_at ?? "" };
  }

  getImagePositions(userId: string): ImagePositions {
    const row = this.db.prepare("SELECT image_positions FROM users WHERE id = ?").get(userId) as
      | { image_positions: string | null }
      | undefined;
    return parseImagePositions(row?.image_positions ?? null);
  }

  // Sets one image's anchor, or clears it (back to centred) with null.
  setImagePosition(userId: string, kind: ImageKind, position: [number, number] | null): ImagePositions {
    const next = this.getImagePositions(userId);

    if (position) {
      next[kind] = position;
    } else {
      delete next[kind];
    }

    this.db
      .prepare("UPDATE users SET image_positions = ? WHERE id = ?")
      .run(Object.keys(next).length > 0 ? JSON.stringify(next) : null, userId);
    return next;
  }

  setBanner(userId: string, bytes: Uint8Array | null, mimeType: string | null, now = new Date()): void {
    this.db
      .prepare("UPDATE users SET banner = ?, banner_type = ?, banner_updated_at = ? WHERE id = ?")
      .run(bytes, mimeType, bytes ? now.toISOString() : null, userId);
  }

  getBanner(username: string): { bytes: Uint8Array; mimeType: string; updatedAt: string } | undefined {
    const row = this.db
      .prepare("SELECT banner, banner_type, banner_updated_at FROM users WHERE username = ?")
      .get(normalizeUsername(username)) as
      | { banner: Uint8Array | null; banner_type: string | null; banner_updated_at: string | null }
      | undefined;

    if (!row?.banner || !row.banner_type) {
      return undefined;
    }

    return { bytes: row.banner, mimeType: row.banner_type, updatedAt: row.banner_updated_at ?? "" };
  }

  setAvatar(userId: string, bytes: Uint8Array | null, mimeType: string | null, now = new Date()): void {
    this.db
      .prepare("UPDATE users SET avatar = ?, avatar_type = ?, avatar_updated_at = ? WHERE id = ?")
      .run(bytes, mimeType, bytes ? now.toISOString() : null, userId);
  }

  getAvatar(username: string): { bytes: Uint8Array; mimeType: string; updatedAt: string } | undefined {
    const row = this.db
      .prepare("SELECT avatar, avatar_type, avatar_updated_at FROM users WHERE username = ?")
      .get(normalizeUsername(username)) as
      | { avatar: Uint8Array | null; avatar_type: string | null; avatar_updated_at: string | null }
      | undefined;

    if (!row?.avatar || !row.avatar_type) {
      return undefined;
    }

    return { bytes: row.avatar, mimeType: row.avatar_type, updatedAt: row.avatar_updated_at ?? "" };
  }

  setPasswordHash(username: string, passwordHash: string): void {
    this.db
      .prepare("UPDATE users SET password_hash = ? WHERE username = ?")
      .run(passwordHash, normalizeUsername(username));
  }

  setBanned(username: string, banned: boolean, now = new Date()): User | undefined {
    const normalized = normalizeUsername(username);
    this.db
      .prepare("UPDATE users SET banned_at = ? WHERE username = ?")
      .run(banned ? now.toISOString() : null, normalized);
    return this.getByUsername(normalized);
  }

  listAll(limit = 200): Array<{ id: string; username: string; displayName: string; createdAt: Date; bannedAt?: Date }> {
    const rows = this.db
      .prepare("SELECT * FROM users ORDER BY created_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(1000, limit))) as UserRow[];

    return rows.map((row) => {
      const user = mapUserRow(row);
      return { id: user.id, username: user.username, displayName: user.displayName, createdAt: user.createdAt, bannedAt: user.bannedAt };
    });
  }

  getById(id: string): User | undefined {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id.trim()) as UserRow | undefined;
    return row ? mapUserRow(row) : undefined;
  }

  getByUsername(username: string): User | undefined {
    const normalizedUsername = normalizeUsername(username);
    const row = this.db
      .prepare("SELECT * FROM users WHERE username = ?")
      .get(normalizedUsername) as UserRow | undefined;

    return row ? mapUserRow(row) : undefined;
  }

}

export type ImageKind = "avatar" | "banner" | "nameplate";
export type ImagePositions = Partial<Record<ImageKind, [number, number]>>;
export const IMAGE_KINDS: ImageKind[] = ["avatar", "banner", "nameplate"];

// Stored JSON is re-validated on the way out: two numbers 0-100 per kind.
export function parseImagePositions(raw: string | null): ImagePositions {
  const result: ImagePositions = {};

  try {
    const parsed = JSON.parse(raw ?? "{}") as Record<string, unknown>;

    for (const kind of IMAGE_KINDS) {
      const value = parsed?.[kind];

      if (
        Array.isArray(value) &&
        value.length === 2 &&
        value.every((part) => typeof part === "number" && Number.isFinite(part) && part >= 0 && part <= 100)
      ) {
        result[kind] = [value[0], value[1]];
      }
    }
  } catch {
    // unreadable: everything centred
  }

  return result;
}
