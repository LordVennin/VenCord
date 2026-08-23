import type { DatabaseSync } from "node:sqlite";

export type SignedPreKeyInput = {
  keyId: number;
  publicKey: string;
  signature: string;
};

export type OneTimePreKeyInput = {
  keyId: number;
  publicKey: string;
};

export type SignalBundleInput = {
  registrationId: number;
  identityKey: string;
  signedPreKey: SignedPreKeyInput;
  oneTimePreKeys: OneTimePreKeyInput[];
};

export type ClaimedBundle = {
  registrationId: number;
  identityKey: string;
  signedPreKey: SignedPreKeyInput;
  preKey: OneTimePreKeyInput | null;
  remainingOneTimePreKeys: number;
};

export class PrekeyValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "PrekeyValidationError";
    this.field = field;
  }
}

const MAX_KEY_MATERIAL_LENGTH = 4096;
const MAX_ONE_TIME_PREKEYS_PER_UPLOAD = 200;

function assertKeyId(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new PrekeyValidationError(field, `${field} must be a non-negative integer`);
  }

  return value as number;
}

function assertKeyMaterial(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_MATERIAL_LENGTH) {
    throw new PrekeyValidationError(field, `${field} must be a non-empty base64 string`);
  }

  return value;
}

export function validateOneTimePreKeysInput(payload: unknown): OneTimePreKeyInput[] {
  const body = (typeof payload === "object" && payload !== null ? payload : {}) as Record<string, unknown>;
  const raw = Array.isArray(body.oneTimePreKeys) ? body.oneTimePreKeys : [];

  if (raw.length === 0 || raw.length > MAX_ONE_TIME_PREKEYS_PER_UPLOAD) {
    throw new PrekeyValidationError("oneTimePreKeys", `oneTimePreKeys must contain between 1 and ${MAX_ONE_TIME_PREKEYS_PER_UPLOAD} entries`);
  }

  return raw.map((entry, index) => {
    const record = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;

    return {
      keyId: assertKeyId(record.keyId, `oneTimePreKeys[${index}].keyId`),
      publicKey: assertKeyMaterial(record.publicKey, `oneTimePreKeys[${index}].publicKey`),
    };
  });
}

export function validateSignalBundleInput(payload: unknown): SignalBundleInput {
  if (typeof payload !== "object" || payload === null) {
    throw new PrekeyValidationError("body", "request body must be an object");
  }

  const body = payload as Record<string, unknown>;
  const signedPreKeyRaw = body.signedPreKey;

  if (typeof signedPreKeyRaw !== "object" || signedPreKeyRaw === null) {
    throw new PrekeyValidationError("signedPreKey", "signedPreKey must be an object");
  }

  const signedPreKey = signedPreKeyRaw as Record<string, unknown>;
  const oneTimePreKeysRaw = Array.isArray(body.oneTimePreKeys) ? body.oneTimePreKeys : [];

  if (oneTimePreKeysRaw.length > MAX_ONE_TIME_PREKEYS_PER_UPLOAD) {
    throw new PrekeyValidationError("oneTimePreKeys", `at most ${MAX_ONE_TIME_PREKEYS_PER_UPLOAD} one-time prekeys per upload`);
  }

  return {
    registrationId: assertKeyId(body.registrationId, "registrationId"),
    identityKey: assertKeyMaterial(body.identityKey, "identityKey"),
    signedPreKey: {
      keyId: assertKeyId(signedPreKey.keyId, "signedPreKey.keyId"),
      publicKey: assertKeyMaterial(signedPreKey.publicKey, "signedPreKey.publicKey"),
      signature: assertKeyMaterial(signedPreKey.signature, "signedPreKey.signature"),
    },
    oneTimePreKeys: oneTimePreKeysRaw.map((entry, index) => {
      const record = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;

      return {
        keyId: assertKeyId(record.keyId, `oneTimePreKeys[${index}].keyId`),
        publicKey: assertKeyMaterial(record.publicKey, `oneTimePreKeys[${index}].publicKey`),
      };
    }),
  };
}

export class PrekeyRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // Replaces the device's bundle and its whole one-time prekey pool. Uploading
  // is a full re-publish, so stale pool entries can never outlive the identity
  // or signed prekey they belong to.
  replaceBundle(deviceId: string, userId: string, input: SignalBundleInput, now = new Date()): void {
    const timestamp = now.toISOString();
    this.db.exec("BEGIN IMMEDIATE TRANSACTION;");

    try {
      this.db
        .prepare(
          `INSERT INTO device_signal_bundles
             (device_id, user_id, registration_id, identity_key, signed_prekey_id, signed_prekey_public, signed_prekey_signature, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (device_id) DO UPDATE SET
             registration_id = excluded.registration_id,
             identity_key = excluded.identity_key,
             signed_prekey_id = excluded.signed_prekey_id,
             signed_prekey_public = excluded.signed_prekey_public,
             signed_prekey_signature = excluded.signed_prekey_signature,
             updated_at = excluded.updated_at`
        )
        .run(
          deviceId,
          userId,
          input.registrationId,
          input.identityKey,
          input.signedPreKey.keyId,
          input.signedPreKey.publicKey,
          input.signedPreKey.signature,
          timestamp
        );

      this.db.prepare("DELETE FROM one_time_prekeys WHERE device_id = ?").run(deviceId);
      this.insertOneTimePreKeys(deviceId, input.oneTimePreKeys, timestamp);
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  // Appends to the pool without touching the bundle (top-up path).
  addOneTimePreKeys(deviceId: string, preKeys: OneTimePreKeyInput[], now = new Date()): void {
    const timestamp = now.toISOString();
    this.db.exec("BEGIN IMMEDIATE TRANSACTION;");

    try {
      this.insertOneTimePreKeys(deviceId, preKeys, timestamp);
      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  private insertOneTimePreKeys(deviceId: string, preKeys: OneTimePreKeyInput[], timestamp: string): void {
    const statement = this.db.prepare(
      `INSERT INTO one_time_prekeys (device_id, key_id, public_key, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (device_id, key_id) DO UPDATE SET
         public_key = excluded.public_key,
         created_at = excluded.created_at`
    );

    for (const preKey of preKeys) {
      statement.run(deviceId, preKey.keyId, preKey.publicKey, timestamp);
    }
  }

  deleteAllForDevice(deviceId: string): void {
    this.db.prepare("DELETE FROM one_time_prekeys WHERE device_id = ?").run(deviceId);
    this.db.prepare("DELETE FROM device_signal_bundles WHERE device_id = ?").run(deviceId);
  }

  hasBundle(deviceId: string): boolean {
    return (
      this.db.prepare("SELECT device_id FROM device_signal_bundles WHERE device_id = ?").get(deviceId) !== undefined
    );
  }

  countOneTimePreKeys(deviceId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS total FROM one_time_prekeys WHERE device_id = ?").get(deviceId) as
      | { total: number }
      | undefined;

    return row?.total ?? 0;
  }

  // Atomically pops one one-time prekey (if any) together with the bundle.
  // BEGIN IMMEDIATE takes the write lock up front, so concurrent claims can
  // never hand out the same one-time prekey. A bundle without a one-time
  // prekey is still valid (X3DH degrades gracefully); preKey is null then.
  claimBundle(deviceId: string): ClaimedBundle | null {
    this.db.exec("BEGIN IMMEDIATE TRANSACTION;");

    try {
      const bundleRow = this.db
        .prepare(
          `SELECT registration_id, identity_key, signed_prekey_id, signed_prekey_public, signed_prekey_signature
           FROM device_signal_bundles WHERE device_id = ?`
        )
        .get(deviceId) as
        | {
            registration_id: number;
            identity_key: string;
            signed_prekey_id: number;
            signed_prekey_public: string;
            signed_prekey_signature: string;
          }
        | undefined;

      if (!bundleRow) {
        this.db.exec("ROLLBACK;");
        return null;
      }

      const preKeyRow = this.db
        .prepare(
          `DELETE FROM one_time_prekeys
           WHERE device_id = ? AND key_id = (
             SELECT key_id FROM one_time_prekeys WHERE device_id = ? ORDER BY key_id ASC LIMIT 1
           )
           RETURNING key_id, public_key`
        )
        .get(deviceId, deviceId) as { key_id: number; public_key: string } | undefined;

      const remaining = this.countOneTimePreKeys(deviceId);
      this.db.exec("COMMIT;");

      return {
        registrationId: bundleRow.registration_id,
        identityKey: bundleRow.identity_key,
        signedPreKey: {
          keyId: bundleRow.signed_prekey_id,
          publicKey: bundleRow.signed_prekey_public,
          signature: bundleRow.signed_prekey_signature,
        },
        preKey: preKeyRow ? { keyId: preKeyRow.key_id, publicKey: preKeyRow.public_key } : null,
        remainingOneTimePreKeys: remaining,
      };
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }
  }
}
