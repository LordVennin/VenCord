// Re-rendering while a pointer is down swallows the in-flight click: the
// full-rebuild renderers replace the element under the cursor before
// mouseup, so the browser never dispatches the click — felt as "you have
// to click twice". Background triggers (focus marking a conversation read,
// speaker changes rebuilding the call bar, polls) made this a lottery.
//
// Renderers call guardRender(key, rerun) at their top: while a press is in
// progress the render is queued instead, and flushed one macrotask after
// the pointer is released — which lands after the click event dispatches.

let pointerDown = false;
const queued = new Map<string, () => void>();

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

for (const type of ["pointerdown"]) {
  window.addEventListener(type, () => {
    pointerDown = true;
  }, true);
}

for (const type of ["pointerup", "pointercancel"]) {
  window.addEventListener(type, () => {
    pointerDown = false;
    flushSoon();
  }, true);
}

// A press that never reports its release (pointer left the window, window
// lost focus mid-drag) must not wedge rendering forever.
window.addEventListener("blur", () => {
  pointerDown = false;
  flushSoon();
});

/**
 * True = a press is in progress and `rerun` has been queued for after the
 * click completes; the caller should return without rendering.
 */
export function guardRender(key: string, rerun: () => void): boolean {
  if (!pointerDown) {
    return false;
  }

  queued.set(key, rerun);
  return true;
}
