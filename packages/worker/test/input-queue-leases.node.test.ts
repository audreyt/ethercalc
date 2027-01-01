// not Bend: deterministic waiters and timers in the isolate scheduler.
import { afterEach, expect, it, vi } from "vite-plus/test";
import { InputQueue } from "../src/lib/input-queue.ts";

afterEach(() => vi.useRealTimers());
const Mi = 1024 * 1024;
const one = async () => 1;

it("charges exactly 2048 overhead, clamps entries at 8 Mi and reserves four times the backlog", async () => {
  vi.useFakeTimers();
  const a = new InputQueue();
  const b = new InputQueue();
  const active = [a.admit(20 * Mi, one), b.admit(4 * Mi - 2048, one)];
  // 64 - 4 = 60; 12 Mi can be held, exactly 4 Mi above the first charge.
  expect(a.admit(4 * Mi - 2047, one)).toBeNull();
  active.push(a.admit(4 * Mi - 2048, one));
  expect(a.admit(0, one)).toBeNull();
  expect(await Promise.all(active)).toEqual([1, 1, 1]);
  vi.runAllTimers();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps one small queue free up to and including 64 Ki and renews at 20 seconds", async () => {
  vi.useFakeTimers();
  const q = new InputQueue();
  const renew = vi.spyOn(q, "renew");
  const free = q.admit(65536 - 2048, one);
  expect(vi.getTimerCount()).toBe(0);
  await free;
  const held = q.admit(65536 - 2047, one);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(19999);
  expect(renew).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(renew).toHaveBeenCalledTimes(2);
  await held;
  expect(vi.getTimerCount()).toBe(0);
});

it("waits behind 128 in flight, but starts the first handler in an idle queue", async () => {
  vi.useFakeTimers();
  const q = new InputQueue();
  const started: number[] = [];
  const requests = Array.from({ length: 130 }, (_, i) => q.admit(1, async () => started.push(i)));
  expect(started).toHaveLength(128);
  const other = new InputQueue().admit(1, async () => started.push(-1));
  expect(started.at(-1)).toBe(-1);
  await Promise.all([...requests, other]);
  expect(started.slice(-3)).toEqual([-1, 128, 129]);
});

it("counts live rooms until lease expiry or explicit abandonment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const holders = Array.from({ length: 4 }, () => new InputQueue());
  const active = holders.map((q) => q.admit(8 * Mi, one));
  const q = new InputQueue();
  expect(q.admit(7 * Mi, one)).toBeNull();
  expect(q.admit(7 * Mi, one)).toBeNull();
  expect(vi.getTimerCount()).toBe(5);
  vi.advanceTimersByTime(1);
  holders[0]!.abandon();
  const after = q.admit(7 * Mi, one);
  expect(after).not.toBeNull();
  await Promise.all([...active, after]);
});
