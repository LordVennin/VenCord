# Venpoint Desktop

A thin Electron shell around the hosted web app (`https://venpoint.fyi`).
Same server, same account — install it and log in. It exists mainly for
**screen sharing with system audio**, which browsers can't do everywhere:

| Platform | Share audio in a browser | In this app |
|---|---|---|
| Windows | Chrome/Edge only, checkbox required | ✅ automatic (OS loopback) |
| Linux | never | ✅ automatic (PipeWire/Pulse monitor) |
| any + Firefox/LibreWolf | never | ✅ |

## Develop

```bash
cd desktop
npm install
npm start                              # loads venpoint.fyi
VENPOINT_URL=http://127.0.0.1:3000 npm start   # against a local dev stack
```

## Screen capture glitches (wallpaper bleed-through)?

X11 screen capture under a compositor glitches on some setups (Discord's
does too). Try the PipeWire capturer instead — the system portal dialog
replaces the in-app picker:

```bash
VENPOINT_PIPEWIRE=1 npm start
```

If it works better for you, keep using it; it needs
`xdg-desktop-portal` (present on any modern Mint/Ubuntu).

## Get installers (the easy way)

Push a tag like `desktop-v0.1.1` (or run the **desktop-release** workflow
from the Actions tab) and GitHub builds the Windows installer and Linux
AppImage/deb on its own runners, attached to a Release. Hand testers the
Release link — no more one-off builds drifting out of date.

## Build installers locally

```bash
npm run dist:linux   # AppImage + .deb into desktop/dist/
npm run dist:win     # NSIS installer (run on Windows, or CI with wine)
```

This package is deliberately **not** part of the npm workspace: Electron's
install downloads a large binary, and the server/CI builds should not pay
for it.
