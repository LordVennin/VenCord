export type User = {
  id: string;
  username: string;
  displayName: string;
  passwordHash: string;
  createdAt: Date;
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

export const USERS_TABLE_DDL = `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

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

export class UserTable {
  private readonly usersById = new Map<string, User>();
  private readonly userIdByUsername = new Map<string, string>();

  create(input: NewUserInput): User {
    const user = validateNewUserInput(input);

    if (this.usersById.has(user.id)) {
      throw new Error("user id already exists");
    }

    if (this.userIdByUsername.has(user.username)) {
      throw new DuplicateUsernameError(user.username);
    }

    this.usersById.set(user.id, user);
    this.userIdByUsername.set(user.username, user.id);

    return user;
  }

  getById(id: string): User | undefined {
    return this.usersById.get(id.trim());
  }

  getByUsername(username: string): User | undefined {
    const normalizedUsername = normalizeUsername(username);
    const userId = this.userIdByUsername.get(normalizedUsername);
    return userId ? this.usersById.get(userId) : undefined;
  }
}
