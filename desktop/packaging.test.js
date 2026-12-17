// Every local module the shell requires at runtime must be in the
// electron-builder "files" whitelist, or the packaged app dies on its first
// require before any window appears (desktop 0.1.7 shipped that way).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const root = __dirname;
const files = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).build.files;

function packaged(relative) {
  return files.some((pattern) => {
    if (pattern.endsWith("/**")) {
      return relative.startsWith(pattern.slice(0, -2));
    }

    if (pattern.includes("*")) {
      const re = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$");
      return re.test(relative);
    }

    return relative === pattern;
  });
}

function localRequires(relative) {
  const source = fs.readFileSync(path.join(root, relative), "utf8");
  const found = [];

  for (const match of source.matchAll(/require\((?:"|')(\.\.?\/[^"']+)(?:"|')\)/g)) {
    found.push(path.posix.normalize(path.posix.join(path.posix.dirname(relative), match[1])));
  }

  return found;
}

test("entry points are packaged", () => {
  for (const entry of ["main.js", "preload.js", "audio-worker.js", "picker/preload.js", "picker/picker.html", "toast/preload.js", "toast/toast.html", "tray/icon.png", "tray/icon@2x.png", "tray/icon-unread.png", "tray/icon-unread@2x.png"]) {
    assert.ok(packaged(entry), `${entry} missing from build.files`);
  }
});

test("every local require of a packaged file is itself packaged", () => {
  const seen = new Set();
  const queue = ["main.js", "preload.js", "audio-worker.js", "picker/preload.js"];

  while (queue.length > 0) {
    const file = queue.shift();

    if (seen.has(file)) {
      continue;
    }

    seen.add(file);

    for (const dependency of localRequires(file)) {
      assert.ok(fs.existsSync(path.join(root, dependency)), `${file} requires ${dependency}, which does not exist`);
      assert.ok(packaged(dependency), `${file} requires ${dependency}, but build.files does not include it`);
      queue.push(dependency);
    }
  }

  assert.ok(seen.has("share-audio.js"), "expected to have walked into share-audio.js");
});

// A bad edit once removed createWindow and the display-media handler from
// main.js while leaving it syntactically valid; the app then started with
// no window. Pin the shell's load-bearing definitions.
test("main.js keeps its load-bearing definitions", () => {
  const main = fs.readFileSync(path.join(root, "main.js"), "utf8");

  for (const needle of [
    "function createWindow(",
    "setDisplayMediaRequestHandler(",
    "function pickShareSource(",
    'ipcMain.handle("system-audio:start-capture"',
    'ipcMain.handle("system-audio:stop-capture"',
    'ipcMain.handle("system-audio:status"',
    'ipcMain.handle("system-audio:diagnose"',
    'ipcMain.handle("ptt:set-key"',
    "app.whenReady().then(",
    "function createTray(",
    "function showMainWindow(",
    "requestSingleInstanceLock(",
    'app.on("before-quit"',
    "WebRtcAllowInputVolumeAdjustment",
  ]) {
    assert.ok(main.includes(needle), `main.js lost ${needle}`);
  }
});
