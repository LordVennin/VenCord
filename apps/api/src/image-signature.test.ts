import assert from "node:assert/strict";
import { test } from "node:test";
import { imageBytesMatch, sniffImageType } from "./image-signature.ts";

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]);
const gif = new TextEncoder().encode("GIF89a\u0001\u0000\u0001\u0000");
const webp = new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ");
const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

test("recognises the four accepted image formats", () => {
  assert.equal(sniffImageType(png), "image/png");
  assert.equal(sniffImageType(jpeg), "image/jpeg");
  assert.equal(sniffImageType(gif), "image/gif");
  assert.equal(sniffImageType(webp), "image/webp");
});

test("anything else is not an image", () => {
  assert.equal(sniffImageType(html), null);
  assert.equal(sniffImageType(new Uint8Array(0)), null);
  assert.equal(sniffImageType(Uint8Array.from([0x89, 0x50])), null);
  assert.equal(sniffImageType(new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WAVEfmt ")), null);
});

test("declared type must match the bytes", () => {
  assert.equal(imageBytesMatch(png, "image/png"), true);
  assert.equal(imageBytesMatch(png, "image/jpeg"), false);
  assert.equal(imageBytesMatch(html, "image/png"), false);
  assert.equal(imageBytesMatch(jpeg, "IMAGE/JPEG"), true);
  assert.equal(imageBytesMatch(png, "text/html"), false);
});
