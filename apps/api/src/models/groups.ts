import type { DatabaseSync } from "node:sqlite";

// Group membership is server-side metadata, deliberately: the fan-out pattern
// (one sender, the same recipient set, the same instant) would reveal it to
// the server anyway, and storing it lets any member's client discover the
// roster. Message CONTENT never touches this table — group messages ride the
// same per-device Signal ratchets as DMs, and the group id a client trusts is
// the one inside the encrypted payload, not anything server-asserted.

export type Group = {
  id: string;
  name: string;
  creatorUserId: string;
  creatorUsername: string;
  createdAt: string;
  members: string[]; // usernames, sorted
  wallpaper: { updatedAt: string; options: WallpaperOptions } | null;
  nameplate: { updatedAt: string; position: [number, number] } | null;
};

export class GroupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GroupValidationError";
  }
}

// Fan-out cost scales with members × their devices; 16 members at the device
// cap of 5 is already 80 encrypts per message, which is the sensible ceiling
// for client-side fan-out without sender keys.
export const MAX_GROUP_MEMBERS = 16;
const NAME_MIN_LENGTH = 1;
const NAME_MAX_LENGTH = 48;

export function validateGroupName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";

  if (name.length < NAME_MIN_LENGTH || name.length > NAME_MAX_LENGTH) {
    throw new GroupValidationError(`group name must be ${NAME_MIN_LENGTH}-${NAME_MAX_LENGTH} characters`);
  }

  if (/[\u0000-\u001F\u007F]/.test(name)) {
    throw new GroupValidationError("group name must not include control characters");
  }

  return name;
}

// How a wallpaper is drawn. Every field is a bounded number or one of a
// few words, so nothing free-form is stored or sent on to other members.
export type WallpaperOptions = { dim: number; fade: number; blur: number; fit: "cover" | "contain" | "tile" };
export const DEFAULT_WALLPAPER_OPTIONS: WallpaperOptions = { dim: 45, fade: 0, blur: 0, fit: "cover" };

export function normalizeWallpaperOptions(value: unknown): WallpaperOptions {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const bounded = (input: unknown, max: number, fallback: number) =>
    typeof input === "number" && Number.isFinite(input) ? Math.min(max, Math.max(0, Math.round(input))) : fallback;

  return {
    dim: bounded(raw.dim, 90, DEFAULT_WALLPAPER_OPTIONS.dim),
    fade: bounded(raw.fade, 100, DEFAULT_WALLPAPER_OPTIONS.fade),
    blur: bounded(raw.blur, 20, DEFAULT_WALLPAPER_OPTIONS.blur),
    fit: raw.fit === "contain" || raw.fit === "tile" ? raw.fit : "cover",
  };
}

// Stored anchors are re-checked on the way out: two numbers from 0 to 100.
function parseNameplatePosition(raw: string | null): [number, number] {
  try {
    const value = JSON.parse(raw ?? "null") as unknown;

    if (
      Array.isArray(value) &&
      value.length === 2 &&
      value.every((part) => typeof part === "number" && Number.isFinite(part) && part >= 0 && part <= 100)
    ) {
      return [value[0], value[1]];
    }
  } catch {
    // unreadable: centred
  }

  return [50, 50];
}

function parseWallpaperOptions(raw: string | null): WallpaperOptions {
  try {
    return normalizeWallpaperOptions(JSON.parse(raw ?? "{}"));
  } catch {
    return { ...DEFAULT_WALLPAPER_OPTIONS };
  }
}

export class GroupRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(id: string, name: string, creatorUserId: string, memberUserIds: string[], now = new Date()): void {
    const timestamp = now.toISOString();
    this.db.exec("BEGIN IMMEDIATE TRANSACTION;");

    try {
      this.db
        .prepare("INSERT INTO groups (id, name, creator_user_id, created_at) VALUES (?, ?, ?, ?)")
        .run(id, name, creatorUserId, timestamp);

      const memberStatement = this.db.prepare(
        "INSERT INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)"
      );

      for (const userId of new Set([creatorUserId, ...memberUserIds])) {
        memberStatement.run(id, userId, timestamp);
      }

      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  getById(groupId: string): { id: string; name: string; creatorUserId: string; createdAt: string } | undefined {
    const row = this.db
      .prepare("SELECT id, name, creator_user_id, created_at FROM groups WHERE id = ?")
      .get(groupId.trim()) as
      | { id: string; name: string; creator_user_id: string; created_at: string }
      | undefined;

    return row
      ? { id: row.id, name: row.name, creatorUserId: row.creator_user_id, createdAt: row.created_at }
      : undefined;
  }

  isMember(groupId: string, userId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?")
        .get(groupId.trim(), userId) !== undefined
    );
  }

  memberCount(groupId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS total FROM group_members WHERE group_id = ?")
      .get(groupId.trim()) as { total: number } | undefined;

    return row?.total ?? 0;
  }

  memberUserIds(groupId: string): string[] {
    const rows = this.db
      .prepare("SELECT user_id FROM group_members WHERE group_id = ?")
      .all(groupId.trim()) as Array<{ user_id: string }>;

    return rows.map((row) => row.user_id);
  }

  addMember(groupId: string, userId: string, now = new Date()): void {
    this.db
      .prepare("INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)")
      .run(groupId.trim(), userId, now.toISOString());
  }

  removeMember(groupId: string, userId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?")
      .run(groupId.trim(), userId);

    // An empty group is deleted outright — nothing can reference it again.
    if (this.memberCount(groupId) === 0) {
      this.db.prepare("DELETE FROM groups WHERE id = ?").run(groupId.trim());
    }

    return result.changes > 0;
  }

  // Every group the user belongs to, members resolved to usernames.
  listForUser(userId: string): Group[] {
    const rows = this.db
      .prepare(
        `SELECT g.id, g.name, g.creator_user_id, cu.username AS creator_username, g.created_at,
                g.wallpaper_updated_at, g.wallpaper_options, g.nameplate_updated_at, g.nameplate_position
         FROM groups g
         JOIN group_members gm ON gm.group_id = g.id
         LEFT JOIN users cu ON cu.id = g.creator_user_id
         WHERE gm.user_id = ?
         ORDER BY g.created_at DESC`
      )
      .all(userId) as Array<{ id: string; name: string; creator_user_id: string; creator_username: string | null; created_at: string; wallpaper_updated_at: string | null; wallpaper_options: string | null; nameplate_updated_at: string | null; nameplate_position: string | null }>;

    const memberStatement = this.db.prepare(
      `SELECT u.username
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = ?
       ORDER BY u.username ASC`
    );

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      creatorUserId: row.creator_user_id,
      creatorUsername: row.creator_username ?? "",
      createdAt: row.created_at,
      members: (memberStatement.all(row.id) as Array<{ username: string }>).map((member) => member.username),
      wallpaper: row.wallpaper_updated_at
        ? { updatedAt: row.wallpaper_updated_at, options: parseWallpaperOptions(row.wallpaper_options) }
        : null,
      nameplate: row.nameplate_updated_at
        ? { updatedAt: row.nameplate_updated_at, position: parseNameplatePosition(row.nameplate_position) }
        : null,
    }));
  }

  rename(groupId: string, name: string): boolean {
    return this.db.prepare("UPDATE groups SET name = ? WHERE id = ?").run(name, groupId.trim()).changes > 0;
  }

  // Group pictures follow the same rules as user avatars: small, plain
  // server-side metadata visible to members. Any member may change them —
  // a shared space is decorated by whoever lives in it.
  setAvatar(groupId: string, bytes: Buffer | null, mimeType: string | null, now = new Date()): void {
    this.db
      .prepare("UPDATE groups SET avatar = ?, avatar_type = ?, avatar_updated_at = ? WHERE id = ?")
      .run(bytes, mimeType, bytes ? now.toISOString() : null, groupId.trim());
  }

  getAvatar(groupId: string): { bytes: Buffer; mimeType: string; updatedAt: string } | null {
    const row = this.db
      .prepare("SELECT avatar, avatar_type, avatar_updated_at FROM groups WHERE id = ?")
      .get(groupId.trim()) as { avatar: Uint8Array | null; avatar_type: string | null; avatar_updated_at: string | null } | undefined;

    if (!row?.avatar || !row.avatar_type || !row.avatar_updated_at) {
      return null;
    }

    return { bytes: Buffer.from(row.avatar), mimeType: row.avatar_type, updatedAt: row.avatar_updated_at };
  }

  // The shared wallpaper: any member may set it, every member sees it.
  setWallpaper(groupId: string, bytes: Buffer | null, mimeType: string | null, now = new Date()): void {
    if (bytes) {
      this.db
        .prepare("UPDATE groups SET wallpaper = ?, wallpaper_type = ?, wallpaper_updated_at = ? WHERE id = ?")
        .run(bytes, mimeType, now.toISOString(), groupId.trim());
    } else {
      this.db
        .prepare("UPDATE groups SET wallpaper = NULL, wallpaper_type = NULL, wallpaper_updated_at = NULL, wallpaper_options = NULL WHERE id = ?")
        .run(groupId.trim());
    }
  }

  // Returns false when the group has no wallpaper to apply options to.
  setWallpaperOptions(groupId: string, options: WallpaperOptions): boolean {
    return (
      this.db
        .prepare("UPDATE groups SET wallpaper_options = ? WHERE id = ? AND wallpaper IS NOT NULL")
        .run(JSON.stringify(options), groupId.trim()).changes > 0
    );
  }

  // The shared nameplate: any member may set, move or remove it. A new
  // picture starts centred.
  setNameplate(groupId: string, bytes: Buffer | null, mimeType: string | null, now = new Date()): void {
    this.db
      .prepare(
        "UPDATE groups SET nameplate = ?, nameplate_type = ?, nameplate_updated_at = ?, nameplate_position = NULL WHERE id = ?"
      )
      .run(bytes, mimeType, bytes ? now.toISOString() : null, groupId.trim());
  }

  // Returns false when the group has no nameplate to move.
  setNameplatePosition(groupId: string, position: [number, number] | null): boolean {
    return (
      this.db
        .prepare("UPDATE groups SET nameplate_position = ? WHERE id = ? AND nameplate IS NOT NULL")
        .run(position ? JSON.stringify(position) : null, groupId.trim()).changes > 0
    );
  }

  getNameplate(groupId: string): { bytes: Buffer; mimeType: string; updatedAt: string } | null {
    const row = this.db
      .prepare("SELECT nameplate, nameplate_type, nameplate_updated_at FROM groups WHERE id = ?")
      .get(groupId.trim()) as
      | { nameplate: Uint8Array | null; nameplate_type: string | null; nameplate_updated_at: string | null }
      | undefined;

    if (!row?.nameplate || !row.nameplate_type || !row.nameplate_updated_at) {
      return null;
    }

    return { bytes: Buffer.from(row.nameplate), mimeType: row.nameplate_type, updatedAt: row.nameplate_updated_at };
  }

  getWallpaper(groupId: string): { bytes: Buffer; mimeType: string; updatedAt: string } | null {
    const row = this.db
      .prepare("SELECT wallpaper, wallpaper_type, wallpaper_updated_at FROM groups WHERE id = ?")
      .get(groupId.trim()) as
      | { wallpaper: Uint8Array | null; wallpaper_type: string | null; wallpaper_updated_at: string | null }
      | undefined;

    if (!row?.wallpaper || !row.wallpaper_type || !row.wallpaper_updated_at) {
      return null;
    }

    return { bytes: Buffer.from(row.wallpaper), mimeType: row.wallpaper_type, updatedAt: row.wallpaper_updated_at };
  }
}
