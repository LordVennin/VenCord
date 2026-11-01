// Hosts the Windows process-loopback capture (native addon) in a utility
// process, so a crash in COM/driver land kills this process instead of the
// app. The main process hands over one end of a MessageChannel that is wired
// straight to the renderer; PCM flows over it without a main-process hop
// (structured-clone copy, ~192 KB/s at 48 kHz stereo 16-bit).
//
// Protocol (parentPort):
//   {type:"start", target, addonPath} + [rendererPort]
//     target: { mode: "exclude", pid: <our pid> } for all system audio, or
//             { mode: "include", pid } for one app's process tree only
//   {type:"stop"}  -> native stop + exit (main also kills us as a backstop)
// To the renderer port:
//   {type:"live"}                 capture engine is running (may be silent)
//   {type:"pcm", samples}         Int16Array, interleaved stereo @ 48 kHz
//   {type:"error", message}       fatal; no more pcm will follow
let native = null;
let rendererPort = null;

function send(message) {
  try {
    rendererPort?.postMessage(message);
  } catch {
    // renderer went away; nothing to report to
  }
}

process.parentPort.on("message", (event) => {
  const message = event.data ?? {};

  if (message.type === "start") {
    rendererPort = event.ports[0] ?? null;
    rendererPort?.start();

    try {
      native = require(message.addonPath);
    } catch (error) {
      send({ type: "error", message: `native module load failed: ${error.message}` });
      return;
    }

    if (typeof native.start !== "function") {
      send({ type: "error", message: "native module exports no start (non-Windows build)" });
      return;
    }

    native.start(
      message.target ?? { mode: "exclude", pid: message.excludePid },
      (samples) => {
        if (samples.length === 0) {
          send({ type: "live" });
        } else {
          send({ type: "pcm", samples });
        }
      },
      (text) => send({ type: "error", message: text }),
    );
  } else if (message.type === "stop") {
    try {
      native?.stop();
    } catch {
      // native teardown failure is irrelevant; the process exits either way
    }

    process.exit(0);
  }
});
