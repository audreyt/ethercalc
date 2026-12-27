import { describe, expect, it } from "vite-plus/test";
import { orderMutationTests } from "./mutation-order.ts";

const spec = (name: string) => ({ moduleId: `/worker/test/${name}.node.test.ts` });

describe("Worker mutation scheduling", () => {
  it("puts the current contract first without dropping or rewriting selected cases", () => {
    const room = spec("room");
    const commands = spec("command-limits");
    const first = { ...spec("command-budget"), testIds: ["a"] };
    const second = { ...spec("command-budget"), testIds: ["b"] };
    const selected = Object.freeze([room, first, commands, second]);

    expect(orderMutationTests(selected, ["/worker/src/lib/command-limits.ts"])).toEqual([
      commands,
      first,
      second,
      room,
    ]);
    expect(orderMutationTests(selected, ["/worker/src/room.ts"])).toEqual([
      room,
      first,
      second,
      commands,
    ]);
  });

  it("distinguishes the handler and library contracts for the same basename", () => {
    const lib = spec("lib-cron");
    const handler = spec("cron-handler");
    expect(orderMutationTests([handler, lib], ["C:\\worker\\src\\lib\\cron.ts"])).toEqual([
      lib,
      handler,
    ]);
    expect(orderMutationTests([lib, handler], ["/worker/src/handlers/cron.ts"])).toEqual([
      handler,
      lib,
    ]);
  });

  it("orders unfamiliar files deterministically before broad consumers without adding tests", () => {
    const selected = [spec("routes-rooms"), spec("z"), spec("a"), spec("room")];
    const expected = [spec("a"), spec("z"), spec("room"), spec("routes-rooms")];
    expect(orderMutationTests(selected)).toEqual(expected);
    expect(orderMutationTests([...selected].reverse(), ["/worker/src/lib/missing.ts"])).toEqual(
      expected,
    );
  });
});
