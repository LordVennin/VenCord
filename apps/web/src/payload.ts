import type { AttachmentPointer } from "./attachments.ts";

// Structured plaintext carried inside the ratchet. Versioned so future kinds
// (reactions, edits, …) can be added without breaking older clients.
// When present, `group` marks the message as belonging to a group
// conversation. It travels INSIDE the ratchet, so the grouping a recipient
// displays is authenticated by the sender — the server can neither invent nor
// redirect it. The name rides along so a member who was just added can label
// the conversation before their next roster fetch.
export type GroupTag = { id: string; name: string };

// A reply's quoted context travels INSIDE the reply, so the quote renders
// even on a device that never received the original (history is per-device).
// id is null when the quoted message predates message ids.
export type QuoteRef = { id: string | null; sender: string; snippet: string };

// Reacting with a custom emote always inlines image bytes so every client
// can render something. Small emotes inline at full quality; larger ones
// (animated GIFs) inline a downscaled poster frame and carry owner+emoteId,
// which recipients use to fetch the full-resolution original from the
// server (emote images live server-side by design, like avatars — only the
// reaction itself, i.e. which message it decorates, is end-to-end encrypted).
export type ReactionEmote = { name: string; mimeType: string; dataB64: string; owner?: string; emoteId?: string };

export type MessagePayload =
  | { v: 1; kind: "text"; id?: string; text: string; replyTo?: QuoteRef; group?: GroupTag }
  | { v: 1; kind: "attachment"; id?: string; attachment: AttachmentPointer; caption?: string; group?: GroupTag }
  // Reaction to a message by its id; remove retracts the sender's reaction.
  | { v: 1; kind: "reaction"; target: string; emoji?: string; emote?: ReactionEmote; remove?: boolean; group?: GroupTag }
  // The sender rewrites their own earlier message's text. Recipients verify
  // the editor IS the original sender before applying.
  | { v: 1; kind: "edit"; target: string; text: string; group?: GroupTag }
  // The sender deletes their own earlier message everywhere: recipients
  // replace their local copy with a tombstone (same authorship check).
  | { v: 1; kind: "retract"; target: string; group?: GroupTag }
  // Pin/unpin a message for the whole conversation — anyone in it may pin.
  | { v: 1; kind: "pin"; target: string; remove?: boolean; group?: GroupTag }
  // Announces that the sender started a voice call in this conversation
  // (or, as the last one out, that it ended) — authenticated by the ratchet
  // like any message; the server learns nothing.
  | { v: 1; kind: "call"; action: "start" | "end"; group?: GroupTag }
  // Carries no user content; its prekey envelope makes the receiving client
  // promote a freshly bootstrapped session (automatic session reset).
  | { v: 1; kind: "control"; action: "session-reset" };

export function encodePayload(payload: MessagePayload): string {
  return JSON.stringify(payload);
}

// Messages sent before structured payloads existed are bare text — anything
// that doesn't parse as a v1 payload is treated as legacy plain text.
export function decodePayload(plaintext: string): MessagePayload {
  try {
    const parsed = JSON.parse(plaintext) as MessagePayload;

    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.v === 1 &&
      (parsed.kind === "text" ||
        parsed.kind === "attachment" ||
        parsed.kind === "reaction" ||
        parsed.kind === "edit" ||
        parsed.kind === "retract" ||
        parsed.kind === "pin" ||
        parsed.kind === "call" ||
        parsed.kind === "control")
    ) {
      return parsed;
    }
  } catch {
    // fall through to legacy handling
  }

  return { v: 1, kind: "text", text: plaintext };
}
