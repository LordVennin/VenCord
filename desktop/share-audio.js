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

// Distinct apps currently holding a playback stream, for the picker's
// "only these apps" list. Our own process tree and PulseAudio's internal
// combine streams never appear.
function audioApps(inputs, ownPids) {
  const byPid = new Map();

  for (const input of inputs) {
    if (input.pid === null || input.isCombine || ownPids.has(input.pid)) {
      continue;
    }

    const label = input.name || input.binary || `pid ${input.pid}`;
    const existing = byPid.get(input.pid);

    if (!existing) {
      byPid.set(input.pid, { pid: input.pid, name: label, playing: !input.corked });
    } else if (!input.corked) {
      existing.playing = true;
    }
  }

  return [...byPid.values()].sort((a, b) => Number(b.playing) - Number(a.playing) || a.name.localeCompare(b.name));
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
function normalizeAudioChoice(raw, fallbackMode = "all") {
  const mode = ["all", "window", "apps", "none"].includes(raw?.mode) ? raw.mode : fallbackMode;
  const pids = Array.isArray(raw?.pids) ? raw.pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0) : [];

  if (mode === "apps" && pids.length === 0) {
    return { mode: "none", pids: [] };
  }

  return { mode, pids: mode === "apps" ? pids : [] };
}

module.exports = { parseSinkInputs, audioApps, nativeHandleFromSourceId, parseNetWmPid, normalizeAudioChoice };
