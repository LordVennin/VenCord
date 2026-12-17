import { LocalAudioTrack, RemoteAudioTrack, Room, RoomEvent, ScreenSharePresets, Track } from "livekit-client";
import { guardRender } from "./pointer-guard.ts";

// Voice calls through the LiveKit SFU. This module owns all call state and
// renders its own DOM subtree: speaking indicators and track changes update
// several times a second, far too often for the app-wide re-render — so the
// call bar patches itself in place, and only join/leave (which change the
// header button and layout) escalate to a full render via onMajorChange.
//
// The bar is split into slots with different lifetimes:
//   chips + controls  -> rebuilt on every event (cheap, stateless)
//   device pickers    -> rebuilt only when toggled (an open <select> must
//                        not be yanked out from under the user)
//   screen share      -> rebuilt only when the TRACK changes; the <video>
//                        element is attached exactly once per track, because
//                        re-attaching forces a wait for the next keyframe —
//                        that was visible as a black flicker every time the
//                        speaking indicator updated.
//
// Media is DTLS-SRTP encrypted client<->SFU; the server forwards packets and
// never records. (Full E2EE via insertable streams is a planned follow-up.)

type CallHooks = {
  onMajorChange: () => void;
  // The room disconnected (leave, drop, or alone-timeout). `remaining` is
  // who was still in the room at that moment, straight from the SFU
  // session — authoritative, unlike the room listing, which trails
  // participant changes by seconds. Empty means the call is over.
  onLeft: (conversationKey: string, remaining: string[]) => void;
  avatarFor: (username: string) => HTMLElement;
  openConversation: (key: string) => void;
  labelFor: (conversationKey: string) => string;
};

const MIC_DEVICE_KEY = "venpoint.call.mic";
const OUTPUT_DEVICE_KEY = "venpoint.call.output";

let hooks: CallHooks | null = null;
let active: { conversationKey: string; room: Room } | null = null;
let audioSink: HTMLElement | null = null;
let lastError = "";

let mountedBar: HTMLElement | null = null;
let errorSlot: HTMLElement | null = null;
let chipsSlot: HTMLElement | null = null;
let controlsSlot: HTMLElement | null = null;
let devicesSlot: HTMLElement | null = null;
let shareSlot: HTMLElement | null = null;
let showDevices = false;
// One panel per live share track, keyed by track sid. Panels (and their
// <video> elements) are created once per track and never rebuilt by the
// per-event refresh — recreating a playing <video> waits for a keyframe,
// which shows as a black flash.
const sharePanels = new Map<
  string,
  { panel: HTMLElement; meta: HTMLElement; volume: HTMLElement; hint: HTMLElement; fsButton: HTMLElement }
>();

// The enter/exit glyph on every panel's fullscreen button tracks reality.
document.addEventListener("fullscreenchange", () => {
  for (const entry of sharePanels.values()) {
    const isFullscreen = document.fullscreenElement === entry.panel;
    entry.fsButton.textContent = isFullscreen ? "\u2924" : "\u26f6";
    entry.fsButton.setAttribute("title", isFullscreen ? "Exit fullscreen (or click the video)" : "Fullscreen (double-click the video works too)");
  }
});
// Per-user VOICE volume, set by right-clicking a participant chip. Persisted
// per username across calls and applied automatically when their mic track
// arrives.
const USER_VOLUMES_KEY = "venpoint.call.uservolumes";

function loadUserVolumes(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(USER_VOLUMES_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function saveUserVolume(username: string, volume: number): void {
  try {
    const all = loadUserVolumes();
    all[username] = volume;
    localStorage.setItem(USER_VOLUMES_KEY, JSON.stringify(all));
  } catch {
    // per-browser convenience only
  }
}

function micTrackFor(identity: string): RemoteAudioTrack | null {
  if (!active) {
    return null;
  }

  const participant = [...active.room.remoteParticipants.values()].find((candidate) => candidate.identity === identity);
  const track = participant?.getTrackPublication(Track.Source.Microphone)?.track;
  return track instanceof RemoteAudioTrack ? track : null;
}

let volumePopover: HTMLElement | null = null;

function closeVolumePopover(): void {
  volumePopover?.remove();
  volumePopover = null;
}

// Chromium pauses off-screen/occluded videos; on some setups they fail to
// resume when the window comes back. Nudge every share video on focus.
function nudgeShareVideos(): void {
  for (const video of document.querySelectorAll<HTMLVideoElement>(".screen-share-video")) {
    if (video.paused) {
      void video.play().catch(() => {});
    }
  }
}

window.addEventListener("focus", nudgeShareVideos);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    nudgeShareVideos();
  }
});

// Focus events only help when the window comes BACK; on Windows a share can
// wedge while the app sits behind a game (decode stalls, currentTime stops
// advancing). A watchdog ticks during calls: paused videos get play(), and
// one whose clock froze for two ticks gets its stream rebound — the same
// recovery minimize/restore performs, without the user doing it.
const shareStallState = new WeakMap<HTMLVideoElement, { time: number; strikes: number }>();
let stallWatchdog: number | null = null;

function watchShareStalls(): void {
  for (const video of document.querySelectorAll<HTMLVideoElement>(".screen-share-video")) {
    if (video.paused) {
      void video.play().catch(() => {});
      continue;
    }

    const state = shareStallState.get(video) ?? { time: -1, strikes: 0 };

    if (video.readyState >= 2 && video.currentTime === state.time) {
      state.strikes += 1;

      if (state.strikes >= 2) {
        const stream = video.srcObject;
        video.srcObject = null;
        video.srcObject = stream;
        void video.play().catch(() => {});
        state.strikes = 0;
      }
    } else {
      state.strikes = 0;
    }

    state.time = video.currentTime;
    shareStallState.set(video, state);
  }
}

function startStallWatchdog(): void {
  if (stallWatchdog === null) {
    stallWatchdog = window.setInterval(watchShareStalls, 4000);
  }
}

function stopStallWatchdog(): void {
  if (stallWatchdog !== null) {
    window.clearInterval(stallWatchdog);
    stallWatchdog = null;
  }
}

document.addEventListener("click", (event) => {
  if (volumePopover && !volumePopover.contains(event.target as Node)) {
    closeVolumePopover();
  }
});

function openUserVolumePopover(identity: string, anchor: DOMRect): void {
  closeVolumePopover();
  const track = micTrackFor(identity);

  if (!track) {
    return;
  }

  const current = loadUserVolumes()[identity] ?? 1;
  const label = el("div", "meta", `${identity}: ${Math.round(current * 100)}%`);
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "0";
  slider.max = "100";
  slider.value = String(Math.round(current * 100));
  slider.addEventListener("input", () => {
    const volume = Number(slider.value) / 100;
    track.setVolume(volume);
    saveUserVolume(identity, volume);
    label.textContent = `${identity}: ${slider.value}%`;
  });

  volumePopover = el("div", "user-volume-popover", label, slider);
  volumePopover.style.left = `${Math.min(anchor.left, window.innerWidth - 190)}px`;
  volumePopover.style.top = `${anchor.bottom + 6}px`;
  document.body.append(volumePopover);
}

// Chosen share volume per participant identity, kept for the whole call so a
// re-share comes back at the level the viewer already picked.
const shareVolumes = new Map<string, number>();
// Streams are OPT-IN: nobody's bandwidth is spent on a stream they did not
// join. This set holds the identities the viewer chose to watch; joining
// once sticks for the call (a re-share by the same person auto-plays).
const watchedShares = new Set<string>();

// Deafen: silence every remote voice and stream locally (Discord-style).
// All playback flows through the hidden audio sink, so muting its elements
// covers voices, share audio, and anything attached later; the chime is
// guarded separately. Deafening also mutes the mic — being able to talk to
// people you can't hear is never what anyone means by it.
let deafened = false;
let micWasOnBeforeDeafen = false;

function applyDeafen(): void {
  for (const element of audioSink?.querySelectorAll("audio") ?? []) {
    element.muted = deafened;
  }
}

// Exposed call-audio controls, shared by the in-call bar and the shell's
// top-bar icons. No-ops outside a call; both refresh the bar AND signal a
// major change so the top bar re-renders with the new state.
export function callAudioState(): { inCall: boolean; micOn: boolean; deafened: boolean } {
  return {
    inCall: Boolean(active),
    micOn: active?.room.localParticipant.isMicrophoneEnabled ?? false,
    deafened,
  };
}

export async function toggleCallMute(): Promise<void> {
  const room = active?.room;

  if (!room) {
    return;
  }

  // Under push-to-talk the button is a hard mute the key cannot open.
  if (pttActive()) {
    pttHardMuted = !pttHardMuted;
    await syncPttMic();
    return;
  }

  try {
    await room.localParticipant.setMicrophoneEnabled(!room.localParticipant.isMicrophoneEnabled);
  } finally {
    refreshBar();
    hooks?.onMajorChange();
  }
}

export function toggleCallDeafen(): void {
  const room = active?.room;

  if (!room) {
    return;
  }

  deafened = !deafened;
  applyDeafen();

  const after = () => {
    if (pttActive()) {
      void syncPttMic();
    }

    refreshBar();
    hooks?.onMajorChange();
  };

  if (deafened) {
    micWasOnBeforeDeafen = pttActive() ? true : room.localParticipant.isMicrophoneEnabled;
    void room.localParticipant.setMicrophoneEnabled(false).then(after, after);
  } else if (micWasOnBeforeDeafen) {
    void room.localParticipant.setMicrophoneEnabled(true).then(after, after);
  } else {
    after();
  }
}

// Soft two-note cue when someone starts streaming (or is found streaming on
// join); silent failure under autoplay policies.
// One tiny synth for every cue. Each cue keeps a window counter so tests
// can assert it fired without listening to actual audio; deafen silences
// them all. Distinct contours: stream = bright rising fifth, join = softer
// rising third, leave = the join mirrored downward.
function playChime(counter: string, notes: Array<[frequency: number, at: number, duration: number]>): void {
  if (deafened) {
    return;
  }

  try {
    const counters = window as unknown as Record<string, number | undefined>;
    counters[counter] = (counters[counter] ?? 0) + 1;
    const ctx = new AudioContext();
    const beep = (frequency: number, at: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = frequency;
      osc.type = "triangle";
      gain.gain.setValueAtTime(0, ctx.currentTime + at);
      gain.gain.linearRampToValueAtTime(0.09, ctx.currentTime + at + 0.02);
      gain.gain.linearRampToValueAtTime(0, ctx.currentTime + at + duration);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + at);
      osc.stop(ctx.currentTime + at + duration + 0.05);
    };

    for (const [frequency, at, duration] of notes) {
      beep(frequency, at, duration);
    }

    window.setTimeout(() => void ctx.close(), 900);
  } catch {
    // no audio is fine
  }
}

function playStreamChime(): void {
  playChime("__venpointStreamChimes", [
    [523, 0, 0.12],
    [784, 0.14, 0.2],
  ]);
}

function playJoinChime(): void {
  playChime("__venpointJoinChimes", [
    [440, 0, 0.09],
    [659, 0.1, 0.14],
  ]);
}

function playLeaveChime(): void {
  playChime("__venpointLeaveChimes", [
    [659, 0, 0.09],
    [440, 0.1, 0.14],
  ]);
}

function setShareSubscriptions(identity: string, subscribed: boolean): void {
  const participant = [...(active?.room.remoteParticipants.values() ?? [])].find(
    (candidate) => candidate.identity === identity
  );

  for (const source of [Track.Source.ScreenShare, Track.Source.ScreenShareAudio]) {
    void participant?.getTrackPublication(source)?.setSubscribed(subscribed);
  }
}
// The sharer can collapse their own preview (UI only — nothing unsubscribes).
let ownShareHidden = false;

// Document picture-in-picture windows by share sid: app-owned floating
// windows (video + volume, no native media chrome), unlike classic PiP.
type DocPipWindow = Window & { close: () => void };
const pipWindows = new Map<string, DocPipWindow>();

function docPipApi(): { requestWindow: (options: { width: number; height: number }) => Promise<DocPipWindow> } | null {
  // The desktop shell (Electron) exposes the API but cannot open the
  // window: the attempt rejects AND leaks an about:blank window request
  // to the shell, which the OS then tries to open ("cannot open
  // about:blank"). Never try it there; classic PiP works in the shell.
  if (desktopMarker()) {
    return null;
  }

  const api = (window as unknown as { documentPictureInPicture?: { requestWindow: (options: { width: number; height: number }) => Promise<DocPipWindow> } })
    .documentPictureInPicture;
  return api ?? null;
}

function closePipFor(sid: string): void {
  pipWindows.get(sid)?.close();
  pipWindows.delete(sid);
}

// Electron exposes documentPictureInPicture but requestWindow() rejects
// ("Internal error: no window"). Once that happens, every later pop-out
// goes straight to classic PiP instead of failing silently again.
let docPipUnavailable = false;

function classicPopOut(video: HTMLVideoElement): void {
  if (!document.pictureInPictureEnabled) {
    return;
  }

  void (document.pictureInPictureElement === video ? document.exitPictureInPicture() : video.requestPictureInPicture()).catch(
    (error) => console.warn("Picture-in-picture failed:", error)
  );
}

// Grid layout: a fixed two-column grid where every tile is the same size.
// One shared tile height (persisted) — dragging any tile's handle resizes
// them all together, so two or three streams grow as a set instead of one
// tile ballooning and the rest wrapping underneath it.
const GRID_TILE_HEIGHT_KEY = "venpoint.call.gridtileheight";
let gridTileHeight: number | null = null;

function loadGridTileHeight(): number | null {
  if (gridTileHeight === null) {
    const stored = Number(localStorage.getItem(GRID_TILE_HEIGHT_KEY));
    gridTileHeight = Number.isFinite(stored) && stored >= 140 ? stored : null;
  }

  return gridTileHeight;
}

function applyGridTileHeight(height: number | null): void {
  gridTileHeight = height;

  if (shareSlot) {
    if (height === null) {
      shareSlot.style.removeProperty("--grid-tile-h");
    } else {
      shareSlot.style.setProperty("--grid-tile-h", `${Math.round(height)}px`);
    }
  }

  try {
    if (height === null) {
      localStorage.removeItem(GRID_TILE_HEIGHT_KEY);
    } else {
      localStorage.setItem(GRID_TILE_HEIGHT_KEY, String(Math.round(height)));
    }
  } catch {
    // storage unavailable: the size still applies for this session
  }
}

// Sharer-chosen quality, persisted: capping at 720p halves the bandwidth a
// share eats, which matters when several people stream at once.
const SHARE_QUALITY_KEY = "venpoint.call.sharequality";

function shareQuality(): "1080" | "720" {
  return savedDevice(SHARE_QUALITY_KEY) === "720" ? "720" : "1080";
}
let shareIndex = 0;
// With several streams up, the viewer picks a layout: "focus" cycles one
// at a time (the ‹ › carousel), "grid" tiles them all at once. Streams
// stay subscribed and decoding either way, so the grid costs nothing
// extra — it only changes what is painted. Persisted per device.
const SHARE_LAYOUT_KEY = "venpoint.call.sharelayout";

let shareLayout: "focus" | "grid" = (() => {
  try {
    return localStorage.getItem(SHARE_LAYOUT_KEY) === "grid" ? "grid" : "focus";
  } catch {
    return "focus";
  }
})();

function rememberShareLayout(): void {
  try {
    localStorage.setItem(SHARE_LAYOUT_KEY, shareLayout);
  } catch {
    // per-device convenience only
  }
}
// Linux desktop app: system audio captured from the Pulse/PipeWire monitor
// device and published alongside the screen share (see maybeAddMonitorAudio).
let monitorAudioTrack: MediaStreamTrack | null = null;

type DesktopMarker = {
  platform?: string;
  // Whether auto gain may move the OS microphone volume (enabled: the saved
  // choice; applied: what this launch is running with).
  agcSystemVolume?: () => Promise<{ enabled: boolean; applied: boolean }>;
  setAgcSystemVolume?: (enabled: boolean) => Promise<{ enabled: boolean; applied: boolean }>;
  systemAudioStatus?: () => Promise<{
    state: string;
    detail: string;
    appVersion: string;
    realSinkDescription?: string;
    captureHint?: string;
    mode?: "auto" | "off";
  }>;
  // mode: the picker's audio choice ("all" | "apps" | "none"); noAudio: the
  // user chose picture only, so no fallback capture should be attempted.
  startSystemAudioCapture?: () => Promise<{
    ok: boolean;
    reason?: string;
    mode?: string;
    noAudio?: boolean;
    pid?: number | null;
    targetName?: string | null;
  }>;
  noteShareAudio?: (event: string, detail?: Record<string, unknown>) => Promise<unknown>;
  shareAudioDiagnostics?: () => Promise<Record<string, unknown>>;
  stopSystemAudioCapture?: () => Promise<unknown>;
  setCallActive?: (active: boolean) => Promise<unknown>;
  setSystemAudioMode?: (mode: "auto" | "off") => Promise<unknown>;
  setPushToTalkKey?: (code: string | null) => Promise<{ ok: boolean; global: boolean; reason?: string }>;
  onPushToTalk?: (callback: (down: boolean) => void) => void;
};

function desktopMarker(): DesktopMarker | null {
  const marker = (window as { venpointDesktop?: DesktopMarker }).venpointDesktop;
  return marker ?? null;
}

function desktopPlatform(): string | null {
  const platform = desktopMarker()?.platform;
  return typeof platform === "string" ? platform : null;
}

// Fetched whenever a share ends up silent on Linux desktop, so the hint can
// state the sound server actual complaint instead of guessing.
let systemAudioDetail = "";

// On Linux desktop the app makes a capture sink the system default so shares
// can record every app EXCEPT the call — which means OUR audio must not
// follow the default: route it straight to the real output device, or the
// call would land in the capture (echo) and the sharer would hear it twice.
let captureQuirkHint = "";
// Why the audio half of the last share attempt failed — shown in the share
// label so packaged-app users can report the real error, not a guess.
let shareAudioError = "";

async function routeCallAudioToRealDevice(room: Room): Promise<void> {
  // An explicit output choice wins: someone who routed the call to a
  // specific channel of a mixer interface must not be yanked back to the
  // default device. This only steers the "follow the default" case.
  if (savedDevice(OUTPUT_DEVICE_KEY)) {
    return;
  }

  const status = await desktopMarker()?.systemAudioStatus?.().catch(() => null);
  captureQuirkHint = status?.captureHint ?? "";
  const description = status && status.state === "ok" ? status.realSinkDescription : "";

  if (!description) {
    return;
  }

  try {
    const devices = await Room.getLocalDevices("audiooutput", true);
    const real = devices.find((device) => device.label.includes(description));

    if (real) {
      await room.switchActiveDevice("audiooutput", real.deviceId);
    }
  } catch (error) {
    console.warn("Could not route call audio to the real output:", error);
  }
}

function refreshSystemAudioDetail(): void {
  const query = desktopMarker()?.systemAudioStatus;

  if (!query || desktopPlatform() !== "linux") {
    return;
  }

  void query()
    .then((status) => {
      const next = status.state === "ok" ? "" : status.detail + " (app v" + status.appVersion + ")";

      if (next !== systemAudioDetail) {
        systemAudioDetail = next;
        refreshBar();
      }
    })
    .catch(() => {});
}

// In the desktop shell on Linux, browsers can't attach audio to a display
// capture — but Pulse/PipeWire expose every output as a recordable
// "Monitor of …" input. Capture that and publish it as the share's audio.
// Best-effort by design: no monitor device (odd audio setup) means the
// share is simply video-only, exactly as before.
async function maybeAddMonitorAudio(room: Room): Promise<void> {
  if (desktopPlatform() !== "linux" || monitorAudioTrack) {
    return;
  }

  if (room.localParticipant.getTrackPublication(Track.Source.ScreenShareAudio)?.track) {
    return; // the capture already came with audio
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const inputs = devices.filter((device) => device.kind === "audioinput");
    // The desktop shell remaps the default output monitor into this named
    // source (Chromium hides raw monitors); match it first, with a plain
    // monitor label as fallback for exotic setups.
    const monitor =
      inputs.find((device) => /venpoint.system.audio/i.test(device.label)) ??
      inputs.find((device) => /monitor/i.test(device.label));

    if (!monitor) {
      refreshSystemAudioDetail();
      return;
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: monitor.deviceId },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    const track = stream.getAudioTracks()[0];

    if (!track) {
      return;
    }

    monitorAudioTrack = track;
    await room.localParticipant.publishTrack(track, { source: Track.Source.ScreenShareAudio });
    refreshBar();
  } catch (error) {
    console.warn("Monitor audio capture failed; sharing without sound.", error);
  }
}

function dropMonitorAudio(room: Room | null): void {
  const track = monitorAudioTrack;
  monitorAudioTrack = null;

  if (track) {
    track.stop();

    if (room) {
      void room.localParticipant.unpublishTrack(track).catch(() => {});
    }
  }

  // The share is over: the shell gives the sound server back as it found
  // it (default sink restored, apps rescued) instead of holding the
  // capture plumbing until the app quits.
  if (desktopPlatform() === "linux") {
    void desktopMarker()?.stopSystemAudioCapture?.();
  }
}

// ---------------------------------------------------------------------------
// Windows desktop: Discord-style share audio. The shell captures the audio
// engine's process-loopback mix (every process except this app) in a native
// addon and streams raw PCM here over a MessagePort; an AudioWorklet turns
// it into a MediaStreamTrack published as the share's audio. Unlike the
// device-loopback fallback this never opens the output device, so headset
// drivers that refuse loopback opens (the NotReadableError machines) cannot
// break it — and the call is excluded from capture, so no echo either.
// ---------------------------------------------------------------------------
let nativeAudio: { context: AudioContext; port: MessagePort; track: MediaStreamTrack } | null = null;
// Why the native path is not carrying audio right now — appended to the
// share hint so a screenshot tells the whole story.
let nativeAudioReason = "";

// Ring-feeds interleaved 16-bit stereo into the graph. Underruns emit
// silence (the output buffers arrive zero-filled); a latency cap drops the
// oldest chunks if the page ever stalls long enough to build a backlog.
const FEEDER_WORKLET = `
class VenpointFeeder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = [];
    this.offset = 0;
    this.frames = 0;
    this.port.onmessage = (event) => {
      const chunk = event.data;
      this.chunks.push(chunk);
      this.frames += chunk.length / 2;

      while (this.frames > 19200 && this.chunks.length > 1) { // ~400ms cap
        const dropped = this.chunks.shift();
        this.frames -= dropped.length / 2;
        this.offset = 0;
      }
    };
  }

  process(inputs, outputs) {
    const left = outputs[0][0];
    const right = outputs[0][1] ?? left;
    let i = 0;

    while (i < left.length && this.chunks.length > 0) {
      const chunk = this.chunks[0];
      const chunkFrames = chunk.length / 2;

      while (i < left.length && this.offset < chunkFrames) {
        left[i] = chunk[this.offset * 2] / 32768;
        right[i] = chunk[this.offset * 2 + 1] / 32768;
        i += 1;
        this.offset += 1;
      }

      if (this.offset >= chunkFrames) {
        this.chunks.shift();
        this.frames -= chunkFrames;
        this.offset = 0;
      }
    }

    return true;
  }
}
registerProcessor("venpoint-feeder", VenpointFeeder);
`;

type NativeAudioMessage = { type?: string; samples?: Int16Array; message?: string };

// What the shell said about the last native capture attempt: the picker's
// audio mode, and whether the user declined audio outright (in which case
// the renderer must not fall back to device loopback).
let nativeAudioMode = "all";
let nativeAudioDeclined = false;
// How this share's audio is actually being produced, for the share label:
// which path (native process loopback / device loopback / Linux sink) and
// what it targets. Null until a share with audio is up.
let shareAudioPath: { path: "native" | "loopback" | "sink"; target: string } | null = null;
let nativeTargetLabel = "everything except Venpoint";

function noteShareAudio(event: string, detail: Record<string, unknown> = {}): void {
  void desktopMarker()?.noteShareAudio?.(event, detail).catch(() => {});
}
// True from the Share click until the picker has answered (or failed): the
// button reads "Opening picker…" so a slow source scan is visibly working
// instead of looking like a swallowed click.
let sharePending = false;

async function startNativeShareAudio(): Promise<MediaStreamTrack | null> {
  const marker = desktopMarker();

  if (desktopPlatform() !== "win32" || !marker?.startSystemAudioCapture) {
    return null;
  }

  stopNativeShareAudio(null);
  nativeAudioReason = "";
  nativeAudioDeclined = false;

  // The port arrives via window.postMessage from the preload; listen BEFORE
  // asking the shell to start, or the handoff can race past us.
  let unlisten = () => {};
  const portPromise = new Promise<MessagePort | null>((resolve) => {
    const timer = window.setTimeout(() => resolve(null), 3000);
    const onMessage = (event: MessageEvent) => {
      if ((event.data as { venpoint?: string } | null)?.venpoint === "system-audio-port" && event.ports[0]) {
        window.clearTimeout(timer);
        resolve(event.ports[0]);
      }
    };
    unlisten = () => {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
    window.addEventListener("message", onMessage);
  });

  try {
    const started = await marker.startSystemAudioCapture();
    nativeAudioMode = started?.mode ?? "all";
    nativeAudioDeclined = Boolean(started?.noAudio);
    nativeTargetLabel = started?.mode === "apps" ? `only ${started.targetName ?? `app pid ${started.pid ?? "?"}`}` : "everything except Venpoint";
    noteShareAudio("renderer:start-capture-result", { ...(started ?? {}) });

    if (!started?.ok) {
      nativeAudioReason = started?.reason ?? "shell refused to start capture";
      return null;
    }

    const port = await portPromise;

    if (!port) {
      nativeAudioReason = "no capture channel arrived from the shell";
      void marker.stopSystemAudioCapture?.();
      return null;
    }

    const context = new AudioContext({ sampleRate: 48000 });
    void context.resume().catch(() => {});
    await context.audioWorklet.addModule(URL.createObjectURL(new Blob([FEEDER_WORKLET], { type: "text/javascript" })));
    const feeder = new AudioWorkletNode(context, "venpoint-feeder", { numberOfInputs: 0, outputChannelCount: [2] });
    const destination = context.createMediaStreamDestination();
    feeder.connect(destination);

    // The addon posts a zero-length sentinel ("live") once WASAPI is
    // actually capturing; every failure before that arrives as an error
    // with the failing stage — either way we know within the timeout.
    const live = await new Promise<{ ok: boolean; reason?: string }>((resolve) => {
      const timer = window.setTimeout(() => resolve({ ok: false, reason: "native capture did not start in time" }), 5000);
      port.onmessage = (event: MessageEvent) => {
        const message = (event.data ?? {}) as NativeAudioMessage;

        if (message.type === "pcm" && message.samples) {
          feeder.port.postMessage(message.samples, [message.samples.buffer]);
        } else if (message.type === "live") {
          window.clearTimeout(timer);
          resolve({ ok: true });
        } else if (message.type === "error") {
          window.clearTimeout(timer);
          resolve({ ok: false, reason: message.message });
        }
      };
    });

    noteShareAudio("renderer:native-live", { ok: live.ok, reason: live.reason ?? null, mode: nativeAudioMode });

    if (!live.ok) {
      nativeAudioReason = live.reason ?? "unknown native capture failure";
      port.close();
      void context.close().catch(() => {});
      void marker.stopSystemAudioCapture?.();
      return null;
    }

    // Steady state: feed pcm; a late error means capture died mid-share —
    // tear down so the share hint reports it instead of streaming silence.
    port.onmessage = (event: MessageEvent) => {
      const message = (event.data ?? {}) as NativeAudioMessage;

      if (message.type === "pcm" && message.samples) {
        feeder.port.postMessage(message.samples, [message.samples.buffer]);
      } else if (message.type === "error") {
        nativeAudioReason = message.message ?? "native capture stopped unexpectedly";
        stopNativeShareAudio(active?.room ?? null);
        refreshBar();
      }
    };

    const track = destination.stream.getAudioTracks()[0];

    if (!track) {
      nativeAudioReason = "audio graph produced no track";
      port.close();
      void context.close().catch(() => {});
      void marker.stopSystemAudioCapture?.();
      return null;
    }

    nativeAudio = { context, port, track };
    return track;
  } catch (error) {
    nativeAudioReason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    void marker.stopSystemAudioCapture?.();
    return null;
  } finally {
    unlisten();
  }
}

function stopNativeShareAudio(room: Room | null): void {
  const current = nativeAudio;
  nativeAudio = null;

  if (!current) {
    return;
  }

  current.port.close();
  current.track.stop();
  void current.context.close().catch(() => {});

  if (room) {
    void room.localParticipant.unpublishTrack(current.track).catch(() => {});
  }

  void desktopMarker()?.stopSystemAudioCapture?.();
}

// ---------------------------------------------------------------------------
// Mic processing. The browser's own DSP (echo cancellation, noise
// suppression, auto gain) is toggled through capture constraints; on top of
// it sits an optional software noise gate — deliberately simple so it can
// be tuned by editing the constants below. The gate mutes the mic whenever
// its level stays under the threshold; attack/hold/release keep word edges
// intact instead of clipping them.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Push to talk. The mic publication stays up (so opening it is instant) but
// muted; holding the key unmutes it, releasing re-mutes after a short tail
// so the last syllable isn't clipped. In-window keys work everywhere; the
// desktop shell adds a global hook so it works from inside a game.
// ---------------------------------------------------------------------------
const PTT_KEY = "venpoint.call.ptt";
const PTT_RELEASE_MS = 180;

type PttSettings = { enabled: boolean; code: string | null; label: string };

function pttSettings(): PttSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(PTT_KEY) ?? "") as Partial<PttSettings>;
    return {
      enabled: parsed.enabled === true,
      code: typeof parsed.code === "string" && parsed.code ? parsed.code : null,
      label: typeof parsed.label === "string" ? parsed.label : "",
    };
  } catch {
    return { enabled: false, code: null, label: "" };
  }
}

function rememberPtt(next: PttSettings): void {
  try {
    localStorage.setItem(PTT_KEY, JSON.stringify(next));
  } catch {
    // private mode: the setting just doesn't persist
  }
}

function pttActive(): boolean {
  const settings = pttSettings();
  return settings.enabled && Boolean(settings.code);
}

// Human label for a KeyboardEvent.code / mouse pseudo-code.
function pttLabelFor(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (code === "Mouse4" || code === "Mouse5") return `Mouse ${code.slice(5)}`;
  const named: Record<string, string> = {
    Backquote: "`",
    ShiftLeft: "Left Shift",
    ShiftRight: "Right Shift",
    ControlLeft: "Left Ctrl",
    ControlRight: "Right Ctrl",
    AltLeft: "Left Alt",
    AltRight: "Right Alt",
    MetaLeft: "Left Meta",
    MetaRight: "Right Meta",
    CapsLock: "Caps Lock",
  };
  return named[code] ?? code.replace(/([a-z])([A-Z])/g, "$1 $2");
}

let pttHeld = false;
// The Mute button while push-to-talk is on: a hard mute the key can't open.
let pttHardMuted = false;
let pttReleaseTimer: number | null = null;
// Whether the desktop shell's global hook accepted the key (else in-window only).
let pttGlobal = false;

async function syncPttMic(): Promise<void> {
  const room = active?.room;

  if (!room || !pttActive()) {
    return;
  }

  const publication = room.localParticipant.getTrackPublication(Track.Source.Microphone);

  if (!publication?.track) {
    return;
  }

  const live = pttHeld && !pttHardMuted && !deafened;

  try {
    if (live && publication.isMuted) {
      await publication.unmute();
    } else if (!live && !publication.isMuted) {
      await publication.mute();
    }
  } catch (error) {
    console.warn("Push-to-talk mic toggle failed:", error);
  }

  refreshBar();
  hooks?.onMajorChange();
}

function handlePtt(down: boolean): void {
  if (!pttActive()) {
    return;
  }

  if (pttReleaseTimer !== null) {
    window.clearTimeout(pttReleaseTimer);
    pttReleaseTimer = null;
  }

  if (down) {
    if (!pttHeld) {
      pttHeld = true;
      void syncPttMic();
    }

    return;
  }

  pttReleaseTimer = window.setTimeout(() => {
    pttReleaseTimer = null;
    pttHeld = false;
    void syncPttMic();
  }, PTT_RELEASE_MS);
}

function pttCodeOf(event: KeyboardEvent | MouseEvent): string | null {
  if (event instanceof KeyboardEvent) {
    return event.code || null;
  }

  return event.button === 3 ? "Mouse4" : event.button === 4 ? "Mouse5" : null;
}

// True only when push-to-talk is on AND this event is its configured key.
// (A plain left click maps to no code; with nothing configured, "no code
// equals no code" once matched every click and swallowed it — no text
// selection, no click-to-focus.)
function isPttInput(event: KeyboardEvent | MouseEvent): boolean {
  const code = pttSettings().code;
  return pttActive() && code !== null && pttCodeOf(event) === code;
}

// In-window path (browsers, Wayland, and a focused desktop window).
window.addEventListener(
  "keydown",
  (event) => {
    if (!event.repeat && isPttInput(event)) {
      handlePtt(true);
    }
  },
  true
);
window.addEventListener(
  "keyup",
  (event) => {
    if (isPttInput(event)) {
      handlePtt(false);
    }
  },
  true
);
window.addEventListener(
  "mousedown",
  (event) => {
    if (isPttInput(event)) {
      event.preventDefault();
      handlePtt(true);
    }
  },
  true
);
window.addEventListener(
  "mouseup",
  (event) => {
    if (isPttInput(event)) {
      handlePtt(false);
    }
  },
  true
);
// Losing the window mid-hold must not leave the mic open.
window.addEventListener("blur", () => {
  if (!pttGlobal) {
    handlePtt(false);
  }
});

// Tell the desktop shell which key to watch globally (null = stop the hook).
// Resolves once the shell has answered, so callers can report whether the
// key is global or in-window only.
async function syncDesktopPtt(): Promise<void> {
  const marker = desktopMarker();

  if (!marker?.setPushToTalkKey) {
    return;
  }

  const settings = pttSettings();

  try {
    const result = await marker.setPushToTalkKey(settings.enabled ? settings.code : null);
    pttGlobal = Boolean(result?.global);
  } catch {
    pttGlobal = false;
  }
}

desktopMarker()?.onPushToTalk?.((down) => handlePtt(down));
void syncDesktopPtt();

// Switching the mode mid-call: PTT on starts closed; PTT off reopens the
// mic unless it was hard-muted.
async function applyPttModeChange(): Promise<void> {
  const room = active?.room;
  await syncDesktopPtt();

  if (!room) {
    return;
  }

  const publication = room.localParticipant.getTrackPublication(Track.Source.Microphone);

  if (pttActive()) {
    pttHeld = false;
    await syncPttMic();
    return;
  }

  if (publication?.track && publication.isMuted && !pttHardMuted && !deafened) {
    await publication.unmute().catch(() => {});
  }

  pttHardMuted = false;
  refreshBar();
  hooks?.onMajorChange();
}

const MIC_PROC_KEY = "venpoint.call.micproc";
// Gate tuning knobs (milliseconds): how fast it opens on speech, how long
// it stays open after the level drops, how fast it fades closed.
const GATE_ATTACK_MS = 5;
const GATE_HOLD_MS = 250;
const GATE_RELEASE_MS = 120;

type MicProcSettings = { ec: boolean; ns: boolean; agc: boolean; gate: boolean; gateDb: number };

function micProcSettings(): MicProcSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(MIC_PROC_KEY) ?? "") as Partial<MicProcSettings>;
    return {
      ec: parsed.ec !== false,
      ns: parsed.ns !== false,
      agc: parsed.agc !== false,
      gate: parsed.gate === true,
      gateDb: typeof parsed.gateDb === "number" ? parsed.gateDb : -45,
    };
  } catch {
    return { ec: true, ns: true, agc: true, gate: false, gateDb: -45 };
  }
}

function rememberMicProc(next: MicProcSettings): void {
  try {
    localStorage.setItem(MIC_PROC_KEY, JSON.stringify(next));
  } catch {
    // private mode: the setting just doesn't persist
  }
}

const GATE_WORKLET = `
class VenpointGate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: "thresholdDb", defaultValue: -45, minValue: -80, maxValue: -20 }];
  }

  constructor(options) {
    super();
    this.gain = 0;
    this.holdBlocksLeft = 0;
    const { attackMs, holdMs, releaseMs } = options.processorOptions;
    const blockMs = (128 / sampleRate) * 1000;
    this.attackStep = blockMs / Math.max(attackMs, 1);
    this.releaseStep = blockMs / Math.max(releaseMs, 1);
    this.holdBlocks = Math.round(holdMs / blockMs);
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];

    if (!input || input.length === 0) {
      return true;
    }

    const threshold = Math.pow(10, parameters.thresholdDb[0] / 20);
    let peak = 0;

    for (let channel = 0; channel < input.length; channel += 1) {
      const samples = input[channel];

      for (let i = 0; i < samples.length; i += 1) {
        const magnitude = Math.abs(samples[i]);

        if (magnitude > peak) {
          peak = magnitude;
        }
      }
    }

    if (peak >= threshold) {
      this.holdBlocksLeft = this.holdBlocks;
      this.gain = Math.min(1, this.gain + this.attackStep);
    } else if (this.holdBlocksLeft > 0) {
      this.holdBlocksLeft -= 1;
    } else {
      this.gain = Math.max(0, this.gain - this.releaseStep);
    }

    for (let channel = 0; channel < output.length; channel += 1) {
      const from = input[Math.min(channel, input.length - 1)];
      const to = output[channel];

      for (let i = 0; i < to.length; i += 1) {
        to[i] = from[i] * this.gain;
      }
    }

    return true;
  }
}
registerProcessor("venpoint-gate", VenpointGate);
`;

// The live gate node, so the threshold slider adjusts it without a restart.
let gateNode: AudioWorkletNode | null = null;
let gateModuleUrl: string | null = null;

type GateProcessor = Parameters<LocalAudioTrack["setProcessor"]>[0];

function createGateProcessor(): GateProcessor {
  let source: MediaStreamAudioSourceNode | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;
  // LiveKit's own restart path (device switch, constraint restart) re-inits
  // the processor WITHOUT an audioContext in the options; remember the one
  // from the first init or the whole restart throws and the mic goes dead.
  let heldContext: AudioContext | null = null;

  const processor: GateProcessor = {
    name: "venpoint-noise-gate",
    processedTrack: undefined,
    async init(opts) {
      const context = opts.audioContext ?? heldContext;

      if (!context) {
        throw new Error("noise gate needs an AudioContext");
      }

      heldContext = context;
      gateModuleUrl ??= URL.createObjectURL(new Blob([GATE_WORKLET], { type: "text/javascript" }));
      // Worklet module maps dedupe by URL, so re-adding is a no-op.
      await context.audioWorklet.addModule(gateModuleUrl);
      source = context.createMediaStreamSource(new MediaStream([opts.track]));
      gateNode = new AudioWorkletNode(context, "venpoint-gate", {
        processorOptions: { attackMs: GATE_ATTACK_MS, holdMs: GATE_HOLD_MS, releaseMs: GATE_RELEASE_MS },
      });
      const param = gateNode.parameters.get("thresholdDb");

      if (param) {
        param.value = micProcSettings().gateDb;
      }

      destination = context.createMediaStreamDestination();
      source.connect(gateNode);
      gateNode.connect(destination);
      processor.processedTrack = destination.stream.getAudioTracks()[0];
    },
    async restart(opts) {
      await processor.destroy();
      await processor.init(opts);
    },
    async destroy() {
      source?.disconnect();
      gateNode?.disconnect();
      source = null;
      gateNode = null;
      destination = null;
    },
  };

  return processor;
}

function localMicTrack(room: Room): LocalAudioTrack | null {
  const track = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
  return track instanceof LocalAudioTrack ? track : null;
}

// Applies the saved settings to the LIVE mic: restart with new constraints,
// then attach or drop the gate. Constraint restarts cause a sub-second
// capture blip, which is why this only runs on explicit toggle changes.
async function applyMicProcessing(room: Room): Promise<void> {
  const track = localMicTrack(room);

  if (!track) {
    return;
  }

  const settings = micProcSettings();
  // restartTrack REPLACES the capture constraints, so the chosen mic must
  // ride along — omitting it silently flipped users to the default mic.
  // And it must be an EXACT constraint: a bare string is only a preference,
  // which Chromium ignored here (same silent flip to default).
  const micId = room.getActiveDevice("audioinput") ?? savedDevice(MIC_DEVICE_KEY);
  const dsp = {
    echoCancellation: settings.ec,
    noiseSuppression: settings.ns,
    autoGainControl: settings.agc,
  };

  try {
    // Drop the gate BEFORE restarting when it's being turned off: a restart
    // re-inits any attached processor against the new capture, and there is
    // no point rebuilding a gate that's about to be removed.
    if (!settings.gate && track.getProcessor()?.name === "venpoint-noise-gate") {
      await track.stopProcessor();
    }

    try {
      await track.restartTrack({
        ...(micId && micId !== "default" ? { deviceId: { exact: micId } } : {}),
        ...dsp,
      });
    } catch (restartError) {
      // The chosen mic can be gone (unplugged); a dead mic is worse than
      // the default one, so retry unpinned.
      console.warn("Mic restart with pinned device failed; falling back to default:", restartError);
      await track.restartTrack(dsp);
    }

    if (settings.gate && track.getProcessor()?.name !== "venpoint-noise-gate") {
      await track.setProcessor(createGateProcessor());
    }
  } catch (error) {
    console.warn("Applying mic processing failed:", error);
  }
}

// Test/debug hook: which device the mic is ACTUALLY capturing from (the
// constraint bug this guards against silently flipped it to the default).
(window as unknown as Record<string, unknown>).__venpointDebugMic = () => {
  if (!active) {
    return null;
  }

  const track = localMicTrack(active.room);
  // getSourceTrackSettings reads the CAPTURE side, ignoring processors —
  // with the gate on, mediaStreamTrack would report the WebAudio output.
  return track ? { deviceId: track.getSourceTrackSettings().deviceId, processor: track.getProcessor()?.name ?? null } : null;
};

// Test/debug hook: publication states of every remote participant.
(window as unknown as Record<string, unknown>).__venpointDebugPubs = () => {
  if (!active) {
    return null;
  }

  return [...active.room.remoteParticipants.values()].map((participant) => ({
    identity: participant.identity,
    pubs: [...participant.trackPublications.values()].map((publication) => ({
      source: publication.source,
      subscribed: publication.isSubscribed,
      hasTrack: Boolean(publication.track),
    })),
  }));
};

export function initCalls(callHooks: CallHooks): void {
  hooks = callHooks;
}

export function activeCallKey(): string | null {
  return active?.conversationKey ?? null;
}

function savedDevice(key: string): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

function rememberDevice(key: string, deviceId: string): void {
  try {
    localStorage.setItem(key, deviceId);
  } catch {
    // per-browser convenience only
  }
}

function canPickOutput(): boolean {
  return "setSinkId" in HTMLMediaElement.prototype;
}

function ensureAudioSink(): HTMLElement {
  if (!audioSink || !audioSink.isConnected) {
    audioSink = document.createElement("div");
    audioSink.id = "call-audio-sink";
    audioSink.style.display = "none";
    document.body.append(audioSink);
  }

  return audioSink;
}

// Who was in the room when we chose to leave — captured BEFORE disconnect,
// because livekit-client empties the participant map before it emits
// Disconnected. Unexpected drops fall back to whatever the map still holds.
let leaveSnapshot: string[] | null = null;

function cleanup(): void {
  const leftKey = active?.conversationKey ?? null;
  const remaining =
    leaveSnapshot ?? [...(active?.room.remoteParticipants.values() ?? [])].map((participant) => participant.identity);
  leaveSnapshot = null;

  for (const sid of [...pipWindows.keys()]) {
    closePipFor(sid);
  }

  stopAloneWatch();
  watchedShares.clear();
  ownShareHidden = false;
  closeVolumePopover();
  audioSink?.replaceChildren();
  active = null;
  mountedBar = null;
  chipsSlot = null;
  controlsSlot = null;
  devicesSlot = null;
  shareSlot = null;
  showDevices = false;
  sharePanels.clear();
  shareIndex = 0;
  dropMonitorAudio(null);
  stopNativeShareAudio(null);
  stopStallWatchdog();
  deafened = false;
  micWasOnBeforeDeafen = false;
  void desktopMarker()?.setCallActive?.(false);

  if (leftKey) {
    hooks?.onLeft(leftKey, remaining);
  }

  hooks?.onMajorChange();
}

// Sitting alone in a call for minutes just burns the server's bandwidth
// budget; leave automatically. Tests can shrink the limit via the window
// override.
let aloneSince: number | null = null;
let aloneTimer: number | null = null;

function aloneLimitMs(): number {
  const override = (window as { __venpointAloneLimitMs?: number }).__venpointAloneLimitMs;
  return typeof override === "number" ? override : 3 * 60 * 1000;
}

function startAloneWatch(): void {
  stopAloneWatch();
  aloneTimer = window.setInterval(() => {
    if (!active) {
      return;
    }

    if (active.room.remoteParticipants.size > 0) {
      aloneSince = null;
      return;
    }

    aloneSince ??= Date.now();

    if (Date.now() - aloneSince > aloneLimitMs()) {
      lastError = "Left the call after being alone for a while.";
      void leaveCall();
    }
  }, 5000);
}

function stopAloneWatch(): void {
  if (aloneTimer !== null) {
    clearInterval(aloneTimer);
    aloneTimer = null;
  }

  aloneSince = null;
}

export async function joinCall(conversationKey: string, wsUrl: string, token: string): Promise<void> {
  if (active) {
    await leaveCall();
  }

  lastError = "";
  const savedMic = savedDevice(MIC_DEVICE_KEY);
  const savedOutput = savedDevice(OUTPUT_DEVICE_KEY);
  // Which publications this client wants: voice always; camera (future)
  // always; screen shares only after an explicit Join.
  const applySubscriptionPolicy = (room: Room) => {
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        const isShare =
          publication.source === Track.Source.ScreenShare || publication.source === Track.Source.ScreenShareAudio;
        const wanted = isShare ? watchedShares.has(participant.identity) : true;

        if (publication.isSubscribed !== wanted) {
          void publication.setSubscribed(wanted);
        }
      }
    }
  };

  const room = new Room({
    // adaptiveStream pauses videos it judges invisible (detached while the
    // user reads another chat, occluded windows) and resume is flaky —
    // every "stream frozen until I minimize/restore" report traced here.
    // Streams now keep decoding regardless of visibility; deliberate
    // bandwidth saving is the Hide button's job (a real unsubscribe).
    adaptiveStream: false,
    dynacast: true,
    audioCaptureDefaults: {
      ...(savedMic ? { deviceId: savedMic } : {}),
      echoCancellation: micProcSettings().ec,
      noiseSuppression: micProcSettings().ns,
      autoGainControl: micProcSettings().agc,
    },
    ...(savedOutput && canPickOutput() ? { audioOutput: { deviceId: savedOutput } } : {}),
  });

  room
    .on(RoomEvent.TrackPublished, (publication, participant) => {
      const isShareVideo = publication.source === Track.Source.ScreenShare;
      const isShare = isShareVideo || publication.source === Track.Source.ScreenShareAudio;

      if (!isShare || watchedShares.has(participant.identity)) {
        void publication.setSubscribed(true);
      } else if (isShareVideo) {
        playStreamChime();
      }

      refreshBar();
    })
    .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (track.kind === Track.Kind.Audio) {
        const element = track.attach();
        element.muted = deafened;
        ensureAudioSink().append(element);
      }

      if (publication.source === Track.Source.Microphone && track instanceof RemoteAudioTrack) {
        const saved = loadUserVolumes()[participant.identity];

        if (saved !== undefined) {
          track.setVolume(saved);
        }
      }

      refreshBar();
    })
    .on(RoomEvent.TrackUnsubscribed, (track) => {
      for (const element of track.detach()) {
        element.remove();
      }

      // Belt and suspenders: detach() only knows elements the CURRENT track
      // object attached; re-subscribe cycles can orphan older ones. Sweep
      // anything in the sink whose stream has no live tracks left.
      for (const element of ensureAudioSink().querySelectorAll("audio")) {
        const stream = element.srcObject;

        if (!(stream instanceof MediaStream) || stream.getTracks().every((t) => t.readyState === "ended")) {
          element.remove();
        }
      }

      refreshBar();
    })
    .on(RoomEvent.ParticipantConnected, () => {
      // Fires only for people arriving AFTER us — joining a call in
      // progress never plays a chime per already-present member.
      playJoinChime();
      refreshBar();
    })
    .on(RoomEvent.ParticipantDisconnected, () => {
      playLeaveChime();
      refreshBar();
    })
    .on(RoomEvent.ActiveSpeakersChanged, () => updateSpeakingChips(room))
    .on(RoomEvent.TrackMuted, refreshBar)
    .on(RoomEvent.TrackUnmuted, refreshBar)
    .on(RoomEvent.LocalTrackPublished, refreshBar)
    .on(RoomEvent.LocalTrackUnpublished, (publication) => {
      if (publication.source === Track.Source.ScreenShare) {
        dropMonitorAudio(room);
        stopNativeShareAudio(room);
      }

      refreshBar();
    })
    .on(RoomEvent.AudioPlaybackStatusChanged, refreshBar)
    .on(RoomEvent.Disconnected, cleanup);

  await room.connect(wsUrl, token, { autoSubscribe: false });
  active = { conversationKey, room };
  applySubscriptionPolicy(room);
  startStallWatchdog();
  // The shell holds a power-save blocker while a call is up, so the OS
  // never suspends the app behind a fullscreen game mid-call.
  void desktopMarker()?.setCallActive?.(true);

  if (
    [...room.remoteParticipants.values()].some((participant) =>
      participant.getTrackPublication(Track.Source.ScreenShare)
    )
  ) {
    playStreamChime();
  }

  if (desktopPlatform() === "linux") {
    void routeCallAudioToRealDevice(room);
  }

  try {
    // Inside the click gesture: mic permission + autoplay unlock together.
    await room.localParticipant.setMicrophoneEnabled(true);
    await room.startAudio();

    // Push-to-talk joins muted; the key opens the mic.
    if (pttActive()) {
      pttHeld = false;
      pttHardMuted = false;
      await syncPttMic();
    }

    // Constraints were already applied at capture; the gate is ours to add.
    if (micProcSettings().gate) {
      void localMicTrack(room)?.setProcessor(createGateProcessor()).catch((error) => {
        console.warn("Noise gate attach failed:", error);
      });
    }
  } catch (error) {
    lastError =
      error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "NotFoundError")
        ? "Microphone unavailable — you are connected listen-only. Check browser permissions."
        : "Could not enable the microphone.";
    console.warn("Mic setup failed:", error);
  }

  startAloneWatch();
  hooks?.onMajorChange();
}

export async function leaveCall(): Promise<void> {
  const room = active?.room;

  if (room) {
    leaveSnapshot = [...room.remoteParticipants.values()].map((participant) => participant.identity);
    await room.disconnect();
  }
}

// True when this client just started the call (nobody else was in the room),
// used to announce it into the conversation exactly once.
export function isAloneInCall(): boolean {
  return active !== null && active.room.remoteParticipants.size === 0;
}

function el(tag: string, className: string, ...children: Array<Node | string>): HTMLElement {
  const node = document.createElement(tag);

  if (className) {
    node.className = className;
  }

  node.append(...children);
  return node;
}

// ---------------------------------------------------------------------------
// Screen share slot — stable across speaking updates
// ---------------------------------------------------------------------------

function findShareTracks(): Array<{ track: Track; sid: string; identity: string; local: boolean }> {
  if (!active) {
    return [];
  }

  const shares: Array<{ track: Track; sid: string; identity: string; local: boolean }> = [];

  const remotes = [...active.room.remoteParticipants.values()].sort((a, b) => a.identity.localeCompare(b.identity));

  for (const participant of remotes) {
    const publication = participant.getTrackPublication(Track.Source.ScreenShare);

    if (publication?.track && publication.isSubscribed) {
      shares.push({ track: publication.track, sid: publication.trackSid, identity: participant.identity, local: false });
    }
  }

  const own = active.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);

  if (own?.track) {
    shares.push({ track: own.track, sid: own.trackSid, identity: "you", local: true });
  }

  return shares;
}

// "audio: only Terraria · native process loopback" — states what is being
// captured and how, so a fallback or a wrong target is visible at a glance.
function shareAudioPathLabel(): string {
  if (!shareAudioPath) {
    return "with audio";
  }

  if (shareAudioPath.path === "native") {
    return `audio: ${shareAudioPath.target} · native process loopback`;
  }

  if (shareAudioPath.path === "loopback") {
    return `audio: ${shareAudioPath.target} · device loopback fallback${nativeAudioReason ? ` [native capture: ${nativeAudioReason}]` : ""}`;
  }

  return `audio: ${systemAudioDetail || "system audio via capture sink"}`;
}

function localShareHasAudio(): boolean {
  return Boolean(active?.room.localParticipant.getTrackPublication(Track.Source.ScreenShareAudio)?.track);
}

function noAudioHint(): string {
  const desktop = desktopPlatform();

  if (desktop === "linux") {
    if (/^picture only/i.test(systemAudioDetail)) {
      return "You are sharing picture only (no audio, as chosen in the picker)";
    }

    return systemAudioDetail
      ? "You are sharing without audio — system audio failed: " + systemAudioDetail
      : "You are sharing without audio — no system audio source was found (is PipeWire or PulseAudio running?)";
  }

  if (desktop) {
    if (nativeAudioDeclined) {
      return "You are sharing picture only (no audio, as chosen in the picker)";
    }

    const nativeNote = nativeAudioReason ? ` [native capture: ${nativeAudioReason}]` : "";

    if (!shareAudioError) {
      return `You are sharing without audio — system audio capture failed on this machine${nativeNote}`;
    }

    // The one error with a reliable self-service fix list gets it inline.
    const advice = /NotReadableError/.test(shareAudioError)
      ? " Usual fixes: disable audio 'enhancements' and spatial sound on your output device, untick both Exclusive Mode boxes (Sound Control Panel > device > Advanced), exit Nahimic/DTS/Sonic apps, or switch off a Bluetooth output. Then just share again."
      : "";
    return `You are sharing without audio — capture failed: ${shareAudioError}.${advice}${nativeNote}`;
  }

  if (navigator.userAgent.includes("Firefox")) {
    return "You are sharing without audio — Firefox cannot capture screen audio; use Chrome or Edge (or the desktop app) for shares with sound";
  }

  return "You are sharing without audio — for sound, share a tab (or entire screen on Windows) and tick the share-audio checkbox at the bottom of the picker";
}

// Icon for "hide this stream": a monitor with an X through the screen.
// Drawn in the text colour, so it follows the theme and hover state.
function hiddenScreenIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("hidden-screen-icon");

  const parts: Array<[string, Record<string, string>]> = [
    ["rect", { x: "2.5", y: "3.5", width: "19", height: "13", rx: "2" }], // screen
    ["path", { d: "M8 20.5h8M12 16.5v4" }], // stand
    ["path", { d: "M9 7.5l6 5M15 7.5l-6 5" }], // the X
  ];

  for (const [tag, attributes] of parts) {
    const shape = document.createElementNS(ns, tag);

    for (const [name, value] of Object.entries(attributes)) {
      shape.setAttribute(name, value);
    }

    svg.append(shape);
  }

  return svg;
}

// The share's sound arrives as a separate ScreenShareAudio track; the slider
// drives RemoteAudioTrack.setVolume so the level applies no matter which
// hidden element plays it. Mounted once per panel (a rebuilt slider would
// jump out from under a drag) as soon as the audio track exists.
function syncShareVolume(entry: { volume: HTMLElement }, identity: string): void {
  if (!active || entry.volume.childElementCount > 0) {
    return;
  }

  const participant = [...active.room.remoteParticipants.values()].find(
    (candidate) => candidate.identity === identity
  );
  const audioTrack = participant?.getTrackPublication(Track.Source.ScreenShareAudio)?.track;

  if (!(audioTrack instanceof RemoteAudioTrack)) {
    return; // silent share (or audio not arrived yet) — synced again on the next event
  }

  const initial = shareVolumes.get(identity) ?? 1;
  audioTrack.setVolume(initial);

  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "0";
  slider.max = "100";
  slider.value = String(Math.round(initial * 100));
  slider.title = "Stream volume";
  const label = el("span", "meta share-volume-value", `${Math.round(initial * 100)}%`);
  slider.addEventListener("input", () => {
    const volume = Number(slider.value) / 100;
    shareVolumes.set(identity, volume);
    audioTrack.setVolume(volume);
    label.textContent = `${slider.value}%`;
  });

  entry.volume.append(el("span", "", "🔊"), slider, label);
}

// The tallest a stream may be stretched: it must leave the resize handle,
// a slice of messages, and the composer on screen — otherwise a big drag
// (or shrinking the window after one) strands the handle below the
// viewport with no way to drag the stream back up.
const SHARE_BOX_RESERVED_BELOW = 150;

function maxShareBoxHeight(box: HTMLElement): number {
  const available = window.innerHeight - box.getBoundingClientRect().top - SHARE_BOX_RESERVED_BELOW;
  return Math.max(140, Math.min(window.innerHeight * 0.85, available));
}

// Re-clamp every visible stream whose height was hand-set. Runs on window
// resize and when the carousel reveals a panel that was sized while hidden.
function clampShareBoxes(): void {
  if (document.fullscreenElement) {
    return; // fullscreen overrides height; don't rewrite it underneath
  }

  for (const box of document.querySelectorAll<HTMLElement>(".share-video-box")) {
    if (!box.style.height || box.offsetParent === null) {
      continue;
    }

    const max = maxShareBoxHeight(box);

    if (parseFloat(box.style.height) > max) {
      box.style.height = `${Math.round(max)}px`;
    }
  }
}

window.addEventListener("resize", clampShareBoxes);

function syncShareSlot(): void {
  if (!shareSlot) {
    return;
  }

  const shares = findShareTracks().filter((share) =>
    share.local ? !ownShareHidden : watchedShares.has(share.identity)
  );
  const liveSids = new Set(shares.map((share) => share.sid));

  // Streams the viewer hid: a small chip row with a way back. A hidden
  // stream whose sharer stopped just disappears.
  shareSlot.querySelector(".hidden-shares")?.remove();
  const hiddenRowEntries: HTMLElement[] = [];

  for (const participant of active?.room.remoteParticipants.values() ?? []) {
    if (watchedShares.has(participant.identity)) {
      continue;
    }

    const publication = participant.getTrackPublication(Track.Source.ScreenShare);

    if (!publication) {
      continue;
    }

    const identity = participant.identity;
    const joinButton = el("button", "", "Join");
    joinButton.addEventListener("click", () => {
      watchedShares.add(identity);
      setShareSubscriptions(identity, true);
      syncShareSlot();
    });
    hiddenRowEntries.push(el("span", "hidden-share-chip", `\u25b6 ${identity} is streaming`, joinButton));
  }

  if (ownShareHidden) {
    if (active?.room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track) {
      const showOwn = el("button", "ghost", "Show");
      showOwn.addEventListener("click", () => {
        ownShareHidden = false;
        syncShareSlot();
      });
      hiddenRowEntries.push(el("span", "hidden-share-chip", "\ud83d\ude48 your preview hidden", showOwn));
    } else {
      ownShareHidden = false; // share ended while collapsed
    }
  }

  if (hiddenRowEntries.length > 0) {
    shareSlot.prepend(el("div", "hidden-shares", ...hiddenRowEntries));
  }

  for (const [sid, entry] of sharePanels) {
    if (!liveSids.has(sid)) {
      closePipFor(sid);
      entry.panel.remove();
      sharePanels.delete(sid);
    }
  }

  for (const share of shares) {
    let entry = sharePanels.get(share.sid);

    if (!entry) {
      const video = share.track.attach();
      video.classList.add("screen-share-video");

      if (share.local) {
        video.muted = true; // never monitor our own share audio
      }

      const meta = el("div", "meta");
      const volume = el("div", "share-volume");
      const hint = el("div", "meta capture-quirk-hint");
      const viewControls = el("div", "share-view-controls");

      // Grid mode only (CSS-hidden otherwise): collapse back to focus mode
      // on this stream.
      const focusButton = el("button", "ghost share-view-btn share-focus-btn", "\u2316 Focus");
      focusButton.setAttribute("title", "Show only this stream");
      const focusSid = share.sid;
      focusButton.addEventListener("click", () => {
        shareLayout = "focus";
        rememberShareLayout();
        const visible = findShareTracks().filter((candidate) =>
          candidate.local ? !ownShareHidden : watchedShares.has(candidate.identity)
        );
        const index = visible.findIndex((candidate) => candidate.sid === focusSid);

        if (index >= 0) {
          shareIndex = index;
        }

        syncShareSlot();
      });
      viewControls.append(focusButton);

      // Labelled, not just an icon: with several streams up, hiding a
      // specific one needs to be findable at a glance.
      const hideButton = el("button", "ghost share-view-btn share-hide-btn", hiddenScreenIcon(), el("span", "", "Hide"));
      hideButton.setAttribute(
        "title",
        share.local ? "Hide your own preview" : "Hide this stream (stops downloading it, audio included)"
      );
      const identity = share.identity;
      const isLocalShare = share.local;
      hideButton.addEventListener("click", () => {
        if (isLocalShare) {
          ownShareHidden = true;
          syncShareSlot();
          return;
        }

        watchedShares.delete(identity);
        setShareSubscriptions(identity, false);
        syncShareSlot();
      });
      viewControls.append(hideButton);

      const fullscreenButton = el("button", "ghost share-view-btn", "\u26f6");
      fullscreenButton.setAttribute("title", "Fullscreen (double-click the video works too)");
      viewControls.append(fullscreenButton);
      const fsButton = fullscreenButton;

      if ((docPipApi() || document.pictureInPictureEnabled) && video instanceof HTMLVideoElement) {
        const popOutButton = el("button", "ghost share-view-btn", "\u29c9");
        popOutButton.setAttribute("title", "Pop out (floating window)");
        const shareSid = share.sid;
        const shareIdentity = share.identity;
        popOutButton.addEventListener("click", () => {
          const api = docPipUnavailable ? null : docPipApi();

          if (!api) {
            // Older engines and the desktop shell: classic PiP (no controls
            // of ours, but it floats and keeps playing).
            classicPopOut(video);
            return;
          }

          if (pipWindows.has(shareSid)) {
            closePipFor(shareSid);
            return;
          }

          void (async () => {
            const pipWindow = await api.requestWindow({ width: 640, height: 400 });
            pipWindows.set(shareSid, pipWindow);
            const pipDocument = pipWindow.document;
            pipDocument.addEventListener("contextmenu", (event) => event.preventDefault());

            for (const sheet of document.styleSheets) {
              try {
                const style = pipDocument.createElement("style");
                style.textContent = [...sheet.cssRules].map((rule) => rule.cssText).join("");
                pipDocument.head.append(style);
              } catch {
                // cross-origin sheet; none of ours are
              }
            }

            const pipVolume = document.createElement("input");
            pipVolume.type = "range";
            pipVolume.min = "0";
            pipVolume.max = "100";
            const currentVolume = shareVolumes.get(shareIdentity) ?? 1;
            pipVolume.value = String(Math.round(currentVolume * 100));
            const pipLabel = el("span", "meta share-volume-value", `${Math.round(currentVolume * 100)}%`);
            pipVolume.addEventListener("input", () => {
              const level = Number(pipVolume.value) / 100;
              shareVolumes.set(shareIdentity, level);
              const audioTrack = [...(active?.room.remoteParticipants.values() ?? [])]
                .find((candidate) => candidate.identity === shareIdentity)
                ?.getTrackPublication(Track.Source.ScreenShareAudio)?.track;

              if (audioTrack instanceof RemoteAudioTrack) {
                audioTrack.setVolume(level);
              }

              pipLabel.textContent = `${pipVolume.value}%`;
            });

            const shell = el(
              "div",
              "pip-shell",
              el("div", "pip-bar", el("span", "meta", `${shareIdentity === "you" ? "Your" : `${shareIdentity}'s`} stream`), el("span", "share-volume", el("span", "", "\ud83d\udd0a"), pipVolume, pipLabel))
            );
            const placeholder = el("div", "pip-placeholder", "Popped out \u2014 close the floating window to bring it back");
            video.replaceWith(placeholder);
            shell.append(video);
            pipDocument.body.append(shell);

            pipWindow.addEventListener("pagehide", () => {
              pipWindows.delete(shareSid);
              placeholder.replaceWith(video);
              void video.play().catch(() => {});
              refreshBar();
            });
          })().catch((error) => {
            console.warn("Pop-out window unavailable, using picture-in-picture instead:", error);
            pipWindows.delete(shareSid);
            docPipUnavailable = true;
            // Still inside the click's activation window, so the fallback
            // can open on this same press rather than demanding another.
            classicPopOut(video);
          });
        });
        viewControls.append(popOutButton);
      }

      const videoBox = el("div", "share-video-box", video);
      const resizeHandle = el("div", "share-resize-handle");
      resizeHandle.setAttribute("title", "Drag to resize · double-click to reset");
      const panel = el(
        "div",
        "screen-share-panel",
        el("div", "share-panel-top", meta, el("div", "share-top-right", volume, viewControls)),
        hint,
        videoBox,
        resizeHandle
      );
      // Focus mode: the handle drags this box's height (width is the chat's).
      // Grid mode: the handle drags the shared tile height — every tile in
      // the two-column grid follows, so the set grows together.
      let dragStartY = 0;
      let dragStartHeight = 0;
      const inGrid = () => shareSlot?.classList.contains("grid") ?? false;
      resizeHandle.addEventListener("pointerdown", (event) => {
        dragStartY = event.clientY;
        dragStartHeight = videoBox.offsetHeight;
        resizeHandle.setPointerCapture(event.pointerId);
      });
      resizeHandle.addEventListener("pointermove", (event) => {
        if (!resizeHandle.hasPointerCapture(event.pointerId)) {
          return;
        }

        if (inGrid()) {
          applyGridTileHeight(Math.min(Math.max(dragStartHeight + event.clientY - dragStartY, 140), window.innerHeight * 0.85));
          return;
        }

        const next = Math.min(Math.max(dragStartHeight + event.clientY - dragStartY, 140), maxShareBoxHeight(videoBox));
        videoBox.style.height = `${Math.round(next)}px`;
      });
      // Escape hatch: double-click snaps back to the default size.
      resizeHandle.addEventListener("dblclick", () => {
        if (inGrid()) {
          applyGridTileHeight(null);
          return;
        }

        videoBox.style.height = "";
      });

      // Fullscreen wraps the PANEL, so the volume slider and buttons stay
      // available — and the video is no longer the fullscreen element, which
      // is what summoned Chromium's native controls and their click-to-pause.
      // In fullscreen, a click on the video simply exits.
      fullscreenButton.addEventListener("click", () => {
        if (document.fullscreenElement === panel) {
          void document.exitFullscreen().catch(() => {});
        } else {
          void panel.requestFullscreen().catch(() => {});
        }
      });
      video.addEventListener("dblclick", () => {
        if (document.fullscreenElement === panel) {
          void document.exitFullscreen().catch(() => {});
        } else {
          void panel.requestFullscreen().catch(() => {});
        }
      });
      video.addEventListener("click", () => {
        if (document.fullscreenElement === panel) {
          void document.exitFullscreen().catch(() => {});
        }
      });

      entry = {
        panel,
        meta,
        volume,
        hint,
        fsButton,
      };
      sharePanels.set(share.sid, entry);
      shareSlot.append(entry.panel);
    }

    // The label is cheap to refresh (text only) and, for our own share,
    // doubles as guidance when the browser gave us video without audio —
    // a window share never has audio; entire-screen needs the checkbox.
    entry.meta.textContent = share.local
      ? localShareHasAudio()
        ? `You are sharing your screen (${shareAudioPathLabel()})`
        : noAudioHint()
      : `Watching ${share.identity}'s screen`;

    entry.hint.textContent = share.local ? captureQuirkHint : "";

    if (!share.local) {
      syncShareVolume(entry, share.identity);
    }
  }

  // Several shares: the viewer's saved layout decides. Grid tiles every
  // panel at once; focus shows one behind \u2039 \u203a arrows. All panels stay
  // mounted (hidden) either way, so the streams stay subscribed;
  // adaptiveStream pauses hidden videos and resumes on reveal with at most
  // a brief keyframe wait.
  const nav = shareSlot.querySelector(".share-nav");
  nav?.remove();
  shareSlot.classList.toggle("multi", shares.length > 1);
  shareSlot.classList.toggle("grid", shares.length > 1 && shareLayout === "grid");
  const sharedHeight = loadGridTileHeight();

  if (sharedHeight !== null) {
    shareSlot.style.setProperty("--grid-tile-h", `${sharedHeight}px`);
  }

  if (shares.length <= 1) {
    shareIndex = 0;

    for (const entry of sharePanels.values()) {
      entry.panel.hidden = false;
    }

    clampShareBoxes();
    return;
  }

  if (shareLayout === "grid") {
    for (const entry of sharePanels.values()) {
      entry.panel.hidden = false;
    }

    const focusToggle = el("button", "ghost share-arrow share-layout-toggle", "\u25ad Focus");
    focusToggle.setAttribute("title", "Show one stream at a time");
    focusToggle.addEventListener("click", () => {
      shareLayout = "focus";
      rememberShareLayout();
      syncShareSlot();
    });
    shareSlot.prepend(
      el("div", "share-nav", el("span", "meta", `${shares.length} streams`), focusToggle)
    );
    clampShareBoxes();
    return;
  }

  shareIndex = ((shareIndex % shares.length) + shares.length) % shares.length;
  const current = shares[shareIndex];

  shares.forEach((share, position) => {
    const entry = sharePanels.get(share.sid);

    if (entry) {
      entry.panel.hidden = position !== shareIndex;
    }
  });

  const prev = el("button", "ghost share-arrow", "\u2039");
  const next = el("button", "ghost share-arrow", "\u203a");
  prev.addEventListener("click", () => {
    shareIndex -= 1;
    syncShareSlot();
  });
  next.addEventListener("click", () => {
    shareIndex += 1;
    syncShareSlot();
  });
  const gridToggle = el("button", "ghost share-arrow share-layout-toggle", "⊞ Grid");
  gridToggle.setAttribute("title", "Show all streams at once");
  gridToggle.addEventListener("click", () => {
    shareLayout = "grid";
    rememberShareLayout();
    syncShareSlot();
  });
  shareSlot.prepend(
    el(
      "div",
      "share-nav",
      prev,
      el(
        "span",
        "meta",
        `${shareIndex + 1}/${shares.length} · ${current.local ? "your screen" : `${current.identity}'s screen`}`
      ),
      next,
      gridToggle
    )
  );
  clampShareBoxes();
}

// ---------------------------------------------------------------------------
// Device picker slot — stable unless toggled
// ---------------------------------------------------------------------------

// Shared audio settings UI — one implementation behind both the in-call 🎧
// panel and the settings window. Choices persist for future calls; when a
// call is live they also apply to it immediately.
export async function buildAudioSettings(): Promise<HTMLElement> {
  const room = active?.room ?? null;
  const row = el("div", "call-devices");
  // Every option sits in its own box, with a line saying what it does;
  // boxes are grouped under headings (Devices, Microphone, Streaming,
  // Push to talk).
  // The compact 🎧 panel hides the explanation lines; they stay available
  // as the box's tooltip.
  const optionBox = (head: Node, description?: string, ...extra: Node[]): HTMLElement => {
    const box = el("div", "call-option-box", head, ...(description ? [el("div", "meta call-option-desc", description)] : []), ...extra);

    if (description) {
      box.title = description;
    }

    return box;
  };
  const section = (title: string, ...boxes: Node[]): HTMLElement =>
    el(
      "div",
      `call-settings-section call-settings-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`,
      el("div", "call-settings-title", title),
      ...boxes
    );
  const deviceBoxes: HTMLElement[] = [];
  const streamingBoxes: HTMLElement[] = [];

  const addSelect = async (kind: MediaDeviceKind, label: string, storageKey: string) => {
    let allDevices: MediaDeviceInfo[];

    try {
      allDevices = await Room.getLocalDevices(kind, true);
    } catch {
      // No permission (denied prompt, opened settings before ever joining a
      // call): skip the device pickers, keep quality + mic processing.
      return;
    }

    // The capture sink is plumbing, not a speaker: sending call audio there
    // would put the call back into the share (echo).
    const devices = allDevices.filter((device) => !/venpoint.share.capture/i.test(device.label));

    if (devices.length === 0) {
      return;
    }

    const select = document.createElement("select");
    const activeId = room?.getActiveDevice(kind) ?? savedDevice(storageKey);

    for (const device of devices) {
      const option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label || `${label} ${select.options.length + 1}`;
      option.selected = device.deviceId === activeId;
      select.append(option);
    }

    select.addEventListener("change", () => {
      rememberDevice(storageKey, select.value);
      void room?.switchActiveDevice(kind, select.value).catch((error) => {
        console.warn(`Switching ${kind} failed:`, error);
      });
    });

    deviceBoxes.push(optionBox(el("label", "call-device", el("span", "call-option-name", label), select)));
  };

  await addSelect("audioinput", "Microphone", MIC_DEVICE_KEY);

  // Firefox has no setSinkId: output follows the OS default there.
  if (canPickOutput()) {
    await addSelect("audiooutput", "Output", OUTPUT_DEVICE_KEY);
  }

  // Share quality: applies to the NEXT share you start.
  const qualitySelect = document.createElement("select");

  for (const [value, label] of [["1080", "1080p 30fps"], ["720", "720p 30fps (half the bandwidth)"]] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    option.selected = shareQuality() === value;
    qualitySelect.append(option);
  }

  qualitySelect.addEventListener("change", () => rememberDevice(SHARE_QUALITY_KEY, qualitySelect.value));
  streamingBoxes.push(
    optionBox(
      el("label", "call-device", el("span", "call-option-name", "Stream quality"), qualitySelect),
      "Applies to the next stream you start. 720p uses half the bandwidth."
    )
  );

  // Mic processing: the browser DSP toggles restart the mic with new
  // constraints; the gate is our own worklet with a live threshold slider.
  const proc = micProcSettings();
  const marker = desktopMarker();

  const gateSlider = document.createElement("input");
  gateSlider.type = "range";
  gateSlider.min = "-80";
  gateSlider.max = "-20";
  gateSlider.step = "1";
  gateSlider.value = String(proc.gateDb);
  gateSlider.disabled = !proc.gate;
  gateSlider.title = "Gate threshold: sounds quieter than this are muted (left = lets more through)";
  gateSlider.addEventListener("input", () => {
    const db = Number(gateSlider.value);
    rememberMicProc({ ...micProcSettings(), gateDb: db });
    const param = gateNode?.parameters.get("thresholdDb");

    if (param) {
      param.value = db;
    }
  });

  // Auto gain's sub-option (desktop app): whether it may also move the
  // computer's own microphone volume. Off by default; the shell decides at
  // launch, so a change applies after a restart.
  let agcSystemBox: HTMLElement | null = null;
  let agcSystemInput: HTMLInputElement | null = null;

  if (marker?.agcSystemVolume && marker.setAgcSystemVolume) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "agc-system-volume";
    const note = el("div", "meta call-option-desc agc-system-note");
    const describeSystem = (enabled: boolean, applied: boolean) => {
      note.textContent =
        (enabled
          ? "On: auto gain may also turn your computer's microphone volume up or down, which can leave you very quiet in later calls."
          : "Off (recommended): auto gain only evens out your voice inside Venpoint and never touches your computer's microphone volume.") +
        (enabled !== applied ? " Restart Venpoint to apply." : "");
      // Shown even in the compact panel while a restart is pending.
      note.classList.toggle("needs-restart", enabled !== applied);
    };
    void marker.agcSystemVolume().then(({ enabled, applied }) => {
      input.checked = enabled;
      describeSystem(enabled, applied);
      input.addEventListener("change", () => {
        void marker.setAgcSystemVolume!(input.checked).then((next) => describeSystem(next.enabled, next.applied));
      });
    });
    agcSystemInput = input;
    agcSystemBox = el(
      "div",
      "call-option-sub",
      el("label", "call-micproc-toggle", input, el("span", "call-option-name", "Let auto gain change my computer's microphone volume")),
      note
    );
  }

  const procBoxes: HTMLElement[] = [];
  const addToggle = (label: string, key: "ns" | "ec" | "agc" | "gate", description: string, ...extra: Node[]) => {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = proc[key];
    box.addEventListener("change", () => {
      rememberMicProc({ ...micProcSettings(), [key]: box.checked });

      if (key === "gate") {
        gateSlider.disabled = !box.checked;
      }

      if (key === "agc" && agcSystemInput) {
        agcSystemInput.disabled = !box.checked;
      }

      if (active) {
        void applyMicProcessing(active.room);
      }
    });
    procBoxes.push(optionBox(el("label", "call-micproc-toggle", box, el("span", "call-option-name", label)), description, ...extra));
  };

  if (agcSystemInput) {
    agcSystemInput.disabled = !proc.agc;
  }

  addToggle(
    "Auto gain",
    "agc",
    marker
      ? "Evens out your voice so you are neither too quiet nor too loud."
      : "Evens out your voice so you are neither too quiet nor too loud. In a web browser it may also change your computer's microphone volume; the desktop app can prevent that.",
    ...(agcSystemBox ? [agcSystemBox] : [])
  );
  addToggle("Noise suppression", "ns", "Filters out background noise. It can make your voice very quiet; leave it off unless you need it.");
  addToggle("Echo cancellation", "ec", "Stops others hearing themselves when you use speakers instead of headphones.");
  addToggle(
    "Noise gate",
    "gate",
    "Mutes your mic below a set loudness, so breathing and keyboard noise stay out.",
    el("label", "call-micproc-toggle call-gate-threshold", el("span", "meta", "Threshold"), gateSlider)
  );

  // Linux desktop: the share-audio capture sink is opt-out for people whose
  // routing must not be touched (mixer interfaces with per-app channels).

  if (desktopPlatform() === "linux" && marker?.setSystemAudioMode) {
    const captureBox = document.createElement("input");
    captureBox.type = "checkbox";
    captureBox.checked = true;
    void marker
      .systemAudioStatus?.()
      .then((status) => {
        captureBox.checked = status.mode !== "off";
      })
      .catch(() => {});
    captureBox.addEventListener("change", () => {
      void marker.setSystemAudioMode?.(captureBox.checked ? "auto" : "off");
    });
    streamingBoxes.push(
      optionBox(
        el("label", "call-micproc-toggle", captureBox, el("span", "call-option-name", "Capture system audio for streams")),
        "While you stream, Venpoint makes a capture sink your default output so your friends hear your game. " +
          "Turn this off if you route apps to specific channels of an audio interface — your routing is then never touched (streams go out without system audio)."
      )
    );
  }

  // Desktop: one-click diagnostics for share audio (what the picker chose,
  // what the shell targeted, what the audio engine answered).
  if (marker?.shareAudioDiagnostics) {
    const diagButton = el("button", "ghost call-diag-btn", "Copy audio diagnostics");
    const diagStatus = el("span", "meta call-diag-status");
    diagButton.addEventListener("click", () => {
      diagButton.setAttribute("disabled", "");
      diagStatus.textContent = "Collecting…";
      void (async () => {
        try {
          const report = await marker.shareAudioDiagnostics!();
          const text = JSON.stringify(report, null, 2);
          await navigator.clipboard.writeText(text);
          diagStatus.textContent = (report as { busy?: boolean }).busy
            ? "Copied the log (stop sharing to include the capture probe)."
            : `Copied ${text.split("\n").length} lines — paste them to whoever is debugging.`;
        } catch (error) {
          diagStatus.textContent = `Could not collect: ${error instanceof Error ? error.message : String(error)}`;
        } finally {
          diagButton.removeAttribute("disabled");
        }
      })();
    });
    streamingBoxes.push(optionBox(el("div", "call-diag", diagButton, diagStatus), "For troubleshooting stream audio: copies a report to paste to whoever is helping."));
  }

  // Push to talk.
  const ptt = pttSettings();
  const pttRow = el("div", "call-ptt");
  const pttBox = document.createElement("input");
  pttBox.type = "checkbox";
  pttBox.checked = ptt.enabled;
  const keyButton = el("button", "ghost call-ptt-key", ptt.code ? ptt.label : "Set key");
  const clearButton = el("button", "ghost call-ptt-clear", "Clear");
  const pttStatus = el("span", "meta call-ptt-status");

  const describe = () => {
    const current = pttSettings();
    keyButton.textContent = current.code ? current.label : "Set key";
    pttStatus.textContent = !current.enabled
      ? ""
      : !current.code
        ? "Pick a key to enable push-to-talk."
        : desktopMarker()?.setPushToTalkKey
          ? pttGlobal
            ? `Hold ${current.label} to talk — works from inside any app.`
            : `Hold ${current.label} to talk while Venpoint is focused.`
          : `Hold ${current.label} to talk while this tab is focused.`;
  };

  pttBox.addEventListener("change", () => {
    rememberPtt({ ...pttSettings(), enabled: pttBox.checked });
    void applyPttModeChange().then(describe);
  });

  keyButton.addEventListener("click", () => {
    keyButton.textContent = "Press a key…";
    const finish = (code: string | null) => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onMouse, true);

      if (code) {
        rememberPtt({ ...pttSettings(), code, label: pttLabelFor(code) });
      }

      void applyPttModeChange().then(describe);
    };
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      finish(event.code === "Escape" ? null : event.code);
    };
    const onMouse = (event: MouseEvent) => {
      const code = pttCodeOf(event);

      if (code) {
        event.preventDefault();
        event.stopPropagation();
        finish(code);
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onMouse, true);
  });

  clearButton.addEventListener("click", () => {
    rememberPtt({ ...pttSettings(), code: null, label: "" });
    void applyPttModeChange().then(describe);
  });

  pttRow.append(
    el("label", "call-micproc-toggle", pttBox, el("span", "call-option-name", "Push to talk")),
    keyButton,
    clearButton,
    pttStatus
  );
  row.append(
    ...(deviceBoxes.length > 0 ? [section("Devices", ...deviceBoxes)] : []),
    section("Microphone", ...procBoxes),
    section("Streaming", ...streamingBoxes),
    section("Push to talk", optionBox(pttRow, "Your mic only sends while you hold the key."))
  );
  describe();
  return row;
}

async function rebuildDevicesSlot(): Promise<void> {
  if (!devicesSlot || !active) {
    return;
  }

  if (!showDevices) {
    devicesSlot.replaceChildren();
    return;
  }

  devicesSlot.replaceChildren(await buildAudioSettings());
}

// ---------------------------------------------------------------------------
// Chips + controls — rebuilt on every event
// ---------------------------------------------------------------------------

// Speaking is the highest-frequency signal in a call, so it flips a class
// on the existing chips instead of rebuilding the bar — instant, and immune
// to the press-time render deferral (which used to hold the ring back for
// as long as a button or slider was held down).
function updateSpeakingChips(room: Room): void {
  if (!chipsSlot) {
    return;
  }

  for (const participant of [room.localParticipant, ...room.remoteParticipants.values()]) {
    const chip = chipsSlot.querySelector(`.call-chip[data-identity="${CSS.escape(participant.identity)}"]`);
    chip?.classList.toggle("speaking", participant.isSpeaking);
  }
}

function refreshBar(): void {
  // Roster/track changes rebuild the bar; during a press that swallowed
  // the in-flight click ("takes two clicks"), so rebuilds are deferred.
  if (guardRender("callbar", refreshBar)) {
    return;
  }

  if (!mountedBar?.isConnected || !active || !chipsSlot || !controlsSlot || !hooks) {
    return;
  }

  const room = active.room;

  const chips: HTMLElement[] = [];

  for (const participant of [room.localParticipant, ...room.remoteParticipants.values()]) {
    const isLocal = participant === room.localParticipant;
    const micPublication = participant.getTrackPublication(Track.Source.Microphone);
    const micOff = !micPublication || micPublication.isMuted;
    const chip = el(
      "span",
      `call-chip${participant.isSpeaking ? " speaking" : ""}`,
      hooks.avatarFor(participant.identity),
      el("span", "", isLocal ? "you" : participant.identity),
      micOff ? el("span", "call-mic-off", "🎙️̸") : ""
    );
    chip.dataset.identity = participant.identity;

    if (!isLocal) {
      chip.setAttribute("title", "Right-click: adjust their volume");
      chip.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        openUserVolumePopover(participant.identity, chip.getBoundingClientRect());
      });
    }

    chips.push(chip);
  }

  chipsSlot.replaceChildren(...chips);

  const controls: HTMLElement[] = [];

  const micOn = room.localParticipant.isMicrophoneEnabled;
  const ptt = pttActive();
  const muteButton = el(
    "button",
    `ghost${ptt && pttHardMuted ? " active" : ""}`,
    ptt ? (pttHardMuted ? "Unmute (PTT)" : `🎙 PTT · ${pttSettings().label}`) : micOn ? "Mute" : "Unmute"
  );

  if (ptt) {
    muteButton.setAttribute(
      "title",
      pttHardMuted
        ? "Push-to-talk is on and the mic is hard-muted — click to let the key open it again"
        : `Push-to-talk: hold ${pttSettings().label} to talk${pttGlobal ? " (works from any app)" : " (while Venpoint is focused)"}. Click to mute entirely.`
    );
  }

  muteButton.addEventListener("click", () => {
    (muteButton as HTMLButtonElement).disabled = true;
    void toggleCallMute();
  });
  controls.push(muteButton);

  const deafenButton = el("button", `ghost${deafened ? " active" : ""}`, deafened ? "Undeafen" : "Deafen");
  deafenButton.setAttribute("title", deafened ? "Hear the call again" : "Silence everyone (also mutes your mic)");
  deafenButton.addEventListener("click", () => {
    (deafenButton as HTMLButtonElement).disabled = true;
    toggleCallDeafen();
  });
  controls.push(deafenButton);

  if (typeof navigator.mediaDevices?.getDisplayMedia === "function") {
    const sharing = room.localParticipant.isScreenShareEnabled;
    const shareButton = el("button", "ghost", sharePending ? "Opening picker…" : sharing ? "Stop sharing" : "Share screen");
    (shareButton as HTMLButtonElement).disabled = sharePending;
    shareButton.addEventListener("click", () => {
      (shareButton as HTMLButtonElement).disabled = true;

      if (!sharing) {
        sharePending = true;
        shareButton.textContent = "Opening picker…";
      }

      // audio:true asks the browser to include tab/system audio where the
      // OS supports it (tab shares everywhere; whole-screen on Windows).
      // Motion profile: the default share encoding favors static detail and
      // collapses to a slideshow under movement; 1080p30 with a real bitrate
      // keeps games and video watchable.
      const preset = shareQuality() === "720" ? ScreenSharePresets.h720fps30 : ScreenSharePresets.h1080fps30;
      const startShare = (withAudio: boolean) =>
        room.localParticipant.setScreenShareEnabled(
          !sharing,
          {
            audio: withAudio,
            ...(withAudio ? { systemAudio: "include" as const } : {}),
            contentHint: "motion",
            resolution: preset.resolution,
          },
          {
            screenShareEncoding: preset.encoding,
            // At 1080p, a lower simulcast layer lets weak viewers drop to
            // 720p instead of stuttering; a 720p share is already the floor.
            ...(shareQuality() === "1080" ? { screenShareSimulcastLayers: [ScreenSharePresets.h720fps30] } : {}),
          }
        );

      // The OS ends the capture track when the shared window closes (or the
      // user hits the browser's "Stop sharing"); without this the share's
      // audio, chrome and "Stop sharing" button lived on with a dead video.
      const watchShareEnd = () => {
        const track = room.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track?.mediaStreamTrack;

        if (!track) {
          return;
        }

        track.addEventListener(
          "ended",
          () => {
            // A normal Stop calls track.stop(), which never fires "ended" on
            // this track, so this is always an external end. LiveKit may
            // already have unpublished the video; the rest is idempotent.
            void room.localParticipant.setScreenShareEnabled(false).catch(() => {});
            dropMonitorAudio(room);
            stopNativeShareAudio(room);
            shareAudioPath = null;
            noteShareAudio("renderer:share-ended-by-source", {});
            showShareError("Your share ended: the window you were sharing was closed.");
            refreshBar();
          },
          { once: true }
        );
      };

      const afterShareChange = () => {
        if (sharing) {
          dropMonitorAudio(room);
          stopNativeShareAudio(room);
          shareAudioPath = null;
          noteShareAudio("renderer:share-stopped", {});
        } else {
          watchShareEnd();
          if (desktopPlatform() === "linux") {
            void routeCallAudioToRealDevice(room);
          }

          void maybeAddMonitorAudio(room);
        }

        refreshBar();
      };

      lastError = "";
      shareAudioError = "";

      // Closing the picker is a cancel, not a failure. Browsers say
      // NotAllowedError; the desktop shell's picker ✕ surfaces as
      // AbortError ("Invalid capture constraints") — verified empirically.
      // Both must end the attempt quietly: no video-only retry (which
      // reopened the picker at the user) and no error banner.
      const isShareCancel = (error: unknown): boolean => {
        const name = error instanceof Error ? error.name : "";
        return name === "NotAllowedError" || name === "AbortError";
      };

      // Share errors are transient context, not state: show, then let go.
      const showShareError = (message: string) => {
        lastError = message;
        refreshBar();
        window.setTimeout(() => {
          if (lastError === message) {
            lastError = "";
            refreshBar();
          }
        }, 12000);
      };

      void (async () => {
        try {
          // Windows desktop: the picker comes FIRST — its audio choice
          // (everything / only this app / none) decides what the native
          // process-loopback capture targets. The share starts audio-less
          // (audio:false is the one case the shell's device-loopback attach
          // skips), then the native track is published as the share's audio.
          // If native capture fails and "everything" was chosen, the share is
          // restarted with device loopback — the shell reuses the pick, so
          // no second picker — reason preserved for the hint.
          if (!sharing && desktopPlatform() === "win32") {
            await startShare(false);
            sharePending = false;
            const nativeTrack = await startNativeShareAudio();

            if (nativeTrack) {
              try {
                await room.localParticipant.publishTrack(nativeTrack, { source: Track.Source.ScreenShareAudio });
                shareAudioPath = { path: "native", target: nativeTargetLabel };
                noteShareAudio("renderer:published", { path: "native", target: nativeTargetLabel });
              } catch (error) {
                console.warn("Publishing native share audio failed:", error);
                nativeAudioReason = error instanceof Error ? error.message : String(error);
                stopNativeShareAudio(room);
              }
            } else if (!nativeAudioDeclined && nativeAudioMode === "all") {
              try {
                await room.localParticipant.setScreenShareEnabled(false);
                await startShare(true);
                shareAudioPath = { path: "loopback", target: "everything, Venpoint included" };
                noteShareAudio("renderer:fallback-loopback", { reason: nativeAudioReason });
              } catch (error) {
                if (isShareCancel(error)) {
                  throw error;
                }

                console.warn("Device-loopback fallback failed; sharing video only:", error);
                shareAudioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
                await startShare(false);
              }
            }

            afterShareChange();
            return;
          }

          await startShare(true);
          sharePending = false;

          if (desktopPlatform() === "linux") {
            shareAudioPath = { path: "sink", target: "" }; // target text comes from the shell status
          }

          afterShareChange();
        } finally {
          sharePending = false;
        }
      })()
        .catch((error) => {
          if (isShareCancel(error)) {
            shareAudioError = "";
            refreshBar();
            return;
          }

          // Anything else is likely the audio half of the capture dying
          // (Windows loopback on some drivers): retry once without audio so
          // video still flows, and say so instead of failing silently.
          console.warn("Share with audio failed; retrying video-only:", error);
          shareAudioError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);

          if (sharing) {
            refreshBar();
            return;
          }

          void startShare(false)
            .then(afterShareChange)
            .catch((secondError) => {
              if (isShareCancel(secondError)) {
                shareAudioError = "";
                refreshBar();
                return;
              }

              console.error("Screen share failed:", secondError);
              showShareError(
                `Screen share failed: ${secondError instanceof Error ? secondError.message : String(secondError)}`
              );
            });
        });
    });
    controls.push(shareButton);
  }

  const devicesButton = el("button", `ghost${showDevices ? " active" : ""}`, "🎧");
  devicesButton.setAttribute("title", "Audio devices");
  devicesButton.addEventListener("click", () => {
    showDevices = !showDevices;
    void rebuildDevicesSlot();
    refreshBar();
  });
  controls.push(devicesButton);

  if (!room.canPlaybackAudio) {
    const unblock = el("button", "", "Enable audio");
    unblock.addEventListener("click", () => void room.startAudio().then(refreshBar, refreshBar));
    controls.push(unblock);
  }

  const leaveButton = el("button", "danger", "Leave");
  leaveButton.addEventListener("click", () => void leaveCall());
  controls.push(leaveButton);

  controlsSlot.replaceChildren(...controls);

  if (errorSlot) {
    errorSlot.textContent = lastError;
  }

  syncShareSlot();
}

// Mounted by the chat view when the on-screen conversation has the active
// call. Returns null otherwise (the floating pill covers that case).
export function renderCallBar(conversationKey: string): HTMLElement | null {
  if (!active || active.conversationKey !== conversationKey) {
    return null;
  }

  // App-wide re-renders (a message arriving, a toggle) happen constantly
  // during a call. Reuse the live bar instead of rebuilding it: the playing
  // share <video> is never re-attached, so it keeps its size and playback —
  // rebuilding it left a zero-height video at scroll-restore time, and the
  // chat viewport jumped by the video's height once frames arrived.
  if (mountedBar) {
    // Chips may be stale if the bar spent time detached (user visited
    // another conversation); resync once it is back in the DOM.
    queueMicrotask(refreshBar);
    return mountedBar;
  }

  chipsSlot = el("div", "call-participants");
  controlsSlot = el("div", "call-controls");
  devicesSlot = el("div", "call-devices-slot");
  shareSlot = el("div", "share-slot");
  sharePanels.clear(); // full mount: panels re-attach once each

  errorSlot = el("div", "call-error");
  errorSlot.textContent = lastError;
  mountedBar = el(
    "div",
    "call-bar",
    el("div", "call-top", chipsSlot, controlsSlot),
    devicesSlot,
    errorSlot,
    shareSlot
  );

  // Populate once the bar is in the DOM (refreshBar checks isConnected).
  queueMicrotask(() => {
    refreshBar();
    void rebuildDevicesSlot();
  });

  return mountedBar;
}

// Small fixed pill shown while in a call but viewing another conversation.
// Draggable: release snaps it to the nearest corner, remembered per browser.
const PILL_CORNER_KEY = "venpoint.call.pillcorner";
const PILL_CORNERS = ["tl", "tr", "bl", "br"] as const;
type PillCorner = (typeof PILL_CORNERS)[number];

function pillCorner(): PillCorner {
  const saved = savedDevice(PILL_CORNER_KEY);
  return (PILL_CORNERS as readonly string[]).includes(saved ?? "") ? (saved as PillCorner) : "tl";
}

export function renderCallPill(currentKey: string | null): HTMLElement | null {
  if (!active || !hooks || active.conversationKey === currentKey) {
    return null;
  }

  const key = active.conversationKey;
  const pill = el("button", `call-pill pill-${pillCorner()}`, `📞 In call · ${hooks.labelFor(key)}`);

  pill.addEventListener("pointerdown", (downEvent) => {
    downEvent.preventDefault();
    const startX = downEvent.clientX;
    const startY = downEvent.clientY;
    let dragging = false;

    const onMove = (moveEvent: PointerEvent) => {
      if (!dragging && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 6) {
        dragging = true;
        pill.classList.add("dragging");
      }

      if (dragging) {
        pill.style.left = `${moveEvent.clientX - pill.offsetWidth / 2}px`;
        pill.style.top = `${moveEvent.clientY - pill.offsetHeight / 2}px`;
        pill.style.right = "auto";
        pill.style.bottom = "auto";
      }
    };

    const onUp = (upEvent: PointerEvent) => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);

      if (!dragging) {
        hooks?.openConversation(key);
        return;
      }

      const corner: PillCorner = `${upEvent.clientY < window.innerHeight / 2 ? "t" : "b"}${
        upEvent.clientX < window.innerWidth / 2 ? "l" : "r"
      }` as PillCorner;
      rememberDevice(PILL_CORNER_KEY, corner);
      pill.classList.remove("dragging", ...PILL_CORNERS.map((name) => `pill-${name}`));
      pill.classList.add(`pill-${corner}`);
      pill.style.left = "";
      pill.style.top = "";
      pill.style.right = "";
      pill.style.bottom = "";
    };

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
  });

  return pill;
}
