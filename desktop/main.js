// Venpoint desktop shell: a thin Electron wrapper around the hosted web app.
// It exists for the one thing browsers can't do everywhere — capturing
// system audio with a screen share — plus native niceties (own window,
// dock/taskbar identity, OS notifications).
//
// Security posture: the renderer is the remote site with no Node access
// (contextIsolation on, nodeIntegration off, sandboxed). The preload exposes
// exactly one read-only marker object. Navigation is pinned to the app
// origin; everything else opens in the system browser.
const { app, BrowserWindow, desktopCapturer, ipcMain, Menu, MessageChannelMain, nativeImage, Notification, powerSaveBlocker, screen, session, shell, Tray, utilityProcess } = require("electron");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");

const run = promisify(execFile);
const shareAudio = require("./share-audio.js");

// A separate profile directory (tests use a throwaway one; a dev shell can
// run beside the real one without sharing sessions).
if (process.env.VENPOINT_USER_DATA) {
  app.setPath("userData", process.env.VENPOINT_USER_DATA);
}

// One copy per profile: launching Venpoint again (from the menu, a desktop
// shortcut, the taskbar) brings back the running one — including when it
// is hidden in the tray — instead of a second copy fighting over the same
// account data.
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
}

app.on("second-instance", () => {
  showMainWindow();
});

const APP_URL = process.env.VENPOINT_URL ?? "https://venpoint.fyi";

// Experimental, opt-in: capture screens through the PipeWire portal instead
// of the X11 capturer. On compositors where X11 capture glitches (wallpaper
// bleed-through), this is the modern fix; the system portal dialog replaces
// our picker. Enable with VENPOINT_PIPEWIRE=1.
const USE_PIPEWIRE_CAPTURE = process.platform === "linux" && process.env.VENPOINT_PIPEWIRE === "1";

// Windows: notifications are routed by AppUserModelID, and without one that
// matches the installed shortcut Windows quietly drops or misfiles them —
// the "no notifications while gaming" reports. Must match build.appId.
if (process.platform === "win32") {
  app.setAppUserModelId("fyi.venpoint.desktop");
}

// Windows occlusion detection marks a fully-covered window as hidden, which
// pauses its videos — and on some setups they never resume. Streams matter
// more than the throttling savings here. WGC window capture draws a yellow
// border around whatever a friend shares; disabling that capturer falls
// back to the borderless legacy one. (appendSwitch overwrites on repeat
// keys, so all disabled features ship as one list.)
const disabledFeatures = ["CalculateNativeWinOcclusion"];

if (process.platform === "win32") {
  disabledFeatures.push("WebRtcAllowWgcWindowCapturer");
}

// Auto gain (the call's mic leveller) may also move the OS microphone
// volume; it turns it down on loud moments (game audio, a stream starting)
// and doesn't always bring it back, leaving people very quiet in calls.
// Unless the user allows it in Settings, the leveller only works inside the
// app. Decided at launch, so a change applies after a restart.
const agcSystemVolumeAtLaunch = readShellSettings().agcSystemVolume === "on";

if (!agcSystemVolumeAtLaunch) {
  disabledFeatures.push("WebRtcAllowInputVolumeAdjustment");
}

app.commandLine.appendSwitch("disable-features", disabledFeatures.join(","));

// Chromium throttles renderers it considers hidden (tabbed-out, covered by a
// game) — timers slow, decode stalls, and streams "freeze until minimize".
// A call app is exactly the case where background work must keep running.
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-renderer-backgrounding");

if (USE_PIPEWIRE_CAPTURE) {
  app.commandLine.appendSwitch("enable-features", "WebRTCPipeWireCapturer");
}
const APP_ORIGIN = new URL(APP_URL).origin;

let mainWindow = null;

// Shell settings that must be known before the page loads (the renderer's
// localStorage is too late for launch-time decisions). Tiny JSON file.
function shellSettingsFile() {
  return path.join(app.getPath("userData"), "shell-settings.json");
}

function readShellSettings() {
  try {
    return JSON.parse(fs.readFileSync(shellSettingsFile(), "utf8"));
  } catch {
    return {};
  }
}

function writeShellSettings(patch) {
  const next = { ...readShellSettings(), ...patch };

  try {
    fs.mkdirSync(path.dirname(shellSettingsFile()), { recursive: true });
    fs.writeFileSync(shellSettingsFile(), JSON.stringify(next));
  } catch (error) {
    console.warn("Could not save shell settings:", error.message);
  }

  return next;
}

// Linux capture rewires the default sink; users with a mixer/multi-channel
// interface (per-app routing to specific channels) can turn it off.
function systemAudioCaptureEnabled() {
  return readShellSettings().systemAudioCapture !== "off";
}

// Echo-free capture, third iteration. The capture sink is a COMBINE sink
// slaved to the real output: PulseAudio plays whatever lands there straight
// through to the hardware (no loopback module — the earlier loopback design
// went silent on some machines and its timer-clocked null sink fed static
// underruns into the stream), while its monitor is what shares capture.
//
//   apps --> venpoint_apps (combine sink, default) --> real device (heard)
//                        '-- monitor --> venpoint_system_audio (captured)
//   call audio --> real device directly (never captured => no echo)
//
// ensureSystemAudioSource CONVERGES rather than trusts: any existing
// venpoint plumbing (this version's or leftovers from older designs) that
// does not exactly match is unloaded and rebuilt.
const SYSTEM_AUDIO_SOURCE = "venpoint_system_audio";
const APPS_SINK = "venpoint_apps";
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

function venpointModuleLines(modulesShort) {
  return modulesShort
    .split("\n")
    .filter((line) => line.includes(APPS_SINK) || line.includes(SYSTEM_AUDIO_SOURCE));
}

// parent pid → child pids, from /proc. Audio rarely comes from an app's
// main process (Chromium and Firefox play from sandboxed children, games
// from a preloader under a launcher), so every "which app is this
// stream?" question is answered over the whole process tree.
function processChildren() {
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

  return byParent;
}

function ourPids() {
  return shareAudio.processTree([process.pid], processChildren());
}

// Streams already playing keep their sink when the default changes; move
// the ones that were on the OLD default into the capture sink so a movie
// started before the share is heard. Streams the user deliberately routed
// elsewhere (a game on channel 2 of a mixer interface) are not ours to
// touch. Our own audio must stay put (it goes to the real device).
async function moveForeignStreamsTo(sink, fromSink) {
  const mine = ourPids();
  const sinksShort = await pactlOut(["list", "short", "sinks"]);
  const fromIndex = sinksShort
    .split("\n")
    .map((line) => line.split("\t"))
    .find((cols) => cols[1] === fromSink)?.[0];

  if (!fromIndex) {
    return;
  }

  const listing = await pactlOut(["list", "sink-inputs"]);

  for (const block of listing.split(/^Sink Input #/m).slice(1)) {
    const index = /^(\d+)/.exec(block)?.[1];
    const pid = /application\.process\.id = "(\d+)"/.exec(block)?.[1];
    const onSink = /Sink:\s*(\d+)/.exec(block)?.[1];
    const ours = pid !== undefined && mine.has(Number(pid));
    const isCombine = /module-combine-sink/.test(block);

    if (index && !ours && !isCombine && onSink === fromIndex) {
      await run("pactl", ["move-sink-input", index, sink]).catch(() => {});
    }
  }
}

async function ensureSystemAudioSource() {
  if (process.platform !== "linux") {
    return;
  }

  if (!systemAudioCaptureEnabled()) {
    systemAudioStatus = { state: "disabled", detail: "system audio capture is turned off in Settings" };
    return;
  }

  try {
    const modulesShort = await pactlOut(["list", "short", "modules"]);
    const current = await defaultSinkName();

    // Whatever the user has as default RIGHT NOW is the device to play
    // through (they may have switched outputs since the last share).
    if (current !== APPS_SINK) {
      originalDefaultSink = current;
    }

    let real = originalDefaultSink;

    // A crashed session can leave the capture sink as the default, hiding
    // the real device. Recover it from the existing combine module's own
    // config, or fall back to the first sink that is not ours.
    if (!real) {
      const combineLine = modulesShort
        .split("\n")
        .find((line) => line.includes("module-combine-sink") && line.includes(`sink_name=${APPS_SINK}`));
      real = /slaves=([^\s]+)/.exec(combineLine ?? "")?.[1] ?? null;
    }

    if (!real) {
      const sinksShort = await pactlOut(["list", "short", "sinks"]);
      real =
        sinksShort
          .split("\n")
          .map((line) => line.split("\t")[1])
          .find((name) => name && !name.includes("venpoint")) ?? null;
    }

    if (!real) {
      throw new Error("could not determine the real output device");
    }

    originalDefaultSink = real;

    const existing = venpointModuleLines(modulesShort);
    const combineOk = existing.some(
      (line) =>
        line.includes("module-combine-sink") && line.includes(`sink_name=${APPS_SINK}`) && line.includes(`slaves=${real}`)
    );
    const remapOk = existing.some(
      (line) =>
        line.includes("module-remap-source") &&
        line.includes(`source_name=${SYSTEM_AUDIO_SOURCE}`) &&
        line.includes(`master=${APPS_SINK}.monitor`)
    );

    if (combineOk && remapOk && existing.length === 2) {
      systemAudioStatus = { state: "ok", detail: "capture sink active", realSinkDescription: await sinkDescription(real) };
      return;
    }

    // Converge: tear down whatever exists (old loopback/null-sink designs
    // included) and build the exact structure from scratch.
    await run("pactl", ["set-default-sink", real]).catch(() => {});

    for (const line of existing) {
      await run("pactl", ["unload-module", line.split("\t")[0]]).catch(() => {});
    }

    await pactlOut([
      "load-module",
      "module-combine-sink",
      `sink_name=${APPS_SINK}`,
      `slaves=${real}`,
      "sink_properties=device.description=Venpoint-Share-Capture",
    ]);
    await pactlOut([
      "load-module",
      "module-remap-source",
      `master=${APPS_SINK}.monitor`,
      `source_name=${SYSTEM_AUDIO_SOURCE}`,
      "source_properties=device.description=Venpoint-System-Audio",
    ]);
    // Routing (which streams land on the capture sink) is applied per
    // share by applyLinuxAudioChoice once the picker has answered.
    systemAudioStatus = { state: "ok", detail: "capture sink active", realSinkDescription: await sinkDescription(real) };
  } catch (error) {
    const raw = (error.stderr || error.message || String(error)).trim();
    systemAudioStatus = { state: "failed", detail: raw.replace(/\s+/g, " ").slice(0, 200) };
    console.warn("System-audio setup failed:", systemAudioStatus.detail);
    removeSystemAudioSource();
  }
}

// The last line of defense against echo: every few seconds, any of OUR
// streams found on the capture sink is moved to the real device at the
// PulseAudio level, independent of renderer-side output selection.
let enforceTimer = null;

async function sinkIndexOf(name) {
  const sinksShort = await pactlOut(["list", "short", "sinks"]);
  return (
    sinksShort
      .split("\n")
      .map((line) => line.split("\t"))
      .find((cols) => cols[1] === name)?.[0] ?? null
  );
}

// "Only these apps": exactly the chosen processes' streams sit on the
// capture sink; everything else (ours included) plays on the real device.
// Re-run by the enforcement tick so a chosen game that opens a new stream
// mid-share is picked up within a couple of seconds.
async function routeChosenApps() {
  const real = originalDefaultSink;
  const captureIndex = await sinkIndexOf(APPS_SINK);

  if (!real || !captureIndex) {
    return;
  }

  // Recomputed every tick: a chosen app may spawn its audio process later.
  const tree = shareAudio.processTree(shareAudioChoice.pids, processChildren());
  const binaries = new Set(shareAudioChoice.binaries ?? []);
  const inputs = shareAudio.parseSinkInputs(await pactlOut(["list", "sink-inputs"]));

  for (const input of inputs) {
    if (input.isCombine || input.pid === null) {
      continue;
    }

    const shouldCapture = shareAudio.streamMatchesChoice(input, tree, binaries);

    if (shouldCapture && input.sink !== captureIndex) {
      await run("pactl", ["move-sink-input", input.index, APPS_SINK]).catch(() => {});
    } else if (!shouldCapture && input.sink === captureIndex) {
      await run("pactl", ["move-sink-input", input.index, real]).catch(() => {});
    }
  }
}

// Apply the picker's audio choice to the (already built) capture sink.
async function applyLinuxAudioChoice() {
  if (process.platform !== "linux") {
    return;
  }

  // "No audio" wins whatever state the capture sink is in: tear down any
  // plumbing the parallel setup built and say so in the share label.
  if (shareAudioChoice.mode === "none") {
    if (systemAudioStatus.state === "ok") {
      removeSystemAudioSource();
    }

    systemAudioStatus = { state: "disabled", detail: "picture only — you chose no audio in the picker" };
    return;
  }

  if (systemAudioStatus.state !== "ok" || !originalDefaultSink) {
    return;
  }

  try {
    if (shareAudioChoice.mode === "all") {
      await run("pactl", ["set-default-sink", APPS_SINK]);
      await moveForeignStreamsTo(APPS_SINK, originalDefaultSink);
    } else {
      // Chosen apps only: new streams must NOT default onto the capture
      // sink, so the real device stays the default and we move by pid.
      await run("pactl", ["set-default-sink", originalDefaultSink]).catch(() => {});
      await routeChosenApps();
      const count = (shareAudioChoice.binaries?.length || 0) + (shareAudioChoice.binaries?.length ? 0 : shareAudioChoice.pids.length);
      systemAudioStatus = { ...systemAudioStatus, detail: `capturing ${count === 1 ? "one app" : `${count} apps`}` };
    }

    startSinkEnforcement();
  } catch (error) {
    console.warn("Applying the share-audio choice failed:", error.message ?? error);
  }
}

async function enforceCallAudioOffCaptureSink() {
  if (!originalDefaultSink || systemAudioStatus.state !== "ok") {
    return;
  }

  if (shareAudioChoice.mode === "apps") {
    await routeChosenApps().catch(() => {});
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
    enforceTimer = setInterval(() => void enforceCallAudioOffCaptureSink(), 2000);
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

  // Unloading the combine sink makes PulseAudio rescue its streams onto the
  // (just restored) default, so apps keep playing without our help.
  execFile("pactl", ["list", "short", "modules"], (error, stdout) => {
    if (!error) {
      for (const line of venpointModuleLines(stdout)) {
        execFile("pactl", ["unload-module", line.split("\t")[0]], () => {});
      }
    }
  });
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

ipcMain.handle("system-audio:status", () => ({
  ...systemAudioStatus,
  shareAudio: shareAudioChoice,
  shareAudioNote: shareAudioFallbackNote,
  captureHint,
  appVersion: app.getVersion(),
  mode: systemAudioCaptureEnabled() ? "auto" : "off",
}));

// Settings toggle for the Linux capture sink. Turning it off releases any
// plumbing immediately (default sink restored, apps rescued back).
ipcMain.handle("system-audio:set-mode", (_event, mode) => {
  writeShellSettings({ systemAudioCapture: mode === "off" ? "off" : "auto" });

  if (mode === "off") {
    removeSystemAudioSource();
    systemAudioStatus = { state: "disabled", detail: "system audio capture is turned off in Settings" };
  } else {
    systemAudioStatus = { state: "pending", detail: "starts with your next share" };
  }

  return { ok: true, mode: systemAudioCaptureEnabled() ? "auto" : "off" };
});

// ---------------------------------------------------------------------------
// Windows process-loopback capture (the Discord approach). The native addon
// taps the audio engine for every process except our own tree — upstream of
// any output device, so headset drivers that refuse device-loopback opens
// (the NotReadableError machines) can't break it, and our own call audio is
// excluded by construction. Runs in a utility process for crash isolation;
// the device-loopback path below stays as the fallback.
// ---------------------------------------------------------------------------
const NATIVE_AUDIO_ADDON = path
  .join(__dirname, "native", "build", "Release", "venpoint_audio.node")
  .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
let audioWorker = null;

function stopNativeAudioWorker() {
  if (audioWorker) {
    const worker = audioWorker;
    audioWorker = null;

    try {
      worker.postMessage({ type: "stop" });
    } catch {
      // already dead
    }

    // The stop message lets the worker close the WASAPI client cleanly;
    // kill() is the backstop if it wedged inside a driver call.
    setTimeout(() => {
      try {
        worker.kill();
      } catch {
        // already exited
      }
    }, 1000);
  }
}

ipcMain.handle("system-audio:start-capture", (event) => {
  if (process.platform !== "win32") {
    return { ok: false, mode: shareAudioChoice.mode, reason: "native capture is Windows-only" };
  }

  if (!fs.existsSync(NATIVE_AUDIO_ADDON)) {
    return { ok: false, mode: shareAudioChoice.mode, reason: "native capture module missing from this build" };
  }

  if (shareAudioChoice.mode === "none") {
    shareAudioLog("start-capture", { choice: shareAudioChoice, declined: true });
    return { ok: false, noAudio: true, mode: "none", reason: "picture only (your choice in the picker)" };
  }

  // "Only this app" = include that process tree; otherwise capture every
  // process except our own tree (no call echo).
  const target =
    shareAudioChoice.mode === "apps" && shareAudioChoice.pids[0]
      ? { mode: "include", pid: shareAudioChoice.pids[0] }
      : { mode: "exclude", pid: process.pid };

  const port = startNativeAudioWorker(target);
  event.sender.postMessage("system-audio:port", null, [port]);
  const targetName =
    target.mode === "include" ? (pickerAudioApps.find((app) => app.pids.includes(target.pid))?.name ?? `app pid ${target.pid}`) : null;
  shareAudioLog("start-capture", { choice: shareAudioChoice, target, targetName });
  return { ok: true, mode: shareAudioChoice.mode, pid: target.mode === "include" ? target.pid : null, targetName };
});

// Spawns the capture worker for `target` and returns the port its PCM
// (and live/error messages) arrive on. Shared by the IPC handler above and
// the diagnostic mode below so both exercise the same code.
function startNativeAudioWorker(target) {
  stopNativeAudioWorker();
  const { port1, port2 } = new MessageChannelMain();
  audioWorker = utilityProcess.fork(path.join(__dirname, "audio-worker.js"), [], {
    serviceName: "venpoint-audio-capture",
  });
  audioWorker.postMessage({ type: "start", target, addonPath: NATIVE_AUDIO_ADDON }, [port1]);
  return port2;
}

// Every share-audio decision is appended to share-audio.log in the user
// data folder (bounded), and kept in memory for the diagnostics copy —
// the picker's raw answer, the resolved target, window→pid results, the
// capture target handed to the worker, and what the renderer saw happen.
const shareAudioLogLines = [];

function shareAudioLog(event, detail) {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...detail });
  shareAudioLogLines.push(line);

  if (shareAudioLogLines.length > 200) {
    shareAudioLogLines.shift();
  }

  try {
    const file = path.join(app.getPath("userData"), "share-audio.log");

    try {
      if (fs.statSync(file).size > 512 * 1024) {
        fs.unlinkSync(file);
      }
    } catch {
      // no file yet
    }

    fs.appendFileSync(file, line + "\n");
  } catch {
    // logging must never break a share
  }
}

ipcMain.handle("system-audio:note", (_event, event, detail) => {
  shareAudioLog(String(event), detail && typeof detail === "object" ? detail : { detail: String(detail ?? "") });
  return { ok: true };
});

// Probe the per-app audio machinery through the real code paths and return
// the findings (addon load in main, window→pid for `probeWindow`, audio app
// list, worker capture in exclude and include mode) plus the recent log.
async function collectDiagnostics(probeWindow) {
  const report = {
    platform: process.platform,
    version: app.getVersion(),
    electron: process.versions.electron,
    packaged: app.isPackaged,
    sessionType: process.env.XDG_SESSION_TYPE ?? null,
    addonPath: NATIVE_AUDIO_ADDON,
    addonExists: fs.existsSync(NATIVE_AUDIO_ADDON),
    addonInMain: null,
    ourPid: process.pid,
    windowOwnerPid: null,
    windowOwnerPidsSample: [],
    audioApps: null,
    capture: {},
    lastChoice: shareAudioChoice,
    lastNote: shareAudioFallbackNote,
    status: systemAudioStatus,
    log: shareAudioLogLines.slice(-60),
  };
  const addon = nativeAudioAddon();
  report.addonInMain = addon ? { loaded: true, exports: Object.keys(addon) } : { loaded: false };

  try {
    const sources = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 1, height: 1 } });
    const title = probeWindow?.getTitle?.() ?? "";
    const ours = sources.find((source) => title && source.name.includes(title));

    if (ours) {
      const pid = await windowOwnerPid(ours.id);
      report.windowOwnerPid = { sourceId: ours.id, pid, matchesOurPid: pid === process.pid };
    } else {
      report.windowOwnerPid = { found: false, lookedFor: title };
    }

    for (const source of sources.filter((candidate) => candidate.id.startsWith("window:")).slice(0, 10)) {
      report.windowOwnerPidsSample.push({ name: source.name.slice(0, 40), pid: await windowOwnerPid(source.id) });
    }
  } catch (error) {
    report.windowOwnerPid = { error: error.message };
  }

  report.audioApps = await listAudioApps().catch((error) => ({ error: error.message }));

  if (process.platform === "win32") {
    for (const target of [
      { mode: "exclude", pid: process.pid },
      { mode: "include", pid: process.pid },
    ]) {
      report.capture[target.mode] = await new Promise((resolve) => {
        const port = startNativeAudioWorker(target);
        const timer = setTimeout(() => resolve({ ok: false, reason: "no live/error within 6s" }), 6000);
        port.on("message", (event) => {
          const message = event.data ?? {};

          if (message.type === "live") {
            clearTimeout(timer);
            resolve({ ok: true });
          } else if (message.type === "error") {
            clearTimeout(timer);
            resolve({ ok: false, reason: message.message });
          }
        });
        port.start();
      });
      stopNativeAudioWorker();
    }
  }

  return report;
}

// Settings → Audio → "Copy audio diagnostics" lands here. Never while a
// share is up: the probe would restart the live capture worker.
ipcMain.handle("system-audio:diagnose", async () => {
  if (audioWorker) {
    return { busy: true, log: shareAudioLogLines.slice(-60), lastChoice: shareAudioChoice, status: systemAudioStatus };
  }

  return collectDiagnostics(mainWindow);
});

// VENPOINT_DIAG=1: instead of the app, run the per-app-audio diagnostic
// through the real packaged code paths (addon path under app.asar.unpacked,
// main-process addon load, window→pid, session list, worker capture in
// exclude and include mode), print the findings, write them next to the
// user data, and exit. Run on CI against an unpacked build; also usable on
// a friend's machine: VENPOINT_DIAG=1 Venpoint.exe > diag.txt.
async function runAppDiagnostic() {
  const win = new BrowserWindow({ width: 400, height: 300, title: "VENPOINT-DIAG-WINDOW", show: true });
  await win.loadURL("data:text/html,<title>VENPOINT-DIAG-WINDOW</title><h1>diag</h1>");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const report = await collectDiagnostics(win);
  const lines = Object.entries(report).map(([key, value]) => `DIAG ${key}: ${JSON.stringify(value)}`);

  for (const line of lines) {
    console.log(line);
  }

  try {
    const file = path.join(app.getPath("userData"), "venpoint-diag.txt");
    fs.writeFileSync(file, lines.join("\n") + "\n");
    console.log(`DIAG written: ${file}`);
  } catch (error) {
    console.log(`DIAG written: ${JSON.stringify({ error: error.message })}`);
  }

  app.exit(0);
}

ipcMain.handle("system-audio:stop-capture", () => {
  stopNativeAudioWorker();

  // Linux: the share is over, give the sound server back exactly as found.
  if (process.platform === "linux" && systemAudioStatus.state === "ok") {
    removeSystemAudioSource();
    systemAudioStatus = { state: "pending", detail: "starts with your next share" };
  }

  return { ok: true };
});

// ---------------------------------------------------------------------------
// Global push-to-talk. The renderer only sees keys while the window is
// focused — useless mid-game — so the main process runs a keyboard/mouse
// hook (uiohook-napi: N-API, ships prebuilt, no Electron rebuild) and
// relays the configured key's down/up to the page. Started only once a key
// is configured. Wayland compositors don't expose global input to X11-style
// hooks; there the page's in-window fallback is all there is.
// ---------------------------------------------------------------------------
let uiohookModule;
let pttKeyCode = null;
let pttListening = false;
let pttIsDown = false;

// DOM KeyboardEvent.code -> UiohookKey name. Mouse4/Mouse5 are the side
// buttons (uiohook button numbers 4 and 5).
function uiohookNameFor(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (/^Numpad[0-9]$/.test(code)) return code;
  const table = {
    ShiftLeft: "Shift", ShiftRight: "ShiftRight", ControlLeft: "Ctrl", ControlRight: "CtrlRight",
    AltLeft: "Alt", AltRight: "AltRight", MetaLeft: "Meta", MetaRight: "MetaRight",
  };
  if (table[code]) return table[code];
  const passthrough = new Set([
    "Space", "Tab", "Enter", "Backspace", "Escape", "CapsLock", "Backquote", "Minus", "Equal",
    "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote", "Comma", "Period", "Slash",
    "Insert", "Delete", "Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft",
    "ArrowRight", "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDivide", "NumpadEnter",
    "NumpadDecimal", "ScrollLock", "Pause", "PrintScreen", "NumLock",
  ]);
  return passthrough.has(code) ? code : null;
}

function loadUiohook() {
  if (uiohookModule === undefined) {
    try {
      uiohookModule = require("uiohook-napi");
    } catch (error) {
      uiohookModule = null;
      console.warn("Global push-to-talk unavailable:", error.message);
    }
  }

  return uiohookModule;
}

function relayPtt(down) {
  if (pttIsDown === down) {
    return;
  }

  pttIsDown = down;

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("ptt", down);
  }
}

function startPttHook() {
  const lib = loadUiohook();

  if (!lib || pttListening) {
    return Boolean(lib);
  }

  const { uIOhook } = lib;
  uIOhook.on("keydown", (event) => {
    if (pttKeyCode?.kind === "key" && event.keycode === pttKeyCode.value) relayPtt(true);
  });
  uIOhook.on("keyup", (event) => {
    if (pttKeyCode?.kind === "key" && event.keycode === pttKeyCode.value) relayPtt(false);
  });
  uIOhook.on("mousedown", (event) => {
    if (pttKeyCode?.kind === "mouse" && event.button === pttKeyCode.value) relayPtt(true);
  });
  uIOhook.on("mouseup", (event) => {
    if (pttKeyCode?.kind === "mouse" && event.button === pttKeyCode.value) relayPtt(false);
  });

  try {
    uIOhook.start();
    pttListening = true;
  } catch (error) {
    console.warn("Global push-to-talk hook failed to start:", error.message);
  }

  return pttListening;
}

function stopPttHook() {
  if (pttListening && uiohookModule) {
    try {
      uiohookModule.uIOhook.stop();
    } catch {
      // already stopped
    }

    pttListening = false;
  }

  relayPtt(false);
}

ipcMain.handle("ptt:set-key", (_event, code) => {
  if (!code) {
    pttKeyCode = null;
    stopPttHook();
    return { ok: true, global: false };
  }

  if (code === "Mouse4" || code === "Mouse5") {
    pttKeyCode = { kind: "mouse", value: code === "Mouse4" ? 4 : 5 };
  } else {
    const lib = loadUiohook();
    const name = uiohookNameFor(code);
    const keycode = lib && name ? lib.UiohookKey[name] : undefined;

    if (keycode === undefined) {
      pttKeyCode = null;
      stopPttHook();
      return { ok: false, global: false, reason: "that key has no global mapping — it works while Venpoint is focused" };
    }

    pttKeyCode = { kind: "key", value: keycode };
  }

  return { ok: true, global: startPttHook() };
});

app.on("will-quit", () => stopPttHook());

// Toast notifications can be swallowed by the OS (Windows Focus Assist
// auto-mutes them during fullscreen games); a flashing taskbar button is
// the channel that survives. Cleared the moment the window gets focus.
ipcMain.on("shell:attention", () => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
    mainWindow.flashFrame(true);
  }
});

// Venpoint's own notification popups (the Discord approach): a small
// always-on-top window in the corner of the screen, drawn by us, instead of
// operating-system toasts — which Windows mutes during fullscreen games and
// which look and behave differently on every desktop. The window never
// takes focus, sizes itself to the toasts showing, and hides when empty.
// Clicking a toast raises the app on that conversation.
const TOAST_WIDTH = 360;
let toastWindow = null;
let toastReady = false;
const toastBacklog = [];

function ensureToastWindow() {
  if (toastWindow && !toastWindow.isDestroyed()) {
    return toastWindow;
  }

  toastReady = false;
  toastWindow = new BrowserWindow({
    width: TOAST_WIDTH,
    height: 80,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    hasShadow: true,
    backgroundColor: "#111214",
    webPreferences: {
      preload: path.join(__dirname, "toast", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Above ordinary always-on-top windows and borderless-fullscreen games.
  toastWindow.setAlwaysOnTop(true, "screen-saver");
  toastWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  toastWindow.webContents.on("did-finish-load", () => {
    toastReady = true;

    for (const toast of toastBacklog.splice(0)) {
      toastWindow.webContents.send("toast:add", toast);
    }
  });
  toastWindow.on("closed", () => {
    toastWindow = null;
    toastReady = false;
  });
  void toastWindow.loadFile(path.join(__dirname, "toast", "toast.html"));
  return toastWindow;
}

ipcMain.on("notify:show", (event, raw) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !raw || typeof raw !== "object") {
    return;
  }

  const toast = {
    key: String(raw.key ?? "").slice(0, 200),
    title: String(raw.title ?? "").slice(0, 80),
    body: String(raw.body ?? "").slice(0, 240),
    color: /^#[0-9a-f]{6}$/i.test(String(raw.color ?? "")) ? String(raw.color) : "",
  };
  const win = ensureToastWindow();

  if (toastReady) {
    win.webContents.send("toast:add", toast);
  } else {
    toastBacklog.push(toast);
  }
});

ipcMain.on("toast:resize", (event, height) => {
  if (!toastWindow || toastWindow.isDestroyed() || event.sender !== toastWindow.webContents) {
    return;
  }

  if (!(height > 0)) {
    toastWindow.hide();
    return;
  }

  // Bottom-right of the primary screen, inside the work area (clear of the
  // taskbar/panel) — where people look for notifications, whichever screen
  // the app itself is parked on.
  const area = screen.getPrimaryDisplay().workArea;
  const clamped = Math.min(Math.round(height), area.height - 24);
  toastWindow.setBounds({
    x: area.x + area.width - TOAST_WIDTH - 12,
    y: area.y + area.height - clamped - 12,
    width: TOAST_WIDTH,
    height: clamped,
  });
  toastWindow.showInactive();
  toastWindow.moveTop();
});

ipcMain.on("toast:click", (event, key) => {
  if (!toastWindow || event.sender !== toastWindow.webContents || !mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  showMainWindow();
  mainWindow.webContents.send("notify:open", String(key));
});

// While a call is up, keep the OS from suspending the app (throttled
// timers starve the audio pipeline and stall stream decode when the
// window sits behind a fullscreen game for a long stretch).
let callBlockerId = null;

ipcMain.handle("shell:call-active", (_event, activeFlag) => {
  if (activeFlag && callBlockerId === null) {
    callBlockerId = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!activeFlag && callBlockerId !== null) {
    powerSaveBlocker.stop(callBlockerId);
    callBlockerId = null;
  }

  return { ok: true };
});

// ---------------------------------------------------------------------------
// Screen-share source picker. Electron has no built-in picker UI, so a small
// modal lists screens and windows with thumbnails. Resolves to a source id,
// or null if the user closes it.
// ---------------------------------------------------------------------------
// Pull model: the picker's own script asks for the source list when it is
// ready (ipc invoke), so there is no send-vs-load ordering to get wrong.
let lastPickedSourceId = null;
let lastPickedAt = 0;
// Resolves to { sources, audio } once enumeration finishes; the picker
// window is already open and showing a spinner by then.
let pickerInfoPromise = null;
let pickerResolve = null;
// The audio choice made in the picker for the current share: everything,
// the picked window's app, a chosen set of apps (pids), or nothing.
let shareAudioChoice = { mode: "all", pids: [], binaries: [] };
// The app list the picker was shown, so its answer (app ids) can be
// resolved back to pids and executables.
let pickerAudioApps = [];

ipcMain.handle("share-picker:get-sources", async () => {
  const info = await (pickerInfoPromise ?? Promise.resolve(null));
  return info ?? { sources: [], audio: { enabled: false, apps: [], multi: false, windowOption: false, defaultMode: "all" } };
});
ipcMain.on("share-picker:choose", (_event, choice) => {
  pickerResolve?.(choice && typeof choice === "object" ? choice : null);
});

function nativeAudioAddon() {
  if (process.platform !== "win32" || !fs.existsSync(NATIVE_AUDIO_ADDON)) {
    return null;
  }

  try {
    return require(NATIVE_AUDIO_ADDON);
  } catch (error) {
    console.warn("Native audio addon unavailable in the main process:", error.message);
    return null;
  }
}

// Apps currently holding a playback stream, for the picker's app list.
async function listAudioApps() {
  if (process.platform === "linux") {
    const listing = await pactlOut(["list", "sink-inputs"]).catch(() => "");
    return shareAudio.audioApps(shareAudio.parseSinkInputs(listing), ourPids());
  }

  if (process.platform === "win32") {
    const addon = nativeAudioAddon();

    if (!addon?.listAudioSessions) {
      return [];
    }

    const ownName = path.basename(process.execPath, ".exe").toLowerCase();
    return addon
      .listAudioSessions()
      .filter((session) => session.pid !== process.pid && !["electron", ownName].includes(String(session.name).toLowerCase()))
      .map((session) => ({
        id: `pid:${session.pid}`,
        pid: session.pid,
        pids: [session.pid],
        binary: null,
        name: session.name || `pid ${session.pid}`,
        playing: Boolean(session.active),
      }));
  }

  return [];
}

// Window titles by owning pid, so the app list can say "Terraria" instead
// of the process name "dotnet". On Linux the owner's whole process tree
// counts (a browser's audio child belongs to the window's app).
async function windowTitlesByPid(sources) {
  const titles = new Map();
  const windows = sources.filter((source) => source.id.startsWith("window:")).slice(0, 24);

  for (const source of windows) {
    const pid = await windowOwnerPid(source.id).catch(() => null);

    if (pid && !titles.has(pid)) {
      titles.set(pid, source.name.replace(/\s+/g, " ").trim().slice(0, 48));
    }
  }

  return titles;
}

function labelAppsByWindow(apps, titles) {
  if (titles.size === 0) {
    return apps;
  }

  const byParent = process.platform === "linux" ? processChildren() : null;

  return apps.map((app) => {
    for (const [pid, title] of titles) {
      const tree = byParent ? shareAudio.processTree([pid], byParent) : new Set([pid]);

      if (app.pids.some((candidate) => tree.has(candidate))) {
        return { ...app, name: `${title} (${app.name})` };
      }
    }

    return app;
  });
}

async function pickerAudioInfo(sources = []) {
  const enabled = process.platform === "win32" || (process.platform === "linux" && systemAudioCaptureEnabled());

  if (!enabled) {
    return { enabled: false, apps: [], multi: false, windowOption: false, defaultMode: "none" };
  }

  // "Only the window I pick" needs the window → process mapping: HWND on
  // Windows, _NET_WM_PID on X11. Wayland hides it, so the option is absent.
  const windowOption =
    process.platform === "win32" ||
    (process.platform === "linux" && (process.env.XDG_SESSION_TYPE ?? "").toLowerCase() === "x11" && !USE_PIPEWIRE_CAPTURE);
  const remembered = readShellSettings().shareAudioMode;
  const titles = await windowTitlesByPid(sources).catch(() => new Map());
  pickerAudioApps = labelAppsByWindow(await listAudioApps().catch(() => []), titles);
  return {
    enabled: true,
    apps: pickerAudioApps.map((app) => ({ id: app.id, name: app.name, playing: app.playing })),
    multi: process.platform === "linux",
    windowOption,
    defaultMode: ["all", "window", "apps", "none"].includes(remembered) ? remembered : "all",
  };
}

async function windowOwnerPid(sourceId) {
  const handle = shareAudio.nativeHandleFromSourceId(sourceId);

  if (handle === null) {
    return null;
  }

  if (process.platform === "win32") {
    const pid = nativeAudioAddon()?.windowPid?.(handle) ?? 0;
    return pid > 0 ? pid : null;
  }

  if (process.platform === "linux") {
    try {
      const { stdout } = await run("xprop", ["-id", String(handle), "_NET_WM_PID"]);
      return shareAudio.parseNetWmPid(stdout);
    } catch {
      return null;
    }
  }

  return null;
}

// Turn the picker's answer into pids to capture. "window" resolves to the
// owning process; if that cannot be determined, everything is captured
// rather than nothing, and the status says why.
// Set when the window's app could not be identified and the share fell
// back to everything; shown in the share label so it is not a mystery.
let shareAudioFallbackNote = "";

async function resolveAudioChoice(raw, sourceId) {
  const choice = shareAudio.normalizeAudioChoice(raw, readShellSettings().shareAudioMode ?? "all", pickerAudioApps);
  shareAudioFallbackNote = "";

  if (choice.mode === "window") {
    const pid = await windowOwnerPid(sourceId);
    shareAudioLog("window-owner", { sourceId, pid });

    if (pid) {
      // The window's process plus everything under it (routeChosenApps
      // walks the tree each tick), so a browser's audio child is included.
      return { mode: "apps", pids: [pid], binaries: [] };
    }

    shareAudioFallbackNote = "could not tell which app owns that window (xprop missing or Wayland) — capturing everything";
    console.warn("Share audio:", shareAudioFallbackNote);
    return { mode: "all", pids: [], binaries: [] };
  }

  return choice;
}

function pickShareSource(infoPromise) {
  return new Promise((resolve) => {
    pickerInfoPromise = infoPromise.then(({ sources, audio }) => ({
      sources: sources.map((source) => ({
        id: source.id,
        name: source.name,
        kind: source.id.startsWith("screen:") ? "screen" : "window",
        thumbnail: source.thumbnail.toDataURL(),
      })),
      audio,
    }));

    const picker = new BrowserWindow({
      width: 680,
      height: 560,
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

// ---------------------------------------------------------------------------
// Tray icon and close-to-tray. Closing the window hides it: messages keep
// syncing and popups, sounds and calls carry on. Quit from the tray menu.
//
// Plain GNOME shows no tray icons without an extension, so a hidden window
// would have nothing to click to bring it back: there, closing quits unless
// the user switches close-to-tray on. Launching Venpoint again always brings
// the window back either way (single instance, above).
// ---------------------------------------------------------------------------
let tray = null;
let isQuitting = false;
let unreadCount = 0;

function trayLikelyVisible() {
  if (process.platform !== "linux") {
    return true;
  }

  const desktop = (process.env.XDG_CURRENT_DESKTOP ?? "").toLowerCase();
  // Ubuntu's GNOME ships the AppIndicator extension; stock GNOME does not.
  return !(desktop.includes("gnome") && !desktop.includes("ubuntu"));
}

function closeToTrayEnabled() {
  const stored = readShellSettings().closeToTray;
  return stored === "on" || (stored !== "off" && trayLikelyVisible());
}

function showMainWindow() {
  if (!app.isReady()) {
    return;
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.show();
  mainWindow.focus();
}

function quitVenpoint() {
  isQuitting = true;
  app.quit();
}

function trayImage(unread) {
  return nativeImage.createFromPath(path.join(__dirname, "tray", unread ? "icon-unread.png" : "icon.png"));
}

function refreshTray() {
  if (!tray || tray.isDestroyed()) {
    return;
  }

  tray.setImage(trayImage(unreadCount > 0));
  tray.setToolTip(unreadCount > 0 ? `Venpoint — ${unreadCount} unread` : "Venpoint");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: unreadCount > 0 ? `Open Venpoint (${unreadCount} unread)` : "Open Venpoint", click: showMainWindow },
      { type: "separator" },
      { label: "Quit Venpoint", click: quitVenpoint },
    ])
  );
}

function createTray() {
  try {
    tray = new Tray(trayImage(false));
  } catch (error) {
    console.warn("Tray icon unavailable:", error.message);
    tray = null;
    return;
  }

  // Windows: left click opens. Linux tray hosts mostly show the menu on any
  // click; where they report a click, it opens too.
  tray.on("click", showMainWindow);
  tray.on("double-click", showMainWindow);
  refreshTray();
}

ipcMain.on("shell:unread", (event, count) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    return;
  }

  const next = Math.max(0, Math.min(9999, Math.floor(Number(count) || 0)));

  if (next !== unreadCount) {
    unreadCount = next;
    refreshTray();
  }
});

// A notification click in the page: bring the (possibly hidden) window up.
ipcMain.on("shell:show", (event) => {
  if (mainWindow && event.sender === mainWindow.webContents) {
    showMainWindow();
  }
});

ipcMain.handle("mic:get-agc-system", () => ({
  enabled: readShellSettings().agcSystemVolume === "on",
  applied: agcSystemVolumeAtLaunch,
}));

ipcMain.handle("mic:set-agc-system", (event, enabled) => {
  if (mainWindow && event.sender === mainWindow.webContents) {
    writeShellSettings({ agcSystemVolume: enabled ? "on" : "off" });
  }

  return { enabled: readShellSettings().agcSystemVolume === "on", applied: agcSystemVolumeAtLaunch };
});

ipcMain.handle("tray:get", () => ({ closeToTray: closeToTrayEnabled(), trayLikelyVisible: trayLikelyVisible(), hasTray: Boolean(tray) }));

ipcMain.handle("tray:set-close-to-tray", (event, enabled) => {
  if (mainWindow && event.sender === mainWindow.webContents) {
    writeShellSettings({ closeToTray: enabled ? "on" : "off" });
  }

  return { closeToTray: closeToTrayEnabled() };
});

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
      backgroundThrottling: false,
    },
  });

  // Stay on the app origin; anything else (linkified URLs, OAuth pages one
  // day) belongs in the real browser. Same-origin popups (game windows)
  // inherit the shell's chrome choices — without the override they'd get
  // Electron's default menu bar.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(APP_ORIGIN)) {
      // Only real web links go to the system browser. Chromium also routes
      // internal window requests here (a Document picture-in-picture
      // attempt arrives as about:blank), and handing those to the OS
      // produced a "cannot open about:blank" error dialog.
      if (/^https?:\/\//i.test(url)) {
        void shell.openExternal(url);
      }

      return { action: "deny" };
    }

    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true,
        backgroundColor: "#1e1f22",
      },
    };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(APP_ORIGIN)) {
      event.preventDefault();

      if (/^https?:\/\//i.test(url)) {
        void shell.openExternal(url);
      }
    }
  });

  // Electron ships no context menu at all, so right-click > Paste simply
  // didn't exist in the shell. Editable fields get the standard edit menu;
  // plain text selections get Copy. Images and call chips are left alone —
  // the page draws its own menus for those (params.mediaType/isEditable
  // keep us out of their way).
  mainWindow.webContents.on("context-menu", (_event, params) => {
    if (params.isEditable) {
      Menu.buildFromTemplate([
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll" },
      ]).popup();
    } else if (params.selectionText.trim() && params.mediaType === "none") {
      Menu.buildFromTemplate([{ role: "copy" }]).popup();
    }
  });

  void mainWindow.loadURL(APP_URL);
  mainWindow.on("focus", () => mainWindow?.flashFrame(false));
  // Closing hides to the tray (see closeToTrayEnabled); Quit really quits.
  mainWindow.on("close", (event) => {
    if (isQuitting || !tray || !closeToTrayEnabled()) {
      return;
    }

    event.preventDefault();
    mainWindow.hide();

    // Say so once, so nobody thinks Venpoint crashed or quit.
    if (!readShellSettings().trayHintShown) {
      writeShellSettings({ trayHintShown: true });

      try {
        new Notification({
          title: "Venpoint is still running",
          body: "It keeps running in the tray so messages and calls still reach you. Quit from the tray icon's menu.",
          icon: path.join(__dirname, "tray", "icon@2x.png"),
        }).show();
      } catch {
        // no notification support: nothing else to do
      }
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;

    if (toastWindow && !toastWindow.isDestroyed()) {
      toastWindow.close();
    }
  });
}

// ---------------------------------------------------------------------------
// Installer downloads (Settings → Account → Check for updates). The page asks
// for one installer link on this server; the shell downloads it with a save
// dialog, reports progress back, and afterwards can run it (Windows) or show
// it in its folder. Only /api/desktop/download/ links on the app origin are
// accepted, and only the file this session downloaded can be opened.
// ---------------------------------------------------------------------------
let pendingUpdateUrl = null;
let updateItem = null;
let updateSavedPath = null;

function sendUpdateProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("update:progress", payload);
  }
}

function watchUpdateDownloads() {
  session.defaultSession.on("will-download", (_event, item) => {
    // Any other download keeps Electron's default handling.
    if (!pendingUpdateUrl || item.getURL() !== pendingUpdateUrl) {
      return;
    }

    pendingUpdateUrl = null;
    updateItem = item;
    updateSavedPath = null;
    item.setSaveDialogOptions({
      title: "Save the Venpoint installer",
      defaultPath: path.join(app.getPath("downloads"), path.basename(item.getFilename())),
    });

    let lastSent = 0;
    item.on("updated", (_updateEvent, state) => {
      const now = Date.now();

      // A few updates a second is plenty for a progress bar.
      if (state === "progressing" && now - lastSent < 200) {
        return;
      }

      lastSent = now;
      sendUpdateProgress({
        state: "progressing",
        received: item.getReceivedBytes(),
        total: item.getTotalBytes(),
      });
    });
    item.once("done", (_doneEvent, state) => {
      const savePath = item.getSavePath();
      updateItem = null;

      if (state === "completed" && savePath) {
        updateSavedPath = savePath;

        // An AppImage must be executable to open with a double-click.
        if (process.platform === "linux" && /\.AppImage$/i.test(savePath)) {
          try {
            fs.chmodSync(savePath, 0o755);
          } catch {
            // the user can still mark it executable themselves
          }
        }
      }

      sendUpdateProgress({
        state,
        received: item.getReceivedBytes(),
        total: item.getTotalBytes(),
        ...(state === "completed" && savePath ? { fileName: path.basename(savePath) } : {}),
      });
    });
  });
}

ipcMain.handle("update:download", (event, rawUrl) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    return { ok: false, error: "Not allowed." };
  }

  let url;

  try {
    url = new URL(String(rawUrl), APP_ORIGIN);
  } catch {
    return { ok: false, error: "That is not an installer link." };
  }

  if (url.origin !== new URL(APP_ORIGIN).origin || !url.pathname.startsWith("/api/desktop/download/")) {
    return { ok: false, error: "That is not an installer link." };
  }

  if (updateItem && updateItem.getState() === "progressing") {
    return { ok: false, error: "A download is already running." };
  }

  pendingUpdateUrl = url.href;
  mainWindow.webContents.downloadURL(url.href);
  return { ok: true };
});

ipcMain.handle("update:cancel", (event) => {
  if (mainWindow && event.sender === mainWindow.webContents && updateItem) {
    updateItem.cancel();
  }
});

ipcMain.handle("update:show", (event) => {
  if (mainWindow && event.sender === mainWindow.webContents && updateSavedPath) {
    shell.showItemInFolder(updateSavedPath);
  }
});

// Windows: start the installer and quit so it can replace the app.
ipcMain.handle("update:open", async (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !updateSavedPath) {
    return { ok: false, error: "No downloaded installer to run." };
  }

  if (process.platform !== "win32" || !/\.exe$/i.test(updateSavedPath)) {
    shell.showItemInFolder(updateSavedPath);
    return { ok: true };
  }

  const failure = await shell.openPath(updateSavedPath);

  if (failure) {
    return { ok: false, error: `Could not start the installer: ${failure}` };
  }

  setTimeout(() => app.quit(), 1500);
  return { ok: true };
});

app.whenReady().then(() => {
  if (process.env.VENPOINT_DIAG === "1") {
    void runAppDiagnostic();
    return;
  }

  // The capture sink is built when a share starts and torn down when it
  // ends (setDisplayMediaRequestHandler / system-audio:stop-capture) —
  // never at launch, so simply running Venpoint leaves audio routing alone.
  void detectCaptureQuirks();

  watchUpdateDownloads();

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

  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      // The picker window opens at once with a spinner; enumerating sources
      // (thumbnails are slow with many windows) and, on Linux, building the
      // capture sink run meanwhile. Clicking Share used to sit silent for
      // the whole of that, which read as "the click didn't take".
      const audioSetup = ensureSystemAudioSource().catch(() => {});
      const sourcesPromise = getShareSources();
      // Under the PipeWire portal the OS dialog already made the choice;
      // showing our picker again would be a second, redundant prompt. The
      // same applies to the renderer's failure retry moments after a pick:
      // reuse the source the user just chose instead of asking twice.
      let chosenId;
      let rawAudio = null;

      if (USE_PIPEWIRE_CAPTURE) {
        chosenId = (await sourcesPromise)[0]?.id;
      } else if (lastPickedSourceId && Date.now() - lastPickedAt < 8000) {
        const sources = await sourcesPromise;
        chosenId = sources.some((c) => c.id === lastPickedSourceId) ? lastPickedSourceId : undefined;
      }

      if (!chosenId && !USE_PIPEWIRE_CAPTURE) {
        const infoPromise = sourcesPromise.then(async (sources) => ({ sources, audio: await pickerAudioInfo(sources) }));
        const picked = await pickShareSource(infoPromise);

        if (picked?.sourceId) {
          chosenId = picked.sourceId;
          rawAudio = picked.audio ?? null;
          lastPickedSourceId = chosenId;
          lastPickedAt = Date.now();
        }
      }

      const sources = await sourcesPromise;
      const source = sources.find((candidate) => candidate.id === chosenId);

      if (!source) {
        callback(null);
        return;
      }

      if (rawAudio) {
        // Remember the radio the user chose, not what this share degraded
        // to: picking a whole screen once must not switch later window
        // shares back to "everything".
        const remember = typeof rawAudio.selected === "string" ? rawAudio.selected : rawAudio.mode;

        if (typeof remember === "string") {
          writeShellSettings({ shareAudioMode: remember });
        }

        shareAudioChoice = await resolveAudioChoice(rawAudio, source.id);
        shareAudioLog("picker", {
          source: { id: source.id, name: source.name.slice(0, 60) },
          raw: rawAudio,
          resolved: shareAudioChoice,
          note: shareAudioFallbackNote,
          apps: pickerAudioApps.map((app) => ({ id: app.id, name: app.name, pids: app.pids })),
        });
      } else {
        shareAudioLog("picker-reused", { source: { id: source.id, name: source.name.slice(0, 60) }, choice: shareAudioChoice });
      }

      await audioSetup;
      await applyLinuxAudioChoice();

      const streams = { video: source };

      // Windows device loopback (everything) only when that is the choice
      // and audio was not explicitly declined; app-scoped audio arrives via
      // the native capture the renderer starts after the pick.
      if (process.platform === "win32" && request.audioRequested !== false && shareAudioChoice.mode === "all") {
        streams.audio = "loopback";
      }

      callback(streams);
    } catch (error) {
      console.error("Display media request failed:", error);
      callback(null);
    }
  });

  createTray();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Any real quit (tray menu, OS logout or shutdown, the installer) must get
// past the close-to-tray handler.
app.on("before-quit", () => {
  isQuitting = true;
});

app.on("will-quit", () => {
  stopNativeAudioWorker();
  removeSystemAudioSource();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
