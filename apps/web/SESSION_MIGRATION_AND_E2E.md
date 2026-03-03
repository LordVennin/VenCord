# Session migration + async queue e2e scenario

## Migration note for existing sessions

Existing users do **not** need to wipe local keys.

- Legacy handshake/session records are kept in IndexedDB.
- Outbound sends now enqueue immediately after local encryption material is available.
- Stale session/counter mismatch errors now trigger an automatic local rekey + resend attempt before surfacing manual recovery actions.
- If recovery still fails, use **Reset encrypted session** once.
- If queue retries were exhausted, use **Reset queue retries** to re-attempt bounded delivery attempts.

## End-to-end scenario: recipient offline, sender queues, recipient receives later

1. Open two browser sessions: **sender** and **recipient**.
2. Log both users in, then close the recipient tab (recipient offline).
3. In sender chat, select recipient device and send a message.
4. Verify sender UI shows a queued status/badge (message enqueued locally; no online-presence requirement).
5. Re-open recipient session and log in.
6. Wait for periodic inbound sync (or click **Sync inbound**).
7. Verify recipient receives and decrypts the queued message.
8. Verify sender eventually transitions queued status to delivered-to-server when handshake/session catches up.

## Expected behavior

- Outbound enqueue is decoupled from recipient online state and no longer blocks send UX on waiting for handshake response events.
- Legacy handshake event polling remains only as a compatibility/recovery path while prekey rollout metrics mature.
- Inbound polling remains periodic and only for retrieval/handshake completion.
- Stuck queue entries move to failed after bounded retries and can be reset without clearing local keys.

## Regression script: enqueue 5 quickly, fail in middle, retry without counter/key drift

1. Open sender/recipient sessions and establish a working encrypted session once (send one message successfully).
2. In sender DevTools, monkeypatch `window.fetch` so the **3rd** `/conversations/:id/messages` POST fails once with HTTP `503`, then restores normal behavior for later attempts.
3. Send 5 messages quickly from sender (`m1`..`m5`).
4. Confirm sender queue badges show:
   - `Queued (>=1)` after the injected failure.
   - `Delivered to server` incrementing for already persisted deliveries.
5. Reload sender tab.
6. Confirm previously delivered entries remain delivered (no duplicate delivery/replay for `m1`/`m2`), and failed entry shows retry metadata (`retryCount`, `lastAttemptAt`, `lastError`, `nextRetryAt`) in IndexedDB session record.
7. Wait for backoff or click retry trigger (send another message / sync action that flushes queue).
8. Verify remaining queue drains in order, with no stale-session/counter drift errors and without resetting session keys.
9. Validate recipient receives each message exactly once.

## Dev-only API utility: purge poisoned legacy replay envelopes

For migration testing, a development-only endpoint is available to remove specific replay poison pills from both `message_envelopes` and `message_delivery_ordering`.

- Endpoint: `POST /dev/ratchet/message-envelopes/delete`
- Availability: **only when** `NODE_ENV=development` on the API process.
- Disabled in production builds/environments (route is not registered unless dev mode is active).

Delete by quarantine ID (`message_envelopes.id`):

```bash
curl -sS -X POST http://localhost:3001/dev/ratchet/message-envelopes/delete \
  -H 'Content-Type: application/json' \
  -d '{
    "quarantineId": "<message_envelopes.id>"
  }'
```

Delete by tuple (`conversationId + receiverDeviceId + messageId`):

```bash
curl -sS -X POST http://localhost:3001/dev/ratchet/message-envelopes/delete \
  -H 'Content-Type: application/json' \
  -d '{
    "conversationId": "<conversation-id>",
    "receiverDeviceId": "<receiver-device-id>",
    "messageId": "<message-id>"
  }'
```

Successful response returns deleted row counts:

```json
{
  "ok": true,
  "removedEnvelopes": 1,
  "removedOrderingRows": 1
}
```
