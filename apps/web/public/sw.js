// Notification-only service worker.
//
// Two reasons this exists:
//   1. Mobile browsers (Android Chrome especially) throw on the page-level
//      `new Notification()` constructor — notifications are only allowed
//      through a ServiceWorkerRegistration. Without this file, phone testers
//      never saw a single notification.
//   2. Clicking a notification needs to focus an existing tab (or open one)
//      and jump to the right conversation.
//
// It deliberately has NO fetch handler, so nothing is ever cached and a
// redeploy can never be served stale assets.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Web Push wakes this worker when the app is backgrounded or closed. The
// payload carries only the sender's username — never message content — because
// decrypting here would fork the Signal ratchet that the page owns.
//
// userVisibleOnly means every push must produce a visible notification, so
// there is no silent-wake path: if a page is open it syncs and shows the real
// preview, otherwise we show the sender-only notification.
self.addEventListener("push", (event) => {
  let sender = "";
  let group = "";
  let gid = "";

  try {
    const data = event.data ? event.data.json() : {};
    sender = data.sender || "";
    group = data.group || "";
    gid = data.gid || "";
  } catch {
    // A payload-less or unparseable push still deserves a notification.
  }

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });

      for (const client of windows) {
        client.postMessage({ type: "sync-now" });
      }

      const visible = windows.some((client) => client.visibilityState === "visible");

      if (visible) {
        // The page is on screen and will render the message itself; a
        // notification here would duplicate it.
        return;
      }

      // Group messages are titled by the group and tagged by it too, so a
      // busy group collapses into one notification instead of stacking.
      await self.registration.showNotification(group || sender || "Venpoint", {
        body: group && sender ? `${sender} sent a message` : sender ? "sent you a message" : "You have a new message",
        tag: group ? `venpoint-group-${group}` : sender ? `venpoint-${sender}` : "venpoint-new",
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        // Clicking must land in the right conversation: the group when the
        // message was a group message, the sender's DM otherwise.
        data: { username: gid ? "group:" + gid : sender, group },
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const username = event.notification.data && event.notification.data.username;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = windows.find((client) => "focus" in client);

      if (existing) {
        await existing.focus();
        existing.postMessage({ type: "open-conversation", username });
        return;
      }

      // No tab open: launch one deep-linked at the conversation.
      await self.clients.openWindow(username ? `/?chat=${encodeURIComponent(username)}` : "/");
    })()
  );
});
