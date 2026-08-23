import type { DatabaseSync } from "node:sqlite";

export type OutboundMessageInput = {
  recipientDeviceId: string;
  messageType: number;
  body: string;
};

export type StoredMailboxMessage = {
  seq: number;
  senderUserId: string;
  senderUsername: string;
  senderDeviceId: string;
  messageType: number;
  body: string;
  createdAt: string;
};

export class MailboxValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "MailboxValidationError";
    this.field = field;
  }
}

const MAX_BODY_LENGTH = 128 * 1024;
const MAX_MESSAGES_PER_POST = 64;
export const DEFAULT_FETCH_LIMIT = 100;
const MAX_FETCH_LIMIT = 500;

export function validateOutboundMessages(payload: unknown): OutboundMessageInput[] {
  if (typeof payload !== "object" || payload === null || !Array.isArray((payload as Record<string, unknown>).messages)) {
    throw new MailboxValidationError("messages", "body must contain a messages array");
  }

  const rawMessages = (payload as { messages: unknown[] }).messages;

  if (rawMessages.length === 0 || rawMessages.length > MAX_MESSAGES_PER_POST) {
    throw new MailboxValidationError("messages", `messages must contain between 1 and ${MAX_MESSAGES_PER_POST} entries`);
  }

  return rawMessages.map((entry, index) => {
    const record = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;

    if (typeof record.recipientDeviceId !== "string" || record.recipientDeviceId.length === 0) {
      throw new MailboxValidationError(`messages[${index}].recipientDeviceId`, "recipientDeviceId is required");
    }

    if (!Number.isSafeInteger(record.messageType)) {
      throw new MailboxValidationError(`messages[${index}].messageType`, "messageType must be an integer");
    }

    if (typeof record.body !== "string" || record.body.length === 0 || record.body.length > MAX_BODY_LENGTH) {
      throw new MailboxValidationError(`messages[${index}].body`, `body must be a non-empty string of at most ${MAX_BODY_LENGTH} characters`);
    }

    return {
      recipientDeviceId: record.recipientDeviceId,
      messageType: record.messageType as number,
      body: record.body,
    };
  });
}

export function clampFetchLimit(value: number | null): number {
  if (value === null || !Number.isSafeInteger(value) || value <= 0) {
    return DEFAULT_FETCH_LIMIT;
  }

  return Math.min(value, MAX_FETCH_LIMIT);
}

export class MailboxRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  // All rows of one send land in a single transaction: a multi-device message
  // is either fully queued or not queued at all.
  enqueue(
    sender: { userId: string; username: string; deviceId: string },
    messages: OutboundMessageInput[],
    now = new Date()
  ): number {
    const timestamp = now.toISOString();
    const statement = this.db.prepare(
      `INSERT INTO mailbox_messages
         (recipient_device_id, sender_user_id, sender_username, sender_device_id, message_type, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );

    this.db.exec("BEGIN IMMEDIATE TRANSACTION;");

    try {
      for (const message of messages) {
        statement.run(
          message.recipientDeviceId,
          sender.userId,
          sender.username,
          sender.deviceId,
          message.messageType,
          message.body,
          timestamp
        );
      }

      this.db.exec("COMMIT;");
    } catch (error) {
      this.db.exec("ROLLBACK;");
      throw error;
    }

    return messages.length;
  }

  listAfter(recipientDeviceId: string, afterSeq: number, limit: number): StoredMailboxMessage[] {
    const rows = this.db
      .prepare(
        `SELECT seq, sender_user_id, sender_username, sender_device_id, message_type, body, created_at
         FROM mailbox_messages
         WHERE recipient_device_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`
      )
      .all(recipientDeviceId, afterSeq, limit) as Array<{
      seq: number;
      sender_user_id: string;
      sender_username: string;
      sender_device_id: string;
      message_type: number;
      body: string;
      created_at: string;
    }>;

    return rows.map((row) => ({
      seq: row.seq,
      senderUserId: row.sender_user_id,
      senderUsername: row.sender_username,
      senderDeviceId: row.sender_device_id,
      messageType: row.message_type,
      body: row.body,
      createdAt: row.created_at,
    }));
  }

  deleteAllForDevice(recipientDeviceId: string): number {
    const result = this.db.prepare("DELETE FROM mailbox_messages WHERE recipient_device_id = ?").run(recipientDeviceId);
    return Number(result.changes);
  }

  deleteUpTo(recipientDeviceId: string, upToSeq: number): number {
    const result = this.db
      .prepare("DELETE FROM mailbox_messages WHERE recipient_device_id = ? AND seq <= ?")
      .run(recipientDeviceId, upToSeq);

    return Number(result.changes);
  }
}
