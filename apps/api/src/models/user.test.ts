import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  DuplicateUsernameError,
  UserInputValidationError,
  UserRepository,
  normalizeUsername,
  validateNewUserInput,
} from "./user.ts";

function createTestRepository(): UserRepository {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  return new UserRepository(db);
}

test("normalizeUsername trims and lowercases", () => {
  assert.equal(normalizeUsername("  My_User  "), "my_user");
});

test("validateNewUserInput enforces allowed username characters", () => {
  assert.throws(
    () =>
      validateNewUserInput({
        id: "1",
        username: "user-name",
        displayName: "User Name",
        passwordHash: "x".repeat(60),
      }),
    (error: unknown) =>
      error instanceof UserInputValidationError &&
      error.message.includes("username may contain only lowercase letters, numbers, and underscores")
  );
});

test("UserRepository stores normalized unique usernames", () => {
  const repository = createTestRepository();

  const created = repository.create({
    id: "u1",
    username: "  Alice_1  ",
    displayName: "Alice",
    passwordHash: "x".repeat(60),
  });

  assert.equal(created.username, "alice_1");
  assert.equal(repository.getByUsername("ALICE_1")?.id, "u1");

  assert.throws(
    () =>
      repository.create({
        id: "u2",
        username: "alice_1",
        displayName: "Alice Two",
        passwordHash: "y".repeat(60),
      }),
    (error: unknown) => error instanceof DuplicateUsernameError
  );
});
