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
