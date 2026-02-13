from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
from typing import Any, Callable, Literal, Optional
from urllib.parse import parse_qs


TrustState = Literal["active", "pending_verification", "revoked", "lost", "compromised"]

EMAIL_REGEX = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
LOGIN_USERNAME_REGEX = re.compile(r"^[a-z0-9_]{3,32}$")
DISPLAY_USERNAME_REGEX = re.compile(r"^[A-Za-z0-9 _.-]{1,32}$")
DEVICE_DISPLAY_NAME_REGEX = re.compile(r"^[A-Za-z0-9 _.-]{1,64}$")


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@dataclass
class Session:
    session_id: str
    user_id: str
    device_id: str


class SignatureVerifier:
    def verify(self, public_key: str, payload_nonce: str, signature: str) -> bool:
        raise NotImplementedError


class HmacDevelopmentSignatureVerifier(SignatureVerifier):
    """Development verifier only; replace with asymmetric verification in production."""

    def __init__(self, secret: str) -> None:
        self.secret = secret.encode()

    def verify(self, public_key: str, payload_nonce: str, signature: str) -> bool:
        payload = f"{public_key}:{payload_nonce}".encode()
        expected = hmac.new(self.secret, payload, hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, signature)


class SQLiteAccountDeviceStore:
    def __init__(self, db_path: str = ":memory:") -> None:
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        cur = self.conn.cursor()
        cur.executescript(
            """
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS accounts (
              user_id TEXT PRIMARY KEY,
              email TEXT UNIQUE NOT NULL,
              login_username TEXT UNIQUE NOT NULL,
              display_username TEXT NOT NULL,
              password_hash TEXT NOT NULL,
              password_salt TEXT NOT NULL,
              email_verified INTEGER NOT NULL DEFAULT 0,
              account_identity_public_key TEXT,
              current_identity_key_version INTEGER,
              identity_key_state TEXT,
              identity_key_updated_at TEXT
            );
            CREATE TABLE IF NOT EXISTS sessions (
              session_id TEXT PRIMARY KEY,
              user_id TEXT NOT NULL,
              device_id TEXT NOT NULL,
              revoked INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL,
              FOREIGN KEY(user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS refresh_tokens (
              token TEXT PRIMARY KEY,
              token_id TEXT NOT NULL,
              session_id TEXT NOT NULL,
              user_id TEXT NOT NULL,
              device_id TEXT NOT NULL,
              expires_at TEXT NOT NULL,
              state TEXT NOT NULL,
              created_at TEXT NOT NULL,
              FOREIGN KEY(session_id) REFERENCES sessions(session_id),
              FOREIGN KEY(user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS devices (
              device_id TEXT PRIMARY KEY,
              user_id TEXT NOT NULL,
              device_fingerprint TEXT NOT NULL,
              display_name TEXT NOT NULL,
              platform TEXT NOT NULL,
              app_version TEXT NOT NULL,
              device_public_key TEXT NOT NULL,
              trust_state TEXT NOT NULL,
              key_state TEXT NOT NULL,
              account_identity_key_version INTEGER,
              created_at TEXT NOT NULL,
              last_seen_at TEXT NOT NULL,
              UNIQUE(user_id, device_fingerprint),
              FOREIGN KEY(user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS account_identity_keys (
              user_id TEXT NOT NULL,
              version INTEGER NOT NULL,
              account_identity_public_key TEXT NOT NULL,
              key_state TEXT NOT NULL,
              published_at TEXT NOT NULL,
              rotated_at TEXT,
              PRIMARY KEY(user_id, version),
              FOREIGN KEY(user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS servers (
              server_id TEXT PRIMARY KEY,
              owner_user_id TEXT NOT NULL,
              name TEXT NOT NULL,
              created_at TEXT NOT NULL,
              FOREIGN KEY(owner_user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS server_members (
              server_id TEXT NOT NULL,
              user_id TEXT NOT NULL,
              joined_at TEXT NOT NULL,
              PRIMARY KEY(server_id, user_id),
              FOREIGN KEY(server_id) REFERENCES servers(server_id),
              FOREIGN KEY(user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS channels (
              channel_id TEXT PRIMARY KEY,
              server_id TEXT NOT NULL,
              name TEXT NOT NULL,
              created_by TEXT NOT NULL,
              created_at TEXT NOT NULL,
              FOREIGN KEY(server_id) REFERENCES servers(server_id),
              FOREIGN KEY(created_by) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS messages (
              message_id TEXT PRIMARY KEY,
              channel_id TEXT NOT NULL,
              sender_user_id TEXT NOT NULL,
              content TEXT NOT NULL,
              created_at TEXT NOT NULL,
              FOREIGN KEY(channel_id) REFERENCES channels(channel_id),
              FOREIGN KEY(sender_user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS dm_conversations (
              dm_id TEXT PRIMARY KEY,
              created_by TEXT NOT NULL,
              created_at TEXT NOT NULL,
              FOREIGN KEY(created_by) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS dm_members (
              dm_id TEXT NOT NULL,
              user_id TEXT NOT NULL,
              joined_at TEXT NOT NULL,
              PRIMARY KEY(dm_id, user_id),
              FOREIGN KEY(dm_id) REFERENCES dm_conversations(dm_id),
              FOREIGN KEY(user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS dm_messages (
              dm_message_id TEXT PRIMARY KEY,
              dm_id TEXT NOT NULL,
              sender_user_id TEXT NOT NULL,
              ciphertext TEXT NOT NULL,
              nonce TEXT NOT NULL,
              aad TEXT,
              key_ref TEXT,
              created_at TEXT NOT NULL,
              FOREIGN KEY(dm_id) REFERENCES dm_conversations(dm_id),
              FOREIGN KEY(sender_user_id) REFERENCES accounts(user_id)
            );
            CREATE TABLE IF NOT EXISTS dm_message_keys (
              dm_message_id TEXT NOT NULL,
              recipient_user_id TEXT NOT NULL,
              recipient_device_id TEXT NOT NULL,
              wrapped_key TEXT NOT NULL,
              PRIMARY KEY(dm_message_id, recipient_device_id),
              FOREIGN KEY(dm_message_id) REFERENCES dm_messages(dm_message_id),
              FOREIGN KEY(recipient_user_id) REFERENCES accounts(user_id)
            );
            """
        )
        self._ensure_devices_fingerprint_column()
        self._ensure_account_identity_columns()
        self._ensure_devices_identity_key_version_column()
        self.conn.commit()

    def _ensure_account_username_columns(self) -> None:
        columns = {row["name"] for row in self.conn.execute("PRAGMA table_info(accounts)").fetchall()}
        if "login_username" not in columns:
            self.conn.execute("ALTER TABLE accounts ADD COLUMN login_username TEXT")
            self.conn.execute(
                "UPDATE accounts SET login_username = lower(replace(substr(email, 1, instr(email, '@') - 1), '.', '_')) "
                "WHERE login_username IS NULL OR trim(login_username) = ''"
            )
            self.conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_login_username ON accounts(login_username)")
        if "display_username" not in columns:
            self.conn.execute("ALTER TABLE accounts ADD COLUMN display_username TEXT")
            self.conn.execute(
                "UPDATE accounts SET display_username = COALESCE(display_username, login_username, email, user_id) "
                "WHERE display_username IS NULL OR trim(display_username) = ''"
            )

    def _ensure_devices_fingerprint_column(self) -> None:
        columns = {
            row["name"]
            for row in self.conn.execute("PRAGMA table_info(devices)").fetchall()
        }
        if "device_fingerprint" not in columns:
            self.conn.execute("ALTER TABLE devices ADD COLUMN device_fingerprint TEXT")
            self.conn.execute(
                "UPDATE devices SET device_fingerprint = COALESCE(device_fingerprint, device_id)"
            )
            self.conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_user_fingerprint ON devices(user_id, device_fingerprint)")
            self.conn.commit()

    def _ensure_account_identity_columns(self) -> None:
        columns = {row["name"] for row in self.conn.execute("PRAGMA table_info(accounts)").fetchall()}
        if "account_identity_public_key" not in columns:
            self.conn.execute("ALTER TABLE accounts ADD COLUMN account_identity_public_key TEXT")
        if "current_identity_key_version" not in columns:
            self.conn.execute("ALTER TABLE accounts ADD COLUMN current_identity_key_version INTEGER")
        if "identity_key_state" not in columns:
            self.conn.execute("ALTER TABLE accounts ADD COLUMN identity_key_state TEXT")
        if "identity_key_updated_at" not in columns:
            self.conn.execute("ALTER TABLE accounts ADD COLUMN identity_key_updated_at TEXT")

    def _ensure_devices_identity_key_version_column(self) -> None:
        columns = {row["name"] for row in self.conn.execute("PRAGMA table_info(devices)").fetchall()}
        if "account_identity_key_version" not in columns:
            self.conn.execute("ALTER TABLE devices ADD COLUMN account_identity_key_version INTEGER")


class AccountDeviceService:
    def __init__(
        self,
        store: Optional[SQLiteAccountDeviceStore] = None,
        verifier: Optional[SignatureVerifier] = None,
        access_ttl_minutes: int = 10,
        refresh_ttl_days: int = 30,
    ) -> None:
        self.store = store or SQLiteAccountDeviceStore()
        self.verifier = verifier or HmacDevelopmentSignatureVerifier("dev-secret")
        self.access_ttl = timedelta(minutes=access_ttl_minutes)
        self.refresh_ttl = timedelta(days=refresh_ttl_days)

    @staticmethod
    def _hash_password(password: str, salt: str) -> str:
        return hashlib.scrypt(password.encode(), salt=salt.encode(), n=2**14, r=8, p=1).hex()

    @staticmethod
    def normalize_login_username(login_username: str) -> str:
        normalized = login_username.strip().lower()
        if not LOGIN_USERNAME_REGEX.match(normalized):
            raise ValueError("invalid login_username")
        return normalized

    @staticmethod
    def validate_display_username(display_username: str) -> str:
        normalized = display_username.strip()
        if not DISPLAY_USERNAME_REGEX.match(normalized):
            raise ValueError("invalid display_username")
        return normalized

    def _require_user(self, user_id: str) -> None:
        row = self.store.conn.execute("SELECT 1 FROM accounts WHERE user_id=?", (user_id,)).fetchone()
        if not row:
            raise ValueError("unknown user")

    @staticmethod
    def validate_device_display_name(display_name: str) -> str:
        normalized = display_name.strip()
        if not DEVICE_DISPLAY_NAME_REGEX.match(normalized):
            raise ValueError("invalid device display_name")
        return normalized

    def _require_server_member(self, server_id: str, user_id: str) -> None:
        row = self.store.conn.execute(
            "SELECT 1 FROM server_members WHERE server_id=? AND user_id=?", (server_id, user_id)
        ).fetchone()
        if not row:
            raise ValueError("user not a server member")

    def _require_dm_member(self, dm_id: str, user_id: str) -> None:
        row = self.store.conn.execute("SELECT 1 FROM dm_members WHERE dm_id=? AND user_id=?", (dm_id, user_id)).fetchone()
        if not row:
            raise ValueError("user not a dm member")

    def _list_dm_member_ids(self, dm_id: str) -> list[str]:
        rows = self.store.conn.execute("SELECT user_id FROM dm_members WHERE dm_id=? ORDER BY user_id ASC", (dm_id,)).fetchall()
        return [row["user_id"] for row in rows]

    def list_user_device_keys(self, user_id: str) -> list[dict[str, Any]]:
        self._require_user(user_id)
        rows = self.store.conn.execute(
            """
            SELECT
              device_id,
              device_public_key,
              trust_state,
              key_state,
              account_identity_key_version,
              last_seen_at
            FROM devices
            WHERE user_id=?
            ORDER BY created_at ASC
            """,
            (user_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def list_dm_recipient_device_keys(self, requester_user_id: str, dm_id: str) -> list[dict[str, Any]]:
        self._require_dm_member(dm_id, requester_user_id)
        rows = self.store.conn.execute(
            """
            SELECT
              d.user_id,
              d.device_id,
              d.device_public_key,
              d.trust_state,
              d.key_state,
              d.account_identity_key_version
            FROM devices d
            INNER JOIN dm_members m ON m.user_id = d.user_id
            WHERE m.dm_id=?
            ORDER BY d.user_id ASC, d.created_at ASC
            """,
            (dm_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def register_password(self, password: str, login_username: str, display_username: str, email: Optional[str] = None) -> str:
        if len(password) < 12:
            raise ValueError("password too short")
        normalized_login_username = self.normalize_login_username(login_username)
        normalized_display_username = self.validate_display_username(display_username)

        user_id = f"usr_{secrets.token_hex(6)}"
        salt = secrets.token_hex(16)
        password_hash = self._hash_password(password, salt)

        try:
            self.store.conn.execute(
                "INSERT INTO accounts(user_id,email,login_username,display_username,password_hash,password_salt,email_verified) VALUES(?,?,?,?,?,?,1)",
                (
                    user_id,
                    (email.strip().lower() if email and email.strip() else f"{normalized_login_username}@local.invalid"),
                    normalized_login_username,
                    normalized_display_username,
                    password_hash,
                    salt,
                ),
            )
            self.store.conn.commit()
        except sqlite3.IntegrityError as exc:
            raise ValueError("account exists") from exc

        return user_id

    def update_display_username(self, user_id: str, new_display_username: str) -> None:
        normalized_display_username = self.validate_display_username(new_display_username)
        updated = self.store.conn.execute(
            "UPDATE accounts SET display_username=? WHERE user_id=?",
            (normalized_display_username, user_id),
        ).rowcount
        self.store.conn.commit()
        if updated == 0:
            raise ValueError("unknown user")

    def get_profile(self, user_id: str) -> dict[str, str]:
        row = self.store.conn.execute(
            "SELECT user_id, login_username, display_username FROM accounts WHERE user_id=?",
            (user_id,),
        ).fetchone()
        if not row:
            raise ValueError("unknown user")
        return dict(row)

    def set_account_identity_key(self, user_id: str, account_identity_public_key: str) -> dict[str, Any]:
        self._require_user(user_id)
        public_key = account_identity_public_key.strip()
        if not public_key:
            raise ValueError("account identity public key required")

        existing = self.store.conn.execute(
            "SELECT current_identity_key_version FROM accounts WHERE user_id=?",
            (user_id,),
        ).fetchone()
        current_version = existing["current_identity_key_version"] if existing else None
        next_version = (current_version or 0) + 1
        now = _utc_now().isoformat()

        if current_version:
            self.store.conn.execute(
                "UPDATE account_identity_keys SET key_state='rotated', rotated_at=? WHERE user_id=? AND version=?",
                (now, user_id, current_version),
            )

        self.store.conn.execute(
            """
            INSERT INTO account_identity_keys(user_id,version,account_identity_public_key,key_state,published_at,rotated_at)
            VALUES(?,?,?,?,?,NULL)
            """,
            (user_id, next_version, public_key, "current", now),
        )
        self.store.conn.execute(
            """
            UPDATE accounts
            SET account_identity_public_key=?,
                current_identity_key_version=?,
                identity_key_state='current',
                identity_key_updated_at=?
            WHERE user_id=?
            """,
            (public_key, next_version, now, user_id),
        )
        self.store.conn.commit()
        return {
            "user_id": user_id,
            "account_identity_public_key": public_key,
            "identity_key_state": "current",
            "identity_key_version": next_version,
            "identity_key_updated_at": now,
        }

    def get_account_identity_key(self, user_id: str) -> dict[str, Any]:
        row = self.store.conn.execute(
            """
            SELECT user_id, account_identity_public_key, current_identity_key_version, identity_key_state, identity_key_updated_at
            FROM accounts
            WHERE user_id=?
            """,
            (user_id,),
        ).fetchone()
        if not row:
            raise ValueError("unknown user")
        if not row["account_identity_public_key"]:
            raise ValueError("account identity key not set")
        return {
            "user_id": row["user_id"],
            "account_identity_public_key": row["account_identity_public_key"],
            "identity_key_state": row["identity_key_state"] or "current",
            "identity_key_version": row["current_identity_key_version"],
            "identity_key_updated_at": row["identity_key_updated_at"],
        }

    def get_account_profile_with_identity(self, user_id: str) -> dict[str, Any]:
        profile = self.get_profile(user_id)
        identity = self.get_account_identity_key(user_id)
        profile["identity_key"] = {
            "account_identity_public_key": identity["account_identity_public_key"],
            "identity_key_state": identity["identity_key_state"],
            "identity_key_version": identity["identity_key_version"],
            "identity_key_updated_at": identity["identity_key_updated_at"],
        }
        return profile

    def verify_email(self, user_id: str) -> None:
        updated = self.store.conn.execute(
            "UPDATE accounts SET email_verified=1 WHERE user_id=?", (user_id,)
        ).rowcount
        self.store.conn.commit()
        if updated == 0:
            raise ValueError("unknown user")

    def _get_account_by_email(self, email: str) -> Optional[sqlite3.Row]:
        return self.store.conn.execute("SELECT * FROM accounts WHERE email=?", (email,)).fetchone()

    def _get_account_by_login_username(self, login_username: str) -> Optional[sqlite3.Row]:
        normalized_login_username = self.normalize_login_username(login_username)
        return self.store.conn.execute(
            "SELECT * FROM accounts WHERE login_username=?",
            (normalized_login_username,),
        ).fetchone()

    @staticmethod
    def _normalize_device_fingerprint(device_fingerprint: str) -> str:
        normalized = device_fingerprint.strip().lower()
        if not normalized:
            raise ValueError("device fingerprint required")
        return normalized

    def _authenticate_password(
        self,
        login_identifier: str,
        password: str,
        login_mode: Literal["email", "login_username"] = "login_username",
    ) -> sqlite3.Row:
        if login_mode == "email":
            account = self._get_account_by_email(login_identifier)
        elif login_mode == "login_username":
            account = self._get_account_by_login_username(login_identifier)
        else:
            raise ValueError("invalid login mode")

        if not account:
            raise ValueError("invalid credentials")

        expected = self._hash_password(password, account["password_salt"])
        if not hmac.compare_digest(expected, account["password_hash"]):
            raise ValueError("invalid credentials")
        return account

    def _create_session_for_user(self, user_id: str, device_id: str) -> dict[str, Any]:
        account = self.store.conn.execute(
            "SELECT login_username, display_username FROM accounts WHERE user_id=?",
            (user_id,),
        ).fetchone()
        if not account:
            raise ValueError("unknown user")

        session = Session(session_id=f"sess_{secrets.token_hex(8)}", user_id=user_id, device_id=device_id)
        self.store.conn.execute(
            "INSERT INTO sessions(session_id,user_id,device_id,revoked,created_at) VALUES(?,?,?,?,?)",
            (session.session_id, session.user_id, session.device_id, 0, _utc_now().isoformat()),
        )
        self.store.conn.commit()

        access = self._mint_access_token(session)
        refresh = self._mint_refresh_token(session)
        return {
            "user_id": session.user_id,
            "session_id": session.session_id,
            "device_id": session.device_id,
            "login_username": account["login_username"],
            "display_username": account["display_username"],
            "access_token": access,
            "refresh_token": refresh,
        }

    def _create_device(
        self,
        user_id: str,
        device_fingerprint: str,
        display_name: str,
        platform: str,
        app_version: str,
        device_public_key: str,
        payload_nonce: str,
        signature: str,
        account_identity_key_version: int,
    ) -> dict[str, Any]:
        self._require_user(user_id)
        normalized_display_name = self.validate_device_display_name(display_name)
        normalized_fingerprint = self._normalize_device_fingerprint(device_fingerprint)
        if not self.verifier.verify(device_public_key, payload_nonce, signature):
            raise ValueError("invalid device registration signature")

        device_id = f"dev_{secrets.token_hex(6)}"
        now = _utc_now().isoformat()
        try:
            self.store.conn.execute(
                """
                INSERT INTO devices(device_id,user_id,device_fingerprint,display_name,platform,app_version,device_public_key,
                                    trust_state,key_state,account_identity_key_version,created_at,last_seen_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    device_id,
                    user_id,
                    normalized_fingerprint,
                    normalized_display_name,
                    platform,
                    app_version,
                    device_public_key,
                    "active",
                    "current",
                    account_identity_key_version,
                    now,
                    now,
                ),
            )
            self.store.conn.commit()
        except sqlite3.IntegrityError as exc:
            raise ValueError("device already registered") from exc
        return {
            "device_id": device_id,
            "user_id": user_id,
            "device_fingerprint": normalized_fingerprint,
            "display_name": normalized_display_name,
            "platform": platform,
            "app_version": app_version,
            "trust_state": "active",
            "key_state": "current",
            "account_identity_key_version": account_identity_key_version,
            "created_at": now,
            "last_seen_at": now,
        }

    def login_password(
        self,
        login_identifier: str,
        password: str,
        device_id: Optional[str] = None,
        login_mode: Literal["email", "login_username"] = "login_username",
    ) -> dict[str, Any]:
        if device_id:
            raise ValueError("free-form device_id injection is deprecated; use login_with_device")
        account = self._authenticate_password(login_identifier, password, login_mode)
        return self._create_session_for_user(account["user_id"], f"dev_{secrets.token_hex(6)}")

    def login_with_device(
        self,
        login_identifier: str,
        password: str,
        device_fingerprint: str,
        registration_payload: Optional[dict[str, str]] = None,
        login_mode: Literal["email", "login_username"] = "login_username",
    ) -> dict[str, Any]:
        account = self._authenticate_password(login_identifier, password, login_mode)
        normalized_fingerprint = self._normalize_device_fingerprint(device_fingerprint)
        existing_device = self.store.conn.execute(
            "SELECT device_id FROM devices WHERE user_id=? AND device_fingerprint=?",
            (account["user_id"], normalized_fingerprint),
        ).fetchone()

        if existing_device:
            self.store.conn.execute(
                "UPDATE devices SET last_seen_at=? WHERE user_id=? AND device_fingerprint=?",
                (_utc_now().isoformat(), account["user_id"], normalized_fingerprint),
            )
            self.store.conn.commit()
            return self._create_session_for_user(account["user_id"], existing_device["device_id"])

        if registration_payload is None:
            raise ValueError("device registration payload required for unknown device")

        required_fields = (
            "display_name",
            "platform",
            "app_version",
            "device_public_key",
            "payload_nonce",
            "signature",
            "account_identity_key_version",
        )
        for field in required_fields:
            value = registration_payload.get(field)
            if field == "account_identity_key_version":
                if value is None or str(value).strip() == "":
                    raise ValueError(f"{field} required")
                continue
            if not str(value or "").strip():
                raise ValueError(f"{field} required")

        enrolled = self._create_device(
            user_id=account["user_id"],
            device_fingerprint=normalized_fingerprint,
            display_name=registration_payload["display_name"],
            platform=registration_payload["platform"],
            app_version=registration_payload["app_version"],
            device_public_key=registration_payload["device_public_key"],
            payload_nonce=registration_payload["payload_nonce"],
            signature=registration_payload["signature"],
            account_identity_key_version=int(registration_payload["account_identity_key_version"]),
        )
        return self._create_session_for_user(account["user_id"], enrolled["device_id"])

    def _mint_access_token(self, session: Session) -> dict[str, str]:
        return {
            "token": f"atk_{secrets.token_urlsafe(24)}",
            "sub": session.user_id,
            "sid": session.session_id,
            "did": session.device_id,
            "exp": (_utc_now() + self.access_ttl).isoformat(),
        }

    def _mint_refresh_token(self, session: Session) -> str:
        token = f"rtk_{secrets.token_urlsafe(32)}"
        self.store.conn.execute(
            """
            INSERT INTO refresh_tokens(token,token_id,session_id,user_id,device_id,expires_at,state,created_at)
            VALUES(?,?,?,?,?,?,?,?)
            """,
            (
                token,
                f"rti_{secrets.token_hex(8)}",
                session.session_id,
                session.user_id,
                session.device_id,
                (_utc_now() + self.refresh_ttl).isoformat(),
                "active",
                _utc_now().isoformat(),
            ),
        )
        self.store.conn.commit()
        return token

    def refresh_session(self, refresh_token: str) -> dict[str, Any]:
        refresh = self.store.conn.execute(
            "SELECT * FROM refresh_tokens WHERE token=?", (refresh_token,)
        ).fetchone()
        if not refresh:
            raise ValueError("invalid refresh token")

        if refresh["state"] == "rotated":
            self.revoke_all_sessions_for_user(refresh["user_id"])
            raise ValueError("refresh token reuse detected")

        if refresh["state"] != "active":
            raise ValueError("refresh token not active")

        if datetime.fromisoformat(refresh["expires_at"]) <= _utc_now():
            self.store.conn.execute(
                "UPDATE refresh_tokens SET state='expired' WHERE token=?", (refresh_token,)
            )
            self.store.conn.commit()
            raise ValueError("refresh token not active")

        session = self.store.conn.execute(
            "SELECT * FROM sessions WHERE session_id=?", (refresh["session_id"],)
        ).fetchone()
        if not session or session["revoked"] == 1:
            raise ValueError("session revoked")

        self.store.conn.execute("UPDATE refresh_tokens SET state='rotated' WHERE token=?", (refresh_token,))
        self.store.conn.commit()

        session_obj = Session(
            session_id=session["session_id"], user_id=session["user_id"], device_id=session["device_id"]
        )
        new_refresh = self._mint_refresh_token(session_obj)
        access = self._mint_access_token(session_obj)

        return {
            "access_token": access,
            "refresh_token": new_refresh,
            "previous_refresh_state": "rotated",
        }

    def enroll_device(
        self,
        user_id: str,
        display_name: str,
        platform: str,
        app_version: str,
        device_public_key: str,
        payload_nonce: str,
        signature: str,
        account_identity_key_version: Optional[int] = None,
        device_fingerprint: Optional[str] = None,
    ) -> dict[str, Any]:
        fingerprint = device_fingerprint or device_public_key
        key_version = account_identity_key_version
        if key_version is None:
            account_row = self.store.conn.execute(
                "SELECT current_identity_key_version FROM accounts WHERE user_id=?",
                (user_id,),
            ).fetchone()
            if not account_row or account_row["current_identity_key_version"] is None:
                raise ValueError("account identity key required before device enrollment")
            key_version = int(account_row["current_identity_key_version"])
        return self._create_device(
            user_id=user_id,
            device_fingerprint=fingerprint,
            display_name=display_name,
            platform=platform,
            app_version=app_version,
            device_public_key=device_public_key,
            payload_nonce=payload_nonce,
            signature=signature,
            account_identity_key_version=key_version,
        )

    def list_devices(self, user_id: str, current_device_id: Optional[str] = None) -> list[dict[str, Any]]:
        rows = self.store.conn.execute(
            "SELECT * FROM devices WHERE user_id=? ORDER BY created_at ASC", (user_id,)
        ).fetchall()
        return [
            {
                "device_id": row["device_id"],
                "display_name": row["display_name"],
                "platform": row["platform"],
                "app_version": row["app_version"],
                "created_at": row["created_at"],
                "last_seen_at": row["last_seen_at"],
                "trust_state": row["trust_state"],
                "key_state": row["key_state"],
                "account_identity_key_version": row["account_identity_key_version"],
                "is_current_device": row["device_id"] == current_device_id,
            }
            for row in rows
        ]

    def rename_device(self, user_id: str, device_id: str, new_display_name: str) -> dict[str, Any]:
        self._require_user(user_id)
        normalized_display_name = self.validate_device_display_name(new_display_name)

        updated = self.store.conn.execute(
            "UPDATE devices SET display_name=? WHERE user_id=? AND device_id=?",
            (normalized_display_name, user_id, device_id),
        ).rowcount
        if updated == 0:
            self.store.conn.commit()
            raise ValueError("device not found")

        self.store.conn.commit()
        return {
            "device_id": device_id,
            "user_id": user_id,
            "display_name": normalized_display_name,
        }

    def mark_device_lost(self, user_id: str, device_id: str, revoke_all_sessions: bool = False) -> None:
        updated = self.store.conn.execute(
            "UPDATE devices SET trust_state='lost', key_state='revoked' WHERE user_id=? AND device_id=?",
            (user_id, device_id),
        ).rowcount
        if updated == 0:
            self.store.conn.commit()
            raise ValueError("device not found")

        self.store.conn.execute("UPDATE sessions SET revoked=1 WHERE device_id=?", (device_id,))
        self.store.conn.execute(
            "UPDATE refresh_tokens SET state='revoked' WHERE device_id=? AND state='active'", (device_id,)
        )
        self.store.conn.commit()

        if revoke_all_sessions:
            self.revoke_all_sessions_for_user(user_id)

    def revoke_all_sessions_for_user(self, user_id: str) -> None:
        self.store.conn.execute("UPDATE sessions SET revoked=1 WHERE user_id=?", (user_id,))
        self.store.conn.execute(
            "UPDATE refresh_tokens SET state='revoked' WHERE user_id=? AND state='active'", (user_id,)
        )
        self.store.conn.commit()

    def create_server(self, owner_user_id: str, name: str) -> dict[str, Any]:
        self._require_user(owner_user_id)
        if not name.strip():
            raise ValueError("server name required")
        server_id = f"srv_{secrets.token_hex(6)}"
        now = _utc_now().isoformat()
        self.store.conn.execute(
            "INSERT INTO servers(server_id,owner_user_id,name,created_at) VALUES(?,?,?,?)",
            (server_id, owner_user_id, name.strip(), now),
        )
        self.store.conn.execute(
            "INSERT INTO server_members(server_id,user_id,joined_at) VALUES(?,?,?)",
            (server_id, owner_user_id, now),
        )
        self.store.conn.commit()
        return {"server_id": server_id, "owner_user_id": owner_user_id, "name": name.strip(), "created_at": now}

    def join_server(self, user_id: str, server_id: str) -> None:
        self._require_user(user_id)
        exists = self.store.conn.execute("SELECT 1 FROM servers WHERE server_id=?", (server_id,)).fetchone()
        if not exists:
            raise ValueError("server not found")
        self.store.conn.execute(
            "INSERT OR IGNORE INTO server_members(server_id,user_id,joined_at) VALUES(?,?,?)",
            (server_id, user_id, _utc_now().isoformat()),
        )
        self.store.conn.commit()

    def list_user_servers(self, user_id: str) -> list[dict[str, Any]]:
        rows = self.store.conn.execute(
            """
            SELECT s.server_id, s.name, s.owner_user_id, s.created_at
            FROM servers s
            INNER JOIN server_members sm ON sm.server_id = s.server_id
            WHERE sm.user_id=?
            ORDER BY s.created_at ASC
            """,
            (user_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def create_channel(self, user_id: str, server_id: str, name: str) -> dict[str, Any]:
        self._require_server_member(server_id, user_id)
        if not name.strip():
            raise ValueError("channel name required")
        channel_id = f"chn_{secrets.token_hex(6)}"
        now = _utc_now().isoformat()
        self.store.conn.execute(
            "INSERT INTO channels(channel_id,server_id,name,created_by,created_at) VALUES(?,?,?,?,?)",
            (channel_id, server_id, name.strip(), user_id, now),
        )
        self.store.conn.commit()
        return {
            "channel_id": channel_id,
            "server_id": server_id,
            "name": name.strip(),
            "created_by": user_id,
            "created_at": now,
        }

    def list_server_channels(self, user_id: str, server_id: str) -> list[dict[str, Any]]:
        self._require_server_member(server_id, user_id)
        rows = self.store.conn.execute(
            "SELECT channel_id, server_id, name, created_by, created_at FROM channels WHERE server_id=? ORDER BY created_at ASC",
            (server_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def send_channel_message(self, user_id: str, channel_id: str, content: str) -> dict[str, Any]:
        channel = self.store.conn.execute(
            "SELECT server_id FROM channels WHERE channel_id=?", (channel_id,)
        ).fetchone()
        if not channel:
            raise ValueError("channel not found")
        self._require_server_member(channel["server_id"], user_id)
        if not content.strip():
            raise ValueError("message content required")

        message_id = f"msg_{secrets.token_hex(8)}"
        now = _utc_now().isoformat()
        self.store.conn.execute(
            "INSERT INTO messages(message_id,channel_id,sender_user_id,content,created_at) VALUES(?,?,?,?,?)",
            (message_id, channel_id, user_id, content, now),
        )
        self.store.conn.commit()
        return {
            "message_id": message_id,
            "channel_id": channel_id,
            "sender_user_id": user_id,
            "content": content,
            "created_at": now,
        }

    def list_channel_messages(self, user_id: str, channel_id: str, limit: int = 50) -> list[dict[str, Any]]:
        channel = self.store.conn.execute(
            "SELECT server_id FROM channels WHERE channel_id=?", (channel_id,)
        ).fetchone()
        if not channel:
            raise ValueError("channel not found")
        self._require_server_member(channel["server_id"], user_id)
        safe_limit = max(1, min(limit, 200))
        rows = self.store.conn.execute(
            """
            SELECT message_id, channel_id, sender_user_id, content, created_at
            FROM messages
            WHERE channel_id=?
            ORDER BY created_at ASC
            LIMIT ?
            """,
            (channel_id, safe_limit),
        ).fetchall()
        return [dict(row) for row in rows]

    def create_dm_conversation(self, user_id: str, peer_user_id: str) -> dict[str, Any]:
        self._require_user(user_id)
        self._require_user(peer_user_id)
        if user_id == peer_user_id:
            raise ValueError("peer must be different user")

        existing = self.store.conn.execute(
            """
            SELECT dm_id FROM dm_members WHERE user_id=?
            INTERSECT
            SELECT dm_id FROM dm_members WHERE user_id=?
            """,
            (user_id, peer_user_id),
        ).fetchone()
        if existing:
            dm_id = existing["dm_id"]
            row = self.store.conn.execute("SELECT created_by, created_at FROM dm_conversations WHERE dm_id=?", (dm_id,)).fetchone()
            return {"dm_id": dm_id, "created_by": row["created_by"], "created_at": row["created_at"]}

        dm_id = f"dm_{secrets.token_hex(6)}"
        now = _utc_now().isoformat()
        self.store.conn.execute(
            "INSERT INTO dm_conversations(dm_id,created_by,created_at) VALUES(?,?,?)",
            (dm_id, user_id, now),
        )
        self.store.conn.execute(
            "INSERT INTO dm_members(dm_id,user_id,joined_at) VALUES(?,?,?)",
            (dm_id, user_id, now),
        )
        self.store.conn.execute(
            "INSERT INTO dm_members(dm_id,user_id,joined_at) VALUES(?,?,?)",
            (dm_id, peer_user_id, now),
        )
        self.store.conn.commit()
        return {"dm_id": dm_id, "created_by": user_id, "created_at": now}

    def list_dm_conversations(self, user_id: str) -> list[dict[str, Any]]:
        self._require_user(user_id)
        rows = self.store.conn.execute(
            """
            SELECT dc.dm_id, dc.created_by, dc.created_at
            FROM dm_conversations dc
            INNER JOIN dm_members dm ON dm.dm_id = dc.dm_id
            WHERE dm.user_id=?
            ORDER BY dc.created_at ASC
            """,
            (user_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    def send_dm_message(
        self,
        user_id: str,
        dm_id: str,
        ciphertext: str,
        nonce: str,
        aad: Optional[str],
        key_ref: Optional[str],
        wrapped_keys: Optional[list[dict[str, str]]] = None,
    ) -> dict[str, Any]:
        self._require_dm_member(dm_id, user_id)
        if not ciphertext.strip():
            raise ValueError("ciphertext required")
        if not nonce.strip():
            raise ValueError("nonce required")

        dm_message_id = f"dmm_{secrets.token_hex(8)}"
        now = _utc_now().isoformat()
        self.store.conn.execute(
            """
            INSERT INTO dm_messages(dm_message_id,dm_id,sender_user_id,ciphertext,nonce,aad,key_ref,created_at)
            VALUES(?,?,?,?,?,?,?,?)
            """,
            (dm_message_id, dm_id, user_id, ciphertext, nonce, aad, key_ref, now),
        )

        stored_wrapped_keys: list[dict[str, str]] = []
        if wrapped_keys:
            for entry in wrapped_keys:
                recipient_user_id = entry.get("recipient_user_id", "").strip()
                recipient_device_id = entry.get("recipient_device_id", "").strip()
                wrapped_key = entry.get("wrapped_key", "").strip()
                if not recipient_user_id or not recipient_device_id or not wrapped_key:
                    raise ValueError("wrapped key entries require recipient_user_id, recipient_device_id, and wrapped_key")
                self._require_dm_member(dm_id, recipient_user_id)
                self.store.conn.execute(
                    """
                    INSERT OR REPLACE INTO dm_message_keys(dm_message_id,recipient_user_id,recipient_device_id,wrapped_key)
                    VALUES(?,?,?,?)
                    """,
                    (dm_message_id, recipient_user_id, recipient_device_id, wrapped_key),
                )
                stored_wrapped_keys.append(
                    {
                        "recipient_user_id": recipient_user_id,
                        "recipient_device_id": recipient_device_id,
                        "wrapped_key": wrapped_key,
                    }
                )

        self.store.conn.commit()
        return {
            "dm_message_id": dm_message_id,
            "dm_id": dm_id,
            "sender_user_id": user_id,
            "ciphertext": ciphertext,
            "nonce": nonce,
            "aad": aad,
            "key_ref": key_ref,
            "wrapped_keys": stored_wrapped_keys,
            "created_at": now,
        }

    def list_dm_messages(self, user_id: str, dm_id: str, limit: int = 50) -> list[dict[str, Any]]:
        self._require_dm_member(dm_id, user_id)
        safe_limit = max(1, min(limit, 200))
        rows = self.store.conn.execute(
            """
            SELECT dm_message_id, dm_id, sender_user_id, ciphertext, nonce, aad, key_ref, created_at
            FROM dm_messages
            WHERE dm_id=?
            ORDER BY created_at ASC
            LIMIT ?
            """,
            (dm_id, safe_limit),
        ).fetchall()
        messages = []
        for row in rows:
            item = dict(row)
            key_rows = self.store.conn.execute(
                """
                SELECT recipient_user_id, recipient_device_id, wrapped_key
                FROM dm_message_keys
                WHERE dm_message_id=?
                ORDER BY recipient_user_id ASC, recipient_device_id ASC
                """,
                (row["dm_message_id"],),
            ).fetchall()
            item["wrapped_keys"] = [dict(k) for k in key_rows]
            messages.append(item)
        return messages


class AccountDeviceApi:
    """Minimal WSGI app exposing auth/device, server chat, and encrypted-DM skeleton endpoints."""

    def __init__(self, service: AccountDeviceService):
        self.service = service

    LOGIN_UI_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>VenCord Skeleton</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 1.25rem auto; max-width: 1100px; padding: 0 1rem; background: #0e1117; color: #f3f4f6; }
    .grid { display:grid; gap:1rem; grid-template-columns: repeat(auto-fit,minmax(320px,1fr)); }
    .card { background: #171b22; border: 1px solid #30363d; border-radius: 12px; padding: 1rem; }
    h1,h2,h3 { margin-top: 0; }
    label { display:block; margin:.45rem 0 .15rem; font-size:.9rem; color:#cbd5e1; }
    input, textarea, select { width:100%; padding:.52rem; border-radius:8px; border:1px solid #30363d; background:#0d1117; color:#f3f4f6; }
    textarea { min-height:70px; }
    button { margin-top:.55rem; margin-right:.4rem; padding:.48rem .85rem; border:none; border-radius:8px; background:#3b82f6; color:#fff; cursor:pointer; }
    button.secondary { background:#374151; }
    .muted { color:#94a3b8; font-size:.85rem; }
    .hidden { display:none; }
    pre { white-space: pre-wrap; word-break: break-word; background:#0d1117; border-radius:8px; padding:.8rem; border:1px solid #30363d; min-height:110px; }
  </style>
</head>
<body>
  <h1>VenCord Local Skeleton</h1>
  <p class="muted">Login-first flow: sign in, then enter the main app workspace.</p>

  <div id="login-screen" class="card">
    <h2>Login</h2>
    <label>Login username</label><input id="login-username" value="user" />
    <label>Display username</label><input id="display-username" value="User" />
    <label>Password</label><input id="password" type="password" value="VeryStrongPass123!" />
    <label>User ID (after register)</label><input id="user-id" />
    <div>
      <button onclick="registerAccount()">Register</button>
      <button onclick="login()">Login</button>
      <button class="secondary" onclick="saveProfile()">Save Profile</button>
    </div>
    <label>Saved profiles</label>
    <select id="saved-profiles"></select>
    <button class="secondary" onclick="loadProfile()">Load</button>
    <button class="secondary" onclick="deleteProfile()">Delete</button>
    <p class="muted">Stores login username + user_id locally so you don't need to remember long IDs.</p>
  </div>

  <div id="app-screen" class="hidden">
    <div class="card">
      <h2>Main UI</h2>
      <p class="muted">Signed in as <span id="active-user">(none)</span></p>
      <button class="secondary" onclick="logoutToLogin()">Log out to login screen</button>
    </div>

  <div class="grid">
    <div class="card">
      <h3>Server Chat</h3>
      <label>Server name</label><input id="server-name" value="My Test Server" />
      <button onclick="createServer()">Create Server</button>
      <button class="secondary" onclick="refreshServers()">Refresh Servers</button>
      <label>My servers</label><select id="server-select"></select>
      <label>Channel name</label><input id="channel-name" value="general" />
      <button onclick="createChannel()">Create Channel</button>
      <button class="secondary" onclick="refreshChannels()">Refresh Channels</button>
      <label>Channels</label><select id="channel-select"></select>
      <label>Message</label><textarea id="message">hello world</textarea>
      <button onclick="sendMessage()">Send</button>
      <button class="secondary" onclick="listMessages()">Load Messages</button>
    </div>

    <div class="card">
      <h3>Encrypted DM Skeleton</h3>
      <label>Peer user ID</label><input id="peer-user-id" />
      <button onclick="createDmConversation()">Create/Open DM</button>
      <button class="secondary" onclick="refreshDmConversations()">Refresh DMs</button>
      <label>My DM conversations</label><select id="dm-select"></select>
      <label>Local encrypt passphrase (demo only)</label><input id="dm-passphrase" type="password" value="demo-pass" />
      <label>Plaintext draft (local only)</label><textarea id="dm-plaintext">hello encrypted dm</textarea>
      <button class="secondary" onclick="encryptDraft()">Encrypt Draft</button>
      <label>Ciphertext (base64)</label><textarea id="dm-ciphertext"></textarea>
      <label>Nonce (base64)</label><input id="dm-nonce" />
      <label>AAD</label><input id="dm-aad" value="v1" />
      <label>Key Ref</label><input id="dm-key-ref" value="local-demo-key" />
      <button onclick="sendDmMessage()">Send Encrypted DM</button>
      <button class="secondary" onclick="listDmMessages()">Load Encrypted DMs</button>
      <button class="secondary" onclick="listAndDecryptDmMessages()">Load + Decrypt DMs</button>
      <pre id="dm-decrypted-output">No decrypted messages yet.</pre>
    </div>
  </div>

  <h3>Response</h3>
  <pre id="out">No requests yet.</pre>
  </div>

  <script>
    const out = document.getElementById('out');
    const profileKey = 'vencord_profiles';
    const deviceStatePrefix = 'vencord_device_state_';
    const devEnrollSecret = 'dev-secret';
    const pretty = (obj) => JSON.stringify(obj, null, 2);

    function currentUserId() { return document.getElementById('user-id').value.trim(); }
    function setLoginState(loggedIn) {
      document.getElementById('login-screen').classList.toggle('hidden', loggedIn);
      document.getElementById('app-screen').classList.toggle('hidden', !loggedIn);
      document.getElementById('active-user').textContent = currentUserId() || '(none)';
    }
    function selectedServerId() { return document.getElementById('server-select').value; }
    function selectedChannelId() { return document.getElementById('channel-select').value; }
    function selectedDmId() { return document.getElementById('dm-select').value; }

    function readProfiles() { return JSON.parse(localStorage.getItem(profileKey) || '[]'); }
    function writeProfiles(items) { localStorage.setItem(profileKey, JSON.stringify(items)); }

    function renderProfiles() {
      const sel = document.getElementById('saved-profiles');
      sel.innerHTML = '';
      const items = readProfiles();
      if (!items.length) {
        const opt = document.createElement('option');
        opt.value = ''; opt.textContent = '(none)';
        sel.appendChild(opt);
        return;
      }
      for (const item of items) {
        const opt = document.createElement('option');
        opt.value = item.user_id;
        opt.textContent = `${item.login_username || '(unknown)'} (${item.user_id})`;
        sel.appendChild(opt);
      }
    }

    function saveProfile() {
      const login_username = document.getElementById('login-username').value.trim();
      const display_username = document.getElementById('display-username').value.trim();
      const user_id = currentUserId();
      if (!login_username || !user_id) return;
      const items = readProfiles().filter((p) => p.user_id !== user_id);
      items.push({ login_username, display_username, user_id });
      writeProfiles(items);
      renderProfiles();
    }

    function loadProfile() {
      const userId = document.getElementById('saved-profiles').value;
      const item = readProfiles().find((p) => p.user_id === userId);
      if (!item) return;
      document.getElementById('login-username').value = item.login_username || '';
      document.getElementById('display-username').value = item.display_username || '';
      document.getElementById('user-id').value = item.user_id;
    }

    function deleteProfile() {
      const userId = document.getElementById('saved-profiles').value;
      writeProfiles(readProfiles().filter((p) => p.user_id !== userId));
      renderProfiles();
    }

    function setSelect(id, values, labelFn) {
      const sel = document.getElementById(id);
      const previous = sel.value;
      sel.innerHTML = '';
      if (!values.length) {
        const opt = document.createElement('option');
        opt.value = ''; opt.textContent = '(none)';
        sel.appendChild(opt);
        return;
      }
      values.forEach((v) => {
        const opt = document.createElement('option');
        opt.value = v.value;
        opt.textContent = labelFn(v);
        sel.appendChild(opt);
      });
      sel.value = values.find((v) => v.value === previous)?.value || values[0].value;
    }

    async function request(method, path, body) {
      const opts = { method, headers: { 'Content-Type': 'application/json' } };
      if (body) opts.body = JSON.stringify(body);
      const res = await fetch(path, opts);
      let data = {};
      try {
        data = await res.json();
      } catch {
        data = { error: { message: 'invalid json response' } };
      }
      out.textContent = pretty({ status: res.status, body: data });
      if (!res.ok) {
        const msg = data?.error?.message || `request failed (${res.status})`;
        throw new Error(msg);
      }
      return data;
    }

    async function sha256Bytes(input) {
      const data = new TextEncoder().encode(input);
      const digest = await crypto.subtle.digest('SHA-256', data);
      return new Uint8Array(digest);
    }

    function bytesToBase64(bytes) {
      let binary = '';
      bytes.forEach((b) => { binary += String.fromCharCode(b); });
      return btoa(binary);
    }

    function bytesToHex(bytes) {
      return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    }

    function randomHex(size) {
      const bytes = crypto.getRandomValues(new Uint8Array(size));
      return bytesToHex(bytes);
    }

    function deviceStateKey(userId) {
      return `${deviceStatePrefix}${userId}`;
    }

    function readDeviceState(userId) {
      const raw = localStorage.getItem(deviceStateKey(userId));
      return raw ? JSON.parse(raw) : null;
    }

    function writeDeviceState(userId, state) {
      localStorage.setItem(deviceStateKey(userId), JSON.stringify(state));
    }

    async function hmacHex(secret, message) {
      const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
      return bytesToHex(new Uint8Array(sig));
    }

    async function ensureDeviceKeyForUser(userId) {
      if (!userId) return;
      const existing = readDeviceState(userId);
      if (existing && existing.device_id && existing.public_spki && existing.private_jwk) return existing;

      let identity = null;
      try {
        identity = await request('GET', `/v1/account/identity-key?user_id=${encodeURIComponent(userId)}`);
      } catch {
        const generatedIdentityPublic = bytesToBase64(await sha256Bytes(`identity:${userId}:${randomHex(16)}`));
        identity = await request('POST', '/v1/account/identity-key', {
          user_id: userId,
          account_identity_public_key: generatedIdentityPublic,
        });
      }

      const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveBits']
      );
      const publicSpki = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey)));
      const privateJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);

      const payloadNonce = randomHex(16);
      const signature = await hmacHex(devEnrollSecret, `${publicSpki}:${payloadNonce}`);

      const enrolled = await request('POST', '/v1/devices/enroll', {
        user_id: userId,
        display_name: 'Auto Web Device',
        platform: 'web',
        app_version: '0.1.0',
        device_public_key: publicSpki,
        payload_nonce: payloadNonce,
        signature,
        account_identity_key_version: identity.identity_key_version,
      });

      const state = {
        device_id: enrolled.device_id,
        public_spki: publicSpki,
        private_jwk: privateJwk,
      };
      writeDeviceState(userId, state);
      return state;
    }

    function base64ToBytes(base64) {
      const binary = atob(base64 || '');
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return bytes;
    }

    async function deriveLocalDmKey(passphrase) {
      const keyMaterial = await sha256Bytes(passphrase);
      return crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    }

    async function decryptDmEnvelope(envelope) {
      const passphrase = document.getElementById('dm-passphrase').value;
      const key = await deriveLocalDmKey(passphrase);
      const iv = base64ToBytes(envelope.nonce);
      const ciphertext = base64ToBytes(envelope.ciphertext);
      const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
      return new TextDecoder().decode(decrypted);
    }

    async function encryptDraft() {
      const passphrase = document.getElementById('dm-passphrase').value;
      const plaintext = document.getElementById('dm-plaintext').value;
      const key = await deriveLocalDmKey(passphrase);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
      document.getElementById('dm-ciphertext').value = bytesToBase64(new Uint8Array(encrypted));
      document.getElementById('dm-nonce').value = bytesToBase64(iv);
    }

    function deriveLoginUsernameFromEmail(email) {
      const localPart = (email || '').split('@')[0].trim().toLowerCase();
      const normalized = localPart.replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
      if (normalized.length >= 3) return normalized.slice(0, 32);
      return `user_${Math.random().toString(36).slice(2, 8)}`;
    }

    function deriveDisplayUsernameFromEmail(email) {
      const localPart = (email || '').split('@')[0].trim();
      const sanitized = localPart.replace(/[^A-Za-z0-9 _.-]/g, ' ').replace(/\s+/g, ' ').trim();
      if (sanitized.length > 0) return sanitized.slice(0, 32);
      return 'User';
    }

    async function registerAccount() {
      const email = document.getElementById('email').value;
      const data = await request('POST', '/v1/auth/register/password', {
        email,
        password: document.getElementById('password').value,
        login_username: deriveLoginUsernameFromEmail(email),
        display_username: deriveDisplayUsernameFromEmail(email),
      });
      if (!data.user_id) throw new Error('registration did not return user_id');
      document.getElementById('user-id').value = data.user_id;
      saveProfile();
    }


    async function login() {
      const loginUsername = document.getElementById('login-username').value;
      const result = await request('POST', '/v1/auth/login/password', {
        login_username: loginUsername,
        password: document.getElementById('password').value,
        login_mode: 'login_username',
      });
      if (!result.user_id) throw new Error('login failed: missing user_id');
      document.getElementById('user-id').value = result.user_id;
      saveProfile();
      await ensureDeviceKeyForUser(result.user_id);
      setLoginState(true);
      refreshServers();
      refreshDmConversations();
    }

    function logoutToLogin() {
      setLoginState(false);
    }

    async function createServer() {
      await request('POST', '/v1/servers', { user_id: currentUserId(), name: document.getElementById('server-name').value });
      refreshServers();
    }

    async function refreshServers() {
      const uid = currentUserId();
      if (!uid) return;
      const data = await request('GET', `/v1/servers?user_id=${encodeURIComponent(uid)}`);
      setSelect('server-select', (data.servers || []).map((s) => ({ value: s.server_id, name: s.name })), (s) => `${s.name} (${s.value})`);
      refreshChannels();
    }

    async function createChannel() {
      await request('POST', '/v1/channels', {
        user_id: currentUserId(),
        server_id: selectedServerId(),
        name: document.getElementById('channel-name').value,
      });
      refreshChannels();
    }

    async function refreshChannels() {
      const uid = currentUserId();
      const sid = selectedServerId();
      if (!uid || !sid) return;
      const data = await request('GET', `/v1/channels?user_id=${encodeURIComponent(uid)}&server_id=${encodeURIComponent(sid)}`);
      setSelect('channel-select', (data.channels || []).map((c) => ({ value: c.channel_id, name: c.name })), (c) => `${c.name} (${c.value})`);
    }

    async function sendMessage() {
      await request('POST', '/v1/messages', { user_id: currentUserId(), channel_id: selectedChannelId(), content: document.getElementById('message').value });
    }

    async function listMessages() {
      await request('GET', `/v1/messages?user_id=${encodeURIComponent(currentUserId())}&channel_id=${encodeURIComponent(selectedChannelId())}`);
    }

    async function createDmConversation() {
      await request('POST', '/v1/dm/conversations', { user_id: currentUserId(), peer_user_id: document.getElementById('peer-user-id').value });
      refreshDmConversations();
    }

    async function refreshDmConversations() {
      const uid = currentUserId();
      if (!uid) return;
      const data = await request('GET', `/v1/dm/conversations?user_id=${encodeURIComponent(uid)}`);
      setSelect('dm-select', (data.conversations || []).map((d) => ({ value: d.dm_id })), (d) => d.value);
    }

    async function sendDmMessage() {
      const uid = currentUserId();
      const dmId = selectedDmId();
      const keyResp = await request('GET', `/v1/dm/recipient-device-keys?user_id=${encodeURIComponent(uid)}&dm_id=${encodeURIComponent(dmId)}`);
      const wrapped_keys = [];
      for (const item of (keyResp.recipient_device_keys || [])) {
        const digest = await sha256Bytes(`${document.getElementById('dm-passphrase').value}:${item.device_id}`);
        wrapped_keys.push({
          recipient_user_id: item.user_id,
          recipient_device_id: item.device_id,
          wrapped_key: bytesToBase64(digest),
        });
      }
      await request('POST', '/v1/dm/messages', {
        user_id: uid,
        dm_id: dmId,
        ciphertext: document.getElementById('dm-ciphertext').value,
        nonce: document.getElementById('dm-nonce').value,
        aad: document.getElementById('dm-aad').value,
        key_ref: document.getElementById('dm-key-ref').value,
        wrapped_keys,
      });
    }

    async function listDmMessages() {
      return request('GET', `/v1/dm/messages?user_id=${encodeURIComponent(currentUserId())}&dm_id=${encodeURIComponent(selectedDmId())}`);
    }

    async function listAndDecryptDmMessages() {
      const resp = await listDmMessages();
      const lines = [];
      for (const msg of (resp.messages || [])) {
        try {
          const plain = await decryptDmEnvelope(msg);
          lines.push(`[${msg.sender_user_id}] ${plain}`);
        } catch (err) {
          lines.push(`[${msg.sender_user_id}] <decryption failed>`);
        }
      }
      document.getElementById('dm-decrypted-output').textContent = lines.join('\\n') || 'No decrypted messages yet.';
    }

    renderProfiles();
    setLoginState(false);
  </script>
</body>
</html>
"""

    @staticmethod
    def _json_response(start_response: Callable[..., Any], status: str, body: dict[str, Any]) -> list[bytes]:
        payload = json.dumps(body).encode()
        start_response(status, [("Content-Type", "application/json"), ("Content-Length", str(len(payload)))])
        return [payload]

    @staticmethod
    def _derive_login_username_from_email(email: str) -> str:
        local = (email or "").split("@")[0].strip().lower()
        normalized = re.sub(r"[^a-z0-9_]", "_", local)
        normalized = re.sub(r"_+", "_", normalized).strip("_")
        if len(normalized) < 3:
            normalized = f"user_{secrets.token_hex(3)}"
        return normalized[:32]

    @staticmethod
    def _derive_display_username_from_email(email: str) -> str:
        local = (email or "").split("@")[0].strip()
        sanitized = re.sub(r"[^A-Za-z0-9 _.-]", " ", local)
        sanitized = re.sub(r"\s+", " ", sanitized).strip()
        return (sanitized or "User")[:32]

    @staticmethod
    def _read_json(environ: dict[str, Any]) -> dict[str, Any]:
        length = int(environ.get("CONTENT_LENGTH") or "0")
        raw = environ["wsgi.input"].read(length) if length else b"{}"
        return json.loads(raw.decode() or "{}")

    @classmethod
    def _html_response(cls, start_response: Callable[..., Any]) -> list[bytes]:
        payload = cls.LOGIN_UI_HTML.encode()
        start_response("200 OK", [("Content-Type", "text/html; charset=utf-8"), ("Content-Length", str(len(payload)))])
        return [payload]

    def __call__(self, environ: dict[str, Any], start_response: Callable[..., Any]) -> list[bytes]:
        method = environ.get("REQUEST_METHOD", "GET")
        path = environ.get("PATH_INFO", "")

        try:
            if method == "GET" and path == "/":
                return self._html_response(start_response)

            if method == "POST" and path == "/v1/auth/register/password":
                body = self._read_json(environ)
                email = body["email"]
                login_username = body.get("login_username") or self._derive_login_username_from_email(email)
                display_username = body.get("display_username") or self._derive_display_username_from_email(email)
                user_id = self.service.register_password(email, body["password"], login_username, display_username)
                return self._json_response(
                    start_response, "201 Created", {"user_id": user_id, "status": "registered"}
                )

            if method == "POST" and path == "/v1/auth/verify-email":
                body = self._read_json(environ)
                self.service.verify_email(body["user_id"])
                return self._json_response(start_response, "200 OK", {"status": "verified"})

            if method == "POST" and path == "/v1/auth/login/password":
                body = self._read_json(environ)
                login_mode = body.get("login_mode")
                login_identifier = body.get("login_identifier")

                if "login_username" in body:
                    login_identifier = body["login_username"]
                    login_mode = login_mode or "login_username"
                elif "email" in body:
                    login_identifier = body["email"]
                    login_mode = login_mode or "email"

                if login_identifier is None:
                    raise ValueError("login identifier required")

                device = body.get("device")
                if device:
                    result = self.service.login_with_device(
                        login_identifier=login_identifier,
                        password=body["password"],
                        device_fingerprint=device.get("fingerprint", ""),
                        registration_payload=device.get("registration"),
                        login_mode=login_mode,
                    )
                else:
                    result = self.service.login_password(
                        login_identifier,
                        body["password"],
                        body.get("device_id"),
                        login_mode=login_mode,
                    )
                return self._json_response(start_response, "200 OK", result)

            if method == "POST" and path == "/v1/auth/token/refresh":
                body = self._read_json(environ)
                result = self.service.refresh_session(body["refresh_token"])
                return self._json_response(start_response, "200 OK", result)

            if method == "GET" and path == "/v1/account/profile":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                profile = self.service.get_profile(user_id)
                return self._json_response(start_response, "200 OK", profile)

            if method == "GET" and path == "/v1/account/profile-with-identity":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                profile = self.service.get_account_profile_with_identity(user_id)
                return self._json_response(start_response, "200 OK", profile)

            if method == "GET" and path == "/v1/account/identity-key":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                identity = self.service.get_account_identity_key(user_id)
                return self._json_response(start_response, "200 OK", identity)

            if method == "POST" and path == "/v1/account/identity-key":
                body = self._read_json(environ)
                identity = self.service.set_account_identity_key(body["user_id"], body["account_identity_public_key"])
                return self._json_response(start_response, "200 OK", identity)

            if method == "POST" and path == "/v1/account/profile/display-username":
                body = self._read_json(environ)
                self.service.update_display_username(body["user_id"], body["new_display_username"])
                return self._json_response(start_response, "200 OK", {"status": "updated"})

            if method == "POST" and path == "/v1/devices/enroll":
                body = self._read_json(environ)
                result = self.service.enroll_device(
                    body["user_id"],
                    body["display_name"],
                    body["platform"],
                    body["app_version"],
                    body["device_public_key"],
                    body["payload_nonce"],
                    body["signature"],
                    body.get("account_identity_key_version"),
                    body.get("device_fingerprint"),
                )
                return self._json_response(start_response, "200 OK", result)

            if method == "GET" and path == "/v1/devices":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                current = (query.get("current_device_id") or [None])[0]
                return self._json_response(start_response, "200 OK", {"devices": self.service.list_devices(user_id, current)})

            if method == "POST" and path == "/v1/devices/rename":
                body = self._read_json(environ)
                renamed = self.service.rename_device(body["user_id"], body["device_id"], body["new_display_name"])
                return self._json_response(start_response, "200 OK", renamed)

            if method == "POST" and path == "/v1/devices/lost":
                body = self._read_json(environ)
                self.service.mark_device_lost(body["user_id"], body["device_id"], body.get("revoke_all_sessions", False))
                return self._json_response(start_response, "200 OK", {"status": "revoked"})

            if method == "POST" and path == "/v1/servers":
                body = self._read_json(environ)
                created = self.service.create_server(body["user_id"], body["name"])
                return self._json_response(start_response, "201 Created", created)

            if method == "POST" and path == "/v1/servers/join":
                body = self._read_json(environ)
                self.service.join_server(body["user_id"], body["server_id"])
                return self._json_response(start_response, "200 OK", {"status": "joined"})

            if method == "GET" and path == "/v1/servers":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                return self._json_response(start_response, "200 OK", {"servers": self.service.list_user_servers(user_id)})

            if method == "POST" and path == "/v1/channels":
                body = self._read_json(environ)
                created = self.service.create_channel(body["user_id"], body["server_id"], body["name"])
                return self._json_response(start_response, "201 Created", created)

            if method == "GET" and path == "/v1/channels":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                server_id = (query.get("server_id") or [""])[0]
                return self._json_response(
                    start_response, "200 OK", {"channels": self.service.list_server_channels(user_id, server_id)}
                )

            if method == "POST" and path == "/v1/messages":
                body = self._read_json(environ)
                msg = self.service.send_channel_message(body["user_id"], body["channel_id"], body["content"])
                return self._json_response(start_response, "201 Created", msg)

            if method == "GET" and path == "/v1/messages":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                channel_id = (query.get("channel_id") or [""])[0]
                limit = int((query.get("limit") or ["50"])[0])
                return self._json_response(
                    start_response,
                    "200 OK",
                    {"messages": self.service.list_channel_messages(user_id, channel_id, limit=limit)},
                )

            if method == "POST" and path == "/v1/dm/conversations":
                body = self._read_json(environ)
                convo = self.service.create_dm_conversation(body["user_id"], body["peer_user_id"])
                return self._json_response(start_response, "201 Created", convo)

            if method == "GET" and path == "/v1/dm/conversations":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                return self._json_response(start_response, "200 OK", {"conversations": self.service.list_dm_conversations(user_id)})

            if method == "GET" and path == "/v1/dm/recipient-device-keys":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                dm_id = (query.get("dm_id") or [""])[0]
                keys = self.service.list_dm_recipient_device_keys(user_id, dm_id)
                return self._json_response(start_response, "200 OK", {"recipient_device_keys": keys})

            if method == "POST" and path == "/v1/dm/messages":
                body = self._read_json(environ)
                if "content" in body:
                    raise ValueError("plaintext content is not allowed for DM messages")
                dm_msg = self.service.send_dm_message(
                    user_id=body["user_id"],
                    dm_id=body["dm_id"],
                    ciphertext=body["ciphertext"],
                    nonce=body["nonce"],
                    aad=body.get("aad"),
                    key_ref=body.get("key_ref"),
                    wrapped_keys=body.get("wrapped_keys"),
                )
                return self._json_response(start_response, "201 Created", dm_msg)

            if method == "GET" and path == "/v1/dm/messages":
                query = parse_qs(environ.get("QUERY_STRING", ""))
                user_id = (query.get("user_id") or [""])[0]
                dm_id = (query.get("dm_id") or [""])[0]
                limit = int((query.get("limit") or ["50"])[0])
                return self._json_response(
                    start_response,
                    "200 OK",
                    {"messages": self.service.list_dm_messages(user_id, dm_id, limit=limit)},
                )

            return self._json_response(
                start_response,
                "404 Not Found",
                {"error": {"code": "NOT_FOUND", "message": "endpoint not found", "retryable": False}},
            )
        except (ValueError, KeyError) as exc:
            return self._json_response(
                start_response,
                "400 Bad Request",
                {
                    "error": {
                        "code": "BAD_REQUEST",
                        "message": str(exc),
                        "retryable": False,
                    }
                },
            )
