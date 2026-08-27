import type { IncomingMessage, ServerResponse } from "node:http";

export type MailWaiter = {
  promise: Promise<void>;
  cancel: () => void;
};

// Aggressive enough that a client-side stall watchdog (45s) only fires when
// the connection is genuinely dead, and that proxies never see an idle stream.
const HEARTBEAT_INTERVAL_MS = 15_000;

// In-process SSE registry: device id → open event-stream responses. The
// stream carries no message content — only "check your mailbox" pings — so
// a dropped connection can never lose data; the mailbox remains the source
// of truth and the client re-syncs on every (re)connect.
export class DeviceEventBus {
  private readonly subscribers = new Map<string, Set<ServerResponse>>();
  private readonly mailWaiters = new Map<string, Set<() => void>>();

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

  // A device with an open stream (or a parked long-poll) will pick the message
  // up within milliseconds and raise its own notification, so it needs no push.
  // Push is for devices that are backgrounded or closed.
  isConnected(deviceId: string): boolean {
    return (this.subscribers.get(deviceId)?.size ?? 0) > 0 || (this.mailWaiters.get(deviceId)?.size ?? 0) > 0;
  }

  notify(deviceId: string, event: string): void {
    const set = this.subscribers.get(deviceId);

    if (set) {
      for (const res of set) {
        res.write(`data: ${JSON.stringify({ event })}\n\n`);
      }
    }

    const waiters = this.mailWaiters.get(deviceId);

    if (waiters) {
      this.mailWaiters.delete(deviceId);

      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  // Long-poll support: resolves when mail arrives for the device, the
  // timeout elapses, or the client disconnects — whichever happens first.
  // Callers create the waiter BEFORE querying the mailbox so an enqueue
  // landing between query and wait can never be missed.
  createMailWaiter(deviceId: string, timeoutMs: number, req: IncomingMessage): MailWaiter {
    let settle: () => void = () => undefined;
    let timer: NodeJS.Timeout | undefined;

    const promise = new Promise<void>((resolvePromise) => {
      settle = resolvePromise;
    });

    const resolver = () => {
      cleanup();
      settle();
    };

    const cleanup = () => {
      clearTimeout(timer);
      req.off("close", resolver);
      const set = this.mailWaiters.get(deviceId);
      set?.delete(resolver);

      if (set && set.size === 0) {
        this.mailWaiters.delete(deviceId);
      }
    };

    let set = this.mailWaiters.get(deviceId);

    if (!set) {
      set = new Set();
      this.mailWaiters.set(deviceId, set);
    }

    set.add(resolver);
    timer = setTimeout(resolver, timeoutMs);
    req.on("close", resolver);

    return { promise, cancel: resolver };
  }
}
