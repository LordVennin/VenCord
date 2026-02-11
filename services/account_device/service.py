from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import re
import secrets
from typing import Dict, List, Literal, Optional


TrustState = Literal["active", "pending_verification", "revoked", "lost", "compromised"]
TokenState = Literal["active", "rotated", "revoked", "expired"]


EMAIL_REGEX = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@dataclass
class DeviceRecord:
    device_id: str
    user_id: str
    display_name: str
    platform: str
    app_version: str
    device_public_key: str
    trust_state: TrustState = "active"
    key_state: str = "current"
    created_at: datetime = field(default_factory=_utc_now)
    last_seen_at: datetime = field(default_factory=_utc_now)


@dataclass
class Account:
    user_id: str
    email: str
    password_hash: str
    password_salt: str
    email_verified: bool = False


@dataclass
class Session:
    session_id: str
    user_id: str
    device_id: str
    revoked: bool = False


@dataclass
class RefreshToken:
    token: str
    token_id: str
    session_id: str
    user_id: str
    device_id: str
    expires_at: datetime
    state: TokenState = "active"


class DevelopmentSignatureVerifier:
    """
    Development-only verifier used for local protocol wiring.

    Expected signature format: sha256(f"{public_key}:{payload_nonce}").
    Replace this with Ed25519/WebAuthn verification in production.
    """

    @staticmethod
    def verify(public_key: str, payload_nonce: str, signature: str) -> bool:
        digest = hashlib.sha256(f"{public_key}:{payload_nonce}".encode()).hexdigest()
        return hmac.compare_digest(digest, signature)


class AccountDeviceService:
    def __init__(
        self,
        access_ttl_minutes: int = 10,
        refresh_ttl_days: int = 30,
    ) -> None:
        self.access_ttl = timedelta(minutes=access_ttl_minutes)
        self.refresh_ttl = timedelta(days=refresh_ttl_days)

        self.accounts_by_email: Dict[str, Account] = {}
        self.accounts_by_id: Dict[str, Account] = {}
        self.sessions: Dict[str, Session] = {}
        self.refresh_tokens: Dict[str, RefreshToken] = {}
        self.devices: Dict[str, DeviceRecord] = {}

    @staticmethod
    def _hash_password(password: str, salt: str) -> str:
        return hashlib.scrypt(password.encode(), salt=salt.encode(), n=2**14, r=8, p=1).hex()

    def register_password(self, email: str, password: str) -> str:
        if not EMAIL_REGEX.match(email):
            raise ValueError("invalid email")
        if len(password) < 12:
            raise ValueError("password too short")
        if email in self.accounts_by_email:
            raise ValueError("account exists")

        user_id = f"usr_{secrets.token_hex(6)}"
        salt = secrets.token_hex(16)
        account = Account(
            user_id=user_id,
            email=email,
            password_hash=self._hash_password(password, salt),
            password_salt=salt,
            email_verified=False,
        )
        self.accounts_by_email[email] = account
        self.accounts_by_id[user_id] = account
        return user_id

    def verify_email(self, user_id: str) -> None:
        self.accounts_by_id[user_id].email_verified = True

    def login_password(self, email: str, password: str, device_id: Optional[str] = None) -> dict:
        account = self.accounts_by_email.get(email)
        if not account:
            raise ValueError("invalid credentials")
        if not account.email_verified:
            raise ValueError("email not verified")
        if account.password_hash != self._hash_password(password, account.password_salt):
            raise ValueError("invalid credentials")

        if not device_id:
            device_id = f"dev_{secrets.token_hex(6)}"

        session = Session(
            session_id=f"sess_{secrets.token_hex(8)}",
            user_id=account.user_id,
            device_id=device_id,
        )
        self.sessions[session.session_id] = session

        access_token = self._mint_access_token(session)
        refresh = self._mint_refresh_token(session)
        return {
            "user_id": account.user_id,
            "session_id": session.session_id,
            "device_id": session.device_id,
            "access_token": access_token,
            "refresh_token": refresh.token,
        }

    def _mint_access_token(self, session: Session) -> dict:
        return {
            "token": f"atk_{secrets.token_urlsafe(24)}",
            "sub": session.user_id,
            "sid": session.session_id,
            "did": session.device_id,
            "exp": (_utc_now() + self.access_ttl).isoformat(),
        }

    def _mint_refresh_token(self, session: Session) -> RefreshToken:
        refresh = RefreshToken(
            token=f"rtk_{secrets.token_urlsafe(32)}",
            token_id=f"rti_{secrets.token_hex(8)}",
            session_id=session.session_id,
            user_id=session.user_id,
            device_id=session.device_id,
            expires_at=_utc_now() + self.refresh_ttl,
        )
        self.refresh_tokens[refresh.token] = refresh
        return refresh

    def refresh_session(self, refresh_token: str) -> dict:
        refresh = self.refresh_tokens.get(refresh_token)
        if not refresh:
            raise ValueError("invalid refresh token")

        if refresh.state == "rotated":
            self.revoke_all_sessions_for_user(refresh.user_id)
            raise ValueError("refresh token reuse detected")

        if refresh.state != "active" or refresh.expires_at <= _utc_now():
            refresh.state = "expired" if refresh.expires_at <= _utc_now() else refresh.state
            raise ValueError("refresh token not active")

        session = self.sessions.get(refresh.session_id)
        if not session or session.revoked:
            raise ValueError("session revoked")

        refresh.state = "rotated"
        new_refresh = self._mint_refresh_token(session)
        access = self._mint_access_token(session)

        return {
            "access_token": access,
            "refresh_token": new_refresh.token,
            "previous_refresh_state": refresh.state,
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
    ) -> DeviceRecord:
        if user_id not in self.accounts_by_id:
            raise ValueError("unknown user")

        if not DevelopmentSignatureVerifier.verify(device_public_key, payload_nonce, signature):
            raise ValueError("invalid device registration signature")

        device = DeviceRecord(
            device_id=f"dev_{secrets.token_hex(6)}",
            user_id=user_id,
            display_name=display_name,
            platform=platform,
            app_version=app_version,
            device_public_key=device_public_key,
        )
        self.devices[device.device_id] = device
        return device

    def list_devices(self, user_id: str, current_device_id: Optional[str] = None) -> List[dict]:
        items = []
        for device in self.devices.values():
            if device.user_id != user_id:
                continue
            items.append(
                {
                    "device_id": device.device_id,
                    "display_name": device.display_name,
                    "platform": device.platform,
                    "created_at": device.created_at.isoformat(),
                    "last_seen_at": device.last_seen_at.isoformat(),
                    "trust_state": device.trust_state,
                    "key_state": device.key_state,
                    "is_current_device": device.device_id == current_device_id,
                }
            )
        return sorted(items, key=lambda d: d["created_at"])

    def mark_device_lost(self, user_id: str, device_id: str, revoke_all_sessions: bool = False) -> None:
        device = self.devices.get(device_id)
        if not device or device.user_id != user_id:
            raise ValueError("device not found")

        device.trust_state = "lost"
        device.key_state = "revoked"
        for session in self.sessions.values():
            if session.device_id == device_id:
                session.revoked = True
        for token in self.refresh_tokens.values():
            if token.device_id == device_id and token.state == "active":
                token.state = "revoked"

        if revoke_all_sessions:
            self.revoke_all_sessions_for_user(user_id)

    def revoke_all_sessions_for_user(self, user_id: str) -> None:
        for session in self.sessions.values():
            if session.user_id == user_id:
                session.revoked = True
        for token in self.refresh_tokens.values():
            if token.user_id == user_id and token.state == "active":
                token.state = "revoked"
