// Message timestamps. A bare clock time is vague in old history, so the
// stamp carries the date once a message isn't from today ("Sep 12 ·
// 3:04 PM") and the year once it isn't this year. `full` is the complete
// date and time for a hover tooltip. `now` is injectable for tests.

export type MessageStamp = { text: string; full: string };

export function messageStamp(iso: string, now: Date = new Date()): MessageStamp {
  const then = new Date(iso);

  if (Number.isNaN(then.getTime())) {
    return { text: "", full: "" };
  }

  const time = then.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const full = then.toLocaleString([], {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  if (then.toDateString() === now.toDateString()) {
    return { text: time, full };
  }

  const date = then.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(then.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
  return { text: `${date} · ${time}`, full };
}

// Day-separator label: Today / Yesterday / "Friday, Sep 12", with the year
// once the message is from another year.
export function dayLabel(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  if (date.toDateString() === now.toDateString()) {
    return "Today";
  }

  if (date.toDateString() === yesterday.toDateString()) {
    return "Yesterday";
  }

  return date.toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}
