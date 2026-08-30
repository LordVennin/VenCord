// Venpoint desktop shell: a thin Electron wrapper around the hosted web app.
// It exists for the one thing browsers can't do everywhere — capturing
// system audio with a screen share — plus native niceties (own window,
// dock/taskbar identity, OS notifications).
//
// Security posture: the renderer is the remote site with no Node access
// (contextIsolation on, nodeIntegration off, sandboxed). The preload exposes
// exactly one read-only marker object. Navigation is pinned to the app
// origin; everything else opens in the system browser.
const { app, BrowserWindow, desktopCapturer, ipcMain, session, shell } = require("electron");
const { execFile } = require("node:child_process");
const path = require("node:path");
const { promisify } = require("node:util");

const run = promisify(execFile);

const APP_URL = process.env.VENPOINT_URL ?? "https://venpoint.fyi";
const APP_ORIGIN = new URL(APP_URL).origin;

let mainWindow = null;

// ---------------------------------------------------------------------------
// Linux system audio. Chromium deliberately hides PulseAudio/PipeWire
// "monitor" sources from pages, so the renderer can never capture system
// audio directly — but the main process can ask the sound server to remap
// the default output's monitor into an ordinary source, which Chromium then
// lists like any microphone. Works on PulseAudio and PipeWire (pipewire-
// pulse speaks pactl). Best-effort: no sound server just means shares stay
// video-only, and the web app's hint explains it.
// ---------------------------------------------------------------------------
const SYSTEM_AUDIO_SOURCE = "venpoint_system_audio";
let systemAudioModuleId = null;
// Last outcome, served to the renderer so the share hint can say what
// actually went wrong instead of guessing.
let systemAudioStatus = { state: "pending", detail: "not attempted yet" };

async function defaultSinkName() {
  try {
    const name = (await run("pactl", ["get-default-sink"])).stdout.trim();

    if (name) {
      return name;
    }
  } catch {
    // older PulseAudio (< 15) has no get-default-sink — fall through
  }

  const info = (await run("pactl", ["info"])).stdout;
  const match = /^Default Sink:\s*(.+)$/m.exec(info);

  if (!match) {
    throw new Error("pactl reported no default sink");
  }

  return match[1].trim();
}

async function ensureSystemAudioSource() {
  if (process.platform !== "linux") {
    return;
  }

  try {
    const { stdout } = await run("pactl", ["list", "short", "modules"]);

    if (stdout.includes(`source_name=${SYSTEM_AUDIO_SOURCE}`)) {
      systemAudioStatus = { state: "ok", detail: "source present" };
      return; // left over from a previous run (crash) — reuse it
    }

    // Resolve the default sink to its literal name: token forms like
    // @DEFAULT_SINK@.monitor are not valid module arguments.
    const sink = await defaultSinkName();
    const load = await run("pactl", [
      "load-module",
      "module-remap-source",
      `master=${sink}.monitor`,
      `source_name=${SYSTEM_AUDIO_SOURCE}`,
      "source_properties=device.description=Venpoint-System-Audio",
    ]);
    systemAudioModuleId = load.stdout.trim();
    systemAudioStatus = { state: "ok", detail: `capturing monitor of '${sink}'` };
  } catch (error) {
    const raw = (error.stderr || error.message || String(error)).trim();
    const detail = raw.replace(/\s+/g, " ").slice(0, 200);
    systemAudioStatus = { state: "failed", detail };
    console.warn("System-audio source unavailable:", detail);
  }
}

function removeSystemAudioSource() {
  if (systemAudioModuleId) {
    const moduleId = systemAudioModuleId;
    systemAudioModuleId = null;
    // Fire and forget on quit; a leak is reused (not duplicated) next start.
    execFile("pactl", ["unload-module", moduleId], () => {});
  }
}

ipcMain.handle("system-audio:status", () => ({ ...systemAudioStatus, appVersion: app.getVersion() }));

// ---------------------------------------------------------------------------
// Screen-share source picker. Electron has no built-in picker UI, so a small
// modal lists screens and windows with thumbnails. Resolves to a source id,
// or null if the user closes it.
// ---------------------------------------------------------------------------
// Pull model: the picker's own script asks for the source list when it is
// ready (ipc invoke), so there is no send-vs-load ordering to get wrong.
let pickerSources = [];
let pickerResolve = null;

ipcMain.handle("share-picker:get-sources", () => pickerSources);
ipcMain.on("share-picker:choose", (_event, sourceId) => {
  pickerResolve?.(sourceId ?? null);
});

function pickShareSource(sources) {
  return new Promise((resolve) => {
    pickerSources = sources.map((source) => ({
      id: source.id,
      name: source.name,
      kind: source.id.startsWith("screen:") ? "screen" : "window",
      thumbnail: source.thumbnail.toDataURL(),
    }));

    const picker = new BrowserWindow({
      width: 640,
      height: 480,
      parent: mainWindow ?? undefined,
      modal: true,
      autoHideMenuBar: true,
      title: "Share your screen",
      webPreferences: {
        preload: path.join(__dirname, "picker", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    let settled = false;

    pickerResolve = (value) => {
      if (!settled) {
        settled = true;
        pickerResolve = null;
        resolve(value);
      }

      if (!picker.isDestroyed()) {
        picker.close();
      }
    };

    picker.on("closed", () => {
      if (!settled) {
        settled = true;
        pickerResolve = null;
        resolve(null);
      }
    });

    void picker.loadFile(path.join(__dirname, "picker", "picker.html"));
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 420,
    minHeight: 520,
    autoHideMenuBar: true,
    backgroundColor: "#1e1f22",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Stay on the app origin; anything else (linkified URLs, OAuth pages one
  // day) belongs in the real browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(APP_ORIGIN)) {
      void shell.openExternal(url);
      return { action: "deny" };
    }

    return { action: "allow" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(APP_ORIGIN)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  void mainWindow.loadURL(APP_URL);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  void ensureSystemAudioSource();

  // Media/notification permissions: the app origin gets them, nobody else.
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowed = ["media", "notifications", "display-capture", "fullscreen", "clipboard-sanitized-write"];
    callback(webContents.getURL().startsWith(APP_ORIGIN) && allowed.includes(permission));
  });

  // getDisplayMedia lands here: our picker chooses the surface, and where
  // the OS supports it Electron attaches loopback system audio — the whole
  // reason this shell exists. ('loopback' is Windows-only today; other
  // platforms fall back to video-only and the web app compensates.)
  // The OS capturer can transiently report nothing (display-server hiccups,
  // right after login); a few short retries turn that into a non-event.
  const getShareSources = async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const sources = await desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: { width: 320, height: 180 },
      });

      if (sources.length > 0) {
        return sources;
      }

      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    return [];
  };

  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      // Re-check the system-audio source per share: the sound server may not
      // have been ready at app launch, and a leaked-but-valid source is
      // simply reused. Cheap (two pactl calls) and fixes itself over time.
      await ensureSystemAudioSource();
      const sources = await getShareSources();
      const chosenId = await pickShareSource(sources);
      const source = sources.find((candidate) => candidate.id === chosenId);

      if (!source) {
        callback(null);
        return;
      }

      const streams = { video: source };

      if (process.platform === "win32") {
        streams.audio = "loopback";
      }

      callback(streams);
    } catch (error) {
      console.error("Display media request failed:", error);
      callback(null);
    }
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("will-quit", removeSystemAudioSource);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
