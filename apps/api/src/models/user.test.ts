import assert from "node:assert/strict";
import test from "node:test";

import {
  DuplicateUsernameError,
  UserInputValidationError,
  UserTable,
  normalizeUsername,
  validateNewUserInput,
} from "./user.ts";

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

test("UserTable stores normalized unique usernames", () => {
  const table = new UserTable();

  const created = table.create({
    id: "u1",
    username: "  Alice_1  ",
    displayName: "Alice",
    passwordHash: "x".repeat(60),
  });

  assert.equal(created.username, "alice_1");
  assert.equal(table.getByUsername("ALICE_1")?.id, "u1");

  assert.throws(
    () =>
      table.create({
        id: "u2",
        username: "alice_1",
        displayName: "Alice Two",
        passwordHash: "y".repeat(60),
      }),
    (error: unknown) => error instanceof DuplicateUsernameError
  );
});
