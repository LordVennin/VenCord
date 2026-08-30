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

// Experimental, opt-in: capture screens through the PipeWire portal instead
// of the X11 capturer. On compositors where X11 capture glitches (wallpaper
// bleed-through), this is the modern fix; the system portal dialog replaces
// our picker. Enable with VENPOINT_PIPEWIRE=1.
const USE_PIPEWIRE_CAPTURE = process.platform === "linux" && process.env.VENPOINT_PIPEWIRE === "1";

if (USE_PIPEWIRE_CAPTURE) {
  app.commandLine.appendSwitch("enable-features", "WebRTCPipeWireCapturer");
}
const APP_ORIGIN = new URL(APP_URL).origin;

let mainWindow = null;

// Echo-free capture architecture. Capturing the real output monitor sends
// the CALL itself back to everyone (they hear themselves). Instead:
//
//   apps (movie, browser, ...) --> venpoint_apps (null sink, made default)
//        |-- module-loopback --> real sink        (sharer still hears apps)
//        '-- monitor --> venpoint_system_audio    (what the share captures)
//   call audio --> real sink DIRECTLY             (renderer routes output)
//
// So the captured mix contains every app EXCEPT the call. Everything is
// restored on quit: default sink back, modules unloaded (PulseAudio then
// rescues app streams onto the restored default automatically).
const SYSTEM_AUDIO_SOURCE = "venpoint_system_audio";
const APPS_SINK = "venpoint_apps";
let audioModuleIds = [];
let originalDefaultSink = null;
let systemAudioStatus = { state: "pending", detail: "not attempted yet" };

async function pactlOut(args) {
  return (await run("pactl", args)).stdout;
}

async function defaultSinkName() {
  try {
    const name = (await pactlOut(["get-default-sink"])).trim();

    if (name) {
      return name;
    }
  } catch {
    // older PulseAudio (< 15) has no get-default-sink — fall through
  }

  const info = await pactlOut(["info"]);
  const match = /^Default Sink:\s*(.+)$/m.exec(info);

  if (!match) {
    throw new Error("pactl reported no default sink");
  }

  return match[1].trim();
}

async function sinkDescription(sinkName) {
  const listing = await pactlOut(["list", "sinks"]);
  const block = listing.split(/^Sink #/m).find((chunk) => chunk.includes(`Name: ${sinkName}`));
  const match = block && /Description:\s*(.+)/.exec(block);
  return match ? match[1].trim() : sinkName;
}

// Streams already playing keep their sink when the default changes; move
// them into the capture sink so a movie started before the call is heard.
// The loopback's own stream and this app's audio must stay put.
// Chromium plays audio from a child utility process, so "is this stream
// ours?" must consider the whole process tree, not just the main pid.
function ourPids() {
  const fs = require("node:fs");
  const byParent = new Map();

  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }

    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const list = byParent.get(ppid) ?? [];
      list.push(Number(entry));
      byParent.set(ppid, list);
    } catch {
      // process vanished mid-walk
    }
  }

  const mine = new Set([process.pid]);
  const queue = [process.pid];

  while (queue.length > 0) {
    for (const child of byParent.get(queue.shift()) ?? []) {
      if (!mine.has(child)) {
        mine.add(child);
        queue.push(child);
      }
    }
  }

  return mine;
}

async function moveForeignStreamsTo(sink) {
  const mine = ourPids();
  const listing = await pactlOut(["list", "sink-inputs"]);

  for (const block of listing.split(/^Sink Input #/m).slice(1)) {
    const index = /^(\d+)/.exec(block)?.[1];
    const isLoopback = /module-loopback/.test(block);
    const pid = /application\.process\.id = "(\d+)"/.exec(block)?.[1];
    const ours = pid !== undefined && mine.has(Number(pid));

    if (index && !isLoopback && !ours) {
      await run("pactl", ["move-sink-input", index, sink]).catch(() => {});
    }
  }
}

async function ensureSystemAudioSource() {
  if (process.platform !== "linux") {
    return;
  }

  try {
    const sinks = await pactlOut(["list", "short", "sinks"]);
    const sources = await pactlOut(["list", "short", "sources"]);
    const current = await defaultSinkName();

    if (!originalDefaultSink && current !== APPS_SINK) {
      originalDefaultSink = current;
    }

    // A capture source left by an older version records the REAL output
    // (the echo bug). Only trust one that provably remaps the apps sink.
    if (sources.includes(SYSTEM_AUDIO_SOURCE)) {
      const modules = await pactlOut(["list", "short", "modules"]);
      const staleLine = modules
        .split("\n")
        .find(
          (line) =>
            line.includes(`source_name=${SYSTEM_AUDIO_SOURCE}`) && !line.includes(`master=${APPS_SINK}.monitor`)
        );

      if (staleLine) {
        await run("pactl", ["unload-module", staleLine.split("\t")[0]]).catch(() => {});
      }
    }

    const sourcesNow = await pactlOut(["list", "short", "sources"]);

    if (sinks.includes(APPS_SINK) && sourcesNow.includes(SYSTEM_AUDIO_SOURCE) && current === APPS_SINK) {
      systemAudioStatus = {
        state: "ok",
        detail: "capture sink active",
        realSinkDescription: originalDefaultSink ? await sinkDescription(originalDefaultSink) : "",
      };
      startSinkEnforcement();
      return; // already set up (this run or a crashed previous one)
    }

    const real = originalDefaultSink;

    if (!real) {
      throw new Error("could not determine the real output device");
    }

    if (!sinks.includes(APPS_SINK)) {
      audioModuleIds.push(
        (await pactlOut([
          "load-module",
          "module-null-sink",
          `sink_name=${APPS_SINK}`,
          "sink_properties=device.description=Venpoint-Share-Capture",
        ])).trim()
      );
      audioModuleIds.push(
        (await pactlOut([
          "load-module",
          "module-loopback",
          `source=${APPS_SINK}.monitor`,
          `sink=${real}`,
          "latency_msec=40",
        ])).trim()
      );
    }

    if (!sourcesNow.includes(SYSTEM_AUDIO_SOURCE)) {
      audioModuleIds.push(
        (await pactlOut([
          "load-module",
          "module-remap-source",
          `master=${APPS_SINK}.monitor`,
          `source_name=${SYSTEM_AUDIO_SOURCE}`,
          "source_properties=device.description=Venpoint-System-Audio",
        ])).trim()
      );
    }

    await run("pactl", ["set-default-sink", APPS_SINK]);
    await moveForeignStreamsTo(APPS_SINK);

    systemAudioStatus = {
      state: "ok",
      detail: "capture sink active",
      realSinkDescription: await sinkDescription(real),
    };
    startSinkEnforcement();
  } catch (error) {
    const raw = (error.stderr || error.message || String(error)).trim();
    systemAudioStatus = { state: "failed", detail: raw.replace(/\s+/g, " ").slice(0, 200) };
    console.warn("System-audio setup failed:", systemAudioStatus.detail);
    removeSystemAudioSource(); // tear down any half-built pieces
  }
}

// The last line of defense against echo: every few seconds, any of OUR
// streams found on the capture sink is moved to the real device at the
// PulseAudio level. Renderer-side output routing does this politely; the
// enforcer guarantees it even where per-element sink selection is flaky.
let enforceTimer = null;

async function enforceCallAudioOffCaptureSink() {
  if (!originalDefaultSink || systemAudioStatus.state !== "ok") {
    return;
  }

  try {
    const mine = ourPids();
    const sinksShort = await pactlOut(["list", "short", "sinks"]);
    const captureIndex = sinksShort
      .split("\n")
      .find((line) => line.includes(APPS_SINK))
      ?.split("\t")[0];

    if (!captureIndex) {
      return;
    }

    const listing = await pactlOut(["list", "sink-inputs"]);

    for (const block of listing.split(/^Sink Input #/m).slice(1)) {
      const index = /^(\d+)/.exec(block)?.[1];
      const pid = /application\.process\.id = "(\d+)"/.exec(block)?.[1];
      const sinkMatch = /Sink:\s*(\d+)/.exec(block)?.[1];
      const ours = pid !== undefined && mine.has(Number(pid));

      if (index && ours && sinkMatch === captureIndex) {
        await run("pactl", ["move-sink-input", index, originalDefaultSink]).catch(() => {});
      }
    }
  } catch {
    // best effort; next tick retries
  }
}

function startSinkEnforcement() {
  if (enforceTimer === null) {
    enforceTimer = setInterval(() => void enforceCallAudioOffCaptureSink(), 3000);
  }
}

function removeSystemAudioSource() {
  if (enforceTimer !== null) {
    clearInterval(enforceTimer);
    enforceTimer = null;
  }

  if (originalDefaultSink) {
    execFile("pactl", ["set-default-sink", originalDefaultSink], () => {});
  }

  // Unloading the null sink makes PulseAudio rescue its streams onto the
  // (just restored) default, so apps keep playing without our help.
  for (const moduleId of audioModuleIds.reverse()) {
    execFile("pactl", ["unload-module", moduleId], () => {});
  }

  audioModuleIds = [];
}

// Known capture quirk: Cinnamon "unredirects" fullscreen windows, so the
// X11 capturer sees the wallpaper flash through whenever something goes
// fullscreen. Detect the combination and let the share panel print the fix.
let captureHint = "";

async function detectCaptureQuirks() {
  if (process.platform !== "linux" || !/cinnamon/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")) {
    return;
  }

  try {
    const value = (await run("gsettings", ["get", "org.cinnamon.muffin", "unredirect-fullscreen-windows"])).stdout.trim();

    if (value === "true") {
      captureHint =
        "Wallpaper flashing in your share? Cinnamon unredirects fullscreen windows past the capturer. Fix: gsettings set org.cinnamon.muffin unredirect-fullscreen-windows false (or share a window instead of the screen).";
    }
  } catch {
    // no gsettings / different desktop: nothing to warn about
  }
}

ipcMain.handle("system-audio:status", () => ({ ...systemAudioStatus, captureHint, appVersion: app.getVersion() }));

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
  void detectCaptureQuirks();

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
      // Under the PipeWire portal the OS dialog already made the choice;
      // showing our picker again would be a second, redundant prompt.
      const chosenId = USE_PIPEWIRE_CAPTURE && sources.length > 0 ? sources[0].id : await pickShareSource(sources);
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
