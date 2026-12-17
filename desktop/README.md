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

## Notifications

By default the app draws its own notification popups in the bottom-right
corner of the primary screen (a small always-on-top window that never takes focus)
and plays its own sound, instead of using the operating system's toasts —
Windows mutes those during fullscreen games. Click a popup to open that
chat. Settings → Notifications switches back to system notifications and
sets the sound volume. A game running in exclusive fullscreen still covers
every other window, popups included; the sound is what gets through there.

On a Wayland session (the default on KDE Plasma) apps cannot position their
own windows, so the popup lands wherever the compositor puts it — often
under the mouse pointer. Use system notifications there.

## Microphone volume and auto gain

Auto gain evens out your voice. In the desktop app it does that inside
Venpoint only: it is not allowed to move the computer's own microphone
volume, which it otherwise turns down on loud moments (game audio, a stream
starting) and doesn't always restore, leaving people very quiet in calls.
Settings → Audio & calls → Auto gain → "Let auto gain change my computer's
microphone volume" allows it again; the change applies after a restart.

## Tray (closing keeps it running)

Closing the window hides Venpoint to the system tray: messages keep syncing
and popups, sounds and calls carry on. Click the tray icon (or its menu's
Open Venpoint) to bring it back, and use Quit Venpoint in that menu to exit.
The icon shows a red dot while there are unread messages. Launching Venpoint
again also brings the running copy back; only one copy runs per profile.

Settings → Account → "Closing the window keeps Venpoint running in the tray"
switches this off. Stock GNOME shows no tray icons without an extension, so
there it is off unless switched on.

## Updating (Settings → Account → Check for updates)

The repo is private, so the app asks the Venpoint server, not GitHub. To
publish a build, copy the installers onto the server:

```bash
sudo mkdir -p /var/lib/venpoint/downloads
scp Venpoint.Setup.0.1.12.exe Venpoint-0.1.12.AppImage you@server:/tmp/
sudo mv /tmp/Venpoint* /var/lib/venpoint/downloads/
```

Keep the file names as built — the version is read from them. The button
then offers the newest one for the user's system and downloads it from the
server. No restart is needed. If you would rather host the files elsewhere
(a Drive link, say), set both of these in `/etc/venpoint/venpoint.env` and
restart the service; the button then links there:

```
DESKTOP_LATEST_VERSION=0.1.12
DESKTOP_DOWNLOAD_URL=https://example.com/your-link
```

## Push to talk

Settings → Audio → **Push to talk**: pick a key (or a mouse side button)
and the mic stays closed until you hold it. In the desktop app the key is
watched **globally** (a keyboard/mouse hook in the shell), so it works from
inside a game; browsers only see the key while the Venpoint tab is focused.
Wayland compositors don't expose global input to the hook, so there it is
in-window only too. The Mute button becomes a hard mute the key can't open.

## Share audio: everything, one window, or chosen apps

The share picker opens immediately (sources fill in as the OS lists them)
and has a **Share audio** row:

- **Everything on this computer** — all playback except Venpoint itself.
- **Only the window I pick** — sound from the app that owns the window
  (its launcher and helper processes included). Windows, and X11 on Linux;
  Wayland hides window ownership, so the option is absent there.
- **Only this app / Only these apps** — pick from the apps currently
  playing sound. Windows captures one app's process tree per share
  (process loopback, the Discord approach); Linux can route any set.
- **No audio** — picture only.

Your last choice is remembered. If the chosen app's sound cannot be
isolated (window ownership unknown, native capture unavailable) the share
falls back to everything and the share label says so.

## Linux: system audio capture and your routing

To let friends hear your game while you stream, the Linux app builds a
capture sink **only while a share is running**, restoring everything when
the share ends. With **Everything** chosen the capture sink becomes the
default output for the share's duration; streams you routed to a specific
device stay where they are — only what was on the old default moves. With
**Only these apps** the real device stays the default and just the chosen
apps' streams are moved (re-checked every couple of seconds, so a game
that opens a new stream mid-share is picked up). If you use a mixer
interface with per-app channels and want your routing left alone entirely,
turn off Settings → Audio → **Capture system audio for streams**.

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
