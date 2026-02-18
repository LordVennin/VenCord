import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  DeviceInputValidationError,
  DeviceRepository,
  normalizeDeviceName,
  validateDeviceName,
} from "./device.ts";

function createTestRepository(): DeviceRepository {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      installation_id TEXT NOT NULL,
      device_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      revoked_at TEXT
    );
  `);

  db.exec(`
    CREATE UNIQUE INDEX idx_devices_user_installation_active
    ON devices(user_id, installation_id)
    WHERE revoked_at IS NULL;
  `);

  return new DeviceRepository(db);
}

test("normalizeDeviceName trims surrounding whitespace", () => {
  assert.equal(normalizeDeviceName("  My Laptop  "), "My Laptop");
});

test("validateDeviceName enforces non-empty and no control characters", () => {
  assert.equal(validateDeviceName("  Primary Device  "), "Primary Device");

  assert.throws(
    () => validateDeviceName("\n"),
    (error: unknown) =>
      error instanceof DeviceInputValidationError &&
      error.message.includes("deviceName length must be between 1 and 64 characters")
  );

  assert.throws(
    () => validateDeviceName("Device\u0007Name"),
    (error: unknown) =>
      error instanceof DeviceInputValidationError && error.message.includes("must not include control characters")
  );
});

test("DeviceRepository creates and reads latest active device", () => {
  const repository = createTestRepository();

  repository.create({
    id: "d1",
    userId: "u1",
    installationId: "inst-1",
    deviceName: "First",
    lastSeenAt: new Date("2024-01-01T10:00:00.000Z"),
  });

  repository.create({
    id: "d2",
    userId: "u1",
    installationId: "inst-2",
    deviceName: "Second",
    lastSeenAt: new Date("2024-01-01T11:00:00.000Z"),
  });

  const latest = repository.findLatestActiveByUserId("u1");

  assert.ok(latest);
  assert.equal(latest.id, "d2");
  assert.equal(latest.deviceName, "Second");
});


test("DeviceRepository finds by installationId and updates lastSeenAt", () => {
  const repository = createTestRepository();

  repository.create({
    id: "d3",
    userId: "u1",
    installationId: "inst-3",
    deviceName: "Third",
    lastSeenAt: new Date("2024-01-01T10:00:00.000Z"),
  });

  const found = repository.findActiveByUserIdAndInstallationId("u1", "inst-3");
  assert.ok(found);
  assert.equal(found.deviceName, "Third");

  const touchedAt = new Date("2024-01-01T12:00:00.000Z");
  repository.touchLastSeen("d3", touchedAt);

  const touched = repository.findActiveByUserIdAndInstallationId("u1", "inst-3");
  assert.ok(touched);
  assert.equal(touched.lastSeenAt.toISOString(), touchedAt.toISOString());
});


test("DeviceRepository createOrReturnActive is idempotent per installation and allows multiple devices per user", () => {
  const repository = createTestRepository();

  const first = repository.createOrReturnActive({
    id: "d4",
    userId: "u1",
    installationId: "inst-4",
    deviceName: "Tablet",
  });

  assert.equal(first.created, true);
  assert.equal(first.device.id, "d4");

  const second = repository.createOrReturnActive({
    id: "d5",
    userId: "u1",
    installationId: "inst-4",
    deviceName: "Renamed Tablet",
  });

  assert.equal(second.created, false);
  assert.equal(second.device.id, "d4");
  assert.equal(second.device.deviceName, "Tablet");

  const third = repository.createOrReturnActive({
    id: "d6",
    userId: "u1",
    installationId: "inst-6",
    deviceName: "Phone",
  });

  assert.equal(third.created, true);
  assert.equal(third.device.id, "d6");

  const firstInstallation = repository.findActiveByUserIdAndInstallationId("u1", "inst-4");
  assert.ok(firstInstallation);
  assert.equal(firstInstallation.id, "d4");

  const secondInstallation = repository.findActiveByUserIdAndInstallationId("u1", "inst-6");
  assert.ok(secondInstallation);
  assert.equal(secondInstallation.id, "d6");
});


test("DeviceRepository can rename and revoke active devices", () => {
  const repository = createTestRepository();

  repository.create({
    id: "d7",
    userId: "u1",
    installationId: "inst-7",
    deviceName: "Office PC",
  });

  const renamed = repository.renameActiveByIdAndUserId("d7", "u1", "  Home PC  ");
  assert.ok(renamed);
  assert.equal(renamed.deviceName, "Home PC");

  const revoked = repository.revokeByIdAndUserId("d7", "u1");
  assert.ok(revoked);
  assert.ok(revoked.revokedAt instanceof Date);

  const afterRevoke = repository.findActiveByIdAndUserId("d7", "u1");
  assert.equal(afterRevoke, undefined);

  const renameAfterRevoke = repository.renameActiveByIdAndUserId("d7", "u1", "Again");
  assert.equal(renameAfterRevoke, undefined);
});
