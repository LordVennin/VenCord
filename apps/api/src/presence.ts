import type { Device } from "./models/device.ts";

export type PresenceStatus = "online" | "offline";

export type UserPresence = {
  status: PresenceStatus;
  lastSeenAt: string | null;
};

const DEFAULT_ONLINE_WINDOW_SECONDS = 60;

export function getPresenceOnlineWindowSeconds(): number {
  const configured = Number(process.env.PRESENCE_ONLINE_WINDOW_SECONDS ?? "");

  if (!Number.isFinite(configured) || configured <= 0) {
    return DEFAULT_ONLINE_WINDOW_SECONDS;
  }

  return Math.floor(configured);
}

export function calculateUserPresenceFromDevices(
  devices: Device[],
  options: { now?: Date; onlineWindowSeconds?: number } = {},
): UserPresence {
  const now = options.now ?? new Date();
  const onlineWindowSeconds = options.onlineWindowSeconds ?? getPresenceOnlineWindowSeconds();

  if (devices.length === 0) {
    return {
      status: "offline",
      lastSeenAt: null,
    };
  }

  const latestLastSeenAt = devices.reduce((latest, device) =>
    device.lastSeenAt.getTime() > latest.getTime() ? device.lastSeenAt : latest,
  devices[0].lastSeenAt);

  const hasActiveDevice = devices.some((device) => now.getTime() - device.lastSeenAt.getTime() <= onlineWindowSeconds * 1000);

  return {
    status: hasActiveDevice ? "online" : "offline",
    lastSeenAt: latestLastSeenAt.toISOString(),
  };
}
