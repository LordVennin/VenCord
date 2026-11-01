// Diagnostic for the Windows per-app audio path, run on a Windows CI
// runner (no installer involved). Answers, with evidence:
//   1. Does the number in a desktopCapturer window source id resolve, via
//      the addon's windowPid, to the owning process? (Checked against our
//      own window, whose pid we know.)
//   2. Does listAudioSessions work on this machine?
//   3. Does process-loopback capture start in exclude mode and in include
//      mode, or with which error?
const { app, BrowserWindow, desktopCapturer } = require("electron");
const path = require("node:path");

const addonPath = path.join(__dirname, "..", "native", "build", "Release", "venpoint_audio.node");
const out = (label, value) => console.log(`DIAG ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);

async function tryCapture(addon, target) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;

        try {
          addon.stop();
        } catch {
          // ignore
        }

        resolve(result);
      }
    };
    const timer = setTimeout(() => finish({ ok: false, reason: "no live sentinel within 5s" }), 5000);
    const started = addon.start(
      target,
      (samples) => {
        if (samples.length === 0) {
          clearTimeout(timer);
          finish({ ok: true, reason: "live" });
        }
      },
      (message) => {
        clearTimeout(timer);
        finish({ ok: false, reason: message });
      }
    );

    if (!started) {
      clearTimeout(timer);
      finish({ ok: false, reason: "start() returned false" });
    }
  });
}

app.whenReady().then(async () => {
  let addon = null;

  try {
    addon = require(addonPath);
    out("addon", { loaded: true, exports: Object.keys(addon) });
  } catch (error) {
    out("addon", { loaded: false, error: error.message });
  }

  const win = new BrowserWindow({ width: 400, height: 300, title: "VENPOINT-DIAG-WINDOW", show: true });
  await win.loadURL("data:text/html,<title>VENPOINT-DIAG-WINDOW</title><h1>diag</h1>");
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const sources = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 1, height: 1 } });
  out("sources", sources.map((s) => ({ id: s.id, name: s.name.slice(0, 40) })));
  const ours = sources.find((s) => s.name.includes("VENPOINT-DIAG-WINDOW"));
  out("ourPid", process.pid);
  out("ourWindowNativeHandle", win.getNativeWindowHandle().readBigUInt64LE ? Number(win.getNativeWindowHandle().readBigUInt64LE(0)) : null);

  if (ours && addon?.windowPid) {
    const handle = Number(/^window:(\d+):/.exec(ours.id)?.[1]);
    const pid = addon.windowPid(handle);
    out("windowPidForOurSource", { sourceId: ours.id, handle, pid, matchesOurPid: pid === process.pid });

    for (const s of sources.filter((x) => x.id.startsWith("window:")).slice(0, 8)) {
      const h = Number(/^window:(\d+):/.exec(s.id)?.[1]);
      out("windowPid", { name: s.name.slice(0, 30), handle: h, pid: addon.windowPid(h) });
    }
  } else {
    out("windowPidForOurSource", { found: Boolean(ours), hasWindowPid: Boolean(addon?.windowPid) });
  }

  if (addon?.listAudioSessions) {
    try {
      out("audioSessions", addon.listAudioSessions());
    } catch (error) {
      out("audioSessions", { error: error.message });
    }
  }

  if (addon?.start) {
    out("captureExclude", await tryCapture(addon, { mode: "exclude", pid: process.pid }));
    out("captureIncludeSelf", await tryCapture(addon, { mode: "include", pid: process.pid }));
    out("captureLegacyNumber", await tryCapture(addon, process.pid));
  }

  app.exit(0);
});
