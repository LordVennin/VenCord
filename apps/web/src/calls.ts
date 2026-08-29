import { Room, RoomEvent, Track } from "livekit-client";

// Voice calls through the LiveKit SFU. This module owns all call state and
// renders its own DOM subtree: speaking indicators and track changes update
// several times a second, far too often for the app-wide re-render — so the
// call bar patches itself in place, and only join/leave (which change the
// header button and layout) escalate to a full render via onMajorChange.
//
// Media is DTLS-SRTP encrypted client<->SFU; the server forwards packets and
// never records. (Full E2EE via insertable streams is a planned follow-up.)

type CallHooks = {
  onMajorChange: () => void;
  avatarFor: (username: string) => HTMLElement;
  openConversation: (key: string) => void;
  labelFor: (conversationKey: string) => string;
};

let hooks: CallHooks | null = null;
let active: { conversationKey: string; room: Room } | null = null;
let audioSink: HTMLElement | null = null;
let mountedBar: HTMLElement | null = null;
let lastError = "";

export function initCalls(callHooks: CallHooks): void {
  hooks = callHooks;
}

export function activeCallKey(): string | null {
  return active?.conversationKey ?? null;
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

function refreshBar(): void {
  if (mountedBar?.isConnected && active) {
    const rebuilt = buildCallBar();
    mountedBar.replaceWith(rebuilt);
    mountedBar = rebuilt;
  }
}

function cleanup(): void {
  audioSink?.replaceChildren();
  active = null;
  mountedBar = null;
  hooks?.onMajorChange();
}

export async function joinCall(conversationKey: string, wsUrl: string, token: string): Promise<void> {
  if (active) {
    await leaveCall();
  }

  lastError = "";
  const room = new Room({ adaptiveStream: true, dynacast: true });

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

function screenShare(): { element: HTMLElement; identity: string; local: boolean } | null {
  if (!active) {
    return null;
  }

  for (const participant of active.room.remoteParticipants.values()) {
    const publication = participant.getTrackPublication(Track.Source.ScreenShare);

    if (publication?.track && publication.isSubscribed) {
      const video = publication.track.attach();
      video.classList.add("screen-share-video");
      return { element: video, identity: participant.identity, local: false };
    }
  }

  const own = active.room.localParticipant.getTrackPublication(Track.Source.ScreenShare);

  if (own?.track) {
    const video = own.track.attach();
    video.classList.add("screen-share-video");
    video.muted = true; // never monitor our own share audio
    return { element: video, identity: "you", local: true };
  }

  return null;
}

function el(tag: string, className: string, ...children: Array<Node | string>): HTMLElement {
  const node = document.createElement(tag);

  if (className) {
    node.className = className;
  }

  node.append(...children);
  return node;
}

function buildCallBar(): HTMLElement {
  const call = active;

  if (!call || !hooks) {
    return el("div", "");
  }

  const room = call.room;
  const bar = el("div", "call-bar");

  const everyone = [room.localParticipant, ...room.remoteParticipants.values()];
  const strip = el("div", "call-participants");

  for (const participant of everyone) {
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
    strip.append(chip);
  }

  const controls = el("div", "call-controls");

  const micOn = room.localParticipant.isMicrophoneEnabled;
  const muteButton = el("button", "ghost", micOn ? "Mute" : "Unmute") as HTMLButtonElement;
  muteButton.addEventListener("click", () => {
    muteButton.disabled = true;
    void room.localParticipant.setMicrophoneEnabled(!micOn).then(refreshBar, refreshBar);
  });
  controls.append(muteButton);

  if (typeof navigator.mediaDevices?.getDisplayMedia === "function") {
    const sharing = room.localParticipant.isScreenShareEnabled;
    const shareButton = el("button", "ghost", sharing ? "Stop sharing" : "Share screen") as HTMLButtonElement;
    shareButton.addEventListener("click", () => {
      shareButton.disabled = true;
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
    controls.append(shareButton);
  }

  if (!room.canPlaybackAudio) {
    const unblock = el("button", "", "Enable audio");
    unblock.addEventListener("click", () => void room.startAudio().then(refreshBar, refreshBar));
    controls.append(unblock);
  }

  const leaveButton = el("button", "danger", "Leave");
  leaveButton.addEventListener("click", () => void leaveCall());
  controls.append(leaveButton);

  bar.append(el("div", "call-top", strip, controls));

  if (lastError) {
    bar.append(el("div", "call-error", lastError));
  }

  const share = screenShare();

  if (share) {
    bar.append(
      el(
        "div",
        "screen-share-panel",
        el("div", "meta", share.local ? "You are sharing your screen" : `Watching ${share.identity}'s screen`),
        share.element
      )
    );
  }

  return bar;
}

// Mounted by the chat view when the on-screen conversation has the active
// call. Returns null otherwise (the floating pill covers that case).
export function renderCallBar(conversationKey: string): HTMLElement | null {
  if (!active || active.conversationKey !== conversationKey) {
    return null;
  }

  mountedBar = buildCallBar();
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
