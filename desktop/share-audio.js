// Pure helpers for per-app share audio: parsing the sound server's stream
// listing (Linux), picking apart capturer source ids, and reading a window's
// process id out of xprop output. Kept free of Electron so they unit-test.

// `pactl list sink-inputs` → one record per stream.
function parseSinkInputs(listing) {
  const inputs = [];

  for (const block of String(listing).split(/^Sink Input #/m).slice(1)) {
    const index = /^(\d+)/.exec(block)?.[1];

    if (!index) {
      continue;
    }

    const prop = (name) => new RegExp(`${name.replace(/\./g, "\\.")} = "([^"]*)"`).exec(block)?.[1];
    const pidText = prop("application.process.id");
    inputs.push({
      index,
      pid: pidText !== undefined ? Number(pidText) : null,
      sink: /Sink:\s*(\d+)/.exec(block)?.[1] ?? null,
      name: prop("application.name") ?? null,
      binary: prop("application.process.binary") ?? null,
      media: prop("media.name") ?? null,
      corked: /Corked:\s*yes/.test(block),
      isCombine: /module-combine-sink/.test(block),
    });
  }

  return inputs;
}

// The given pids plus every descendant, from a parent→children map. Audio
// rarely comes from an app's main process: browsers play from a sandboxed
// utility child, games from a wine preloader under a launcher — so "this
// app" always means its whole process tree.
function processTree(roots, byParent) {
  const tree = new Set();
  const queue = [];

  for (const root of roots) {
    const pid = Number(root);

    if (Number.isInteger(pid) && pid > 0 && !tree.has(pid)) {
      tree.add(pid);
      queue.push(pid);
    }
  }

  while (queue.length > 0) {
    for (const child of byParent.get(queue.shift()) ?? []) {
      if (!tree.has(child)) {
        tree.add(child);
        queue.push(child);
      }
    }
  }

  return tree;
}

// Distinct apps currently holding a playback stream, for the picker's
// "only these apps" list — grouped by executable, since one app's streams
// come from several processes (and two Firefox-family browsers both call
// themselves "Firefox": the binary tells LibreWolf and Firefox apart, and
// the label shows it when names collide). Our own process tree and
// PulseAudio's internal combine streams never appear.
function audioApps(inputs, ownPids) {
  const groups = new Map();
  // A stream without a binary property still belongs to the executable
  // its sibling streams (same pid) reported.
  const binaryByPid = new Map();

  for (const input of inputs) {
    if (input.pid !== null && input.binary) {
      binaryByPid.set(input.pid, input.binary);
    }
  }

  for (const input of inputs) {
    if (input.pid === null || input.isCombine || ownPids.has(input.pid)) {
      continue;
    }

    const binary = input.binary || binaryByPid.get(input.pid) || null;
    const id = binary ? `bin:${binary}` : `pid:${input.pid}`;
    const name = input.name || binary || `pid ${input.pid}`;
    const existing = groups.get(id);

    if (!existing) {
      groups.set(id, { id, name, binary, pids: [input.pid], playing: !input.corked });
    } else {
      if (!existing.pids.includes(input.pid)) {
        existing.pids.push(input.pid);
      }

      if (!input.corked) {
        existing.playing = true;
      }
    }
  }

  const apps = [...groups.values()];
  const nameCounts = new Map();

  for (const app of apps) {
    nameCounts.set(app.name, (nameCounts.get(app.name) ?? 0) + 1);
  }

  for (const app of apps) {
    if ((nameCounts.get(app.name) ?? 0) > 1 && app.binary) {
      app.name = `${app.name} (${app.binary})`;
    }
  }

  return apps.sort((a, b) => Number(b.playing) - Number(a.playing) || a.name.localeCompare(b.name));
}

// Does a stream belong to the chosen apps? By process tree (pid or any
// descendant of a chosen pid) or by executable name.
function streamMatchesChoice(input, tree, binaries) {
  if (input.pid !== null && tree.has(input.pid)) {
    return true;
  }

  return Boolean(input.binary) && binaries.has(input.binary);
}

// Electron source ids look like "window:1234567:0" / "screen:0:0"; the
// middle field is the native handle (HWND on Windows, X11 window id on X11).
function nativeHandleFromSourceId(sourceId) {
  const match = /^window:(\d+):/.exec(String(sourceId ?? ""));
  return match ? Number(match[1]) : null;
}

// `xprop -id <xid> _NET_WM_PID` → "_NET_WM_PID(CARDINAL) = 4242"
function parseNetWmPid(output) {
  const match = /_NET_WM_PID\(CARDINAL\)\s*=\s*(\d+)/.exec(String(output ?? ""));
  return match ? Number(match[1]) : null;
}

// Normalise whatever the picker sent into a choice the shell can act on.
// `apps` are ids from audioApps ("bin:firefox" / "pid:4242"), resolved
// against the list the picker was shown; legacy `pids` are accepted too.
function normalizeAudioChoice(raw, fallbackMode = "all", knownApps = []) {
  const mode = ["all", "window", "apps", "none"].includes(raw?.mode) ? raw.mode : fallbackMode;
  const pids = new Set(
    Array.isArray(raw?.pids) ? raw.pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0) : []
  );
  const binaries = new Set();

  if (Array.isArray(raw?.apps)) {
    for (const id of raw.apps) {
      const app = knownApps.find((candidate) => candidate.id === id);

      if (!app) {
        continue;
      }

      for (const pid of app.pids) {
        pids.add(pid);
      }

      if (app.binary) {
        binaries.add(app.binary);
      }
    }
  }

  if (mode === "apps" && pids.size === 0 && binaries.size === 0) {
    return { mode: "none", pids: [], binaries: [] };
  }

  return { mode, pids: mode === "apps" ? [...pids] : [], binaries: mode === "apps" ? [...binaries] : [] };
}

module.exports = {
  parseSinkInputs,
  audioApps,
  processTree,
  streamMatchesChoice,
  nativeHandleFromSourceId,
  parseNetWmPid,
  normalizeAudioChoice,
};
