import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDatabase } from "./db.ts";
import { GroupRepository } from "./models/groups.ts";
import { UserRepository } from "./models/user.ts";

// A replaced or removed picture must not survive anywhere in the database
// files, not even in free space a copy of the file could reveal.
test("replaced and removed pictures leave no bytes behind on disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "venpoint-securedelete-"));
  const path = join(dir, "api.sqlite");

  try {
    const db = createDatabase(path);
    db.prepare("INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES ('u1', 'owner', 'owner', 'x', ?)").run(
      new Date().toISOString()
    );
    const groups = new GroupRepository(db);
    const users = new UserRepository(db);
    groups.create("g1", "club", "u1", ["u1"]);

    const marker = Buffer.from("OLD-PICTURE-MUST-BE-GONE-".repeat(400));
    groups.setNameplate("g1", marker, "image/png");
    groups.setWallpaper("g1", marker, "image/png");
    groups.setAvatar("g1", marker, "image/png");
    users.setBanner("u1", marker, "image/png");

    // Replaced, then removed.
    const other = Buffer.from("new picture ".repeat(400));
    groups.setNameplate("g1", other, "image/png");
    groups.setWallpaper("g1", null, null);
    groups.setAvatar("g1", other, "image/png");
    users.setBanner("u1", null, null);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.close();

    const needle = Buffer.from("OLD-PICTURE-MUST-BE-GONE-");

    for (const file of [path, `${path}-wal`]) {
      if (existsSync(file)) {
        assert.equal(readFileSync(file).indexOf(needle), -1, `${file} still holds the old picture`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
