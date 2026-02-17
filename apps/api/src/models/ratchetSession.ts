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
  }): MessageEnvelopeRecord {
    const id = randomUUID();
    const createdAt = new Date().toISOString();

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
      id,
      ...input,
      createdAt,
    };
  }

  listEncryptedEnvelopesForReceiver(input: {
    receiverDeviceId: string;
    senderDeviceId?: string;
    conversationId?: string;
    afterMessageId?: string;
    limit?: number;
  }): MessageEnvelopeRecord[] {
    const clauses = ["receiver_device_id = ?"];
    const values: Array<string | number> = [input.receiverDeviceId];

    if (input.senderDeviceId) {
      clauses.push("sender_device_id = ?");
      values.push(input.senderDeviceId);
    }

    if (input.conversationId) {
      clauses.push("conversation_id = ?");
      values.push(input.conversationId);
    }

    if (input.afterMessageId) {
      const anchor = this.findEncryptedEnvelopeForReceiverByMessage({
        receiverDeviceId: input.receiverDeviceId,
        senderDeviceId: input.senderDeviceId,
        conversationId: input.conversationId,
        messageId: input.afterMessageId,
      });

      if (!anchor) {
        return [];
      }

      clauses.push("(created_at > ? OR (created_at = ? AND id > ?))");
      values.push(anchor.createdAt, anchor.createdAt, anchor.id);
    }

    const limit = Number.isSafeInteger(input.limit) && input.limit && input.limit > 0 ? input.limit : null;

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
        envelope_version as envelopeVersion,
        algorithm_version as algorithmVersion,
        nonce,
        ciphertext,
        auth_tag as authTag,
        aad_json as aadJson,
        ratchet_json as ratchetJson,
        created_at as createdAt
      FROM message_envelopes
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at ASC, id ASC
      ${limit ? "LIMIT ?" : ""}
      `,
      )
      .all(...(limit ? [...values, limit] : values)) as MessageEnvelopeRecord[];
  }

  listRecentEncryptedEnvelopesForReceiver(input: {
    receiverDeviceId: string;
    senderDeviceId?: string;
    conversationId?: string;
    limit: number;
  }): MessageEnvelopeRecord[] {
    const clauses = ["receiver_device_id = ?"];
    const values: Array<string | number> = [input.receiverDeviceId];

    if (input.senderDeviceId) {
      clauses.push("sender_device_id = ?");
      values.push(input.senderDeviceId);
    }

    if (input.conversationId) {
      clauses.push("conversation_id = ?");
      values.push(input.conversationId);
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
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
      `,
      )
      .all(...values, input.limit) as MessageEnvelopeRecord[];

    return rows.reverse();
  }

  findEncryptedEnvelopeForReceiverByMessage(input: {
    receiverDeviceId: string;
    senderDeviceId?: string;
    conversationId?: string;
    messageId: string;
  }): MessageEnvelopeRecord | null {
    const clauses = ["receiver_device_id = ?", "message_id = ?"];
    const values: Array<string | number> = [input.receiverDeviceId, input.messageId];

    if (input.senderDeviceId) {
      clauses.push("sender_device_id = ?");
      values.push(input.senderDeviceId);
    }

    if (input.conversationId) {
      clauses.push("conversation_id = ?");
      values.push(input.conversationId);
    }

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
      WHERE ${clauses.join(" AND ")}
      LIMIT 1
      `,
      )
      .get(...values) as MessageEnvelopeRecord | undefined;

    return row ?? null;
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
}
