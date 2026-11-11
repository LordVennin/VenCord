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

      // Only a window that is visible AND focused is really in front of the
      // user. A backgrounded phone app that the OS froze keeps reporting
      // "visible", and trusting that swallowed the notification entirely.
      const inFront = windows.some((client) => client.visibilityState === "visible" && client.focused);

      if (inFront) {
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

// The browser replaced the push subscription (Firefox does this from time to
// time). Without telling the server, every later push goes to a dead
// endpoint until the app is next opened. The worker has no login session,
// so it hands the server the old endpoint as proof and the new one to use;
// any open page also re-saves through its normal authenticated path.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const old = event.oldSubscription;
      let fresh = event.newSubscription;

      if (!fresh && old && old.options && old.options.applicationServerKey) {
        fresh = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: old.options.applicationServerKey,
        });
      }

      if (old && fresh) {
        await fetch("/api/push/rotate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ oldEndpoint: old.endpoint, subscription: fresh.toJSON() }),
        }).catch(() => {});
      }

      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });

      for (const client of windows) {
        client.postMessage({ type: "push-resubscribed" });
      }
    })()
  );
});
