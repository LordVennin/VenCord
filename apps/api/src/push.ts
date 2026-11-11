import type { DatabaseSync } from "node:sqlite";
import webpush from "web-push";

export type PushSubscriptionInput = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

export class PushValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushValidationError";
  }
}

const MAX_ENDPOINT_LENGTH = 2048;
const MAX_KEY_LENGTH = 256;

export function validatePushSubscription(payload: unknown): PushSubscriptionInput {
  const body = (typeof payload === "object" && payload !== null ? payload : {}) as Record<string, unknown>;
  const keys = (typeof body.keys === "object" && body.keys !== null ? body.keys : {}) as Record<string, unknown>;
  const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
  const p256dh = typeof keys.p256dh === "string" ? keys.p256dh.trim() : "";
  const auth = typeof keys.auth === "string" ? keys.auth.trim() : "";

  if (!endpoint || endpoint.length > MAX_ENDPOINT_LENGTH || !/^https:\/\//.test(endpoint)) {
    throw new PushValidationError("endpoint must be an https URL");
  }

  if (!p256dh || p256dh.length > MAX_KEY_LENGTH || !auth || auth.length > MAX_KEY_LENGTH) {
    throw new PushValidationError("keys.p256dh and keys.auth are required");
  }

  return { endpoint, keys: { p256dh, auth } };
}

type PushRow = { device_id: string; endpoint: string; p256dh: string; auth: string };

// Web Push wakes devices that have no live connection. The payload carries
// only the sender's username — never message content — and is encrypted to the
// subscription's own keys (RFC 8291), so the push service cannot read even
// that. The woken client syncs and decrypts locally as usual.
export class PushService {
  private readonly db: DatabaseSync;
  private readonly configured: boolean;

  constructor(db: DatabaseSync) {
    this.db = db;

    const publicKey = (process.env.VAPID_PUBLIC_KEY ?? "").trim();
    const privateKey = (process.env.VAPID_PRIVATE_KEY ?? "").trim();
    const subject = (process.env.VAPID_SUBJECT ?? "mailto:admin@example.com").trim();
    this.configured = Boolean(publicKey && privateKey);

    if (this.configured) {
      webpush.setVapidDetails(subject, publicKey, privateKey);
    }
  }

  get publicKey(): string | null {
    return this.configured ? (process.env.VAPID_PUBLIC_KEY ?? "").trim() : null;
  }

  get enabled(): boolean {
    return this.configured;
  }

  save(deviceId: string, userId: string, subscription: PushSubscriptionInput, now = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO push_subscriptions (device_id, user_id, endpoint, p256dh, auth, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET
           endpoint = excluded.endpoint,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           created_at = excluded.created_at`
      )
      .run(deviceId, userId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, now.toISOString());
  }

  // The browser replaced a subscription while the app was closed. The
  // service worker has no session, so it proves ownership with the one
  // secret it does hold: the old endpoint URL (unguessable, issued by the
  // push service to this browser alone). Returns whether a row matched.
  rotate(oldEndpoint: string, subscription: PushSubscriptionInput, now = new Date()): boolean {
    const result = this.db
      .prepare("UPDATE push_subscriptions SET endpoint = ?, p256dh = ?, auth = ?, created_at = ? WHERE endpoint = ?")
      .run(subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, now.toISOString(), oldEndpoint);
    return Number(result.changes) > 0;
  }

  delete(deviceId: string): void {
    this.db.prepare("DELETE FROM push_subscriptions WHERE device_id = ?").run(deviceId);
  }

  // Fire-and-forget: a failed push must never fail the send that triggered it,
  // because the mailbox — not push — is the delivery mechanism.
  async notify(deviceId: string, senderUsername: string, group?: { id: string; name: string }): Promise<void> {
    if (!this.configured) {
      return;
    }

    const row = this.db
      .prepare("SELECT device_id, endpoint, p256dh, auth FROM push_subscriptions WHERE device_id = ?")
      .get(deviceId) as PushRow | undefined;

    if (!row) {
      return;
    }

    try {
      await webpush.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        JSON.stringify({ sender: senderUsername, ...(group ? { group: group.name, gid: group.id } : {}) }),
        // A chat message is time-sensitive: "high" asks the push service to
        // wake a dozing phone now instead of batching it for the next wake.
        // Undelivered pushes are dropped after a day — the mailbox still
        // holds the message, so a stale buzz would only be noise.
        { urgency: "high", TTL: 24 * 60 * 60 }
      );
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode;

      // 404/410 mean the browser threw the subscription away; anything else is
      // transient and the next message will retry.
      if (statusCode === 404 || statusCode === 410) {
        this.delete(deviceId);
      } else {
        console.warn(`Push to device ${deviceId} failed (${statusCode ?? "no status"}).`);
      }
    }
  }
}
