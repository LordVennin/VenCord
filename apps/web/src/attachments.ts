import { arrayBufferToBase64, base64ToArrayBuffer } from "./b64.ts";

// Attachment encryption, Signal-style: each file gets a one-off AES-256-GCM
// key. Ciphertext goes to the server's blob store; the key, IV, and a hash
// of the ciphertext travel inside the ratchet-encrypted message, so only the
// message's recipients can read the file and the server cannot substitute
// its contents unnoticed.

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export type AttachmentPointer = {
  blobId: string;
  key: string;
  iv: string;
  hash: string;
  name: string;
  mimeType: string;
  size: number;
  expiresAt?: string;
  // Image dimensions, captured at send time so the receiving UI can reserve
  // exact layout space before the image loads — without this, async preview
  // loads reflow the conversation and destroy the scroll position.
  width?: number;
  height?: number;
  // Sender marked this as a spoiler: render blurred until clicked.
  spoiler?: boolean;
  // Sent from the emote library: render as a compact sticker, without the
  // filename/download chrome of a regular file.
  sticker?: boolean;
  // Several images sent together: each is still its own message (older
  // clients show them one by one), but clients that know this field box
  // the run into one album bubble with a gallery viewer.
  album?: { id: string; index: number; count: number };
};

export async function readImageDimensions(file: Blob): Promise<{ width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const dimensions = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return dimensions;
  } catch {
    return null;
  }
}

export type EncryptedAttachment = {
  ciphertext: ArrayBuffer;
  key: string;
  iv: string;
  hash: string;
};

export async function encryptAttachment(bytes: ArrayBuffer): Promise<EncryptedAttachment> {
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes);
  const hash = await crypto.subtle.digest("SHA-256", ciphertext);

  return {
    ciphertext,
    key: arrayBufferToBase64(keyBytes.buffer),
    iv: arrayBufferToBase64(iv.buffer),
    hash: arrayBufferToBase64(hash),
  };
}

export async function decryptAttachment(
  ciphertext: ArrayBuffer,
  keyBase64: string,
  ivBase64: string,
  expectedHashBase64: string
): Promise<ArrayBuffer> {
  const actualHash = arrayBufferToBase64(await crypto.subtle.digest("SHA-256", ciphertext));

  if (actualHash !== expectedHashBase64) {
    throw new Error("Attachment integrity check failed: ciphertext does not match the hash the sender committed to.");
  }

  const key = await crypto.subtle.importKey("raw", base64ToArrayBuffer(keyBase64), { name: "AES-GCM" }, false, ["decrypt"]);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(base64ToArrayBuffer(ivBase64)) }, key, ciphertext);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
