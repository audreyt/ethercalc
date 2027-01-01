// not Bend: DO alarms, wait order and persisted index transitions.
import { afterEach, expect, it, vi } from "vite-plus/test";
import { HousekeepingQueue } from "../src/lib/housekeeping.ts";
import { liveRoomCount, resetLiveRooms } from "../src/lib/live-rooms.ts";
import type { Env } from "../src/env.ts";

afterEach(() => {
  vi.useRealTimers();
  resetLiveRooms();
});

it("persists one due record per room, batches eight visits and retries failures one hour later", async () => {
  const now = 1700000000000;
  const hour = 3600000;
  const due = (at: number, id: string) => `due:${String(at).padStart(16, "0")}:${id}`;
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const setAlarm = vi.fn((at: number) => {
    alarm = at;
  });
  const list = vi.fn(
    ({ prefix, end, limit }: { prefix: string; end?: string; limit: number }) =>
      new Map(
        [...data]
          .sort()
          .filter(([key]) => key.startsWith(prefix) && (!end || key < end))
          .slice(0, limit),
      ),
  );
  const storage = {
    get: (key: string) => data.get(key),
    put: (values: Record<string, unknown>) =>
      Object.entries(values).forEach(([key, v]) => data.set(key, v)),
    delete: (keys: string[]) => keys.forEach((k) => data.delete(k)),
    list,
    getAlarm: () => alarm,
    setAlarm,
  } as unknown as DurableObjectStorage;
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const env = {
    ETHERCALC_SINGLE_PROCESS: "1",
    ROOM: {
      idFromString: (id: string) => id,
      get: () => ({ fetch }),
    },
  } as unknown as Env;
  const queue = new HousekeepingQueue(storage, env);
  await queue.run();
  expect(setAlarm).not.toHaveBeenCalled();
  for (const id of "abcdefghi") await queue.add(id);
  vi.setSystemTime(now + 10);
  await queue.add("a");
  expect(data.size).toBe(18);
  expect(data.get("room:a")).toBe(true);
  expect(data.get(due(now + hour, "a"))).toBe("a");
  expect(setAlarm.mock.calls).toStrictEqual([[now + hour]]);
  vi.setSystemTime(now + hour);
  fetch.mockRejectedValueOnce(new Error("offline"));
  await queue.run();
  expect(fetch).toHaveBeenCalledTimes(8);
  expect(fetch).toHaveBeenCalledWith("https://do.local/_do/housekeep", { method: "POST" });
  expect(list.mock.calls.slice(-2)).toStrictEqual([
    [{ prefix: "due:", end: due(now + hour + 1, ""), limit: 8 }],
    [{ prefix: "due:", limit: 1 }],
  ]);
  expect(alarm).toBe(now + hour + 1);
  expect(liveRoomCount()).toBe(1);
  expect(data.size).toBe(4);
  vi.setSystemTime(now + hour + 1);
  await queue.run();
  expect(alarm).toBe(now + 2 * hour);
  expect([...data.keys()].sort()).toEqual([due(now + 2 * hour, "a"), "room:a"]);
  vi.setSystemTime(now + 2 * hour);
  await queue.run();
  expect(data.size).toBe(0);
});
