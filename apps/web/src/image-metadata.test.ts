import assert from "node:assert/strict";
import { test } from "node:test";
import { stripImageMetadata, stripJpegMetadata, stripPngMetadata, stripWebpMetadata } from "./image-metadata.ts";

const seg = (marker: number, payload: Uint8Array) => {
  const s = new Uint8Array(4 + payload.length);
  s[0] = 0xff; s[1] = marker; s[2] = (payload.length + 2) >> 8; s[3] = (payload.length + 2) & 0xff; s.set(payload, 4);
  return s;
};
const cat = (...parts: Uint8Array[]) => { const o = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let a = 0; for (const p of parts) { o.set(p, a); a += p.length; } return o; };
const text = (s: string) => new TextEncoder().encode(s);
const markers = (b: Uint8Array) => { const out: number[] = []; let o = 2; while (o + 4 <= b.length) { const m = b[o + 1]; out.push(m); if (m === 0xda) break; o += 2 + ((b[o + 2] << 8) | b[o + 3]); } return out; };

// A little-endian Exif with GPS IFD pointer and Orientation=6, plus a bogus "serial".
function exifWithGps(orientation: number): Uint8Array {
  const tiff = new Uint8Array(8 + 2 + 3 * 12 + 4);
  const v = new DataView(tiff.buffer);
  tiff.set([0x49, 0x49, 0x2a, 0]); v.setUint32(4, 8, true);
  v.setUint16(8, 3, true);
  // Orientation
  v.setUint16(10, 0x0112, true); v.setUint16(12, 3, true); v.setUint32(14, 1, true); v.setUint16(18, orientation, true);
  // GPS IFD pointer (0x8825)
  v.setUint16(22, 0x8825, true); v.setUint16(24, 4, true); v.setUint32(26, 1, true); v.setUint32(30, 999, true);
  // Make (ASCII) pointing nowhere in particular
  v.setUint16(34, 0x010f, true); v.setUint16(36, 2, true); v.setUint32(38, 4, true); tiff.set(text("ACME"), 42);
  return cat(text("Exif\0\0"), tiff);
}

test("JPEG: Exif/XMP/IPTC/comments dropped, JFIF + ICC + frame kept, pixels intact, orientation re-emitted", () => {
  const soi = Uint8Array.from([0xff, 0xd8]);
  const jfif = seg(0xe0, text("JFIF\0\u0001\u0001"));
  const exif = seg(0xe1, exifWithGps(6));
  const xmp = seg(0xe1, text("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>"));
  const icc = seg(0xe2, text("ICC_PROFILE\0colourstuff"));
  const iptc = seg(0xed, text("Photoshop 3.0\0secret"));
  const com = seg(0xfe, text("taken at home"));
  const dqt = seg(0xdb, new Uint8Array(65));
  const sof = seg(0xc0, new Uint8Array(15));
  const scan = cat(Uint8Array.from([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]), text("ENTROPY-CODED-PIXELS"), Uint8Array.from([0xff, 0xd9]));
  const input = cat(soi, jfif, exif, xmp, icc, iptc, com, dqt, sof, scan);
  const out = stripJpegMetadata(input);
  const kinds = markers(out);
  assert.deepEqual(kinds, [0xe0, 0xe1, 0xe2, 0xdb, 0xc0, 0xda], `markers after strip: ${kinds.map((m) => m.toString(16))}`);
  const asText = new TextDecoder("latin1").decode(out);
  assert.ok(!asText.includes("ACME") && !asText.includes("xmpmeta") && !asText.includes("secret") && !asText.includes("taken at home"));
  assert.ok(asText.includes("ICC_PROFILE") && asText.endsWith("ENTROPY-CODED-PIXELS\xff\xd9"));
  // The surviving APP1 is our minimal Exif: Orientation=6 only, 30 bytes payload.
  const app1At = 2 + jfif.length;
  assert.equal(out[app1At + 1], 0xe1);
  const len = (out[app1At + 2] << 8) | out[app1At + 3];
  assert.equal(len, 34); // 32 payload bytes + the 2-byte length field
  const dv = new DataView(out.buffer, out.byteOffset + app1At + 4 + 6);
  assert.equal(dv.getUint16(8), 1); // one entry
  assert.equal(dv.getUint16(10), 0x0112);
  assert.equal(dv.getUint16(18), 6);
});

test("JPEG: orientation 1 (or none) means no Exif is written back at all", () => {
  const input = cat(Uint8Array.from([0xff, 0xd8]), seg(0xe1, exifWithGps(1)), seg(0xdb, new Uint8Array(65)), Uint8Array.from([0xff, 0xda, 0, 2, 0xff, 0xd9]));
  assert.deepEqual(markers(stripJpegMetadata(input)), [0xdb, 0xda]);
});

test("JPEG: malformed streams are returned unchanged", () => {
  const junk = text("\xff\xd8not really");
  assert.equal(stripJpegMetadata(junk), junk);
  assert.equal(stripImageMetadata(text("hello"), "image/jpeg").length, 5);
});

const pngChunk = (type: string, data: Uint8Array) => { const c = new Uint8Array(12 + data.length); new DataView(c.buffer).setUint32(0, data.length); c.set(text(type), 4); c.set(data, 8); c.set([1, 2, 3, 4], 8 + data.length); return c; };

test("PNG: text, time and eXIf chunks dropped; IHDR/PLTE/IDAT/IEND and animation kept in order", () => {
  const input = cat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", new Uint8Array(13)), pngChunk("tEXt", text("Comment\0home")), pngChunk("eXIf", text("II*\0gps")), pngChunk("acTL", new Uint8Array(8)), pngChunk("PLTE", new Uint8Array(6)), pngChunk("iTXt", text("XML:com.adobe.xmp\0\0\0\0\0<x/>")), pngChunk("tIME", new Uint8Array(7)), pngChunk("IDAT", text("PIXELS")), pngChunk("zTXt", text("k\0\0z")), pngChunk("IEND", new Uint8Array(0)));
  const out = stripPngMetadata(input);
  const types: string[] = []; let o = 8; while (o + 12 <= out.length) { const l = new DataView(out.buffer, out.byteOffset + o).getUint32(0); types.push(String.fromCharCode(...out.subarray(o + 4, o + 8))); o += 12 + l; }
  assert.deepEqual(types, ["IHDR", "acTL", "PLTE", "IDAT", "IEND"]);
  assert.ok(new TextDecoder("latin1").decode(out).includes("PIXELS"));
  assert.ok(!new TextDecoder("latin1").decode(out).includes("gps"));
});

const riff = (type: string, data: Uint8Array) => { const padded = data.length + (data.length % 2); const c = new Uint8Array(8 + padded); c.set(text(type), 0); new DataView(c.buffer).setUint32(4, data.length, true); c.set(data, 8); return c; };

test("WebP: EXIF and XMP chunks removed, RIFF size fixed, VP8X flags cleared; untouched when none present", () => {
  const vp8x = new Uint8Array(10); vp8x[0] = 0x0c | 0x10; // EXIF+XMP+alpha flags
  const body = cat(riff("VP8X", vp8x), riff("EXIF", text("II*\0gps-here")), riff("VP8 ", text("PIXELS!")), riff("XMP ", text("<x:xmpmeta/>")));
  const input = new Uint8Array(12 + body.length); input.set(text("RIFF"), 0); new DataView(input.buffer).setUint32(4, 4 + body.length, true); input.set(text("WEBP"), 8); input.set(body, 12);
  const out = stripWebpMetadata(input);
  const s = new TextDecoder("latin1").decode(out);
  assert.ok(s.includes("PIXELS!") && !s.includes("gps-here") && !s.includes("xmpmeta"));
  assert.equal(new DataView(out.buffer).getUint32(4, true), out.length - 8);
  assert.equal(out[12 + 8] & 0x0c, 0);
  assert.equal(out[12 + 8] & 0x10, 0x10); // alpha flag preserved
  const clean = cat(text("RIFF"), Uint8Array.from([0, 0, 0, 0]), text("WEBP"), riff("VP8 ", text("PIXELS!")));
  assert.equal(stripWebpMetadata(clean), clean);
});

test("other types pass through untouched", () => {
  const gif = text("GIF89a....");
  assert.equal(stripImageMetadata(gif, "image/gif"), gif);
  assert.equal(stripImageMetadata(gif, "video/mp4"), gif);
});
