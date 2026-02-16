import type { DatabaseSync } from "node:sqlite";

export type Device = {
  id: string;
  userId: string;
  installationId: string;
  deviceName: string;
  createdAt: Date;
  lastSeenAt: Date;
  revokedAt?: Date;
};

export type NewDeviceInput = {
  id: string;
  userId: string;
  installationId: string;
  deviceName: string;
  createdAt?: Date;
  lastSeenAt?: Date;
  revokedAt?: Date;
};

export class DeviceInputValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "DeviceInputValidationError";
    this.field = field;
  }
}

const DEVICE_NAME_MIN_LENGTH = 1;
const DEVICE_NAME_MAX_LENGTH = 64;
const INSTALLATION_ID_MIN_LENGTH = 1;
const INSTALLATION_ID_MAX_LENGTH = 128;
const ID_MIN_LENGTH = 1;
const ID_MAX_LENGTH = 128;
const CONTROL_CHARACTERS_PATTERN = /[\u0000-\u001F\u007F]/;

function ensureLength(value: string, min: number, max: number, fieldName: string): void {
  if (value.length < min || value.length > max) {
    throw new DeviceInputValidationError(
      fieldName,
      `${fieldName} length must be between ${min} and ${max} characters`
    );
  }
}

export function normalizeDeviceName(deviceName: string): string {
  return deviceName.trim();
}

export function validateDeviceName(deviceName: string): string {
  const normalizedName = normalizeDeviceName(deviceName);
  ensureLength(normalizedName, DEVICE_NAME_MIN_LENGTH, DEVICE_NAME_MAX_LENGTH, "deviceName");

  if (CONTROL_CHARACTERS_PATTERN.test(normalizedName)) {
    throw new DeviceInputValidationError("deviceName", "deviceName must not include control characters");
  }

  return normalizedName;
}

export function validateNewDeviceInput(input: NewDeviceInput): Device {
  const id = input.id.trim();
  const userId = input.userId.trim();
  const installationId = input.installationId.trim();
  const deviceName = validateDeviceName(input.deviceName);
  const createdAt = input.createdAt ?? new Date();
  const lastSeenAt = input.lastSeenAt ?? createdAt;
  const revokedAt = input.revokedAt;

  ensureLength(id, ID_MIN_LENGTH, ID_MAX_LENGTH, "id");
  ensureLength(userId, ID_MIN_LENGTH, ID_MAX_LENGTH, "userId");
  ensureLength(
    installationId,
    INSTALLATION_ID_MIN_LENGTH,
    INSTALLATION_ID_MAX_LENGTH,
    "installationId"
  );

  if (Number.isNaN(createdAt.getTime())) {
    throw new DeviceInputValidationError("createdAt", "createdAt must be a valid date");
  }

  if (Number.isNaN(lastSeenAt.getTime())) {
    throw new DeviceInputValidationError("lastSeenAt", "lastSeenAt must be a valid date");
  }

  if (revokedAt && Number.isNaN(revokedAt.getTime())) {
    throw new DeviceInputValidationError("revokedAt", "revokedAt must be a valid date when provided");
  }

  return {
    id,
    userId,
    installationId,
    deviceName,
    createdAt,
    lastSeenAt,
    revokedAt,
  };
}

type DeviceRow = {
  id: string;
  user_id: string;
  installation_id: string;
  device_name: string;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
};

function mapDeviceRow(row: DeviceRow): Device {
  return {
    id: row.id,
    userId: row.user_id,
    installationId: row.installation_id,
    deviceName: row.device_name,
    createdAt: new Date(row.created_at),
    lastSeenAt: new Date(row.last_seen_at),
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : undefined,
  };
}

export class DeviceRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(input: NewDeviceInput): Device {
    const device = validateNewDeviceInput(input);

    this.db
      .prepare(
        `INSERT INTO devices (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        device.id,
        device.userId,
        device.installationId,
        device.deviceName,
        device.createdAt.toISOString(),
        device.lastSeenAt.toISOString(),
        device.revokedAt ? device.revokedAt.toISOString() : null
      );

    return device;
  }

  createOrReturnActive(input: NewDeviceInput): { device: Device; created: boolean } {
    const device = validateNewDeviceInput(input);

    const insertResult = this.db
      .prepare(
        `INSERT OR IGNORE INTO devices (id, user_id, installation_id, device_name, created_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        device.id,
        device.userId,
        device.installationId,
        device.deviceName,
        device.createdAt.toISOString(),
        device.lastSeenAt.toISOString(),
        device.revokedAt ? device.revokedAt.toISOString() : null
      );

    if (insertResult.changes > 0) {
      return { device, created: true };
    }

    const existingDevice = this.findActiveByUserIdAndInstallationId(device.userId, device.installationId);

    if (!existingDevice) {
      throw new Error("failed to resolve device after unique insert");
    }

    return { device: existingDevice, created: false };
  }

  findLatestActiveByUserId(userId: string): Device | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM devices
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY last_seen_at DESC, created_at DESC, id DESC
         LIMIT 1`
      )
      .get(userId.trim()) as DeviceRow | undefined;

    return row ? mapDeviceRow(row) : undefined;
  }

  findActiveByUserIdAndInstallationId(userId: string, installationId: string): Device | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM devices
         WHERE user_id = ? AND installation_id = ? AND revoked_at IS NULL
         LIMIT 1`
      )
      .get(userId.trim(), installationId.trim()) as DeviceRow | undefined;

    return row ? mapDeviceRow(row) : undefined;
  }

  findActiveById(deviceId: string): Device | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM devices
         WHERE id = ? AND revoked_at IS NULL
         LIMIT 1`
      )
      .get(deviceId.trim()) as DeviceRow | undefined;

    return row ? mapDeviceRow(row) : undefined;
  }

  findActiveByIdAndUserId(deviceId: string, userId: string): Device | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM devices
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL
         LIMIT 1`
      )
      .get(deviceId.trim(), userId.trim()) as DeviceRow | undefined;

    return row ? mapDeviceRow(row) : undefined;
  }

  listActiveByUserId(userId: string): Device[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM devices
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY last_seen_at DESC, created_at DESC, id DESC`
      )
      .all(userId.trim()) as DeviceRow[];

    return rows.map(mapDeviceRow);
  }

  renameActiveByIdAndUserId(deviceId: string, userId: string, deviceName: string): Device | undefined {
    const normalizedDeviceName = validateDeviceName(deviceName);
    const nowIso = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE devices
         SET device_name = ?, last_seen_at = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`
      )
      .run(normalizedDeviceName, nowIso, deviceId.trim(), userId.trim());

    if (result.changes === 0) {
      return undefined;
    }

    return this.findActiveByIdAndUserId(deviceId, userId);
  }

  revokeByIdAndUserId(deviceId: string, userId: string, revokedAt = new Date()): Device | undefined {
    const result = this.db
      .prepare(
        `UPDATE devices
         SET revoked_at = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`
      )
      .run(revokedAt.toISOString(), deviceId.trim(), userId.trim());

    if (result.changes === 0) {
      return undefined;
    }

    const row = this.db
      .prepare(
        `SELECT * FROM devices
         WHERE id = ? AND user_id = ?
         LIMIT 1`
      )
      .get(deviceId.trim(), userId.trim()) as DeviceRow | undefined;

    return row ? mapDeviceRow(row) : undefined;
  }

  touchLastSeen(deviceId: string, when = new Date()): void {
    this.db.prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`).run(when.toISOString(), deviceId.trim());
  }
}
