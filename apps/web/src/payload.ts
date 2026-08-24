import type { AttachmentPointer } from "./attachments.ts";

// Structured plaintext carried inside the ratchet. Versioned so future kinds
// (reactions, edits, …) can be added without breaking older clients.
export type MessagePayload =
  | { v: 1; kind: "text"; text: string }
  | { v: 1; kind: "attachment"; attachment: AttachmentPointer; caption?: string }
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
      (parsed.kind === "text" || parsed.kind === "attachment" || parsed.kind === "control")
    ) {
      return parsed;
    }
  } catch {
    // fall through to legacy handling
  }

  return { v: 1, kind: "text", text: plaintext };
}
