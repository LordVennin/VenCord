import hmac
import hashlib
import io
import json
import os
import sqlite3
import tempfile
import unittest
from urllib.parse import urlencode

from services.account_device.server import create_app
from services.account_device.service import (
    AccountDeviceApi,
    AccountDeviceService,
    HmacDevelopmentSignatureVerifier,
    SQLiteAccountDeviceStore,
)


def _make_signature(secret: str, public_key: str, nonce: str) -> str:
    payload = f"{public_key}:{nonce}".encode()
    return hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()


class AccountDeviceServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.secret = "test-secret"
        self.db_file = tempfile.NamedTemporaryFile(delete=False)
        self.db_file.close()
        store = SQLiteAccountDeviceStore(self.db_file.name)
        verifier = HmacDevelopmentSignatureVerifier(self.secret)
        self.service = AccountDeviceService(store=store, verifier=verifier)
        self.user_id = self.service.register_password("VeryStrongPass123!", "user", "User", email="user@example.com")
        self.service.verify_email(self.user_id)
        identity = self.service.set_account_identity_key(self.user_id, "acct-id-pub-v1")
        self.identity_key_version = identity["identity_key_version"]

    def tearDown(self) -> None:
        os.unlink(self.db_file.name)

    def test_register_and_login_without_email(self) -> None:
        user_id = self.service.register_password("VeryStrongPass123!", "nouseremail", "No User Email")
        session = self.service.login_password("nouseremail", "VeryStrongPass123!", login_mode="login_username")
        self.assertEqual(session["user_id"], user_id)

    def test_login_and_refresh_rotation(self) -> None:
        session = self.service.login_password("user", "VeryStrongPass123!", login_mode="login_username")
        rotated = self.service.refresh_session(session["refresh_token"])
        self.assertIn("access_token", rotated)
        self.assertEqual(rotated["previous_refresh_state"], "rotated")

    def test_refresh_reuse_revokes_sessions(self) -> None:
        session = self.service.login_password("user", "VeryStrongPass123!", login_mode="login_username")
        old_refresh = session["refresh_token"]
        self.service.refresh_session(old_refresh)

        with self.assertRaises(ValueError):
            self.service.refresh_session(old_refresh)

        rows = self.service.store.conn.execute("SELECT revoked FROM sessions").fetchall()
        self.assertTrue(all(row[0] == 1 for row in rows))

    def test_persistence_across_service_restarts(self) -> None:
        sig = _make_signature(self.secret, "persist-pub", "persist-nonce")
        self.service.login_with_device(
            "user",
            "VeryStrongPass123!",
            device_fingerprint="persist-fp",
            registration_payload={
                "display_name": "Persist Laptop",
                "platform": "linux",
                "app_version": "0.1.0",
                "device_public_key": "persist-pub",
                "payload_nonce": "persist-nonce",
                "signature": sig,
                "account_identity_key_version": 1,
            },
            login_mode="login_username",
        )

        restarted = AccountDeviceService(
            store=SQLiteAccountDeviceStore(self.db_file.name),
            verifier=HmacDevelopmentSignatureVerifier(self.secret),
        )
        session = restarted.login_with_device(
            "user",
            "VeryStrongPass123!",
            device_fingerprint="persist-fp",
            login_mode="login_username",
        )
        self.assertEqual(session["user_id"], self.user_id)

    def test_login_with_known_device_reuses_device_and_updates_last_seen(self) -> None:
        signature = _make_signature(self.secret, "known-pub", "known-nonce")
        first = self.service.login_with_device(
            "user",
            "VeryStrongPass123!",
            device_fingerprint="known-fp",
            registration_payload={
                "display_name": "Known Device",
                "platform": "linux",
                "app_version": "1.0.0",
                "device_public_key": "known-pub",
                "payload_nonce": "known-nonce",
                "signature": signature,
                "account_identity_key_version": 1,
            },
            login_mode="login_username",
        )
        row_before = self.service.store.conn.execute(
            "SELECT last_seen_at FROM devices WHERE device_id=?", (first["device_id"],)
        ).fetchone()

        second = self.service.login_with_device(
            "user",
            "VeryStrongPass123!",
            device_fingerprint="known-fp",
            login_mode="login_username",
        )
        row_after = self.service.store.conn.execute(
            "SELECT last_seen_at FROM devices WHERE device_id=?", (first["device_id"],)
        ).fetchone()
        self.assertEqual(second["device_id"], first["device_id"])
        self.assertGreaterEqual(row_after["last_seen_at"], row_before["last_seen_at"])

    def test_unknown_device_login_requires_registration_payload(self) -> None:
        with self.assertRaises(ValueError):
            self.service.login_with_device(
                "user",
                "VeryStrongPass123!",
                device_fingerprint="unknown-fp",
                login_mode="login_username",
            )

    def test_duplicate_device_registration_rejected_for_same_user_fingerprint(self) -> None:
        signature_1 = _make_signature(self.secret, "dup-pub-1", "dup-nonce-1")
        signature_2 = _make_signature(self.secret, "dup-pub-2", "dup-nonce-2")
        self.service.enroll_device(
            user_id=self.user_id,
            display_name="Phone",
            platform="ios",
            app_version="1.0.0",
            device_public_key="dup-pub-1",
            payload_nonce="dup-nonce-1",
            signature=signature_1,
            account_identity_key_version=1,
            device_fingerprint="dup-fp",
        )

        with self.assertRaises(ValueError):
            self.service.enroll_device(
                user_id=self.user_id,
                display_name="Phone clone",
                platform="ios",
                app_version="1.0.1",
                device_public_key="dup-pub-2",
                payload_nonce="dup-nonce-2",
                signature=signature_2,
                account_identity_key_version=1,
                device_fingerprint="dup-fp",
            )

    def test_device_enrollment_and_lost(self) -> None:
        signature = _make_signature(self.secret, "device-public-key-1", "nonce-1")
        device = self.service.enroll_device(
            user_id=self.user_id,
            display_name="MacBook",
            platform="macos",
            app_version="0.1.0",
            device_public_key="device-public-key-1",
            payload_nonce="nonce-1",
            signature=signature,
            account_identity_key_version=1,
        )

        devices = self.service.list_devices(self.user_id, current_device_id=device["device_id"])
        self.assertEqual(len(devices), 1)
        self.assertTrue(devices[0]["is_current_device"])

        self.service.mark_device_lost(self.user_id, device["device_id"])
        updated = self.service.list_devices(self.user_id)[0]
        self.assertEqual(updated["trust_state"], "lost")
        self.assertEqual(updated["key_state"], "revoked")

    def test_owner_can_rename_device(self) -> None:
        signature = _make_signature(self.secret, "rename-pub", "rename-nonce")
        device = self.service.enroll_device(
            user_id=self.user_id,
            display_name="Old Name",
            platform="linux",
            app_version="1.0.0",
            device_public_key="rename-pub",
            payload_nonce="rename-nonce",
            signature=signature,
            account_identity_key_version=1,
        )

        renamed = self.service.rename_device(self.user_id, device["device_id"], "  New Device Name  ")
        self.assertEqual(renamed["display_name"], "New Device Name")

        devices = self.service.list_devices(self.user_id, current_device_id=device["device_id"])
        self.assertEqual(devices[0]["display_name"], "New Device Name")
        self.assertEqual(devices[0]["key_state"], "current")
        self.assertEqual(devices[0]["trust_state"], "active")
        self.assertIn("is_current_device", devices[0])

    def test_rename_device_non_owner_rejected(self) -> None:
        signature = _make_signature(self.secret, "rename-owner-pub", "rename-owner-nonce")
        device = self.service.enroll_device(
            user_id=self.user_id,
            display_name="Owner Device",
            platform="linux",
            app_version="1.0.0",
            device_public_key="rename-owner-pub",
            payload_nonce="rename-owner-nonce",
            signature=signature,
            account_identity_key_version=1,
        )
        other = self.service.register_password("VeryStrongPass123!", "otherrename", "Other Rename", email="other-rename@example.com")
        self.service.verify_email(other)

        with self.assertRaises(ValueError):
            self.service.rename_device(other, device["device_id"], "Not Allowed")

    def test_rename_device_rejects_invalid_display_names(self) -> None:
        signature = _make_signature(self.secret, "rename-invalid-pub", "rename-invalid-nonce")
        device = self.service.enroll_device(
            user_id=self.user_id,
            display_name="Valid Name",
            platform="linux",
            app_version="1.0.0",
            device_public_key="rename-invalid-pub",
            payload_nonce="rename-invalid-nonce",
            signature=signature,
            account_identity_key_version=1,
        )

        with self.assertRaises(ValueError):
            self.service.rename_device(self.user_id, device["device_id"], "")

        with self.assertRaises(ValueError):
            self.service.rename_device(self.user_id, device["device_id"], " ")

        with self.assertRaises(ValueError):
            self.service.rename_device(self.user_id, device["device_id"], "!" * 70)

    def test_server_chat_membership(self) -> None:
        server = self.service.create_server(self.user_id, "My Server")
        channel = self.service.create_channel(self.user_id, server["server_id"], "general")
        msg = self.service.send_channel_message(self.user_id, channel["channel_id"], "hello")
        self.assertEqual(msg["content"], "hello")

        messages = self.service.list_channel_messages(self.user_id, channel["channel_id"])
        self.assertEqual(len(messages), 1)

        user2 = self.service.register_password("VeryStrongPass123!", "other", "Other", email="other@example.com")
        self.service.verify_email(user2)
        with self.assertRaises(ValueError):
            self.service.list_channel_messages(user2, channel["channel_id"])

    def test_encrypted_dm_flow(self) -> None:
        peer = self.service.register_password("VeryStrongPass123!", "peer", "Peer", email="peer@example.com")
        self.service.verify_email(peer)
        dm = self.service.create_dm_conversation(self.user_id, peer)
        sent = self.service.send_dm_message(
            user_id=self.user_id,
            dm_id=dm["dm_id"],
            ciphertext="base64-ciphertext",
            nonce="base64-nonce",
            aad="v1",
            key_ref="key-1",
            wrapped_keys=[
                {"recipient_user_id": self.user_id, "recipient_device_id": "dev_a", "wrapped_key": "wk_a"},
                {"recipient_user_id": peer, "recipient_device_id": "dev_b", "wrapped_key": "wk_b"},
            ],
        )
        self.assertEqual(sent["ciphertext"], "base64-ciphertext")
        self.assertEqual(len(sent["wrapped_keys"]), 2)

        messages = self.service.list_dm_messages(peer, dm["dm_id"])
        self.assertEqual(len(messages), 1)
        self.assertIn("ciphertext", messages[0])
        self.assertNotIn("content", messages[0])
        self.assertEqual(len(messages[0]["wrapped_keys"]), 2)


    def test_login_username_uniqueness_collision(self) -> None:
        with self.assertRaises(ValueError):
            self.service.register_password(
                "other-collision@example.com",
                "VeryStrongPass123!",
                "user",
                "Collision",
            )

    def test_display_username_update_and_get_profile(self) -> None:
        profile = self.service.get_profile(self.user_id)
        self.assertEqual(profile["login_username"], "user")
        self.assertEqual(profile["display_username"], "User")

        self.service.update_display_username(self.user_id, "User Prime")
        updated = self.service.get_profile(self.user_id)
        self.assertEqual(updated["display_username"], "User Prime")

    def test_login_with_username_returns_profile_basics(self) -> None:
        session = self.service.login_password("user", "VeryStrongPass123!", login_mode="login_username")
        self.assertEqual(session["login_username"], "user")
        self.assertEqual(session["display_username"], "User")

    def test_login_password_rejects_free_form_device_id_injection(self) -> None:
        with self.assertRaises(ValueError):
            self.service.login_password("user", "VeryStrongPass123!", device_id="dev_injected", login_mode="login_username")

    def test_email_login_compatibility(self) -> None:
        session = self.service.login_password("user@example.com", "VeryStrongPass123!", login_mode="email")
        self.assertEqual(session["user_id"], self.user_id)

    def test_account_identity_key_set_get_and_rotate(self) -> None:
        first = self.service.get_account_identity_key(self.user_id)
        self.assertEqual(first["identity_key_version"], 1)
        self.assertEqual(first["identity_key_state"], "current")

        rotated = self.service.set_account_identity_key(self.user_id, "acct-id-pub-v2")
        self.assertEqual(rotated["identity_key_version"], 2)

        latest = self.service.get_account_identity_key(self.user_id)
        self.assertEqual(latest["account_identity_public_key"], "acct-id-pub-v2")

        history = self.service.store.conn.execute(
            "SELECT version, key_state FROM account_identity_keys WHERE user_id=? ORDER BY version ASC",
            (self.user_id,),
        ).fetchall()
        self.assertEqual([(row["version"], row["key_state"]) for row in history], [(1, "rotated"), (2, "current")])

    def test_device_enrollment_links_to_identity_key_version_and_discovery(self) -> None:
        signature = _make_signature(self.secret, "identity-link-pub", "identity-link-nonce")
        enrolled = self.service.enroll_device(
            user_id=self.user_id,
            display_name="Identity Linked",
            platform="linux",
            app_version="1.0.0",
            device_public_key="identity-link-pub",
            payload_nonce="identity-link-nonce",
            signature=signature,
            account_identity_key_version=1,
            device_fingerprint="identity-link-fp",
        )

        profile = self.service.get_account_profile_with_identity(self.user_id)
        self.assertEqual(profile["identity_key"]["identity_key_version"], 1)

        keys = self.service.list_user_device_keys(self.user_id)
        self.assertEqual(keys[0]["account_identity_key_version"], 1)
        self.assertEqual(enrolled["account_identity_key_version"], 1)


class LegacySchemaMigrationTests(unittest.TestCase):
    def test_legacy_accounts_table_gets_username_columns(self) -> None:
        db_file = tempfile.NamedTemporaryFile(delete=False)
        db_file.close()
        try:
            conn = sqlite3.connect(db_file.name)
            conn.executescript(
                """
                CREATE TABLE accounts (
                  user_id TEXT PRIMARY KEY,
                  email TEXT UNIQUE NOT NULL,
                  password_hash TEXT NOT NULL,
                  password_salt TEXT NOT NULL,
                  email_verified INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE sessions (
                  session_id TEXT PRIMARY KEY,
                  user_id TEXT NOT NULL,
                  device_id TEXT NOT NULL,
                  revoked INTEGER NOT NULL DEFAULT 0,
                  created_at TEXT NOT NULL
                );
                CREATE TABLE refresh_tokens (
                  token TEXT PRIMARY KEY,
                  token_id TEXT NOT NULL,
                  session_id TEXT NOT NULL,
                  user_id TEXT NOT NULL,
                  device_id TEXT NOT NULL,
                  expires_at TEXT NOT NULL,
                  state TEXT NOT NULL,
                  created_at TEXT NOT NULL
                );
                CREATE TABLE devices (
                  device_id TEXT PRIMARY KEY,
                  user_id TEXT NOT NULL,
                  display_name TEXT NOT NULL,
                  platform TEXT NOT NULL,
                  app_version TEXT NOT NULL,
                  device_public_key TEXT NOT NULL,
                  trust_state TEXT NOT NULL,
                  key_state TEXT NOT NULL,
                  created_at TEXT NOT NULL,
                  last_seen_at TEXT NOT NULL
                );
                """
            )
            conn.commit()
            conn.close()

            store = SQLiteAccountDeviceStore(db_file.name)
            service = AccountDeviceService(store=store, verifier=HmacDevelopmentSignatureVerifier('legacy-secret'))
            user_id = service.register_password('VeryStrongPass123!', 'legacymigrate', 'Legacy Migrate', email='legacy-migrate@example.com')
            service.verify_email(user_id)
            profile = service.get_profile(user_id)
            self.assertEqual(profile['login_username'], 'legacymigrate')
            self.assertEqual(profile['display_username'], 'Legacy Migrate')
        finally:
            os.unlink(db_file.name)


class AccountDeviceApiTests(unittest.TestCase):
    def setUp(self) -> None:
        secret = "api-secret"
        service = AccountDeviceService(
            store=SQLiteAccountDeviceStore(), verifier=HmacDevelopmentSignatureVerifier(secret)
        )
        self.secret = secret
        self.api = AccountDeviceApi(service)

    def _request(self, method: str, path: str, payload: dict | None = None, query: dict | None = None):
        body = json.dumps(payload or {}).encode()
        statuses = []

        def start_response(status, headers):
            statuses.append(status)

        environ = {
            "REQUEST_METHOD": method,
            "PATH_INFO": path,
            "QUERY_STRING": urlencode(query or {}),
            "CONTENT_LENGTH": str(len(body)),
            "wsgi.input": io.BytesIO(body),
        }
        resp = b"".join(self.api(environ, start_response))
        decoded = resp.decode()
        try:
            parsed = json.loads(decoded)
        except json.JSONDecodeError:
            parsed = decoded
        return statuses[0], parsed

    def test_ui_root_page_served(self) -> None:
        status, body = self._request("GET", "/")
        self.assertEqual(status, "200 OK")
        self.assertIn("Encrypted DM Skeleton", body)

    def test_api_account_identity_key_endpoints(self) -> None:
        _, data = self._request(
            "POST", "/v1/auth/register/password", {"email": "identity-api@example.com", "password": "VeryStrongPass123!", "login_username": "identityapi", "display_username": "Identity Api"}
        )
        user_id = data["user_id"]
        self._request("POST", "/v1/auth/verify-email", {"user_id": user_id})

        status, created = self._request(
            "POST", "/v1/account/identity-key", {"user_id": user_id, "account_identity_public_key": "identity-api-key-v1"}
        )
        self.assertEqual(status, "200 OK")
        self.assertEqual(created["identity_key_version"], 1)

        status, retrieved = self._request("GET", "/v1/account/identity-key", query={"user_id": user_id})
        self.assertEqual(status, "200 OK")
        self.assertEqual(retrieved["account_identity_public_key"], "identity-api-key-v1")

        status, rotated = self._request(
            "POST", "/v1/account/identity-key", {"user_id": user_id, "account_identity_public_key": "identity-api-key-v2"}
        )
        self.assertEqual(rotated["identity_key_version"], 2)

        status, profile = self._request("GET", "/v1/account/profile-with-identity", query={"user_id": user_id})
        self.assertEqual(status, "200 OK")
        self.assertEqual(profile["identity_key"]["identity_key_version"], 2)

    def test_api_register_username_only_payload(self) -> None:
        status, data = self._request(
            "POST",
            "/v1/auth/register/password",
            {"password": "VeryStrongPass123!", "login_username": "useronlyapi", "display_username": "User Only"},
        )
        self.assertEqual(status, "201 Created")
        self.assertIn("user_id", data)

    def test_api_register_password_legacy_payload_without_usernames(self) -> None:
        status, data = self._request(
            "POST",
            "/v1/auth/register/password",
            {"email": "legacy-register@example.com", "password": "VeryStrongPass123!"},
        )
        self.assertEqual(status, "201 Created")
        user_id = data["user_id"]

        self._request("POST", "/v1/auth/verify-email", {"user_id": user_id})
        status, profile = self._request("GET", "/v1/account/profile", query={"user_id": user_id})
        self.assertEqual(status, "200 OK")
        self.assertEqual(profile["login_username"], "legacy_register")
        self.assertEqual(profile["display_username"], "legacy_register")

    def test_api_happy_path_with_server_chat(self) -> None:
        status, data = self._request(
            "POST", "/v1/auth/register/password", {"email": "api@example.com", "password": "VeryStrongPass123!", "login_username": "api", "display_username": "Api"}
        )
        self.assertEqual(status, "201 Created")
        user_id = data["user_id"]

        self._request("POST", "/v1/auth/verify-email", {"user_id": user_id})
        self._request("POST", "/v1/account/identity-key", {"user_id": user_id, "account_identity_public_key": "api-acct-key-v1"})
        login_sig = _make_signature(self.secret, "api-login-pub", "api-login-nonce")
        _, login = self._request(
            "POST",
            "/v1/auth/login/password",
            {
                "login_username": "api",
                "password": "VeryStrongPass123!",
                "login_mode": "login_username",
                "device": {
                    "fingerprint": "api-fp",
                    "registration": {
                        "display_name": "API Login Device",
                        "platform": "linux",
                        "app_version": "0.1.0",
                        "device_public_key": "api-login-pub",
                        "payload_nonce": "api-login-nonce",
                        "signature": login_sig,
                        "account_identity_key_version": 1,
                    },
                },
            },
        )
        self.assertIn("refresh_token", login)
        self.assertEqual(login["display_username"], "Api")

        signature = _make_signature(self.secret, "pub-api", "nonce-api")
        _, enrolled = self._request(
            "POST",
            "/v1/devices/enroll",
            {
                "user_id": user_id,
                "display_name": "API Device",
                "platform": "linux",
                "app_version": "0.1.0",
                "device_public_key": "pub-api",
                "payload_nonce": "nonce-api",
                "signature": signature,
                "account_identity_key_version": 1,
            },
        )
        self.assertIn("device_id", enrolled)

        status, server = self._request("POST", "/v1/servers", {"user_id": user_id, "name": "Api Server"})
        self.assertEqual(status, "201 Created")

        status, channel = self._request(
            "POST", "/v1/channels", {"user_id": user_id, "server_id": server["server_id"], "name": "general"}
        )
        self.assertEqual(status, "201 Created")

        status, message = self._request(
            "POST",
            "/v1/messages",
            {"user_id": user_id, "channel_id": channel["channel_id"], "content": "hello from api"},
        )
        self.assertEqual(status, "201 Created")
        self.assertEqual(message["content"], "hello from api")

        status, listed = self._request(
            "GET", "/v1/messages", query={"user_id": user_id, "channel_id": channel["channel_id"]}
        )
        self.assertEqual(status, "200 OK")
        self.assertEqual(len(listed["messages"]), 1)

    def test_api_device_rename(self) -> None:
        status, data = self._request(
            "POST",
            "/v1/auth/register/password",
            {
                "email": "rename-api@example.com",
                "password": "VeryStrongPass123!",
                "login_username": "renameapi",
                "display_username": "Rename Api",
            },
        )
        self.assertEqual(status, "201 Created")
        user_id = data["user_id"]
        self._request("POST", "/v1/auth/verify-email", {"user_id": user_id})
        self._request("POST", "/v1/account/identity-key", {"user_id": user_id, "account_identity_public_key": "api-acct-key-v1"})

        signature = _make_signature(self.secret, "rename-api-pub", "rename-api-nonce")
        _, enrolled = self._request(
            "POST",
            "/v1/devices/enroll",
            {
                "user_id": user_id,
                "display_name": "Rename Me",
                "platform": "linux",
                "app_version": "1.0.0",
                "device_public_key": "rename-api-pub",
                "payload_nonce": "rename-api-nonce",
                "signature": signature,
                "account_identity_key_version": 1,
            },
        )

        status, renamed = self._request(
            "POST",
            "/v1/devices/rename",
            {"user_id": user_id, "device_id": enrolled["device_id"], "new_display_name": "Renamed API Device"},
        )
        self.assertEqual(status, "200 OK")
        self.assertEqual(renamed["display_name"], "Renamed API Device")

        status, devices = self._request("GET", "/v1/devices", query={"user_id": user_id, "current_device_id": enrolled["device_id"]})
        self.assertEqual(status, "200 OK")
        self.assertEqual(devices["devices"][0]["display_name"], "Renamed API Device")
        self.assertIn("trust_state", devices["devices"][0])
        self.assertIn("key_state", devices["devices"][0])
        self.assertIn("is_current_device", devices["devices"][0])

    def test_api_device_rename_non_owner_rejected(self) -> None:
        _, owner = self._request(
            "POST",
            "/v1/auth/register/password",
            {
                "email": "rename-owner-api@example.com",
                "password": "VeryStrongPass123!",
                "login_username": "renameownerapi",
                "display_username": "Rename Owner",
            },
        )
        _, other = self._request(
            "POST",
            "/v1/auth/register/password",
            {
                "email": "rename-other-api@example.com",
                "password": "VeryStrongPass123!",
                "login_username": "renameotherapi",
                "display_username": "Rename Other",
            },
        )
        self._request("POST", "/v1/auth/verify-email", {"user_id": owner["user_id"]})
        self._request("POST", "/v1/auth/verify-email", {"user_id": other["user_id"]})
        self._request("POST", "/v1/account/identity-key", {"user_id": owner["user_id"], "account_identity_public_key": "rename-owner-acct-v1"})

        _, enrolled = self._request(
            "POST",
            "/v1/devices/enroll",
            {
                "user_id": owner["user_id"],
                "display_name": "Owner Device",
                "platform": "linux",
                "app_version": "1.0.0",
                "device_public_key": "rename-owner-api-pub",
                "payload_nonce": "rename-owner-api-nonce",
                "signature": _make_signature(self.secret, "rename-owner-api-pub", "rename-owner-api-nonce"),
                "account_identity_key_version": 1,
            },
        )

        status, body = self._request(
            "POST",
            "/v1/devices/rename",
            {"user_id": other["user_id"], "device_id": enrolled["device_id"], "new_display_name": "Should Fail"},
        )
        self.assertEqual(status, "400 Bad Request")
        self.assertIn("device not found", body["error"]["message"])

    def test_api_device_rename_rejects_invalid_display_name(self) -> None:
        _, owner = self._request(
            "POST",
            "/v1/auth/register/password",
            {
                "email": "rename-invalid-api@example.com",
                "password": "VeryStrongPass123!",
                "login_username": "renameinvalidapi",
                "display_username": "Rename Invalid",
            },
        )
        self._request("POST", "/v1/auth/verify-email", {"user_id": owner["user_id"]})
        self._request("POST", "/v1/account/identity-key", {"user_id": owner["user_id"], "account_identity_public_key": "rename-invalid-acct-v1"})

        _, enrolled = self._request(
            "POST",
            "/v1/devices/enroll",
            {
                "user_id": owner["user_id"],
                "display_name": "Owner Device",
                "platform": "linux",
                "app_version": "1.0.0",
                "device_public_key": "rename-invalid-api-pub",
                "payload_nonce": "rename-invalid-api-nonce",
                "signature": _make_signature(self.secret, "rename-invalid-api-pub", "rename-invalid-api-nonce"),
                "account_identity_key_version": 1,
            },
        )

        status, body = self._request(
            "POST",
            "/v1/devices/rename",
            {"user_id": owner["user_id"], "device_id": enrolled["device_id"], "new_display_name": "   "},
        )
        self.assertEqual(status, "400 Bad Request")
        self.assertIn("invalid device display_name", body["error"]["message"])

    def test_api_login_email_compatibility(self) -> None:
        status, data = self._request(
            "POST",
            "/v1/auth/register/password",
            {
                "email": "legacy@example.com",
                "password": "VeryStrongPass123!",
                "login_username": "legacy",
                "display_username": "Legacy",
            },
        )
        self.assertEqual(status, "201 Created")
        self._request("POST", "/v1/auth/verify-email", {"user_id": data["user_id"]})

        status, login = self._request(
            "POST",
            "/v1/auth/login/password",
            {"email": "legacy@example.com", "password": "VeryStrongPass123!", "login_mode": "email"},
        )
        self.assertEqual(status, "200 OK")
        self.assertEqual(login["display_username"], "Legacy")

    def test_api_login_unknown_username_fails(self) -> None:
        status, body = self._request(
            "POST",
            "/v1/auth/login/password",
            {"login_username": "unknown", "password": "VeryStrongPass123!", "login_mode": "login_username"},
        )
        self.assertEqual(status, "400 Bad Request")
        self.assertIn("invalid credentials", body["error"]["message"])

    def test_api_login_with_known_device_path(self) -> None:
        status, data = self._request(
            "POST",
            "/v1/auth/register/password",
            {
                "email": "known-api@example.com",
                "password": "VeryStrongPass123!",
                "login_username": "knownapi",
                "display_username": "KnownApi",
            },
        )
        self.assertEqual(status, "201 Created")
        self._request("POST", "/v1/auth/verify-email", {"user_id": data["user_id"]})
        self._request("POST", "/v1/account/identity-key", {"user_id": data["user_id"], "account_identity_public_key": "known-api-acct-v1"})

        signature = _make_signature(self.secret, "known-api-pub", "known-api-nonce")
        first_status, first_login = self._request(
            "POST",
            "/v1/auth/login/password",
            {
                "login_username": "knownapi",
                "password": "VeryStrongPass123!",
                "login_mode": "login_username",
                "device": {
                    "fingerprint": "known-api-fp",
                    "registration": {
                        "display_name": "Known API Device",
                        "platform": "linux",
                        "app_version": "1.0.0",
                        "device_public_key": "known-api-pub",
                        "payload_nonce": "known-api-nonce",
                        "signature": signature,
                        "account_identity_key_version": 1,
                    },
                },
            },
        )
        self.assertEqual(first_status, "200 OK")

        second_status, second_login = self._request(
            "POST",
            "/v1/auth/login/password",
            {
                "login_username": "knownapi",
                "password": "VeryStrongPass123!",
                "login_mode": "login_username",
                "device": {"fingerprint": "known-api-fp"},
            },
        )
        self.assertEqual(second_status, "200 OK")
        self.assertEqual(second_login["device_id"], first_login["device_id"])

    def test_api_unknown_device_without_registration_rejected(self) -> None:
        status, data = self._request(
            "POST",
            "/v1/auth/register/password",
            {
                "email": "unknown-api@example.com",
                "password": "VeryStrongPass123!",
                "login_username": "unknownapi",
                "display_username": "UnknownApi",
            },
        )
        self.assertEqual(status, "201 Created")
        self._request("POST", "/v1/auth/verify-email", {"user_id": data["user_id"]})

        status, body = self._request(
            "POST",
            "/v1/auth/login/password",
            {
                "login_username": "unknownapi",
                "password": "VeryStrongPass123!",
                "login_mode": "login_username",
                "device": {"fingerprint": "unknown-api-fp"},
            },
        )
        self.assertEqual(status, "400 Bad Request")
        self.assertIn("device registration payload required", body["error"]["message"])

    def test_api_profile_endpoints(self) -> None:
        status, data = self._request(
            "POST",
            "/v1/auth/register/password",
            {
                "email": "profile@example.com",
                "password": "VeryStrongPass123!",
                "login_username": "profile",
                "display_username": "Profile User",
            },
        )
        self.assertEqual(status, "201 Created")
        user_id = data["user_id"]

        status, profile = self._request("GET", "/v1/account/profile", query={"user_id": user_id})
        self.assertEqual(status, "200 OK")
        self.assertEqual(profile["login_username"], "profile")
        self.assertEqual(profile["display_username"], "Profile User")

        status, body = self._request(
            "POST",
            "/v1/account/profile/display-username",
            {"user_id": user_id, "new_display_username": "Updated Profile"},
        )
        self.assertEqual(status, "200 OK")
        self.assertEqual(body["status"], "updated")

        _, updated = self._request("GET", "/v1/account/profile", query={"user_id": user_id})
        self.assertEqual(updated["display_username"], "Updated Profile")

    def test_api_encrypted_dm_rejects_plaintext_field(self) -> None:
        _, user = self._request(
            "POST", "/v1/auth/register/password", {"email": "dm1@example.com", "password": "VeryStrongPass123!", "login_username": "dm1", "display_username": "Dm One"}
        )
        _, peer = self._request(
            "POST", "/v1/auth/register/password", {"email": "dm2@example.com", "password": "VeryStrongPass123!", "login_username": "dm2", "display_username": "Dm Two"}
        )
        self._request("POST", "/v1/auth/verify-email", {"user_id": user["user_id"]})
        self._request("POST", "/v1/auth/verify-email", {"user_id": peer["user_id"]})
        _, dm = self._request(
            "POST",
            "/v1/dm/conversations",
            {"user_id": user["user_id"], "peer_user_id": peer["user_id"]},
        )

        status, body = self._request(
            "POST",
            "/v1/dm/messages",
            {
                "user_id": user["user_id"],
                "dm_id": dm["dm_id"],
                "content": "plaintext-not-allowed",
                "ciphertext": "abc",
                "nonce": "123",
            },
        )
        self.assertEqual(status, "400 Bad Request")
        self.assertIn("plaintext content is not allowed", body["error"]["message"])

    def test_api_dm_wrapped_keys_roundtrip(self) -> None:
        _, user = self._request(
            "POST", "/v1/auth/register/password", {"email": "wk1@example.com", "password": "VeryStrongPass123!", "login_username": "wk1", "display_username": "Wk One"}
        )
        _, peer = self._request(
            "POST", "/v1/auth/register/password", {"email": "wk2@example.com", "password": "VeryStrongPass123!", "login_username": "wk2", "display_username": "Wk Two"}
        )
        self._request("POST", "/v1/auth/verify-email", {"user_id": user["user_id"]})
        self._request("POST", "/v1/auth/verify-email", {"user_id": peer["user_id"]})
        self._request("POST", "/v1/account/identity-key", {"user_id": user["user_id"], "account_identity_public_key": "dm-user-acct-v1"})
        self._request("POST", "/v1/account/identity-key", {"user_id": peer["user_id"], "account_identity_public_key": "dm-peer-acct-v1"})

        # enroll one device per user so recipient-device-key discovery works
        self._request(
            "POST",
            "/v1/devices/enroll",
            {
                "user_id": user["user_id"],
                "display_name": "u1",
                "platform": "web",
                "app_version": "0.1.0",
                "device_public_key": "pk1",
                "payload_nonce": "n1",
                "signature": _make_signature(self.secret, "pk1", "n1"),
                "account_identity_key_version": 1,
            },
        )
        self._request(
            "POST",
            "/v1/devices/enroll",
            {
                "user_id": peer["user_id"],
                "display_name": "u2",
                "platform": "web",
                "app_version": "0.1.0",
                "device_public_key": "pk2",
                "payload_nonce": "n2",
                "signature": _make_signature(self.secret, "pk2", "n2"),
                "account_identity_key_version": 1,
            },
        )

        _, dm = self._request(
            "POST", "/v1/dm/conversations", {"user_id": user["user_id"], "peer_user_id": peer["user_id"]}
        )
        status, keys = self._request(
            "GET",
            "/v1/dm/recipient-device-keys",
            query={"user_id": user["user_id"], "dm_id": dm["dm_id"]},
        )
        self.assertEqual(status, "200 OK")
        self.assertGreaterEqual(len(keys["recipient_device_keys"]), 2)

        wrapped = [
            {
                "recipient_user_id": row["user_id"],
                "recipient_device_id": row["device_id"],
                "wrapped_key": "wrapped-demo",
            }
            for row in keys["recipient_device_keys"]
        ]
        status, sent = self._request(
            "POST",
            "/v1/dm/messages",
            {
                "user_id": user["user_id"],
                "dm_id": dm["dm_id"],
                "ciphertext": "abc",
                "nonce": "def",
                "wrapped_keys": wrapped,
            },
        )
        self.assertEqual(status, "201 Created")
        self.assertGreaterEqual(len(sent["wrapped_keys"]), 2)


class AccountDeviceServerBootstrapTests(unittest.TestCase):
    def test_create_app_bootstrap(self) -> None:
        app = create_app(db_path=":memory:", dev_hmac_secret="bootstrap-secret")
        self.assertIsInstance(app, AccountDeviceApi)


if __name__ == "__main__":
    unittest.main()
