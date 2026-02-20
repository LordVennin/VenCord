# Queued Delivery Regression Test (Mid-Batch Failure)

Use these deterministic manual steps to verify `flushQueuedOutboundMessages` persists per-item progress and does not replay already-delivered queue entries.

## Scenario

Validate this sequence:
- 5 queued messages exist.
- Delivery fails on message 3.
- Retry resumes at message 3+ and does not re-send messages 1-2.

## Setup

1. Start API and web:
   ```bash
   pnpm start:api
   pnpm start:web
   ```
2. Open two logged-in clients (or two devices) in separate browser contexts.
3. Open DevTools on sender client and preserve network logs.

## Steps

1. Ensure an established session exists between sender/recipient (send one successful message first).
2. Temporarily force server message POST failure on the recipient route (for example by returning HTTP 500 for the next outbound message request in your local API test shim).
3. Queue exactly 5 outbound messages from sender while failure is active.
4. Trigger queue flush (send another message or reload app to run the flush path).
5. Verify persisted session queue state in IndexedDB (`auth_app_handshake_sessions` → `sessions`):
   - First successful entries are `state: "delivered"` with `deliveredAt`.
   - Failed mid-item has retry metadata (`retryCount`, `lastAttemptAt`, `lastError`, and `nextRetryAt` or `state: "failed"` on exhaustion).
   - Remaining items stay queued.
6. Remove forced failure and trigger flush again after backoff window.
7. Verify network log and recipient timeline:
   - Messages already marked delivered are not re-posted.
   - Only previously non-delivered entries are sent.
8. Verify delivery badges:
   - `Queued (N)` and `Delivered to server (M)` reflect persisted queue states after each flush.

## Pass criteria

- Delivered entries survive mid-batch failure and are not replayed on retry.
- Retry/backoff prevents hot-loop retry for repeatedly failing entries.
- Badge counts match persisted queue states.
