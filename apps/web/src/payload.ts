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

// Reacting with a custom emote inlines the (small) image bytes — the
// sender's emote library is private, so the recipient can't fetch it.
export type ReactionEmote = { name: string; mimeType: string; dataB64: string };

export type MessagePayload =
  | { v: 1; kind: "text"; id?: string; text: string; replyTo?: QuoteRef; group?: GroupTag }
  | { v: 1; kind: "attachment"; id?: string; attachment: AttachmentPointer; caption?: string; group?: GroupTag }
  // Reaction to a message by its id; remove retracts the sender's reaction.
  | { v: 1; kind: "reaction"; target: string; emoji?: string; emote?: ReactionEmote; remove?: boolean; group?: GroupTag }
  // Announces that the sender started a voice call in this conversation —
  // authenticated by the ratchet like any message; the server learns nothing.
  | { v: 1; kind: "call"; action: "start"; group?: GroupTag }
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
