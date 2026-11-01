const assert = require("node:assert/strict");
const { test } = require("node:test");
const { parseSinkInputs, audioApps, nativeHandleFromSourceId, parseNetWmPid, normalizeAudioChoice } = require("./share-audio.js");

const LISTING = `Sink Input #41
\tDriver: protocol-native.c
\tSink: 3
\tCorked: no
\tProperties:
\t\tapplication.name = "Firefox"
\t\tapplication.process.id = "2001"
\t\tapplication.process.binary = "firefox"
\t\tmedia.name = "AudioStream"
Sink Input #42
\tSink: 3
\tCorked: yes
\tProperties:
\t\tapplication.name = "Firefox"
\t\tapplication.process.id = "2001"
Sink Input #43
\tSink: 1
\tCorked: no
\tProperties:
\t\tapplication.process.id = "3002"
\t\tapplication.process.binary = "wine64-preloader"
Sink Input #44
\tSink: 3
\tCorked: no
\tProperties:
\t\tapplication.name = "Venpoint"
\t\tapplication.process.id = "77"
Sink Input #45
\tSink: 1
\tCorked: no
\tProperties:
\t\tmodule-combine-sink
\t\tapplication.name = "PulseAudio combine"
`;

test("parses every stream with pid, sink, names and corked state", () => {
  const inputs = parseSinkInputs(LISTING);
  assert.equal(inputs.length, 5);
  assert.deepEqual(inputs[0], { index: "41", pid: 2001, sink: "3", name: "Firefox", binary: "firefox", media: "AudioStream", corked: false, isCombine: false });
  assert.equal(inputs[1].corked, true);
  assert.equal(inputs[2].name, null);
  assert.equal(inputs[4].isCombine, true);
});

test("app list groups by pid, excludes our tree and combine streams, names by app or binary", () => {
  const apps = audioApps(parseSinkInputs(LISTING), new Set([77]));
  assert.deepEqual(apps, [
    { pid: 2001, name: "Firefox", playing: true },
    { pid: 3002, name: "wine64-preloader", playing: true },
  ]);
  assert.deepEqual(audioApps([], new Set()), []);
});

test("source ids and xprop output", () => {
  assert.equal(nativeHandleFromSourceId("window:1054466:0"), 1054466);
  assert.equal(nativeHandleFromSourceId("screen:0:0"), null);
  assert.equal(nativeHandleFromSourceId(undefined), null);
  assert.equal(parseNetWmPid("_NET_WM_PID(CARDINAL) = 4242\n"), 4242);
  assert.equal(parseNetWmPid("_NET_WM_PID:  not found."), null);
});

test("audio choice normalisation", () => {
  assert.deepEqual(normalizeAudioChoice({ mode: "apps", pids: ["2001", 3002, "x", -1] }), { mode: "apps", pids: [2001, 3002] });
  assert.deepEqual(normalizeAudioChoice({ mode: "apps", pids: [] }), { mode: "none", pids: [] });
  assert.deepEqual(normalizeAudioChoice({ mode: "window", pids: [5] }), { mode: "window", pids: [] });
  assert.deepEqual(normalizeAudioChoice({ mode: "bogus" }), { mode: "all", pids: [] });
  assert.deepEqual(normalizeAudioChoice(null, "none"), { mode: "none", pids: [] });
});
