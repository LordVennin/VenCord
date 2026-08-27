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
