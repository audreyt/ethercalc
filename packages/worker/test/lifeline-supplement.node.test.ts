// not Bend: host-side WebSocket lifecycle with a fake clock and local events.
import { expect, it, vi } from "vite-plus/test";
import { forwardUpgrade, LINGER_MS, SOCKET_ID_HEADER } from "../src/lib/ws-lifeline.ts";

it.each(["declined", "not-upgraded", "not-sent", "normal", "immediate", "error"])(
  "releases the standalone socket: %s",
  async (mode) => {
    vi.useFakeTimers();
    try {
      const events = new EventTarget();
      const line = Object.assign(events, {
        accept() {
          events.dispatchEvent(
            Object.assign(new Event(mode === "error" ? "error" : "close"), {
              code: mode === "immediate" ? 1008 : 1000,
            }),
          );
        },
      });
      const socket = {
        accept() {
          if (mode !== "not-sent") throw new Error("sent");
        },
      };
      const first = { webSocket: mode === "declined" ? null : line };
      const second = { webSocket: mode === "not-upgraded" ? null : socket };
      let signal: AbortSignal | undefined;
      let held: Promise<unknown> | undefined;
      const stub = {
        fetch: vi.fn(async (_url: unknown, init: RequestInit) => {
          if (!init.signal) return first;
          signal = init.signal;
          return second;
        }),
      };
      const request = new Request("https://local.test/");
      const response = await forwardUpgrade(
        {
          env: { ETHERCALC_SELF_HOSTED: "1" },
          executionCtx: {
            waitUntil(p) {
              held = p;
            },
          },
        },
        stub as unknown as DurableObjectStub,
        request,
      );
      expect(request.headers.get(SOCKET_ID_HEADER)).toBeTruthy();
      expect(response).toBe(mode === "declined" ? first : second);
      if (mode === "declined" || mode === "not-upgraded") {
        expect(held).toBeUndefined();
        return;
      }
      expect(held).toBeDefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(mode !== "normal");
      await vi.advanceTimersByTimeAsync(LINGER_MS);
      await held;
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  },
);
