// not Bend: exercise the SocialCalc text and SheetJS writer adapters.
import { it, expect } from "vite-plus/test";
import {
  isSnapshotWithinSheetLimits as fits,
  isSnapshotWithinFormulaLimit,
  isCommandBatchWithinLimits as accepts,
} from "../src/lib/command-limits.ts";
import {
  writtenXmlBytes,
  writtenTextChars,
  odsWriterFinishes,
  WorkbookTooLargeError,
} from "../src/lib/xlsx-build.ts";

it("counts all settings and cell records, including the last legal row", () => {
  for (const label of ["row:", "cell:A", "cell:a"]) {
    const valid = label + "1048576";
    const dims = "sheet:c:1:r:1048576";
    expect(fits(`${valid}\r\n${dims}`, 1048576)).toBe(true);
    expect(fits(`${valid}\n${dims}`, 1048575)).toBe(false);
    for (const row of ["0", "01", "1a", "a1", "+1", "1048577", "9007199254740992"]) {
      expect(fits(`${label}${row}\n${dims}`, Number.MAX_VALUE)).toBe(false);
    }
  }
  expect(fits("sheet:\r\ncell:A1:t:a")).toBe(true);
  expect(fits("sheet:c:1:r:1:x:c:y:r:valid:1")).toBe(true);
  expect(fits("sheet:c:1:r:1:x:1:r:2")).toBe(false);
  for (const coord of ["AAA1", "A1x", "1", "A", "xYz1"])
    expect(fits(`cell:${coord}\nsheet:c:702:r:1`)).toBe(false);
  expect(fits("cell:bC1\nsheet:c:55:r:1")).toBe(true);
});

it("measures decoded formula characters across fields and CRLF boundaries", () => {
  const prefix = "cell:A1:vtf:n:1:" + "X".repeat(4 * 1024 * 1024 - 7) + "\r\n";
  const fitsTail = (suffix: string) =>
    isSnapshotWithinFormulaLimit(prefix + "cell:A2:vtf:n:0:" + suffix + "\r\n");
  expect(fitsTail("\\b\\n\\c\\c\\b\\n7")).toBe(true);
  expect(fitsTail("12345678")).toBe(false);
  expect(fitsTail("\\x234567")).toBe(false);
  expect(fitsTail("1\r234567")).toBe(false);
  expect(fitsTail("1234567:next:extra")).toBe(true);
});

it("counts the full spelling of each repeated set against the aggregate 64 MiB budget", () => {
  const set = (size: number) => "set A1:A32768 color ".padEnd(size, "a");
  expect(accepts(set(2048))).toBe(true);
  expect(accepts(set(2049))).toBe(false);
  expect(accepts(set(1000) + "\n" + set(1048))).toBe(true);
  expect(accepts(set(1000) + "\n" + set(1049))).toBe(false);
});

it("measures edge spaces, line breaks and UTF-8 independently for values and formulas", () => {
  const error = new WorkbookTooLargeError();
  expect(error.name).toBe("WorkbookTooLargeError");
  expect(error.message).toBe(
    "workbook export exceeds 33554432 characters of text or 67108864 bytes of XML",
  );
  expect(writtenTextChars(" x y ", true)).toBe(21);
  expect(writtenTextChars("\uffff💡", true, true)).toBe(11);
  const book = (cell: object) => ({ SheetNames: ["A"], Sheets: { A: { "!ref": "A1", A1: cell } } });
  for (const text of [" x", "x ", "x\ny", "x y", "漢", " x ", "\tx", "x\t", "x\ty"]) {
    const padded = text.trim() !== text;
    const byteCount = Buffer.byteLength(text);
    const spaces = Number(text.startsWith(" ")) + Number(text.endsWith(" "));
    const n = Number(padded || text.includes("\n"));
    expect(writtenXmlBytes(book({ v: text, f: text }), "xlsx")).toBe(
      44 + 37 + 7 + 2 * byteCount + 84 * n,
    );
    for (const kind of ["ods", "fods"] as const) {
      const extra = text.includes("\t")
        ? "<text:tab/>".length - 1
        : text.includes("\n")
          ? "</text:p><text:p>".length - 1
          : 0;
      expect(writtenXmlBytes(book({ v: text, f: text }), kind)).toBe(
        53 + 38 + 54 + 21 + 2 * byteCount + 8 * spaces + 42 * Number(padded) + extra,
      );
    }
  }
});

it("accounts for style literals once across sheets, independently of style uses", () => {
  for (const [z, elements, bytes] of [
    ["yyyy/mm/dd", 5, 10],
    ["hh:mm:ss", 5, 8],
    ["0.00;yyyy", 0, 4],
    ['"d"0', 1, 14],
    ['m"m"', 2, 14],
    ["$0", 1, 2],
  ] as const) {
    const sheet = { "!ref": "A1", A1: { v: 5, z } };
    expect(writtenXmlBytes({ SheetNames: ["a", "b"], Sheets: { a: sheet, b: sheet } }, "ods")).toBe(
      2 * (53 + 38 + 54 + 25 + 2 + 28) + 350 + bytes * 2 + 64 * elements,
    );
  }
});

it("recognizes completed numeric sections and incomplete trailing literals", () => {
  for (const part of [
    "0",
    "0.",
    "0.00",
    "##,##0.00",
    "0E00",
    "0e+00",
    '"x"0',
    '"x"*0',
    '"x""y"0',
    '$"x"0',
    '"$"0',
    "[Red]0",
    "[h]:mm:ss",
    "hh:mm:ss",
    "mm:ss",
    "yyyy-mm-dd hh:mm:ss",
    "dd/MM/yyyy hh:mm:ss",
  ]) {
    expect(odsWriterFinishes(part), part).toBe(true);
    expect(odsWriterFinishes(part + '"abc'), part).toBe(false);
    expect(odsWriterFinishes(part + '"abc"'), part).toBe(true);
  }
});
