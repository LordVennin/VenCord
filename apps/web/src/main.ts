import {
  ApiClient,
  ApiError,
  type ApiDevice,
  type ApiGroup,
  type WallpaperOptions,
  type ApiUser,
  type EmoteSummary,
  type FriendState,
  type ImageKind,
  type ImagePositions,
  type MuteState,
} from "./api.ts";
import { dayLabel, messageStamp } from "./timestamps.ts";
import {
  MAX_ATTACHMENT_BYTES,
  decryptAttachment,
  encryptAttachment,
  formatFileSize,
  readImageDimensions,
  type AttachmentPointer,
} from "./attachments.ts";
import {
  decodePayload,
  encodePayload,
  type MessagePayload,
  type QuoteRef,
  type ReactionEmote,
} from "./payload.ts";
import { arrayBufferToBase64 } from "./b64.ts";
import { guardRender } from "./pointer-guard.ts";
import { stripImageMetadata } from "./image-metadata.ts";
import { eyeSlashIcon } from "./icons.ts";
import {
  activeCallKey,
  buildAudioSettings,
  initCalls,
  isAloneInCall,
  joinCall,
  renderCallBar,
  renderCallPill,
} from "./calls.ts";
import { SignalService } from "./signal/service.ts";
import { IndexedDbBackend, SignalProtocolStore } from "./signal/store.ts";

type HistoryEntry = {
  direction: "in" | "out";
  text: string;
  at: string;
  // Which member sent it — meaningful in groups, where the bubble label
  // can't be inferred from the conversation itself.
  sender?: string;
  failed?: boolean;
  attachment?: AttachmentPointer;
  // Stable id (sender-generated UUID) so reactions and replies can point at
  // this message across devices. Absent on messages predating ids.
  id?: string;
  replyTo?: QuoteRef;
  // Aggregated reactions: key is the unicode emoji, or "emote:<name>" for a
  // custom emote (whose image rides in `emote`). users lists who reacted.
  reactions?: Record<string, { users: string[]; emote?: ReactionEmote }>;
  // Set when the sender edited this message (shown as "(edited)").
  editedAt?: string;
  // The sender deleted this message for everyone — a tombstone remains.
  deleted?: boolean;
  // Pinned for the whole conversation (anyone in it may pin/unpin).
  pinned?: boolean;
};

// SSE is the primary delivery signal. When the stream is down (flaky
// tunnels, buffering proxies), the sync pump switches to long-polling: the
// server holds each request until mail arrives, so delivery stays effectively
// instant even without a working stream.
const HEALTHY_SAFETY_POLL_MS = 30_000;
const LONG_POLL_WAIT_MS = 20_000;
const LONG_POLL_SPACING_MS = 500;
const STREAM_RECONNECT_MIN_MS = 1000;
const STREAM_RECONNECT_MAX_MS = 30_000;
// Server heartbeats every 15s; three missed beats (or a connect attempt whose
// headers never arrive) means the connection is dead — abort and redial.
const STREAM_STALL_TIMEOUT_MS = 45_000;
const INSTALLATION_ID_KEY = "venpoint.installation.id";
// Message previews in notifications are opt-in, per device: a lock screen or
// a shared desktop shouldn't show conversation content by default.
const NOTIFICATION_PREVIEWS_KEY = "venpoint.notifications.previews";

function notificationPreviewsEnabled(): boolean {
  return localStorage.getItem(NOTIFICATION_PREVIEWS_KEY) === "on";
}
// Whether this device tells others when you are typing. On unless switched
// off; you still see other people's indicators either way.
const TYPING_OFF_KEY = "venpoint.typing.off";

function typingIndicatorEnabled(): boolean {
  return localStorage.getItem(TYPING_OFF_KEY) !== "1";
}

// Mirrors MAX_ACTIVE_DEVICES_PER_USER on the server; display only.
const MAX_DEVICES = 5;

const api = new ApiClient();
const app = document.getElementById("app") as HTMLDivElement;

// ---------------------------------------------------------------------------
// Appearance: theme (colors) and shell (layout) are separate, per-device
// choices. Classic keeps today's look untouched; the "rail" shell is the
// redesign's top bar + collapsible rail. CSS keys off body data attributes.
// ---------------------------------------------------------------------------
const APPEARANCE_KEY = "venpoint.appearance";
type Appearance = {
  theme: "classic" | "wine";
  shell: "classic" | "rail";
  railOpen: boolean;
  custom: Record<string, string>;
};

// The user-editable slice of the palette. Every theme is just these tokens,
// so custom colors are plain per-token overrides on top of the chosen theme.
const CUSTOM_TOKENS: Array<[token: string, label: string]> = [
  ["--bg", "Background"],
  ["--panel", "Panels"],
  ["--panel-raised", "Raised panels"],
  ["--edge", "Borders"],
  ["--accent", "Accent"],
  ["--text", "Text"],
  ["--text-muted", "Muted text"],
  ["--band-a", "Chat band top"],
  ["--band-b", "Chat band bottom"],
];

function sanitizeCustomColors(raw: unknown): Record<string, string> {
  const custom: Record<string, string> = {};

  if (raw && typeof raw === "object") {
    for (const [token] of CUSTOM_TOKENS) {
      const value = (raw as Record<string, unknown>)[token];

      if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)) {
        custom[token] = value;
      }
    }
  }

  return custom;
}

function appearance(): Appearance {
  try {
    const parsed = JSON.parse(localStorage.getItem(APPEARANCE_KEY) ?? "") as Partial<Appearance>;
    return {
      theme: parsed.theme === "wine" ? "wine" : "classic",
      shell: parsed.shell === "rail" ? "rail" : "classic",
      railOpen: parsed.railOpen !== false,
      custom: sanitizeCustomColors(parsed.custom),
    };
  } catch {
    return { theme: "classic", shell: "classic", railOpen: true, custom: {} };
  }
}

function rememberAppearance(next: Partial<Appearance>): void {
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify({ ...appearance(), ...next }));
  } catch {
    // private mode: appearance just doesn't persist
  }

  applyAppearance();
}

function applyAppearance(): void {
  const current = appearance();
  document.body.dataset.theme = current.theme;
  document.body.dataset.shell = current.shell;
  document.body.dataset.rail = current.railOpen ? "open" : "closed";
  applyCustomColors(current.custom);
}

// Inline styles on <body> outrank the theme blocks, so overrides win no
// matter which theme is underneath. Cleared first so a removed override
// falls back to the theme's own value.
function applyCustomColors(custom: Record<string, string>): void {
  for (const [token] of CUSTOM_TOKENS) {
    document.body.style.removeProperty(token);
  }

  document.body.style.removeProperty("--accent-hover");
  document.body.style.removeProperty("--accent-soft");

  for (const [token, value] of Object.entries(custom)) {
    document.body.style.setProperty(token, value);
  }

  // Accent has two derived shades the themes tune by hand; derive them so a
  // custom accent doesn't drag stale hover/soft colors along.
  if (custom["--accent"]) {
    document.body.style.setProperty("--accent-hover", `color-mix(in srgb, ${custom["--accent"]} 80%, #000)`);
    document.body.style.setProperty("--accent-soft", `color-mix(in srgb, ${custom["--accent"]} 25%, #fff)`);
  }
}

// Built-in games. Each opens in its own named window (clicking again
// refocuses instead of duplicating) so the messenger keeps working
// underneath; the game pages are served from /games/ on the same origin.
const GAMES = [
  {
    id: "mtg",
    name: "MTG Draft Companion",
    note: "cube & jumpstart drafts with friends",
    path: "/games/mtg/",
  },
] as const;

let showGames = false;
// The classic shell has no Home dashboard (where the rail shell's games
// tab lives), so it gets a 🎮 menu in the sidebar header instead.
let showGamesMenu = false;

function openGameWindow(game: (typeof GAMES)[number]): void {
  window.open(game.path, `venpoint-game-${game.id}`);
}

// Conversations hidden from the Home dashboard (per device) — so nothing
// private pops up mid-screen-share. The rail/list still show everything.
const HOME_HIDDEN_KEY = "venpoint.home.hidden";

function homeHiddenSet(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(HOME_HIDDEN_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function rememberHomeHidden(next: Set<string>): void {
  try {
    localStorage.setItem(HOME_HIDDEN_KEY, JSON.stringify([...next]));
  } catch {
    // private mode: hiding just doesn't persist
  }
}

// Per-device list preferences from the conversation right-click menu:
// pinned chats stay at the top (most recently pinned first); deleted chats
// are hidden until the other side writes again (or you open them on
// purpose). Both live with the device like message history does.
const CHAT_PINS_KEY = "venpoint.chat.pins";
const CHAT_HIDDEN_KEY = "venpoint.chat.hidden";

function readStringList(key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function writeStringList(key: string, list: Iterable<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...list]));
  } catch {
    // private mode: the preference lasts for this session only
  }
}

function chatPins(): string[] {
  return readStringList(CHAT_PINS_KEY);
}

function isChatPinned(key: string): boolean {
  return chatPins().includes(key);
}

function setChatPinned(key: string, pinned: boolean): void {
  const rest = chatPins().filter((item) => item !== key);
  writeStringList(CHAT_PINS_KEY, pinned ? [key, ...rest] : rest);
}

function chatHiddenSet(): Set<string> {
  return new Set(readStringList(CHAT_HIDDEN_KEY));
}

function setChatHidden(key: string, hidden: boolean): void {
  const next = chatHiddenSet();

  if (hidden) {
    next.add(key);
  } else {
    next.delete(key);
  }

  writeStringList(CHAT_HIDDEN_KEY, next);
}

// Pinned first (in pin order), then whatever order the caller established.
function withPinsFirst<T extends { username: string }>(list: T[]): T[] {
  const rank = new Map(chatPins().map((key, index) => [key, index]));
  return [...list].sort((a, b) => {
    const ra = rank.get(a.username);
    const rb = rank.get(b.username);

    if (ra === undefined && rb === undefined) {
      return 0;
    }

    if (ra === undefined) {
      return 1;
    }

    if (rb === undefined) {
      return -1;
    }

    return ra - rb;
  });
}

applyAppearance();

let store: SignalProtocolStore | null = null;
let signal: SignalService | null = null;
let myDevice: ApiDevice | null = null;
let activePeer: ApiUser | null = null;
let contacts: ApiUser[] = [];
// `contacts` is swapped out by search results; this keeps the saved contact
// list around so notification/deep-link opens can resolve a display name.
let conversationContacts: ApiUser[] = [];
let pumpAbort: AbortController | null = null;
let polling = false;
let lastSyncOk: boolean | null = null;
let streamAbort: AbortController | null = null;
let streamLive = false;
let streamReconnectDelay = STREAM_RECONNECT_MIN_MS;
// peer username → device whose identity key no longer matches the pinned one.
const identityAlerts = new Map<string, string>();
let showSafetyNumbers = false;
let isAdminUser = false;
let callsEnabled = false;
// One-shot error from the last call attempt, shown once in the chat view.
let callNotice = "";
// Conversation whose call we are currently connecting to. Module state, so
// every re-render during a slow connect (polls, presence, incoming
// messages all rebuild the header) keeps showing a disabled "Joining…"
// instead of handing out a fresh clickable button that starts a second,
// racing connection.
let joiningCallKey: string | null = null;
// Usernames currently online (friends + group co-members), refreshed ~30s.
let onlineUsers = new Set<string>();
let presenceTimer: number | null = null;
// Mirrors the server-side appear-offline flag so your own profile card
// shows the presence your friends actually see.
let myAppearOffline = false;

async function pollPresence(): Promise<void> {
  if (!api.isAuthenticated) {
    return;
  }

  try {
    const { online } = await api.getPresence();
    const next = new Set(online);

    if (JSON.stringify([...next].sort()) !== JSON.stringify([...onlineUsers].sort())) {
      onlineUsers = next;
      await renderMain();
    }
  } catch {
    // best effort; next poll retries
  }
}

function startPresencePolling(): void {
  if (presenceTimer !== null) {
    return;
  }

  presenceTimer = window.setInterval(() => {
    if (!document.hidden) {
      void pollPresence();
    }
  }, 30_000);
}
// conversationKey -> participant count for calls currently live on the SFU.
let activeCalls: Record<string, number> = {};
let activeCallsTimer: number | null = null;

// A call announcement is authenticated E2EE from the caller, so the join
// bar lights up from it INSTANTLY instead of waiting for the poll to see
// the SFU room (caller connect time + server room cache + poll cadence
// could stack to ~5s). Polling then confirms and takes over; an entry that
// polls keep failing to confirm expires quietly (caller aborted).
const ANNOUNCED_CALL_TTL_MS = 30_000;
const ANNOUNCED_CALL_CONFIRM_GRACE_MS = 10_000;
// Announcements older than this (server timestamp) are mailbox replays —
// a device that was offline when the call started must not ring or show
// a phantom join bar for it.
const CALL_ANNOUNCEMENT_FRESH_MS = 45_000;
const announcedCalls: Record<string, number> = {};
// Who is in each live call (usernames, from the SFU) — shown before you
// join, so a group call isn't a mystery box. The announcing caller stands
// in until polling confirms the room.
let activeCallMembers: Record<string, string[]> = {};
const announcedCallers: Record<string, string> = {};

function liveCallParticipants(key: string): number | null {
  const polled = activeCalls[key];

  if (polled) {
    return polled;
  }

  const announcedAt = announcedCalls[key];

  if (announcedAt && Date.now() - announcedAt < ANNOUNCED_CALL_TTL_MS) {
    return 1;
  }

  return null;
}

// Leaving a call: the SFU keeps listing us for a moment and the poll cadence
// adds seconds on top, so the local live-call state is reconciled the
// instant the room disconnects, and polls ignore our own name for a grace
// period. The last one out also announces the end through the encrypted
// path, so everyone else's bar drops without waiting for a poll.
const LEFT_CALL_GRACE_MS = 8_000;
const recentlyLeft: Record<string, number> = {};

function withoutSelf(count: number, members: string[]): { count: number; members: string[] } {
  const me = api.currentUser?.username;

  if (members.length > 0) {
    const rest = me ? members.filter((member) => member !== me) : members;
    return { count: rest.length, members: rest };
  }

  return { count: Math.max(0, count - 1), members };
}

function noteCallLeft(key: string, remaining: string[]): void {
  recentlyLeft[key] = Date.now();
  delete announcedCalls[key];
  delete announcedCallers[key];

  if (remaining.length === 0) {
    delete activeCalls[key];
    delete activeCallMembers[key];
  } else {
    activeCalls[key] = remaining.length;
    activeCallMembers[key] = remaining;
  }

  if (remaining.length === 0) {
    void sendPayloadTo({ username: key, displayName: key } as ApiUser, { v: 1, kind: "call", action: "end" }, null).catch(
      () => {}
    );
  }

  void renderMain();
  void pollActiveCalls();
  window.setTimeout(() => void pollActiveCalls(), 1500);
  window.setTimeout(() => void pollActiveCalls(), 3000);
  window.setTimeout(() => void pollActiveCalls(), 6000);
}

// While a join bar is on screen for the open conversation, poll every few
// seconds instead of the idle cadence, so the other side hanging up is
// noticed promptly even without an end announcement.
let liveBarPollTimer: number | null = null;

function scheduleLiveBarPoll(): void {
  if (liveBarPollTimer !== null) {
    return;
  }

  liveBarPollTimer = window.setTimeout(() => {
    liveBarPollTimer = null;
    void pollActiveCalls().then(() => {
      if (activePeer && liveCallParticipants(activePeer.username) && activeCallKey() !== activePeer.username) {
        scheduleLiveBarPoll();
      }
    });
  }, 3000);
}

function liveCallMembers(key: string): string[] {
  if (activeCalls[key]) {
    return activeCallMembers[key] ?? [];
  }

  const announcedAt = announcedCalls[key];

  if (announcedAt && Date.now() - announcedAt < ANNOUNCED_CALL_TTL_MS && announcedCallers[key]) {
    return [announcedCallers[key]];
  }

  return [];
}

// "harry, ginny" — or the count when the SFU gave no names.
function callMembersLabel(key: string): string {
  const members = liveCallMembers(key);

  if (members.length > 0) {
    return members.join(", ");
  }

  const count = liveCallParticipants(key) ?? 0;
  return `${count} in call`;
}

async function pollActiveCalls(): Promise<void> {
  if (!callsEnabled || !api.isAuthenticated) {
    return;
  }

  try {
    const { calls } = await api.getActiveCalls();
    const next: Record<string, number> = {};
    const nextMembers: Record<string, string[]> = {};

    for (const call of calls) {
      next[call.conversation] = call.participants;
      nextMembers[call.conversation] = call.members ?? [];
    }

    // Just left: the SFU may still count us — don't let the poll put us
    // back in a call we hung up on.
    for (const [key, at] of Object.entries(recentlyLeft)) {
      if (Date.now() - at > LEFT_CALL_GRACE_MS) {
        delete recentlyLeft[key];
        continue;
      }

      // The listing can trail the SFU by seconds: while it still says
      // "no room", keep the snapshot we took on the way out.
      if (!next[key]) {
        if (activeCalls[key]) {
          next[key] = activeCalls[key];
          nextMembers[key] = activeCallMembers[key] ?? [];
        }

        continue;
      }

      const stripped = withoutSelf(next[key], nextMembers[key] ?? []);

      if (stripped.count <= 0) {
        delete next[key];
        delete nextMembers[key];
      } else {
        next[key] = stripped.count;
        nextMembers[key] = stripped.members;
      }
    }

    // Reconcile announcements: confirmed ones hand over to polled state;
    // ones the SFU still hasn't seen after the connect grace were aborted.
    let droppedStaleAnnouncement = false;

    for (const key of Object.keys(announcedCalls)) {
      if (next[key]) {
        delete announcedCalls[key];
        delete announcedCallers[key];
      } else if (Date.now() - announcedCalls[key] > ANNOUNCED_CALL_CONFIRM_GRACE_MS) {
        delete announcedCalls[key];
        delete announcedCallers[key];
        droppedStaleAnnouncement = true;
      }
    }

    const membersChanged = JSON.stringify(nextMembers) !== JSON.stringify(activeCallMembers);
    activeCallMembers = nextMembers;

    if (JSON.stringify(next) !== JSON.stringify(activeCalls)) {
      activeCalls = next;
      await renderMain();
    } else if (droppedStaleAnnouncement || membersChanged) {
      await renderMain();
    }
  } catch {
    // presence is best-effort; the next poll retries
  }
}

function startActiveCallsPolling(): void {
  if (activeCallsTimer !== null) {
    return;
  }

  activeCallsTimer = window.setInterval(() => {
    if (!document.hidden) {
      void pollActiveCalls();
    }
  }, 10_000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      void pollActiveCalls();
    }
  });
}

// Two soft beeps for an incoming call — no asset, no loop, and silently
// nothing if the browser's autoplay policy objects.
function playRingChime(): void {
  // Test-observable counter, same pattern as the join/leave chimes.
  const counters = window as unknown as Record<string, number>;
  counters.__venpointRingChimes = (counters.__venpointRingChimes ?? 0) + 1;

  try {
    const ctx = new AudioContext();
    const beep = (frequency: number, at: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = frequency;
      osc.type = "sine";
      gain.gain.setValueAtTime(0, ctx.currentTime + at);
      gain.gain.linearRampToValueAtTime(0.12, ctx.currentTime + at + 0.02);
      gain.gain.linearRampToValueAtTime(0, ctx.currentTime + at + duration);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + at);
      osc.stop(ctx.currentTime + at + duration + 0.05);
    };
    beep(880, 0, 0.18);
    beep(660, 0.24, 0.3);
    window.setTimeout(() => void ctx.close(), 1200);
  } catch {
    // no audio is fine
  }
}

// Shared by the header button and the "call in progress" join bar.
async function startOrJoinCall(peer: ApiUser): Promise<void> {
  const conversationKey = peer.username;

  if (joiningCallKey !== null) {
    // A connect is already in flight; a second click must not start another.
    return;
  }

  joiningCallKey = conversationKey;
  const startedAt = performance.now();
  await renderMain();

  try {
    const grant = await api.getCallToken(conversationKey);
    await joinCall(conversationKey, grant.wsUrl, grant.token);
    console.info(`Joined call in ${Math.round(performance.now() - startedAt)} ms`);
    joiningCallKey = null;

    if (isAloneInCall()) {
      // First one in announces the call through the normal encrypted path;
      // failure to announce never blocks the call itself.
      await sendPayloadTo(peer, { v: 1, kind: "call", action: "start" }, { text: "📞 started a call" }).catch(
        (error) => console.warn("Call announcement failed:", error)
      );
    }

    void pollActiveCalls();
    await renderMain();
  } catch (error) {
    joiningCallKey = null;
    const seconds = Math.round((performance.now() - startedAt) / 1000);
    console.error(`Call failed after ${seconds}s:`, error);
    const reason = error instanceof Error && error.message ? error.message : "Could not join the call.";
    callNotice = seconds >= 5 ? `${reason} (gave up after ${seconds}s — check your connection and try again)` : reason;
    await renderMain();
  }
}
let showAdminPanel = false;
let showSettings = false;
// Which settings tab is open; survives re-renders while the modal is up.
let settingsTab = "appearance";
// Narrow screens show one pane at a time: the contact list, or the open
// conversation. This tracks which one the phone is currently looking at.
let mobileShowChat = false;
let swRegistration: ServiceWorkerRegistration | null = null;
// Mirrors the server's mute state. The server is the authority (it decides
// what gets pushed); this copy only suppresses in-app notifications and
// drives the UI.
let muteState: MuteState = { conversations: [], dndUntil: null };
let myGroups: ApiGroup[] = [];
let showGroupPanel = false;
// One-shot notice for the settings Profile section: set before a renderMain
// so the confirmation survives the rebuild that displays it.
let profileNotice = "";
let showGroupMembers = false;
// Server-truth friend state: the friends list IS the DM contact list, and
// pending requests render as an inbox above it.
let friendState: FriendState = { friends: [], incoming: [], outgoing: [] };

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);

  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") {
      node.className = value;
    } else {
      node.setAttribute(key, value);
    }
  }

  node.append(...children);
  return node;
}

// Message text is built as DOM text nodes (never HTML), so linkifying only
// upgrades http(s) substrings into real anchors — the scheme match means a
// crafted message can never smuggle javascript: or data: URLs into an href.
// Full-size image viewer: centered over a blurred backdrop, closed by a
// click anywhere or Escape. (New-tab viewing broke inside the desktop
// shell, whose window policy rightly refuses blob: popups.)
let imageMenu: HTMLElement | null = null;

function closeImageMenu(): void {
  imageMenu?.remove();
  imageMenu = null;
}

document.addEventListener("click", (event) => {
  if (imageMenu && !imageMenu.contains(event.target as Node)) {
    closeImageMenu();
  }
});

// Clipboard only accepts PNG; transcode whatever the attachment is.
async function blobAsPng(bytes: ArrayBuffer, mimeType: string): Promise<Blob> {
  const source = new Blob([bytes], { type: mimeType });

  if (mimeType === "image/png") {
    return source;
  }

  const bitmap = await createImageBitmap(source);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
  bitmap.close();
  const png = await new Promise<Blob | null>((resolvePromise) => canvas.toBlob(resolvePromise, "image/png"));

  if (!png) {
    throw new Error("Could not convert the image.");
  }

  return png;
}

function openImageMenu(pointer: AttachmentPointer, preview: HTMLImageElement, x: number, y: number): void {
  closeImageMenu();
  const status = el("div", { class: "meta" });

  const item = (label: string, action: () => Promise<void> | void) => {
    const button = el("button", { class: "ghost" }, label);
    button.addEventListener("click", () => {
      void (async () => {
        try {
          await action();
          closeImageMenu();
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : "That did not work.";
        }
      })();
    });
    return button;
  };

  imageMenu = el(
    "div",
    { class: "image-menu" },
    item("Copy image", async () => {
      const bytes = await getAttachmentBytes(pointer);
      const png = await blobAsPng(bytes, pointer.mimeType);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    }),
    item("Open", () => {
      if (preview.src) {
        openLightbox(preview.src, pointer.name);
      }
    }),
    item("Save", async () => {
      const bytes = await getAttachmentBytes(pointer);
      const url = URL.createObjectURL(new Blob([bytes], { type: pointer.mimeType }));
      const anchor = el("a", { href: url, download: pointer.name });
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }),
    status
  );
  imageMenu.style.left = `${Math.min(x, window.innerWidth - 180)}px`;
  imageMenu.style.top = `${Math.min(y, window.innerHeight - 140)}px`;
  document.body.append(imageMenu);
}

// Right-click on a message: copy or select its text. Shares the image-menu
// element so the click-away closer covers both. Skipped when the user
// right-clicks an existing selection — the native (or shell) copy menu is
// the right tool there.
function openMessageMenu(
  text: string,
  textNode: HTMLElement | null,
  x: number,
  y: number,
  context?: { entry: HistoryEntry; peer: ApiUser; author: string; album?: HistoryEntry[] }
): void {
  closeImageMenu();
  const status = el("div", { class: "meta" });

  const item = (label: string, action: () => Promise<void> | void) => {
    const button = el("button", { class: "ghost" }, label);
    button.addEventListener("click", () => {
      void (async () => {
        try {
          await action();
          closeImageMenu();
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : "That did not work.";
        }
      })();
    });
    return button;
  };

  const parts: Node[] = [];

  // Reaction row: quick emojis plus the user's own emotes. Only messages
  // with ids can be reacted to (older messages predate ids).
  if (context?.entry.id) {
    const { entry, peer } = context;
    const row = el("div", { class: "react-row" });

    for (const emoji of QUICK_REACTIONS) {
      const button = el("button", { class: "react-option" }, emoji);
      button.addEventListener("click", () => {
        void sendReaction(peer, entry, { emoji });
        closeImageMenu();
      });
      row.append(button);
    }

    const emoteRow = el("div", { class: "react-row react-emotes" });
    const fillEmotes = (library: EmoteSummary[]) => {
      for (const emote of library.slice(0, 8)) {
        const img = el("img", { alt: emote.name, title: emote.name }) as HTMLImageElement;
        void emoteObjectUrl(emote)
          .then((url) => {
            img.src = url;
          })
          .catch(() => {});
        const button = el("button", { class: "react-option" }, img);
        button.addEventListener("click", () => {
          void (async () => {
            try {
              const inline = await emoteAsReaction(emote);
              void sendReaction(peer, entry, { emote: inline });
              closeImageMenu();
            } catch (error) {
              status.textContent = error instanceof Error ? error.message : "That emote can't be used.";
            }
          })();
        });
        emoteRow.append(button);
      }
    };

    if (emoteLibrary) {
      fillEmotes(emoteLibrary);
    } else {
      void api
        .listEmotes()
        .then(({ emotes: library }) => {
          emoteLibrary = library;
          fillEmotes(library);
        })
        .catch(() => {});
    }

    parts.push(row, emoteRow);
    parts.push(
      item("Reply", () => {
        replyDraft = {
          id: entry.id ?? null,
          sender: context.author,
          snippet: (entry.text || "").slice(0, 120),
        };
        void renderMain();
      })
    );

    parts.push(
      item(entry.pinned ? "📌 Unpin" : "📌 Pin", async () => {
        await sendPin(peer, entry, Boolean(entry.pinned));
      })
    );

    // Edit and delete belong to the message's sender alone. Attachments
    // can be deleted but not edited (there is no caption editor).
    if (entry.direction === "out") {
      if (!entry.attachment) {
        parts.push(
          item("✏️ Edit", async () => {
            const next = await appPrompt("Edit message", entry.text);

            if (next === null) {
              return;
            }

            const trimmed = next.trim();

            if (trimmed && trimmed !== entry.text) {
              await sendEdit(peer, entry, trimmed);
            }
          })
        );
      }

      parts.push(
        item("🗑 Delete for everyone", async () => {
          if (window.confirm("Delete this message for everyone? Devices that are offline right now apply it when they reconnect.")) {
            // An album is several messages: delete every image in it.
            for (const member of context.album ?? [entry]) {
              await sendRetract(peer, member);
            }
          }
        })
      );
    }
  }

  if (text) {
    parts.push(item("Copy text", () => navigator.clipboard.writeText(text)));
  }

  if (textNode) {
    parts.push(
      item("Select text", () => {
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      })
    );
  }

  imageMenu = el("div", { class: "image-menu" }, ...parts, status);
  imageMenu.style.left = `${Math.min(x, window.innerWidth - 240)}px`;
  imageMenu.style.top = `${Math.min(y, window.innerHeight - 220)}px`;
  document.body.append(imageMenu);
}

// Right-click menu on a conversation in the list: pin/unpin, mute, and
// delete (local history gone, chat hidden until they write again).
async function deleteChatLocally(key: string): Promise<void> {
  await store?.deleteValue(`history:${key}`);
  await clearChatSound(key);

  // A group's wallpaper is shared with the other members; only a private
  // one goes with the chat.
  if (!isGroupKey(key)) {
    await clearChatWallpaper(key);
  }
  delete conversationMeta[key];
  await store?.setValue("conversationMeta", conversationMeta);
  updateUnreadIndicators();
  setChatPinned(key, false);
  setChatHidden(key, true);

  if (activePeer?.username === key) {
    activePeer = null;
    mobileShowChat = false;
  }
}

function openConversationMenu(peer: ApiUser, x: number, y: number): void {
  closeImageMenu();
  const key = peer.username;
  const group = isGroupKey(key);
  const status = el("div", { class: "meta" });
  const item = (label: string, action: () => Promise<void> | void, className = "ghost") => {
    const button = el("button", { class: className }, label);
    button.addEventListener("click", () => {
      void (async () => {
        try {
          await action();
          closeImageMenu();
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : "That did not work.";
        }
      })();
    });
    return button;
  };
  const pinned = isChatPinned(key);
  const muted = isConversationMuted(key);
  const parts: Node[] = [
    el("div", { class: "meta menu-title" }, peer.displayName),
    item(pinned ? "Unpin from top" : "Pin to top", () => {
      setChatPinned(key, !pinned);
      void renderMain();
    }),
    item(muted ? "Unmute" : "Mute", async () => {
      muteState = await (muted ? api.unmuteConversation(key) : api.muteConversation(key));
      void renderMain();
    }),
    item("Notification sound…", () => openChatSoundDialog(peer)),
    item("Wallpaper…", () => openChatWallpaperDialog(peer)),
    ...(group ? [item("Nameplate…", () => openGroupNameplateDialog(peer))] : []),
    // Clears the messages but keeps the chat in the list (Delete chat below
    // also removes it from the list).
    item("Clear message history", async () => {
      if (!window.confirm(`Delete your copy of the messages with ${peer.displayName} on this device? The chat stays in your list. ${group ? "Other members" : `${peer.displayName}`} and your other devices keep their copies.`)) {
        return;
      }

      await store?.deleteValue(`history:${key}`);
      void renderMain();
    }),
    item(
      group ? "Hide group chat" : "Delete chat",
      async () => {
        const question = group
          ? `Hide ${peer.displayName}? Its messages stored on this device are deleted and the chat leaves your list until the next group message. You stay a member; other devices keep their copies.`
          : `Delete your chat with ${peer.displayName}? Messages stored on this device are deleted and the chat leaves your list until they write again. ${peer.displayName} and your other devices keep their copies.`;

        if (!window.confirm(question)) {
          return;
        }

        await deleteChatLocally(key);
        void renderMain();
      },
      "ghost danger-text"
    ),
  ];

  imageMenu = el("div", { class: "image-menu conversation-menu" }, ...parts, status);
  imageMenu.style.left = `${Math.min(x, window.innerWidth - 240)}px`;
  imageMenu.style.top = `${Math.min(y, window.innerHeight - 280)}px`;
  document.body.append(imageMenu);
}

// Reply being composed: cleared on send or cancel. The quote snippet is
// captured here so it travels inside the encrypted reply.
let replyDraft: QuoteRef | null = null;

// ---------------------------------------------------------------------------
// Local conversation search. History is E2EE and lives only on this device,
// so search is purely client-side — the server cannot search messages, but
// your own device can.
// ---------------------------------------------------------------------------

let chatSearchOpen = false;
let chatSearchQuery = "";

// Pinned panel: a list of this conversation's pinned messages under the
// header; clicking one jumps to the message (if this device has it).
let pinnedPanelOpen = false;

function buildPinnedPanel(history: HistoryEntry[]): HTMLElement {
  const pinned = history.filter((entry) => entry.pinned && !entry.deleted);
  const panel = el("div", { class: "pinned-panel" });
  panel.append(el("div", { class: "pinned-title" }, `📌 Pinned messages (${pinned.length})`));

  if (pinned.length === 0) {
    panel.append(el("div", { class: "meta" }, "Nothing pinned yet — right-click a message and choose 📌 Pin."));
  }

  for (const entry of pinned.slice(-30).reverse()) {
    const who = entry.direction === "out" ? "you" : entry.sender ?? activePeer?.username ?? "";
    const row = el(
      "button",
      { class: "pinned-row", title: "Jump to this message" },
      el("b", {}, who),
      el(
        "span",
        { class: "pinned-snippet" },
        entry.attachment ? `🖼 ${entry.attachment.name}` : entry.text.slice(0, 140)
      ),
      el("span", { class: "meta" }, new Date(entry.at).toLocaleDateString())
    );
    row.addEventListener("click", () => {
      if (entry.id) {
        revealMessage(entry.id);
      }
    });
    panel.append(row);
  }

  return panel;
}

function buildChatSearchBar(): HTMLElement {
  const input = el("input", {
    class: "chat-search-input",
    placeholder: "Search this conversation…",
    value: chatSearchQuery,
  }) as HTMLInputElement;
  const countLabel = el("span", { class: "meta chat-search-count" });
  let matches: HTMLElement[] = [];
  let index = -1;

  const closeSearch = () => {
    chatSearchOpen = false;
    chatSearchQuery = "";
    void renderMain();
  };

  const update = () => {
    chatSearchQuery = input.value;

    for (const hit of document.querySelectorAll(".msg.search-hit")) {
      hit.classList.remove("search-hit", "current");
    }

    const query = input.value.trim().toLowerCase();
    matches = [];
    index = -1;

    if (!query) {
      countLabel.textContent = "";
      return;
    }

    for (const bubble of document.querySelectorAll<HTMLElement>(".messages .msg")) {
      const text =
        (bubble.querySelector(".msg-text")?.textContent ?? "") + (bubble.querySelector(".attachment-info")?.textContent ?? "");

      if (text.toLowerCase().includes(query)) {
        matches.push(bubble);
        bubble.classList.add("search-hit");
      }
    }

    countLabel.textContent = matches.length === 0 ? "No matches" : `${matches.length} match${matches.length === 1 ? "" : "es"}`;
  };

  const jump = (delta: number) => {
    if (matches.length === 0) {
      return;
    }

    if (index >= 0) {
      matches[index].classList.remove("current");
    }

    index = (index + delta + matches.length) % matches.length;
    const hit = matches[index];
    hit.classList.add("current");
    hit.scrollIntoView({ block: "center" });
    countLabel.textContent = `${index + 1} of ${matches.length}`;
  };

  input.addEventListener("input", update);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      jump(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      closeSearch();
    }
  });

  const prev = el("button", { class: "ghost", title: "Previous match" }, "↑");
  prev.addEventListener("click", () => jump(-1));
  const next = el("button", { class: "ghost", title: "Next match" }, "↓");
  next.addEventListener("click", () => jump(1));
  const close = el("button", { class: "ghost", title: "Close search" }, "✕");
  close.addEventListener("click", closeSearch);

  // Highlighting needs the message list attached; this builder runs while
  // the new DOM is still being assembled, so defer one microtask.
  queueMicrotask(update);
  return el("div", { class: "chat-search" }, input, countLabel, prev, next, close);
}

function openLightbox(src: string, alt: string): void {
  openGallery([{ src, alt }], 0);
}

// Full-size viewer. With several images (an album) it cycles: ‹ › buttons,
// arrow keys, or a swipe on touch screens. Escape, or a click on the
// backdrop, closes. Lives on document.body, so chat re-renders leave it be.
type GalleryItem = { alt: string; src?: string; pointer?: AttachmentPointer };

function openGallery(items: GalleryItem[], start: number): void {
  if (items.length === 0) {
    return;
  }

  let index = Math.min(Math.max(start, 0), items.length - 1);
  const image = el("img", { class: "lightbox-image", alt: "" }) as HTMLImageElement;
  const counter = el("div", { class: "lightbox-counter" });
  const prev = el("button", { class: "lightbox-nav prev", title: "Previous (←)", "aria-label": "Previous image" }, "‹");
  const next = el("button", { class: "lightbox-nav next", title: "Next (→)", "aria-label": "Next image" }, "›");
  const overlay = el("div", { class: "lightbox" }, image);

  if (items.length > 1) {
    overlay.append(prev, next, counter);
  }

  const show = () => {
    const item = items[index];
    image.alt = item.alt;
    counter.textContent = `${index + 1} / ${items.length}`;
    const cached = item.src ?? (item.pointer ? previewUrlCache.get(item.pointer.blobId) : undefined);

    if (cached) {
      image.src = cached;
    } else if (item.pointer) {
      image.removeAttribute("src");
      const wanted = index;
      void getPreviewUrl(item.pointer)
        .then((url) => {
          if (index === wanted) {
            image.src = url;
          }
        })
        .catch(() => {
          if (index === wanted) {
            image.alt = "Image unavailable (expired on the server)";
          }
        });
    }
  };
  const step = (delta: number) => {
    index = (index + delta + items.length) % items.length;
    show();
  };
  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (items.length > 1 && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      // Captured before the composer sees it, so arrows cycle the album
      // instead of moving the text cursor behind the overlay.
      event.preventDefault();
      event.stopPropagation();
      step(event.key === "ArrowRight" ? 1 : -1);
    }
  };

  prev.addEventListener("click", (event) => {
    event.stopPropagation();
    step(-1);
  });
  next.addEventListener("click", (event) => {
    event.stopPropagation();
    step(1);
  });
  image.addEventListener("click", (event) => event.stopPropagation());
  overlay.addEventListener("click", close);

  let touchX: number | null = null;
  overlay.addEventListener("touchstart", (event) => {
    touchX = event.touches[0]?.clientX ?? null;
  }, { passive: true });
  overlay.addEventListener("touchend", (event) => {
    const endX = event.changedTouches[0]?.clientX;

    if (touchX !== null && endX !== undefined && items.length > 1 && Math.abs(endX - touchX) > 50) {
      step(endX < touchX ? 1 : -1);
    }

    touchX = null;
  });

  document.addEventListener("keydown", onKey, true);
  document.body.append(overlay);
  show();
}

// The tiles of an album bubble: a Discord-style grid where each image is
// big enough to tap on its own; any tile opens the gallery at that image.
function renderAlbumGrid(pointers: AttachmentPointer[]): HTMLElement {
  const count = pointers.length;
  const grid = el("div", { class: `album-grid album-${Math.min(count, 5)}${count > 4 ? " album-many" : ""}` });

  pointers.forEach((pointer, position) => {
    const tile = el("img", {
      class: "album-tile",
      alt: pointer.name,
      title: "Click to view (← → to browse)",
    }) as HTMLImageElement;

    if (pointer.spoiler) {
      tile.classList.add("spoiler-hidden");
    }

    const cached = previewUrlCache.get(pointer.blobId);

    if (cached) {
      tile.src = cached;
    } else {
      void getPreviewUrl(pointer)
        .then((url) => {
          tile.src = url;
        })
        .catch(() => {
          tile.alt = "Expired";
          tile.classList.add("album-tile-missing");
        });
    }

    tile.addEventListener("click", () => {
      if (tile.classList.contains("spoiler-hidden")) {
        tile.classList.remove("spoiler-hidden");
        return;
      }

      openGallery(pointers.map((item) => ({ alt: item.name, pointer: item })), position);
    });
    tile.addEventListener("contextmenu", (event) => {
      if (!tile.classList.contains("spoiler-hidden")) {
        event.preventDefault();
        event.stopPropagation();
        openImageMenu(pointer, tile, event.clientX, event.clientY);
      }
    });
    grid.append(tile);
  });

  return grid;
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/g;

function extractYouTubeId(url: string): string | null {
  const match =
    /^https?:\/\/(?:www\.)?youtube\.com\/watch\?(?:.*&)?v=([\w-]{6,20})/.exec(url) ??
    /^https?:\/\/(?:www\.)?youtube\.com\/shorts\/([\w-]{6,20})/.exec(url) ??
    /^https?:\/\/youtu\.be\/([\w-]{6,20})/.exec(url);
  return match ? match[1] : null;
}

// Players the user has opened (a decrypted video, a YouTube embed) must
// outlive re-renders. The view is rebuilt wholesale on every message,
// presence tick, focus change and poll; a player created inside the old
// tree was thrown away with it — "closes as soon as you click out", and on
// a phone "closes at random". Opened players are kept here by a stable key;
// a rebuild leaves a slot where the player belongs and the same element is
// moved back into it, still playing.
const liveMedia = new Map<string, HTMLElement>();
let mediaParking: HTMLElement | null = null;
let composerListeners: AbortController | null = null;

// moveBefore keeps an iframe loaded and a video playing across the move;
// where it is missing the element is re-inserted (a video keeps its
// position and is resumed; an iframe reloads).
function moveKeepingState(parent: Node, node: Node, before: Node | null): void {
  const mover = parent as Node & { moveBefore?: (node: Node, before: Node | null) => void };

  if (typeof mover.moveBefore === "function" && node.isConnected && parent.isConnected) {
    try {
      mover.moveBefore(node, before);
      return;
    } catch {
      // fall through to a plain insert
    }
  }

  parent.insertBefore(node, before);
}

// The <audio>/<video> inside a live-media node (the node itself, or a
// player wrapper around it).
function mediaIn(node: HTMLElement): HTMLMediaElement | null {
  return node instanceof HTMLMediaElement ? node : node.querySelector("audio, video");
}

function liveMediaSlot(key: string): HTMLElement | null {
  return liveMedia.has(key) ? el("span", { class: "live-media-slot", "data-live-key": key }) : null;
}

// Before the tree swap: park every open player in a connected holder, and
// remember which videos were playing.
function parkLiveMedia(): Set<HTMLElement> {
  const playing = new Set<HTMLElement>();

  if (liveMedia.size === 0) {
    return playing;
  }

  if (!mediaParking) {
    mediaParking = el("div", { class: "media-parking", "aria-hidden": "true" });
    document.body.append(mediaParking);
  }

  for (const node of liveMedia.values()) {
    // Only elements still in the live page need rescuing. One that is not
    // connected was just placed directly into the new (not yet attached)
    // tree by this render — e.g. a chat's first composer — and must stay.
    if (!node.isConnected || node.parentNode === mediaParking) {
      continue;
    }

    const media = mediaIn(node);

    if (media && !media.paused && !media.ended) {
      playing.add(media);
    }

    moveKeepingState(mediaParking, node, null);
  }

  return playing;
}

// After the swap: each player goes back into its slot; one whose message is
// no longer on screen (another chat was opened) is closed for real.
function restoreLiveMedia(playing: Set<HTMLElement>): void {
  for (const [key, node] of [...liveMedia]) {
    const slot = [...document.querySelectorAll<HTMLElement>(".live-media-slot")].find((candidate) => candidate.dataset.liveKey === key);

    if (!slot?.parentNode) {
      // Placed directly in the new view (and now live): keep it.
      if (node.isConnected && node.parentNode !== mediaParking) {
        continue;
      }

      liveMedia.delete(key);

      // A detached player keeps playing unseen; stop it first.
      mediaIn(node)?.pause();

      node.remove();
      continue;
    }

    moveKeepingState(slot.parentNode, node, slot);
    slot.remove();

    const media = mediaIn(node);

    if (media && playing.has(media) && media.paused) {
      void media.play().catch(() => {});
    }
  }
}

// mediaKey: a stable id for the message, so embeds opened in it survive
// re-renders. Without one (previews, pending bubbles) embeds are ephemeral.
function linkifyText(text: string, mediaKey?: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  let last = 0;
  let embedIndex = 0;

  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    fragment.append(text.slice(last, start));

    // Trailing sentence punctuation belongs to the sentence, not the URL.
    let url = match[0];
    let trailing = "";

    while (/[),.;:!?\]]$/.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }

    fragment.append(el("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: "msg-link" }, url), trailing);

    // YouTube links get a click-to-load embed: nothing is fetched from
    // Google until the reader opts in, and the iframe uses the no-cookie
    // domain.
    const videoId = extractYouTubeId(url);

    if (videoId) {
      const key = mediaKey ? `${mediaKey}:yt:${embedIndex}:${videoId}` : null;
      embedIndex += 1;
      const slot = key ? liveMediaSlot(key) : null;

      if (slot) {
        fragment.append(slot);
      } else {
        const embedButton = el("button", { class: "ghost yt-embed-btn" }, "\u25b6 Load embed");
        embedButton.addEventListener("click", () => {
          const frame = el("iframe", {
            class: "yt-embed",
            src: `https://www.youtube-nocookie.com/embed/${videoId}`,
            allow: "fullscreen; picture-in-picture; encrypted-media",
            allowfullscreen: "",
          });

          if (key) {
            liveMedia.set(key, frame);
          }

          embedButton.replaceWith(frame);
        });
        fragment.append(embedButton);
      }
    }

    last = start + match[0].length;
  }

  fragment.append(text.slice(last));
  return fragment;
}

function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  // Order matters: Edge and Opera also claim Chrome, and Chrome claims Safari.
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Browser";
  const platform = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Mac OS X/.test(ua)
            ? "Mac"
            : /Linux/.test(ua)
              ? "Linux"
              : "device";

  return `${browser} on ${platform}`;
}

// ---------------------------------------------------------------------------
// Groups as virtual peers. A group conversation reuses the whole DM plumbing
// (history keys, unread counts, mute keys, mobile panes) by acting as a peer
// whose "username" is `group:<id>` — usernames are [a-z0-9_]+ so the prefix
// can never collide with a real account.
// ---------------------------------------------------------------------------

const GROUP_KEY_PREFIX = "group:";

function groupKeyFor(groupId: string): string {
  return `${GROUP_KEY_PREFIX}${groupId}`;
}

function isGroupKey(conversationKey: string): boolean {
  return conversationKey.startsWith(GROUP_KEY_PREFIX);
}

function groupForKey(conversationKey: string): ApiGroup | null {
  return myGroups.find((group) => groupKeyFor(group.id) === conversationKey) ?? null;
}

function groupAsPeer(group: ApiGroup): ApiUser {
  return { id: group.id, username: groupKeyFor(group.id), displayName: group.name };
}

async function refreshGroups(): Promise<void> {
  try {
    myGroups = (await api.listGroups()).groups;
  } catch {
    // Non-fatal: DMs keep working; groups reappear on the next successful load.
  }
}

async function refreshFriends(): Promise<void> {
  try {
    friendState = await api.listFriends();
  } catch {
    // Non-fatal: the last known list keeps rendering.
  }
}

// ---------------------------------------------------------------------------
// Avatars. Fetched as blobs (the endpoint needs the bearer token, so plain
// <img src> can't be used) and cached as object URLs for the session; the
// fallback is a colored initial derived from the username, which renders
// instantly and needs no request.
// ---------------------------------------------------------------------------

const avatarFetches = new Map<string, Promise<string | null>>();

function avatarUrlFor(username: string): Promise<string | null> {
  let pending = avatarFetches.get(username);

  if (!pending) {
    pending = (isGroupKey(username)
      ? api.fetchGroupAvatar(username.slice("group:".length))
      : api.fetchAvatar(username)
    )
      .then((blob) => (blob ? URL.createObjectURL(blob) : null))
      .catch(() => null);
    avatarFetches.set(username, pending);
  }

  return pending;
}

function invalidateAvatar(username: string): void {
  const pending = avatarFetches.get(username);
  avatarFetches.delete(username);
  void pending?.then((url) => {
    if (url) {
      URL.revokeObjectURL(url);
    }
  });
}

function avatarHue(username: string): number {
  let hash = 0;

  for (let index = 0; index < username.length; index += 1) {
    hash = (hash * 31 + username.charCodeAt(index)) % 100000;
  }

  return hash % 360;
}

function avatarEl(username: string, displayName: string, size: number, isGroup = false): HTMLElement {
  const wrap = el("span", {
    class: "avatar",
    style: `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.45)}px;` +
      `background:hsl(${avatarHue(username)} 45% 38%)`,
  });
  wrap.textContent = isGroup ? "👥" : (displayName.trim()[0] ?? "?").toUpperCase();

  if (!isGroup) {
    applyUserEffect(wrap, "fx-ava", username);
  }

  // No connectivity guard here: on re-renders the cached URL resolves
  // before the new DOM is attached, and skipping the insert then would
  // leave the fallback initial in place (which is exactly the bug it
  // caused). Inserting into a briefly-detached node is harmless.
  void avatarUrlFor(username).then((url) => {
    if (url) {
      const img = el("img", { src: url, alt: "" });

      if (!isGroup) {
        img.style.objectPosition = imagePosition(username, "avatar");
      }

      wrap.replaceChildren(img);
    }
  });

  return wrap;
}

// Scales a picked picture down to cover a frame of at least minW×minH,
// keeping up to maxW×maxH of it (centred) so there is room to drag it into
// place afterwards. A phone photo becomes a few dozen KB of WebP.
async function resizeCover(file: File, minW: number, minH: number, maxW: number, maxH: number): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.max(minW / bitmap.width, minH / bitmap.height);
  const width = Math.max(1, Math.round(Math.min(bitmap.width * scale, maxW)));
  const height = Math.max(1, Math.round(Math.min(bitmap.height * scale, maxH)));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const sw = width / scale;
  const sh = height / scale;
  canvas.getContext("2d")!.drawImage(bitmap, (bitmap.width - sw) / 2, (bitmap.height - sh) / 2, sw, sh, 0, 0, width, height);
  bitmap.close();

  const blob = await new Promise<Blob | null>((resolvePromise) => canvas.toBlob(resolvePromise, "image/webp", 0.85));

  if (!blob) {
    throw new Error("Could not process that image.");
  }

  return blob;
}

// Avatars: at least 192px on the short side, up to 3× that on the long one.
function resizeAvatar(file: File): Promise<Blob> {
  return resizeCover(file, 192, 192, 576, 576);
}

// Banners: same fetch/cache mechanics as avatars, keyed separately. They
// show on profile cards and behind Home widgets.
const bannerFetches = new Map<string, Promise<string | null>>();

function bannerUrlFor(username: string): Promise<string | null> {
  let pending = bannerFetches.get(username);

  if (!pending) {
    pending = api
      .fetchBanner(username)
      .then((blob) => (blob ? URL.createObjectURL(blob) : null))
      .catch(() => null);
    bannerFetches.set(username, pending);
  }

  return pending;
}

function invalidateBanner(username: string): void {
  const pending = bannerFetches.get(username);
  bannerFetches.delete(username);
  void pending?.then((url) => {
    if (url) {
      URL.revokeObjectURL(url);
    }
  });
}

// ---------------------------------------------------------------------------
// Image positions: where each profile image sits inside its frame when the
// frame crops it (avatar circle, banner strip, nameplate row), as x/y
// percentages. Set by dragging in Settings → Profile; centred by default.
// ---------------------------------------------------------------------------
let myImagePositions: ImagePositions = {};
// Version of my own nameplate (null: none), for the header and the cache.
let myNameplateVersion: string | null = null;

function imagePositionOf(username: string, kind: ImageKind): [number, number] {
  // Groups have a shared nameplate (and nothing else positioned).
  if (isGroupKey(username)) {
    return kind === "nameplate" ? groupForKey(username)?.nameplate?.position ?? [50, 50] : [50, 50];
  }

  const positions =
    username === api.currentUser?.username
      ? myImagePositions
      : friendState.friends.find((entry) => entry.username === username)?.imagePositions ?? {};
  return positions[kind] ?? [50, 50];
}

function imagePosition(username: string, kind: ImageKind): string {
  const [x, y] = imagePositionOf(username, kind);
  return `${x}% ${y}%`;
}

// Nameplates: a wide image behind someone's row in the chat list. Only
// fetched for people who have one (the friend listing says so, with a
// version that changes on every upload).
const nameplateFetches = new Map<string, Promise<string | null>>();

function nameplateVersionOf(username: string): string | null {
  if (isGroupKey(username)) {
    return groupForKey(username)?.nameplate?.updatedAt ?? null;
  }

  if (username === api.currentUser?.username) {
    return myNameplateVersion;
  }

  return friendState.friends.find((entry) => entry.username === username)?.nameplateVersion ?? null;
}

function nameplateUrlFor(username: string): Promise<string | null> {
  const version = nameplateVersionOf(username);

  if (!version) {
    return Promise.resolve(null);
  }

  const key = `${username}|${version}`;
  let pending = nameplateFetches.get(key);

  if (!pending) {
    const group = groupForKey(username);
    pending = (group ? api.fetchGroupNameplate(group.id) : api.fetchNameplate(username))
      .then((blob) => (blob ? URL.createObjectURL(blob) : null))
      .catch(() => null);
    nameplateFetches.set(key, pending);
  }

  return pending;
}

// Paints a nameplate behind a row, darkened on the text side so names stay
// readable over any picture. Without one, any earlier picture is cleared.
function paintNameplate(target: HTMLElement, username: string): void {
  if (!nameplateVersionOf(username)) {
    target.classList.remove("has-nameplate");

    for (const property of ["background-image", "background-size", "background-repeat", "background-position"]) {
      target.style.removeProperty(property);
    }

    return;
  }

  void nameplateUrlFor(username).then((url) => {
    if (!url) {
      return;
    }

    target.classList.add("has-nameplate");
    target.style.backgroundImage = `linear-gradient(90deg, rgba(0, 0, 0, 0.72) 0%, rgba(0, 0, 0, 0.45) 55%, rgba(0, 0, 0, 0.15) 100%), url("${url}")`;
    target.style.backgroundSize = "auto, cover";
    target.style.backgroundRepeat = "no-repeat";
    target.style.backgroundPosition = `0 0, ${imagePosition(username, "nameplate")}`;
  });
}

// Drag-to-reposition for a profile image inside its frame. The frame shows
// the picture as a cover-fitted background (mode "background") or holds a
// cover-fitted <img> (mode "object"); dragging moves which part shows, and
// letting go reports the new anchor. Double-click re-centres.
function enableReposition(
  frame: HTMLElement,
  mode: "background" | "object",
  start: () => [number, number],
  onPreview: (position: [number, number]) => void,
  onCommit: (position: [number, number] | null) => void
): void {
  frame.classList.add("repositionable");
  frame.title = "Drag to choose which part shows · double-click to centre";
  let drag: { x0: number; y0: number; px: number; py: number; spanX: number; spanY: number; id: number } | null = null;

  const imageSize = async (): Promise<{ width: number; height: number } | null> => {
    if (mode === "object") {
      const img = frame.querySelector("img");
      return img && img.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : null;
    }

    // The picture is the background's url() layer (any gradient on top is
    // only shading).
    const match = /url\("?([^")]+)"?\)/.exec(frame.style.backgroundImage);
    const src = match?.[1];

    if (!src) {
      return null;
    }

    const probe = new Image();
    probe.src = src;

    try {
      await probe.decode();
    } catch {
      return null;
    }

    return { width: probe.naturalWidth, height: probe.naturalHeight };
  };

  frame.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) {
      return;
    }

    const pointerId = event.pointerId;
    const x0 = event.clientX;
    const y0 = event.clientY;
    event.preventDefault();
    void imageSize().then((size) => {
      if (!size) {
        return;
      }

      const box = frame.getBoundingClientRect();
      const scale = Math.max(box.width / size.width, box.height / size.height);
      const [px, py] = start();
      drag = {
        x0,
        y0,
        px,
        py,
        // How far (px) the picture overhangs the frame on each axis: the
        // whole 0-100% range of the anchor moves across that distance.
        spanX: Math.max(0, size.width * scale - box.width),
        spanY: Math.max(0, size.height * scale - box.height),
        id: pointerId,
      };

      try {
        frame.setPointerCapture(pointerId);
      } catch {
        // pointer already released
      }

      frame.classList.add("dragging");
    });
  });

  const current = (event: PointerEvent): [number, number] => {
    const d = drag!;
    const clamp = (value: number) => Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
    // Dragging right shows more of the left side: the anchor moves left.
    return [
      d.spanX > 0 ? clamp(d.px - ((event.clientX - d.x0) / d.spanX) * 100) : d.px,
      d.spanY > 0 ? clamp(d.py - ((event.clientY - d.y0) / d.spanY) * 100) : d.py,
    ];
  };

  frame.addEventListener("pointermove", (event) => {
    if (drag && event.pointerId === drag.id) {
      onPreview(current(event));
    }
  });

  const finish = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) {
      return;
    }

    const moved = Math.abs(event.clientX - drag.x0) + Math.abs(event.clientY - drag.y0) > 2;
    const position = current(event);
    drag = null;
    frame.classList.remove("dragging");

    if (moved) {
      onCommit(position);
    }
  };

  frame.addEventListener("pointerup", finish);
  frame.addEventListener("pointercancel", finish);
  frame.addEventListener("dblclick", () => {
    onPreview([50, 50]);
    onCommit(null);
  });
}

// Animated profile images (GIF / animated WebP) keep their original bytes:
// a canvas resize would freeze them on the first frame. Stills go through
// the usual downscale.
async function prepareProfileImage(
  file: File,
  resize: (file: File) => Promise<Blob>,
  capBytes: number,
  what: string
): Promise<Blob> {
  const raw = await file.arrayBuffer();

  if (isAnimatedImage(file.type, raw)) {
    if (raw.byteLength > capBytes) {
      throw new Error(
        `Animated ${what}s can't be shrunk without losing the animation — keep them under ${formatFileSize(capBytes)} (that one is ${formatFileSize(raw.byteLength)}).`
      );
    }

    return new Blob([raw], { type: file.type });
  }

  return resize(file);
}

// Banners: cover a 900×300 strip, keeping up to 1800×900 to reposition.
function resizeBanner(file: File): Promise<Blob> {
  return resizeCover(file, 900, 300, 1800, 900);
}

// Nameplates: cover a 600×120 row, keeping up to 1200×480 to reposition.
function resizeNameplate(file: File): Promise<Blob> {
  return resizeCover(file, 600, 120, 1200, 480);
}

// Home wallpaper: purely local decoration (a data URL in localStorage),
// per device like the theme editor — it never reaches the server.
const WALLPAPER_KEY = "venpoint.wallpaper";

function wallpaperUrl(): string | null {
  try {
    return localStorage.getItem(WALLPAPER_KEY);
  } catch {
    return null;
  }
}

async function fileToWallpaper(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1920 / bitmap.width, 1200 / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/webp", 0.8);
}

// ---------------------------------------------------------------------------
// Profile card: banner, avatar, status, bio — opened by clicking an avatar.
// Bios travel in the friends listing, so the card only ever shows what the
// server already shares with this account.
// ---------------------------------------------------------------------------

let profileOverlay: HTMLElement | null = null;
// Own accent color, mirrored locally so the "you" name flag can tint
// without a lookup (friends' accents come from the friends listing).
let myAccent: string | null = null;

function accentFor(username: string): string | null {
  if (username === api.currentUser?.username) {
    return myAccent;
  }

  return friendState.friends.find((entry) => entry.username === username)?.accentColor ?? null;
}

// Profile effects: an animation preset for the avatar and one for the
// author's chat bubbles. The server only ever stores an id from these lists
// and the id is re-checked here before it becomes a CSS class.
const AVATAR_EFFECTS: Record<string, string> = { glow: "Glow", pulse: "Pulse", rainbow: "Rainbow", fire: "Fire", frost: "Frost" };
const BUBBLE_EFFECTS: Record<string, string> = { glow: "Glow", neon: "Neon", rainbow: "Rainbow", shimmer: "Shimmer", gradient: "Gradient" };
const EFFECTS_OFF_KEY = "venpoint.fx.off";
let myEffects: { avatar: string | null; bubble: string | null } = { avatar: null, bubble: null };

function effectsEnabled(): boolean {
  return localStorage.getItem(EFFECTS_OFF_KEY) !== "1";
}

function effectsFor(username: string): { avatar: string | null; bubble: string | null } {
  if (username === api.currentUser?.username) {
    return myEffects;
  }

  const friend = friendState.friends.find((entry) => entry.username === username);
  return { avatar: friend?.avatarEffect ?? null, bubble: friend?.bubbleEffect ?? null };
}

// Sets (or clears) one effect class on a node; the effect takes the user's
// accent colour when they have one.
function setEffectClass(node: HTMLElement, prefix: "fx-ava" | "fx-bub", effect: string | null, accent: string | null): void {
  for (const name of [...node.classList]) {
    if (name.startsWith(`${prefix}-`)) {
      node.classList.remove(name);
    }
  }

  const known = prefix === "fx-ava" ? AVATAR_EFFECTS : BUBBLE_EFFECTS;

  if (!effect || !Object.hasOwn(known, effect)) {
    return;
  }

  node.classList.add(`${prefix}-${effect}`);

  if (accent) {
    node.style.setProperty("--fx", accent);
  } else {
    node.style.removeProperty("--fx");
  }
}

function applyUserEffect(node: HTMLElement, prefix: "fx-ava" | "fx-bub", username: string): void {
  if (!effectsEnabled() || !username) {
    return;
  }

  const effects = effectsFor(username);
  setEffectClass(node, prefix, prefix === "fx-ava" ? effects.avatar : effects.bubble, accentFor(username));
}

function closeProfileCard(): void {
  profileOverlay?.remove();
  profileOverlay = null;
  document.removeEventListener("keydown", profileEscapeHandler);
}

function profileEscapeHandler(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    closeProfileCard();
  }
}

function openProfileCard(username: string, displayName: string): void {
  closeProfileCard();
  const me = api.currentUser;
  const isMe = me?.username === username;
  const friend = friendState.friends.find((entry) => entry.username === username);
  const online = isMe ? !myAppearOffline : onlineUsers.has(username);

  const banner = el("div", { class: "profile-banner" });
  void bannerUrlFor(username).then((url) => {
    if (url) {
      banner.style.backgroundImage = `url(${url})`;
      banner.style.backgroundPosition = imagePosition(username, "banner");
    }
  });

  const avatar = avatarEl(username, displayName, 72);
  avatar.classList.add("profile-avatar", online ? "ring-on" : "ring-off");

  const statusLine = el("div", { class: "peer-status profile-status-line" });
  const bioLine = el("div", { class: "profile-bio" });
  const fieldsList = el("div", { class: "profile-fields" });
  const card = el("div", { class: "profile-card two-col" });
  const fillText = (
    statusText: string | null,
    bio: string | null,
    accent: string | null,
    fields: Array<{ label: string; value: string }>
  ) => {
    statusLine.textContent = statusText ? `“${statusText}”` : "";
    statusLine.hidden = !statusText;
    bioLine.textContent = bio ?? "";
    bioLine.hidden = !bio;
    fieldsList.replaceChildren(
      ...fields.map((field) =>
        el(
          "div",
          { class: "profile-field" },
          el("span", { class: "profile-field-label" }, field.label),
          el("span", { class: "profile-field-value" }, field.value)
        )
      )
    );
    fieldsList.hidden = fields.length === 0;

    if (accent) {
      card.style.setProperty("--pa", accent);
      card.classList.add("accented");
    }
  };

  if (isMe) {
    fillText(null, null, myAccent, []);
    void api
      .getMyProfile()
      .then(({ statusText, bio, accentColor, fields }) => {
        myAccent = accentColor;
        fillText(statusText, bio, accentColor, fields);
      })
      .catch(() => {});
  } else {
    // Group co-members who aren't friends share no bio/fields — the card
    // stays name-and-avatar only, which is exactly what they've shared.
    fillText(friend?.statusText ?? null, friend?.bio ?? null, friend?.accentColor ?? null, friend?.fields ?? []);
  }

  const actions = el("div", { class: "profile-actions" });

  if (isMe) {
    const editButton = el("button", { class: "ghost" }, "Edit profile");
    editButton.addEventListener("click", () => {
      closeProfileCard();
      settingsTab = "profile";
      showSettings = true;
      void renderMain();
    });
    actions.append(editButton);
  } else {
    const messageButton = el("button", {}, "Message");
    messageButton.addEventListener("click", () => {
      closeProfileCard();
      openConversation(username);
    });
    actions.append(messageButton);
  }

  card.append(
    banner,
    avatar,
    el(
      "div",
      { class: "profile-columns" },
      el(
        "div",
        { class: "profile-left" },
        el("div", { class: "profile-names" }, el("b", {}, displayName), el("span", { class: "meta" }, `@${username}`)),
        el("div", { class: `meta profile-presence ${online ? "on" : "off"}` }, online ? "● Online" : "○ Offline"),
        statusLine,
        actions
      ),
      el("div", { class: "profile-right" }, bioLine, fieldsList)
    )
  );

  profileOverlay = el("div", { class: "profile-overlay" }, card);
  profileOverlay.addEventListener("click", (event) => {
    if (event.target === profileOverlay) {
      closeProfileCard();
    }
  });
  document.addEventListener("keydown", profileEscapeHandler);
  document.body.append(profileOverlay);
}

function profileClickable(avatar: HTMLElement, username: string, displayName: string): HTMLElement {
  avatar.classList.add("clickable");
  avatar.title = "View profile";
  avatar.addEventListener("click", (event) => {
    event.stopPropagation();
    openProfileCard(username, displayName);
  });
  return avatar;
}

// ---------------------------------------------------------------------------
// Hardware/browser Back as in-app navigation. The app is one page with no
// router, so a real back-navigation falls off the history stack — in an
// installed Android PWA that lands on a dead black document. Keep one
// sentinel entry armed and translate every Back press into closing the
// topmost thing instead (overlay → settings → chat → stay on the list).
// ---------------------------------------------------------------------------

function handleAppBack(): void {
  if (profileOverlay) {
    closeProfileCard();
    return;
  }

  if (showSettings) {
    showSettings = false;
    void renderMain();
    return;
  }

  if (activePeer && mobileShowChat) {
    mobileShowChat = false;
    void renderMain();
    return;
  }

  // Conversation list / Home: nowhere further back to go — stay put. The
  // OS home gesture is the way to leave the app.
}

// The sentinel must be pushed only AFTER the user has interacted with the
// page. Browsers skip, on Back, any history entry the user never
// interacted with; pushing at load made the root entry exactly that, so
// Back fell through to the blank launcher page underneath (a dead black
// screen in a Firefox home-screen app).
//
// "Interacted" means a COMPLETED gesture: a touch counts when the finger
// lifts (touchend / pointerup / click), not when it lands. Arming on
// touchstart pushed the sentinel a moment before the root entry earned its
// interaction, which left the trap skipped exactly as before. So: arm only
// from gesture-completing events, and one task later, so the browser has
// recorded the interaction against the root entry first. After a Back the
// trap is re-armed the same way, by the next completed gesture.
let backTrapArmed = false;

// Small persistent trail of history events, so a phone that still dead-ends
// can show what actually happened (Settings → Copy navigation log).
const NAV_LOG_KEY = "venpoint.navlog";

function navLog(event: string, extra: Record<string, unknown> = {}): void {
  try {
    const log = JSON.parse(localStorage.getItem(NAV_LOG_KEY) ?? "[]") as unknown[];
    log.push({
      t: new Date().toISOString().slice(11, 23),
      event,
      len: history.length,
      state: (history.state as { venpoint?: string } | null)?.venpoint ?? null,
      active: (navigator as { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive ?? null,
      ...extra,
    });
    localStorage.setItem(NAV_LOG_KEY, JSON.stringify(log.slice(-60)));
  } catch {
    // diagnostics only
  }
}

function armBackTrap(via: string): void {
  if (backTrapArmed) {
    return;
  }

  try {
    history.pushState({ venpoint: "app" }, "");
    backTrapArmed = true;
    navLog("armed", { via });
  } catch {
    // Some embedders restrict history manipulation; the app works without it.
  }
}

try {
  history.replaceState({ venpoint: "root" }, "");
  navLog("load", {
    nav: (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type ?? null,
    standalone: window.matchMedia("(display-mode: standalone)").matches,
    ua: navigator.userAgent.slice(0, 90),
  });

  for (const type of ["pointerup", "touchend", "click", "keyup"]) {
    window.addEventListener(type, () => window.setTimeout(() => armBackTrap(type), 0), { capture: true, passive: true });
  }

  window.addEventListener("popstate", () => {
    backTrapArmed = false;
    navLog("popstate");
    handleAppBack();
  });
  window.addEventListener("pagehide", (event) => navLog("pagehide", { persisted: event.persisted }));
  window.addEventListener("pageshow", (event) => navLog("pageshow", { persisted: event.persisted }));
} catch {
  // Some embedders restrict history manipulation; the app works without it.
}

function getInstallationId(): string {
  let id = localStorage.getItem(INSTALLATION_ID_KEY);

  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(INSTALLATION_ID_KEY, id);
  }

  return id;
}

// ---------------------------------------------------------------------------
// Local conversation history (plaintext never leaves this device's IndexedDB;
// the server deletes ciphertext on ack, so history lives only here).
// ---------------------------------------------------------------------------

async function loadHistory(username: string): Promise<HistoryEntry[]> {
  return (await store?.getValue<HistoryEntry[]>(`history:${username}`)) ?? [];
}

async function appendHistory(username: string, entry: HistoryEntry): Promise<void> {
  const history = await loadHistory(username);
  history.push(entry);
  await store?.setValue(`history:${username}`, history);
  await rememberContact(username);
}

// ---------------------------------------------------------------------------
// Reactions. The wire payload references the target message id; each device
// applies it to its local copy. A reaction to a message this device never
// received is dropped silently — there is nothing to attach it to.
// ---------------------------------------------------------------------------

const REACTION_EMOTE_MAX_BYTES = 24 * 1024;
const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🎉"];

function reactionKeyOf(choice: { emoji?: string; emote?: ReactionEmote }): string | null {
  if (choice.emoji) {
    return choice.emoji;
  }

  if (choice.emote) {
    return `emote:${choice.emote.name}`;
  }

  return null;
}

async function applyReactionLocally(
  conversationKey: string,
  from: string,
  targetId: string,
  key: string,
  emote: ReactionEmote | undefined,
  remove: boolean
): Promise<boolean> {
  const history = await loadHistory(conversationKey);
  const target = history.find((entry) => entry.id === targetId);

  if (!target) {
    return false;
  }

  const reactions = (target.reactions ??= {});
  const bucket = (reactions[key] ??= { users: [], ...(emote ? { emote } : {}) });

  if (remove) {
    bucket.users = bucket.users.filter((user) => user !== from);
  } else if (!bucket.users.includes(from)) {
    bucket.users.push(from);
  }

  if (bucket.users.length === 0) {
    delete reactions[key];
  }

  if (Object.keys(reactions).length === 0) {
    delete target.reactions;
  }

  await store?.setValue(`history:${conversationKey}`, history);
  return true;
}

async function sendReaction(peer: ApiUser, entry: HistoryEntry, choice: { emoji?: string; emote?: ReactionEmote }): Promise<void> {
  const me = api.currentUser;
  const key = reactionKeyOf(choice);

  if (!entry.id || !me || !key) {
    return;
  }

  // Toggle: reacting with something you already reacted with retracts it.
  const had = Boolean(entry.reactions?.[key]?.users.includes(me.username));
  await applyReactionLocally(peer.username, me.username, entry.id, key, choice.emote, had);
  void renderMain();

  try {
    await sendPayloadTo(
      peer,
      {
        v: 1,
        kind: "reaction",
        target: entry.id,
        ...(choice.emoji ? { emoji: choice.emoji } : {}),
        ...(choice.emote ? { emote: choice.emote } : {}),
        ...(had ? { remove: true } : {}),
      },
      null
    );
  } catch {
    // Send failed: roll the local toggle back so UI matches reality.
    await applyReactionLocally(peer.username, me.username, entry.id, key, choice.emote, !had);
    void renderMain();
  }
}

// Reacting with a custom emote: small ones inline at full quality inside
// the encrypted payload. Larger ones (animated GIFs) inline a downscaled
// poster frame plus a server reference (owner + emoteId) that recipients
// use to fetch the full-resolution original — so any emote in the library
// works as a reaction while the payload stays small.
async function emoteAsReaction(emote: EmoteSummary): Promise<ReactionEmote> {
  const { bytes, mimeType } = await api.downloadEmote(emote.emoteId);

  if (bytes.byteLength <= REACTION_EMOTE_MAX_BYTES) {
    return { name: emote.name, mimeType, dataB64: arrayBufferToBase64(bytes) };
  }

  const me = api.currentUser;

  if (!me) {
    throw new Error("Not signed in.");
  }

  const poster = await emotePosterFrame(bytes, mimeType);
  return { name: emote.name, mimeType: poster.mimeType, dataB64: poster.dataB64, owner: me.username, emoteId: emote.emoteId };
}

// First frame of an emote, downscaled until it fits the inline budget —
// drawImage of an animated source paints frame one, which is exactly what
// a static fallback poster needs.
async function emotePosterFrame(bytes: ArrayBuffer, mimeType: string): Promise<{ dataB64: string; mimeType: string }> {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));

  try {
    for (const side of [96, 64, 48]) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolvePromise) => canvas.toBlob(resolvePromise, "image/webp", 0.8));

      if (blob && blob.size <= REACTION_EMOTE_MAX_BYTES) {
        return { dataB64: arrayBufferToBase64(await blob.arrayBuffer()), mimeType: blob.type };
      }
    }
  } finally {
    bitmap.close();
  }

  throw new Error("Could not shrink that emote for a reaction.");
}

// Full-resolution reaction emotes: a chip renders its inline poster
// immediately, then swaps to the fetched original (cached in IndexedDB
// alongside attachment blobs, and as an object URL in memory). A deleted
// emote keeps the poster forever; transient fetch failures retry on the
// next render.
const reactionEmoteUrls = new Map<string, string | null | Promise<string | null>>();

function reactionEmoteFullUrl(emote: ReactionEmote): Promise<string | null> {
  const { owner, emoteId } = emote;

  if (!owner || !emoteId) {
    return Promise.resolve(null);
  }

  const cacheKey = `${owner}:${emoteId}`;
  const known = reactionEmoteUrls.get(cacheKey);

  if (known !== undefined) {
    return Promise.resolve(known);
  }

  const pending = (async (): Promise<string | null> => {
    const storeKey = `blobcache:emote:${cacheKey}`;
    let cached = await store?.getValue<{ bytes: ArrayBuffer; mimeType: string }>(storeKey);

    if (!cached) {
      try {
        cached = await api.downloadUserEmote(owner, emoteId);
        await store?.setValue(storeKey, cached);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          reactionEmoteUrls.set(cacheKey, null);
        } else {
          reactionEmoteUrls.delete(cacheKey);
        }

        return null;
      }
    }

    const url = URL.createObjectURL(new Blob([cached.bytes], { type: cached.mimeType }));
    reactionEmoteUrls.set(cacheKey, url);
    return url;
  })();

  reactionEmoteUrls.set(cacheKey, pending);
  return pending;
}

// Hovering a reaction chip answers "what IS that tiny image": an enlarged
// rendering plus who reacted. Pointer-hover only — touch keeps tap-to-
// toggle untouched.
let reactionPeek: HTMLElement | null = null;

function closeReactionPeek(): void {
  reactionPeek?.remove();
  reactionPeek = null;
}

function openReactionPeek(anchor: HTMLElement, key: string, bucket: { users: string[]; emote?: ReactionEmote }): void {
  closeReactionPeek();
  const peek = el("div", { class: "reaction-peek" });

  if (bucket.emote) {
    const img = el("img", {
      src: `data:${bucket.emote.mimeType};base64,${bucket.emote.dataB64}`,
      alt: bucket.emote.name,
    }) as HTMLImageElement;
    void reactionEmoteFullUrl(bucket.emote).then((url) => {
      if (url) {
        img.src = url;
      }
    });
    peek.append(img, el("div", { class: "reaction-peek-name" }, `:${bucket.emote.name}:`));
  } else {
    peek.append(el("div", { class: "reaction-peek-glyph" }, key));
  }

  peek.append(el("div", { class: "reaction-peek-users" }, bucket.users.join(", ")));
  document.body.append(peek);
  const rect = anchor.getBoundingClientRect();
  const size = peek.getBoundingClientRect();
  const left = Math.max(8, Math.min(window.innerWidth - size.width - 8, rect.left + rect.width / 2 - size.width / 2));
  const above = rect.top - size.height - 8;
  peek.style.left = `${left}px`;
  peek.style.top = `${above < 8 ? rect.bottom + 8 : above}px`;
  reactionPeek = peek;
}

// ---------------------------------------------------------------------------
// Edits, deletes, pins. Like reactions these are payloads that mutate an
// existing history entry by id on every device that has it. Edits and
// deletes apply ONLY when the requester is the message's original sender —
// an impersonated edit from anyone else is dropped silently.
// ---------------------------------------------------------------------------

function entryAuthoredBy(entry: HistoryEntry, conversationKey: string, from: string): boolean {
  if (entry.direction === "out") {
    return from === api.currentUser?.username;
  }

  return isGroupKey(conversationKey) ? entry.sender === from : from === conversationKey;
}

async function applyEditLocally(conversationKey: string, from: string, targetId: string, text: string): Promise<boolean> {
  const history = await loadHistory(conversationKey);
  const target = history.find((entry) => entry.id === targetId);

  if (!target || target.deleted || target.attachment || !entryAuthoredBy(target, conversationKey, from)) {
    return false;
  }

  target.text = text;
  target.editedAt = new Date().toISOString();
  await store?.setValue(`history:${conversationKey}`, history);
  return true;
}

async function applyRetractLocally(conversationKey: string, from: string, targetId: string): Promise<boolean> {
  const history = await loadHistory(conversationKey);
  const target = history.find((entry) => entry.id === targetId);

  if (!target || !entryAuthoredBy(target, conversationKey, from)) {
    return false;
  }

  target.deleted = true;
  target.text = "";
  delete target.attachment;
  delete target.reactions;
  delete target.replyTo;
  delete target.editedAt;
  delete target.pinned;
  await store?.setValue(`history:${conversationKey}`, history);
  return true;
}

async function applyPinLocally(conversationKey: string, targetId: string, remove: boolean): Promise<boolean> {
  const history = await loadHistory(conversationKey);
  const target = history.find((entry) => entry.id === targetId);

  if (!target || target.deleted) {
    return false;
  }

  if (remove) {
    delete target.pinned;
  } else {
    target.pinned = true;
  }

  await store?.setValue(`history:${conversationKey}`, history);
  return true;
}

// Unlike reactions these send FIRST and apply locally only once the send
// succeeded — a failed edit/delete leaving local and remote copies
// disagreeing forever is worse than a moment's latency.
async function sendEdit(peer: ApiUser, entry: HistoryEntry, text: string): Promise<void> {
  const me = api.currentUser;

  if (!entry.id || !me) {
    return;
  }

  await sendPayloadTo(peer, { v: 1, kind: "edit", target: entry.id, text }, null);
  await applyEditLocally(peer.username, me.username, entry.id, text);
  void renderMain();
}

async function sendRetract(peer: ApiUser, entry: HistoryEntry): Promise<void> {
  const me = api.currentUser;

  if (!entry.id || !me) {
    return;
  }

  await sendPayloadTo(peer, { v: 1, kind: "retract", target: entry.id }, null);
  await applyRetractLocally(peer.username, me.username, entry.id);
  void renderMain();
}

async function sendPin(peer: ApiUser, entry: HistoryEntry, remove: boolean): Promise<void> {
  if (!entry.id) {
    return;
  }

  await sendPayloadTo(peer, { v: 1, kind: "pin", target: entry.id, ...(remove ? { remove: true } : {}) }, null);
  await applyPinLocally(peer.username, entry.id, remove);
  void renderMain();
}

// ---------------------------------------------------------------------------
// Per-conversation unread counts and activity ordering
// ---------------------------------------------------------------------------

type ConversationMeta = { unread: number; lastActivityAt: string };

let conversationMeta: Record<string, ConversationMeta> = {};

async function loadConversationMeta(): Promise<void> {
  conversationMeta = (await store?.getValue<Record<string, ConversationMeta>>("conversationMeta")) ?? {};
}

// True only when this conversation is on screen AND the window actually has
// the user's attention — a backgrounded tab still counts as unread.
function isViewingConversation(username: string): boolean {
  return !document.hidden && document.hasFocus() && activePeer?.username === username && (!isNarrowScreen() || mobileShowChat);
}

async function noteConversationActivity(username: string, at: string, unread: boolean): Promise<void> {
  // A deleted (hidden) chat comes back the moment the other side writes.
  if (unread && chatHiddenSet().has(username)) {
    setChatHidden(username, false);
  }

  const current = conversationMeta[username] ?? { unread: 0, lastActivityAt: at };
  conversationMeta[username] = {
    unread: unread ? current.unread + 1 : current.unread,
    lastActivityAt: at > current.lastActivityAt ? at : current.lastActivityAt,
  };
  await store?.setValue("conversationMeta", conversationMeta);
  updateUnreadIndicators();
}

async function markConversationRead(username: string): Promise<void> {
  const current = conversationMeta[username];

  if (!current || current.unread === 0) {
    return;
  }

  conversationMeta[username] = { ...current, unread: 0 };
  await store?.setValue("conversationMeta", conversationMeta);
  updateUnreadIndicators();
}

function totalUnread(): number {
  return Object.values(conversationMeta).reduce((sum, meta) => sum + meta.unread, 0);
}

// Surfaces the count where a phone user will actually see it: the tab title
// and, for an installed PWA, the home-screen icon badge.
// Desktop app: tray unread dot, and bringing a hidden window back up.
type DesktopTrayBridge = {
  setUnreadCount?: (count: number) => void;
  showWindow?: () => void;
  trayStatus?: () => Promise<{ closeToTray: boolean; trayLikelyVisible: boolean; hasTray: boolean }>;
  setCloseToTray?: (enabled: boolean) => Promise<{ closeToTray: boolean }>;
};

function desktopTray(): DesktopTrayBridge | null {
  return (window as { venpointDesktop?: DesktopTrayBridge }).venpointDesktop ?? null;
}

function updateUnreadIndicators(): void {
  const total = totalUnread();
  document.title = total > 0 ? `(${total}) Venpoint` : "Venpoint";
  desktopTray()?.setUnreadCount?.(total);

  const badging = navigator as Navigator & {
    setAppBadge?: (count?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };

  try {
    if (total > 0) {
      void badging.setAppBadge?.(total)?.catch(() => {});
    } else {
      void badging.clearAppBadge?.()?.catch(() => {});
    }
  } catch {
    // Badging is unsupported on most desktop browsers — nothing to do.
  }
}

function isNarrowScreen(): boolean {
  return window.matchMedia("(max-width: 720px)").matches;
}


// Single entry point for "show me this conversation", used by contact clicks,
// notification clicks, and the ?chat= deep link.
// "New messages" line: where the unread run began when the conversation
// was opened (or the window regained focus). It stays put while reading and
// goes away when the user replies or opens another chat.
let unreadDivider: { key: string; ref: string } | null = null;
// Armed with the unread count before it is zeroed; resolved to a concrete
// message by the next render, which has the history loaded.
let pendingDivider: { key: string; count: number } | null = null;
// History length last seen at the bottom, per conversation — what the
// "N new messages" jump button counts from.
const seenAtBottom: Record<string, number> = {};

// Typing indicators. Who is typing where, with an expiry: a ping is valid
// for a few seconds and is renewed while the person keeps typing. The line
// above the composer is patched in place — no re-render per ping.
const TYPING_SEND_EVERY_MS = 3000;
const TYPING_SHOWN_FOR_MS = 6000;
const typingUntil = new Map<string, Map<string, number>>();
let typingSweep: number | null = null;
let lastTypingSentAt = 0;

function typingText(key: string): string {
  const now = Date.now();
  const names = [...(typingUntil.get(key) ?? [])].filter(([, until]) => until > now).map(([name]) => name);

  if (names.length === 0) {
    return "";
  }

  if (names.length === 1) {
    return `${names[0]} is typing…`;
  }

  return names.length === 2 ? `${names[0]} and ${names[1]} are typing…` : "Several people are typing…";
}

function patchTypingLine(): void {
  const line = document.querySelector<HTMLElement>(".typing-line");

  if (line && activePeer) {
    line.textContent = typingText(activePeer.username);
  }

  const anyLive = [...typingUntil.values()].some((people) => [...people.values()].some((until) => until > Date.now()));

  if (anyLive && typingSweep === null) {
    typingSweep = window.setInterval(patchTypingLine, 1000);
  } else if (!anyLive && typingSweep !== null) {
    window.clearInterval(typingSweep);
    typingSweep = null;
  }
}

function noteTyping(key: string, username: string, typing: boolean): void {
  const people = typingUntil.get(key) ?? new Map<string, number>();

  if (typing) {
    people.set(username, Date.now() + TYPING_SHOWN_FOR_MS);
  } else {
    people.delete(username);
  }

  typingUntil.set(key, people);
  patchTypingLine();
}

// Called on composer input: at most one ping every few seconds, and only
// while there is text.
function pingTyping(key: string, hasText: boolean): void {
  if (!typingIndicatorEnabled() || !hasText || Date.now() - lastTypingSentAt < TYPING_SEND_EVERY_MS) {
    return;
  }

  lastTypingSentAt = Date.now();
  void api.sendTyping(key).catch(() => {});
}

function historyRef(entry: HistoryEntry): string {
  return entry.id ?? `at:${entry.at}`;
}

function armUnreadDivider(key: string): void {
  const unread = conversationMeta[key]?.unread ?? 0;

  if (unread > 0) {
    pendingDivider = { key, count: unread };
    unreadDivider = null;
  }
}

function openConversation(username: string): void {
  if (activePeer?.username !== username) {
    clearStagedAttachments();
    unreadDivider = null;
  }

  armUnreadDivider(username);

  setChatHidden(username, false);

  const group = isGroupKey(username) ? groupForKey(username) : null;
  activePeer = group
    ? groupAsPeer(group)
    : contacts.find((user) => user.username === username) ??
      conversationContacts.find((user) => user.username === username) ?? {
        id: username,
        username,
        displayName: username,
      };
  mobileShowChat = true;

  void (async () => {
    await rememberContact(username);
    await markConversationRead(username);
    await renderMain();
  })();
}

async function rememberContact(username: string): Promise<void> {
  // Groups live server-side; only real usernames belong in the contact store.
  if (isGroupKey(username)) {
    return;
  }

  const known = (await store?.getValue<ApiUser[]>("contacts")) ?? [];

  if (!known.some((user) => user.username === username)) {
    const looked = contacts.find((user) => user.username === username);
    known.push(looked ?? { id: username, username, displayName: username });
    await store?.setValue("contacts", known);
  }
}

// ---------------------------------------------------------------------------
// Notifications (desktop + mobile)
// ---------------------------------------------------------------------------

function notificationsAvailable(): boolean {
  return "Notification" in window;
}

// The service worker exists purely for notifications: mobile browsers refuse
// the page-level Notification constructor, and only a registration can show
// one there. Registration failure is non-fatal — desktop still has the
// constructor path.
async function registerServiceWorker(): Promise<void> {
  if (!("serviceWorker" in navigator)) {
    return;
  }

  try {
    swRegistration = await navigator.serviceWorker.register("/sw.js");

    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data as { type?: string; username?: string } | null;

      if (data?.type === "open-conversation" && data.username) {
        desktopTray()?.showWindow?.();
        openConversation(data.username);
      }

      // A push woke the worker; the page is the only thing that can decrypt.
      if (data?.type === "sync-now") {
        void syncInbound();
      }

      // The browser rotated the push subscription: re-save the new one.
      if (data?.type === "push-resubscribed") {
        void ensurePushSubscription();
      }
    });
  } catch (error) {
    console.warn("Service worker registration failed; notifications fall back to the page API.", error);
  }
}

// Web Push lets the server wake this device when the app is closed. Requires
// notification permission and a VAPID key from the server; silently does
// nothing when either is missing.
// True once this device has a push subscription saved on the server —
// the precondition for handing delivery over to push while backgrounded.
let pushReady = false;

async function ensurePushSubscription(): Promise<void> {
  await swReady;

  if (!swRegistration || !myDevice || Notification.permission !== "granted") {
    return;
  }

  try {
    const { publicKey } = await api.pushPublicKey();

    if (!publicKey) {
      return;
    }

    const existing = await swRegistration.pushManager.getSubscription();
    const subscription =
      existing ??
      (await swRegistration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8Array(publicKey),
      }));

    // Re-sent on every bootstrap: subscriptions can be rotated by the browser,
    // and the server row is keyed by device so re-saving is idempotent.
    await api.savePushSubscription(myDevice.id, subscription.toJSON());
    pushReady = true;
  } catch (error) {
    console.warn("Push subscription failed; falling back to in-app notifications only.", error);
  }
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.padEnd(base64Url.length + ((4 - (base64Url.length % 4)) % 4), "=");
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function isConversationMuted(conversationKey: string): boolean {
  const nowIso = new Date().toISOString();

  if (muteState.dndUntil && muteState.dndUntil > nowIso) {
    return true;
  }

  const entry = muteState.conversations.find((item) => item.key === conversationKey.toLowerCase());
  return Boolean(entry && entry.until > nowIso);
}

async function refreshMuteState(): Promise<void> {
  try {
    muteState = await api.getMutes();
  } catch {
    // Non-fatal: without it the client just doesn't suppress locally, and the
    // server still enforces mutes for pushes.
  }
}

// --- Notification preferences (per device) --------------------------------
// Style "app": Venpoint draws its own popups (a corner window in the desktop
// app, an in-page stack in a browser) and plays its own sound. Operating-
// system notifications are used only where nothing else can reach the user:
// a hidden browser tab or a phone. Style "system": always the OS's.
const NOTIFY_STYLE_KEY = "venpoint.notify.style";
const NOTIFY_VOLUME_KEY = "venpoint.notify.volume";

function notifyStyle(): "app" | "system" {
  return localStorage.getItem(NOTIFY_STYLE_KEY) === "system" ? "system" : "app";
}

// 0–100. Defaults loud enough to hear over a game.
function notifyVolume(): number {
  const stored = Number(localStorage.getItem(NOTIFY_VOLUME_KEY));
  return localStorage.getItem(NOTIFY_VOLUME_KEY) !== null && Number.isFinite(stored) ? Math.min(100, Math.max(0, stored)) : 80;
}

// The message sound: two bright rising notes, synthesized so there is no
// audio file to load. It plays through the app's own audio, so the OS
// muting its notification toasts (Windows does during fullscreen games)
// cannot silence it.
let notifyAudio: AudioContext | null = null;
let lastNotifySoundAt = 0;

function playNotifySound(force = false, conversationKey?: string): void {
  const volume = notifyVolume();

  // A burst of messages is one sound, not a machine gun.
  if (volume <= 0 || (!force && Date.now() - lastNotifySoundAt < 1500)) {
    return;
  }

  lastNotifySoundAt = Date.now();

  try {
    notifyAudio ??= new AudioContext();
    const context = notifyAudio;
    void context.resume().catch(() => {});
    const level = (volume / 100) ** 1.5;
    const playBuffer = (buffer: AudioBuffer) => {
      const source = context.createBufferSource();
      const gain = context.createGain();
      source.buffer = buffer;
      gain.gain.value = level;
      source.connect(gain).connect(context.destination);
      source.start(0, 0, NOTIFY_CUSTOM_MAX_SECONDS);
    };
    // A conversation's own sound wins over the one chosen in Settings.
    const chatChoice = conversationKey ? chatSoundChoice(conversationKey) : null;
    let choice = chatChoice ?? notifySoundChoice();

    if (chatChoice === "custom" && conversationKey) {
      const ready = chatSoundBuffers.get(conversationKey);

      if (ready) {
        playBuffer(ready);
        return;
      }

      // First use this session: decode, then play. A file that has gone
      // missing falls back to the Settings sound.
      void loadChatSound(conversationKey).then((buffer) => {
        if (buffer) {
          playBuffer(buffer);
        } else {
          lastNotifySoundAt = 0;
          playNotifySound(true);
        }
      });
      return;
    }

    // Your own sound file, if one is chosen and loaded.
    if (choice === "custom" && customNotifyBuffer) {
      playBuffer(customNotifyBuffer);
      return;
    }

    if (choice === "custom") {
      choice = "chime";
    }

    const preset = NOTIFY_SOUNDS[choice] ?? NOTIFY_SOUNDS.chime;
    const peak = 0.6 * level;

    for (const [frequency, startOffset, length] of preset.notes) {
      const start = context.currentTime + startOffset;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = preset.wave;
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + length + 0.02);
    }
  } catch {
    // no audio device / autoplay not yet unlocked: the popup still shows
  }
}

// Built-in sounds: [frequency Hz, start s, length s] notes on one waveform.
const NOTIFY_SOUNDS: Record<string, { label: string; wave: OscillatorType; notes: Array<[number, number, number]> }> = {
  chime: { label: "Chime", wave: "triangle", notes: [[880, 0, 0.13], [1318.5, 0.11, 0.24]] },
  ping: { label: "Ping", wave: "sine", notes: [[1568, 0, 0.32]] },
  pop: { label: "Pop", wave: "sine", notes: [[520, 0, 0.05], [780, 0.04, 0.07]] },
  bell: { label: "Bell", wave: "sine", notes: [[1046.5, 0, 0.6], [2093, 0, 0.35], [3139.5, 0, 0.18]] },
  knock: { label: "Knock", wave: "square", notes: [[180, 0, 0.05], [180, 0.14, 0.05]] },
  alert: { label: "Alert (loud)", wave: "sawtooth", notes: [[988, 0, 0.12], [1319, 0.13, 0.12], [988, 0.26, 0.12], [1319, 0.39, 0.16]] },
};
const NOTIFY_SOUND_KEY = "venpoint.notify.sound";
const NOTIFY_CUSTOM_STORE_KEY = "notifySoundCustom";
const NOTIFY_CUSTOM_MAX_BYTES = 1024 * 1024;
const NOTIFY_CUSTOM_MAX_SECONDS = 5;
let customNotifyBuffer: AudioBuffer | null = null;

function notifySoundChoice(): string {
  const stored = localStorage.getItem(NOTIFY_SOUND_KEY) ?? "chime";
  return stored === "custom" || stored in NOTIFY_SOUNDS ? stored : "chime";
}

// The custom file lives in this device's local store (never uploaded) and
// is decoded once per session.
async function loadCustomNotifySound(): Promise<boolean> {
  try {
    const stored = await store?.getValue<{ name: string; bytes: ArrayBuffer }>(NOTIFY_CUSTOM_STORE_KEY);

    if (!stored) {
      customNotifyBuffer = null;
      return false;
    }

    notifyAudio ??= new AudioContext();
    customNotifyBuffer = await notifyAudio.decodeAudioData(stored.bytes.slice(0));
    return true;
  } catch {
    customNotifyBuffer = null;
    return false;
  }
}

async function saveCustomNotifySound(file: File): Promise<void> {
  if (file.size > NOTIFY_CUSTOM_MAX_BYTES) {
    throw new Error(`That file is ${formatFileSize(file.size)} — sound files are limited to ${formatFileSize(NOTIFY_CUSTOM_MAX_BYTES)}.`);
  }

  const bytes = await file.arrayBuffer();
  notifyAudio ??= new AudioContext();
  let decoded: AudioBuffer;

  try {
    decoded = await notifyAudio.decodeAudioData(bytes.slice(0));
  } catch {
    throw new Error("That file isn't a sound this browser can play. Try an MP3, WAV or OGG.");
  }

  await store?.setValue(NOTIFY_CUSTOM_STORE_KEY, { name: file.name, bytes });
  customNotifyBuffer = decoded;
  localStorage.setItem(NOTIFY_SOUND_KEY, "custom");
}

// --- Per-conversation sound -------------------------------------------------
// A chat can have its own notification sound: a built-in one or a file.
// Both the choice and the file stay on this device.
const CHAT_SOUNDS_KEY = "venpoint.notify.sound.chats";
const chatSoundBuffers = new Map<string, AudioBuffer>();

function chatSoundChoices(): Record<string, string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(CHAT_SOUNDS_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function chatSoundChoice(key: string): string | null {
  const choices = chatSoundChoices();
  const stored = Object.hasOwn(choices, key) ? choices[key] : null;
  return stored === "custom" || (typeof stored === "string" && Object.hasOwn(NOTIFY_SOUNDS, stored)) ? stored : null;
}

function setChatSoundChoice(key: string, choice: string | null): void {
  const choices = chatSoundChoices();

  if (choice) {
    choices[key] = choice;
  } else {
    delete choices[key];
  }

  localStorage.setItem(CHAT_SOUNDS_KEY, JSON.stringify(choices));
}

async function loadChatSound(key: string): Promise<AudioBuffer | null> {
  try {
    const stored = await store?.getValue<{ name: string; bytes: ArrayBuffer }>(`notifySound:${key}`);

    if (!stored) {
      return null;
    }

    notifyAudio ??= new AudioContext();
    const buffer = await notifyAudio.decodeAudioData(stored.bytes.slice(0));
    chatSoundBuffers.set(key, buffer);
    return buffer;
  } catch {
    return null;
  }
}

async function saveChatSound(key: string, file: File): Promise<void> {
  if (file.size > NOTIFY_CUSTOM_MAX_BYTES) {
    throw new Error(`That file is ${formatFileSize(file.size)} — sound files are limited to ${formatFileSize(NOTIFY_CUSTOM_MAX_BYTES)}.`);
  }

  const bytes = await file.arrayBuffer();
  notifyAudio ??= new AudioContext();
  let decoded: AudioBuffer;

  try {
    decoded = await notifyAudio.decodeAudioData(bytes.slice(0));
  } catch {
    throw new Error("That file isn't a sound this browser can play. Try an MP3, WAV or OGG.");
  }

  await store?.setValue(`notifySound:${key}`, { name: file.name, bytes });
  chatSoundBuffers.set(key, decoded);
  setChatSoundChoice(key, "custom");
}

async function clearChatSound(key: string): Promise<void> {
  setChatSoundChoice(key, null);
  chatSoundBuffers.delete(key);
  await store?.deleteValue(`notifySound:${key}`);
}

// --- Per-conversation wallpaper ---------------------------------------------
// A picture behind a chat's messages. For a one-to-one chat it lives on this
// device only. For a group it is shared: stored on the server next to the
// group picture, so every member sees the same wallpaper and options.
// Either way the image is scaled down and re-encoded here first, so the
// stored copy carries no metadata.
type ChatWallpaper = { blob: Blob; url: string; options: WallpaperOptions; version: string; blurred?: { amount: number; url: string } };
type StoredWallpaper = { bytes: ArrayBuffer; mimeType: string; dim?: number; fade?: number; blur?: number; fit?: string };
const chatWallpapers = new Map<string, ChatWallpaper | null>();
const DEFAULT_WALLPAPER_OPTIONS: WallpaperOptions = { dim: 45, fade: 0, blur: 0, fit: "cover" };

function normalizeWallpaperOptions(raw: Partial<Record<keyof WallpaperOptions, unknown>> | null | undefined): WallpaperOptions {
  const bounded = (input: unknown, max: number, fallback: number) =>
    typeof input === "number" && Number.isFinite(input) ? Math.min(max, Math.max(0, Math.round(input))) : fallback;

  return {
    dim: bounded(raw?.dim, 90, DEFAULT_WALLPAPER_OPTIONS.dim),
    fade: bounded(raw?.fade, 100, DEFAULT_WALLPAPER_OPTIONS.fade),
    blur: bounded(raw?.blur, 20, DEFAULT_WALLPAPER_OPTIONS.blur),
    fit: raw?.fit === "contain" || raw?.fit === "tile" ? raw.fit : "cover",
  };
}

// Blur is baked into a second, in-memory copy of the picture: the wallpaper
// is a CSS background of the scrolling message list, which cannot be
// filtered on its own. Browsers without canvas filters skip the blur.
function canvasBlurSupported(): boolean {
  const context = document.createElement("canvas").getContext("2d");
  return Boolean(context && typeof context.filter === "string");
}

// Whether a wallpaper moves (GIF, or WebP with animation frames). Checked
// once per picture.
const animatedWallpapers = new WeakMap<Blob, boolean>();

async function wallpaperIsAnimated(wallpaper: ChatWallpaper): Promise<boolean> {
  let known = animatedWallpapers.get(wallpaper.blob);

  if (known === undefined) {
    const head = await wallpaper.blob.slice(0, 64).arrayBuffer().catch(() => new ArrayBuffer(0));
    known = isAnimatedImage(wallpaper.blob.type, head);
    animatedWallpapers.set(wallpaper.blob, known);
  }

  return known;
}

async function ensureWallpaperBlur(wallpaper: ChatWallpaper): Promise<void> {
  const amount = wallpaper.options.blur;

  // A blurred copy would be a single still frame: an animated wallpaper
  // always shows as it is (the dialog greys out Blur for it).
  if (await wallpaperIsAnimated(wallpaper)) {
    return;
  }

  if (wallpaper.blurred && wallpaper.blurred.amount !== amount) {
    URL.revokeObjectURL(wallpaper.blurred.url);
    wallpaper.blurred = undefined;
  }

  if (amount <= 0 || wallpaper.blurred || !canvasBlurSupported()) {
    return;
  }

  try {
    const bitmap = await createImageBitmap(wallpaper.blob);
    // A blurred picture needs few pixels; half size keeps this instant.
    const scale = Math.min(1, 960 / bitmap.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d")!;
    const radius = amount * scale;
    context.filter = `blur(${radius}px)`;
    // Drawn slightly oversize so the blur has no transparent rim.
    context.drawImage(bitmap, -radius * 2, -radius * 2, canvas.width + radius * 4, canvas.height + radius * 4);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolveBlob) => canvas.toBlob(resolveBlob, "image/webp", 0.8));

    if (blob && wallpaper.options.blur === amount) {
      wallpaper.blurred = { amount, url: URL.createObjectURL(blob) };
    }
  } catch {
    // the sharp picture still shows
  }
}

function forgetWallpaper(key: string): void {
  const previous = chatWallpapers.get(key);

  if (previous) {
    URL.revokeObjectURL(previous.url);

    if (previous.blurred) {
      URL.revokeObjectURL(previous.blurred.url);
    }
  }

  chatWallpapers.delete(key);
}

async function chatWallpaper(key: string): Promise<ChatWallpaper | null> {
  const group = groupForKey(key);

  if (group) {
    const shared = group.wallpaper ?? null;
    const cached = chatWallpapers.get(key);

    if (!shared) {
      forgetWallpaper(key);
      return null;
    }

    // Same picture as last time: only the options can have moved.
    if (cached && cached.version === shared.updatedAt) {
      cached.options = normalizeWallpaperOptions(shared.options);
      await ensureWallpaperBlur(cached);
      return cached;
    }

    const blob = await api.fetchGroupWallpaper(group.id).catch(() => null);

    if (!blob) {
      return cached ?? null;
    }

    forgetWallpaper(key);
    const fresh: ChatWallpaper = {
      blob,
      url: URL.createObjectURL(blob),
      options: normalizeWallpaperOptions(shared.options),
      version: shared.updatedAt,
    };
    await ensureWallpaperBlur(fresh);
    chatWallpapers.set(key, fresh);
    return fresh;
  }

  if (chatWallpapers.has(key)) {
    return chatWallpapers.get(key) ?? null;
  }

  let found: ChatWallpaper | null = null;

  try {
    const stored = await store?.getValue<StoredWallpaper>(`wallpaper:${key}`);

    if (stored) {
      const blob = new Blob([stored.bytes], { type: stored.mimeType });
      found = { blob, url: URL.createObjectURL(blob), options: normalizeWallpaperOptions(stored), version: "local" };
      await ensureWallpaperBlur(found);
    }
  } catch {
    found = null;
  }

  chatWallpapers.set(key, found);
  return found;
}

// Scales a picked picture down and re-encodes it, stepping the quality
// down until it fits the size the server accepts for shared wallpapers.
const WALLPAPER_MAX_BYTES = 2 * 1024 * 1024;

async function prepareWallpaper(file: File): Promise<Blob> {
  // Animated GIF/WebP is kept as it is: redrawing it would keep only the
  // first frame, so it can't be shrunk, only size-checked.
  const raw = await file.arrayBuffer();

  if (isAnimatedImage(file.type, raw)) {
    if (raw.byteLength > WALLPAPER_MAX_BYTES) {
      throw new Error(
        `Animated wallpapers can't be shrunk without losing the animation — keep them under ${formatFileSize(WALLPAPER_MAX_BYTES)} (that one is ${formatFileSize(raw.byteLength)}).`
      );
    }

    return new Blob([raw], { type: file.type });
  }

  let bitmap: ImageBitmap;

  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("That file isn't an image this browser can open.");
  }

  const scale = Math.min(1, 1920 / bitmap.width, 1200 / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  for (const quality of [0.82, 0.7, 0.55, 0.4]) {
    const blob = await new Promise<Blob | null>((resolveBlob) => canvas.toBlob(resolveBlob, "image/webp", quality));

    if (blob && blob.size <= WALLPAPER_MAX_BYTES) {
      return blob;
    }
  }

  throw new Error("Couldn't shrink that image enough — try a simpler one.");
}

async function saveChatWallpaper(key: string, file: File, options: WallpaperOptions): Promise<void> {
  const blob = await prepareWallpaper(file);
  const group = groupForKey(key);

  if (group) {
    await api.setGroupWallpaper(group.id, blob);
    await api.setGroupWallpaperOptions(group.id, options);
    await refreshGroups();
    return;
  }

  await store?.setValue(`wallpaper:${key}`, { bytes: await blob.arrayBuffer(), mimeType: blob.type, ...options });
  forgetWallpaper(key);
}

// Updates the picture already on screen; `persist` is false while a slider
// is still being dragged, so a group is not re-synced on every tick.
async function setChatWallpaperOptions(key: string, options: WallpaperOptions, persist: boolean): Promise<void> {
  const current = chatWallpapers.get(key);

  if (!current) {
    return;
  }

  current.options = options;
  await ensureWallpaperBlur(current);

  if (!persist) {
    return;
  }

  const group = groupForKey(key);

  if (group) {
    await api.setGroupWallpaperOptions(group.id, options);

    if (group.wallpaper) {
      group.wallpaper.options = options;
    }

    return;
  }

  const stored = await store?.getValue<StoredWallpaper>(`wallpaper:${key}`);

  if (stored) {
    await store?.setValue(`wallpaper:${key}`, { bytes: stored.bytes, mimeType: stored.mimeType, ...options });
  }
}

async function clearChatWallpaper(key: string): Promise<void> {
  const group = groupForKey(key);

  if (group) {
    await api.deleteGroupWallpaper(group.id);
    await refreshGroups();
  } else {
    await store?.deleteValue(`wallpaper:${key}`);
  }

  forgetWallpaper(key);
}

// Layers, top to bottom: edge fade (two gradients into the page colour),
// the darkening shade, then the picture.
function paintChatWallpaper(target: HTMLElement, wallpaper: ChatWallpaper | null): void {
  target.classList.toggle("has-wallpaper", Boolean(wallpaper));

  if (!wallpaper) {
    for (const property of ["background-image", "background-size", "background-repeat", "background-position"]) {
      target.style.removeProperty(property);
    }

    return;
  }

  const { dim, fade, blur, fit } = wallpaper.options;
  const shade = `rgba(0, 0, 0, ${dim / 100})`;
  // At 100 the fade reaches 40% in from each edge.
  const reach = (fade * 0.4).toFixed(1);
  const far = (100 - fade * 0.4).toFixed(1);
  const edge = (direction: string) =>
    `linear-gradient(${direction}, var(--bg) 0%, transparent ${reach}%, transparent ${far}%, var(--bg) 100%)`;
  const picture = blur > 0 && wallpaper.blurred?.amount === blur ? wallpaper.blurred.url : wallpaper.url;
  const size = fit === "contain" ? "contain" : fit === "tile" ? "320px auto" : "cover";

  target.style.backgroundImage = `${edge("to bottom")}, ${edge("to right")}, linear-gradient(${shade}, ${shade}), url("${picture}")`;
  target.style.backgroundSize = `auto, auto, auto, ${size}`;
  target.style.backgroundRepeat = `no-repeat, no-repeat, no-repeat, ${fit === "tile" ? "repeat" : "no-repeat"}`;
  target.style.backgroundPosition = "center";
}

// A small centred dialog for the per-chat options. Escape, Close or a click
// on the backdrop dismisses it.
function openAppDialog(title: string, build: (close: () => void) => Node[]): void {
  const closeButton = el("button", { class: "ghost" }, "Close");
  const panel = el("div", { class: "app-dlg chat-option-dlg" }, el("div", { class: "app-dlg-msg" }, el("b", {}, title)));
  const overlay = el("div", { class: "app-dlg-overlay" }, panel);
  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      close();
    }
  };

  panel.append(...build(close), el("div", { class: "app-dlg-actions" }, closeButton));
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) {
      close();
    }
  });
  closeButton.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  document.body.append(overlay);
}

function openChatSoundDialog(peer: ApiUser): void {
  const key = peer.username;

  openAppDialog(`Notification sound — ${peer.displayName}`, () => {
    const status = el("div", { class: "meta chat-sound-status" });
    const select = el(
      "select",
      { class: "chat-sound-select" },
      el("option", { value: "" }, "Same as Settings"),
      ...Object.entries(NOTIFY_SOUNDS).map(([id, sound]) => el("option", { value: id }, sound.label)),
      el("option", { value: "custom" }, "My own file…")
    ) as HTMLSelectElement;
    const fileInput = el("input", { type: "file", accept: "audio/*", hidden: "true", class: "chat-sound-file" }) as HTMLInputElement;
    const fileButton = el("button", { class: "ghost" }, "Choose file");
    const testButton = el("button", { class: "ghost chat-sound-test" }, "Test");
    const describe = async () => {
      const stored = await store?.getValue<{ name: string }>(`notifySound:${key}`);
      fileButton.hidden = select.value !== "custom";
      status.textContent =
        select.value === "custom"
          ? stored
            ? `Using “${stored.name}”.`
            : "Choose a sound file (MP3, WAV or OGG, up to 1 MB; the first 5 seconds play)."
          : "";
    };

    select.value = chatSoundChoice(key) ?? "";
    void describe();
    select.addEventListener("change", () => {
      void (async () => {
        if (select.value === "custom") {
          const stored = await store?.getValue<{ name: string }>(`notifySound:${key}`);

          // Without a file yet, "custom" only takes effect once one is picked.
          if (stored) {
            setChatSoundChoice(key, "custom");
          } else {
            fileInput.click();
          }
        } else {
          setChatSoundChoice(key, select.value || null);
          playNotifySound(true, key);
        }

        await describe();
      })();
    });
    fileButton.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";

      if (!file) {
        return;
      }

      void saveChatSound(key, file)
        .then(async () => {
          select.value = "custom";
          await describe();
          playNotifySound(true, key);
        })
        .catch((error) => {
          select.value = chatSoundChoice(key) ?? "";
          fileButton.hidden = select.value !== "custom";
          status.textContent = error instanceof Error ? error.message : "Could not use that file.";
        });
    });
    testButton.addEventListener("click", () => playNotifySound(true, key));

    return [
      el("div", { class: "profile-row" }, select, fileButton, testButton, fileInput),
      status,
      el("div", { class: "meta" }, "Only on this device. The file is never uploaded."),
    ];
  });
}

function openChatWallpaperDialog(peer: ApiUser): void {
  const key = peer.username;
  const shared = isGroupKey(key);

  openAppDialog(`Wallpaper — ${peer.displayName}`, () => {
    const status = el("div", { class: "meta chat-wallpaper-status" });
    const fileInput = el("input", { type: "file", accept: "image/*", hidden: "true", class: "chat-wallpaper-file" }) as HTMLInputElement;
    const chooseButton = el("button", { class: "ghost" }, "Choose image");
    const removeButton = el("button", { class: "ghost danger-text chat-wallpaper-remove" }, "Remove");
    const slider = (className: string, max: number, step: number) =>
      el("input", { type: "range", min: "0", max: String(max), step: String(step), class: className }) as HTMLInputElement;
    const dimSlider = slider("chat-wallpaper-dim", 90, 5);
    const fadeSlider = slider("chat-wallpaper-fade", 100, 5);
    const blurSlider = slider("chat-wallpaper-blur", 20, 1);
    const fitSelect = el(
      "select",
      { class: "chat-wallpaper-fit" },
      el("option", { value: "cover" }, "Fill"),
      el("option", { value: "contain" }, "Fit whole image"),
      el("option", { value: "tile" }, "Tile")
    ) as HTMLSelectElement;
    const blurRow = el("label", { class: "meta chat-wallpaper-option" }, "Blur", blurSlider);
    const blurNote = el("div", { class: "meta chat-wallpaper-blur-note", hidden: "" }, "Blur isn't available for animated wallpapers.");
    blurRow.hidden = !canvasBlurSupported();
    const preview = el("div", { class: "chat-wallpaper-preview" });
    const controls = [dimSlider, fadeSlider, blurSlider, fitSelect];
    const chosen = (): WallpaperOptions =>
      normalizeWallpaperOptions({
        dim: Number(dimSlider.value),
        fade: Number(fadeSlider.value),
        blur: Number(blurSlider.value),
        fit: fitSelect.value,
      });
    // The open chat repaints in place: a full re-render per slider tick
    // would be wasteful and would flicker everything.
    const paint = (wallpaper: ChatWallpaper | null) => {
      paintChatWallpaper(preview, wallpaper);
      preview.textContent = wallpaper ? "" : "No wallpaper";

      if (activePeer?.username === key) {
        const list = document.querySelector<HTMLElement>(".messages");

        if (list) {
          paintChatWallpaper(list, wallpaper);
        }
      }
    };
    const load = async () => {
      const wallpaper = await chatWallpaper(key);
      const options = wallpaper?.options ?? DEFAULT_WALLPAPER_OPTIONS;
      dimSlider.value = String(options.dim);
      fadeSlider.value = String(options.fade);
      blurSlider.value = String(options.blur);
      fitSelect.value = options.fit;
      removeButton.hidden = !wallpaper;

      for (const control of controls) {
        control.disabled = !wallpaper;
      }

      const animated = wallpaper ? await wallpaperIsAnimated(wallpaper) : false;
      blurSlider.disabled = !wallpaper || animated;
      blurNote.hidden = !animated;
      paint(wallpaper);
    };
    const failed = (fallback: string) => (error: unknown) => {
      status.textContent = error instanceof Error ? error.message : fallback;
    };
    const applyOptions = (persist: boolean) => {
      void setChatWallpaperOptions(key, chosen(), persist)
        .then(() => paint(chatWallpapers.get(key) ?? null))
        .catch(failed("Could not save that."));
    };

    void load();
    chooseButton.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";

      if (!file) {
        return;
      }

      status.textContent = shared ? "Uploading…" : "Preparing…";
      void saveChatWallpaper(key, file, chosen())
        .then(async () => {
          status.textContent = "";
          await load();
        })
        .catch(failed("Could not use that image."));
    });

    for (const control of [dimSlider, fadeSlider, blurSlider]) {
      // Dragging previews; letting go saves (and, for a group, syncs).
      control.addEventListener("input", () => applyOptions(false));
      control.addEventListener("change", () => applyOptions(true));
    }

    fitSelect.addEventListener("change", () => applyOptions(true));
    removeButton.addEventListener("click", () => {
      void clearChatWallpaper(key).then(load).catch(failed("Could not remove the wallpaper."));
    });

    return [
      preview,
      el("div", { class: "profile-row" }, chooseButton, removeButton, fileInput),
      el("label", { class: "meta chat-wallpaper-option" }, "Darken", dimSlider),
      el("label", { class: "meta chat-wallpaper-option" }, "Fade edges", fadeSlider),
      blurRow,
      blurNote,
      el("label", { class: "meta chat-wallpaper-option" }, "Layout", fitSelect),
      status,
      el(
        "div",
        { class: "meta" },
        shared
          ? "Shared: everyone in this group sees this wallpaper and these settings, and any member can change them. It is stored on the Venpoint server like the group picture, not end-to-end encrypted."
          : "Only on this device. The image is never uploaded."
      ),
    ];
  });
}

// ---------------------------------------------------------------------------
// Desktop app: "Check for updates" and the installer download.
//
// The panel is ONE element kept for the session, so a re-render of Settings
// (a message arriving, say) moves it instead of rebuilding it, and a running
// download keeps its progress bar.
//
// Downloads show progress either way. Builds that know "downloadUpdate" let
// the shell save the file natively (save dialog, then Run / Show in folder);
// older builds download in the page and hand the finished file to the save
// dialog.
// ---------------------------------------------------------------------------

type UpdateOffer = { platform: string; version: string; url: string; name?: string; size?: number };
type UpdateProgress = { state: string; received: number; total: number; fileName?: string };
type DesktopUpdateBridge = {
  platform?: string;
  systemAudioStatus?: () => Promise<{ appVersion: string }>;
  downloadUpdate?: (url: string) => Promise<{ ok: boolean; error?: string }>;
  onUpdateProgress?: (callback: (progress: UpdateProgress) => void) => void;
  cancelUpdate?: () => Promise<void>;
  openUpdate?: () => Promise<{ ok: boolean; error?: string }>;
  showUpdate?: () => Promise<void>;
};

let updateBoxElement: HTMLElement | null = null;

function desktopUpdateBridge(): DesktopUpdateBridge | null {
  return (window as { venpointDesktop?: DesktopUpdateBridge }).venpointDesktop ?? null;
}

function newerVersion(a: string, b: string): boolean {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);

  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) {
      return (left[index] ?? 0) > (right[index] ?? 0);
    }
  }

  return false;
}

function desktopUpdateBox(): HTMLElement {
  if (updateBoxElement) {
    return updateBoxElement;
  }

  const bridge = desktopUpdateBridge();
  const checkButton = el("button", { class: "ghost check-updates" }, "Check for updates");
  const status = el("div", { class: "meta update-status" });
  const actions = el("div", { class: "profile-row update-actions" });
  const bar = el("div", { class: "storage-bar update-bar" }, el("div", { class: "storage-bar-fill" }));
  const progressLabel = el("div", { class: "meta update-progress" });
  const doneActions = el("div", { class: "profile-row update-done-actions" });
  const progressWrap = el("div", { class: "update-progress-wrap", hidden: "" }, bar, progressLabel, doneActions);
  let busy = false;

  const showProgress = (received: number, total: number, text: string) => {
    progressWrap.hidden = false;
    bar.classList.toggle("indeterminate", !(total > 0));
    const fill = bar.querySelector<HTMLElement>(".storage-bar-fill")!;
    fill.style.width = total > 0 ? `${Math.min(100, Math.round((received / total) * 100))}%` : "100%";
    progressLabel.textContent = text;
  };
  const sizeText = (received: number, total: number) =>
    total > 0
      ? `${Math.min(100, Math.round((received / total) * 100))}% · ${formatFileSize(received)} of ${formatFileSize(total)}`
      : formatFileSize(received);
  const setBusy = (value: boolean) => {
    busy = value;

    for (const button of actions.querySelectorAll("button")) {
      button.toggleAttribute("disabled", value);
    }

    checkButton.toggleAttribute("disabled", value);
  };
  const finished = (fileName: string, native: boolean) => {
    setBusy(false);
    showProgress(1, 1, "");
    bar.querySelector<HTMLElement>(".storage-bar-fill")!.style.width = "100%";
    doneActions.replaceChildren();
    const windows = bridge?.platform === "win32";

    if (native) {
      progressLabel.textContent = windows
        ? `Downloaded ${fileName}. Click Run installer — Venpoint closes so it can be replaced.`
        : `Downloaded ${fileName}. Close Venpoint, then open the new file.`;

      if (windows && bridge?.openUpdate) {
        const runButton = el("button", { class: "update-run" }, "Run installer");
        runButton.addEventListener("click", () => {
          void bridge.openUpdate!().then((result) => {
            if (!result.ok) {
              progressLabel.textContent = result.error ?? "Could not start the installer.";
            }
          });
        });
        doneActions.append(runButton);
      }

      if (bridge?.showUpdate) {
        const showButton = el("button", { class: "ghost update-show" }, "Show in folder");
        showButton.addEventListener("click", () => void bridge.showUpdate!());
        doneActions.append(showButton);
      }
    } else {
      progressLabel.textContent = windows
        ? `Downloaded ${fileName}. Choose where to save it; once saved, close Venpoint and run it.`
        : `Downloaded ${fileName}. Choose where to save it; once saved, close Venpoint and open it (an AppImage needs "Allow executing as program" in its Properties).`;
    }
  };
  const failed = (message: string) => {
    setBusy(false);
    progressWrap.hidden = false;
    doneActions.replaceChildren();
    progressLabel.textContent = message;
  };

  // Native path: the shell reports progress for the download it runs.
  if (bridge?.onUpdateProgress) {
    bridge.onUpdateProgress((progress) => {
      if (progress.state === "progressing") {
        showProgress(progress.received, progress.total, `Downloading · ${sizeText(progress.received, progress.total)}`);
      } else if (progress.state === "completed") {
        finished(progress.fileName ?? "the installer", true);
      } else if (progress.state === "cancelled") {
        failed("Download cancelled.");
      } else {
        failed("The download was interrupted. Check your connection and try again.");
      }
    });
  }

  // Older shells: download in the page with a progress bar, then hand the
  // finished file to the save dialog.
  const downloadInPage = async (offer: UpdateOffer, href: string) => {
    const response = await fetch(href, { cache: "no-store" });

    if (!response.ok || !response.body) {
      throw new Error(`The server answered ${response.status}.`);
    }

    const total = Number(response.headers.get("content-length")) || offer.size || 0;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;

    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      chunks.push(value);
      received += value.byteLength;
      showProgress(received, total, `Downloading · ${sizeText(received, total)}`);
    }

    if (total > 0 && received < total) {
      throw new Error("The download stopped early. Check your connection and try again.");
    }

    const fileName = offer.name ?? decodeURIComponent(href.split("/").pop() ?? "Venpoint-installer");
    const blobUrl = URL.createObjectURL(new Blob(chunks as BlobPart[], { type: "application/octet-stream" }));
    const link = el("a", { href: blobUrl, download: fileName });
    document.body.append(link);
    link.click();
    link.remove();
    // The save dialog reads the file from this URL; give it time.
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10 * 60 * 1000);
    finished(fileName, false);
  };

  const startDownload = (offer: UpdateOffer) => {
    const href = new URL(offer.url, window.location.origin).href;

    // A link to somewhere else (an installer hosted outside this server):
    // the shell opens it in the browser.
    if (new URL(href).origin !== window.location.origin) {
      window.open(href, "_blank");
      return;
    }

    setBusy(true);
    doneActions.replaceChildren();
    showProgress(0, offer.size ?? 0, "Starting download…");

    if (bridge?.downloadUpdate) {
      void bridge
        .downloadUpdate(href)
        .then((result) => {
          if (!result.ok) {
            failed(result.error ?? "Could not start the download.");
          }
        })
        .catch(() => failed("Could not start the download."));
      return;
    }

    void downloadInPage(offer, href).catch((error) => {
      failed(`Download failed: ${error instanceof Error ? error.message : "unknown error"}`);
    });
  };

  checkButton.addEventListener("click", () => {
    if (busy) {
      return;
    }

    checkButton.setAttribute("disabled", "");
    status.textContent = "Checking…";
    actions.replaceChildren();
    progressWrap.hidden = true;
    void (async () => {
      try {
        const current = (await bridge?.systemAudioStatus?.())?.appVersion ?? "";
        const { installers } = await api.desktopLatest();
        // Windows gets the .exe; Linux is offered the AppImage and, where
        // published, the .deb.
        const wanted = bridge?.platform === "win32" ? ["win32"] : ["linux", "linux-deb"];
        const offers: UpdateOffer[] = [...wanted, "any"].flatMap((platform) =>
          installers[platform] ? [{ platform, ...installers[platform] }] : []
        );

        if (offers.length === 0) {
          status.textContent = `You have version ${current || "?"}. No installers are published on this server yet.`;
          return;
        }

        const newer = offers.filter((offer) => !current || newerVersion(offer.version, current));

        if (newer.length === 0) {
          status.textContent = `You're up to date (version ${current}).`;
          return;
        }

        status.textContent = `Version ${newer[0].version} is available — you have ${current || "an older one"}.`;

        for (const offer of newer) {
          const label =
            offer.platform === "linux-deb" ? "Download .deb" : offer.platform === "linux" ? "Download AppImage" : "Download";
          const button = el("button", { class: "update-download" }, `${label}${offer.size ? ` (${formatFileSize(offer.size)})` : ""}`);
          button.addEventListener("click", () => startDownload(offer));
          actions.append(button);
        }
      } catch (error) {
        status.textContent = `Could not check: ${error instanceof Error ? error.message : "unknown error"}`;
      } finally {
        checkButton.removeAttribute("disabled");
      }
    })();
  });

  updateBoxElement = el("div", { class: "update-box" }, checkButton, status, actions, progressWrap);
  return updateBoxElement;
}

// A group's shared nameplate: the picture behind its row in every member's
// chat list. Any member can set, drag into place or remove it.
function openGroupNameplateDialog(peer: ApiUser): void {
  const key = peer.username;

  openAppDialog(`Nameplate — ${peer.displayName}`, () => {
    const status = el("div", { class: "meta group-nameplate-status" });
    const fileInput = el("input", { type: "file", accept: "image/*", hidden: "true", class: "group-nameplate-file" }) as HTMLInputElement;
    const chooseButton = el("button", { class: "ghost" }, "Choose image");
    const removeButton = el("button", { class: "ghost danger-text group-nameplate-remove" }, "Remove");
    // Drawn like the group's row in the chat list.
    const preview = el(
      "div",
      { class: "contact nameplate-preview group-nameplate-preview" },
      el("span", { class: "avatar-wrap" }, avatarEl(key, peer.displayName, 34, true)),
      el("span", { class: "contact-text" }, el("span", { class: "contact-name" }, peer.displayName))
    );
    const repaint = () => {
      const has = Boolean(nameplateVersionOf(key));
      paintNameplate(preview, key);
      removeButton.hidden = !has;
      status.textContent = has ? "Drag the picture to choose which part shows · double-click to centre." : "No nameplate yet.";
    };
    const failed = (fallback: string) => (error: unknown) => {
      status.textContent = error instanceof Error ? error.message : fallback;
    };

    enableReposition(
      preview,
      "background",
      () => imagePositionOf(key, "nameplate"),
      ([x, y]) => {
        preview.style.backgroundPosition = `0 0, ${x}% ${y}%`;
      },
      (position) => {
        const group = groupForKey(key);

        if (!group?.nameplate) {
          return;
        }

        void api
          .setGroupNameplatePosition(group.id, position)
          .then(({ position: saved }) => {
            group.nameplate!.position = saved;
            status.textContent = position ? "Position saved." : "Centred.";
            void renderMain();
          })
          .catch(failed("Could not save the position."));
      }
    );

    repaint();
    chooseButton.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      const group = groupForKey(key);

      if (!file || !group) {
        return;
      }

      status.textContent = "Uploading…";
      void (async () => {
        try {
          const prepared = await prepareProfileImage(file, resizeNameplate, 512 * 1024, "nameplate");
          await api.setGroupNameplate(group.id, prepared);
          await refreshGroups();
          repaint();
          void renderMain();
        } catch (error) {
          failed("Could not use that image.")(error);
        }
      })();
    });
    removeButton.addEventListener("click", () => {
      const group = groupForKey(key);

      if (!group) {
        return;
      }

      void api
        .deleteGroupNameplate(group.id)
        .then(async () => {
          await refreshGroups();
          repaint();
          void renderMain();
        })
        .catch(failed("Could not remove the nameplate."));
    });

    return [
      preview,
      el("div", { class: "profile-row" }, chooseButton, removeButton, fileInput),
      status,
      el(
        "div",
        { class: "meta" },
        "Shared: everyone in this group sees this nameplate, and any member can change it (once every 30 seconds). It is stored on the Venpoint server like the group picture, not end-to-end encrypted."
      ),
    ];
  });
}

// In-page popups: a small stack in the corner of the app itself.
function showInAppToast(conversationKey: string, title: string, body: string): void {
  let stack = document.querySelector<HTMLElement>(".toast-stack");

  if (!stack) {
    stack = el("div", { class: "toast-stack", "aria-live": "polite" });
    document.body.append(stack);
  }

  // One per conversation; a newer message replaces the older popup.
  for (const node of [...stack.children] as HTMLElement[]) {
    if (node.dataset.key === conversationKey) {
      node.remove();
    }
  }

  while (stack.children.length >= 4) {
    stack.firstElementChild?.remove();
  }

  const close = el("button", { class: "ghost toast-close", title: "Dismiss" }, "✕");
  const toast = el(
    "div",
    { class: "app-toast", "data-key": conversationKey, role: "status" },
    avatarEl(conversationKey, title, 36, isGroupKey(conversationKey)),
    el("div", { class: "toast-text" }, el("div", { class: "toast-title" }, title), el("div", { class: "toast-body" }, body)),
    close
  );
  const accent = isGroupKey(conversationKey) ? null : accentFor(conversationKey);

  if (accent) {
    toast.style.setProperty("--acc", accent);
  }

  close.addEventListener("click", (event) => {
    event.stopPropagation();
    toast.remove();
  });
  toast.addEventListener("click", () => {
    toast.remove();
    openConversation(conversationKey);
  });
  stack.append(toast);
  window.setTimeout(() => toast.remove(), 6000);
}

type DesktopNotifyBridge = {
  requestAttention?: () => void;
  showToast?: (toast: { key: string; title: string; body: string; color?: string }) => void;
  onToastClick?: (callback: (key: string) => void) => void;
};

function desktopNotifyBridge(): DesktopNotifyBridge | undefined {
  return (window as { venpointDesktop?: DesktopNotifyBridge }).venpointDesktop;
}

// A click on one of the desktop app's corner popups opens that chat.
desktopNotifyBridge()?.onToastClick?.((key) => openConversation(key));

// Notify unless the user is actively looking at this very conversation.
// Plaintext previews never leave the device — the notification renders locally.
async function maybeNotify(
  conversationKey: string,
  title: string,
  text: string,
  sender: string,
  count = 1
): Promise<void> {
  if (isViewingConversation(conversationKey) || isConversationMuted(conversationKey)) {
    return;
  }

  // A backlog draining at once (a device that was offline, or a fresh login)
  // would otherwise fire one notification per message. Collapsing to a count
  // keeps the signal — you still learn who messaged you — without the flood.
  //
  // Content previews are opt-in (⚙ Settings): by default the notification
  // only says who sent something, matching what pushes already do.
  const isGroup = isGroupKey(conversationKey);
  const contentFree = count > 1 ? `${count} new messages` : isGroup ? `${sender} sent a message` : "sent you a message";
  const body = !notificationPreviewsEnabled()
    ? contentFree
    : count > 1
      ? `${count} new messages`
      : text.length > 120
        ? `${text.slice(0, 120)}…`
        : text;

  const desktopBridge = desktopNotifyBridge();
  const inDesktopShell = Boolean(desktopBridge);

  playNotifySound(false, conversationKey);
  // The shell also flashes the taskbar button, which clears itself on focus.
  desktopBridge?.requestAttention?.();

  if (notifyStyle() === "app") {
    // Desktop app: our own corner window, visible while the app is behind
    // a game or minimised.
    if (desktopBridge?.showToast) {
      desktopBridge.showToast({ key: conversationKey, title, body, ...(isGroup ? {} : { color: accentFor(conversationKey) ?? undefined }) });
      return;
    }

    // Browser with the page on screen: a popup inside the app.
    if (!document.hidden) {
      showInAppToast(conversationKey, title, body);
      return;
    }

    // Hidden tab or phone: only the operating system can reach the user.
  }

  if (!notificationsAvailable() || Notification.permission !== "granted") {
    return;
  }

  const options: NotificationOptions = {
    body,
    tag: `venpoint-${conversationKey}`,
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    data: { username: conversationKey },
    // Our sound already played; without this some systems add their own.
    silent: notifyVolume() > 0,
  };

  if (swRegistration && !inDesktopShell) {
    try {
      await swRegistration.showNotification(title, options);
      return;
    } catch (error) {
      console.warn("Service worker notification failed; falling back to the page API.", error);
    }
  }

  // Desktop fallback. Throws on Android, hence the try/catch.
  try {
    const notification = new Notification(title, options);
    notification.onclick = () => {
      window.focus();
      desktopTray()?.showWindow?.();
      openConversation(conversationKey);
    };
  } catch (error) {
    console.warn("Notification could not be shown:", error);
  }
}

// ---------------------------------------------------------------------------
// Inbound sync
// ---------------------------------------------------------------------------

// Cross-tab coordination: Signal session state in IndexedDB is shared by all
// tabs of this origin, and ratchet message keys are single-use — two tabs
// decrypting the same envelope means the second one can only fail. A Web Lock
// makes exactly one tab sync at a time; the winner broadcasts so other tabs
// re-render from the shared history instead of double-decrypting.
const syncChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("venpoint-sync") : null;

syncChannel?.addEventListener("message", () => {
  if (api.isAuthenticated && myDevice) {
    void renderMain();
  }
});

// Set when a sync is asked for while one is already running. The running
// one may have fetched before the new mail landed, so dropping the request
// (as this used to) left the newest message undelivered until some later
// event or the slow safety poll. One follow-up sync covers any number of
// requests that arrived meanwhile.
let syncQueued = false;

async function syncInbound(options: { waitMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  if (!signal || !myDevice) {
    return;
  }

  if (polling) {
    syncQueued = true;
    return;
  }

  polling = true;

  try {
    if (typeof navigator !== "undefined" && navigator.locks?.request) {
      await navigator.locks.request("venpoint-inbound-sync", () => syncInboundLocked(options));
    } else {
      await syncInboundLocked(options);
    }
  } finally {
    polling = false;
  }

  if (syncQueued) {
    syncQueued = false;
    await syncInbound();
  }
}

async function syncInboundLocked(options: { waitMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  if (!signal || !myDevice) {
    return;
  }

  try {
    const afterSeq = (await store?.getValue<number>("lastAckedSeq")) ?? 0;
    const { messages } = await api.fetchMessages(myDevice.id, afterSeq, options);

    let maxSeq = afterSeq;
    // Notifications are raised once per sender after the batch is processed,
    // so draining a backlog produces one notification per person, not per
    // message.
    const notifyBatch: Array<{ key: string; title: string; text: string; sender: string }> = [];
    let sawUnknownGroup = false;

    for (const message of messages) {
      try {
        const plaintext = await signal.decryptFrom(message.senderDeviceId, message.messageType, message.body);
        const payload = decodePayload(plaintext);

        if (payload.kind === "control") {
          // Session bookkeeping only (e.g. session-reset ping) — decrypting
          // it already did the work of promoting the fresh session.
        } else if (payload.kind === "call" && payload.action === "end") {
          // The last participant hung up: clear the live-call state now
          // rather than on the next poll. Stale replays are ignored.
          const groupTag = payload.group;
          const conversationKey = groupTag ? groupKeyFor(groupTag.id) : message.senderUsername;
          const endAge = Date.now() - Date.parse(message.createdAt);

          if (Number.isFinite(endAge) && endAge < CALL_ANNOUNCEMENT_FRESH_MS) {
            delete activeCalls[conversationKey];
            delete activeCallMembers[conversationKey];
            delete announcedCalls[conversationKey];
            delete announcedCallers[conversationKey];
            void pollActiveCalls();
          }
        } else if (payload.kind === "call") {
          const groupTag = payload.group;
          const conversationKey = groupTag ? groupKeyFor(groupTag.id) : message.senderUsername;

          if (groupTag && !groupForKey(conversationKey)) {
            sawUnknownGroup = true;
          }

          await appendHistory(conversationKey, {
            direction: "in",
            text: "📞 started a call",
            sender: message.senderUsername,
            at: message.createdAt,
          });
          await noteConversationActivity(conversationKey, message.createdAt, !isViewingConversation(conversationKey));

          // Mailbox replay: a device that was closed when a call started
          // receives the announcement hours later, the moment it comes
          // online. Only a FRESH announcement rings, notifies, and lights
          // the join bar — a stale one is just history (a genuinely
          // still-running call shows up through the room poll within a
          // second or two anyway).
          const announcementAge = Date.now() - Date.parse(message.createdAt);
          const freshCall = Number.isFinite(announcementAge) && announcementAge < CALL_ANNOUNCEMENT_FRESH_MS;

          if (freshCall) {
            notifyBatch.push({
              key: conversationKey,
              title: groupTag ? groupTag.name : message.senderUsername,
              text: groupTag ? `${message.senderUsername}: 📞 started a call` : "📞 started a call",
              sender: message.senderUsername,
            });

            if (!isConversationMuted(conversationKey)) {
              playRingChime();
            }

            // The authenticated announcement lights the join bar immediately;
            // staged polls confirm it (they straddle the server's room cache
            // and the caller's SFU connect) and take over the display.
            announcedCalls[conversationKey] = Date.now();
            announcedCallers[conversationKey] = message.senderUsername;
            window.setTimeout(() => {
              // Drop the bar at TTL if polling never confirmed the room.
              if (!activeCalls[conversationKey]) {
                void renderMain();
              }
            }, ANNOUNCED_CALL_TTL_MS + 500);
            void pollActiveCalls();
            window.setTimeout(() => void pollActiveCalls(), 1200);
            window.setTimeout(() => void pollActiveCalls(), 2500);
            window.setTimeout(() => void pollActiveCalls(), 5000);
          }
        } else if (payload.kind === "reaction") {
          const groupTag = payload.group;
          const conversationKey = groupTag ? groupKeyFor(groupTag.id) : message.senderUsername;
          const key = reactionKeyOf(payload);

          // Cap inline emote size defensively (the sender's client already
          // enforces it); no unread bump and no notification — a reaction
          // decorates existing mail rather than being mail.
          if (key && (!payload.emote || payload.emote.dataB64.length <= REACTION_EMOTE_MAX_BYTES * 2)) {
            await applyReactionLocally(
              conversationKey,
              message.senderUsername,
              payload.target,
              key,
              payload.emote,
              Boolean(payload.remove)
            );
          }
        } else if (payload.kind === "edit" || payload.kind === "retract" || payload.kind === "pin") {
          // Like reactions these decorate existing mail: no unread bump, no
          // notification. Authorship of edits/deletes is enforced inside
          // the apply helpers.
          const groupTag = payload.group;
          const conversationKey = groupTag ? groupKeyFor(groupTag.id) : message.senderUsername;

          if (payload.kind === "edit") {
            await applyEditLocally(conversationKey, message.senderUsername, payload.target, payload.text);
          } else if (payload.kind === "retract") {
            await applyRetractLocally(conversationKey, message.senderUsername, payload.target);
          } else {
            await applyPinLocally(conversationKey, payload.target, Boolean(payload.remove));
          }
        } else {
          // The conversation a message belongs to comes from INSIDE the
          // ratchet: a group tag there is authenticated by the sender, so the
          // server can neither invent nor redirect grouping.
          const groupTag = payload.group;
          const conversationKey = groupTag ? groupKeyFor(groupTag.id) : message.senderUsername;
          const title = groupTag ? groupTag.name : message.senderUsername;
          const text =
            payload.kind === "attachment" ? `📎 ${payload.attachment.name}` : payload.text;

          if (groupTag && !groupForKey(conversationKey)) {
            sawUnknownGroup = true;
          }

          // Their message landed: they are no longer "typing".
          noteTyping(conversationKey, message.senderUsername, false);

          await appendHistory(conversationKey, {
            direction: "in",
            text: payload.kind === "attachment" ? payload.caption ?? payload.attachment.name : payload.text,
            ...(payload.kind === "attachment" ? { attachment: payload.attachment } : {}),
            ...(payload.id ? { id: payload.id } : {}),
            ...(payload.kind === "text" && payload.replyTo ? { replyTo: payload.replyTo } : {}),
            sender: message.senderUsername,
            at: message.createdAt,
          });
          await noteConversationActivity(
            conversationKey,
            message.createdAt,
            !isViewingConversation(conversationKey)
          );
          notifyBatch.push({
            key: conversationKey,
            title,
            text: groupTag ? `${message.senderUsername}: ${text}` : text,
            sender: message.senderUsername,
          });
        }
      } catch (error) {
        if (SignalService.isIdentityChangeError(error)) {
          // The sender's identity key changed. Do NOT ack this message — hold
          // it (and everything after it) on the server until the user
          // explicitly accepts the new identity, then retry decryption.
          identityAlerts.set(message.senderUsername, message.senderDeviceId);
          await renderMain();
          break;
        }

        // Any other undecryptable message is unrecoverable by design (its
        // message key is gone once the chain advances) — record the gap,
        // then heal the session so the NEXT message works: a desynced
        // ratchet (mobile browser killed mid-persist on the peer's side)
        // otherwise fails forever.
        console.error(`Failed to decrypt message seq=${message.seq} from ${message.senderUsername}:`, error);
        await appendHistory(message.senderUsername, {
          direction: "in",
          text: "[message could not be decrypted]",
          at: message.createdAt,
          failed: true,
        });
        await noteConversationActivity(
          message.senderUsername,
          message.createdAt,
          !isViewingConversation(message.senderUsername)
        );
        void attemptSessionRecovery(message.senderUsername, message.senderDeviceId);
      }

      maxSeq = Math.max(maxSeq, message.seq);
    }

    // A message in a group we don't know yet means we were just added:
    // fetch the roster so the conversation gets its name and member list.
    if (sawUnknownGroup) {
      await refreshGroups();
    }

    for (const key of new Set(notifyBatch.map((entry) => entry.key))) {
      const forConversation = notifyBatch.filter((entry) => entry.key === key);
      const last = forConversation[forConversation.length - 1];
      void maybeNotify(key, last.title, last.text, last.sender, forConversation.length);
    }

    if (maxSeq > afterSeq) {
      // Persist the local cursor BEFORE acking: if the ack is lost (server
      // restart, network blip), the next fetch skips these seqs instead of
      // reprocessing envelopes whose single-use message keys are spent —
      // that reprocessing is what produced spurious "could not be decrypted"
      // bubbles. Redelivered-but-skipped rows are cleaned by the next ack.
      await store?.setValue("lastAckedSeq", maxSeq);
      syncChannel?.postMessage("history-updated");
      await renderMain();

      try {
        await api.ackMessages(myDevice.id, maxSeq);
      } catch {
        // Best-effort: rows stay on the server but are never refetched
        // (afterSeq skips them); a later successful ack deletes them.
      }
    }

    if (lastSyncOk !== true) {
      lastSyncOk = true;
      updateStatusline();
    }
  } catch (error) {
    lastSyncOk = false;
    updateStatusline();

    if (error instanceof ApiError && error.status === 401) {
      stopSync();
      api.logout();
      renderAuth("Session expired — please sign in again.");
    }

    // This device was removed from Settings on another device. Log out rather
    // than re-registering, which would silently undo the removal.
    if (error instanceof ApiError && error.code === "DEVICE_NOT_FOUND") {
      stopSync();
      api.logout();
      renderAuth("This device was removed from your account.");
    }
  }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = window.setTimeout(done, ms);

    function done(): void {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolvePromise();
    }

    signal.addEventListener("abort", done);
  });
}

function startSync(): void {
  stopSync();
  startEventStream();
  startSyncPump();
  void syncInbound();
}

// While the SSE stream is live it drives delivery and the pump is just a slow
// safety net. While the stream is down, the pump long-polls: each request is
// held server-side until mail arrives, so delivery stays near-instant even
// when no proxy between us will pass a streaming response.
function startSyncPump(): void {
  const abort = new AbortController();
  pumpAbort = abort;

  void (async () => {
    while (!abort.signal.aborted) {
      if (streamLive) {
        await abortableDelay(HEALTHY_SAFETY_POLL_MS, abort.signal);

        if (!abort.signal.aborted && streamLive) {
          await syncInbound();
        }
      } else {
        try {
          await syncInbound({ waitMs: LONG_POLL_WAIT_MS, signal: abort.signal });
        } catch {
          // Network errors already flip lastSyncOk inside syncInbound.
        }

        await abortableDelay(LONG_POLL_SPACING_MS, abort.signal);
      }
    }
  })();
}

function stopSync(): void {
  pumpAbort?.abort();
  pumpAbort = null;
  streamAbort?.abort();
  streamAbort = null;
  streamLive = false;
}

// Long-lived SSE read loop with exponential-backoff reconnect. Every event —
// including the initial "connected" — triggers a mailbox sync, so anything
// that arrived while the stream was down is picked up on reconnect.
function startEventStream(): void {
  if (!myDevice) {
    return;
  }

  const abort = new AbortController();
  streamAbort = abort;
  const deviceId = myDevice.id;

  void (async () => {
    while (!abort.signal.aborted) {
      // Per-attempt controller so a stall watchdog can kill a single dial or
      // silent connection without ending the whole reconnect loop. Fires when
      // no bytes (heartbeats included) arrive for STREAM_STALL_TIMEOUT_MS —
      // this also bounds a connect whose response headers never show up.
      const attempt = new AbortController();
      const onOuterAbort = () => attempt.abort();
      abort.signal.addEventListener("abort", onOuterAbort);
      let stallTimer = window.setTimeout(() => attempt.abort(), STREAM_STALL_TIMEOUT_MS);
      const resetStallTimer = () => {
        window.clearTimeout(stallTimer);
        stallTimer = window.setTimeout(() => attempt.abort(), STREAM_STALL_TIMEOUT_MS);
      };

      try {
        const response = await api.openEventStream(deviceId, attempt.signal);
        streamLive = true;
        streamReconnectDelay = STREAM_RECONNECT_MIN_MS;
        updateStatusline();
        resetStallTimer();

        const reader = response.body!.getReader();
        const decoder = new TextDecoder();

        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            break;
          }

          resetStallTimer();

          const chunk = decoder.decode(value, { stream: true });

          // Typing pings: "typing:<user>|<groupId or empty>".
          for (const ping of chunk.matchAll(/"typing:([a-z0-9_]+)\|([^"]*)"/g)) {
            noteTyping(ping[2] ? `group:${ping[2]}` : ping[1], ping[1], true);
          }

          // A chunk carrying nothing but typing pings has no mail behind it.
          const onlyTyping = chunk.includes('"typing:') && !/"event":"(?!typing:)/.test(chunk);

          if (chunk.includes("data:") && !onlyTyping) {
            void syncInbound();

            // Friend-request pings ride the same stream; refresh and
            // re-render so the request inbox appears without a reload.
            if (chunk.includes("friends")) {
              void refreshFriends().then(() => renderMain());
              void pollPresence();
            }

            // The server nudges everyone who could join a freshly-started
            // call; poll immediately instead of waiting out the interval.
            if (chunk.includes("call-activity")) {
              void pollActiveCalls();
            }

            // A friend changed their status or avatar: drop the cached
            // avatar and refetch, so their new look lands without a reload.
            const profilePing = /"profile:([a-z0-9_]+)"/.exec(chunk);

            if (profilePing) {
              invalidateAvatar(profilePing[1]);
              invalidateBanner(profilePing[1]);
              void refreshFriends().then(() => renderMain());
            }

            // A member changed the group's name or picture.
            const groupPing = /"group-profile:([0-9a-f-]+)"/.exec(chunk);

            if (groupPing) {
              invalidateAvatar(groupKeyFor(groupPing[1]));
              void refreshGroups().then(() => renderMain());
            }
          }
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          stopSync();
          api.logout();
          renderAuth("Session expired — please sign in again.");
          return;
        }
      } finally {
        window.clearTimeout(stallTimer);
        abort.signal.removeEventListener("abort", onOuterAbort);
      }

      if (abort.signal.aborted) {
        return;
      }

      streamLive = false;
      updateStatusline();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, streamReconnectDelay));
      streamReconnectDelay = Math.min(streamReconnectDelay * 2, STREAM_RECONNECT_MAX_MS);
    }
  })();
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function sendPayloadTo(
  peer: ApiUser,
  payload: MessagePayload,
  // null = no history entry of its own (reactions mutate an existing entry).
  historyEntry: Omit<HistoryEntry, "direction" | "at"> | null,
  // Progress for the pending bubble: fetching recipient devices, encrypting
  // per device, then the network send.
  onStage?: (stage: "preparing" | "encrypting" | "sending") => void
): Promise<void> {
  if (!signal || !myDevice) {
    return;
  }

  onStage?.("preparing");

  // Group sends are a client-side fan-out: the same payload is encrypted
  // separately for every member device through the existing pairwise
  // ratchets, so a group message is exactly as end-to-end encrypted as a DM.
  const group = isGroupKey(peer.username) ? groupForKey(peer.username) : null;
  const targets: Array<{ username: string; deviceId: string }> = [];

  if (group) {
    const { recipients } = await api.listGroupRecipients(group.id);

    for (const recipient of recipients) {
      for (const device of recipient.devices) {
        if (device.hasBundle) {
          targets.push({ username: recipient.username, deviceId: device.id });
        }
      }
    }

    if (targets.length === 0) {
      throw new Error("No other group member has a device with published keys yet.");
    }

    if (payload.kind !== "control") {
      payload = { ...payload, group: { id: group.id, name: group.name } };
    }
  } else {
    const { devices } = await api.listUserDevices(peer.username);

    for (const device of devices) {
      if (device.hasBundle) {
        targets.push({ username: peer.username, deviceId: device.id });
      }
    }

    if (targets.length === 0) {
      throw new Error(`${peer.username} has no devices with published keys yet.`);
    }
  }

  onStage?.("encrypting");
  const plaintext = encodePayload(payload);
  const encrypted = [];

  for (const target of targets) {
    try {
      encrypted.push(await signal.encryptTo(target.username, target.deviceId, plaintext));
    } catch (error) {
      if (SignalService.isIdentityChangeError(error)) {
        identityAlerts.set(target.username, target.deviceId);
        await renderMain();
        throw new Error(
          group
            ? `${target.username}'s identity key changed — open your DM with them to review before group messages resume.`
            : `${target.username}'s identity key changed — review the warning above before sending.`
        );
      }

      throw error;
    }
  }

  onStage?.("sending");
  await api.sendMessages(myDevice.id, encrypted, group?.id);

  if (historyEntry) {
    const sentAt = new Date().toISOString();
    await appendHistory(peer.username, { direction: "out", at: sentAt, ...historyEntry });
    await noteConversationActivity(peer.username, sentAt, false);
  }
}

// Automatic session reset (what Signal does): when an established session
// yields an undecryptable message, discard our copy of the session and send
// the peer's device a freshly bootstrapped control ping. Their client
// promotes the new session and the conversation self-heals in one round
// trip. Identity pinning is untouched — a replacement session presenting a
// different identity key is rejected and surfaces the identity warning.
const sessionRecoveryAt = new Map<string, number>();
const SESSION_RECOVERY_COOLDOWN_MS = 2 * 60 * 1000;

async function attemptSessionRecovery(peerUsername: string, senderDeviceId: string): Promise<void> {
  if (!signal || !myDevice) {
    return;
  }

  const lastAttempt = sessionRecoveryAt.get(senderDeviceId) ?? 0;

  if (Date.now() - lastAttempt < SESSION_RECOVERY_COOLDOWN_MS) {
    return;
  }

  sessionRecoveryAt.set(senderDeviceId, Date.now());

  try {
    await signal.resetSession(senderDeviceId);
    const encrypted = await signal.encryptTo(
      peerUsername,
      senderDeviceId,
      encodePayload({ v: 1, kind: "control", action: "session-reset" })
    );
    await api.sendMessages(myDevice.id, [encrypted]);
    console.info(`Re-established session with ${peerUsername}'s device after a decrypt failure.`);
  } catch (error) {
    console.error("Session recovery failed:", error);
  }
}

// Outbound queue: submitting captures text/files and clears the composer
// instantly; this drain loop sends strictly in order. Rapid submissions can
// neither race each other nor double-read the composer.
// Each queued item shows in the chat at once as a greyed "pending" bubble
// with its stage, so a slow send looks like a slow send rather than a lost
// message (the cause of people re-sending and producing doubles).
type PendingStage = "queued" | "preparing" | "encrypting" | "uploading" | "sending" | "failed";
type OutboundBase = { oid: string; stage: PendingStage; progress?: number };
type OutboundInput =
  | { peer: ApiUser; kind: "text"; text: string; replyTo?: QuoteRef }
  | {
      peer: ApiUser;
      kind: "file";
      file: File;
      spoiler: boolean;
      sticker?: boolean;
      album?: { id: string; index: number; count: number };
    };
type OutboundItem = OutboundBase & OutboundInput;

const outboundQueue: OutboundItem[] = [];
let drainingOutbound = false;

function enqueueSend(input: OutboundInput): void {
  outboundQueue.push({ ...input, oid: crypto.randomUUID(), stage: "queued" } as OutboundItem);
  void renderMain();
  void drainOutbound();
}

function pendingStageLabel(item: OutboundItem): string {
  switch (item.stage) {
    case "queued":
      return "Waiting to send…";
    case "preparing":
      return "Preparing…";
    case "encrypting":
      return "Encrypting…";
    case "uploading":
      return `Uploading${item.progress !== undefined ? ` ${Math.round(item.progress)}%` : ""}…`;
    case "sending":
      return "Sending…";
    case "failed":
      return "Not sent — use Retry above";
  }
}

function setPendingStage(item: OutboundItem, stage: PendingStage, progress?: number): void {
  item.stage = stage;
  item.progress = progress;
  // Patch in place: stage changes are frequent and a full render per tick
  // would be wasteful. The next full render rebuilds the bubble from state.
  const bubble = document.querySelector<HTMLElement>(`.msg.pending[data-oid="${item.oid}"]`);

  if (bubble) {
    const status = bubble.querySelector<HTMLElement>(".pending-status");

    if (status) {
      status.textContent = pendingStageLabel(item);
    }

    bubble.classList.toggle("failed", stage === "failed");
  }
}

// The greyed bubble for a queued/in-flight send, styled like our own
// messages so it sits where the real one will land.
function renderPendingBubble(item: OutboundItem): HTMLElement {
  const bubble = el(
    "div",
    { class: `msg mine pending${item.stage === "failed" ? " failed" : ""}`, "data-oid": item.oid },
    el(
      "div",
      { class: "meta msg-head" },
      el("span", { class: "msg-author" }, "you"),
      el("span", { class: "pending-status" }, pendingStageLabel(item))
    )
  );

  if (item.kind === "text") {
    const textWrap = el("span", { class: "msg-text" });
    textWrap.append(linkifyText(item.text));
    bubble.append(textWrap);
  } else {
    bubble.append(el("span", { class: "msg-text" }, `📎 ${item.file.name || (item.sticker ? "sticker" : "image")}`));
  }

  return bubble;
}

async function drainOutbound(): Promise<void> {
  if (drainingOutbound) {
    return;
  }

  drainingOutbound = true;
  let failure: string | null = null;

  try {
    while (outboundQueue.length > 0) {
      const item = outboundQueue[0];

      try {
        if (item.kind === "text") {
          const id = crypto.randomUUID();
          await sendPayloadTo(
            item.peer,
            { v: 1, kind: "text", id, text: item.text, ...(item.replyTo ? { replyTo: item.replyTo } : {}) },
            { id, text: item.text, ...(item.replyTo ? { replyTo: item.replyTo } : {}) },
            (stage) => setPendingStage(item, stage)
          );
        } else {
          const fileItems = outboundQueue.filter((queued) => queued.kind === "file");
          const name = item.file.name || (item.sticker ? "sticker" : "image");
          uploadStatus = { name, stage: "encrypting", loaded: 0, total: item.file.size, position: 1, count: fileItems.length };
          setPendingStage(item, "encrypting");
          await renderMain();
          await sendFileTo(item.peer, item.file, item.spoiler, item.sticker ?? false, item.album, (stage, loaded, total) => {
            if (uploadStatus && uploadStatus.name === name) {
              uploadStatus = { ...uploadStatus, stage, loaded, total };
              patchUploadBar();
            }

            setPendingStage(item, stage, stage === "uploading" && total > 0 ? (loaded / total) * 100 : undefined);
          });
          uploadStatus = null;
        }

        outboundQueue.shift();
        await renderMain();
      } catch (error) {
        // Leave the failed item queued for a Retry and surface the error
        // above the composer (module state, so re-renders keep it).
        uploadStatus = null;
        // Say what was being sent and at which step, and never show an empty
        // bar: some browser errors (a failed encryption, for one) carry a
        // name but no message.
        const step = item.stage === "queued" ? "preparing" : item.stage;
        const what = item.kind === "file" ? item.file.name || "the file" : "the message";
        const reason =
          error instanceof Error ? error.message.trim() || error.name || "unknown error" : String(error || "unknown error");
        failure = `Couldn't send ${what} (while ${step}): ${reason}`;
        console.error("Send failed", { what, step, error });
        setPendingStage(item, "failed");
        break;
      }
    }
  } finally {
    drainingOutbound = false;
  }

  if (failure !== null) {
    // Rendered after the drain flag drops, so the notice can offer Retry.
    composerNotice = failure;
    await renderMain();
  }
}

// ---------------------------------------------------------------------------
// Staged attachments: the 📎 picker and clipboard paste add files here, shown
// as removable chips above the composer; nothing uploads until Send/Enter.
// ---------------------------------------------------------------------------

type StagedAttachment = { id: string; file: File; thumbUrl: string | null; spoiler: boolean };

let stagedAttachments: StagedAttachment[] = [];

// Problems with files the user tried to attach, and send failures. Kept
// OUTSIDE the composer's DOM: the view re-renders right after staging (and
// constantly during a chat), and a message written only into the old
// error element vanished before anyone — on a phone, everyone — saw it.
let composerNotice = "";

// The group members panel's message line (name/picture errors, "Uploading…").
// Module state for the same reason as composerNotice: the panel is rebuilt
// on every redraw — returning from the file picker triggers one — and a
// message written only into the old element vanished before anyone saw it.
let groupPanelNotice: { groupId: string; text: string } | null = null;

function showGroupNotice(groupId: string, text: string): void {
  groupPanelNotice = text ? { groupId, text } : null;

  for (const line of document.querySelectorAll(".group-identity-status")) {
    line.textContent = text;
  }
}

// What the outbound queue is doing with a file right now, for the progress
// bar above the composer. Module state for the same reason as the notice;
// progress ticks patch the bar in place instead of re-rendering the view.
type UploadStage = "encrypting" | "uploading" | "sending";
let uploadStatus: { name: string; stage: UploadStage; loaded: number; total: number; position: number; count: number } | null = null;

function uploadStatusLabel(status: NonNullable<typeof uploadStatus>): string {
  const which = status.count > 1 ? ` · ${status.position} of ${status.count}` : "";

  switch (status.stage) {
    case "encrypting":
      return `Encrypting ${status.name}${which}…`;
    case "uploading": {
      const percent = status.total > 0 ? Math.min(100, Math.round((status.loaded / status.total) * 100)) : 0;
      return `Uploading ${status.name} · ${percent}% (${formatFileSize(status.loaded)} of ${formatFileSize(status.total)})${which}`;
    }
    case "sending":
      return `Sending ${status.name}${which}…`;
  }
}

function uploadStatusPercent(status: NonNullable<typeof uploadStatus>): number | null {
  if (status.stage === "uploading" && status.total > 0) {
    return Math.min(100, (status.loaded / status.total) * 100);
  }

  return status.stage === "sending" ? 100 : null;
}

// Cheap in-place update for progress ticks (several per second): the bar
// element is rebuilt from state on the next full render anyway.
function patchUploadBar(): void {
  const bar = document.querySelector<HTMLElement>(".upload-bar");

  if (!bar || !uploadStatus) {
    return;
  }

  const label = bar.querySelector<HTMLElement>(".upload-bar-text");
  const fill = bar.querySelector<HTMLElement>(".upload-bar-fill");
  const percent = uploadStatusPercent(uploadStatus);

  if (label) {
    label.textContent = uploadStatusLabel(uploadStatus);
  }

  if (fill) {
    fill.classList.toggle("indeterminate", percent === null);
    fill.style.width = percent === null ? "" : `${percent.toFixed(1)}%`;
  }
}

function buildUploadBar(): HTMLElement | null {
  if (!uploadStatus) {
    return null;
  }

  const percent = uploadStatusPercent(uploadStatus);
  const fill = el("div", { class: `upload-bar-fill${percent === null ? " indeterminate" : ""}` });

  if (percent !== null) {
    fill.style.width = `${percent.toFixed(1)}%`;
  }

  return el(
    "div",
    { class: "upload-bar", role: "status", "aria-live": "polite" },
    el("div", { class: "upload-bar-text" }, uploadStatusLabel(uploadStatus)),
    el("div", { class: "upload-bar-track" }, fill)
  );
}

function stageFiles(files: Iterable<File>): string | null {
  let error: string | null = null;
  const tooLarge: string[] = [];

  for (const file of files) {
    if (file.size === 0) {
      error = `${file.name || "That file"} is empty.`;
      continue;
    }

    if (file.size > MAX_ATTACHMENT_BYTES) {
      tooLarge.push(`${file.name || "pasted image"} (${formatFileSize(file.size)})`);
      continue;
    }

    stagedAttachments.push({
      id: crypto.randomUUID(),
      file,
      thumbUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
      spoiler: false,
    });
  }

  if (tooLarge.length > 0) {
    error =
      tooLarge.length === 1
        ? `${tooLarge[0]} is too large to send — the limit is ${formatFileSize(MAX_ATTACHMENT_BYTES)} per file.`
        : `${tooLarge.length} files are too large to send — the limit is ${formatFileSize(MAX_ATTACHMENT_BYTES)} per file: ${tooLarge.join(", ")}.`;
  }

  return error;
}

function clearStagedAttachments(): void {
  for (const staged of stagedAttachments) {
    if (staged.thumbUrl) {
      URL.revokeObjectURL(staged.thumbUrl);
    }
  }

  stagedAttachments = [];
}

// ---------------------------------------------------------------------------
// Personal emote/sticker library. The collection lives on the API (persistent,
// synced across devices); the picker caches the listing and image bytes for
// the session. Sending one goes through the normal E2EE attachment path with
// a sticker flag so it renders compactly.
// ---------------------------------------------------------------------------

const MAX_EMOTE_UPLOAD_BYTES = 2 * 1024 * 1024;
let emotePickerOpen = false;
// Upload progress/errors for the picker. Kept OUTSIDE the picker's DOM:
// any re-render (a message arriving, a presence tick) rebuilds the picker,
// and a message written only into the old element silently vanished — so
// a refused upload looked like nothing happened at all.
let emotePickerNotice = "";
let emoteLibrary: EmoteSummary[] | null = null;
const emoteUrlCache = new Map<string, string>();

async function emoteObjectUrl(emote: EmoteSummary): Promise<string> {
  const cached = emoteUrlCache.get(emote.emoteId);

  if (cached) {
    return cached;
  }

  const { bytes, mimeType } = await api.downloadEmote(emote.emoteId);
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  emoteUrlCache.set(emote.emoteId, url);
  return url;
}

function defaultEmoteName(fileName: string): string {
  const base = fileName
    .replace(/\.[^.]*$/, "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim();
  return (base || "emote").slice(0, 32);
}

// Animated images must keep their original bytes — a canvas re-encode would
// freeze them on the first frame. GIFs are assumed animated; WebP declares
// animation in an ANIM chunk near the start of the file.
function isAnimatedImage(type: string, bytes: ArrayBuffer): boolean {
  if (type === "image/gif") {
    return true;
  }

  if (type !== "image/webp") {
    return false;
  }

  return String.fromCharCode(...new Uint8Array(bytes.slice(0, 64))).includes("ANIM");
}

async function prepareEmoteUpload(file: File): Promise<{ bytes: ArrayBuffer; mimeType: string }> {
  const raw = await file.arrayBuffer();

  if (isAnimatedImage(file.type, raw)) {
    if (raw.byteLength > MAX_EMOTE_UPLOAD_BYTES) {
      throw new Error(
        `too large (${formatFileSize(raw.byteLength)}). Animated emotes can't be shrunk without losing the animation — keep them under ${formatFileSize(MAX_EMOTE_UPLOAD_BYTES)}.`
      );
    }

    return { bytes: raw, mimeType: file.type };
  }

  // Stills get downscaled to sticker size, so even a full-res photo becomes
  // a few-KB emote.
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 320 / bitmap.width, 320 / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolvePromise) => canvas.toBlob(resolvePromise, "image/webp", 0.9));

  if (!blob || blob.size > MAX_EMOTE_UPLOAD_BYTES) {
    throw new Error("Couldn't shrink that image into an emote — try a simpler one.");
  }

  return { bytes: await blob.arrayBuffer(), mimeType: "image/webp" };
}

// In-app replacement for window.prompt — Electron doesn't implement it, so
// any prompt-based flow silently breaks in the desktop shell. Resolves the
// typed string on OK/Enter, null on Cancel/Escape/backdrop.
function appPrompt(message: string, defaultValue = ""): Promise<string | null> {
  return new Promise((resolvePrompt) => {
    const input = el("input", { class: "app-dlg-input", value: defaultValue }) as HTMLInputElement;
    const cancelButton = el("button", { class: "ghost" }, "Cancel");
    const okButton = el("button", {}, "OK");
    const overlay = el(
      "div",
      { class: "app-dlg-overlay" },
      el(
        "div",
        { class: "app-dlg" },
        el("div", { class: "app-dlg-msg" }, message),
        input,
        el("div", { class: "app-dlg-actions" }, cancelButton, okButton)
      )
    );

    const close = (value: string | null) => {
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolvePrompt(value);
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        close(null);
      } else if (event.key === "Enter") {
        event.stopPropagation();
        event.preventDefault();
        close(input.value);
      }
    };

    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) {
        close(null);
      }
    });
    cancelButton.addEventListener("click", () => close(null));
    okButton.addEventListener("click", () => close(input.value));
    document.addEventListener("keydown", onKey, true);
    document.body.append(overlay);
    input.focus();
    input.select();
  });
}

function openEmoteMenu(emote: EmoteSummary, x: number, y: number): void {
  closeImageMenu();
  const status = el("div", { class: "meta" });

  const item = (label: string, action: () => Promise<void> | void) => {
    const button = el("button", { class: "ghost" }, label);
    button.addEventListener("click", () => {
      void (async () => {
        try {
          await action();
          closeImageMenu();
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : "That did not work.";
        }
      })();
    });
    return button;
  };

  imageMenu = el(
    "div",
    { class: "image-menu" },
    item("Rename", async () => {
      const name = (await appPrompt("Rename emote", emote.name))?.trim();

      if (!name) {
        return;
      }

      await api.renameEmote(emote.emoteId, name);
      emoteLibrary = null;
      void renderMain();
    }),
    item("Delete", async () => {
      await api.deleteEmote(emote.emoteId);
      emoteLibrary = null;
      const url = emoteUrlCache.get(emote.emoteId);

      if (url) {
        URL.revokeObjectURL(url);
        emoteUrlCache.delete(emote.emoteId);
      }

      void renderMain();
    }),
    status
  );
  imageMenu.style.left = `${Math.min(x, window.innerWidth - 180)}px`;
  imageMenu.style.top = `${Math.min(y, window.innerHeight - 110)}px`;
  document.body.append(imageMenu);
}

function buildEmotePicker(peer: ApiUser): HTMLElement {
  const statusLine = el("div", { class: "meta emote-status" }, emotePickerNotice);
  const grid = el("div", { class: "emote-grid" });

  const addInput = el("input", {
    type: "file",
    accept: "image/png,image/jpeg,image/gif,image/webp",
    style: "display: none",
  }) as HTMLInputElement;
  const addTile = el(
    "button",
    { class: "emote-add", title: "Add an emote — png/jpg/webp are shrunk for you; gifs keep their animation" },
    "＋"
  );
  addTile.addEventListener("click", () => addInput.click());
  addInput.addEventListener("change", () => {
    const file = addInput.files?.[0];
    addInput.value = "";

    if (!file) {
      return;
    }

    emotePickerNotice = `Adding ${file.name}…`;
    statusLine.textContent = emotePickerNotice;
    void (async () => {
      try {
        const prepared = await prepareEmoteUpload(file);
        await api.uploadEmote(defaultEmoteName(file.name), prepared.mimeType, prepared.bytes);
        emoteLibrary = null;
        emotePickerNotice = "";
      } catch (error) {
        emotePickerNotice = `${file.name}: ${error instanceof Error ? error.message : "could not be added."}`;
      }

      void renderMain();
    })();
  });

  const fill = (library: EmoteSummary[]) => {
    grid.replaceChildren(
      ...library.map((emote) => {
        const img = el("img", { alt: emote.name }) as HTMLImageElement;
        void emoteObjectUrl(emote)
          .then((url) => {
            img.src = url;
          })
          .catch(() => {});
        const tile = el("button", { class: "emote-tile", title: `${emote.name} — right-click to rename or delete` }, img);
        tile.addEventListener("click", () => {
          void (async () => {
            try {
              const { bytes, mimeType } = await api.downloadEmote(emote.emoteId);
              const extension = (mimeType.split("/")[1] ?? "png").split("+")[0];
              const file = new File([bytes], `${emote.name}.${extension}`, { type: mimeType });
              emotePickerOpen = false;
              enqueueSend({ peer, kind: "file", file, spoiler: false, sticker: true });
              void renderMain();
            } catch {
              statusLine.textContent = "Could not send that emote.";
            }
          })();
        });
        tile.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          openEmoteMenu(emote, event.clientX, event.clientY);
        });
        return tile;
      }),
      addTile
    );
  };

  if (emoteLibrary) {
    fill(emoteLibrary);
  } else {
    grid.replaceChildren(addTile);
    void api
      .listEmotes()
      .then(({ emotes: library }) => {
        emoteLibrary = library;
        fill(library);
      })
      .catch(() => {
        statusLine.textContent = "Could not load your emotes.";
      });
  }

  return el(
    "div",
    { class: "emote-picker" },
    el("div", { class: "admin-title" }, "Your emotes"),
    grid,
    addInput,
    statusLine,
    el("div", { class: "meta" }, "Yours on every device · sent as encrypted stickers · animated gifs welcome")
  );
}

async function sendFileTo(
  peer: ApiUser,
  file: File,
  spoiler = false,
  sticker = false,
  album?: { id: string; index: number; count: number },
  onStage?: (stage: UploadStage, loaded: number, total: number) => void
): Promise<void> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Files are limited to ${formatFileSize(MAX_ATTACHMENT_BYTES)} for now (${file.name} is ${formatFileSize(file.size)}).`);
  }

  if (file.size === 0) {
    throw new Error(`${file.name} is empty.`);
  }

  onStage?.("encrypting", 0, file.size);
  // Photos shed EXIF/XMP/IPTC (GPS, camera serial, …) before encryption;
  // the pixels and the orientation tag are untouched. Recipients get the
  // picture, not where it was taken.
  const original = new Uint8Array(await file.arrayBuffer());
  const cleaned = stripImageMetadata(original, file.type);
  const plainBytes = cleaned.buffer.slice(cleaned.byteOffset, cleaned.byteOffset + cleaned.byteLength) as ArrayBuffer;
  const encrypted = await encryptAttachment(plainBytes);
  onStage?.("uploading", 0, encrypted.ciphertext.byteLength);
  const uploaded = await api.uploadBlob(encrypted.ciphertext, (loaded, total) => onStage?.("uploading", loaded, total));
  onStage?.("sending", 1, 1);
  const dimensions = file.type.startsWith("image/") ? await readImageDimensions(file) : null;
  const pointer: AttachmentPointer = {
    blobId: uploaded.blobId,
    key: encrypted.key,
    iv: encrypted.iv,
    hash: encrypted.hash,
    name: file.name,
    mimeType: inferMimeType(file.name, file.type),
    size: plainBytes.byteLength,
    expiresAt: uploaded.expiresAt,
    ...(dimensions ?? {}),
    ...(spoiler ? { spoiler: true } : {}),
    ...(sticker ? { sticker: true } : {}),
    ...(album ? { album } : {}),
  };

  // Cache our own plaintext locally so the preview works without a refetch.
  await cacheAttachmentBytes(pointer.blobId, plainBytes);
  const id = crypto.randomUUID();
  await sendPayloadTo(
    peer,
    { v: 1, kind: "attachment", id, attachment: pointer },
    { id, text: file.name, attachment: pointer }
  );
}

// ---------------------------------------------------------------------------
// Attachment fetch/decrypt with a local plaintext cache: once downloaded, a
// file stays available in IndexedDB even after the server-side blob expires.
// ---------------------------------------------------------------------------

async function cacheAttachmentBytes(blobId: string, bytes: ArrayBuffer): Promise<void> {
  await store?.setValue(`blobcache:${blobId}`, bytes);
}

async function getAttachmentBytes(pointer: AttachmentPointer): Promise<ArrayBuffer> {
  const cached = await store?.getValue<ArrayBuffer>(`blobcache:${pointer.blobId}`);

  if (cached) {
    return cached;
  }

  const ciphertext = await api.downloadBlob(pointer.blobId);
  const plaintextBytes = await decryptAttachment(ciphertext, pointer.key, pointer.iv, pointer.hash);
  await cacheAttachmentBytes(pointer.blobId, plaintextBytes);
  return plaintextBytes;
}

// Decrypted preview object URLs, kept for the session so re-renders can set
// an img src synchronously instead of re-reading and re-decoding — the async
// path is what caused layout (and scroll) jumps on every render.
const previewUrlCache = new Map<string, string>();

// Audio and video files play in the message. The sender's system labels
// most files (audio/mpeg, video/mp4, …); some leave the type blank, so the
// file name's extension decides then.
const MEDIA_EXTENSIONS: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

function inferMimeType(name: string, declared: string): string {
  if (declared && declared !== "application/octet-stream") {
    return declared;
  }

  const extension = name.toLowerCase().split(".").pop() ?? "";
  return MEDIA_EXTENSIONS[extension] ?? (declared || "application/octet-stream");
}

function mediaKindOf(pointer: AttachmentPointer): "audio" | "video" | null {
  const type = inferMimeType(pointer.name, pointer.mimeType);
  return type.startsWith("audio/") ? "audio" : type.startsWith("video/") ? "video" : null;
}

// Venpoint's own audio player. The browser's built-in controls collapse to
// a blank bar in a narrow message bubble and their volume pop-out misbehaves
// inside the chat, so this draws play/pause, a seek bar, the time and a
// volume slider itself. The volume is remembered for every player.
const MEDIA_VOLUME_KEY = "venpoint.media.volume";

function formatPlayTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "0:00";
  }

  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

function buildAudioPlayer(url: string): HTMLElement {
  const audio = el("audio", { preload: "metadata", src: url }) as HTMLAudioElement;
  const playButton = el("button", { class: "audio-play", type: "button", title: "Play", "aria-label": "Play" }, "▶");
  const seek = el("input", { type: "range", class: "audio-seek", min: "0", max: "1000", step: "1", value: "0", "aria-label": "Seek" }) as HTMLInputElement;
  const time = el("span", { class: "audio-time" }, "0:00 / 0:00");
  const muteButton = el("button", { class: "audio-mute", type: "button", title: "Mute", "aria-label": "Mute" }, "🔊");
  const volume = el("input", { type: "range", class: "audio-volume", min: "0", max: "100", step: "1", "aria-label": "Volume" }) as HTMLInputElement;
  const storedVolume = Number(localStorage.getItem(MEDIA_VOLUME_KEY) ?? "100");
  volume.value = String(Number.isFinite(storedVolume) ? Math.min(100, Math.max(0, storedVolume)) : 100);
  audio.volume = Number(volume.value) / 100;
  let seeking = false;

  const paint = () => {
    const playing = !audio.paused && !audio.ended;
    playButton.textContent = playing ? "⏸" : "▶";
    playButton.title = playing ? "Pause" : "Play";
    playButton.setAttribute("aria-label", playButton.title);

    if (!seeking && Number.isFinite(audio.duration) && audio.duration > 0) {
      seek.value = String(Math.round((audio.currentTime / audio.duration) * 1000));
    }

    time.textContent = `${formatPlayTime(audio.currentTime)} / ${formatPlayTime(audio.duration)}`;
    const level = audio.muted ? 0 : audio.volume;
    muteButton.textContent = level === 0 ? "🔇" : level < 0.5 ? "🔉" : "🔊";
  };

  playButton.addEventListener("click", () => {
    if (audio.paused || audio.ended) {
      void audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  });
  seek.addEventListener("input", () => {
    seeking = true;

    if (Number.isFinite(audio.duration)) {
      time.textContent = `${formatPlayTime((Number(seek.value) / 1000) * audio.duration)} / ${formatPlayTime(audio.duration)}`;
    }
  });
  seek.addEventListener("change", () => {
    if (Number.isFinite(audio.duration)) {
      audio.currentTime = (Number(seek.value) / 1000) * audio.duration;
    }

    seeking = false;
    paint();
  });
  volume.addEventListener("input", () => {
    audio.volume = Number(volume.value) / 100;
    audio.muted = audio.volume === 0;

    try {
      localStorage.setItem(MEDIA_VOLUME_KEY, volume.value);
    } catch {
      // the level still applies to this player
    }

    paint();
  });
  muteButton.addEventListener("click", () => {
    audio.muted = !audio.muted;

    if (!audio.muted && audio.volume === 0) {
      audio.volume = 0.5;
      volume.value = "50";
    }

    paint();
  });

  for (const name of ["play", "pause", "ended", "timeupdate", "loadedmetadata", "durationchange", "volumechange"]) {
    audio.addEventListener(name, paint);
  }

  paint();
  return el(
    "div",
    { class: "attachment-audio" },
    audio,
    playButton,
    seek,
    time,
    el("span", { class: "audio-volume-group" }, muteButton, volume)
  );
}

async function getPreviewUrl(pointer: AttachmentPointer): Promise<string> {
  const cached = previewUrlCache.get(pointer.blobId);

  if (cached) {
    return cached;
  }

  const bytes = await getAttachmentBytes(pointer);
  const url = URL.createObjectURL(new Blob([bytes], { type: inferMimeType(pointer.name, pointer.mimeType) }));
  previewUrlCache.set(pointer.blobId, url);
  return url;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function renderAuth(initialError = "", mode: "login" | "register" = "login"): void {
  stopSync();

  const registering = mode === "register";
  const errorLine = el("div", { class: "error" }, initialError);
  const username = el("input", { placeholder: "username", autocomplete: "username" });
  const displayName = el("input", { placeholder: "display name" });
  const inviteCodeInput = el("input", { placeholder: "invite code (if required)" });
  const password = el("input", {
    placeholder: "password",
    type: "password",
    autocomplete: registering ? "new-password" : "current-password",
  });

  const submit = async () => {
    errorLine.textContent = "";

    try {
      if (registering) {
        await api.register(username.value.trim(), displayName.value.trim(), password.value, inviteCodeInput.value.trim() || undefined);
      }

      await api.login(username.value.trim(), password.value);
      await bootstrapSession();
    } catch (error) {
      errorLine.textContent = error instanceof Error ? error.message : "Something went wrong.";
    }
  };

  const submitButton = el("button", {}, registering ? "Create account" : "Log in");
  submitButton.addEventListener("click", () => void submit());
  const switchButton = el("button", { class: "ghost" }, registering ? "Back to log in" : "Create account");
  switchButton.addEventListener("click", () => renderAuth("", registering ? "login" : "register"));

  for (const field of [username, displayName, password, inviteCodeInput]) {
    field.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        void submit();
      }
    });
  }

  app.replaceChildren(
    el(
      "div",
      { class: "auth-wrap" },
      el("h1", {}, "Venpoint"),
      el("div", { class: "sub" }, registering ? "Create your account" : "End-to-end encrypted messaging (Signal protocol)"),
      username,
      ...(registering ? [displayName] : []),
      password,
      ...(registering ? [inviteCodeInput] : []),
      errorLine,
      submitButton,
      el("div", { class: "auth-divider" }, registering ? "already have an account?" : "new here?"),
      switchButton
    )
  );
}

function updateStatusline(): void {
  const line = document.getElementById("statusline");

  if (line) {
    line.replaceChildren(
      el("span", {}, myDevice ? `device ${myDevice.deviceName} · ` : ""),
      streamLive ? el("span", { class: "ok" }, "live · ") : el("span", { class: "warn" }, "fallback delivery · "),
      lastSyncOk === null
        ? el("span", {}, "sync pending")
        : lastSyncOk
          ? el("span", { class: "ok" }, "sync ok")
          : el("span", { class: "bad" }, "sync failing (see console)")
    );
  }
}

// renderMain fully rebuilds the DOM, so transient UI state (scroll position,
// composer text, focus) is captured from the outgoing DOM and restored onto
// the new one — otherwise every inbound message would yank the user around.
let lastRenderedPeerUsername: string | null = null;

// ---------------------------------------------------------------------------
// Rendering window: an open chat draws only its latest messages, plus older
// ones as the reader scrolls up, instead of its whole history on every
// redraw. The window's first message is remembered by reference, so new
// messages arriving while someone reads further up do not shift what they
// are looking at; back at the bottom, the window trims to its usual size.
// ---------------------------------------------------------------------------
const CHAT_WINDOW = 60;
// How close to the top (px) scrolling gets before older messages load.
const CHAT_WINDOW_LOAD_AT = 600;
let chatWindow: { key: string; startRef: string } | null = null;
// After loading older messages, the reader stays where they were: the
// distance from the bottom of the list is put back.
let chatWindowAnchor: { key: string; fromBottom: number } | null = null;
// A message to scroll to once it has been drawn (a pinned row or a quote
// pointing outside the window).
let pendingReveal: string | null = null;
let renderedHistory: { key: string; entries: HistoryEntry[] } | null = null;

function flashMessage(target: HTMLElement): void {
  target.scrollIntoView({ block: "center", behavior: "smooth" });
  target.classList.add("flash");
  window.setTimeout(() => target.classList.remove("flash"), 1400);
}

// Scrolls to a message, drawing older history first when it is outside the
// window. False when this device does not have that message.
function revealMessage(id: string): boolean {
  const target = document.querySelector<HTMLElement>(`[data-mid="${CSS.escape(id)}"]`);

  if (target) {
    flashMessage(target);
    return true;
  }

  const entries = renderedHistory?.entries ?? [];
  const index = entries.findIndex((entry) => entry.id === id);

  if (!renderedHistory || index < 0) {
    return false;
  }

  chatWindow = { key: renderedHistory.key, startRef: historyRef(entries[Math.max(0, index - 10)]) };
  pendingReveal = id;
  void renderMain();
  return true;
}

// Effects animate only while on screen (with a margin): an animated filter
// costs a repaint every frame, and a long chat can hold dozens of them.
let effectObserver: IntersectionObserver | null = null;

function watchEffectVisibility(list: HTMLElement): void {
  effectObserver?.disconnect();

  if (typeof IntersectionObserver === "undefined") {
    return;
  }

  effectObserver = new IntersectionObserver(
    (records) => {
      for (const record of records) {
        record.target.classList.toggle("fx-offscreen", !record.isIntersecting);
      }
    },
    { root: list, rootMargin: "300px 0px" }
  );

  for (const node of list.querySelectorAll('[class*="fx-ava-"], [class*="fx-bub-"]')) {
    node.classList.add("fx-offscreen");
    effectObserver.observe(node);
  }
}

function captureUiState() {
  const list = document.querySelector<HTMLDivElement>(".messages");
  const composer = document.querySelector<HTMLTextAreaElement>(".composer textarea");
  const search = document.querySelector<HTMLInputElement>('input[placeholder="Add friend: exact username"]');
  const passwordInputs = [...document.querySelectorAll<HTMLInputElement>(".settings-panel input[type=\"password\"]")];

  return {
    password: passwordInputs.map((input) => ({ value: input.value, focused: document.activeElement === input })),
    scroll: list
      ? { top: list.scrollTop, atBottom: list.scrollTop + list.clientHeight >= list.scrollHeight - 80 }
      : null,
    composer: composer
      ? {
          value: composer.value,
          focused: document.activeElement === composer,
          selectionStart: composer.selectionStart,
          selectionEnd: composer.selectionEnd,
        }
      : null,
    search: search ? { value: search.value, focused: document.activeElement === search } : null,
  };
}

let renderDeferredByFullscreen = false;

document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && renderDeferredByFullscreen) {
    renderDeferredByFullscreen = false;
    void renderMain();
  }
});

async function renderMain(): Promise<void> {
  // A press in progress: rebuilding now would replace the element under
  // the cursor and swallow the click. Queued and rerun after it completes.
  if (guardRender("main", () => void renderMain())) {
    return;
  }

  // A rebuild replaces the chip a peek is anchored to; without this the
  // preview would float orphaned until the next hover.
  closeReactionPeek();

  // A fullscreened stream must not be yanked out of fullscreen by an
  // unrelated re-render (a message, a status change, a presence tick):
  // moving the fullscreen element exits fullscreen. Defer until exit.
  if (document.fullscreenElement) {
    renderDeferredByFullscreen = true;
    return;
  }

  const user = api.currentUser;

  if (!user || !myDevice) {
    return;
  }

  const uiState = captureUiState();
  // The friends list IS the contact list — server truth, so accepting a
  // request on any device updates every device. Groups interleave as virtual
  // peers under recency sorting.
  const friendPeers: ApiUser[] = friendState.friends.map((friend) => ({
    id: friend.username,
    username: friend.username,
    displayName: friend.displayName,
  }));
  const knownContacts = [...myGroups.map(groupAsPeer), ...friendPeers];
  const search = el("input", { placeholder: "Add friend: exact username" });
  const contactList = el("div", { class: "contact-list" });

  // Most recently active conversations first; never-used contacts keep their
  // original order at the bottom.
  const chatHidden = chatHiddenSet();
  const byRecency = (list: ApiUser[]): ApiUser[] =>
    withPinsFirst(
      [...list]
        .filter((contact) => !chatHidden.has(contact.username))
        .sort((a, b) => {
          const aAt = conversationMeta[a.username]?.lastActivityAt ?? "";
          const bAt = conversationMeta[b.username]?.lastActivityAt ?? "";

          if (aAt === bAt) {
            return 0;
          }

          return aAt > bAt ? -1 : 1;
        })
    );

  const renderContacts = (list: ApiUser[]) => {
    contactList.replaceChildren(
      ...byRecency(list).map((contact) => {
        const unread = conversationMeta[contact.username]?.unread ?? 0;
        const contactMuted = isConversationMuted(contact.username);
        const isGroup = isGroupKey(contact.username);
        const status = friendState.friends.find((friend) => friend.username === contact.username)?.statusText;
        const pinned = isChatPinned(contact.username);
        const item = el(
          "div",
          {
            class: `contact${activePeer?.username === contact.username ? " active" : ""}${unread > 0 ? " unread" : ""}${pinned ? " pinned" : ""}`,
          },
          el(
            "span",
            { class: "avatar-wrap" },
            avatarEl(contact.username, contact.displayName, 34, isGroup),
            !isGroup && onlineUsers.has(contact.username) ? el("span", { class: "online-dot", title: "Online" }) : ""
          ),
          el(
            "span",
            { class: "contact-text" },
            el(
              "span",
              { class: "contact-name" },
              isGroup ? contact.displayName : `${contact.displayName} (@${contact.username})`
            ),
            ...(status ? [el("span", { class: "contact-status" }, status)] : [])
          ),
          ...(pinned ? [el("span", { class: "pin-mark", title: "Pinned to top" }, "📌")] : []),
          ...(liveCallParticipants(contact.username)
            ? [el("span", { class: "call-mark", title: `In call: ${callMembersLabel(contact.username)}` }, "📞")]
            : []),
          ...(contactMuted ? [el("span", { class: "muted-mark", title: "Muted" }, "🔕")] : []),
          // A muted conversation still counts unread — muting silences the
          // buzz, not the message — but the badge is dimmed to match.
          ...(unread > 0
            ? [el("span", { class: `unread-badge${contactMuted ? " dim" : ""}` }, unread > 99 ? "99+" : String(unread))]
            : [])
        );
        paintNameplate(item, contact.username);

        item.addEventListener("click", () => {
          // Picking a result finishes the search: clear the filter so the
          // full list (groups included — search results never contain them)
          // is back on the next render instead of staying filtered forever.
          search.value = "";
          openConversation(contact.username);
        });
        item.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          openConversationMenu(contact, event.clientX, event.clientY);
        });
        return item;
      })
    );
  };

  // Search results are people, not conversations: an existing friend opens
  // their chat, anyone else gets an "Add friend" action — messaging without
  // an accepted request is refused by the server anyway.
  const renderSearchResults = (results: ApiUser[]) => {
    contactList.replaceChildren(
      ...results.map((person) => {
        const isFriend = friendState.friends.some((friend) => friend.username === person.username);
        const isRequested = friendState.outgoing.some((entry) => entry.username === person.username);
        const hasInvited = friendState.incoming.some((entry) => entry.username === person.username);
        const row = el(
          "div",
          { class: "contact" },
          avatarEl(person.username, person.displayName, 34),
          el("span", { class: "contact-name" }, `${person.displayName} (@${person.username})`)
        );

        if (isFriend) {
          row.addEventListener("click", () => {
            search.value = "";
            openConversation(person.username);
          });
        } else if (isRequested) {
          row.append(el("span", { class: "meta" }, "requested"));
        } else {
          const addButton = el("button", { class: "ghost" }, hasInvited ? "Accept" : "Add friend");
          addButton.addEventListener("click", () => {
            addButton.disabled = true;
            void (hasInvited ? api.acceptFriendRequest(person.username) : api.sendFriendRequest(person.username))
              .then(async () => {
                search.value = "";
                await refreshFriends();
                await renderMain();
              })
              .catch((error) => {
                addButton.disabled = false;
                console.error("Friend request failed:", error);
              });
          });
          row.append(addButton);
        }

        return row;
      }),
      ...(results.length === 0 ? [el("div", { class: "meta empty-note" }, "No user with that exact name.")] : [])
    );
  };

  renderContacts(knownContacts);
  contacts = knownContacts;
  conversationContacts = knownContacts;

  // Pending requests render as an inbox pinned above the conversations.
  const requestsPanel = el("div", { class: "requests-panel" });

  if (friendState.incoming.length > 0 || friendState.outgoing.length > 0) {
    const rows: HTMLElement[] = [el("div", { class: "admin-title" }, "Friend requests")];

    for (const entry of friendState.incoming) {
      const acceptButton = el("button", {}, "Accept");
      const declineButton = el("button", { class: "ghost" }, "Decline");
      acceptButton.addEventListener("click", () => {
        void api
          .acceptFriendRequest(entry.username)
          .then(() => refreshFriends())
          .then(() => renderMain())
          .catch((error) => console.error("Accept failed:", error));
      });
      declineButton.addEventListener("click", () => {
        void api
          .removeFriend(entry.username)
          .then(() => refreshFriends())
          .then(() => renderMain())
          .catch((error) => console.error("Decline failed:", error));
      });
      rows.push(
        el(
          "div",
          { class: "request-row" },
          avatarEl(entry.username, entry.displayName, 22),
          el("span", { class: "contact-name" }, `${entry.displayName} (@${entry.username})`),
          el("span", { class: "request-actions" }, acceptButton, declineButton)
        )
      );
    }

    for (const entry of friendState.outgoing) {
      const cancelButton = el("button", { class: "ghost" }, "Cancel");
      cancelButton.addEventListener("click", () => {
        void api
          .removeFriend(entry.username)
          .then(() => refreshFriends())
          .then(() => renderMain())
          .catch((error) => console.error("Cancel failed:", error));
      });
      rows.push(
        el(
          "div",
          { class: "request-row" },
          el("span", { class: "contact-name meta" }, `sent to @${entry.username}`),
          cancelButton
        )
      );
    }

    requestsPanel.append(...rows);
  }

  let searchDebounce: number | undefined;
  search.addEventListener("input", () => {
    window.clearTimeout(searchDebounce);
    searchDebounce = window.setTimeout(async () => {
      const query = search.value.trim();

      if (!query) {
        renderContacts(knownContacts);
        return;
      }

      try {
        const result = await api.searchUsers(query);
        contacts = result.users;
        renderSearchResults(result.users);
      } catch {
        // Keep the current list on transient search failures.
      }
    }, 250);
  });

  const logoutButton = el("button", { class: "ghost" }, "Log out");
  logoutButton.addEventListener("click", () => {
    void (async () => {
      // Best-effort: a stale subscription would keep waking a browser whose
      // owner has signed out.
      try {
        if (myDevice) {
          await api.deletePushSubscription(myDevice.id);
        }

        const subscription = await swRegistration?.pushManager.getSubscription();
        await subscription?.unsubscribe();
      } catch {
        // Signing out must never be blocked by push cleanup.
      }

      stopSync();
      api.logout();
      renderAuth();
    })();
  });

  const meRow = el("div", { class: "me" }, el("span", {}, user.displayName, el("small", {}, `@${user.username}`)), logoutButton);
  paintNameplate(meRow, user.username);
  const headerChildren: Array<Node> = [
    meRow,
    search,
  ];

  if (notificationsAvailable() && Notification.permission === "default") {
    const enableNotifications = el("button", { class: "ghost" }, "🔔 Enable notifications");
    enableNotifications.addEventListener("click", () => {
      void Notification.requestPermission().then(async () => {
        await ensurePushSubscription();
        await renderMain();
      });
    });
    headerChildren.push(enableNotifications);
  }

  const groupButton = el("button", { class: "ghost" }, showGroupPanel ? "Close group" : "👥 New group");
  groupButton.addEventListener("click", () => {
    showGroupPanel = !showGroupPanel;
    void renderMain();
  });
  headerChildren.push(groupButton);

  // Classic shell only: the rail shell reaches games via the Home
  // dashboard's edge tab, which classic doesn't have.
  if (appearance().shell === "classic") {
    const gamesButton = el("button", { class: "ghost games-open" }, showGamesMenu ? "Close games" : "🎮 Games");
    gamesButton.addEventListener("click", () => {
      showGamesMenu = !showGamesMenu;
      void renderMain();
    });
    headerChildren.push(gamesButton);
  }

  if (isAdminUser) {
    const adminButton = el("button", { class: "ghost" }, showAdminPanel ? "Close admin" : "🛡 Admin");
    adminButton.addEventListener("click", () => {
      showAdminPanel = !showAdminPanel;
      void renderMain();
    });
    headerChildren.push(adminButton);
  }

  const groupPanel = el("div", { class: "admin-panel group-panel" });

  if (showGroupPanel) {
    const nameInput = el("input", { placeholder: "group name" });
    const groupStatus = el("div", { class: "meta group-status" });

    if (friendState.friends.length === 0) {
      groupPanel.append(
        el("div", { class: "admin-title" }, "New group"),
        el("div", { class: "meta" }, "Groups are created from your friends list — add some friends first.")
      );
    } else {
      // Members are picked from friends, not typed: the server would reject
      // non-friends anyway, so the picker only offers what can succeed.
      const memberBoxes = friendState.friends.map((friend) => {
        const checkbox = el("input", { type: "checkbox", value: friend.username }) as HTMLInputElement;
        return {
          checkbox,
          row: el("label", { class: "member-pick" }, checkbox, `${friend.displayName} (@${friend.username})`),
        };
      });

      const createButton = el("button", {}, "Create group");
      createButton.addEventListener("click", () => {
        const members = memberBoxes.filter((entry) => entry.checkbox.checked).map((entry) => entry.checkbox.value);

        if (members.length === 0) {
          groupStatus.textContent = "Pick at least one friend.";
          return;
        }

        createButton.disabled = true;
        void api
          .createGroup(nameInput.value.trim(), members)
          .then(async ({ group }) => {
            showGroupPanel = false;
            await refreshGroups();
            openConversation(groupKeyFor(group.id));
          })
          .catch((error) => {
            createButton.disabled = false;
            groupStatus.textContent = error instanceof Error ? error.message : "Could not create the group.";
          });
      });

      groupPanel.append(
        el("div", { class: "admin-title" }, "New group"),
        nameInput,
        el("div", { class: "member-picker" }, ...memberBoxes.map((entry) => entry.row)),
        createButton,
        groupStatus
      );
    }
  }

  // Settings live in a real window over the app (the old in-sidebar panel
  // jumbled everything into a 260px column). Backdrop click and ✕ close it.
  const settingsPanel = el("div", { class: "settings-panel" });
  const settingsOverlay = el("div", { class: "settings-overlay" });

  if (showSettings) {
    const closeSettings = () => {
      showSettings = false;
      void renderMain();
    };
    const closeButton = el("button", { class: "ghost settings-close", title: "Close settings" }, "✕");
    closeButton.addEventListener("click", closeSettings);
    settingsOverlay.addEventListener("click", (event) => {
      if (event.target === settingsOverlay) {
        closeSettings();
      }
    });
    // Tab nav fills in after the section content is built below.
    const settingsTabs = el("div", { class: "settings-tabs" });
    settingsOverlay.append(
      el(
        "div",
        { class: "settings-modal" },
        el("div", { class: "settings-modal-header" }, el("h2", {}, "Settings"), closeButton),
        el("div", { class: "settings-body" }, settingsTabs, settingsPanel)
      )
    );

    // --- Storage ------------------------------------------------------------
    const storageLine = el("div", { class: "meta" }, "Loading…");
    const storageBar = el("div", { class: "storage-bar" }, el("div", { class: "storage-bar-fill" }));

    void api
      .getStorageUsage()
      .then(({ usedBytes, quotaBytes, maxFileBytes }) => {
        const fill = storageBar.querySelector<HTMLElement>(".storage-bar-fill");

        if (fill) {
          fill.style.width = `${Math.min(100, Math.round((usedBytes / quotaBytes) * 100))}%`;
        }

        storageLine.textContent = `${formatFileSize(usedBytes)} of ${formatFileSize(quotaBytes)} used · files up to ${formatFileSize(maxFileBytes)} · attachments expire after 14 days`;
      })
      .catch((error) => {
        storageLine.textContent = `Could not load storage usage${error instanceof Error && error.message ? `: ${error.message}` : "."}`;
      });

    // --- Appearance ---------------------------------------------------------
    const appearanceNow = appearance();
    const themeSelect = document.createElement("select");

    for (const [value, label] of [
      ["classic", "Classic (dark)"],
      ["wine", "Venpoint wine"],
    ] as const) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = appearanceNow.theme === value;
      themeSelect.append(option);
    }

    themeSelect.addEventListener("change", () => {
      rememberAppearance({ theme: themeSelect.value as Appearance["theme"] });
      void renderMain();
    });

    const shellSelect = document.createElement("select");

    for (const [value, label] of [
      ["classic", "Classic list"],
      ["rail", "Top bar + rail (new)"],
    ] as const) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = appearanceNow.shell === value;
      shellSelect.append(option);
    }

    shellSelect.addEventListener("change", () => {
      rememberAppearance({ shell: shellSelect.value as Appearance["shell"] });
      void renderMain();
    });

    const appearanceRow = el(
      "div",
      { class: "appearance-row" },
      el("label", { class: "call-device" }, el("span", { class: "meta" }, "Theme"), themeSelect),
      el("label", { class: "call-device" }, el("span", { class: "meta" }, "Layout"), shellSelect),
      el("div", { class: "meta" }, "Per-device. Layout applies on screens wider than a phone.")
    );

    // Theme editor: per-token color pickers over the chosen theme. Edits
    // preview live (inline styles beat the theme block) and persist on
    // release; reset drops all overrides back to the theme.
    const themeEditor = el("div", { class: "theme-editor" });
    const buildThemeEditor = () => {
      const current = appearance();
      themeEditor.replaceChildren(
        ...CUSTOM_TOKENS.map(([token, label]) => {
          const effective =
            current.custom[token] ?? getComputedStyle(document.body).getPropertyValue(token).trim();
          const picker = el("input", { type: "color", value: effective }) as HTMLInputElement;
          picker.addEventListener("input", () => {
            applyCustomColors({ ...appearance().custom, [token]: picker.value });
          });
          picker.addEventListener("change", () => {
            rememberAppearance({ custom: { ...appearance().custom, [token]: picker.value } });
          });
          return el(
            "label",
            { class: `theme-color${current.custom[token] ? " customized" : ""}` },
            picker,
            el("span", {}, label)
          );
        })
      );
    };
    buildThemeEditor();

    const resetColors = el("button", { class: "ghost" }, "Reset colors to default");
    resetColors.addEventListener("click", () => {
      rememberAppearance({ custom: {} });
      buildThemeEditor();
    });

    // --- Audio & calls ------------------------------------------------------
    const audioSection = el("div", { class: "settings-audio" }, el("div", { class: "meta" }, "Loading audio devices…"));

    void buildAudioSettings()
      .then((controls) => audioSection.replaceChildren(controls))
      .catch(() => {
        audioSection.replaceChildren(el("div", { class: "meta" }, "Audio devices unavailable (microphone permission needed)."));
      });
    // --- Devices ------------------------------------------------------------
    const deviceList = el("div", { class: "device-list" }, el("div", { class: "meta" }, "Loading devices…"));

    void api
      .listMyDevices()
      .then(({ devices }) => {
        deviceList.replaceChildren(
          ...devices.map((device) => {
            const isThisDevice = device.id === myDevice?.id;
            const nameInput = el("input", { class: "device-name", value: device.deviceName });
            nameInput.value = device.deviceName;

            const status = el("div", { class: "meta" });
            const row = el("div", { class: "device-row" }, nameInput);

            // Renaming commits on blur or Enter, so there is no save button
            // competing for space in a narrow sidebar.
            const commitRename = () => {
              const next = nameInput.value.trim();

              if (!next || next === device.deviceName) {
                nameInput.value = device.deviceName;
                return;
              }

              void api
                .renameDevice(device.id, next)
                .then((result) => {
                  device.deviceName = result.device.deviceName;
                  status.textContent = "Renamed.";

                  if (isThisDevice && myDevice) {
                    myDevice.deviceName = result.device.deviceName;
                    updateStatusline();
                  }
                })
                .catch((error) => {
                  nameInput.value = device.deviceName;
                  status.textContent = error instanceof Error ? error.message : "Rename failed.";
                });
            };

            nameInput.addEventListener("blur", commitRename);
            nameInput.addEventListener("keydown", (event) => {
              if (event.key === "Enter") {
                nameInput.blur();
              }
            });

            if (isThisDevice) {
              // Removing the device you are using would just log you out
              // confusingly — "Log out" already does that, clearly.
              row.append(el("span", { class: "device-tag" }, "this device"));
            } else {
              const removeButton = el("button", { class: "ghost" }, "Remove");
              removeButton.addEventListener("click", () => {
                removeButton.disabled = true;
                void api
                  .removeDevice(device.id)
                  .then(() => renderMain())
                  .catch((error) => {
                    removeButton.disabled = false;
                    status.textContent = error instanceof Error ? error.message : "Remove failed.";
                  });
              });
              row.append(removeButton);
            }

            return el(
              "div",
              { class: "device-entry" },
              row,
              el(
                "div",
                { class: "meta" },
                `last used ${new Date(device.lastSeenAt).toLocaleString()}${device.hasBundle ? "" : " · no keys published"}`
              ),
              status
            );
          }),
          el("div", { class: "meta" }, `${devices.length} of ${MAX_DEVICES} devices in use.`)
        );
      })
      .catch(() => {
        deviceList.replaceChildren(el("div", { class: "meta bad" }, "Could not load devices."));
      });

    // --- Password -----------------------------------------------------------
    const currentInput = el("input", { type: "password", placeholder: "current password" });
    const newInput = el("input", { type: "password", placeholder: "new password (min 8 chars)" });
    const passwordStatus = el("div", { class: "meta password-status" });
    const saveButton = el("button", {}, "Update password");

    saveButton.addEventListener("click", () => {
      void (async () => {
        try {
          await api.changePassword(currentInput.value, newInput.value);
          currentInput.value = "";
          newInput.value = "";
          passwordStatus.textContent = "Password updated.";
        } catch (error) {
          passwordStatus.textContent = error instanceof Error ? error.message : "Password change failed.";
        }
      })();
    });

    // --- Do not disturb -----------------------------------------------------
    const dndActive = Boolean(muteState.dndUntil && muteState.dndUntil > new Date().toISOString());
    const dndStatus = el(
      "div",
      { class: "meta" },
      dndActive
        ? muteState.dndUntil!.startsWith("9999")
          ? "All notifications are off until you turn them back on."
          : `All notifications are off until ${new Date(muteState.dndUntil!).toLocaleString()}.`
        : "Notifications are on."
    );

    const dndButtons = el("div", { class: "dnd-buttons" });
    const applyDnd = (action: Promise<MuteState>) => {
      void action
        .then((state) => {
          muteState = state;
          return renderMain();
        })
        .catch((error) => {
          dndStatus.textContent = error instanceof Error ? error.message : "Could not update do not disturb.";
        });
    };

    if (dndActive) {
      const resume = el("button", {}, "Turn notifications back on");
      resume.addEventListener("click", () => applyDnd(api.clearDnd()));
      dndButtons.append(resume);
    } else {
      for (const [label, hours] of [
        ["1 hour", 1],
        ["8 hours", 8],
      ] as Array<[string, number]>) {
        const button = el("button", { class: "ghost" }, label);
        button.addEventListener("click", () =>
          applyDnd(api.setDnd(new Date(Date.now() + hours * 60 * 60 * 1000).toISOString()))
        );
        dndButtons.append(button);
      }

      const untilOff = el("button", { class: "ghost" }, "Until I turn it back on");
      untilOff.addEventListener("click", () => applyDnd(api.setDnd()));
      dndButtons.append(untilOff);
    }

    // Desktop app only: ask the server whether a newer installer exists.
    const desktopInfo = desktopUpdateBridge();
    const updateBox = desktopInfo ? desktopUpdateBox() : null;

    // Desktop app (builds with a tray): what closing the window does.
    const trayBridge = desktopTray();
    const trayToggle = el("input", { type: "checkbox", class: "close-to-tray" }) as HTMLInputElement;
    const trayNote = el("div", { class: "meta tray-note" });
    const trayRow = trayBridge?.trayStatus
      ? el("div", {}, el("label", { class: "member-pick" }, trayToggle, "Closing the window keeps Venpoint running in the tray"), trayNote)
      : null;

    if (trayBridge?.trayStatus) {
      const describe = (on: boolean, likelyVisible: boolean) => {
        trayNote.textContent = on
          ? `Messages, popups and calls keep working while the window is closed. Quit from the tray icon's menu.${
              likelyVisible ? "" : " Your desktop may not show tray icons; opening Venpoint again brings the window back."
            }`
          : "Closing the window quits Venpoint.";
      };
      void trayBridge.trayStatus().then(({ closeToTray, trayLikelyVisible }) => {
        trayToggle.checked = closeToTray;
        describe(closeToTray, trayLikelyVisible);
        trayToggle.addEventListener("change", () => {
          void trayBridge.setCloseToTray?.(trayToggle.checked).then(({ closeToTray: now }) => describe(now, trayLikelyVisible));
        });
      });
    }

    // Notification style + sound.
    const styleRadio = (value: "app" | "system", label: string) => {
      const input = el("input", { type: "radio", name: "notify-style", value, class: `notify-style-${value}` }) as HTMLInputElement;
      input.checked = notifyStyle() === value;
      input.addEventListener("change", () => {
        if (input.checked) {
          localStorage.setItem(NOTIFY_STYLE_KEY, value);
        }
      });
      return el("label", { class: "member-pick" }, input, label);
    };
    const notifyStyleRow = el(
      "div",
      { class: "notify-style" },
      styleRadio("app", "Venpoint popups (recommended)"),
      styleRadio("system", "System notifications")
    );
    const volumeSlider = el("input", { type: "range", min: "0", max: "100", step: "5", class: "notify-volume" }) as HTMLInputElement;
    volumeSlider.value = String(notifyVolume());
    const volumeLabel = el("span", { class: "meta notify-volume-label" }, volumeSlider.value === "0" ? "Off" : `${volumeSlider.value}%`);
    volumeSlider.addEventListener("input", () => {
      localStorage.setItem(NOTIFY_VOLUME_KEY, volumeSlider.value);
      volumeLabel.textContent = volumeSlider.value === "0" ? "Off" : `${volumeSlider.value}%`;
    });
    volumeSlider.addEventListener("change", () => playNotifySound(true));
    // Which sound: a built-in, or your own file (kept on this device only).
    const soundSelect = el("select", { class: "notify-sound" }) as HTMLSelectElement;
    const customOption = el("option", { value: "custom" }, "Custom file…") as HTMLOptionElement;
    soundSelect.append(
      ...Object.entries(NOTIFY_SOUNDS).map(([id, sound]) => el("option", { value: id }, sound.label)),
      customOption
    );
    soundSelect.value = notifySoundChoice();
    const soundFile = el("input", { type: "file", accept: "audio/*", style: "display: none", class: "notify-sound-file" }) as HTMLInputElement;
    const soundStatus = el("span", { class: "meta notify-sound-status" });
    const chooseSoundButton = el("button", { class: "ghost notify-sound-choose" }, "Choose file");
    const describeCustom = () => {
      void store?.getValue<{ name: string }>(NOTIFY_CUSTOM_STORE_KEY).then((stored) => {
        customOption.textContent = stored ? `Custom: ${stored.name}` : "Custom file…";

        if (soundSelect.value === "custom") {
          soundStatus.textContent = stored ? "" : "Pick a sound file (MP3, WAV, OGG — up to 1 MB, first 5 seconds play).";
        }
      });
    };
    describeCustom();
    chooseSoundButton.addEventListener("click", () => soundFile.click());
    soundSelect.addEventListener("change", () => {
      soundStatus.textContent = "";

      if (soundSelect.value === "custom" && !customNotifyBuffer) {
        // Nothing uploaded yet: ask for the file; the choice is saved once
        // it loads.
        describeCustom();
        soundFile.click();
        return;
      }

      localStorage.setItem(NOTIFY_SOUND_KEY, soundSelect.value);
      playNotifySound(true);
    });
    soundFile.addEventListener("change", () => {
      const file = soundFile.files?.[0];
      soundFile.value = "";

      if (!file) {
        soundSelect.value = notifySoundChoice();
        return;
      }

      void saveCustomNotifySound(file).then(
        () => {
          soundSelect.value = "custom";
          soundStatus.textContent = "";
          describeCustom();
          playNotifySound(true);
        },
        (error: unknown) => {
          soundSelect.value = notifySoundChoice();
          soundStatus.textContent = error instanceof Error ? error.message : "Could not use that file.";
        }
      );
    });

    const testNotifyButton = el("button", { class: "ghost notify-test" }, "Test");
    testNotifyButton.addEventListener("click", () => {
      playNotifySound(true);
      const bridge = desktopNotifyBridge();

      if (notifyStyle() === "app" && bridge?.showToast) {
        bridge.showToast({ key: api.currentUser?.username ?? "", title: "Venpoint", body: "This is what a notification looks like." });
      } else if (notifyStyle() === "app") {
        showInAppToast(api.currentUser?.username ?? "", "Venpoint", "This is what a notification looks like.");
      } else if (notificationsAvailable() && Notification.permission === "granted") {
        try {
          new Notification("Venpoint", { body: "This is what a notification looks like.", icon: "/icons/icon-192.png" });
        } catch {
          // phones only allow notifications through the service worker
          void swRegistration?.showNotification("Venpoint", { body: "This is what a notification looks like.", icon: "/icons/icon-192.png" });
        }
      }
    });

    // --- Profile effects ----------------------------------------------------
    const effectSelect = (className: string, options: Record<string, string>, current: string | null) => {
      const select = el(
        "select",
        { class: className },
        el("option", { value: "" }, "None"),
        ...Object.entries(options).map(([id, label]) => el("option", { value: id }, label))
      ) as HTMLSelectElement;
      select.value = current ?? "";
      return select;
    };
    const avatarEffectSelect = effectSelect("effect-avatar", AVATAR_EFFECTS, myEffects.avatar);
    const bubbleEffectSelect = effectSelect("effect-bubble", BUBBLE_EFFECTS, myEffects.bubble);
    const effectStatus = el("div", { class: "meta effect-status" });
    const effectPreviewAvatar = el("span", { class: "avatar", style: "width:44px;height:44px;font-size:20px;background:hsl(230 45% 38%)" });
    const effectPreviewBubble = el(
      "div",
      { class: "msg mine effect-preview-bubble" },
      el("div", { class: "meta" }, "you · now"),
      el("div", { class: "msg-text" }, "This is how your messages look.")
    );
    const refreshEffectPreview = () => {
      const meName = api.currentUser?.displayName ?? "?";
      effectPreviewAvatar.textContent = (meName.trim()[0] ?? "?").toUpperCase();
      void avatarUrlFor(api.currentUser?.username ?? "").then((url) => {
        if (url) {
          effectPreviewAvatar.replaceChildren(el("img", { src: url, alt: "" }));
        }
      });
      setEffectClass(effectPreviewAvatar, "fx-ava", avatarEffectSelect.value || null, myAccent);
      setEffectClass(effectPreviewBubble, "fx-bub", bubbleEffectSelect.value || null, myAccent);
    };
    // Set once the user picks something, so a slower profile load cannot
    // put the old values back over their choice.
    let effectsTouched = false;
    const saveEffects = () => {
      effectsTouched = true;
      refreshEffectPreview();
      void api
        .setEffects(avatarEffectSelect.value || null, bubbleEffectSelect.value || null)
        .then(({ avatarEffect, bubbleEffect }) => {
          myEffects = { avatar: avatarEffect, bubble: bubbleEffect };
          effectStatus.textContent = "Effects saved.";
        })
        .catch((error) => {
          effectStatus.textContent = error instanceof Error ? error.message : "Could not save the effects.";
        });
    };
    avatarEffectSelect.addEventListener("change", saveEffects);
    bubbleEffectSelect.addEventListener("change", saveEffects);
    refreshEffectPreview();

    const effectsToggle = el("input", { type: "checkbox", class: "effects-toggle" }) as HTMLInputElement;
    effectsToggle.checked = effectsEnabled();
    effectsToggle.addEventListener("change", () => {
      if (effectsToggle.checked) {
        localStorage.removeItem(EFFECTS_OFF_KEY);
      } else {
        localStorage.setItem(EFFECTS_OFF_KEY, "1");
      }
    });

    const typingToggle = el("input", { type: "checkbox", class: "typing-toggle" }) as HTMLInputElement;
    typingToggle.checked = typingIndicatorEnabled();
    typingToggle.addEventListener("change", () => {
      if (typingToggle.checked) {
        localStorage.removeItem(TYPING_OFF_KEY);
      } else {
        localStorage.setItem(TYPING_OFF_KEY, "1");
      }
    });

    const previewToggle = el("input", { type: "checkbox" }) as HTMLInputElement;
    previewToggle.checked = notificationPreviewsEnabled();
    previewToggle.addEventListener("change", () => {
      if (previewToggle.checked) {
        localStorage.setItem(NOTIFICATION_PREVIEWS_KEY, "on");
      } else {
        localStorage.removeItem(NOTIFICATION_PREVIEWS_KEY);
      }
    });

    // --- Profile ------------------------------------------------------------
    const me = api.currentUser;
    const profileStatus = el("div", { class: "meta profile-status" }, profileNotice);

    // Appear offline is server truth (it applies across all your devices),
    // so the checkbox fills from getMyProfile below and saves on change.
    const appearOfflineToggle = el("input", { type: "checkbox", class: "appear-offline-toggle" }) as HTMLInputElement;
    appearOfflineToggle.addEventListener("change", () => {
      const enabled = appearOfflineToggle.checked;
      myAppearOffline = enabled;
      api.setAppearOffline(enabled).catch((error) => {
        appearOfflineToggle.checked = !enabled;
        myAppearOffline = !enabled;
        profileStatus.textContent = error instanceof Error ? error.message : "Could not change presence.";
      });
    });
    profileNotice = "";
    const statusInput = el("input", { placeholder: "status (what you're up to)", maxlength: "100" });
    void store?.getValue<string>("myStatusText").then((cached) => {
      if (cached && !statusInput.value) {
        statusInput.value = cached;
      }
    });

    const commitStatus = () => {
      const next = statusInput.value.trim();
      void api
        .setStatus(next)
        .then(async () => {
          await store?.setValue("myStatusText", next);
          profileStatus.textContent = next ? "Status updated." : "Status cleared.";
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not update status.";
        });
    };
    statusInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        statusInput.blur();
      }
    });
    statusInput.addEventListener("blur", commitStatus);

    const avatarPreview = me ? avatarEl(me.username, me.displayName, 72) : el("span", {});
    // Saves where a profile image sits in its frame (dragged in a preview).
    const savePosition = (kind: ImageKind, position: [number, number] | null) => {
      void api
        .setImagePosition(kind, position)
        .then(({ imagePositions }) => {
          myImagePositions = imagePositions;
          profileStatus.textContent = position ? "Position saved." : "Centred.";
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not save the position.";
        });
    };

    if (me) {
      enableReposition(
        avatarPreview,
        "object",
        () => imagePositionOf(me.username, "avatar"),
        ([x, y]) => {
          const img = avatarPreview.querySelector("img");

          if (img) {
            img.style.objectPosition = `${x}% ${y}%`;
          }
        },
        (position) => savePosition("avatar", position)
      );
    }

    const avatarInput = el("input", { type: "file", accept: "image/*", hidden: "true" }) as HTMLInputElement;
    const uploadButton = el("button", { class: "ghost" }, "Change avatar");
    uploadButton.addEventListener("click", () => avatarInput.click());
    avatarInput.addEventListener("change", () => {
      const file = avatarInput.files?.[0];
      avatarInput.value = "";

      if (!file || !me) {
        return;
      }

      void (async () => {
        try {
          const resized = await prepareProfileImage(file, resizeAvatar, 256 * 1024, "avatar");
          await api.uploadAvatar(resized);
          delete myImagePositions.avatar;
          invalidateAvatar(me.username);
          profileNotice = "Avatar updated.";
          await renderMain();
        } catch (error) {
          profileStatus.textContent = error instanceof Error ? error.message : "Avatar upload failed.";
        }
      })();
    });

    const removeAvatarButton = el("button", { class: "ghost" }, "Remove");
    removeAvatarButton.addEventListener("click", () => {
      void api
        .deleteAvatar()
        .then(async () => {
          if (me) {
            invalidateAvatar(me.username);
          }

          profileNotice = "Avatar removed.";
          await renderMain();
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not remove avatar.";
        });
    });

    // --- Bio + banner (the profile-card fields) -----------------------------
    const bioInput = el("textarea", {
      class: "bio-input",
      maxlength: "400",
      rows: "4",
      placeholder: "bio — a few lines about you, shown on your profile card",
    }) as HTMLTextAreaElement;
    void store?.getValue<string>("myBio").then((cached) => {
      if (cached && !bioInput.value) {
        bioInput.value = cached;
      }
    });
    // --- Accent color -------------------------------------------------------
    const accentPicker = el("input", { type: "color", class: "accent-picker", value: myAccent ?? "#5865f2" }) as HTMLInputElement;
    accentPicker.addEventListener("change", () => {
      void api
        .setAccent(accentPicker.value)
        .then(() => {
          myAccent = accentPicker.value;
          profileStatus.textContent = "Accent saved.";
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not save the accent.";
        });
    });
    const clearAccentButton = el("button", { class: "ghost" }, "Clear accent");
    clearAccentButton.addEventListener("click", () => {
      void api
        .setAccent(null)
        .then(() => {
          myAccent = null;
          profileStatus.textContent = "Accent cleared.";
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not clear the accent.";
        });
    });

    // --- Custom info fields (label / value rows, Steam-style) ---------------
    const fieldRows = Array.from({ length: 4 }, () => ({
      label: el("input", { class: "field-label", maxlength: "24", placeholder: "label" }) as HTMLInputElement,
      value: el("input", { class: "field-value", maxlength: "80", placeholder: "value" }) as HTMLInputElement,
    }));
    const saveFieldsButton = el("button", { class: "ghost" }, "Save fields");
    saveFieldsButton.addEventListener("click", () => {
      const fields = fieldRows
        .map((row) => ({ label: row.label.value.trim(), value: row.value.value.trim() }))
        .filter((field) => field.label || field.value);
      void api
        .setProfileFields(fields)
        .then(({ fields: saved }) => {
          profileStatus.textContent = saved.length > 0 ? "Fields saved." : "Fields cleared.";
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not save the fields.";
        });
    });

    // Server truth fills anything the local cache doesn't have (fresh device).
    void api
      .getMyProfile()
      .then(({ statusText, bio, accentColor, fields, appearOffline, avatarEffect, bubbleEffect }) => {
        appearOfflineToggle.checked = Boolean(appearOffline);
        if (!effectsTouched) {
          myEffects = { avatar: avatarEffect ?? null, bubble: bubbleEffect ?? null };
          avatarEffectSelect.value = myEffects.avatar ?? "";
          bubbleEffectSelect.value = myEffects.bubble ?? "";
        }
        myAppearOffline = Boolean(appearOffline);

        if (bio && !bioInput.value) {
          bioInput.value = bio;
        }

        if (statusText && !statusInput.value) {
          statusInput.value = statusText;
        }

        myAccent = accentColor;

        if (accentColor) {
          accentPicker.value = accentColor;
        }

        refreshEffectPreview();

        fields.forEach((field, index) => {
          const row = fieldRows[index];

          if (row && !row.label.value && !row.value.value) {
            row.label.value = field.label;
            row.value.value = field.value;
          }
        });
      })
      .catch(() => {});

    bioInput.addEventListener("blur", () => {
      const next = bioInput.value.trim();
      void api
        .setBio(next)
        .then(async () => {
          await store?.setValue("myBio", next);
          profileStatus.textContent = next ? "Bio updated." : "Bio cleared.";
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not update bio.";
        });
    });

    const bannerInput = el("input", { type: "file", accept: "image/*", hidden: "true" }) as HTMLInputElement;
    const bannerButton = el("button", { class: "ghost" }, "Change banner");
    bannerButton.addEventListener("click", () => bannerInput.click());
    bannerInput.addEventListener("change", () => {
      const file = bannerInput.files?.[0];
      bannerInput.value = "";

      if (!file || !me) {
        return;
      }

      void (async () => {
        try {
          const resized = await prepareProfileImage(file, resizeBanner, 1024 * 1024, "banner");
          await api.uploadBanner(resized);
          delete myImagePositions.banner;
          invalidateBanner(me.username);
          profileNotice = "Banner updated.";
          await renderMain();
        } catch (error) {
          profileStatus.textContent = error instanceof Error ? error.message : "Banner upload failed.";
        }
      })();
    });

    const removeBannerButton = el("button", { class: "ghost" }, "Remove banner");
    // What friends see across the top of your profile card, at its shape.
    const bannerPreview = el("div", { class: "banner-preview" }, el("span", { class: "meta" }, "Loading…"));
    removeBannerButton.hidden = true;

    if (me) {
      if (myAccent) {
        bannerPreview.style.setProperty("--pa", myAccent);
      }

      void bannerUrlFor(me.username).then((url) => {
        if (url) {
          bannerPreview.style.backgroundImage = `url("${url}")`;
          bannerPreview.style.backgroundPosition = imagePosition(me.username, "banner");
          bannerPreview.replaceChildren();
          bannerPreview.classList.add("has-banner");
          removeBannerButton.hidden = false;
          enableReposition(
            bannerPreview,
            "background",
            () => imagePositionOf(me.username, "banner"),
            ([x, y]) => {
              bannerPreview.style.backgroundPosition = `${x}% ${y}%`;
            },
            (position) => savePosition("banner", position)
          );
        } else {
          bannerPreview.replaceChildren(el("span", { class: "meta" }, "No banner — friends see a plain color strip"));
        }
      });
    }

    removeBannerButton.addEventListener("click", () => {
      void api
        .deleteBanner()
        .then(async () => {
          if (me) {
            invalidateBanner(me.username);
          }

          profileNotice = "Banner removed.";
          await renderMain();
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not remove banner.";
        });
    });

    // --- Nameplate: the picture behind your row in friends' chat lists -------
    const nameplateInput = el("input", { type: "file", accept: "image/*", hidden: "true", class: "nameplate-file" }) as HTMLInputElement;
    const nameplateButton = el("button", { class: "ghost" }, "Change nameplate");
    const removeNameplateButton = el("button", { class: "ghost remove-nameplate" }, "Remove nameplate");
    removeNameplateButton.hidden = !myNameplateVersion;
    // Drawn like a row in the chat list, so you see what friends see.
    const nameplatePreview = el(
      "div",
      { class: "contact nameplate-preview" },
      el("span", { class: "avatar-wrap" }, me ? avatarEl(me.username, me.displayName, 34) : el("span", {})),
      el(
        "span",
        { class: "contact-text" },
        el("span", { class: "contact-name" }, me ? `${me.displayName} (@${me.username})` : ""),
        el("span", { class: "contact-status" }, myNameplateVersion ? "" : "No nameplate yet")
      )
    );

    if (me) {
      paintNameplate(nameplatePreview, me.username);
      enableReposition(
        nameplatePreview,
        "background",
        () => imagePositionOf(me.username, "nameplate"),
        ([x, y]) => {
          nameplatePreview.style.backgroundPosition = `0 0, ${x}% ${y}%`;
        },
        (position) => savePosition("nameplate", position)
      );
    }

    nameplateButton.addEventListener("click", () => nameplateInput.click());
    nameplateInput.addEventListener("change", () => {
      const file = nameplateInput.files?.[0];
      nameplateInput.value = "";

      if (!file || !me) {
        return;
      }

      void (async () => {
        try {
          const resized = await prepareProfileImage(file, resizeNameplate, 512 * 1024, "nameplate");
          await api.uploadNameplate(resized);
          delete myImagePositions.nameplate;
          myNameplateVersion = String(Date.now());
          profileNotice = "Nameplate updated.";
          await renderMain();
        } catch (error) {
          profileStatus.textContent = error instanceof Error ? error.message : "Nameplate upload failed.";
        }
      })();
    });
    removeNameplateButton.addEventListener("click", () => {
      void api
        .deleteNameplate()
        .then(async () => {
          delete myImagePositions.nameplate;
          myNameplateVersion = null;
          profileNotice = "Nameplate removed.";
          await renderMain();
        })
        .catch((error) => {
          profileStatus.textContent = error instanceof Error ? error.message : "Could not remove the nameplate.";
        });
    });

    // --- Home wallpaper (Appearance tab; local-only) ------------------------
    const wallpaperStatus = el("div", { class: "meta wallpaper-status" });
    const wallpaperInput = el("input", { type: "file", accept: "image/*", hidden: "true" }) as HTMLInputElement;
    const wallpaperButton = el("button", { class: "ghost" }, "Choose wallpaper");
    wallpaperButton.addEventListener("click", () => wallpaperInput.click());
    wallpaperInput.addEventListener("change", () => {
      const file = wallpaperInput.files?.[0];
      wallpaperInput.value = "";

      if (!file) {
        return;
      }

      void (async () => {
        try {
          const dataUrl = await fileToWallpaper(file);
          localStorage.setItem(WALLPAPER_KEY, dataUrl);
          await renderMain();
        } catch {
          wallpaperStatus.textContent = "Couldn't store that image — try a smaller one.";
        }
      })();
    });

    const removeWallpaperButton = el("button", { class: "ghost" }, "Remove wallpaper");
    removeWallpaperButton.addEventListener("click", () => {
      try {
        localStorage.removeItem(WALLPAPER_KEY);
      } catch {
        // nothing stored anyway
      }

      void renderMain();
    });

    // --- Local device storage (history + attachment cache live here) -------
    const localUsageLine = el("div", { class: "meta" }, "Measuring local data…");
    void (async () => {
      try {
        const estimate = await navigator.storage?.estimate?.();
        localUsageLine.textContent = estimate?.usage
          ? `App data on this device: about ${formatFileSize(estimate.usage)} (messages, attachment cache, keys).`
          : "Local usage unavailable in this browser.";
      } catch {
        localUsageLine.textContent = "Local usage unavailable in this browser.";
      }
    })();

    const localStatus = el("div", { class: "meta local-storage-status" });
    const clearCacheButton = el("button", { class: "ghost" }, "Clear cached attachment files");
    clearCacheButton.addEventListener("click", () => {
      void (async () => {
        const keys = (await store?.listValueKeys("blobcache:")) ?? [];

        for (const key of keys) {
          await store?.deleteValue(key);
        }

        localStatus.textContent = `Cleared ${keys.length} cached file${keys.length === 1 ? "" : "s"}. Attachments still on the server re-download when viewed.`;
      })();
    });

    const navLogButton = el("button", { class: "ghost" }, "Copy navigation log");
    navLogButton.addEventListener("click", () => {
      const text = localStorage.getItem(NAV_LOG_KEY) ?? "[]";
      void navigator.clipboard.writeText(text).then(
        () => (navLogButton.textContent = "Copied navigation log"),
        () => window.prompt("Copy this:", text)
      );
    });
    const deleteAllHistoryButton = el("button", { class: "ghost" }, "Delete all message history on this device");
    deleteAllHistoryButton.addEventListener("click", () => {
      if (!window.confirm("Delete ALL message history stored on this device? Other devices keep their copies. This cannot be undone.")) {
        return;
      }

      void (async () => {
        const keys = (await store?.listValueKeys("history:")) ?? [];

        for (const key of keys) {
          await store?.deleteValue(key);
        }

        localStatus.textContent = "All local message history deleted.";
        await renderMain();
      })();
    });

    // --- Tab assembly -------------------------------------------------------
    // One pane at a time instead of one endless column. Section content was
    // all built above; each tab just mounts its slice.
    const tabs: Array<{ id: string; icon: string; label: string; content: () => Node[] }> = [
      {
        id: "appearance",
        icon: "🎨",
        label: "Appearance",
        content: () => [
          appearanceRow,
          el("div", { class: "settings-section-title" }, "Custom colors"),
          themeEditor,
          resetColors,
          el("div", { class: "meta" }, "Yours alone, on this device — picks preview live and save when you let go."),
          el("div", { class: "settings-section-title" }, "Home wallpaper"),
          el(
            "div",
            { class: "profile-row" },
            wallpaperButton,
            ...(wallpaperUrl() ? [removeWallpaperButton] : []),
            wallpaperInput
          ),
          wallpaperStatus,
          el("div", { class: "meta" }, "Shown behind your Home dashboard, on this device only — it never leaves your browser."),
        ],
      },
      {
        id: "profile",
        icon: "👤",
        label: "Profile",
        content: () => [
          el("div", { class: "settings-section-title" }, "Avatar"),
          el("div", { class: "profile-row" }, avatarPreview, uploadButton, removeAvatarButton, avatarInput),
          el("div", { class: "settings-section-title" }, "Banner"),
          bannerPreview,
          el("div", { class: "profile-row" }, bannerButton, removeBannerButton, bannerInput),
          el("div", { class: "meta" }, "A wide image across your profile card and behind your widget on friends' Home screens."),
          el("div", { class: "settings-section-title" }, "Nameplate"),
          nameplatePreview,
          el("div", { class: "profile-row" }, nameplateButton, removeNameplateButton, nameplateInput),
          el(
            "div",
            { class: "meta" },
            "A picture behind your name in friends' chat lists. Drag any of these pictures to choose which part shows; double-click to centre."
          ),
          el("div", { class: "settings-section-title" }, "Accent color"),
          el("div", { class: "profile-row" }, accentPicker, clearAccentButton),
          el("div", { class: "meta" }, "Tints your profile card and your name flag in chats."),
          el("div", { class: "settings-section-title" }, "Effects"),
          el(
            "div",
            { class: "field-row" },
            el("label", { class: "meta" }, "Profile picture"),
            avatarEffectSelect,
            el("label", { class: "meta" }, "Chat bubbles"),
            bubbleEffectSelect
          ),
          el("div", { class: "effect-preview" }, effectPreviewAvatar, effectPreviewBubble),
          effectStatus,
          el("div", { class: "meta" }, "Friends see these on your picture and your messages. They use your accent color when you have one."),
          el("label", { class: "member-pick" }, effectsToggle, "Show profile effects (this device)"),
          el("div", { class: "meta" }, "Switch off to hide everyone's effects here, yours included. Others still see yours."),
          el("div", { class: "settings-section-title" }, "Presence"),
          el("label", { class: "member-pick" }, appearOfflineToggle, "Appear offline"),
          el(
            "div",
            { class: "meta" },
            "Friends see you as offline on every device. Messages, calls, and streams still work normally."
          ),
          el("label", { class: "member-pick" }, typingToggle, "Show others when I'm typing (this device)"),
          el(
            "div",
            { class: "meta" },
            "Off: nothing is sent while you type. You still see when other people are typing."
          ),
          el("div", { class: "settings-section-title" }, "Status"),
          statusInput,
          el("div", { class: "settings-section-title" }, "Bio"),
          bioInput,
          el("div", { class: "settings-section-title" }, "Info fields"),
          ...fieldRows.map((row) => el("div", { class: "field-row" }, row.label, row.value)),
          saveFieldsButton,
          el("div", { class: "meta" }, "Up to four label / value rows on your profile — favorite deck, timezone, anything."),
          profileStatus,
        ],
      },
      {
        id: "notifications",
        icon: "🔔",
        label: "Notifications",
        content: () => [
          el("div", { class: "settings-section-title" }, "Style"),
          notifyStyleRow,
          el(
            "div",
            { class: "meta" },
            "Venpoint popups are drawn by the app itself with its own sound, so they are not hidden or muted the way system notifications are during games. A phone or a hidden browser tab still uses the system's."
          ),
          el("div", { class: "settings-section-title" }, "Sound"),
          el("div", { class: "profile-row" }, soundSelect, chooseSoundButton, soundFile),
          soundStatus,
          el("div", { class: "profile-row" }, volumeSlider, volumeLabel, testNotifyButton),
          el("label", { class: "member-pick" }, previewToggle, "Show message previews in notifications (this device)"),
          el("div", { class: "settings-section-title" }, "Do not disturb"),
          dndStatus,
          dndButtons,
        ],
      },
      {
        id: "audio",
        icon: "🎧",
        label: "Audio & calls",
        content: () => [audioSection],
      },
      {
        id: "devices",
        icon: "💻",
        label: "Devices",
        content: () => [deviceList],
      },
      {
        id: "storage",
        icon: "📦",
        label: "Storage",
        content: () => [
          el("div", { class: "settings-section-title" }, "Server media quota"),
          storageBar,
          storageLine,
          el("div", { class: "settings-section-title" }, "On this device"),
          localUsageLine,
          el("div", { class: "profile-row" }, clearCacheButton, deleteAllHistoryButton, navLogButton),
          localStatus,
          el(
            "div",
            { class: "meta" },
            "Messages live only on your devices (that's the E2EE deal), so deleting them here is per-device and permanent. To clear one conversation, right-click it in the chat list and choose Clear message history."
          ),
        ],
      },
      {
        id: "account",
        icon: "🔑",
        label: "Account",
        content: () => [
          el("div", { class: "settings-section-title" }, "Change password"),
          currentInput,
          newInput,
          saveButton,
          passwordStatus,
          ...(updateBox
            ? [el("div", { class: "settings-section-title" }, "Desktop app"), ...(trayRow ? [trayRow] : []), updateBox]
            : []),
        ],
      },
    ];

    if (!tabs.some((tab) => tab.id === settingsTab)) {
      settingsTab = "appearance";
    }

    settingsTabs.append(
      ...tabs.map((tab) => {
        const button = el(
          "button",
          { class: `settings-tab${tab.id === settingsTab ? " active" : ""}` },
          el("span", { class: "settings-tab-icon" }, tab.icon),
          tab.label
        );
        button.addEventListener("click", () => {
          settingsTab = tab.id;
          void renderMain();
        });
        return button;
      })
    );

    settingsPanel.append(...tabs.find((tab) => tab.id === settingsTab)!.content());
  }

  const adminPanel = el("div", { class: "admin-panel" });

  if (isAdminUser && showAdminPanel) {
    adminPanel.append(el("div", { class: "meta" }, "Loading users…"));

    void api
      .adminListUsers()
      .then(({ users }) => {
        adminPanel.replaceChildren(
          el("div", { class: "admin-title" }, "Users"),
          ...users.map((entry) => {
            const label = el(
              "span",
              { class: "admin-user" },
              `@${entry.username}`,
              entry.admin ? el("small", {}, " admin") : "",
              entry.banned ? el("small", { class: "bad" }, " banned") : ""
            );

            const row = el("div", { class: "admin-row" }, label);
            const entryWrap = el("div", { class: "admin-entry" }, row);

            if (!entry.admin) {
              const reset = el("button", { class: "ghost" }, "Reset PW");
              reset.addEventListener("click", () => {
                void api
                  .adminResetPassword(entry.username)
                  .then(({ tempPassword }) => {
                    // Shown once, in the panel only — hand it to the user,
                    // who should change it after logging in.
                    entryWrap.append(el("div", { class: "admin-note" }, `temp password: ${tempPassword}`));
                    reset.disabled = true;
                  })
                  .catch((error) => {
                    reset.textContent = "Failed";
                    console.error("Password reset failed:", error);
                  });
              });

              const toggle = el("button", { class: "ghost" }, entry.banned ? "Unban" : "Ban");
              toggle.addEventListener("click", () => {
                void api
                  .adminSetBan(entry.username, !entry.banned)
                  .then(() => renderMain())
                  .catch((error) => {
                    toggle.textContent = "Failed";
                    console.error("Ban toggle failed:", error);
                  });
              });
              row.append(reset, toggle);
            }

            return entryWrap;
          })
        );
      })
      .catch(() => {
        adminPanel.replaceChildren(el("div", { class: "meta bad" }, "Could not load users."));
      });
  }

  const settingsFooterButton = el("button", { class: "ghost settings-open", title: "Settings" }, "⚙ Settings");
  settingsFooterButton.addEventListener("click", () => {
    showSettings = !showSettings;
    void renderMain();
  });


  const gamesMenuPanel = el("div", { class: "admin-panel games-menu" });

  if (showGamesMenu && appearance().shell === "classic") {
    gamesMenuPanel.append(
      el("div", { class: "admin-title" }, "Games"),
      ...GAMES.map((game) => {
        const item = el(
          "button",
          { class: "ghost game-item" },
          game.name,
          el("small", {}, `${game.note} · opens in its own window`)
        );
        item.addEventListener("click", () => openGameWindow(game));
        return item;
      }),
      el("div", { class: "meta" }, "Keep Venpoint open while playing.")
    );
  }

  const sidebar = el(
    "div",
    { class: "sidebar" },
    el("header", {}, ...headerChildren),
    ...(showGamesMenu && appearance().shell === "classic" ? [gamesMenuPanel] : []),
    ...(showGroupPanel ? [groupPanel] : []),
    ...(requestsPanel.childElementCount > 0 ? [requestsPanel] : []),
    ...(isAdminUser && showAdminPanel ? [adminPanel] : []),
    contactList,
    el("div", { class: "statusline", id: "statusline" }),
    el("div", { class: "sidebar-footer" }, settingsFooterButton)
  );

  const chat = el("div", { class: "chat" });

  // The Home dashboard (rail shell only): one card per conversation with
  // recent messages, unread, presence, an in-call strip, and a quick-reply
  // that sends without leaving Home. Clicking a card opens the full chat.
  const buildHomeDashboard = (): HTMLElement => {
    const hidden = homeHiddenSet();
    const withHistory = byRecency(knownContacts)
      .filter((contact) => Boolean(conversationMeta[contact.username]?.lastActivityAt) && !hidden.has(contact.username))
      .slice(0, 12);

    // Your identity and friend presence live in the band. The status shows
    // read-only here — editing moved to Settings → Profile with the rest of
    // the profile fields.
    const me = api.currentUser;
    const statusInline = el("span", { class: "status-inline" });
    void store?.getValue<string>("myStatusText").then((cached) => {
      if (cached) {
        statusInline.textContent = `“${cached}”`;
      }
    });

    const onlineCount = friendState.friends.filter((friend) => onlineUsers.has(friend.username)).length;
    const offlineCount = friendState.friends.length - onlineCount;
    const band = el(
      "div",
      { class: "home-band" },
      el(
        "span",
        { class: "home-band-me" },
        me ? profileClickable(avatarEl(me.username, me.displayName, 38), me.username, me.displayName) : el("span", {}),
        el("b", {}, me?.displayName ?? "")
      ),
      statusInline,
      el(
        "span",
        { class: "presence-summary" },
        el("span", {}, el("span", { class: "presence-dot on" }), ` ${onlineCount} online`),
        el("span", {}, el("span", { class: "presence-dot off" }), ` ${offlineCount} offline`)
      )
    );

    const hiddenNote =
      hidden.size > 0
        ? (() => {
            const showAll = el("button", { class: "ghost" }, "Show all");
            showAll.addEventListener("click", () => {
              rememberHomeHidden(new Set());
              void renderMain();
            });
            return el(
              "div",
              { class: "home-hidden-note meta" },
              `${hidden.size} conversation${hidden.size === 1 ? "" : "s"} hidden from Home. `,
              showAll
            );
          })()
        : null;

    // The local wallpaper paints behind everything on Home, dimmed toward
    // the theme background so cards and text stay readable.
    const withWallpaper = (wrap: HTMLElement): HTMLElement => {
      const wallpaper = wallpaperUrl();

      if (wallpaper) {
        wrap.classList.add("has-wallpaper");
        wrap.style.backgroundImage =
          `linear-gradient(color-mix(in srgb, var(--bg) 72%, transparent), color-mix(in srgb, var(--bg) 72%, transparent)), url(${wallpaper})`;
      }

      return wrap;
    };

    if (withHistory.length === 0) {
      return withWallpaper(
        el(
          "div",
          { class: "home-wrap" },
          band,
          el("div", { class: "empty" }, hidden.size > 0 ? "Everything is hidden from Home." : "No conversations yet — search for a friend to start one."),
          ...(hiddenNote ? [hiddenNote] : [])
        )
      );
    }

    const formatCardTime = (iso: string): string => {
      const then = new Date(iso);
      return then.toDateString() === new Date().toDateString()
        ? then.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
        : then.toLocaleDateString([], { month: "short", day: "numeric" });
    };

    const grid = el("div", { class: "home-grid" });

    for (const contact of withHistory) {
      const key = contact.username;
      const unread = conversationMeta[key]?.unread ?? 0;
      const isGroup = isGroupKey(key);
      const lastAt = conversationMeta[key]?.lastActivityAt;

      const msgs = el("div", { class: "home-card-msgs" }, el("div", { class: "meta" }, "…"));
      void loadHistory(key)
        .then((history) => {
          const recent = history.slice(-3);

          if (recent.length === 0) {
            msgs.replaceChildren(el("div", { class: "meta" }, "No messages yet."));
            return;
          }

          msgs.replaceChildren(
            ...recent.map((entry) =>
              el(
                "div",
                { class: "home-card-msg" },
                el("b", {}, entry.direction === "out" ? "you" : (entry.sender ?? key)),
                el("span", {}, entry.attachment ? `📎 ${entry.attachment.name}` : entry.text)
              )
            )
          );
        })
        .catch(() => msgs.replaceChildren(el("div", { class: "meta" }, "History unavailable.")));

      const reply = el("input", {
        class: "home-card-reply",
        placeholder: `Reply to ${contact.displayName}…`,
      }) as HTMLInputElement;
      reply.addEventListener("click", (event) => event.stopPropagation());
      reply.addEventListener("keydown", (event) => {
        event.stopPropagation();

        if (event.key === "Enter" && reply.value.trim()) {
          enqueueSend({ peer: contact, kind: "text", text: reply.value.trim() });
          reply.value = "";
        }
      });

      const callStrip = liveCallParticipants(key)
        ? el(
            "div",
            { class: "home-card-call" },
            el("span", { class: "home-card-call-who" }, `📞 In call: ${callMembersLabel(key)}`),
            el("span", { class: "home-card-join" }, "Join →")
          )
        : null;

      const hideButton = el(
        "button",
        { class: "ghost home-card-hide", title: "Hide from Home (handy while screen sharing)", "aria-label": "Hide from Home" },
        eyeSlashIcon(15)
      );
      hideButton.addEventListener("click", (event) => {
        event.stopPropagation();
        const next = homeHiddenSet();
        next.add(key);
        rememberHomeHidden(next);
        void renderMain();
      });

      const cardAvatar = avatarEl(key, contact.displayName, 28, isGroup);

      if (!isGroup) {
        profileClickable(cardAvatar, key, contact.displayName);
      }

      const cardHead = el(
        "div",
        { class: "home-card-head" },
        el(
          "span",
          { class: "avatar-wrap" },
          cardAvatar,
          !isGroup && onlineUsers.has(key) ? el("span", { class: "online-dot", title: "Online" }) : ""
        ),
        el("span", { class: "home-card-who" }, contact.displayName),
        ...(unread > 0 ? [el("span", { class: "unread-badge" }, unread > 99 ? "99+" : String(unread))] : []),
        el("span", { class: "meta home-card-when" }, lastAt ? formatCardTime(lastAt) : ""),
        hideButton
      );

      // A friend's profile banner peeks through the card header, fading
      // under the text so names stay readable over any image.
      if (!isGroup) {
        void bannerUrlFor(key).then((url) => {
          if (url) {
            cardHead.classList.add("has-banner");
            cardHead.style.backgroundImage =
              `linear-gradient(to right, var(--panel) 30%, color-mix(in srgb, var(--panel) 55%, transparent) 60%, transparent 100%), url(${url})`;
            cardHead.style.backgroundPosition = `0 0, ${imagePosition(key, "banner")}`;
          }
        });
      }

      const card = el(
        "div",
        { class: "home-card" },
        cardHead,
        msgs,
        ...(callStrip ? [callStrip] : []),
        reply
      );
      card.addEventListener("click", () => openConversation(key));
      grid.append(card);
    }

    // Games ride a right-edge tab on Home ONLY (people who don't care never
    // see them anywhere else) — the mirror of the rail tab on the left.
    const gamesTab = el(
      "button",
      { class: "games-tab", title: showGames ? "Close games" : "Games" },
      el("span", { class: "games-tab-icon" }, "🎮"),
      ...(showGames ? ["›", "›"] : ["‹", "‹"]).map((glyph) => el("span", {}, glyph))
    );
    gamesTab.addEventListener("click", () => {
      showGames = !showGames;
      void renderMain();
    });

    const gamesPanel = showGames
      ? el(
          "div",
          { class: "games-panel" },
          el("div", { class: "admin-title" }, "Games"),
          ...GAMES.map((game) => {
            const item = el(
              "button",
              { class: "ghost game-item" },
              game.name,
              el("small", {}, `${game.note} · opens in its own window`)
            );
            item.addEventListener("click", () => openGameWindow(game));
            return item;
          }),
          el("div", { class: "meta" }, "Keep Venpoint open while playing.")
        )
      : null;

    const body = el("div", { class: "home-body" }, grid, gamesTab, ...(gamesPanel ? [gamesPanel] : []));
    return withWallpaper(el("div", { class: "home-wrap" }, band, body, ...(hiddenNote ? [hiddenNote] : [])));
  };

  if (!activePeer && appearance().shell === "rail") {
    chat.append(buildHomeDashboard());
  } else if (!activePeer) {
    chat.append(el("div", { class: "empty" }, "Search for a user to start an encrypted conversation."));
  } else {
    const activeGroup = isGroupKey(activePeer.username) ? groupForKey(activePeer.username) : null;
    const history = await loadHistory(activePeer.username);
    const chatPaper = await chatWallpaper(activePeer.username);
    // Resolve an armed divider: the Nth-from-last received message is where
    // the unread run starts.
    let dividerFresh = false;

    if (pendingDivider?.key === activePeer.username) {
      let remaining = pendingDivider.count;
      let ref: string | null = null;

      for (let position = history.length - 1; position >= 0 && remaining > 0; position -= 1) {
        if (history[position].direction === "in") {
          remaining -= 1;
          ref = historyRef(history[position]);
        }
      }

      unreadDivider = ref ? { key: activePeer.username, ref } : null;
      pendingDivider = null;
      dividerFresh = unreadDivider !== null;
    }

    let dividerElement: HTMLElement | null = null;

    const renderEntry = (entry: HistoryEntry, album?: HistoryEntry[]): HTMLElement => {
      // Author and time as separate spans: classic renders them inline as
      // before; the rail shell styles the author as a name-tag flag.
      const authorUsername = entry.direction === "out" ? api.currentUser?.username ?? "" : entry.sender ?? activePeer!.username;
      const authorFlag = el("span", { class: "msg-author" }, entry.direction === "out" ? "you" : authorUsername);
      const authorAccent = accentFor(authorUsername);

      if (authorAccent) {
        // The sender's profile accent tints their name flag.
        authorFlag.style.setProperty("--acc", authorAccent);
        authorFlag.classList.add("accented");
      }

      const bubble = el(
        "div",
        { class: `msg${entry.direction === "out" ? " mine" : ""}${entry.failed ? " failed" : ""}` },
        el(
          "div",
          { class: "meta msg-head" },
          authorFlag,
          (() => {
            const stamp = messageStamp(entry.at);
            return el("span", { class: "msg-time", title: stamp.full }, stamp.text);
          })()
        )
      );
      applyUserEffect(bubble, "fx-bub", authorUsername);

      if (entry.id) {
        bubble.dataset.mid = entry.id;
      }

      const head = bubble.querySelector(".msg-head")!;

      if (entry.pinned) {
        head.append(el("span", { class: "msg-pin", title: "Pinned in this conversation" }, "📌"));
      }

      if (entry.editedAt) {
        head.append(
          el("span", { class: "msg-edited", title: `Edited ${new Date(entry.editedAt).toLocaleString()}` }, "(edited)")
        );
      }

      // A deleted message keeps its slot as a tombstone: no text, no
      // attachment, no reactions, no menu.
      if (entry.deleted) {
        bubble.classList.add("deleted");
        bubble.append(el("span", { class: "msg-deleted" }, "🚫 message deleted"));
        return bubble;
      }

      const menuContext = {
        entry,
        peer: activePeer!,
        author: entry.direction === "out" ? "you" : authorUsername,
        ...(album && album.length > 1 ? { album } : {}),
      };

      // Replies carry their quoted context inline, so the quote renders even
      // when the original message never reached this device.
      if (entry.replyTo) {
        const quoted = entry.replyTo;
        const quoteNote = el("span", { class: "msg-quote-note" });
        const quote = el(
          "button",
          { class: "msg-quote", title: "Jump to the original message" },
          el("b", {}, quoted.sender),
          el("span", { class: "msg-quote-snippet" }, ` ${quoted.snippet}`),
          quoteNote
        );
        quote.addEventListener("click", (event) => {
          event.stopPropagation();
          if (!quoted.id || !revealMessage(quoted.id)) {
            quoteNote.textContent = " — original message isn't on this device";
            window.setTimeout(() => {
              quoteNote.textContent = "";
            }, 3000);
          }
        });
        bubble.append(quote);
      }

      // Aggregated reactions render as chips; clicking a chip toggles your
      // own reaction of that kind.
      const reactionChips = (): HTMLElement | null => {
        const reactions = entry.reactions;

        if (!reactions || Object.keys(reactions).length === 0) {
          return null;
        }

        const mine = api.currentUser?.username;
        const wrap = el("div", { class: "reaction-chips" });

        for (const [key, bucket] of Object.entries(reactions)) {
          if (bucket.users.length === 0) {
            continue;
          }

          const own = mine ? bucket.users.includes(mine) : false;
          const chip = el("button", { class: `reaction-chip${own ? " own" : ""}` });

          if (bucket.emote) {
            const img = el("img", {
              src: `data:${bucket.emote.mimeType};base64,${bucket.emote.dataB64}`,
              alt: bucket.emote.name,
            }) as HTMLImageElement;
            // Poster paints now; the full-resolution original swaps in once
            // fetched (instant when already cached).
            void reactionEmoteFullUrl(bucket.emote).then((url) => {
              if (url && img.isConnected) {
                img.src = url;
              }
            });
            chip.append(img);
          } else {
            chip.append(el("span", { class: "reaction-glyph" }, key));
          }

          chip.append(el("span", { class: "reaction-count" }, String(bucket.users.length)));
          chip.addEventListener("mouseenter", () => openReactionPeek(chip, key, bucket));
          chip.addEventListener("mouseleave", closeReactionPeek);
          chip.addEventListener("click", (event) => {
            event.stopPropagation();
            closeReactionPeek();
            void sendReaction(activePeer!, entry, bucket.emote ? { emote: bucket.emote } : { emoji: key });
          });
          wrap.append(chip);
        }

        return wrap;
      };

      if (!entry.attachment) {
        const textWrap = el("span", { class: "msg-text" });
        textWrap.append(linkifyText(entry.text, entry.id ?? `at:${entry.at}`));
        bubble.append(textWrap);
        const chips = reactionChips();

        if (chips) {
          bubble.append(chips);
        }

        bubble.addEventListener("contextmenu", (event) => {
          const selection = window.getSelection();

          // Right-clicking a live selection keeps the browser/shell menu.
          if (selection && !selection.isCollapsed && bubble.contains(selection.anchorNode)) {
            return;
          }

          event.preventDefault();
          openMessageMenu(entry.text, textWrap, event.clientX, event.clientY, menuContext);
        });
        return bubble;
      }

      const pointer = entry.attachment;
      // Emote-library sends render as compact stickers: image only, no
      // filename/size/download chrome (right-click still offers Save).
      const asSticker = Boolean(pointer.sticker) && pointer.mimeType.startsWith("image/");
      const albumPointers = album && album.length > 1 ? album.map((member) => member.attachment!) : null;
      const info = albumPointers
        ? el(
            "div",
            { class: "attachment-info" },
            `🖼 ${albumPointers.length} images`,
            el("small", {}, ` ${formatFileSize(albumPointers.reduce((sum, item) => sum + item.size, 0))}`)
          )
        : el("div", { class: "attachment-info" }, `📎 ${pointer.name}`, el("small", {}, ` ${formatFileSize(pointer.size)}`));
      const downloadButton = el("button", { class: "ghost attachment-download" }, albumPointers ? "Download all" : "Download");
      const status = el("div", { class: "meta attachment-status" });

      if (asSticker) {
        bubble.classList.add("sticker-msg");
      }

      downloadButton.addEventListener("click", () => {
        void (async () => {
          status.textContent = "";

          try {
            for (const item of albumPointers ?? [pointer]) {
              const bytes = await getAttachmentBytes(item);
              const url = URL.createObjectURL(new Blob([bytes], { type: item.mimeType }));
              const anchor = el("a", { href: url, download: item.name });
              document.body.append(anchor);
              anchor.click();
              anchor.remove();
              setTimeout(() => URL.revokeObjectURL(url), 60_000);
            }
          } catch (error) {
            status.textContent =
              error instanceof ApiError && error.code === "BLOB_NOT_FOUND"
                ? "Expired on the server — ask the sender to re-send it."
                : error instanceof Error
                  ? error.message
                  : "Download failed.";
          }
        })();
      });

      if (!asSticker) {
        bubble.append(info);
      }

      if (albumPointers) {
        bubble.classList.add("album-msg");
        bubble.append(renderAlbumGrid(albumPointers));
      }

      if (!albumPointers && pointer.mimeType.startsWith("image/")) {
        // Known dimensions reserve the exact layout box before the image
        // loads, so previews never reflow the list; older pointers without
        // dimensions get a fixed placeholder box for the same reason.
        // Known dimensions: compute the capped display size up front and set
        // it in pixels, so the box is identical before and after the async
        // decrypt+load — scaled down, never cropped or distorted. Unknown
        // dimensions: a fixed placeholder that relaxes once loaded. Click
        // opens the full-size image.
        const maxW = asSticker ? 180 : 420;
        const maxH = asSticker ? 180 : 320;
        const displayScale =
          pointer.width && pointer.height ? Math.min(1, maxW / pointer.width, maxH / pointer.height) : null;
        const preview = el("img", {
          class: `attachment-preview${asSticker ? " sticker" : ""}`,
          alt: pointer.name,
          title: asSticker ? pointer.name : "Click to view full size",
          // aspect-ratio rides along so the phone stylesheet (max-width:
          // 100%; height: auto) still gets a fully reserved box before the
          // bytes load — a collapsed box there shoved the chat off the
          // bottom on every send/receive.
          style:
            displayScale !== null && pointer.width && pointer.height
              ? `width: ${Math.max(1, Math.round(pointer.width * displayScale))}px; height: ${Math.max(1, Math.round(pointer.height * displayScale))}px; aspect-ratio: ${pointer.width} / ${pointer.height}`
              : asSticker
                ? "height: 160px; width: 160px"
                : "height: 180px; width: 240px",
        });

        if (!(pointer.width && pointer.height)) {
          preview.addEventListener("load", () => preview.removeAttribute("style"), { once: true });
        }

        if (pointer.spoiler) {
          preview.classList.add("spoiler-hidden");
        }

        preview.addEventListener("contextmenu", (event) => {
          if (!preview.classList.contains("spoiler-hidden")) {
            event.preventDefault();
            openImageMenu(pointer, preview, event.clientX, event.clientY);
          }
        });

        preview.addEventListener("click", () => {
          // First click on a spoiler reveals; the next opens the lightbox.
          if (preview.classList.contains("spoiler-hidden")) {
            preview.classList.remove("spoiler-hidden");
            return;
          }

          if (preview.src) {
            openLightbox(preview.src, pointer.name);
          }
        });
        // Only dimension-less legacy images can shift layout on load; keep
        // the user pinned if they were already glued to the bottom. Images
        // with known dimensions reserve their box exactly — no handler, so
        // a reader scrolled up is never yanked.
        if (!(pointer.width && pointer.height)) {
          preview.addEventListener("load", () => {
            const list = preview.closest(".messages");

            if (list && list.scrollHeight - list.scrollTop - list.clientHeight < 80) {
              list.scrollTop = list.scrollHeight;
            }
          });
        }

        bubble.append(preview);

        const cachedUrl = previewUrlCache.get(pointer.blobId);

        if (cachedUrl) {
          preview.src = cachedUrl;
        } else {
          void getPreviewUrl(pointer)
            .then((url) => {
              preview.src = url;
            })
            .catch(() => {
              preview.remove();
              status.textContent = "Preview unavailable (attachment expired on the server).";
            });
        }
      }

      if (mediaKindOf(pointer) === "audio") {
        // Same click-to-load as video: nothing is downloaded until asked.
        // The player rides the live-media slot, so a redraw (a message
        // arriving) does not stop the song.
        const audioKey = `audio:${pointer.blobId}`;
        const placeholder = el(
          "button",
          { class: "attachment-audio-placeholder", type: "button" },
          ...(pointer.spoiler
            ? [eyeSlashIcon(15), "Spoiler audio — click to load"]
            : [`▶ Play ${pointer.name} (${formatFileSize(pointer.size)})`])
        );

        placeholder.addEventListener("click", () => {
          (placeholder as HTMLButtonElement).disabled = true;
          placeholder.textContent = "Loading…";

          void getPreviewUrl(pointer)
            .then((url) => {
              const player = buildAudioPlayer(url);
              const audio = player.querySelector("audio")!;
              liveMedia.set(audioKey, player);
              audio.addEventListener("error", () => {
                liveMedia.delete(audioKey);
                player.remove();
                status.textContent = `This audio format (${inferMimeType(pointer.name, pointer.mimeType)}) can't play in the app — use Download instead.`;
              });
              placeholder.replaceWith(player);
              void audio.play().catch(() => {});
            })
            .catch(() => {
              placeholder.remove();
              status.textContent = "Audio unavailable (attachment expired on the server).";
            });
        });

        bubble.append(liveMediaSlot(audioKey) ?? placeholder);
      }

      if (mediaKindOf(pointer) === "video") {
        // Click-to-load, like YouTube embeds: scrolling past history must
        // not decrypt-and-download megabytes per video. The placeholder
        // reserves a stable box; the player swaps in at the same spot.
        const videoKey = `video:${pointer.blobId}`;
        const placeholder = el(
          "button",
          { class: "attachment-video-placeholder", type: "button" },
          ...(pointer.spoiler ? [eyeSlashIcon(16), "Spoiler video — click to load"] : [`▶ Play video (${formatFileSize(pointer.size)})`])
        );

        placeholder.addEventListener("click", () => {
          (placeholder as HTMLButtonElement).disabled = true;
          placeholder.textContent = "Loading…";

          void getPreviewUrl(pointer)
            .then((url) => {
              const video = el("video", {
                class: "attachment-video",
                controls: "true",
                preload: "metadata",
                src: url,
              }) as HTMLVideoElement;

              liveMedia.set(videoKey, video);
              video.addEventListener("error", () => {
                liveMedia.delete(videoKey);
                video.remove();
                status.textContent = `This video format (${pointer.mimeType}) can't play in the app — use Download instead.`;
              });
              // The player's real height lands after metadata; keep a
              // reader glued to the bottom from being shoved off it.
              video.addEventListener("loadedmetadata", () => {
                const list = video.closest(".messages");

                if (list && list.scrollHeight - list.scrollTop - list.clientHeight < 160) {
                  list.scrollTop = list.scrollHeight;
                }
              });

              placeholder.replaceWith(video);
              void video.play().catch(() => {});
            })
            .catch(() => {
              placeholder.remove();
              status.textContent = "Video unavailable (attachment expired on the server).";
            });
        });

        bubble.append(liveMediaSlot(videoKey) ?? placeholder);
      }

      if (asSticker) {
        bubble.append(status);
      } else {
        bubble.append(el("div", { class: "attachment-actions" }, downloadButton), status);
      }

      const chips = reactionChips();

      if (chips) {
        bubble.append(chips);
      }

      // Right-click on the bubble (outside the image, which has its own
      // menu) offers reactions and reply for attachments too.
      bubble.addEventListener("contextmenu", (event) => {
        const target = event.target as HTMLElement;

        if (target.classList?.contains("attachment-preview") || target.classList?.contains("album-tile")) {
          return;
        }

        event.preventDefault();
        openMessageMenu("", null, event.clientX, event.clientY, menuContext);
      });

      return bubble;
    };

    // Date separators between days, so long conversations stay readable.
    const withDaySeparators: Node[] = [];
    let lastDayLabel = "";

    // An album is a run of consecutive image messages from the same author
    // sharing an album id; it renders as one bubble (deleted members fall
    // out and keep their own tombstones).
    const albumKey = (item: HistoryEntry): string | null =>
      item.attachment?.album && item.attachment.mimeType.startsWith("image/") && !item.deleted && !item.attachment.sticker
        ? `${item.direction}|${item.sender ?? ""}|${item.attachment.album.id}`
        : null;

    // Which part of the history to draw (see CHAT_WINDOW). Search looks at
    // the drawn bubbles, so an open search draws everything.
    const windowKey = activePeer.username;
    const switchingChat = lastRenderedPeerUsername !== windowKey;
    let windowStart = Math.max(0, history.length - CHAT_WINDOW);

    if (chatSearchOpen) {
      windowStart = 0;
    } else if (!switchingChat && chatWindow?.key === windowKey) {
      const kept = history.findIndex((item) => historyRef(item) === chatWindow!.startRef);
      const atBottom = !uiState.scroll || uiState.scroll.atBottom;

      // Keep what the reader scrolled up to, unless they are back at the
      // bottom with far more than a window drawn.
      if (kept >= 0 && !(atBottom && !pendingReveal && history.length - kept > CHAT_WINDOW * 2)) {
        windowStart = Math.min(kept, windowStart);
      }
    }

    // Opening onto unread messages draws from where they start. Only when
    // the divider is new: afterwards the window above decides.
    if (dividerFresh && unreadDivider?.key === windowKey) {
      const dividerIndex = history.findIndex((item) => historyRef(item) === unreadDivider!.ref);

      if (dividerIndex >= 0 && dividerIndex < windowStart) {
        windowStart = Math.max(0, dividerIndex - 5);
      }
    }

    // Never cut an album in half at the top edge.
    while (windowStart > 0 && albumKey(history[windowStart]) !== null && albumKey(history[windowStart]) === albumKey(history[windowStart - 1])) {
      windowStart -= 1;
    }

    chatWindow = history.length > 0 ? { key: windowKey, startRef: historyRef(history[windowStart]) } : null;
    renderedHistory = { key: windowKey, entries: history };

    if (windowStart > 0) {
      const olderButton = el("button", { class: "ghost history-older" }, `Show older messages (${windowStart})`);
      olderButton.addEventListener("click", () => loadOlder());
      withDaySeparators.push(olderButton);
    }

    for (let position = windowStart; position < history.length; position += 1) {
      const entry = history[position];
      const key = albumKey(entry);
      let album: HistoryEntry[] | undefined;

      if (key) {
        album = [entry];

        while (position + 1 < history.length && albumKey(history[position + 1]) === key) {
          position += 1;
          album.push(history[position]);
        }

        album.sort((a, b) => (a.attachment!.album!.index ?? 0) - (b.attachment!.album!.index ?? 0));
      }

      const label = dayLabel(entry.at);

      if (label !== lastDayLabel) {
        withDaySeparators.push(el("div", { class: "day-separator" }, el("span", {}, label)));
        lastDayLabel = label;
      }

      if (
        !dividerElement &&
        unreadDivider?.key === activePeer.username &&
        (album ?? [entry]).some((member) => historyRef(member) === unreadDivider!.ref)
      ) {
        dividerElement = el("div", { class: "unread-divider" }, el("span", {}, "New messages"));
        withDaySeparators.push(dividerElement);
      }

      // Every bubble carries its author's avatar — inbound on the left,
      // own messages on the right — in DMs and groups alike. The rail shell
      // adds a presence ring (classic ignores the classes).
      const me = api.currentUser;
      const ringed = (avatar: HTMLElement, online: boolean): HTMLElement => {
        avatar.classList.add("msg-ava", online ? "ring-on" : "ring-off");
        return avatar;
      };

      if (entry.direction === "out" && me) {
        withDaySeparators.push(
          el(
            "div",
            { class: "msg-row mine-row" },
            renderEntry(album ? album[0] : entry, album),
            profileClickable(ringed(avatarEl(me.username, me.displayName, 30), true), me.username, me.displayName)
          )
        );
      } else if (entry.direction === "in") {
        // Legacy group entries predating sender tracking have no name to
        // resolve an avatar from; they render bare rather than mislabeled.
        const sender = entry.sender ?? (activeGroup ? "" : activePeer!.username);
        const senderDisplay = !activeGroup && sender === activePeer!.username ? activePeer!.displayName : sender;
        withDaySeparators.push(
          sender
            ? el(
                "div",
                { class: "msg-row" },
                profileClickable(ringed(avatarEl(sender, sender, 30), onlineUsers.has(sender)), sender, senderDisplay),
                renderEntry(album ? album[0] : entry, album)
              )
            : renderEntry(album ? album[0] : entry, album)
        );
      } else {
        withDaySeparators.push(renderEntry(album ? album[0] : entry, album));
      }
    }

    // Queued and in-flight sends for this conversation, greyed, after the
    // delivered history. They disappear as each real entry lands.
    const pendingMe = api.currentUser;

    for (const item of outboundQueue) {
      if (item.peer.username !== activePeer.username) {
        continue;
      }

      if (pendingMe) {
        const avatar = avatarEl(pendingMe.username, pendingMe.displayName, 30);
        avatar.classList.add("msg-ava", "ring-on");
        withDaySeparators.push(
          el(
            "div",
            { class: "msg-row mine-row" },
            renderPendingBubble(item),
            profileClickable(avatar, pendingMe.username, pendingMe.displayName)
          )
        );
      } else {
        withDaySeparators.push(renderPendingBubble(item));
      }
    }

    const messageList = el("div", { class: "messages" }, ...withDaySeparators);
    paintChatWallpaper(messageList, chatPaper);
    // Floats over the bottom of the list whenever the reader is scrolled up;
    // counts what has arrived since they were last at the bottom.
    const jumpButton = el("button", { class: "jump-latest hidden", type: "button" }, "↓ Jump to latest");
    const jumpKey = activePeer.username;
    const updateJump = () => {
      const distance = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight;

      if (distance < 120) {
        seenAtBottom[jumpKey] = history.length;
        jumpButton.classList.add("hidden");
        return;
      }

      const fresh = history.length - (seenAtBottom[jumpKey] ?? history.length);
      jumpButton.textContent = fresh > 0 ? `↓ ${fresh} new message${fresh === 1 ? "" : "s"}` : "↓ Jump to latest";
      jumpButton.classList.remove("hidden");
    };
    messageList.addEventListener("scroll", updateJump, { passive: true });
    // Reaching the top draws the next older slice, keeping the reader's place.
    let loadingOlder = false;
    function loadOlder(): void {
      if (loadingOlder || windowStart === 0) {
        return;
      }

      loadingOlder = true;
      const next = Math.max(0, windowStart - CHAT_WINDOW);
      chatWindow = { key: windowKey, startRef: historyRef(history[next]) };
      chatWindowAnchor = { key: windowKey, fromBottom: messageList.scrollHeight - messageList.scrollTop };
      void renderMain();
    }
    messageList.addEventListener(
      "scroll",
      () => {
        if (windowStart > 0 && messageList.scrollTop < CHAT_WINDOW_LOAD_AT) {
          loadOlder();
        }
      },
      { passive: true }
    );
    jumpButton.addEventListener("click", () => {
      messageList.scrollTop = messageList.scrollHeight;
    });

    // A textarea so Shift+Enter can start a new line; Enter still sends.
    // It grows with its content (capped in CSS) and snaps back on send.
    //
    // The SAME element is kept for a conversation across re-renders. A
    // rebuild used to snapshot the text at its start, await a database
    // read, then write the snapshot into a fresh box — every keystroke in
    // between was dropped or reverted, and uploads (one re-render per file
    // and stage, plus extra database writes) made that window wide. The
    // live element rides the media slot mechanism, so its text, cursor,
    // focus and even an in-progress phone keyboard composition survive.
    const composerKey = `composer:${activePeer.username}`;
    const reusedComposer = liveMedia.get(composerKey) as HTMLTextAreaElement | undefined;
    const input = reusedComposer ?? (el("textarea", { class: "composer-text", rows: "1" }) as HTMLTextAreaElement);
    input.placeholder = activeGroup ? `Message ${activeGroup.name}` : `Message @${activePeer.username}`;
    liveMedia.set(composerKey, input);
    // Listeners belong to this render (their closures see this render's
    // state); the previous render's are removed with the abort.
    composerListeners?.abort();
    composerListeners = new AbortController();
    const listen = { signal: composerListeners.signal };
    const autosize = () => {
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    };
    input.addEventListener("input", autosize, listen);
    input.addEventListener("input", () => pingTyping(composerKey.slice("composer:".length), input.value.trim().length > 0), listen);
    const sendButton = el("button", {}, "Send");
    const fileInput = el("input", { type: "file", multiple: "", style: "display: none" });
    const attachButton = el("button", { class: "ghost", title: "Attach encrypted files (10 MB each) — sent when you press Send" }, "📎");
    const emoteButton = el("button", { class: "ghost", title: "Your emotes & stickers" }, "😊");
    emoteButton.addEventListener("click", () => {
      emotePickerOpen = !emotePickerOpen;
      emotePickerNotice = "";
      void renderMain();
    });

    // Enter/click enqueues staged files then the text, clearing the composer
    // immediately; the drain loop delivers in order.
    const submit = () => {
      const peer = activePeer;
      const text = input.value.trim();

      if (!peer || (!text && stagedAttachments.length === 0)) {
        return;
      }

      input.value = "";
      autosize();
      lastTypingSentAt = 0;
      unreadDivider = null;
      composerNotice = "";
      const files = stagedAttachments.map((staged) => ({ file: staged.file, spoiler: staged.spoiler }));
      clearStagedAttachments();
      // Two or more images sent together become an album.
      const imageCount = files.filter((item) => item.file.type.startsWith("image/")).length;
      const albumId = imageCount > 1 ? crypto.randomUUID() : null;
      let albumIndex = 0;

      for (const item of files) {
        const album =
          albumId && item.file.type.startsWith("image/") ? { id: albumId, index: albumIndex++, count: imageCount } : undefined;
        enqueueSend({ peer, kind: "file", file: item.file, spoiler: item.spoiler, ...(album ? { album } : {}) });
      }

      if (text) {
        enqueueSend({ peer, kind: "text", text, ...(replyDraft ? { replyTo: replyDraft } : {}) });
        replyDraft = null;
      }

      // Clear the tray surgically — a full re-render here would swap the
      // composer input out from under fast consecutive keystrokes.
      document.querySelector(".attachment-tray")?.remove();
    };

    // Tapping Send must not take focus from the message box: on a phone that
    // closes the keyboard after every message. The button never takes focus
    // (its click still fires), and if the box was being typed in it keeps
    // focus — re-applied inside the tap, where phones allow the keyboard to
    // stay.
    let typingWhenPressed = false;
    const keepComposerFocus = (event: Event) => {
      typingWhenPressed = document.activeElement === input;
      event.preventDefault();
    };
    sendButton.addEventListener("pointerdown", keepComposerFocus);
    sendButton.addEventListener("mousedown", keepComposerFocus);
    sendButton.addEventListener("click", () => {
      submit();

      if (typingWhenPressed && document.activeElement !== input) {
        input.focus({ preventScroll: true });
      }

      typingWhenPressed = false;
    });
    input.addEventListener("keydown", (event) => {
      // Enter sends; Shift+Enter inserts a line break (the textarea's
      // default). An IME still composing owns Enter until it commits.
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void submit();
      }
    }, listen);

    // Paste images (or any files) straight from the clipboard into the tray.
    input.addEventListener("paste", (event) => {
      const clipboard = (event as ClipboardEvent).clipboardData;

      if (!clipboard) {
        return;
      }

      const files: File[] = [];

      for (const item of clipboard.items) {
        if (item.kind === "file") {
          const file = item.getAsFile();

          if (file) {
            files.push(file);
          }
        }
      }

      if (files.length > 0) {
        event.preventDefault();
        composerNotice = stageFiles(files) ?? "";
        void renderMain();
      }
    }, listen);

    attachButton.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      const files = [...(fileInput.files ?? [])];
      fileInput.value = "";

      if (files.length === 0) {
        return;
      }

      // Oversized picks are reported right here, before any Send.
      composerNotice = stageFiles(files) ?? "";
      void renderMain();
    });

    const muted = isConversationMuted(activePeer.username);
    const muteButton = el(
      "button",
      { class: "ghost", title: muted ? "Unmute this conversation" : "Mute this conversation" },
      muted ? "🔕" : "🔔"
    );
    muteButton.addEventListener("click", () => {
      const peerName = activePeer!.username;
      muteButton.disabled = true;
      void (muted ? api.unmuteConversation(peerName) : api.muteConversation(peerName))
        .then((state) => {
          muteState = state;
          return renderMain();
        })
        .catch((error) => {
          muteButton.disabled = false;
          console.error("Mute toggle failed:", error);
        });
    });

    // Verify (safety numbers) is a pairwise concept — in a group, verify each
    // member from your DM with them. The group header offers Members instead.
    const verifyButton = el(
      "button",
      { class: "ghost" },
      activeGroup
        ? showGroupMembers
          ? "Hide members"
          : "Members"
        : showSafetyNumbers
          ? "Hide verification"
          : "Verify"
    );
    verifyButton.addEventListener("click", () => {
      if (activeGroup) {
        showGroupMembers = !showGroupMembers;
      } else {
        showSafetyNumbers = !showSafetyNumbers;
      }

      void renderMain();
    });

    // Only rendered on narrow screens (CSS-hidden elsewhere): returns the
    // phone from the conversation to the contact list.
    const backButton = el("button", { class: "ghost back-button", title: "Back to conversations" }, "‹");
    backButton.addEventListener("click", () => {
      mobileShowChat = false;
      void renderMain();
    });

    // Voice call: one button per conversation. The server hands out tokens
    // only for conversations the messaging rules allow, so the click can
    // simply try and surface whatever comes back.
    let callButton: HTMLElement | "" = "";

    // Once in this conversation's call the call bar below carries the one
    // Leave button; a second "Leave call" up here only read as a duplicate.
    if (callsEnabled && activeCallKey() !== activePeer.username) {
      const conversationKey = activePeer.username;
      const joiningHere = joiningCallKey === conversationKey;
      const button = el(
        "button",
        {
          class: joiningHere ? "ghost call-joining" : "ghost",
          title: joiningHere ? "Connecting to the call…" : "Start or join a voice call",
        },
        joiningHere ? "Joining…" : "📞 Call"
      );
      // While any connect is in flight the button stays dead across
      // re-renders, so impatient clicks can't start a second connection.
      button.disabled = joiningCallKey !== null;
      button.addEventListener("click", () => {
        button.disabled = true;
        void startOrJoinCall(activePeer!);
      });
      callButton = button;
    }

    const header = el(
      "header",
      { class: "chat-header" },
      el(
        "span",
        { class: "chat-title" },
        backButton,
        (() => {
          const avatar = avatarEl(activePeer.username, activePeer.displayName, 30, Boolean(activeGroup));
          // Groups have no single presence, so they get the neutral ring.
          avatar.classList.add(!activeGroup && onlineUsers.has(activePeer.username) ? "ring-on" : "ring-off");

          if (!activeGroup) {
            profileClickable(avatar, activePeer.username, activePeer.displayName);
          }

          return avatar;
        })(),
        el(
          "span",
          { class: "chat-peer" },
          activeGroup ? activeGroup.name : activePeer.displayName,
          el(
            "small",
            {},
            activeGroup ? `${activeGroup.members.length} members` : `@${activePeer.username}`,
            // Dropped on narrow screens, where the header has no room to spare.
            el("span", { class: "e2e-note" }, " · end-to-end encrypted")
          ),
          // Their status line, band-only (classic hides it via CSS).
          ...(!activeGroup
            ? (() => {
                const status = friendState.friends.find((friend) => friend.username === activePeer!.username)?.statusText;
                return status ? [el("span", { class: "peer-status" }, `“${status}”`)] : [];
              })()
            : [])
        )
      ),
      el(
        "span",
        { class: "chat-actions" },
        callButton,
        (() => {
          const searchButton = el("button", { class: "ghost chat-search-toggle", title: "Search this conversation (stored on this device only)" }, "🔍");
          searchButton.addEventListener("click", () => {
            chatSearchOpen = !chatSearchOpen;

            if (!chatSearchOpen) {
              chatSearchQuery = "";
            }

            void renderMain();
          });
          return searchButton;
        })(),
        (() => {
          const pinsButton = el("button", { class: "ghost chat-pins-toggle", title: "Pinned messages" }, "📌");
          pinsButton.addEventListener("click", () => {
            pinnedPanelOpen = !pinnedPanelOpen;
            void renderMain();
          });
          return pinsButton;
        })(),
        muteButton,
        verifyButton
      )
    );

    const extras: HTMLElement[] = [];
    const callBar = renderCallBar(activePeer.username);

    if (callBar) {
      extras.push(callBar);
    }

    // A call is live in this conversation and we're not in it: offer to
    // join. Fresh authenticated announcements count before polling confirms.
    const liveHere = liveCallParticipants(activePeer.username);

    if (callsEnabled && liveHere && activeCallKey() !== activePeer.username) {
      scheduleLiveBarPoll();
      const joiningHere = joiningCallKey === activePeer.username;
      const joinButton = el("button", { class: joiningHere ? "call-joining" : "" }, joiningHere ? "Joining…" : "Join");
      joinButton.disabled = joiningCallKey !== null;
      joinButton.addEventListener("click", () => {
        joinButton.disabled = true;
        void startOrJoinCall(activePeer!);
      });
      extras.push(
        el(
          "div",
          { class: "call-live-bar" },
          el(
            "span",
            { class: "call-live-who" },
            joiningHere
              ? `📞 Connecting to the call · ${callMembersLabel(activePeer.username)}`
              : `📞 Call in progress · ${callMembersLabel(activePeer.username)}`
          ),
          joinButton
        )
      );
    }

    if (callNotice) {
      extras.push(el("div", { class: "call-error" }, callNotice));
      callNotice = "";
    }


    if (activeGroup && showGroupMembers) {
      const membersPanel = el("div", { class: "safety-panel members-panel" });
      const me = api.currentUser;
      const memberRows = activeGroup.members.map((member) => {
        const row = el(
          "div",
          { class: "member-row" },
          el(
            "span",
            { class: "member-label" },
            el(
              "span",
              { class: "avatar-wrap" },
              avatarEl(member, member, 26),
              onlineUsers.has(member) ? el("span", { class: "online-dot", title: "Online" }) : ""
            ),
            el(
              "span",
              {},
              `@${member}`,
              member === activeGroup.creatorUsername ? el("small", { class: "leader-badge" }, " ★ leader") : "",
              member === me?.username ? el("small", { class: "meta" }, " (you)") : ""
            )
          )
        );

        // Anyone can remove themselves ("Leave" below); the creator can
        // remove anyone else. The server enforces this — the button only
        // shows where it can succeed.
        const canRemove = member !== me?.username && myGroups.some(
          (candidate) => candidate.id === activeGroup.id && candidate.creatorUserId === me?.id
        );

        if (canRemove) {
          const removeButton = el("button", { class: "ghost" }, "Remove");
          removeButton.addEventListener("click", () => {
            void api
              .removeGroupMember(activeGroup.id, member)
              .then(() => refreshGroups())
              .then(() => renderMain())
              .catch((error) => console.error("Member removal failed:", error));
          });
          row.append(removeButton);
        }

        return row;
      });

      // Group identity is communal: any member can rename or re-picture it.
      const renameInput = el("input", { placeholder: "group name" });
      renameInput.value = activeGroup.name;
      const groupId = activeGroup.id;
      const renameStatus = el(
        "span",
        { class: "meta group-identity-status" },
        groupPanelNotice?.groupId === groupId ? groupPanelNotice.text : ""
      );
      const renameButton = el("button", { class: "ghost" }, "Rename");
      renameButton.addEventListener("click", () => {
        showGroupNotice(groupId, "");
        void api
          .renameGroup(groupId, renameInput.value.trim())
          .then(() => refreshGroups())
          .then(() => renderMain())
          .catch((error) => {
            showGroupNotice(groupId, error instanceof Error ? error.message : "Rename failed.");
          });
      });

      const pictureInput = el("input", { type: "file", accept: "image/*", style: "display:none" });
      const pictureButton = el("button", { class: "ghost" }, "Change picture");
      pictureButton.addEventListener("click", () => pictureInput.click());
      pictureInput.addEventListener("change", () => {
        const file = pictureInput.files?.[0];
        pictureInput.value = "";

        if (!file) {
          return;
        }

        // Same path as personal pictures: an animated GIF (or animated WebP)
        // is kept as it is, since redrawing it would keep only the first frame.
        showGroupNotice(groupId, "Uploading picture…");
        void prepareProfileImage(file, resizeAvatar, 256 * 1024, "group picture")
          .then((blob) => api.setGroupAvatar(groupId, blob))
          .then(() => {
            showGroupNotice(groupId, "");
            invalidateAvatar(groupKeyFor(groupId));
            return renderMain();
          })
          .catch((error) => {
            showGroupNotice(groupId, error instanceof Error ? error.message : "Picture upload failed.");
          });
      });
      const pictureRemove = el("button", { class: "ghost" }, "Remove picture");
      pictureRemove.addEventListener("click", () => {
        void api
          .deleteGroupAvatar(groupId)
          .then(() => {
            showGroupNotice(groupId, "");
            invalidateAvatar(groupKeyFor(groupId));
            return renderMain();
          })
          .catch((error) => {
            showGroupNotice(groupId, error instanceof Error ? error.message : "Could not remove the picture.");
          });
      });
      const identityRow = el(
        "div",
        { class: "group-identity-row" },
        renameInput,
        renameButton,
        pictureButton,
        pictureInput,
        pictureRemove,
        renameStatus
      );

      const addInput = el("input", { placeholder: "add member: your friend, exact username" });
      const addStatus = el("div", { class: "meta" });
      const addButton = el("button", {}, "Add");
      addButton.addEventListener("click", () => {
        void api
          .addGroupMember(activeGroup.id, addInput.value.trim())
          .then(() => refreshGroups())
          .then(() => renderMain())
          .catch((error) => {
            addStatus.textContent = error instanceof Error ? error.message : "Could not add member.";
          });
      });

      const leaveButton = el("button", { class: "ghost danger-ghost" }, "Leave group");
      leaveButton.addEventListener("click", () => {
        void api
          .removeGroupMember(activeGroup.id, me?.username ?? "")
          .then(async () => {
            activePeer = null;
            showGroupMembers = false;
            mobileShowChat = false;
            await refreshGroups();
            await renderMain();
          })
          .catch((error) => console.error("Leaving group failed:", error));
      });

      membersPanel.append(
        identityRow,
        ...memberRows,
        el("div", { class: "member-add" }, addInput, addButton),
        addStatus,
        leaveButton
      );
      extras.push(membersPanel);
    }

    const alertDeviceId = identityAlerts.get(activePeer.username);

    if (alertDeviceId) {
      const acceptButton = el("button", {}, "Accept new identity");
      acceptButton.addEventListener("click", () => {
        void (async () => {
          await signal?.acceptNewIdentity(alertDeviceId);
          identityAlerts.delete(activePeer!.username);
          await renderMain();
          await syncInbound();
        })();
      });
      extras.push(
        el(
          "div",
          { class: "identity-alert" },
          el(
            "div",
            {},
            el("strong", {}, `${activePeer.username}'s identity key has changed. `),
            "This happens when they reinstall or reset — or if someone is intercepting the conversation. " +
              "Verify the new safety number with them over a trusted channel before accepting. " +
              "Held messages will be retried after you accept."
          ),
          acceptButton
        )
      );
    }

    if (showSafetyNumbers && !activeGroup) {
      const panel = el("div", { class: "safety-panel" }, "Computing safety numbers…");
      extras.push(panel);

      void (async () => {
        const { devices } = await api.listUserDevices(activePeer!.username);
        const rows: HTMLElement[] = [];

        for (const device of devices) {
          const number = await signal?.getSafetyNumber(device.id);
          rows.push(
            el(
              "div",
              { class: "safety-row" },
              el("div", { class: "meta" }, device.deviceName),
              number
                ? el("code", {}, number.match(/.{1,5}/g)!.join(" "))
                : el("span", { class: "meta" }, "no session yet — exchange a message first")
            )
          );
        }

        panel.replaceChildren(
          el("div", { class: "meta" }, "Compare these numbers with what the other person sees. They must match exactly."),
          ...rows
        );
      })();
    }

    const trayChips = stagedAttachments.map((staged) => {
      const removeButton = el("button", { class: "ghost chip-remove", title: "Remove" }, "✕");
      removeButton.addEventListener("click", () => {
        if (staged.thumbUrl) {
          URL.revokeObjectURL(staged.thumbUrl);
        }

        stagedAttachments = stagedAttachments.filter((entry) => entry.id !== staged.id);
        void renderMain();
      });

      const spoilerToggle = el(
        "button",
        { class: `ghost chip-spoiler${staged.spoiler ? " active" : ""}`, title: staged.spoiler ? "Sending as spoiler — click to unmark" : "Mark as spoiler (blurred until clicked)" },
        eyeSlashIcon(14),
        ...(staged.spoiler ? ["Spoiler"] : [])
      );
      spoilerToggle.addEventListener("click", () => {
        staged.spoiler = !staged.spoiler;
        void renderMain();
      });

      return el(
        "div",
        { class: `attachment-chip${staged.spoiler ? " spoiler-marked" : ""}` },
        staged.thumbUrl ? el("img", { src: staged.thumbUrl, alt: staged.file.name }) : el("span", { class: "chip-icon" }, "📄"),
        el("span", { class: "chip-name" }, staged.file.name || "pasted image", el("small", {}, ` ${formatFileSize(staged.file.size)}`)),
        spoilerToggle,
        removeButton
      );
    });

    chat.addEventListener("dragover", (event) => {
      if (event.dataTransfer?.types.includes("Files")) {
        event.preventDefault();
        chat.classList.add("drop-target");
      }
    });
    chat.addEventListener("dragleave", () => chat.classList.remove("drop-target"));
    chat.addEventListener("drop", (event) => {
      const files = [...(event.dataTransfer?.files ?? [])];

      if (files.length > 0) {
        event.preventDefault();
        chat.classList.remove("drop-target");
        composerNotice = stageFiles(files) ?? "";
        void renderMain();
      }
    });

    // File/send problems sit directly above the composer where a phone
    // user looking at the Send button cannot miss them.
    let noticeBar: HTMLElement | null = null;

    if (composerNotice) {
      const dismiss = el("button", { class: "ghost reply-cancel", title: "Dismiss" }, "✕");
      dismiss.addEventListener("click", () => {
        composerNotice = "";
        void renderMain();
      });
      const actions: HTMLElement[] = [];

      // A failed send keeps its item queued; offer the retry right here
      // instead of making the user guess that pressing Send again resends.
      if (outboundQueue.length > 0 && !drainingOutbound) {
        const retry = el("button", { class: "composer-notice-retry" }, "Retry");
        retry.addEventListener("click", () => {
          composerNotice = "";
          void drainOutbound();
          void renderMain();
        });
        actions.push(retry);
      }

      noticeBar = el(
        "div",
        { class: "composer-notice", role: "alert" },
        el("span", { class: "composer-notice-text" }, `⚠ ${composerNotice}`),
        ...actions,
        dismiss
      );
    }

    const uploadBar = buildUploadBar();

    // Reply-in-progress bar above the composer.
    let replyBar: HTMLElement | null = null;

    if (replyDraft) {
      const cancelReply = el("button", { class: "ghost reply-cancel", title: "Cancel reply" }, "✕");
      cancelReply.addEventListener("click", () => {
        replyDraft = null;
        void renderMain();
      });
      replyBar = el(
        "div",
        { class: "reply-bar" },
        el("span", { class: "reply-bar-text" }, "↩ Replying to ", el("b", {}, replyDraft.sender), `: ${replyDraft.snippet}`),
        cancelReply
      );
    }

    chat.append(
      header,
      ...extras,
      ...(chatSearchOpen ? [buildChatSearchBar()] : []),
      ...(pinnedPanelOpen ? [buildPinnedPanel(history)] : []),
      messageList,
      jumpButton,
      ...(trayChips.length > 0 ? [el("div", { class: "attachment-tray" }, ...trayChips)] : []),
      ...(emotePickerOpen ? [buildEmotePicker(activePeer)] : []),
      el("div", { class: "typing-line", "aria-live": "polite" }, typingText(activePeer.username)),
      ...(replyBar ? [replyBar] : []),
      ...(noticeBar ? [noticeBar] : []),
      ...(uploadBar ? [uploadBar] : []),
      el("div", { class: "composer" }, attachButton, emoteButton, fileInput, reusedComposer ? liveMediaSlot(composerKey)! : input, sendButton)
    );

    const peerChanged = lastRenderedPeerUsername !== activePeer.username;
    lastRenderedPeerUsername = activePeer.username;

    // Runs after app.replaceChildren below (microtask fires once this task,
    // including the append, has completed).
    queueMicrotask(() => {
      const stickToBottom = peerChanged || !uiState.scroll || uiState.scroll.atBottom;

      if (chatWindowAnchor?.key === activePeer!.username && !peerChanged) {
        // Older messages were just drawn above: same view as before.
        messageList.scrollTop = messageList.scrollHeight - chatWindowAnchor.fromBottom;
      } else {
        messageList.scrollTop = stickToBottom ? messageList.scrollHeight : uiState.scroll!.top;
      }

      chatWindowAnchor = null;
      watchEffectVisibility(messageList);

      if (pendingReveal) {
        const target = messageList.querySelector<HTMLElement>(`[data-mid="${CSS.escape(pendingReveal)}"]`);
        pendingReveal = null;

        if (target) {
          flashMessage(target);
        }
      }

      // Opening onto unread messages lands on where they start, when that
      // is above the fold; the jump button covers the way down.
      if (dividerFresh && dividerElement) {
        const dividerTop = dividerElement.offsetTop - messageList.offsetTop;

        if (dividerTop < messageList.scrollTop) {
          messageList.scrollTop = Math.max(0, dividerTop - 40);
        }
      }

      updateJump();

      if (peerChanged) {
        input.focus();
      } else if (reusedComposer) {
        // Same element: text and cursor are intact. Only a browser without
        // state-preserving moves drops focus; give it back.
        autosize();

        if (uiState.composer?.focused && document.activeElement !== input) {
          input.focus();
        }
      } else if (uiState.composer) {
        input.value = uiState.composer.value;
        autosize();

        if (uiState.composer.focused) {
          input.focus();

          try {
            input.setSelectionRange(
              uiState.composer.selectionStart ?? input.value.length,
              uiState.composer.selectionEnd ?? input.value.length
            );
          } catch {
            // selection restore is best-effort
          }
        }
      }
    });
  }

  const callPill = renderCallPill(activePeer?.username ?? null);
  // --- rail shell: top bar + collapsible rail around the same panes -------
  const look = appearance();

  // No top bar (group feedback): mute/deafen live in the call bar, settings
  // stays bottom-left, and identity/status/presence live in Home's band —
  // so nothing was left for a bar to hold.
  if (look.shell === "rail") {
    // Expanded list gets the same Home entry the collapsed strip has.
    if (look.railOpen && !sidebar.querySelector(".sidebar-home")) {
      const homeRow = el("button", { class: "ghost sidebar-home" }, "⌂ Home");
      homeRow.addEventListener("click", () => {
        activePeer = null;
        void renderMain();
      });
      sidebar.prepend(homeRow);
    }

    let railStrip: HTMLElement | null = null;

    if (!look.railOpen) {
      const homeButton = el("button", { class: "rail-home", title: "Home" }, "⌂");
      homeButton.addEventListener("click", () => {
        activePeer = null;
        void renderMain();
      });

      const rows = byRecency(knownContacts)
        .slice(0, 16)
        .map((contact) => {
          const unread = conversationMeta[contact.username]?.unread ?? 0;
          const isGroup = isGroupKey(contact.username);
          const wrap = el(
            "span",
            {
              class: `rail-ava${!isGroup && onlineUsers.has(contact.username) ? " online" : ""}${
                activePeer?.username === contact.username ? " active" : ""
              }`,
              title: contact.displayName,
            },
            avatarEl(contact.username, contact.displayName, 36, isGroup),
            ...(unread > 0 ? [el("span", { class: "rail-unread" }, unread > 9 ? "9+" : String(unread))] : [])
          );
          wrap.addEventListener("click", () => openConversation(contact.username));
          wrap.addEventListener("contextmenu", (event) => {
            event.preventDefault();
            openConversationMenu(contact, event.clientX, event.clientY);
          });
          return wrap;
        });

      // Settings keeps its bottom-left home even with the list collapsed.
      const railSettings = el("button", { class: "rail-settings", title: "Settings" }, "⚙");
      railSettings.addEventListener("click", () => {
        showSettings = !showSettings;
        void renderMain();
      });

      railStrip = el("div", { class: "rail-strip" }, homeButton, ...rows, railSettings);
    }

    // The mockup's edge tab: lives on the rail/list boundary in BOTH states,
    // so expanding and collapsing are the same motion in the same place.
    const railTab = el(
      "button",
      { class: "rail-tab", title: look.railOpen ? "Collapse to rail" : "Expand list" },
      ...(look.railOpen ? ["‹", "‹", "‹"] : ["›", "›", "›"]).map((glyph) => el("span", {}, glyph))
    );
    railTab.addEventListener("click", () => {
      rememberAppearance({ railOpen: !look.railOpen });
      void renderMain();
    });

    const content = el("div", { class: "shell-content" }, ...(railStrip ? [railStrip] : []), sidebar, railTab, chat);
    const playing = parkLiveMedia();
    app.replaceChildren(content, ...(callPill ? [callPill] : []), ...(showSettings ? [settingsOverlay] : []));
    restoreLiveMedia(playing);
  } else {
    const playing = parkLiveMedia();
    app.replaceChildren(sidebar, chat, ...(callPill ? [callPill] : []), ...(showSettings ? [settingsOverlay] : []));
    restoreLiveMedia(playing);
  }
  // Which pane the phone shows. Wide screens ignore these classes entirely.
  const showingChat = Boolean(activePeer) && mobileShowChat;
  app.classList.toggle("show-chat", showingChat);
  app.classList.toggle("show-list", !showingChat);
  updateStatusline();
  updateUnreadIndicators();

  // Having the conversation on screen and focused is what marks it read.
  if (activePeer && isViewingConversation(activePeer.username)) {
    void markConversationRead(activePeer.username);
  }

  if (uiState.password.some((state) => state.value || state.focused)) {
    queueMicrotask(() => {
      const inputs = [...document.querySelectorAll<HTMLInputElement>(".settings-panel input[type=\"password\"]")];

      uiState.password.forEach((state, index) => {
        const input = inputs[index];

        if (input) {
          input.value = state.value;

          if (state.focused) {
            input.focus();
          }
        }
      });
    });
  }

  if (uiState.search?.value || uiState.search?.focused) {
    queueMicrotask(() => {
      const search = document.querySelector<HTMLInputElement>('input[placeholder="Add friend: exact username"]');

      if (search && uiState.search) {
        search.value = uiState.search.value;

        if (uiState.search.focused) {
          search.focus();
        }

        if (uiState.search.value) {
          search.dispatchEvent(new Event("input"));
        }
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

// Signing in at the device cap no longer silently evicts the oldest device:
// the server rejects with the roster, and this full-screen chooser asks
// which one to sign out before retrying.
async function registerDeviceWithLimitPrompt(installationId: string): Promise<{ device: ApiDevice }> {
  for (;;) {
    try {
      return await api.registerDevice(defaultDeviceName(), installationId);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "DEVICE_LIMIT_REACHED") {
        throw error;
      }

      const roster = (Array.isArray(error.details.devices) ? error.details.devices : []) as Array<{
        id: string;
        deviceName: string;
        lastSeenAt: string;
      }>;
      const removeId = await promptDeviceRemoval(roster, error.message);
      await api.removeDevice(removeId);
    }
  }
}

function promptDeviceRemoval(
  roster: Array<{ id: string; deviceName: string; lastSeenAt: string }>,
  message: string
): Promise<string> {
  return new Promise((resolve) => {
    const status = el("div", { class: "meta" });
    const rows = [...roster]
      .sort((a, b) => new Date(a.lastSeenAt).getTime() - new Date(b.lastSeenAt).getTime())
      .map((device) => {
        const removeButton = el("button", { class: "danger" }, "Sign it out");
        removeButton.addEventListener("click", () => {
          for (const button of card.querySelectorAll("button")) {
            (button as HTMLButtonElement).disabled = true;
          }

          status.textContent = "Removing…";
          resolve(device.id);
        });
        return el(
          "div",
          { class: "device-entry device-limit-row" },
          el("div", { class: "device-row" }, el("span", { class: "device-limit-name" }, device.deviceName), removeButton),
          el("div", { class: "meta" }, `last used ${new Date(device.lastSeenAt).toLocaleString()}`)
        );
      });

    const backButton = el("button", { class: "ghost" }, "Back to log in");
    backButton.addEventListener("click", () => {
      api.logout();
      window.location.reload();
    });

    const card = el(
      "div",
      { class: "auth-wrap device-limit-card" },
      el("h1", {}, "Device limit reached"),
      el("div", { class: "sub" }, `${message} Removed devices are signed out and stop receiving messages.`),
      ...rows,
      status,
      backButton
    );

    app.replaceChildren(card);
  });
}

async function bootstrapSession(): Promise<void> {
  const user = api.currentUser;

  if (!user) {
    renderAuth();
    return;
  }

  // One Signal store per account per browser profile.
  store = new SignalProtocolStore(new IndexedDbBackend(`venpoint-signal-${user.username}`));
  signal = new SignalService(store, api);

  const installationId = getInstallationId();
  const registered = await registerDeviceWithLimitPrompt(installationId);
  myDevice = registered.device;

  await signal.rememberLocalDeviceId(myDevice.id);
  const mine = await api.listMyDevices();
  const me = mine.devices.find((device) => device.id === myDevice?.id);
  await signal.ensurePublishedBundle(myDevice.id, me?.hasBundle ?? false, me?.oneTimePreKeyCount ?? 0);

  // Independent lookups run together: on a slow phone link the startup
  // wait is the slowest of them, not their sum.
  await Promise.all([
    loadConversationMeta(),
    refreshMuteState(),
    refreshGroups(),
    refreshFriends(),
    api
      .getCallsConfig()
      .then((config) => {
        callsEnabled = config.enabled;
      })
      .catch(() => {
        callsEnabled = false;
      }),
  ]);
  void ensurePushSubscription();
  void loadCustomNotifySound();

  initCalls({
    onMajorChange: () => void renderMain(),
    onLeft: noteCallLeft,
    avatarFor: (username) => avatarEl(username, username, 22),
    openConversation,
    labelFor: (key) => (isGroupKey(key) ? groupForKey(key)?.name ?? "group" : key),
  });

  if (callsEnabled) {
    void pollActiveCalls();
    startActiveCallsPolling();
  }

  void pollPresence();
  startPresencePolling();

  // Own accent tints the "you" name flag; fetched once per login.
  void api
    .getMyProfile()
    .then((profile) => {
      myAccent = profile.accentColor;
      myEffects = { avatar: profile.avatarEffect ?? null, bubble: profile.bubbleEffect ?? null };
      myAppearOffline = Boolean(profile.appearOffline);
      const positions = profile.imagePositions ?? {};
      const nameplate = profile.hasNameplate ? "loaded" : null;

      if (JSON.stringify(positions) !== JSON.stringify(myImagePositions) || nameplate !== myNameplateVersion) {
        myImagePositions = positions;
        myNameplateVersion = nameplate;
        void renderMain();
      }
    })
    .catch(() => {});

  // Admin status is discovered, not stored: the only signal is whether the
  // admin API answers, so a non-admin never sees the panel exists.
  // Not worth holding the first paint for: the Admin button appears when
  // the answer arrives.
  isAdminUser = false;
  void api
    .adminListUsers()
    .then(() => {
      isAdminUser = true;
      void renderMain();
    })
    .catch(() => {});

  // Deep link from a notification click that had no tab to focus.
  const requestedChat = new URLSearchParams(window.location.search).get("chat");

  if (requestedChat) {
    window.history.replaceState({}, "", window.location.pathname);
    openConversation(requestedChat);
  }

  await renderMain();
  startSync();
}

// Returning to the tab clears the badge for whatever is on screen.
window.addEventListener("focus", () => {
  if (activePeer && isViewingConversation(activePeer.username)) {
    armUnreadDivider(activePeer.username);
    void markConversationRead(activePeer.username).then(() => renderMain());
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && activePeer && isViewingConversation(activePeer.username)) {
    armUnreadDivider(activePeer.username);
    void markConversationRead(activePeer.username).then(() => renderMain());
  }
});

// Phones: hand delivery over to push while the app is in the background.
// The server pushes only to devices with no live connection, and a
// backgrounded phone app keeps its event stream open long after the OS has
// frozen the page — so the server kept "delivering" to a connection nobody
// was reading and never sent the push. Closing the stream shortly after
// the app is hidden makes the server push instead; returning reopens it
// and syncs. Only when a push subscription is saved (otherwise the stream
// is the sole channel), never during a call, and not on desktop, where a
// background tab keeps running and shows richer notifications itself.
const BACKGROUND_HANDOVER_MS = 5000;
let backgroundTimer: number | null = null;
let syncPausedForBackground = false;

function isPhoneLike(): boolean {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

function pauseSyncForBackground(): void {
  if (!document.hidden || syncPausedForBackground || !pushReady || !myDevice || !isPhoneLike() || activeCallKey() !== null) {
    return;
  }

  syncPausedForBackground = true;
  stopSync();
}

document.addEventListener("visibilitychange", () => {
  if (backgroundTimer !== null) {
    window.clearTimeout(backgroundTimer);
    backgroundTimer = null;
  }

  if (document.hidden) {
    backgroundTimer = window.setTimeout(pauseSyncForBackground, BACKGROUND_HANDOVER_MS);
  } else if (syncPausedForBackground) {
    syncPausedForBackground = false;

    if (myDevice) {
      startSync();
    }
  }
});

// The OS is freezing the page right now: no timer will run, so hand over
// immediately.
document.addEventListener("freeze", pauseSyncForBackground);

// Startup. Something is on screen at once (the page used to stay black
// until the service worker and ~8 API calls had all answered), and a
// failure that is not about the login itself — no signal, a slow or
// restarting server — keeps the session and retries instead of logging
// the user out.
function renderBoot(message: string, retry?: { detail: string; seconds: number; now: () => void }): void {
  const card = el(
    "div",
    { class: "auth-wrap boot-card" },
    el("h1", {}, "Venpoint"),
    el("div", { class: "boot-line" }, ...(retry ? [] : [el("span", { class: "boot-spinner" })]), message)
  );

  if (retry) {
    const retryButton = el("button", {}, "Try again now");
    retryButton.addEventListener("click", retry.now);
    const signOut = el("button", { class: "ghost" }, "Sign out");
    signOut.addEventListener("click", () => {
      window.clearTimeout(bootRetryTimer ?? undefined);
      api.logout();
      renderAuth();
    });
    card.append(
      el("div", { class: "meta" }, retry.detail),
      el("div", { class: "meta" }, `Trying again in ${retry.seconds}s. You are still signed in.`),
      el("div", { class: "profile-row" }, retryButton, signOut)
    );
  }

  app.replaceChildren(card);
}

let bootRetryTimer: number | null = null;

async function boot(attempt = 0): Promise<void> {
  window.clearTimeout(bootRetryTimer ?? undefined);
  bootRetryTimer = null;

  if (!api.isAuthenticated) {
    renderAuth();
    return;
  }

  renderBoot(attempt === 0 ? "Connecting…" : "Reconnecting…");

  try {
    await bootstrapSession();
  } catch (error) {
    console.error("Session bootstrap failed:", error);

    // Only the server saying "this login is no longer valid" ends the session.
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      api.logout();
      renderAuth(error.status === 403 ? error.message : "");
      return;
    }

    const seconds = Math.min(30, 3 * 2 ** attempt);
    const again = () => void boot(attempt + 1);
    renderBoot("Can't reach the server.", {
      detail:
        error instanceof TypeError
          ? "No connection — check your internet."
          : error instanceof Error && error.message
            ? error.message
            : "The connection failed.",
      seconds,
      now: again,
    });
    bootRetryTimer = window.setTimeout(again, seconds * 1000);
  }
}

// Coming back online retries at once instead of waiting out the timer.
window.addEventListener("online", () => {
  if (bootRetryTimer !== null) {
    void boot(1);
  }
});

// Notifications are not needed to draw the app; registration runs alongside.
const swReady = registerServiceWorker();
void boot();
