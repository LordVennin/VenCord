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
