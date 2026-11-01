// Strip metadata from images before they are encrypted and sent. Photos
// carry EXIF (GPS position, camera serial, timestamps), XMP and IPTC blocks
// that recipients would otherwise receive. The server never sees any of it
// (attachments are end-to-end encrypted); this is about what friends get.
//
// Everything here is lossless container surgery — pixels are untouched:
//   JPEG: drop APP1 (Exif/XMP), APP13 (IPTC), COM; keep APP2 ICC colour
//         profiles and APP14 Adobe markers (they affect rendering). The
//         EXIF orientation tag is the one field recipients need (phone
//         photos rely on it), so it is re-emitted in a minimal Exif block.
//   PNG:  drop text/time/EXIF chunks; keep everything that affects
//         decoding or colour, including animation chunks.
//   WebP: drop EXIF/XMP chunks from the RIFF container and clear their
//         flag bits in VP8X.
// GIF has no metadata slot worth stripping. Anything unrecognised is
// returned unchanged.

const JPEG_KEEP_APP = new Set([0xe2 /* APP2 ICC */, 0xee /* APP14 Adobe */]);

function readExifOrientation(app1: Uint8Array): number | null {
  // app1 = segment payload after the length field: "Exif\0\0" + TIFF.
  if (app1.length < 14 || String.fromCharCode(...app1.subarray(0, 4)) !== "Exif") {
    return null;
  }

  const tiff = app1.subarray(6);
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;

  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) {
    return null;
  }

  const ifdOffset = view.getUint32(4, little);

  if (ifdOffset + 2 > tiff.length) {
    return null;
  }

  const count = view.getUint16(ifdOffset, little);

  for (let i = 0; i < count; i += 1) {
    const entry = ifdOffset + 2 + i * 12;

    if (entry + 12 > tiff.length) {
      return null;
    }

    if (view.getUint16(entry, little) === 0x0112) {
      const value = view.getUint16(entry + 8, little);
      return value >= 1 && value <= 8 ? value : null;
    }
  }

  return null;
}

function minimalExifApp1(orientation: number): Uint8Array {
  // FF E1, length, "Exif\0\0", TIFF header (big-endian), one IFD entry
  // (Orientation, SHORT, 1, value), next-IFD = 0.
  const payload = new Uint8Array(6 + 8 + 2 + 12 + 4);
  payload.set([0x45, 0x78, 0x69, 0x66, 0, 0], 0);
  payload.set([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8], 6);
  const view = new DataView(payload.buffer);
  view.setUint16(14, 1);
  view.setUint16(16, 0x0112);
  view.setUint16(18, 3);
  view.setUint32(20, 1);
  view.setUint16(24, orientation);
  view.setUint32(28, 0);
  const segment = new Uint8Array(4 + payload.length);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  new DataView(segment.buffer).setUint16(2, payload.length + 2);
  segment.set(payload, 4);
  return segment;
}

export function stripJpegMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return bytes;
  }

  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  let orientation: number | null = null;
  let offset = 2;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      return bytes; // not a well-formed marker stream; leave it alone
    }

    const marker = bytes[offset + 1];

    if (marker === 0xda) {
      // Start of scan: entropy-coded data follows to the end. Keep all of it.
      parts.push(bytes.subarray(offset));
      break;
    }

    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) {
      parts.push(bytes.subarray(offset, offset + 2));
      offset += 2;
      continue;
    }

    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];

    if (length < 2 || offset + 2 + length > bytes.length) {
      return bytes;
    }

    const segment = bytes.subarray(offset, offset + 2 + length);
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const isComment = marker === 0xfe;

    if (marker === 0xe1 && orientation === null) {
      orientation = readExifOrientation(segment.subarray(4));
    }

    if (isComment || (isApp && !JPEG_KEEP_APP.has(marker) && marker !== 0xe0)) {
      // dropped: Exif/XMP (APP1), IPTC/Photoshop (APP13), other APPn, COM
    } else {
      parts.push(segment);
    }

    offset += 2 + length;
  }

  if (orientation !== null && orientation !== 1) {
    // Re-insert right after SOI (and after APP0 JFIF if present).
    const insertAt = parts.length > 1 && parts[1][1] === 0xe0 ? 2 : 1;
    parts.splice(insertAt, 0, minimalExifApp1(orientation));
  }

  return concat(parts);
}

const PNG_DROP = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);

export function stripPngMetadata(bytes: Uint8Array): Uint8Array {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  if (bytes.length < 8 || sig.some((b, i) => bytes[i] !== b)) {
    return bytes;
  }

  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let offset = 8;

  while (offset + 12 <= bytes.length) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const end = offset + 12 + length;

    if (end > bytes.length) {
      return bytes;
    }

    if (!PNG_DROP.has(type)) {
      parts.push(bytes.subarray(offset, end));
    }

    offset = end;

    if (type === "IEND") {
      break;
    }
  }

  return concat(parts);
}

export function stripWebpMetadata(bytes: Uint8Array): Uint8Array {
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));

  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WEBP") {
    return bytes;
  }

  const chunks: Uint8Array[] = [];
  let offset = 12;
  let dropped = false;

  while (offset + 8 <= bytes.length) {
    const type = tag(offset);
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset + 4, 4).getUint32(0, true);
    const padded = length + (length % 2);
    const end = Math.min(offset + 8 + padded, bytes.length);

    if (type === "EXIF" || type === "XMP ") {
      dropped = true;
    } else {
      chunks.push(bytes.subarray(offset, end));
    }

    offset = end;
  }

  if (!dropped) {
    return bytes;
  }

  const body = concat(chunks);

  if (body.length >= 8 && String.fromCharCode(...body.subarray(0, 4)) === "VP8X") {
    body[8] &= ~0x0c; // clear the EXIF (bit 3) and XMP (bit 2) flags
  }

  const out = new Uint8Array(12 + body.length);
  out.set(bytes.subarray(0, 4), 0);
  new DataView(out.buffer).setUint32(4, 4 + body.length, true);
  out.set(bytes.subarray(8, 12), 8);
  out.set(body, 12);
  return out;
}

export function stripImageMetadata(bytes: Uint8Array, mimeType: string): Uint8Array {
  switch (mimeType.toLowerCase()) {
    case "image/jpeg":
      return stripJpegMetadata(bytes);
    case "image/png":
      return stripPngMetadata(bytes);
    case "image/webp":
      return stripWebpMetadata(bytes);
    default:
      return bytes;
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;

  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }

  return out;
}
