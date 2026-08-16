import type { ServerResponse } from "node:http";

// Aggressive enough that a client-side stall watchdog (45s) only fires when
// the connection is genuinely dead, and that proxies never see an idle stream.
const HEARTBEAT_INTERVAL_MS = 15_000;

// In-process SSE registry: device id → open event-stream responses. The
// stream carries no message content — only "check your mailbox" pings — so
// a dropped connection can never lose data; the mailbox remains the source
// of truth and the client re-syncs on every (re)connect.
export class DeviceEventBus {
  private readonly subscribers = new Map<string, Set<ServerResponse>>();

  subscribe(deviceId: string, res: ServerResponse): void {
    let set = this.subscribers.get(deviceId);

    if (!set) {
      set = new Set();
      this.subscribers.set(deviceId, set);
    }

    set.add(res);

    const heartbeat = setInterval(() => {
      res.write(": ping\n\n");
    }, HEARTBEAT_INTERVAL_MS);

    res.on("close", () => {
      clearInterval(heartbeat);
      const current = this.subscribers.get(deviceId);
      current?.delete(res);

      if (current && current.size === 0) {
        this.subscribers.delete(deviceId);
      }
    });
  }

  notify(deviceId: string, event: string): void {
    const set = this.subscribers.get(deviceId);

    if (!set) {
      return;
    }

    for (const res of set) {
      res.write(`data: ${JSON.stringify({ event })}\n\n`);
    }
  }
}
