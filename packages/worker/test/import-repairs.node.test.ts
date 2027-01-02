// not Bend: Vitest integration checks for the save adapter.
import { expect, it } from "vitest";
import { prepareAppendImportPlan, rewriteSheetReferences } from "../src/lib/multi-sheet-import.ts";

it("changes only formula operands, not data or cached results", () => {
  const raw = [
    'cell:A1:t:12" Rates!A1:comment:Rates!A1',
    "cell:A2:vtc:t:Rates!A1:Rates!A1",
    "cell:A3:vt:t:vtf:e:Rates!A1",
    'cell:A4:t:15"',
    "name:X:Rates!A1:Rates!A1",
    "chart:Rates!A1",
    "pivot:1:Rates!A1",
    "autofiltercol:x:1:Rates!A1",
    "condfmt:1:A1:text:eq:Rates!A1::Rates!A1",
  ].join("\r\n");
  const save =
    raw +
    '\ncell:B1:b:1:2:3:4:vtf:t:Rates!A1:"Rates!A1"&Rates!A1:comment:Rates!A1\nname:Y:Rates!A1:=Rates!A1\ncondfmt:1:A1:formula:eq:Rates!A1::Rates!A1';
  const plan = prepareAppendImportPlan(new TextEncoder().encode(save), "socialcalc", "Rates");
  expect(plan.materializeSaves("book", 1)[0]).toBe(
    raw +
      `\ncell:B1:b:1:2:3:4:vtf:t:Rates!A1:"Rates!A1"&'book.1'!A1:comment:Rates!A1\nname:Y:Rates!A1:='book.1'!A1\ncondfmt:1:A1:formula:eq:Rates!A1::'book.1'!A1`,
  );
});

it("keeps validation messages, lists and unrelated JSON bytes", () => {
  const fix = (data: string) =>
    rewriteSheetReferences(
      "cell:A1:validation:" + data.replaceAll(":", "\\c"),
      ["Rates"],
      "book",
      1,
    )
      .replaceAll("\\c", ":")
      .slice(19);
  for (const data of [
    "bad!",
    "null",
    '{"kind":"list","sourceRange":"=Rates!A1","values":["Rates!A1"]}',
    '{"kind":"custom","formula":"1","message":"Rates!A1"}',
  ])
    expect(fix(data)).toBe(data);
  for (const [kind, key, eq] of [
    ["custom", "formula", ""],
    ["number", "bound1", "="],
    ["textLength", "bound2", "="],
  ] as const) {
    const data = `{ "kind":"${kind}", "${key}" : "${eq}Rates!A1", "message": "Rates!A1", "extra":{"formula":"Rates!A1"} }`;
    expect(fix(data)).toBe(data.replace("Rates!", "'book.1'!"));
  }
});
it("counts UTF-8 growth across fields, not literal mentions", () => {
  const save = "cell:A1:t:税!A1\ncell:A2:vtf:n:1:税!A1\nname:N::=税!A1";
  const run = (limit: number) => rewriteSheetReferences(save, ["税"], "book", 1, 1, limit);
  expect(run(11)).toBe("cell:A1:t:税!A1\ncell:A2:vtf:n:1:'book.1'!A1\nname:N::='book.1'!A1");
  expect(() => run(10)).toThrow();
});
it("keeps blank, truncated and non-formula records untouched", () => {
  const body =
    'name:broken\ncell:A1:vtf:n:1:\ncell:A2:validation:{"kind"\\c"custom","formula"\\c"Rates!A1"}\ncell:A3:vtf:n:1:Rates!A1:validation:bad!';
  expect(rewriteSheetReferences(body, ["Rates"], "book", 1)).toBe(
    body.replaceAll("Rates!", "'book.1'!"),
  );
  for (const count of [10, 20000]) {
    const raw = `version:1.5\ncell:A1:t:${"a!".repeat(count)}\nsheet:c:1:r:1\n`;
    expect(
      prepareAppendImportPlan(
        new TextEncoder().encode(raw),
        "socialcalc",
        "a",
        undefined,
        500,
      ).materializeSaves("r".repeat(60), 1),
    ).toEqual([raw]);
  }
});
it("accounts for the original serialized width of escaped sheet names", () => {
  const save = "cell:A1:vtf:n:1:'a\\cb'!A1";
  expect(rewriteSheetReferences(save, ["a:b"], "book", 1, 0, 2)).toBe(
    "cell:A1:vtf:n:1:'book.1'!A1",
  );
});
