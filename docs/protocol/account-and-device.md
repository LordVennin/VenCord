# Account and Device Protocol

## Purpose and scope
This document specifies account authentication and device lifecycle behavior for:

- account registration and login (email/password or passkey),
- token issuance and refresh/invalidation,
- device enrollment and signed device-key publication,
- device trust-state retrieval,
- device removal/loss handling,
- required API surfaces in the API gateway and key directory service,
- baseline security controls and audit events.

This specification is normative for the **Client**, **API gateway**, and **Key directory service** trust boundaries and must be implemented consistently with the constraints defined in `docs/security/architecture.md` sections **Trust Boundaries** and **Key Lifecycle**.

## Normative constraints from security architecture

The following constraints are mandatory:

1. The **Client**, **API gateway**, and **Key directory service** are separate security principals; all cross-boundary calls must be authenticated, authorized, and logged.
2. Private keys remain on client devices; only public keys and key metadata are published to the key directory service.
3. Each device has a distinct device key bound to the user identity.
4. New devices require authenticated enrollment and key publication.
5. Device removal/loss must revoke the corresponding device key and invalidate sessions.
6. Revoked keys must be refused for new sessions by clients.

## Roles and identifiers

- `user_id` (string): immutable account identifier.
- `login_username` (string): immutable login handle, normalized to lowercase and unique globally.
- `display_username` (string): mutable profile-facing username shown in UI.
- `device_id` (string): immutable server-issued identifier for a client device.
- `device_key` (public key): long-lived signing key for a device.
- `identity_key` (public key): account identity key material used by client cryptographic policy.
- `session_id` (string): identifier for an authenticated session bound to one device.
- `refresh_token_id` (string): server-side handle for refresh token state.

## Authentication methods

Two primary factors are supported:

1. **Email + password**
2. **Passkey** (WebAuthn/FIDO2 resident/discoverable credentials)

Either method may be combined with MFA policy hooks (see Security controls).

## Token model

The API gateway issues the following tokens after successful authentication:

- **Access token** (JWT or opaque reference token)
  - short-lived (recommended: 5–15 minutes),
  - audience restricted to gateway-protected APIs,
  - includes `sub=user_id`, `sid=session_id`, `did=device_id`, auth method, and assurance level claims.
- **Refresh token** (opaque, high-entropy)
  - long-lived (recommended: 30–90 days, policy controlled),
  - rotation-on-use required,
  - stored server-side with status (`active`, `rotated`, `revoked`, `expired`),
  - bound to `session_id` and `device_id`.

### Refresh behavior

1. Client sends refresh token to API gateway.
2. Gateway verifies token is active, unexpired, and bound to current session/device context.
3. Gateway issues new access token and new refresh token (rotation).
4. Gateway marks prior refresh token as `rotated` and unusable.
5. Reuse of an already-rotated refresh token is treated as token theft signal:
   - revoke all active refresh tokens for the same session or user (policy based),
   - invalidate corresponding sessions,
   - emit high-severity audit event.

### Invalidation behavior

Sessions/tokens must be invalidated when any of the following occurs:

- explicit sign-out from a device,
- account password reset or passkey reset policy event,
- detected credential compromise,
- device removal/loss flow,
- administrator or automated risk action.

Invalidation semantics:

- access tokens become unusable at verification time via session denylist/version check,
- refresh tokens are revoked immediately in token store,
- forced reauthentication is required.

## Flow 1: Account registration

### 1A. Email/password registration

1. Client submits email, password, and optional profile bootstrap data to API gateway.
2. Gateway enforces input policy (format, password strength, breached-password checks) and rate limits.
3. Gateway creates pending account and sends email verification challenge.
4. Client confirms challenge.
5. Gateway activates account and returns registration completion status (optionally with bootstrap auth if policy allows).

Password handling requirements:

- Passwords must be salted and hashed with an adaptive KDF (Argon2id preferred; scrypt/bcrypt acceptable by policy).
- Raw passwords must never be logged or persisted.

### 1B. Passkey registration

1. Client requests passkey registration options from API gateway.
2. Gateway creates WebAuthn `PublicKeyCredentialCreationOptions` challenge.
3. Client completes authenticator ceremony locally.
4. Client submits attestation result to gateway.
5. Gateway verifies challenge, origin/rpId, and attestation policy; stores credential public key and metadata.
6. Gateway activates account/passkey method and returns completion status.

## Flow 2: Login and session issuance

### 2A. Email/password login

1. Client submits email and password.
2. Gateway validates credentials and applies brute-force/risk checks.
3. If required by policy, gateway issues MFA challenge.
4. On success, gateway creates `session_id` bound to `device_id` context (new or existing).
5. Gateway returns access + refresh tokens.

If device-bound login introduces a previously unseen device fingerprint, the request MUST include enrollment material with both the device public key and the active `account_identity_key_version` so the key directory can link device-key lineage to the current account identity key for rekey workflows.

### 2B. Passkey login

1. Client requests passkey authentication options.
2. Gateway issues WebAuthn `PublicKeyCredentialRequestOptions` challenge.
3. Client signs challenge with authenticator.
4. Client submits assertion.
5. Gateway validates challenge, origin/rpId, signature counter/risk signals.
6. Gateway creates session and returns access + refresh tokens.

## Flow 3: Device enrollment with signed device key registration

This flow is required when a new device is introduced.

1. Client authenticates the user via registration/login flow and obtains a valid session.
2. Client generates device keypair locally using platform cryptographic APIs.
3. Client constructs `device_registration_payload` containing:
   - `user_id`,
   - device metadata (`display_name`, platform type, app version),
   - `device_key` (public),
   - optional `identity_key` reference or linkage metadata,
   - timestamp and nonce.
4. Client signs payload with proof of possession:
   - primary: signature by the **new device private key** over payload,
   - optional cross-signature by an already-trusted existing device key (if available),
   - optional user-presence assertion from passkey ceremony for high-assurance enrollment.
5. Client submits payload/signatures to API gateway.
6. Gateway validates session, policy checks, anti-replay, and signature correctness.
7. Gateway forwards key publication request (authenticated service-to-service) to key directory service.
8. Key directory service stores device public key record with trust metadata and status `active` (or `pending_verification` by policy), and persists the linked `account_identity_key_version` used during enrollment.
9. Gateway returns `device_id`, trust state, and enrollment result to client.

Enrollment must be logged in audit systems at both gateway and key directory service boundaries.

## Flow 4: Device list and trust-state retrieval

A signed-in client can retrieve all devices bound to the account. Device metadata returned by this endpoint is designed to support account security UI actions (current-device badge, trust/key status rendering, and rename workflows).

Returned per-device fields:

- `device_id`
- `display_name`
- `platform`
- `created_at`, `last_seen_at`
- `trust_state` (`active`, `pending_verification`, `revoked`, `lost`, `compromised`)
- `key_state` (`current`, `rotating`, `revoked`)
- `account_identity_key_version` linked at enrollment time
- `is_current_device` boolean
- optional `risk_flags` array

## Flow 4B: Account identity key publication and rotation

This flow aligns with the security architecture key lifecycle requirements for generation, storage, rotation, and revocation metadata.

1. Client generates an account identity keypair locally.
2. Client uploads only `account_identity_public_key` to gateway/key directory.
3. Gateway publishes a new version (`identity_key_version`) and marks prior version `rotated`.
4. Directory marks latest version as `current` and records timestamps (`published_at`, `rotated_at`, `identity_key_updated_at`).
5. Clients use account profile + identity key retrieval endpoints to discover latest identity key material.

Private key material is never sent to server components.

Data sources:

- session/device metadata from API gateway account/session store,
- key/trust status from key directory service.

## Flow 5: Device removal/loss and forced invalidation

1. User (or admin/risk engine) initiates remove/lost action for `device_id`.
2. Gateway requires strong reauthentication for destructive action (policy: recent auth/MFA/passkey assertion).
3. Gateway marks device as `lost` or `revoked` in account/device store.
4. Gateway requests key directory service to revoke associated device key(s).
5. Key directory service marks key records revoked and timestamps revocation reason.
6. Gateway invalidates all sessions and refresh tokens bound to target device.
7. If compromise is suspected, gateway may invalidate all account sessions.
8. Gateway emits audit events and returns operation result.

Client behavior requirement:

- Clients must refuse revoked device keys for new secure sessions and trigger re-verification/rekey workflows.

## Required API endpoints

The following endpoints are minimum required surfaces. Paths are illustrative but normative in behavior.

### API gateway endpoints

#### `POST /v1/auth/register/password`
Create account with email/password.

Request:

```json
{
  "email": "user@example.com",
  "password": "string",
  "login_username": "user",
  "display_username": "User"
}
```

Response `201`:

```json
{
  "user_id": "usr_123",
  "status": "pending_email_verification"
}
```

Username policy:

- `login_username` is required at registration, normalized to lowercase, and immutable after creation.
- `display_username` is required at registration and can be changed later by the profile endpoint.

#### `GET /v1/account/profile?user_id=...`
Return account profile fields.

Response `200`:

```json
{
  "user_id": "usr_123",
  "login_username": "user",
  "display_username": "User"
}
```

#### `GET /v1/account/profile-with-identity?user_id=...`
Return account profile and currently published account identity key material used by clients for key discovery.

Response `200`:

```json
{
  "user_id": "usr_123",
  "login_username": "user",
  "display_username": "User",
  "identity_key": {
    "account_identity_public_key": "base64-public-key",
    "identity_key_state": "current",
    "identity_key_version": 3,
    "identity_key_updated_at": "2026-02-13T00:00:00+00:00"
  }
}
```

#### `POST /v1/account/identity-key`
Publish or rotate account identity public key.

Request:

```json
{
  "user_id": "usr_123",
  "account_identity_public_key": "base64-public-key"
}
```

Response `200`:

```json
{
  "user_id": "usr_123",
  "account_identity_public_key": "base64-public-key",
  "identity_key_state": "current",
  "identity_key_version": 3,
  "identity_key_updated_at": "2026-02-13T00:00:00+00:00"
}
```

#### `GET /v1/account/identity-key?user_id=...`
Retrieve currently published account identity key metadata.

#### `POST /v1/account/profile/display-username`
Update mutable display username.

Request:

```json
{
  "user_id": "usr_123",
  "new_display_username": "User Prime"
}
```

Response `200`:

```json
{
  "status": "updated"
}
```

#### `POST /v1/auth/register/passkey/options`
Start passkey registration ceremony.

Request:

```json
{
  "email": "user@example.com"
}
```

Response `200`:

```json
{
  "challenge": "base64url",
  "rp": { "id": "example.com", "name": "Example" },
  "user": { "id": "base64url-user-handle", "name": "user@example.com" },
  "pubKeyCredParams": [{ "type": "public-key", "alg": -7 }],
  "timeout": 60000
}
```

#### `POST /v1/auth/register/passkey/verify`
Finalize passkey registration.

Request:

```json
{
  "email": "user@example.com",
  "credential": {
    "id": "credential-id",
    "rawId": "base64url",
    "response": {
      "clientDataJSON": "base64url",
      "attestationObject": "base64url"
    },
    "type": "public-key"
  }
}
```

Response `201`:

```json
{
  "user_id": "usr_123",
  "status": "active"
}
```

#### `POST /v1/auth/login/password`
Authenticate with email/password and bind session to a known or newly enrolled device.

Request:

```json
{
  "login_username": "user",
  "password": "string",
  "login_mode": "login_username",
  "device": {
    "fingerprint": "stable-device-fingerprint",
    "registration": {
      "display_name": "Alice Laptop",
      "platform": "desktop",
      "app_version": "1.0.0",
      "device_public_key": "base64-public-key",
      "payload_nonce": "base64-nonce",
      "signature": "base64-signature"
    }
  }
}
```

Device behavior:

- If `device.fingerprint` matches an existing device for the authenticated user, the gateway reuses that `device_id` and updates `last_seen_at`.
- If the fingerprint is unknown, `device.registration` is required and is validated before session issuance.
- Free-form `device_id` injection in login requests is deprecated and rejected.

Response `200`:

```json
{
  "user_id": "usr_123",
  "session_id": "ses_123",
  "device_id": "dev_123",
  "login_username": "user",
  "display_username": "User",
  "access_token": {
    "token": "atk_...",
    "sub": "usr_123",
    "sid": "ses_123",
    "did": "dev_123",
    "exp": "2026-01-01T00:10:00+00:00"
  },
  "refresh_token": "rtk_..."
}
```

#### `POST /v1/auth/login/passkey/options`
Start passkey login challenge.

Request:

```json
{
  "email": "user@example.com"
}
```

Response `200`:

```json
{
  "challenge": "base64url",
  "rpId": "example.com",
  "allowCredentials": [{ "id": "credential-id", "type": "public-key" }],
  "timeout": 60000
}
```

#### `POST /v1/auth/login/passkey/verify`
Finalize passkey login.

Request:

```json
{
  "email": "user@example.com",
  "credential": {
    "id": "credential-id",
    "rawId": "base64url",
    "response": {
      "clientDataJSON": "base64url",
      "authenticatorData": "base64url",
      "signature": "base64url",
      "userHandle": "base64url"
    },
    "type": "public-key"
  },
  "device_context": {
    "device_name": "Alice Phone",
    "platform": "mobile"
  }
}
```

Response `200`: same token payload as password login.

#### `POST /v1/auth/token/refresh`
Rotate refresh token and mint new access token.

Request:

```json
{
  "refresh_token": "..."
}
```

Response `200`:

```json
{
  "access_token": "...",
  "expires_in": 900,
  "refresh_token": "...",
  "session_id": "ses_123"
}
```

#### `POST /v1/auth/logout`
Invalidate current session tokens.

Request:

```json
{
  "session_id": "ses_123"
}
```

Response `204`.

#### `POST /v1/devices/enroll`
Register device metadata and signed device key.

Request:

```json
{
  "device": {
    "display_name": "Alice Laptop",
    "platform": "desktop",
    "app_version": "1.0.0"
  },
  "keys": {
    "device_key": {
      "kty": "OKP",
      "crv": "Ed25519",
      "x": "base64url"
    },
    "identity_key_ref": "idk_abc"
  },
  "proofs": {
    "device_signature": "base64url",
    "signed_fields": ["device", "keys", "nonce", "timestamp"],
    "cross_signature": "base64url-optional"
  },
  "nonce": "base64url",
  "timestamp": "2026-01-01T00:00:00Z"
}
```

Response `201`:

```json
{
  "device_id": "dev_123",
  "trust_state": "active",
  "key_directory_status": "published"
}
```

#### `GET /v1/devices`
List account devices with trust/key state.

Response `200`:

```json
{
  "devices": [
    {
      "device_id": "dev_123",
      "display_name": "Alice Laptop",
      "platform": "desktop",
      "created_at": "2026-01-01T00:00:00Z",
      "last_seen_at": "2026-01-10T00:00:00Z",
      "trust_state": "active",
      "key_state": "current",
      "is_current_device": true,
      "risk_flags": []
    }
  ]
}
```

#### `POST /v1/devices/rename`
Rename a device owned by the authenticated account.

Request:

```json
{
  "user_id": "usr_123",
  "device_id": "dev_123",
  "new_display_name": "Work Laptop"
}
```

Behavior:

- Requesting `user_id` must own `device_id`; mismatched ownership is rejected.
- `new_display_name` is required, trimmed, and must pass device-display-name validation.

Response `200`:

```json
{
  "device_id": "dev_123",
  "user_id": "usr_123",
  "display_name": "Work Laptop"
}
```

#### `POST /v1/devices/{device_id}/remove`
Remove/lost device and force invalidation.

Request:

```json
{
  "reason": "lost",
  "force_all_sessions": false,
  "reauth_proof": {
    "method": "passkey",
    "assertion": "base64url"
  }
}
```

Response `200`:

```json
{
  "device_id": "dev_456",
  "status": "revoked",
  "sessions_invalidated": 3,
  "global_invalidation": false
}
```

### Key directory service endpoints

These are internal service endpoints callable by the API gateway (mutual authentication required).

#### `POST /internal/v1/keys/devices/publish`
Publish or update device public key record.

Request:

```json
{
  "user_id": "usr_123",
  "device_id": "dev_123",
  "device_key": {
    "kty": "OKP",
    "crv": "Ed25519",
    "x": "base64url"
  },
  "trust_state": "active",
  "proofs": {
    "device_signature": "base64url",
    "cross_signature": "base64url-optional"
  },
  "published_at": "2026-01-01T00:00:00Z"
}
```

Response `201`:

```json
{
  "record_id": "kdr_123",
  "status": "active"
}
```

#### `POST /internal/v1/keys/devices/revoke`
Revoke one or more device keys.

Request:

```json
{
  "user_id": "usr_123",
  "device_ids": ["dev_456"],
  "reason": "lost",
  "revoked_at": "2026-01-10T00:00:00Z"
}
```

Response `200`:

```json
{
  "revoked": ["dev_456"],
  "status": "ok"
}
```

#### `GET /internal/v1/keys/devices?user_id={user_id}`
Fetch key/trust states for user devices.

Response `200`:

```json
{
  "devices": [
    {
      "device_id": "dev_123",
      "trust_state": "active",
      "key_state": "current",
      "public_key": {
        "kty": "OKP",
        "crv": "Ed25519",
        "x": "base64url"
      },
      "updated_at": "2026-01-01T00:00:00Z"
    }
  ]
}
```

## Security controls

### Rate limits

At minimum, enforce:

- registration endpoints: per-IP and per-email throttles,
- login endpoints: strict per-account + per-IP throttles with progressive backoff,
- token refresh endpoint: per-session/device throttles,
- device enrollment/removal: per-account throttles with anomaly checks.

Suggested response on limit hit: `429` with retry hints and opaque error messages.

### MFA hooks

The gateway must expose policy hooks to require step-up authentication for:

- suspicious login risk,
- first-time/new-network login,
- device enrollment,
- device removal/loss,
- recovery and credential changes.

Supported hooks may include TOTP, passkey assertion, push approval, or external risk engine decisioning.

### Brute-force protections

- Credential stuffing detection (IP reputation, ASN velocity, fingerprint correlation).
- Progressive delays and temporary lockouts after repeated failures.
- Generic authentication error responses (no user enumeration).
- Optional CAPTCHA/human challenge after risk threshold.
- Refresh token reuse detection and automatic containment actions.

### Audit events

All critical events across trust boundaries must be logged with correlation IDs and actor/context metadata.

Minimum event set:

- `auth.register.password.started|completed|failed`
- `auth.register.passkey.started|completed|failed`
- `auth.login.password.succeeded|failed`
- `auth.login.passkey.succeeded|failed`
- `auth.mfa.challenge.issued|verified|failed`
- `auth.token.refresh.succeeded|failed|reuse_detected`
- `auth.logout.completed`
- `device.enroll.requested|published|failed`
- `device.list.requested`
- `device.revoke.requested|completed|failed`
- `keys.device.publish.succeeded|failed`
- `keys.device.revoke.succeeded|failed`

Audit log requirements:

- include `user_id` (when known), `device_id` (when applicable), request ID, source IP/device fingerprint (policy constrained), and outcome.
- ensure tamper-evident storage and retention per compliance policy.

## Error model

Endpoints should return structured errors:

```json
{
  "error": {
    "code": "AUTH_INVALID_CREDENTIALS",
    "message": "Authentication failed",
    "retryable": false,
    "correlation_id": "req_abc"
  }
}
```

Sensitive details must not be disclosed in client-facing error messages.

## Compliance and interoperability notes

- Cryptographic algorithms, key sizes, and token signing methods must be centrally policy-managed and upgradable.
- Wire schemas should be versioned (`/v1`) and backward-compatible where feasible.
- Any extension to trust states or key states must preserve secure defaults (`deny on unknown revoked-like state`).

## Reference implementation (Task 1 code)

A minimal in-repo reference implementation for this protocol now exists at:

- `services/account_device/service.py`
- tests in `tests/test_account_device_service.py`

The implementation covers:

1. Email/password registration and verification,
2. Login with session issuance,
3. Refresh-token rotation with token-reuse compromise handling,
4. Device enrollment with signed payload verification (HMAC development verifier),
5. Device listing with trust/key state fields,
6. Device loss handling with session/token invalidation,
7. Minimal HTTP API handlers for `/v1/auth/*` and `/v1/devices/*` task surfaces,
8. SQLite-backed persistence for accounts/sessions/tokens/devices.

> Note: the signature verifier remains intentionally development-only (`HmacDevelopmentSignatureVerifier`). Production builds must replace it with real asymmetric signature verification (for example Ed25519/WebAuthn assertions) and hardened key-directory integration.

For local manual testing, see `docs/protocol/account-device-local-setup.md`.


### Follow-on implementation note

The local skeleton now also includes basic server/chat endpoints (`/v1/servers`, `/v1/channels`, `/v1/messages`) to support early integration testing after login.
The local skeleton now also includes encrypted DM transport endpoints (`/v1/dm/conversations`, `/v1/dm/messages`) that accept encrypted envelopes (`ciphertext`, `nonce`, optional `aad`/`key_ref`) and reject plaintext `content` payloads.

The local skeleton also now supports a Phase A/B DM workflow: local client-side decrypt-on-receive helper in the UI (Phase A) plus per-device wrapped-key envelope transport fields (`wrapped_keys`) and recipient-device-key discovery endpoint (`/v1/dm/recipient-device-keys`) for multi-device E2EE plumbing (Phase B).
