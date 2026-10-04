// Re-rendering while a pointer is down swallows the in-flight click: the
// full-rebuild renderers replace the element under the cursor before
// mouseup, so the browser never dispatches the click — felt as "you have
// to click twice". Background triggers (focus marking a conversation read,
// speaker changes rebuilding the call bar, polls) made this a lottery.
//
// Renderers call guardRender(key, rerun) at their top: while a press is in
// progress the render is queued instead, and flushed one macrotask after
// the pointer is released — which lands after the click event dispatches.
//
// The guard must never wedge. Only a primary-button press can produce a
// click worth protecting, and several presses never report a release to
// the page at all: a right-click whose native context menu (the shell's
// Cut/Copy/Paste, or the browser's) takes the mouseup, or a press that
// turns into a drag. Each of those used to park every render — your own
// just-sent message included — until the next click anywhere. They now
// release the guard, and a long-held press times out as a backstop.

let pressStartedAt: number | null = null;
let backstopTimer: number | null = null;
const queued = new Map<string, () => void>();
// Nobody holds a click this long; a drag-resize that does merely gets its
// element rebuilt mid-drag, which beats hiding messages.
const PRESS_MAX_MS = 5000;

function release(): void {
  pressStartedAt = null;

  if (backstopTimer !== null) {
    clearTimeout(backstopTimer);
    backstopTimer = null;
  }

  flushSoon();
}

// A queued render must not wait for the next render attempt to notice the
// press has gone stale: flush it when the press hits its time limit.
function armBackstop(): void {
  if (backstopTimer !== null || pressStartedAt === null) {
    return;
  }

  const remaining = Math.max(0, pressStartedAt + PRESS_MAX_MS - Date.now());
  backstopTimer = window.setTimeout(() => {
    backstopTimer = null;
    release();
  }, remaining);
}

function flushSoon(): void {
  if (queued.size === 0) {
    return;
  }

  setTimeout(() => {
    const jobs = [...queued.values()];
    queued.clear();

    for (const job of jobs) {
      job();
    }
  }, 0);
}

window.addEventListener(
  "pointerdown",
  (event) => {
    // Secondary/middle buttons never click; a right-button press whose menu
    // swallows the release was the classic way to wedge the guard.
    if (event.button === 0) {
      pressStartedAt = Date.now();
    }
  },
  true
);

for (const type of ["pointerup", "pointercancel"]) {
  window.addEventListener(type, release, true);
}

// A context menu or a drag takes over the gesture; no pointerup follows.
for (const type of ["contextmenu", "dragstart"]) {
  window.addEventListener(type, release, true);
}

// A press that never reports its release (pointer left the window, window
// lost focus mid-drag) must not wedge rendering forever.
window.addEventListener("blur", release);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    release();
  }
});

/**
 * True = a press is in progress and `rerun` has been queued for after the
 * click completes; the caller should return without rendering.
 */
export function guardRender(key: string, rerun: () => void): boolean {
  if (pressStartedAt === null) {
    return false;
  }

  if (Date.now() - pressStartedAt > PRESS_MAX_MS) {
    // Lost release: stop guarding and let this render through.
    pressStartedAt = null;
    return false;
  }

  queued.set(key, rerun);
  armBackstop();
  return true;
}
