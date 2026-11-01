// Byte-signature check for uploaded images. The declared Content-Type picks
// how the file will be served back, so the bytes must actually be that
// format — a file that is really HTML (or anything else) labelled image/png
// is refused instead of stored. nosniff at the edge already stops browsers
// from reinterpreting such a file; this keeps it out of the database too.

export type ImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const ascii = (bytes: Uint8Array, start: number, text: string): boolean => {
  if (bytes.length < start + text.length) {
    return false;
  }

  for (let i = 0; i < text.length; i += 1) {
    if (bytes[start + i] !== text.charCodeAt(i)) {
      return false;
    }
  }

  return true;
};

export function sniffImageType(bytes: Uint8Array): ImageMimeType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  if (ascii(bytes, 0, "GIF87a") || ascii(bytes, 0, "GIF89a")) {
    return "image/gif";
  }

  if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WEBP")) {
    return "image/webp";
  }

  return null;
}

// True when the bytes are the declared format. Unknown declared types are
// never a match (callers whitelist first, so this is belt and braces).
export function imageBytesMatch(bytes: Uint8Array, declaredMimeType: string): boolean {
  const actual = sniffImageType(bytes);
  return actual !== null && actual === declaredMimeType.toLowerCase();
}
