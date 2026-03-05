import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type PersistedRatchetSession = {
  id: string;
  userId: string;
  deviceId: string;
  peerDeviceId: string;
  baseKeySessionRef: string;
  activeKeySessionRef: string;
  keyEpoch: number;
  sendCounter: number;
  receiveCounter: number;
  sendChainKey: string;
  receiveChainKey: string;
  skippedMessageKeys: string;
  lastRotationAt: string;
  rotationIntervalMessages: number;
  rotationIntervalMs: number;
  createdAt: string;
  updatedAt: string;
};

export type DeliveryOrderingMetadata = {
  id: string;
  conversationId: string;
  messageId: string;
  senderDeviceId: string;
  receiverDeviceId: string;
  keySessionRef: string;
  keyEpoch: number;
  messageCounter: number;
  receiveCounterHint: number;
  createdAt: string;
};

export type MessageEnvelopeRecord = {
  id: string;
  conversationId: string;
  messageId: string;
  senderDeviceId: string;
  receiverDeviceId: string;
  keySessionRef: string;
  keyEpoch: number;
  messageCounter: number;
  receiveCounterHint: number;
  envelopeVersion: string;
  algorithmVersion: string;
  nonce: string;
  ciphertext: string;
  authTag: string;
  aadJson: string;
  ratchetJson: string | null;
  createdAt: string;
};

export type StoreEncryptedEnvelopeResult = {
  record: MessageEnvelopeRecord;
  storeStatus: "inserted/new" | "duplicate/idempotent";
};



export type DeliveryCursorRecord = {
  receiverDeviceId: string;
  senderDeviceId: string;
  conversationId: string;
  lastEnvelopeCreatedAt: string;
  lastEnvelopeId: string;
  updatedAt: string;
};

export class RatchetSessionRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  upsertSession(input: {
    userId: string;
    deviceId: string;
    peerDeviceId: string;
    baseKeySessionRef: string;
    activeKeySessionRef: string;
    keyEpoch: number;
    sendCounter: number;
    receiveCounter: number;
    sendChainKey: string;
    receiveChainKey: string;
    skippedMessageKeys: string;
    lastRotationAt: string;
    rotationIntervalMessages: number;
    rotationIntervalMs: number;
  }): PersistedRatchetSession {
    const now = new Date().toISOString();

    this.db.prepare(
      `
      INSERT INTO ratchet_sessions (
        id,
        user_id,
        device_id,
        peer_device_id,
        base_key_session_ref,
        active_key_session_ref,
        key_epoch,
        send_counter,
        receive_counter,
        send_chain_key,
        receive_chain_key,
        skipped_message_keys,
        last_rotation_at,
        rotation_interval_messages,
        rotation_interval_ms,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (device_id, peer_device_id) DO UPDATE SET
        user_id = excluded.user_id,
        base_key_session_ref = excluded.base_key_session_ref,
        active_key_session_ref = excluded.active_key_session_ref,
        key_epoch = excluded.key_epoch,
        send_counter = excluded.send_counter,
        receive_counter = excluded.receive_counter,
        send_chain_key = excluded.send_chain_key,
        receive_chain_key = excluded.receive_chain_key,
        skipped_message_keys = excluded.skipped_message_keys,
        last_rotation_at = excluded.last_rotation_at,
        rotation_interval_messages = excluded.rotation_interval_messages,
        rotation_interval_ms = excluded.rotation_interval_ms,
        updated_at = excluded.updated_at
      `,
    ).run(
      randomUUID(),
      input.userId,
      input.deviceId,
      input.peerDeviceId,
      input.baseKeySessionRef,
      input.activeKeySessionRef,
      input.keyEpoch,
      input.sendCounter,
      input.receiveCounter,
      input.sendChainKey,
      input.receiveChainKey,
      input.skippedMessageKeys,
      input.lastRotationAt,
      input.rotationIntervalMessages,
      input.rotationIntervalMs,
      now,
      now,
    );

    return this.findByDevicePair(input.deviceId, input.peerDeviceId) as PersistedRatchetSession;
  }

  findByDevicePair(deviceId: string, peerDeviceId: string): PersistedRatchetSession | null {
    const row = this.db
      .prepare(
        `
      SELECT
        id,
        user_id as userId,
        device_id as deviceId,
        peer_device_id as peerDeviceId,
        base_key_session_ref as baseKeySessionRef,
        active_key_session_ref as activeKeySessionRef,
        key_epoch as keyEpoch,
        send_counter as sendCounter,
        receive_counter as receiveCounter,
        send_chain_key as sendChainKey,
        receive_chain_key as receiveChainKey,
        skipped_message_keys as skippedMessageKeys,
        last_rotation_at as lastRotationAt,
        rotation_interval_messages as rotationIntervalMessages,
        rotation_interval_ms as rotationIntervalMs,
        created_at as createdAt,
        updated_at as updatedAt
      FROM ratchet_sessions
      WHERE device_id = ? AND peer_device_id = ?
      LIMIT 1
      `,
      )
      .get(deviceId, peerDeviceId) as PersistedRatchetSession | undefined;

    return row ?? null;
  }

  recordDeliveryMetadata(input: {
    conversationId: string;
    messageId: string;
    senderDeviceId: string;
    receiverDeviceId: string;
    keySessionRef: string;
    keyEpoch: number;
    messageCounter: number;
    receiveCounterHint: number;
  }): DeliveryOrderingMetadata {
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    this.db.prepare(
      `
      INSERT INTO message_delivery_ordering (
        id,
        conversation_id,
        message_id,
        sender_device_id,
        receiver_device_id,
        key_session_ref,
        key_epoch,
        message_counter,
        receive_counter_hint,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
    ).run(
      id,
      input.conversationId,
      input.messageId,
      input.senderDeviceId,
      input.receiverDeviceId,
      input.keySessionRef,
      input.keyEpoch,
      input.messageCounter,
      input.receiveCounterHint,
      createdAt,
    );

    return {
      id,
      ...input,
      createdAt,
    };
  }

  hasMessageIdReplay(input: {
    conversationId: string;
    keySessionRef: string;
    receiverDeviceId: string;
    messageId: string;
  }): boolean {
    const row = this.db
      .prepare(
        `
      SELECT 1
      FROM message_delivery_ordering
      WHERE conversation_id = ?
        AND key_session_ref = ?
        AND receiver_device_id = ?
        AND message_id = ?
      LIMIT 1
      `,
      )
      .get(input.conversationId, input.keySessionRef, input.receiverDeviceId, input.messageId) as { 1: number } | undefined;

    return Boolean(row);
  }

  isMessageCounterReplay(input: {
    receiverDeviceId: string;
    senderDeviceId: string;
    keySessionRef: string;
    messageCounter: number;
  }): boolean {
    const row = this.db
      .prepare(
        `
      SELECT 1
      FROM message_delivery_ordering
      WHERE receiver_device_id = ?
        AND sender_device_id = ?
        AND key_session_ref = ?
        AND message_counter = ?
      LIMIT 1
      `,
      )
      .get(input.receiverDeviceId, input.senderDeviceId, input.keySessionRef, input.messageCounter) as { 1: number } | undefined;

    return Boolean(row);
  }

  storeEncryptedEnvelope(input: {
    conversationId: string;
    messageId: string;
    senderDeviceId: string;
    receiverDeviceId: string;
    keySessionRef: string;
    keyEpoch: number;
    messageCounter: number;
    receiveCounterHint: number;
    envelopeVersion: string;
    algorithmVersion: string;
    nonce: string;
    ciphertext: string;
    authTag: string;
    aadJson: string;
    ratchetJson: string | null;
  }): StoreEncryptedEnvelopeResult {
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    try {
      this.db.prepare(
        `
      INSERT INTO message_envelopes (
        id,
        conversation_id,
        message_id,
        sender_device_id,
        receiver_device_id,
        key_session_ref,
        key_epoch,
        message_counter,
        receive_counter_hint,
        envelope_version,
        algorithm_version,
        nonce,
        ciphertext,
        auth_tag,
        aad_json,
        ratchet_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      ).run(
        id,
        input.conversationId,
        input.messageId,
        input.senderDeviceId,
        input.receiverDeviceId,
        input.keySessionRef,
        input.keyEpoch,
        input.messageCounter,
        input.receiveCounterHint,
        input.envelopeVersion,
        input.algorithmVersion,
        input.nonce,
        input.ciphertext,
        input.authTag,
        input.aadJson,
        input.ratchetJson,
        createdAt,
      );

      return {
        record: {
          id,
          ...input,
          createdAt,
        },
        storeStatus: "inserted/new",
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!message.includes("UNIQUE constraint failed")) {
        throw error;
      }

      const existingByMessage = this.findEncryptedEnvelopeByMessage({
        conversationId: input.conversationId,
        keySessionRef: input.keySessionRef,
        receiverDeviceId: input.receiverDeviceId,
        messageId: input.messageId,
      });

      if (existingByMessage) {
        return {
          record: existingByMessage,
          storeStatus: "duplicate/idempotent",
        };
      }

      throw error;
    }
  }

  listEncryptedEnvelopesForReceiver(input: {
    receiverDeviceId: string;
    senderDeviceId?: string;
    conversationId?: string;
    cursorToken?: string;
    consume?: boolean;
  }): { envelopes: MessageEnvelopeRecord[]; nextCursorToken: string | null } {
    const consume = input.consume ?? true;

    const query = input.cursorToken
      ? this.listEncryptedEnvelopesAfterCursor({
          receiverDeviceId: input.receiverDeviceId,
          senderDeviceId: input.senderDeviceId,
          conversationId: input.conversationId,
          cursorToken: input.cursorToken,
        })
      : this.listEncryptedEnvelopesAfterStoredCursor({
          receiverDeviceId: input.receiverDeviceId,
          senderDeviceId: input.senderDeviceId,
          conversationId: input.conversationId,
        });

    let nextCursorToken = query.nextCursorToken;

    if (consume && query.envelopes.length > 0 && !input.cursorToken) {
      const lastEnvelope = query.envelopes[query.envelopes.length - 1] as MessageEnvelopeRecord;
      const updatedCursor = this.upsertDeliveryCursor({
        receiverDeviceId: input.receiverDeviceId,
        senderDeviceId: lastEnvelope.senderDeviceId,
        conversationId: lastEnvelope.conversationId,
        lastEnvelopeCreatedAt: lastEnvelope.createdAt,
        lastEnvelopeId: lastEnvelope.id,
      });
      nextCursorToken = this.encodeCursorToken(updatedCursor);
    }

    return {
      envelopes: query.envelopes,
      nextCursorToken,
    };
  }

  private listEncryptedEnvelopesAfterCursor(input: {
    receiverDeviceId: string;
    senderDeviceId?: string;
    conversationId?: string;
    cursorToken: string;
  }): { envelopes: MessageEnvelopeRecord[]; nextCursorToken: string | null } {
    const cursor = this.decodeCursorToken(input.cursorToken);

    if (cursor.receiverDeviceId !== input.receiverDeviceId) {
      throw new Error("cursor receiver_device_id mismatch");
    }

    if (input.senderDeviceId && cursor.senderDeviceId !== input.senderDeviceId) {
      throw new Error("cursor sender_device_id mismatch");
    }

    if (input.conversationId && cursor.conversationId !== input.conversationId) {
      throw new Error("cursor conversation_id mismatch");
    }

    const rows = this.db
      .prepare(
        `
      SELECT
        id,
        conversation_id as conversationId,
        message_id as messageId,
        sender_device_id as senderDeviceId,
        receiver_device_id as receiverDeviceId,
        key_session_ref as keySessionRef,
        key_epoch as keyEpoch,
        message_counter as messageCounter,
        receive_counter_hint as receiveCounterHint,
        envelope_version as envelopeVersion,
        algorithm_version as algorithmVersion,
        nonce,
        ciphertext,
        auth_tag as authTag,
        aad_json as aadJson,
        ratchet_json as ratchetJson,
        created_at as createdAt
      FROM message_envelopes
      WHERE receiver_device_id = ?
        AND sender_device_id = ?
        AND conversation_id = ?
        AND (created_at > ? OR (created_at = ? AND id > ?))
      ORDER BY created_at ASC, id ASC
      `,
      )
      .all(
        input.receiverDeviceId,
        cursor.senderDeviceId,
        cursor.conversationId,
        cursor.lastEnvelopeCreatedAt,
        cursor.lastEnvelopeCreatedAt,
        cursor.lastEnvelopeId,
      ) as MessageEnvelopeRecord[];

    const nextCursorToken = rows.length > 0
      ? this.encodeCursorToken({
          receiverDeviceId: input.receiverDeviceId,
          senderDeviceId: rows[rows.length - 1]!.senderDeviceId,
          conversationId: rows[rows.length - 1]!.conversationId,
          lastEnvelopeCreatedAt: rows[rows.length - 1]!.createdAt,
          lastEnvelopeId: rows[rows.length - 1]!.id,
          updatedAt: new Date().toISOString(),
        })
      : input.cursorToken;

    return { envelopes: rows, nextCursorToken };
  }

  private listEncryptedEnvelopesAfterStoredCursor(input: {
    receiverDeviceId: string;
    senderDeviceId?: string;
    conversationId?: string;
  }): { envelopes: MessageEnvelopeRecord[]; nextCursorToken: string | null } {
    const clauses = ["e.receiver_device_id = ?"];
    const values: Array<string> = [input.receiverDeviceId];

    if (input.senderDeviceId) {
      clauses.push("e.sender_device_id = ?");
      values.push(input.senderDeviceId);
    }

    if (input.conversationId) {
      clauses.push("e.conversation_id = ?");
      values.push(input.conversationId);
    }

    clauses.push(`(
      c.last_envelope_created_at IS NULL
      OR e.created_at > c.last_envelope_created_at
      OR (e.created_at = c.last_envelope_created_at AND e.id > c.last_envelope_id)
    )`);

    const rows = this.db
      .prepare(
        `
      SELECT
        e.id,
        e.conversation_id as conversationId,
        e.message_id as messageId,
        e.sender_device_id as senderDeviceId,
        e.receiver_device_id as receiverDeviceId,
        e.key_session_ref as keySessionRef,
        e.key_epoch as keyEpoch,
        e.message_counter as messageCounter,
        e.receive_counter_hint as receiveCounterHint,
        e.envelope_version as envelopeVersion,
        e.algorithm_version as algorithmVersion,
        e.nonce,
        e.ciphertext,
        e.auth_tag as authTag,
        e.aad_json as aadJson,
        e.ratchet_json as ratchetJson,
        e.created_at as createdAt
      FROM message_envelopes e
      LEFT JOIN message_delivery_cursors c
        ON c.receiver_device_id = e.receiver_device_id
        AND c.sender_device_id = e.sender_device_id
        AND c.conversation_id = e.conversation_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY e.created_at ASC, e.id ASC
      `,
      )
      .all(...values) as MessageEnvelopeRecord[];

    const nextCursorToken = rows.length > 0
      ? this.encodeCursorToken({
          receiverDeviceId: input.receiverDeviceId,
          senderDeviceId: rows[rows.length - 1]!.senderDeviceId,
          conversationId: rows[rows.length - 1]!.conversationId,
          lastEnvelopeCreatedAt: rows[rows.length - 1]!.createdAt,
          lastEnvelopeId: rows[rows.length - 1]!.id,
          updatedAt: new Date().toISOString(),
        })
      : null;

    return { envelopes: rows, nextCursorToken };
  }

  upsertDeliveryCursor(input: {
    receiverDeviceId: string;
    senderDeviceId: string;
    conversationId: string;
    lastEnvelopeCreatedAt: string;
    lastEnvelopeId: string;
  }): DeliveryCursorRecord {
    const updatedAt = new Date().toISOString();

    this.db.prepare(
      `
      INSERT INTO message_delivery_cursors (
        receiver_device_id,
        sender_device_id,
        conversation_id,
        last_envelope_created_at,
        last_envelope_id,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (receiver_device_id, sender_device_id, conversation_id) DO UPDATE SET
        last_envelope_created_at = excluded.last_envelope_created_at,
        last_envelope_id = excluded.last_envelope_id,
        updated_at = excluded.updated_at
      `,
    ).run(
      input.receiverDeviceId,
      input.senderDeviceId,
      input.conversationId,
      input.lastEnvelopeCreatedAt,
      input.lastEnvelopeId,
      updatedAt,
    );

    return { ...input, updatedAt };
  }

  commitDeliveryCursorFromToken(input: {
    receiverDeviceId: string;
    conversationId?: string;
    cursorToken: string;
  }): DeliveryCursorRecord {
    const cursor = this.decodeCursorToken(input.cursorToken);

    if (cursor.receiverDeviceId !== input.receiverDeviceId) {
      throw new Error("cursor receiver_device_id mismatch");
    }

    if (input.conversationId && cursor.conversationId !== input.conversationId) {
      throw new Error("cursor conversation_id mismatch");
    }

    return this.upsertDeliveryCursor({
      receiverDeviceId: cursor.receiverDeviceId,
      senderDeviceId: cursor.senderDeviceId,
      conversationId: cursor.conversationId,
      lastEnvelopeCreatedAt: cursor.lastEnvelopeCreatedAt,
      lastEnvelopeId: cursor.lastEnvelopeId,
    });
  }

  private encodeCursorToken(cursor: DeliveryCursorRecord): string {
    return Buffer.from(JSON.stringify(cursor), "utf-8").toString("base64url");
  }

  private decodeCursorToken(token: string): DeliveryCursorRecord {
    const decoded = JSON.parse(Buffer.from(token, "base64url").toString("utf-8")) as Partial<DeliveryCursorRecord>;

    if (
      typeof decoded.receiverDeviceId !== "string" ||
      typeof decoded.senderDeviceId !== "string" ||
      typeof decoded.conversationId !== "string" ||
      typeof decoded.lastEnvelopeCreatedAt !== "string" ||
      typeof decoded.lastEnvelopeId !== "string"
    ) {
      throw new Error("invalid cursor token");
    }

    return {
      receiverDeviceId: decoded.receiverDeviceId,
      senderDeviceId: decoded.senderDeviceId,
      conversationId: decoded.conversationId,
      lastEnvelopeCreatedAt: decoded.lastEnvelopeCreatedAt,
      lastEnvelopeId: decoded.lastEnvelopeId,
      updatedAt: typeof decoded.updatedAt === "string" ? decoded.updatedAt : new Date().toISOString(),
    };
  }

  findEncryptedEnvelopeByMessage(input: {
    conversationId: string;
    keySessionRef: string;
    receiverDeviceId: string;
    messageId: string;
  }): MessageEnvelopeRecord | null {
    const row = this.db
      .prepare(
        `
      SELECT
        id,
        conversation_id as conversationId,
        message_id as messageId,
        sender_device_id as senderDeviceId,
        receiver_device_id as receiverDeviceId,
        key_session_ref as keySessionRef,
        key_epoch as keyEpoch,
        message_counter as messageCounter,
        receive_counter_hint as receiveCounterHint,
        envelope_version as envelopeVersion,
        algorithm_version as algorithmVersion,
        nonce,
        ciphertext,
        auth_tag as authTag,
        aad_json as aadJson,
        ratchet_json as ratchetJson,
        created_at as createdAt
      FROM message_envelopes
      WHERE conversation_id = ?
        AND key_session_ref = ?
        AND receiver_device_id = ?
        AND message_id = ?
      LIMIT 1
      `,
      )
      .get(input.conversationId, input.keySessionRef, input.receiverDeviceId, input.messageId) as MessageEnvelopeRecord | undefined;

    return row ?? null;
  }

  listPendingDeliveryMetadata(input: {
    receiverDeviceId: string;
    senderDeviceId: string;
    afterMessageCounter: number;
  }): DeliveryOrderingMetadata[] {
    return this.db
      .prepare(
        `
      SELECT
        id,
        conversation_id as conversationId,
        message_id as messageId,
        sender_device_id as senderDeviceId,
        receiver_device_id as receiverDeviceId,
        key_session_ref as keySessionRef,
        key_epoch as keyEpoch,
        message_counter as messageCounter,
        receive_counter_hint as receiveCounterHint,
        created_at as createdAt
      FROM message_delivery_ordering
      WHERE receiver_device_id = ?
        AND sender_device_id = ?
        AND message_counter > ?
      ORDER BY key_epoch ASC, message_counter ASC
      `,
      )
      .all(input.receiverDeviceId, input.senderDeviceId, input.afterMessageCounter) as DeliveryOrderingMetadata[];
  }

  deleteEnvelopeAndOrderingForDebug(input: {
    envelopeId?: string;
    conversationId?: string;
    receiverDeviceId?: string;
    messageId?: string;
  }): { removedEnvelopes: number; removedOrderingRows: number } {
    const hasEnvelopeId = typeof input.envelopeId === "string" && input.envelopeId.trim().length > 0;
    const hasMessageTuple =
      typeof input.conversationId === "string" &&
      input.conversationId.trim().length > 0 &&
      typeof input.receiverDeviceId === "string" &&
      input.receiverDeviceId.trim().length > 0 &&
      typeof input.messageId === "string" &&
      input.messageId.trim().length > 0;

    if (!hasEnvelopeId && !hasMessageTuple) {
      throw new Error("deleteEnvelopeAndOrderingForDebug requires envelopeId or conversationId + receiverDeviceId + messageId");
    }

    return this.db.transaction(() => {
      const targetRows = hasEnvelopeId
        ? (this.db
            .prepare(
              `
                SELECT
                  id,
                  conversation_id as conversationId,
                  receiver_device_id as receiverDeviceId,
                  message_id as messageId
                FROM message_envelopes
                WHERE id = ?
              `,
            )
            .all(input.envelopeId?.trim()) as Array<{ id: string; conversationId: string; receiverDeviceId: string; messageId: string }>)
        : (this.db
            .prepare(
              `
                SELECT
                  id,
                  conversation_id as conversationId,
                  receiver_device_id as receiverDeviceId,
                  message_id as messageId
                FROM message_envelopes
                WHERE conversation_id = ?
                  AND receiver_device_id = ?
                  AND message_id = ?
              `,
            )
            .all(input.conversationId?.trim(), input.receiverDeviceId?.trim(), input.messageId?.trim()) as Array<{
            id: string;
            conversationId: string;
            receiverDeviceId: string;
            messageId: string;
          }>);

      let removedOrderingRows = 0;

      for (const row of targetRows) {
        const orderingResult = this.db
          .prepare(
            `
              DELETE FROM message_delivery_ordering
              WHERE conversation_id = ?
                AND receiver_device_id = ?
                AND message_id = ?
            `,
          )
          .run(row.conversationId, row.receiverDeviceId, row.messageId);
        removedOrderingRows += Number(orderingResult.changes ?? 0);
      }

      const envelopeResult = hasEnvelopeId
        ? this.db.prepare("DELETE FROM message_envelopes WHERE id = ?").run(input.envelopeId?.trim())
        : this.db
            .prepare(
              `
                DELETE FROM message_envelopes
                WHERE conversation_id = ?
                  AND receiver_device_id = ?
                  AND message_id = ?
              `,
            )
            .run(input.conversationId?.trim(), input.receiverDeviceId?.trim(), input.messageId?.trim());

      return {
        removedEnvelopes: Number(envelopeResult.changes ?? 0),
        removedOrderingRows,
      };
    })();
  }

  deleteMessageEnvelopesForReceiver(input: {
    conversationId: string;
    receiverDeviceId: string;
    messageIdPattern?: string;
    keySessionRefPattern?: string;
  }): number {
    const query = this.buildLegacyCleanupDeleteQuery("message_envelopes", input);
    const result = this.db.prepare(query.sql).run(...query.params);
    return Number(result.changes ?? 0);
  }

  deleteDeliveryOrderingForReceiver(input: {
    conversationId: string;
    receiverDeviceId: string;
    messageIdPattern?: string;
    keySessionRefPattern?: string;
  }): number {
    const query = this.buildLegacyCleanupDeleteQuery("message_delivery_ordering", input);
    const result = this.db.prepare(query.sql).run(...query.params);
    return Number(result.changes ?? 0);
  }

  deleteLegacyEnvelopeRowsForReceiver(input: {
    conversationId: string;
    receiverDeviceId: string;
    messageIdPattern?: string;
    keySessionRefPattern?: string;
  }): { removedEnvelopes: number; removedOrderingRows: number } {
    this.db.exec("BEGIN");
    try {
      const removedOrderingRows = this.deleteDeliveryOrderingForReceiver(input);
      const removedEnvelopes = this.deleteMessageEnvelopesForReceiver(input);
      this.db.exec("COMMIT");
      return { removedEnvelopes, removedOrderingRows };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private buildLegacyCleanupDeleteQuery(
    tableName: "message_envelopes" | "message_delivery_ordering",
    input: {
      conversationId: string;
      receiverDeviceId: string;
      messageIdPattern?: string;
      keySessionRefPattern?: string;
    },
  ): { sql: string; params: string[] } {
    const whereClauses = ["conversation_id = ?", "receiver_device_id = ?"];
    const params = [input.conversationId, input.receiverDeviceId];

    if (typeof input.messageIdPattern === "string" && input.messageIdPattern.trim().length > 0) {
      whereClauses.push("message_id LIKE ?");
      params.push(input.messageIdPattern.trim());
    }

    if (typeof input.keySessionRefPattern === "string" && input.keySessionRefPattern.trim().length > 0) {
      whereClauses.push("key_session_ref LIKE ?");
      params.push(input.keySessionRefPattern.trim());
    }

    return {
      sql: `DELETE FROM ${tableName} WHERE ${whereClauses.join(" AND ")}`,
      params,
    };
  }
}
