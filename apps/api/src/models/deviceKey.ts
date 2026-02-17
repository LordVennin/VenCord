import type { DatabaseSync } from "node:sqlite";

export type DeviceKey = {
  deviceId: string;
  userId: string;
  publicKey: string;
  algorithm: Record<string, unknown>;
  fingerprint: string;
  createdAt: Date;
  updatedAt: Date;
};

export type DevicePublicKeyRecord = {
  deviceId: string;
  publicKey: string;
  algorithm: Record<string, unknown>;
  fingerprint: string;
  updatedAt: Date;
};

type DeviceKeyRow = {
  device_id: string;
  user_id: string;
  public_key: string;
  algorithm_json: string;
  fingerprint: string;
  created_at: string;
  updated_at: string;
};

function parseAlgorithm(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function mapDeviceKeyRow(row: DeviceKeyRow): DeviceKey {
  return {
    deviceId: row.device_id,
    userId: row.user_id,
    publicKey: row.public_key,
    algorithm: parseAlgorithm(row.algorithm_json),
    fingerprint: row.fingerprint,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export class DeviceKeyRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  upsert(input: {
    deviceId: string;
    userId: string;
    publicKey: string;
    algorithm: Record<string, unknown>;
    fingerprint: string;
    now?: Date;
  }): { key: DeviceKey; created: boolean } {
    const now = input.now ?? new Date();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO device_keys (device_id, user_id, public_key, algorithm_json, fingerprint, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.deviceId.trim(),
        input.userId.trim(),
        input.publicKey,
        JSON.stringify(input.algorithm),
        input.fingerprint,
        now.toISOString(),
        now.toISOString()
      );

    if (result.changes === 0) {
      this.db
        .prepare(
          `UPDATE device_keys
           SET public_key = ?, algorithm_json = ?, fingerprint = ?, updated_at = ?
           WHERE device_id = ? AND user_id = ?`
        )
        .run(
          input.publicKey,
          JSON.stringify(input.algorithm),
          input.fingerprint,
          now.toISOString(),
          input.deviceId.trim(),
          input.userId.trim()
        );
    }

    const key = this.findByDeviceIdAndUserId(input.deviceId, input.userId);

    if (!key) {
      throw new Error("failed to persist device key metadata");
    }

    return { key, created: result.changes > 0 };
  }

  findByDeviceIdAndUserId(deviceId: string, userId: string): DeviceKey | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM device_keys
         WHERE device_id = ? AND user_id = ?
         LIMIT 1`
      )
      .get(deviceId.trim(), userId.trim()) as DeviceKeyRow | undefined;

    return row ? mapDeviceKeyRow(row) : undefined;
  }

  listByDeviceIdsAndUserId(deviceIds: string[], userId: string): Map<string, DeviceKey> {
    const normalizedIds = deviceIds.map((id) => id.trim()).filter(Boolean);

    if (normalizedIds.length === 0) {
      return new Map();
    }

    const placeholders = normalizedIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM device_keys
         WHERE user_id = ? AND device_id IN (${placeholders})`
      )
      .all(userId.trim(), ...normalizedIds) as DeviceKeyRow[];

    return new Map(rows.map((row) => [row.device_id, mapDeviceKeyRow(row)]));
  }

  listPublicByDeviceIdsAndUserId(deviceIds: string[], userId: string): DevicePublicKeyRecord[] {
    const normalizedIds = deviceIds.map((id) => id.trim()).filter(Boolean);

    if (normalizedIds.length === 0) {
      return [];
    }

    const placeholders = normalizedIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT device_id, public_key, algorithm_json, fingerprint, updated_at FROM device_keys
         WHERE user_id = ? AND device_id IN (${placeholders})
         ORDER BY updated_at DESC, device_id ASC`
      )
      .all(userId.trim(), ...normalizedIds) as Array<{
      device_id: string;
      public_key: string;
      algorithm_json: string;
      fingerprint: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      deviceId: row.device_id,
      publicKey: row.public_key,
      algorithm: parseAlgorithm(row.algorithm_json),
      fingerprint: row.fingerprint,
      updatedAt: new Date(row.updated_at),
    }));
  }
}
