// not Bend: host timers, Web APIs and isolate accounting.
import { it, expect, vi, afterEach } from "vite-plus/test";
import * as L from "../src/lib/live-rooms.ts";
import {
  InputQueue,
  INPUT_QUEUE_LEASE_MS,
  MAX_INPUT_CHARGE_CHARS,
} from "../src/lib/input-queue.ts";
import * as B from "../src/lib/snapshot-budget.ts";
import { chargeExport, withExportHold } from "../src/lib/export-budget.ts";
import { isRoomCreationRoute } from "../src/lib/room-create-limit.ts";
import { identityCookie } from "../src/lib/session-middleware.ts";
import { isUnsafeUrlValue } from "../src/lib/html-sanitize.ts";
import {
  parseAuthBody,
  isUnsafeClientData,
  isUnsafeCbor,
  isUnsafeAuthenticatorData,
} from "../src/lib/webauthn-input.ts";
const env = { ETHERCALC_LIVE_ROOM_LIMIT: "32" };
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  L.resetLiveRooms();
});
it("groups public addresses and gives anonymous requests separate shares", () => {
  const id = (headers: Record<string, string>) => L.requestClient(env, new Headers(headers));
  expect(id({})).not.toBe(id({}));
  expect(id({ "CF-Connecting-IP": "192.0.2.1" })).toBe("192.0.2.1");
  expect(id({ "X-Forwarded-For": "192.0.2.1" })).toBe("xff:192.0.2.1");
  expect(id({ "X-Forwarded-For": "10.1.2.3" })).not.toMatch(/^xff/);
  const token = "example".repeat(8);
  expect(
    L.requestClient(
      { ...env, ETHERCALC_MIGRATE_TOKEN: token },
      new Headers({ Authorization: `Bearer ${token}` }),
    ),
  ).toBeUndefined();
  expect(isRoomCreationRoute("POST", "/=book.xlsx")).toBe(true);
  expect(isRoomCreationRoute("POST", "/_/=book/tsv")).toBe(true);
  expect(
    identityCookie({ req: { query: () => "" } } as unknown as Parameters<typeof identityCookie>[0]),
  ).toBeNull();
  expect(isUnsafeUrlValue("dir//item")).toBe(true);
});
it("balances reservations and expires older charges without double counting peers", () => {
  const read = { client: "a", kind: "read" } as const;
  L.noteRoomClients("one", ["a", "b"]);
  L.noteRoomClients("two", ["a"]);
  expect(L.lightestClient(["a", "b"])).toBe("b");
  L.asErrand(read, () => {
    expect(L.admitRoom(env, "one", 0)).toBe(true);
    let n = 0;
    while (n < 32 && L.admitRoom(env, String(n), 0)) n++;
    expect(n).toBeLessThan(30);
    expect(n).toBeGreaterThan(1);
    expect(L.admitRoom(env, "0", 1)).toBe(true);
    L.admitRoom(env, "two", 1);
    L.noteRoomClients("one", []);
    L.noteRoomClients("two", []);
    expect(L.admitRoom(env, "next", L.LIVE_ROOM_MS + 2)).toBe(true);
  });
  L.resetLiveRooms();
  const large = { ETHERCALC_LIVE_ROOM_LIMIT: "6000" };
  L.asErrand(read, () => {
    for (let n = 0; n < L.MAX_CLIENT_ROOMS; n++)
      if (!L.admitRoom(large, String(n), 0)) throw Error(String(n));
    expect(L.admitRoom(large, "later", 0)).toBe(false);
    expect(L.admitRoom(large, "0", 1)).toBe(true);
    expect(L.admitRoom(large, "0", L.LIVE_ROOM_MS)).toBe(true);
  });
  L.asErrand({ client: "b", kind: "write" }, () =>
    expect(L.admitRoom(large, "later", 0)).toBe(true),
  );
});
it("spaces alarms by client and releases slots at the lease boundary", () => {
  expect(L.alarmSlot({}, 0)).toBe(0);
  expect(L.alarmSlot(env, 1)).toBe(1);
  expect(L.alarmSlot(env, 1)).toBe(1 + L.LIVE_ROOM_MS);
  expect(L.alarmSlot(env, 90000)).toBe(90000);
  L.lendRoom("x", 1);
  expect(L.isRoomOnLoan("x")).toBe(true);
  L.noteRoomAwake(env, "x", 2);
  L.lendRoom("x", 3);
  expect(L.isRoomOnLoan("x")).toBe(false);
});
it("collects expired input leases after renewals get a turn", async () => {
  vi.useFakeTimers();
  const queue = new InputQueue();
  let finish!: () => void;
  const work = queue.admit(
    MAX_INPUT_CHARGE_CHARS,
    () =>
      new Promise<void>((r) => {
        finish = r;
      }),
  );
  const refused = () => queue.admit(MAX_INPUT_CHARGE_CHARS, async () => 0);
  expect(refused()).toBeNull();
  vi.advanceTimersByTime(INPUT_QUEUE_LEASE_MS);
  expect(refused()).toBeNull();
  vi.advanceTimersByTime(1);
  vi.clearAllTimers();
  vi.setSystemTime(Date.now() + 2 * INPUT_QUEUE_LEASE_MS);
  expect(refused()).toBeNull();
  vi.advanceTimersByTime(1);
  finish();
  await work;
  expect(await refused()).toBe(0);
});
it("lets a waiting sibling replace abandoned turns after the full lapse", async () => {
  vi.useFakeTimers();
  const turns = Array.from({ length: B.MAX_SIBLING_TURNS }, () => new B.SiblingTurn());
  const later = new B.SiblingTurn();
  try {
    for (const t of turns) expect(t.take()).toBe(true);
    const p = later.wait();
    await vi.advanceTimersByTimeAsync((B.SIBLING_TURN_LAPSE_POLLS + 1) * B.SIBLING_TURN_POLL_MS);
    await p;
    expect(later.take()).toBe(true);
  } finally {
    for (const t of [...turns, later]) t.release();
  }
});
it("cleans stale export holds and supports runtimes without WeakRef", async () => {
  const ctx = (ip: string) =>
    ({
      req: { raw: new Request("https://example.org", { headers: { "CF-Connecting-IP": ip } }) },
    }) as unknown as Parameters<typeof withExportHold>[0];
  let released = false;
  vi.stubGlobal(
    "WeakRef",
    class<T> {
      constructor(readonly value: T) {}
      deref() {
        return released ? undefined : this.value;
      }
    },
  );
  await withExportHold(ctx("192.0.2.1"), async () => {
    released = true;
    vi.stubGlobal("WeakRef", undefined);
    return withExportHold(ctx("192.0.2.1"), async () =>
      withExportHold(ctx("192.0.2.2"), async (id) => expect(chargeExport(id, 2)).toBe(true)),
    );
  });
});
it("round trips escaped JSON and checks metadata size and CBOR types", () => {
  expect(parseAuthBody(String.raw`{"id" : "a\u0042\n"}`)).toEqual({ id: "aB\n" });
  expect(() =>
    parseAuthBody(JSON.stringify(Array.from({ length: 25 }, () => ({ id: "x" })))),
  ).toThrow(SyntaxError);
  expect(isUnsafeClientData(btoa(JSON.stringify({ type: "webauthn.create", extra: "ok" })))).toBe(
    false,
  );
  expect(isUnsafeCbor(Uint8Array.of(0xc0, 0))).toBe(false);
  expect(isUnsafeCbor(Uint8Array.of(25, 0, 1))).toBe(true);
  const metadata = (flags: number, ...tail: number[]) => {
    const offset = flags & 64 ? 55 : 37;
    const bytes = new Uint8Array(offset + tail.length);
    bytes[32] = flags;
    bytes.set(tail, offset);
    return isUnsafeAuthenticatorData(bytes);
  };
  const legacy = Buffer.from("a301634f4b5003272067456432353531390000", "hex");
  expect(metadata(64, ...legacy)).toBe(false);
  expect(metadata(64, 0xa0)).toBe(false);
  expect(metadata(64, 0x44)).toBe(true);
  expect(metadata(128, 0xa0)).toBe(false);
  expect(metadata(128, 0xa1, 0x20, 0)).toBe(true);
  expect(metadata(128, 0x80)).toBe(true);
});
it("reserves fresh rooms for reads but not upgrades when over share", () => {
  const large = { ETHERCALC_LIVE_ROOM_LIMIT: "6000" };
  L.noteRoomAwake(large, "existing", 0);
  L.asErrand({ client: "user", kind: "read" }, () => {
    for (let i = 0; i < L.MAX_CLIENT_ROOMS; i++) L.admitRoom(large, String(i), 0);
    expect(L.admitRoom(large, "existing", 1)).toBe(true);
    expect(L.admitRoom(large, "existing", L.LIVE_ROOM_MS / 2)).toBe(false);
  });
  L.asErrand({ client: "user", kind: "upgrade" }, () => {
    for (let i = 0; i < 32; i++) L.admitRoom(large, "edit" + i, 1);
    expect(L.admitRoom(large, "existing", 1)).toBe(false);
  });
});
it("retains text encoding markers and enforces the cumulative HTML element quota", async () => {
  const { createCellHtmlConfine, MAX_HTML_EXPORT_ELEMENTS } =
    await import("../src/lib/html-sanitize.ts");
  const { encodeSafeCSV } = await import("../src/lib/csv-encode.ts");
  const { enforceTextImportLimits } = await import("../src/lib/multi-sheet-import.ts");
  expect(() =>
    enforceTextImportLimits(new TextEncoder().encode("\uFEFFname\na"), "csv"),
  ).not.toThrow();
  expect(new TextDecoder().decode(encodeSafeCSV([["~{hello~}"]])[0])).toContain("hello");
  expect(() => createCellHtmlConfine()("<br>".repeat(MAX_HTML_EXPORT_ELEMENTS))).toThrow();
});
it("releases capacity on a failed conversion and rejects a cancelled request before buffering", async () => {
  const { withImportCapacity } = await import("../src/lib/import-capacity.ts");
  const controller = new AbortController();
  const run = vi.fn(async () => {});
  controller.abort();
  expect((await withImportCapacity(run, "append", controller.signal))?.status).toBe(499);
  expect(run).not.toHaveBeenCalled();
  await expect(
    withImportCapacity(async () => {
      throw new Error("interrupted");
    }),
  ).rejects.toThrow("interrupted");
  await withImportCapacity(run, "replace", new AbortController().signal);
  expect(run).toHaveBeenCalledTimes(1);
});
it("drops an unsupported ODS format without changing the source", async () => {
  const { sheetViewToBinaryWorkbook } =
    await import("../src/lib/xlsx-build.ts");
  const view = {
    cells: { A1: { valuetype: "n", datatype: "v", datavalue: 1, nontextvalueformat: 1 } },
    valueformats: ["", 'hh:mm"'],
  };
  expect(sheetViewToBinaryWorkbook(view, "ods").length).toBeGreaterThan(0);
  expect(view.valueformats[1]).toBe('hh:mm"');
});
// Retain the full-size export fixtures even with per-code-point instrumentation.
it("charges expanded ODS XML bytes", { timeout: 120_000 }, async () => {
  const { writtenXmlBytes } = await import("../src/lib/xlsx-build.ts");
  const value = "a".repeat(2100000);
  expect(
    writtenXmlBytes(
      { SheetNames: ["S"], Sheets: { S: { "!ref": "A1", A1: { v: value } } } },
      "ods",
    ),
  ).toBeGreaterThan(value.length * 3);
});
it("refuses an ODS workbook beyond the aggregate UTF-8 limit", { timeout: 120_000 }, async () => {
  const { sheetViewToBinaryWorkbook, WorkbookTooLargeError } = await import("../src/lib/xlsx-build.ts");
  const text = "文".repeat(2700000);
  const cell = { valuetype: "t", datatype: "t", datavalue: text };
  expect(() =>
    sheetViewToBinaryWorkbook({ cells: { A1: cell, A2: cell, A3: cell } }, "ods"),
  ).toThrow(WorkbookTooLargeError);
});
import { readBoundedResponseText } from "../src/lib/cross-sheet.ts";
import { doFetch, RoomBusyError } from "../src/lib/do-dispatch.ts";
it("preserves refusal outcomes if stream cleanup itself rejects", async () => {
  const cancel = vi.fn(async () => {
    throw Error("already closed");
  });
  const res = new Response(new ReadableStream({ cancel }), { headers: { "content-length": "2" } });
  expect(await readBoundedResponseText(res, 1)).toBeNull();
  const e = {
    ROOM: {
      idFromName: () => ({}),
      get: () => ({
        fetch: async () => {
          throw new RoomBusyError();
        },
      }),
    },
  } as unknown as Parameters<typeof doFetch>[0];
  await expect(
    doFetch(e, "book", "/_do/commands", { method: "POST", body: new ReadableStream({ cancel }) }),
  ).rejects.toBeInstanceOf(RoomBusyError);
  expect(cancel).toHaveBeenCalledTimes(2);
});
it("reports the export failure to the caller but settles background cleanup", async () => {
  let done!: Promise<unknown>;
  const c = {
    req: { raw: new Request("https://example.org") },
    executionCtx: {
      waitUntil(p: Promise<unknown>) {
        done = p;
      },
    },
  } as unknown as Parameters<typeof withExportHold>[0];
  await expect(
    withExportHold(c, async () => {
      throw Error("cancelled");
    }),
  ).rejects.toThrow("cancelled");
  await expect(done).resolves.toBeUndefined();
});
it("keeps a running queue counted during a sweep scheduled before renewal", async () => {
  vi.useFakeTimers();
  const q = new InputQueue();
  let finish!: () => void;
  const work = q.admit(
    MAX_INPUT_CHARGE_CHARS,
    () =>
      new Promise<void>((r) => {
        finish = r;
      }),
  );
  try {
    expect(q.admit(MAX_INPUT_CHARGE_CHARS, async () => 0)).toBeNull();
    vi.advanceTimersByTime(1);
    expect(q.admit(MAX_INPUT_CHARGE_CHARS, async () => 0)).toBeNull();
  } finally {
    finish();
    await work;
  }
});
