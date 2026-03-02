# Route guard regression script (`/app` auth-first)

This deterministic manual script validates `/app` route-guard behavior after auth-first ordering changes.

## Preconditions

- Web app running locally (for example from repo root):
  - `npm --workspace apps/web run dev`
- API running and reachable by the web app.
- Use a fresh browser profile/incognito for each scenario to avoid stale state.

## Scenario 1: anonymous open `/app` => redirected to `/login`

1. Clear client state in DevTools console:
   - `localStorage.clear(); sessionStorage.clear();`
2. Open `http://localhost:5173/app` directly.
3. Expect final URL/path to be `/login`.

## Scenario 2: logged-in with no registered device => redirected to `/device-setup`

1. Sign in from `/login` with valid credentials.
2. Ensure no device binding is present (DevTools console):
   - `localStorage.removeItem('auth_app_device_binding_v1');`
   - `sessionStorage.removeItem('auth_app_device_binding_v1');`
3. Navigate to `/app` directly (address bar) or via `history.pushState({}, '', '/app'); window.dispatchEvent(new PopStateEvent('popstate'));`.
4. Expect final URL/path to be `/device-setup`.

## Scenario 3: logged-in with registered device => remains on `/app`

1. Sign in and complete device setup so this browser is a known device.
2. Navigate to `http://localhost:5173/app` directly (or reload on `/app`).
3. Expect final URL/path remains `/app`.

## Coverage notes

Run all scenarios against:

- direct URL entry (`/app` in address bar),
- full page reload while on `/app`,
- in-app transition to `/app` (via `navigate('/app')` flow).

Expected behavior is identical in all three navigation paths.
