# Account/Device API local skeleton quick-start

This guide runs the current Task 1 skeleton as a local HTTP service so you can manually test registration, login, token refresh, and device enrollment/revocation.

## 1) Start the server

From repository root:

```bash
python -m services.account_device.server --host 127.0.0.1 --port 8080 --db-path ./vencord-dev.sqlite3 --dev-hmac-secret dev-secret
```

## 2) (Optional) Open UI

Open `http://127.0.0.1:8080/` in your browser for a simple register/verify/login UI.

## 3) Register an account

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/auth/register/password \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com","password":"VeryStrongPass123!"}'
```

Copy `user_id` from the response.

## 4) Verify email (development helper endpoint)

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/auth/verify-email \
  -H 'Content-Type: application/json' \
  -d '{"user_id":"REPLACE_USER_ID"}'
```

## 5) Login

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/auth/login/password \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com","password":"VeryStrongPass123!","device_id":"dev_cli"}'
```

Copy `refresh_token` from the response.

## 6) Refresh token

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/auth/token/refresh \
  -H 'Content-Type: application/json' \
  -d '{"refresh_token":"REPLACE_REFRESH_TOKEN"}'
```

## 7) Enroll a device

Generate a dev signature (HMAC-SHA256):

```bash
python - <<'PY'
import hmac, hashlib
secret = b"dev-secret"
public_key = "pub-local-1"
nonce = "nonce-local-1"
sig = hmac.new(secret, f"{public_key}:{nonce}".encode(), hashlib.sha256).hexdigest()
print(sig)
PY
```

Then enroll:

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/devices/enroll \
  -H 'Content-Type: application/json' \
  -d '{
    "user_id":"REPLACE_USER_ID",
    "display_name":"Laptop",
    "platform":"linux",
    "app_version":"0.1.0",
    "device_public_key":"pub-local-1",
    "payload_nonce":"nonce-local-1",
    "signature":"REPLACE_SIGNATURE"
  }'
```

## 8) List devices

```bash
curl -sS "http://127.0.0.1:8080/v1/devices?user_id=REPLACE_USER_ID"
```

## 9) Revoke a lost device

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/devices/lost \
  -H 'Content-Type: application/json' \
  -d '{"user_id":"REPLACE_USER_ID","device_id":"REPLACE_DEVICE_ID"}'
```

---

## Notes
- This is a development skeleton; signatures currently use `HmacDevelopmentSignatureVerifier`.
- Replace with asymmetric verification (for example Ed25519/WebAuthn assertions) before production.
- `POST /v1/auth/verify-email` is a dev helper, not a production email verification flow.


## 10) Create a server

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/servers   -H 'Content-Type: application/json'   -d '{"user_id":"REPLACE_USER_ID","name":"My Test Server"}'
```

Copy `server_id` from the response.

## 11) Create a channel

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/channels   -H 'Content-Type: application/json'   -d '{"user_id":"REPLACE_USER_ID","server_id":"REPLACE_SERVER_ID","name":"general"}'
```

Copy `channel_id` from the response.

## 12) Send a server message

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/messages   -H 'Content-Type: application/json'   -d '{"user_id":"REPLACE_USER_ID","channel_id":"REPLACE_CHANNEL_ID","content":"Hello from skeleton chat"}'
```

## 13) List server messages

```bash
curl -sS "http://127.0.0.1:8080/v1/messages?user_id=REPLACE_USER_ID&channel_id=REPLACE_CHANNEL_ID"
```


## 14) Create/open DM conversation

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/dm/conversations   -H 'Content-Type: application/json'   -d '{"user_id":"REPLACE_USER_ID","peer_user_id":"REPLACE_PEER_USER_ID"}'
```

Copy `dm_id` from response.

## 15) Send encrypted DM payload

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/dm/messages   -H 'Content-Type: application/json'   -d '{
    "user_id":"REPLACE_USER_ID",
    "dm_id":"REPLACE_DM_ID",
    "ciphertext":"BASE64_CIPHERTEXT",
    "nonce":"BASE64_NONCE",
    "aad":"v1",
    "key_ref":"demo-key-1"
  }'
```

> The DM endpoint rejects plaintext `content` payloads by design.

## 16) List encrypted DM payloads

```bash
curl -sS "http://127.0.0.1:8080/v1/dm/messages?user_id=REPLACE_USER_ID&dm_id=REPLACE_DM_ID"
```


## 17) (Phase B) Fetch recipient device keys for wrapped-key envelopes

```bash
curl -sS "http://127.0.0.1:8080/v1/dm/recipient-device-keys?user_id=REPLACE_USER_ID&dm_id=REPLACE_DM_ID"
```

Use returned `user_id` + `device_id` pairs to populate DM message `wrapped_keys` entries per recipient device.
