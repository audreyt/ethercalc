// not Bend: verify storage, scheduling and runtime admission adapters.
import { afterEach, it, expect } from "vite-plus/test";
import {
  admitRoom,
  asErrand,
  lightestClient,
  liveRoomCount,
  noteRoomClients,
  resetLiveRooms,
  requestClient,
  type Errand,
} from "../src/lib/live-rooms.ts";
import {
  MAX_UNSAVED_CHARS,
  isCellTextWithinSizeLimit,
  isSnapshotWithinSizeLimit,
  snapshotEntries,
} from "../src/lib/snapshot-storage.ts";
import { mailEntries, proposedMail } from "../src/lib/mail-approval.ts";

afterEach(resetLiveRooms);

it("charges every repeated text property and only the formula types persisted", () => {
  const unit = "a".repeat(1024 * 1024);
  const cells = Object.fromEntries(
    Array.from({ length: 25 }, (_, i) => ["A" + (i + 1), { datavalue: unit }]),
  );
  expect(MAX_UNSAVED_CHARS).toBe(4194304);
  expect(isCellTextWithinSizeLimit(cells, null)).toBe(true);
  for (const key of ["datavalue", "valuetype", "errors", "comment", "cssc", "csss", "mod"]) {
    expect(isCellTextWithinSizeLimit({ ...cells, B1: { [key]: "1" } }, null)).toBe(false);
    expect(isCellTextWithinSizeLimit({ ...cells, B1: { [key]: 1 } }, null)).toBe(true);
  }
  for (const datatype of ["f", "c", "v", "t"]) {
    expect(isCellTextWithinSizeLimit({ ...cells, B2: { datatype, formula: "1" } }, null)).toBe(
      ["v", "t"].includes(datatype),
    );
  }
});

it("keeps UTF-8 and UTF-16 limits independent for grandfathered sheets", () => {
  const base = "a".repeat(25 * 1024 * 1024);
  expect(isSnapshotWithinSizeLimit(base, null)).toBe(true);
  expect(isSnapshotWithinSizeLimit("é" + base.slice(1), null)).toBe(false);
  expect(isSnapshotWithinSizeLimit(base + "a", base + "é")).toBe(true);
  expect(isSnapshotWithinSizeLimit(base + "漢", base + "é")).toBe(false);
  expect(isSnapshotWithinSizeLimit(base + "aa", base + "漢")).toBe(false);
  const head = "x".repeat(102399);
  for (const end of ["\ud800", "\udbff", "\udfff", "💡"]) {
    expect(Object.values(snapshotEntries(head + end))).toEqual([
      { chunks: 2, bytes: 102399 + Buffer.byteLength(end) },
      head,
      end,
    ]);
  }
});

it("records exact text and times for scheduled cells and bounds the encoded metadata", () => {
  const text = "sendemail to@example.test subject text";
  for (const cell of ["A1", "ZZ123", "B10"]) {
    const command = `set ${cell} text t ${text}\nsettimetrigger ${cell} 18,19`;
    expect(proposedMail(command, {})).toEqual([{ cell, text, times: [18, 19] }]);
    expect(proposedMail(command, { [cell]: { readonly: true } })).toEqual([]);
    expect(proposedMail(" " + command, {})).toEqual([]);
  }
  const item = { cell: "A1", text: "", times: [18] };
  const pad = "x".repeat(98304 - JSON.stringify([item]).length - 3);
  function store(suffix: string) {
    const t = pad + suffix;
    return mailEntries(undefined, [{ ...item, text: t }], "", {
      A1: { datatype: "t", datavalue: t },
    });
  }
  expect(store("水")).toEqual({ "meta:approved-mail-v1": [{ ...item, text: pad + "水" }] });
  expect(() => store("水x")).toThrow("Scheduled mail metadata limit");
});

const env = { ETHERCALC_LIVE_ROOM_LIMIT: "768" };
function enter(key: string, kind: Errand["kind"] = "read", client = "a", time = 1) {
  const errand: Errand = { client, kind };
  const allowed = asErrand(errand, () => admitRoom(env, key, time));
  expect(errand.refused).toBe(allowed ? undefined : true);
  return allowed;
}

it("allows two thirds of 744 viewer places including reserved rooms, and frees idle leases at 20 s", () => {
  for (let i = 0; i < 10; i++) noteRoomClients(`s${i}`, ["a", "a"]);
  for (let i = 0; i < 486; i++) expect(enter(`room${i}`)).toBe(true);
  expect(enter("next")).toBe(false);
  expect(enter("room0")).toBe(true);
  expect(enter("room1")).toBe(true);
  expect(enter("s0")).toBe(true);
  expect(enter("next")).toBe(false);
  noteRoomClients("s1", []);
  expect(enter("next")).toBe(true);
  expect(enter("more")).toBe(false);
  expect(enter("more", "write")).toBe(true);
  expect(enter("room2", "read", "a", 10000)).toBe(true);
  expect(enter("room2", "read", "a", 10001)).toBe(false);
  expect(enter("more2", "read", "a", 20001)).toBe(true);
  expect(liveRoomCount()).toBe(1);
});

it("uses a stable least-loaded ordering including previously reserved sockets", () => {
  expect(lightestClient([])).toBeUndefined();
  expect(lightestClient(["b", "a"])).toBe("b");
  enter("one");
  enter("two");
  enter("three", "write", "b");
  expect(lightestClient(["a", "b"])).toBe("b");
  expect(lightestClient(["b", undefined])).toBeUndefined();
  noteRoomClients("one", ["a", "a", undefined]);
  noteRoomClients("extra", ["b"]);
  expect(lightestClient(["a", "b"])).toBe("a");
  noteRoomClients("extra", ["a"]);
  expect(lightestClient(["a", "b"])).toBe("b");
  noteRoomClients("extra", []);
  noteRoomClients("one", []);
  expect(lightestClient(["a", "b"])).toBe("a");
  enter("one", "write", "b");
  expect(lightestClient(["b", "a"])).toBe("a");
});

it("accounts private network hops separately from forwarded subscriber addresses", () => {
  const client = (ip: string) => requestClient(env, new Headers({ "X-Forwarded-For": ip }));
  for (const ip of [
    "10.0.0.1",
    "127.0.0.1",
    "192.168.1.1",
    "172.16.0.1",
    "172.19.0.1",
    "172.20.0.1",
    "172.29.0.1",
    "172.30.0.1",
    "172.31.0.1",
    "::1",
    "fc00::1",
    "fd00::1",
    "::ffff:10.0.0.1",
  ]) {
    expect(client(ip)).not.toEqual(client(ip));
  }
  for (const ip of [
    "192.167.1.1",
    "172.15.0.1",
    "172.32.0.1",
    "172.39.0.1",
    "192.0.2.1",
    "110.0.0.1",
  ]) {
    expect(client(ip)).toBe(`xff:${ip}`);
  }
});
