import { Room, RoomEvent, Track } from "livekit-client";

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
let chipsSlot: HTMLElement | null = null;
let controlsSlot: HTMLElement | null = null;
let devicesSlot: HTMLElement | null = null;
let shareSlot: HTMLElement | null = null;
let showDevices = false;
let shareTrackSid: string | null = null;
let shareVideo: HTMLMediaElement | null = null;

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

function cleanup(): void {
  audioSink?.replaceChildren();
  active = null;
  mountedBar = null;
  chipsSlot = null;
  controlsSlot = null;
  devicesSlot = null;
  shareSlot = null;
  showDevices = false;
  shareTrackSid = null;
  shareVideo = null;
  hooks?.onMajorChange();
}

export async function joinCall(conversationKey: string, wsUrl: string, token: string): Promise<void> {
  if (active) {
    await leaveCall();
  }

  lastError = "";
  const savedMic = savedDevice(MIC_DEVICE_KEY);
  const savedOutput = savedDevice(OUTPUT_DEVICE_KEY);
  const room = new Room({
    adaptiveStream: true,
    dynacast: true,
    ...(savedMic ? { audioCaptureDefaults: { deviceId: savedMic } } : {}),
    ...(savedOutput && canPickOutput() ? { audioOutput: { deviceId: savedOutput } } : {}),
  });

  room
    .on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) {
        ensureAudioSink().append(track.attach());
      }

      refreshBar();
    })
    .on(RoomEvent.TrackUnsubscribed, (track) => {
      for (const element of track.detach()) {
        element.remove();
      }

      refreshBar();
    })
    .on(RoomEvent.ParticipantConnected, refreshBar)
    .on(RoomEvent.ParticipantDisconnected, refreshBar)
    .on(RoomEvent.ActiveSpeakersChanged, refreshBar)
    .on(RoomEvent.TrackMuted, refreshBar)
    .on(RoomEvent.TrackUnmuted, refreshBar)
    .on(RoomEvent.LocalTrackPublished, refreshBar)
    .on(RoomEvent.LocalTrackUnpublished, refreshBar)
    .on(RoomEvent.AudioPlaybackStatusChanged, refreshBar)
    .on(RoomEvent.Disconnected, cleanup);

  await room.connect(wsUrl, token);
  active = { conversationKey, room };

  try {
    // Inside the click gesture: mic permission + autoplay unlock together.
    await room.localParticipant.setMicrophoneEnabled(true);
    await room.startAudio();
  } catch (error) {
    lastError =
      error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "NotFoundError")
        ? "Microphone unavailable — you are connected listen-only. Check browser permissions."
        : "Could not enable the microphone.";
    console.warn("Mic setup failed:", error);
  }

  hooks?.onMajorChange();
}

export async function leaveCall(): Promise<void> {
  const room = active?.room;

  if (room) {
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

function findShareTrack(): { track: Track; sid: string; identity: string; local: boolean } | null {
  if (!active) {
    return null;
  }

  for (const participant of active.room.remoteParticipants.values()) {
    const publication = participant.getTrackPublication(Track.Source.ScreenShare);

    if (publication?.track && publication.isSubscribed) {
      return { track: publication.track, sid: publication.trackSid, identity: participant.identity, local: false };
    }
  }

  const own = active.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);

  if (own?.track) {
    return { track: own.track, sid: own.trackSid, identity: "you", local: true };
  }

  return null;
}

function syncShareSlot(): void {
  if (!shareSlot) {
    return;
  }

  const share = findShareTrack();

  if ((share?.sid ?? null) === shareTrackSid) {
    return; // same track (or still none): leave the playing <video> alone
  }

  shareVideo?.remove();
  shareVideo = null;
  shareTrackSid = share?.sid ?? null;
  shareSlot.replaceChildren();

  if (share) {
    shareVideo = share.track.attach();
    shareVideo.classList.add("screen-share-video");

    if (share.local) {
      shareVideo.muted = true; // never monitor our own share audio
    }

    shareSlot.append(
      el(
        "div",
        "screen-share-panel",
        el("div", "meta", share.local ? "You are sharing your screen" : `Watching ${share.identity}'s screen`),
        shareVideo
      )
    );
  }
}

// ---------------------------------------------------------------------------
// Device picker slot — stable unless toggled
// ---------------------------------------------------------------------------

async function rebuildDevicesSlot(): Promise<void> {
  if (!devicesSlot || !active) {
    return;
  }

  if (!showDevices) {
    devicesSlot.replaceChildren();
    return;
  }

  const room = active.room;
  const row = el("div", "call-devices");

  const addSelect = async (kind: MediaDeviceKind, label: string, storageKey: string) => {
    const devices = await Room.getLocalDevices(kind, true);

    if (devices.length === 0) {
      return;
    }

    const select = document.createElement("select");
    const activeId = room.getActiveDevice(kind) ?? savedDevice(storageKey);

    for (const device of devices) {
      const option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label || `${label} ${select.options.length + 1}`;
      option.selected = device.deviceId === activeId;
      select.append(option);
    }

    select.addEventListener("change", () => {
      rememberDevice(storageKey, select.value);
      void room.switchActiveDevice(kind, select.value).catch((error) => {
        console.warn(`Switching ${kind} failed:`, error);
      });
    });

    row.append(el("label", "call-device", el("span", "meta", label), select));
  };

  await addSelect("audioinput", "Microphone", MIC_DEVICE_KEY);

  // Firefox has no setSinkId: output follows the OS default there.
  if (canPickOutput()) {
    await addSelect("audiooutput", "Output", OUTPUT_DEVICE_KEY);
  }

  devicesSlot.replaceChildren(row);
}

// ---------------------------------------------------------------------------
// Chips + controls — rebuilt on every event
// ---------------------------------------------------------------------------

function refreshBar(): void {
  if (!mountedBar?.isConnected || !active || !chipsSlot || !controlsSlot || !hooks) {
    return;
  }

  const room = active.room;

  const chips: HTMLElement[] = [];

  for (const participant of [room.localParticipant, ...room.remoteParticipants.values()]) {
    const isLocal = participant === room.localParticipant;
    const micPublication = participant.getTrackPublication(Track.Source.Microphone);
    const micOff = !micPublication || micPublication.isMuted;
    chips.push(
      el(
        "span",
        `call-chip${participant.isSpeaking ? " speaking" : ""}`,
        hooks.avatarFor(participant.identity),
        el("span", "", isLocal ? "you" : participant.identity),
        micOff ? el("span", "call-mic-off", "🎙️̸") : ""
      )
    );
  }

  chipsSlot.replaceChildren(...chips);

  const controls: HTMLElement[] = [];

  const micOn = room.localParticipant.isMicrophoneEnabled;
  const muteButton = el("button", "ghost", micOn ? "Mute" : "Unmute");
  muteButton.addEventListener("click", () => {
    (muteButton as HTMLButtonElement).disabled = true;
    void room.localParticipant.setMicrophoneEnabled(!micOn).then(refreshBar, refreshBar);
  });
  controls.push(muteButton);

  if (typeof navigator.mediaDevices?.getDisplayMedia === "function") {
    const sharing = room.localParticipant.isScreenShareEnabled;
    const shareButton = el("button", "ghost", sharing ? "Stop sharing" : "Share screen");
    shareButton.addEventListener("click", () => {
      (shareButton as HTMLButtonElement).disabled = true;
      // audio:true asks the browser to include tab/system audio where the
      // OS supports it (tab shares everywhere; whole-screen on Windows).
      void room.localParticipant
        .setScreenShareEnabled(!sharing, { audio: true })
        .then(refreshBar)
        .catch((error) => {
          // Cancelling the OS picker is a normal path, not an error state.
          if (!(error instanceof DOMException && error.name === "NotAllowedError")) {
            console.warn("Screen share failed:", error);
          }

          refreshBar();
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
  syncShareSlot();
}

// Mounted by the chat view when the on-screen conversation has the active
// call. Returns null otherwise (the floating pill covers that case).
export function renderCallBar(conversationKey: string): HTMLElement | null {
  if (!active || active.conversationKey !== conversationKey) {
    return null;
  }

  chipsSlot = el("div", "call-participants");
  controlsSlot = el("div", "call-controls");
  devicesSlot = el("div", "call-devices-slot");
  shareSlot = el("div", "share-slot");
  shareTrackSid = null; // full mount: the share panel re-attaches once
  shareVideo = null;

  mountedBar = el(
    "div",
    "call-bar",
    el("div", "call-top", chipsSlot, controlsSlot),
    devicesSlot,
    ...(lastError ? [el("div", "call-error", lastError)] : []),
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
export function renderCallPill(currentKey: string | null): HTMLElement | null {
  if (!active || !hooks || active.conversationKey === currentKey) {
    return null;
  }

  const key = active.conversationKey;
  const pill = el("button", "call-pill", `📞 In call · ${hooks.labelFor(key)}`);
  pill.addEventListener("click", () => hooks?.openConversation(key));
  return pill;
}
