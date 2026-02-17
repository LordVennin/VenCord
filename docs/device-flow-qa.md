# Device Flow QA Checklist

Use this checklist before every auth/device-related change to catch regressions.

## Checklist

- [ ] **Machine A first login**
  - Login succeeds.
  - User is prompted for a device name.
  - A new device is created and a `deviceId` is issued.

- [ ] **Machine B login (same account)**
  - Login succeeds.
  - User is prompted again for a device name.
  - A second, distinct device is created (different `deviceId` from Machine A).

- [ ] **Machine A re-login**
  - Login succeeds.
  - No setup/device-name prompt is shown.
  - The original Machine A `deviceId` is reused.

- [ ] **`/devices/mine` verification**
  - Response lists both devices.
  - Device names match what was entered during setup.
  - `lastSeen`/last-seen timestamps are present and accurate/recent.

- [ ] **Device-scoped endpoint validation**
  - Request with missing `x-device-id` returns the expected error code.
  - Request with invalid/wrong `x-device-id` returns the expected error code.
