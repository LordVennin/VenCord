import assert from "node:assert/strict";
import { test } from "node:test";
import { dayLabel, messageStamp } from "./timestamps.ts";

// Fixed "now": Friday Sep 18 2026, 15:00 local time.
const now = new Date(2026, 8, 18, 15, 0, 0);
const at = (y: number, m: number, d: number, h = 10, min = 5) => new Date(y, m, d, h, min).toISOString();

test("today's messages show only the time, without seconds", () => {
  const stamp = messageStamp(at(2026, 8, 18, 10, 5), now);
  assert.match(stamp.text, /^10:05/);
  assert.doesNotMatch(stamp.text, /10:05:\d\d/);
  assert.doesNotMatch(stamp.text, /Sep/);
});

test("older messages this year carry the month and day", () => {
  const stamp = messageStamp(at(2026, 8, 12), now);
  assert.match(stamp.text, /Sep 12 · 10:05/);
  assert.doesNotMatch(stamp.text, /2026/);
});

test("messages from another year carry the year too", () => {
  const stamp = messageStamp(at(2025, 11, 24), now);
  assert.match(stamp.text, /Dec 24, 2025 · 10:05/);
});

test("the hover text is the complete date and time", () => {
  const stamp = messageStamp(at(2025, 11, 24), now);
  assert.match(stamp.full, /Wednesday/);
  assert.match(stamp.full, /December 24, 2025/);
  assert.match(stamp.full, /10:05/);
});

test("invalid timestamps render as empty rather than 'Invalid Date'", () => {
  assert.deepEqual(messageStamp("not a date", now), { text: "", full: "" });
});

test("day separators: Today, Yesterday, weekday+date, and the year when it differs", () => {
  assert.equal(dayLabel(at(2026, 8, 18), now), "Today");
  assert.equal(dayLabel(at(2026, 8, 17), now), "Yesterday");
  assert.match(dayLabel(at(2026, 8, 12), now), /^Saturday, Sep 12$/);
  assert.match(dayLabel(at(2025, 11, 24), now), /^Wednesday, Dec 24, 2025$/);
});
