# Smoke test: encrypted session reset recovery

1. Start two devices in the same conversation, and establish an encrypted session by sending one successful message.
2. Reproduce a stuck/recoverable state locally (for example, tamper the local handshake session in IndexedDB so the ratchet counters or stage are stale, then attempt another send and confirm send/sync reports a stale-session/counter mismatch style error).
3. Confirm the chat UI shows the recovery hint with **Reset encrypted session**.
4. Click **Reset encrypted session**.
5. Confirm status shows: `Session reset. Next send will re-establish encryption session.`
6. Send a new message and verify the client creates a fresh handshake path (`pending_init`/`awaiting_response`) rather than reusing the broken local counters from the previous session.
7. Once handshake completes, verify queued/new messages deliver normally.

Notes:
- This flow is local-only recovery; it should clear local handshake/ratchet/queue state and local send-blocking error indicators.
- Server conversation/message data should remain untouched.
