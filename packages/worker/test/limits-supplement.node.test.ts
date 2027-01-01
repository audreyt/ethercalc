// not Bend: assert host serialization sizes and aggregate accounting.
import { expect, it } from "vite-plus/test";
import { MAX_SHEET_FORMULA_CHARS } from "@ethercalc/socialcalc-headless";
import {
  isCommandBatchWithinLimits,
  isSnapshotWithinFormulaLimit,
  storedSnapshotEntries,
  MAX_COMMAND_SHEET_WORK,
} from "../src/lib/command-limits.ts";
import {
  MAX_SNAPSHOT_BYTES,
  isSnapshotWithinSizeLimit,
  isCellTextWithinSizeLimit,
} from "../src/lib/snapshot-storage.ts";
import { attributeAction, MAX_ATTRIBUTE_VALUE_CHARS } from "../src/lib/html-sanitize.ts";
import { odsWriterFinishes, writtenXmlBytes } from "../src/lib/xlsx-build.ts";

it("accounts for shared strings at every saved coordinate", () => {
  const repeated = "a".repeat(1024 * 1024);
  const cells = Object.fromEntries(
    Array.from({ length: 26 }, (_, i) => [`A${i + 1}`, { datatype: "c", formula: repeated }]),
  );
  expect(isCellTextWithinSizeLimit(cells, null)).toBe(false);
  const old = repeated.repeat(26);
  expect(isCellTextWithinSizeLimit(cells, old)).toBe(true);
  expect(isSnapshotWithinSizeLimit(old, null)).toBe(false);
  const unicode = "文".repeat(Math.ceil(MAX_SNAPSHOT_BYTES / 3) + 1);
  expect(isSnapshotWithinSizeLimit(unicode, unicode)).toBe(true);
  expect(isSnapshotWithinSizeLimit(unicode, null)).toBe(false);
  expect(attributeAction("title", "a".repeat(MAX_ATTRIBUTE_VALUE_CHARS + 1))).toBe("remove");
});

it("counts saved formula lengths and safe sheet dimensions", () => {
  const saved = "cell:A1:vtf:n:0:" + "A".repeat(MAX_SHEET_FORMULA_CHARS);
  expect(isSnapshotWithinFormulaLimit(saved)).toBe(true);
  expect(isSnapshotWithinFormulaLimit(saved + "B")).toBe(false);
  expect(storedSnapshotEntries("sheet:c:9007199254740991:r:2")).toBe(MAX_COMMAND_SHEET_WORK + 1);
  for (const length of [300, 700])
    expect(isCommandBatchWithinLimits("set A1:J10000 text t " + "a".repeat(length))).toBe(false);
});

it("measures ODS dates, time literals and spaced formula text", () => {
  expect(odsWriterFinishes("yyyy-mm-dd")).toBe(true);
  expect(odsWriterFinishes("hh:mm:ss")).toBe(true);
  const book = {
    SheetNames: ["S"],
    Sheets: {
      S: {
        "!ref": "A1:B1",
        A1: { f: " 2+3 ", v: 5, z: "0\\." },
        B1: { v: "文".repeat(32767), z: "0.00" },
      },
    },
  };
  expect(writtenXmlBytes(book, "ods")).toBeGreaterThan(32767);
});

it("caps sibling waiters, preserves queue position and admits after release", async () => {
  const { SiblingTurn, SiblingBusyError, MAX_SIBLING_TURNS, MAX_SIBLING_WAITERS } =
    await import("../src/lib/snapshot-budget.ts");
  const turns = Array.from(
    { length: MAX_SIBLING_TURNS + MAX_SIBLING_WAITERS },
    () => new SiblingTurn(),
  );
  const extra = new SiblingTurn();
  try {
    expect(turns.filter((t) => t.take())).toHaveLength(MAX_SIBLING_TURNS);
    expect(() => extra.take()).toThrow(SiblingBusyError);
    expect(turns[0]!.take()).toBe(true);
    turns[0]!.release();
    expect(turns[MAX_SIBLING_TURNS]!.take()).toBe(true);
    expect(extra.take()).toBe(false);
  } finally {
    for (const t of [...turns, extra]) t.release();
  }
});
