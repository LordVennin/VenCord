import hashlib
import unittest

from services.account_device.service import AccountDeviceService


class AccountDeviceServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.service = AccountDeviceService()
        self.user_id = self.service.register_password("user@example.com", "VeryStrongPass123!")
        self.service.verify_email(self.user_id)

    def _valid_signature(self, public_key: str, nonce: str) -> str:
        return hashlib.sha256(f"{public_key}:{nonce}".encode()).hexdigest()

    def test_login_and_refresh_rotation(self) -> None:
        session = self.service.login_password("user@example.com", "VeryStrongPass123!")
        rotated = self.service.refresh_session(session["refresh_token"])

        self.assertIn("access_token", rotated)
        self.assertEqual(rotated["previous_refresh_state"], "rotated")

    def test_refresh_reuse_revokes_sessions(self) -> None:
        session = self.service.login_password("user@example.com", "VeryStrongPass123!")
        old_refresh = session["refresh_token"]
        self.service.refresh_session(old_refresh)

        with self.assertRaises(ValueError):
            self.service.refresh_session(old_refresh)

        revoked = [s.revoked for s in self.service.sessions.values()]
        self.assertTrue(all(revoked))

    def test_device_enrollment_and_listing(self) -> None:
        pub = "device-public-key-1"
        nonce = "nonce-1"
        signature = self._valid_signature(pub, nonce)
        device = self.service.enroll_device(
            user_id=self.user_id,
            display_name="MacBook",
            platform="macos",
            app_version="0.1.0",
            device_public_key=pub,
            payload_nonce=nonce,
            signature=signature,
        )

        devices = self.service.list_devices(self.user_id, current_device_id=device.device_id)
        self.assertEqual(len(devices), 1)
        self.assertTrue(devices[0]["is_current_device"])

    def test_mark_device_lost_revokes_device_sessions(self) -> None:
        device_session = self.service.login_password(
            "user@example.com", "VeryStrongPass123!", device_id="dev_lost"
        )
        self.service.enroll_device(
            user_id=self.user_id,
            display_name="Lost phone",
            platform="ios",
            app_version="0.1.0",
            device_public_key="pub-lost",
            payload_nonce="nonce-lost",
            signature=self._valid_signature("pub-lost", "nonce-lost"),
        )

        # Align enrolled record with active session for targeted revoke test.
        enrolled_device_id = next(iter(self.service.devices.keys()))
        self.service.sessions[device_session["session_id"]].device_id = enrolled_device_id

        self.service.mark_device_lost(self.user_id, enrolled_device_id)
        self.assertTrue(self.service.sessions[device_session["session_id"]].revoked)


if __name__ == "__main__":
    unittest.main()
