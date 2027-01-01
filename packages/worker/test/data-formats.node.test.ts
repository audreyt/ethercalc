// not Bend: verify serialized bytes through the TypeScript format adapters.
import { expect, it } from "vite-plus/test";
import { encodeSafeCSV, encodeCSV } from "../src/lib/csv-encode.ts";
import { extractSheetSave, fetchSiblingSaves } from "../src/lib/cross-sheet.ts";
import { isTemplateFormPath, NON_TEMPLATE_PREFIXES } from "../src/lib/clone-navigation.ts";

function download(...rows: string[][]) {
  return new TextDecoder("utf8", { ignoreBOM: true }).decode(Buffer.concat(encodeSafeCSV(rows)));
}

it("formats signed quantities without adding apostrophes to genuine numbers", () => {
  const numbers = ["-3", "+1234", "+.004", "-23.456", "-.777E+10", "+333e21", "-3E-4"];
  for (const sep of [";", "|", "\t", "\r", "\n"]) {
    const values = ["total", ...numbers].join(sep);
    expect(download([values])).toBe(encodeCSV([[values]]));
    for (const value of [
      "+tax",
      "-loss",
      "+1.",
      "-3e",
      "-3e+",
      "-2.3x4",
      "+x5",
      "-.3in",
      "@team",
      "=total",
    ]) {
      const field = "total" + sep + '""' + "\ufeff\ufeff" + value;
      expect(download([field])).toBe(encodeCSV([["total" + sep + '""\'\ufeff\ufeff' + value]]));
    }
  }
  expect(download(numbers)).toBe(numbers.join(",") + "\n");
  for (const value of numbers)
    expect(download(["\ufeff\ufeff" + value])).toBe("\ufeff\ufeff" + value + "\n");
});

it("respects row and column boundaries, padding, and first-cell delimiter metadata", () => {
  for (const pad of ["", " ", "  \ufeff\ufeff", "\u2002"]) {
    const s = pad + "SeP=;";
    expect(download([s, s], [s])).toBe(`'${s},${s}\n${s}\n`);
  }
  expect(download(["xsep=;", "sep", "sep:", "Sep ", "sEP"])).toBe("xsep=;,sep,sep:,Sep ,sEP\n");
  for (const lead of ["=", "+", "-", "@", "\t", "\r"]) {
    const s = `"\ufeff"${lead}text`;
    expect(download([s])).toBe(encodeCSV([["'" + s]]));
  }
  const data = "x".repeat(4094) + "\n";
  expect(download(["\0" + data + "\0end\0"])).toBe(`"${data}end"\n`);
});

it("preserves ordinary punctuation until a legacy encoding shift, across rows", () => {
  const field = "subtotal,-loss";
  const literal = "subtotal,'-loss";
  for (const code of [
    0, 1, 7, 8, 9, 10, 11, 12, 13, 14, 15, 25, 26, 27, 28, 30, 31, 32, 33, 126, 127,
  ]) {
    const middle = "a" + String.fromCharCode(code) + "b";
    const shifted = (code >= 1 && code <= 8) || (code >= 14 && code <= 31);
    expect(download([field], [middle], [field])).toBe(
      encodeCSV([[field], [middle.replace("\0", "")], [shifted ? literal : field]]),
    );
  }
  for (const shift of ["~{", "~}", "~\n", "~\r\n", "\x1b@", "\x1bZ", "\x1b$B", "\x1b$(-./A"]) {
    const name = `a${shift}"\t+tax`;
    expect(download([name, field])).toBe(encodeCSV([[`a${shift}"\t'+tax`, literal]]));
  }
});

it("preserves comma-delimited scientific and decimal measurements in notes", () => {
  const notes = [
    "t,-1",
    "t,+12.345e+12",
    "t,-.002E-123",
    "t,-2.6E6",
    "t,+.34   ",
    "[1,-2]",
    "(1,+.7)",
    "{2,-345}",
    "a,-1;2",
    "a,-1| 2",
    "a,-1]};| 2.eE+-",
    "t,-1,1",
    "t,-1\r3",
    "t,-1\n3",
  ];
  expect(download(["~{", ...notes])).toBe(encodeCSV([["~{", ...notes]]));
  for (const value of [
    "+a",
    "-",
    "+1.",
    "+.",
    "+1e",
    "-x4",
    "+1x3",
    "-.2.3",
    "-2E4x",
    "-2;abc",
    "-2]x",
    "-2.3e+5mm",
    "-2 3",
    "@day",
    "=subtotal",
  ]) {
    expect(download(["~{", `t,${value}`])).toBe(encodeCSV([["~{", `t,'${value}`]]));
  }
});

it("tracks quoted fields across the legacy two-byte character boundaries", () => {
  for (const [code, risk] of [
    [127, false],
    [128, true],
    [160, true],
    [161, false],
    [191, false],
    [192, true],
    [224, true],
    [225, false],
    [255, false],
    [256, true],
    [65535, true],
  ] as const) {
    const name = String.fromCharCode(code);
    for (let distance = 0; distance <= 5; distance++) {
      const text = name + "x".repeat(distance) + '"';
      const tail = risk && distance <= 3 ? "t,'+tax" : "t,+tax";
      expect(download([text], ["t,+tax"])).toBe(encodeCSV([[text], [tail]]));
    }
  }
  expect(download(["漢字abcd"], ["safe"], ["é", "t,+tax"])).toBe(
    encodeCSV([["漢字abcd"], ["safe"], ["é", "t,'+tax"]]),
  );
});

it("extracts only complete sheet MIME sections on LF boundaries", async () => {
  const end = "--SocialCalcSpreadsheetControlSave";
  for (const nl of ["\n", "\r\n"]) {
    const sheet = `version:1.5${nl}cell:A1:t:x${nl}--other${nl}`;
    expect(extractSheetSave(`header${nl}${sheet}${end}${nl}${sheet}${end}`)).toBe(sheet);
    expect(extractSheetSave(`header${nl}${sheet}`)).toBe(sheet);
    expect(extractSheetSave(`header${nl}version:1.5`)).toBe("version:1.5");
    expect(extractSheetSave(`header${nl}version:1.5${nl}${end}`)).toBe(`version:1.5${nl}`);
  }
  for (const part of [
    "version:1x5",
    "version:1.55",
    "version:1.5\rx",
    "Version:1.5",
    " version:1.5",
  ]) {
    const raw = `header\n${part}\nx\n${end}`;
    expect(extractSheetSave(raw)).toBe(raw);
  }
  const names = [
    "abc.0",
    "abc.01",
    "abc.2a",
    "abc.1.2",
    "abcx1",
    "abc.19",
    "abc.2",
    "abc",
    "abc.1",
  ];
  const saves = await fetchSiblingSaves(names, async (name) => name, "abc.1");
  expect([...saves.keys()]).toEqual([
    "abc.1.2",
    "abc.19",
    "abc.2",
    "abc",
    "abc.1",
    "abc.0",
    "abc.01",
    "abc.2a",
    "abcx1",
  ]);
});

it("distinguishes template names from all router-owned namespaces", () => {
  const reserved = [
    "_",
    "_exists",
    "_from",
    "_ws",
    "etc",
    "images",
    "multi",
    "socket.io",
    "static",
    "var",
  ];
  expect(new Set(reserved)).toEqual(NON_TEMPLATE_PREFIXES);
  for (const segment of reserved) {
    expect(isTemplateFormPath(`/${segment}/form`)).toBe(false);
    expect(isTemplateFormPath(`/${segment}2/form`)).toBe(true);
  }
  for (const path of ["//form", "/a/form/", "/a/b/form", "a/form", "/b/Form"])
    expect(isTemplateFormPath(path)).toBe(false);
});
