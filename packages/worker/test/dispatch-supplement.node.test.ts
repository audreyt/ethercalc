// not Bend: check asynchronous host adapters using only local fake responses.
import { expect, it, vi } from "vite-plus/test";
import type { Env } from "../src/env.ts";
import {
  doFetch,
  bufferedResponse,
  ACCESS_UNAVAILABLE_HEADER,
  RoomBusyError,
  shareRefusedResponse,
  errandOf,
  paceRoomVisit,
  ROOM_VISITS_PER_TURN,
  recountRoomSockets,
  SHARE_RETRY_MS,
} from "../src/lib/do-dispatch.ts";
import { asErrand, LIVE_ROOM_MS, noteRoomSockets, resetLiveRooms } from "../src/lib/live-rooms.ts";
import { allowsCloneNavigation } from "../src/lib/clone-navigation.ts";

function local(fetch: () => Promise<Response>): Env {
  return {
    ROOM: { idFromName: String, idFromString: String, get: () => ({ fetch }) },
  } as unknown as Env;
}

it("keeps response metadata when body transport fails", async () => {
  const error = new Error("disconnected");
  const stream = new ReadableStream({
    start(c) {
      c.error(error);
    },
  });
  const copy = await bufferedResponse(new Response(stream, { status: 503 }));
  expect(copy.status).toBe(503);
  await expect(copy.text()).rejects.toThrow("disconnected");
  expect(errandOf(new Request("https://local.test"))).toBeUndefined();
  expect(allowsCloneNavigation("none", "navigate", "prefetch")).toBe(false);
});

it("does not dispatch more than one turn of workbook work synchronously", async () => {
  vi.useFakeTimers();
  try {
    const all = Array.from({ length: ROOM_VISITS_PER_TURN + 2 }, () => paceRoomVisit());
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2);
    await vi.runAllTimersAsync();
    await Promise.all(all);
  } finally {
    vi.useRealTimers();
  }
});

it("uses the next lease to retry reads, never a write", async () => {
  vi.useFakeTimers();
  try {
    const fetch = vi
      .fn(async () => new Response("ready"))
      .mockResolvedValueOnce(shareRefusedResponse());
    const env = local(fetch);
    const pending = asErrand({ client: "book", kind: "read" }, () =>
      doFetch(env, "one", "/_do/log"),
    );
    await vi.advanceTimersByTimeAsync(SHARE_RETRY_MS);
    expect(await (await pending).text()).toBe("ready");
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch.mockResolvedValueOnce(shareRefusedResponse());
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    await expect(
      asErrand({ client: "book", kind: "write" }, () =>
        doFetch(env, "one", "/_do/commands", { method: "POST", body }),
      ),
    ).rejects.toBeInstanceOf(RoomBusyError);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("stops a read at the lease deadline and handles unavailable dependencies", async () => {
  const env = local(async () => shareRefusedResponse());
  vi.useFakeTimers();
  try {
    const pending = asErrand({ client: "book", kind: "read" }, () =>
      doFetch(env, "one", "/_do/log"),
    );
    const assertion = expect(pending).rejects.toBeInstanceOf(RoomBusyError);
    await vi.advanceTimersByTimeAsync(LIVE_ROOM_MS);
    await assertion;
    const blocked = local(
      async () => new Response(null, { headers: { [ACCESS_UNAVAILABLE_HEADER]: "1" } }),
    );
    await expect(doFetch(blocked, "one", "/_do/log")).rejects.toBeInstanceOf(RoomBusyError);
  } finally {
    vi.useRealTimers();
  }
});

it("recounts independent rooms even if one is unavailable", async () => {
  resetLiveRooms();
  try {
    const fetch = vi.fn(async () => new Response("ok")).mockRejectedValueOnce(new Error("offline"));
    const env = { ...local(fetch), ETHERCALC_LIVE_ROOM_LIMIT: "5" };
    for (const id of ["a", "b"]) noteRoomSockets(env, id, 1, false, Date.now() - 2 * LIVE_ROOM_MS);
    expect(await Promise.all(recountRoomSockets(env))).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    resetLiveRooms();
  }
});
