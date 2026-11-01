const assert = require("node:assert/strict");
const { test } = require("node:test");
const { parseSinkInputs, audioApps, processTree, streamMatchesChoice, nativeHandleFromSourceId, parseNetWmPid, normalizeAudioChoice } = require("./share-audio.js");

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

test("app list groups by executable, excludes our tree and combine streams, names by app or binary", () => {
  const apps = audioApps(parseSinkInputs(LISTING), new Set([77]));
  assert.deepEqual(apps, [
    { id: "bin:firefox", name: "Firefox", binary: "firefox", pids: [2001], playing: true },
    { id: "bin:wine64-preloader", name: "wine64-preloader", binary: "wine64-preloader", pids: [3002], playing: true },
  ]);
  assert.deepEqual(audioApps([], new Set()), []);
});

test("two browsers both named Firefox are told apart by binary, and their several processes merge", () => {
  const inputs = [
    { index: "1", pid: 500, sink: "3", name: "Firefox", binary: "librewolf", corked: false, isCombine: false },
    { index: "2", pid: 501, sink: "3", name: "Firefox", binary: "librewolf", corked: true, isCombine: false },
    { index: "3", pid: 700, sink: "3", name: "Firefox", binary: "firefox", corked: false, isCombine: false },
  ];
  const apps = audioApps(inputs, new Set());
  assert.deepEqual(apps.map((a) => [a.id, a.name, a.pids]), [
    ["bin:firefox", "Firefox (firefox)", [700]],
    ["bin:librewolf", "Firefox (librewolf)", [500, 501]],
  ]);
});

test("process tree: chosen pid plus all descendants; streams match by tree or binary", () => {
  const byParent = new Map([[1, [100, 200]], [100, [110, 120]], [120, [121]], [200, [210]]]);
  assert.deepEqual([...processTree([100], byParent)].sort((a, b) => a - b), [100, 110, 120, 121]);
  assert.deepEqual([...processTree(["200", 0, -1, "x"], byParent)], [200, 210]);
  const tree = processTree([100], byParent);
  const binaries = new Set(["wine64-preloader"]);
  assert.equal(streamMatchesChoice({ pid: 121, binary: "librewolf" }, tree, binaries), true); // grandchild of the window's pid
  assert.equal(streamMatchesChoice({ pid: 210, binary: "firefox" }, tree, binaries), false); // another app
  assert.equal(streamMatchesChoice({ pid: 999, binary: "wine64-preloader" }, tree, binaries), true); // chosen by executable
  assert.equal(streamMatchesChoice({ pid: null, binary: null }, tree, binaries), false);
});

test("source ids and xprop output", () => {
  assert.equal(nativeHandleFromSourceId("window:1054466:0"), 1054466);
  assert.equal(nativeHandleFromSourceId("screen:0:0"), null);
  assert.equal(nativeHandleFromSourceId(undefined), null);
  assert.equal(parseNetWmPid("_NET_WM_PID(CARDINAL) = 4242\n"), 4242);
  assert.equal(parseNetWmPid("_NET_WM_PID:  not found."), null);
});

test("audio choice normalisation", () => {
  const known = [{ id: "bin:librewolf", binary: "librewolf", pids: [500, 501] }, { id: "pid:42", binary: null, pids: [42] }];
  assert.deepEqual(normalizeAudioChoice({ mode: "apps", pids: ["2001", 3002, "x", -1] }), { mode: "apps", pids: [2001, 3002], binaries: [] });
  assert.deepEqual(normalizeAudioChoice({ mode: "apps", apps: ["bin:librewolf", "pid:42", "bin:unknown"] }, "all", known), { mode: "apps", pids: [500, 501, 42], binaries: ["librewolf"] });
  assert.deepEqual(normalizeAudioChoice({ mode: "apps", pids: [], apps: [] }), { mode: "none", pids: [], binaries: [] });
  assert.deepEqual(normalizeAudioChoice({ mode: "window", pids: [5] }), { mode: "window", pids: [], binaries: [] });
  assert.deepEqual(normalizeAudioChoice({ mode: "bogus" }), { mode: "all", pids: [], binaries: [] });
  assert.deepEqual(normalizeAudioChoice(null, "none"), { mode: "none", pids: [], binaries: [] });
});
