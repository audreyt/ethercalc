// not Bend: contracts between the SheetJS reader and its host XML adapters.
import { expect, it } from "vite-plus/test";
import {
  sheetJsAttribute as attr,
  sheetJsAttributes as attrs,
  sheetJsFormula as formula,
  sheetJsText,
  countRereadOoxmlText,
  enforceOoxmlSharedFormulaLimit as expanded,
  importedOoxml,
  markSharedFormulas,
  expandSharedFormulas,
  ooxmlReadBytes,
  importedOdf,
  countChartCacheSteps,
  ImportArchiveInvalidError,
  ImportColumnOutOfRangeError,
  ImportRowOutOfRangeError,
} from "../src/lib/xlsx-import.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

it("selects attributes by local name with namespace, case and extension precedence", () => {
  for (const space of [" ", "\n", "\r"]) {
    expect(attr(`<row${space}R="3">`, "r")).toBe("3");
    expect(attr(`<row${space}r='7'>`, "r")).toBe("7");
    expect(attr(`<row${space}r=8>`, "r")).toBe("8");
  }
  expect(attr('<c\tr="9">', "r")).toBeUndefined();
  expect(attr('<c xmlns:r="ns" other="o">', "r")).toBeUndefined();
  expect(attr('<c xmlns:r="ns" r=  "A2" ext:r="B2">', "r")).toBe("A2");
  expect(attr('<c r="A2" xext:r="B2">', "r")).toBe("A2");
  expect(attr('<c ext:r="A2" x:r="C3">', "r")).toBe("C3");
  expect(attr('<c ext:r="A2">', "r")).toBe("A2");
  expect(attr('<c r="A2" r="C3">', "r")).toBe("C3");
  expect(attr('<c r_a="A2" _r="C3">', "r")).toBe("A2");
  expect(attr('<c _r="C3">', "_r")).toBe("C3");
  expect(attr('<c x:R_id="C3">', "r_id")).toBe("C3");
  const tag = '<c x:R_id="C3" R_a="A4" _r="C1" r=  "A1" z=abc>';
  expect([...attrs(tag)]).toEqual([
    ["r_id", "C3", "x:R_id"],
    ["r", "A4", "R_a"],
    ["_r", "C1", "_r"],
    ["r", "A1", "r"],
    ["z", "abc", "z"],
  ]);
  const key = "n".repeat(2048);
  expect(attr(`<c ${key}="ok">`, key)).toBe("ok");
  expect([...attrs(`<c ${key}="ok">`)]).toEqual([[key, "ok", key]]);
  expect(() => attr(`<c ${key}a="ok">`, key)).toThrow(ImportArchiveInvalidError);
});

it("measures copies by numeric group, longest body first, independently of row order", () => {
  const group = (id: string, body: string, prefix = "") =>
    `<${prefix}f si="${id}" t="shared">${body}</${prefix}f>`;
  const use = '<f t="shared" si="7"/>';
  const other = '<f t="shared" si="2"/>';
  const ignore = '<f t="array" si="7">longer</f><f t="shared">other</f><f si="7">23456</f>';
  for (const prefix of ["", "a:", "_:", "Z_1.-:"]) {
    const first = group("007", "A1:B2", prefix);
    const second = group("2", "C1", prefix);
    const short = group("7", "x", prefix);
    for (const parts of [
      [first, second, short, use, other],
      [use, short, other, first, second],
    ]) {
      expect(expanded(parts.join("") + ignore)).toBe(3 * 7 + 2 * 2);
    }
  }
  expect(expanded(group("1", "a\r\nb\nc\\d:e\u2028f\u2029"))).toBe(25);
  expect(expanded('<f t="shared" si="1">A1')).toBe(2);
  expect(expanded(group("1", "A1", "1:"))).toBe(0);
});

it("preserves escaped formula width, CDATA text and UTF-8 characters", () => {
  const text = "_xlfn.SUM(&#65;&#x31;,<![CDATA[&amp;]]>,_x0042_2,臺北)";
  expect(formula(sheetJsText(bytes(text)))).toBe("SUM(A1,&amp;,B2,臺北)");
  expect(formula("&lt;&gt;&apos;&amp;&quot;")).toBe("\0".repeat(5));
  expect(formula("&#x41;&#x42;<![CDATA[C]]>_x0044_")).toBe("ABCD");
  expect(formula("a<![CDATA[b]]>c<![CDATA[d]]>e")).toBe("abcde");
  expect(formula("x_xlfn.SIN(2)+_xlfn.COS(3)")).toBe("xSIN(2)+COS(3)");
});

it("counts only repeated text in each independently tracked OOXML span", () => {
  for (const name of ["definedName", "threadedComment", "text"]) {
    for (const prefix of ["", "x:", "ab_9:"]) {
      const close = `</${prefix}${name}>`;
      for (const a of [
        ' n="foo"',
        " a='b'",
        " id=6",
        '\nfoo:bar="1"',
        '\rn_2=""',
        ' A-B = "x"',
        ' x="a" y="b"',
      ]) {
        const open = `<${prefix}${name}${a}>`;
        const pair = `before${open}é${close}`;
        expect(countRereadOoxmlText(bytes(pair + pair))).toBe(0);
        expect(countRereadOoxmlText(bytes(pair + close))).toBe(open.length + 2);
      }
    }
  }
  expect(countRereadOoxmlText(bytes("<text>X</text></text>"))).toBe(7);
  const inner = "<text>aa</text>";
  const outer = '<definedName id="n">' + inner;
  expect(countRereadOoxmlText(bytes(outer + "</definedName></text></definedName>"))).toBe(
    8 + outer.length,
  );
});

it("resets the VML shared row and column span for each shape", () => {
  for (const tag of ["Row", "Column"]) {
    for (const attr of ["", ' n="1"']) {
      const part = `<x:${tag}${attr}>7`;
      const pair = `${part}</x:${tag}>`;
      const shape = `<v:shape id="a">${pair}</x:${tag}></v:shape>`;
      expect(countRereadOoxmlText(bytes(`outside${shape}${shape}`))).toBe(2 * part.length);
      expect(countRereadOoxmlText(bytes(pair + `</x:${tag}>`))).toBe(0);
    }
  }
  expect(countRereadOoxmlText(bytes("<shape><Row>1</Row></Column></shape>"))).toBe(6);
});

it("leaves required types alone and projects out unused workbook metadata", () => {
  const types =
    '<a t="application/vnd.sheet.main+xml"/><b t="application/vnd.sheet.sharedStrings+xml"/><c t="application/vnd.sheet.styles+xml"/>';
  expect(importedOoxml("[content_types].xml", types)).toBe(
    types.replace("application/vnd.sheet.styles", "unread/vnd.sheet.styles"),
  );
  expect(importedOoxml("sheet", types)).toBe(types);
  expect(
    importedOoxml("sheet", '<x:hyperlink r="A1"/><definedName>a</definedName><definedNames/>'),
  ).toBe('<x:_ r="A1"/><_>a</_><definedNames/>');
  expect(importedOoxml("sheet", "<Relationship/>")).toBe(
    '<Relationship/><Relationship Id="!" Target="/0" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"/>',
  );
});

it("marks and expands mixed absolute references without rewriting names or functions", () => {
  const xml =
    '<c r="A1"><f t="shared" si="7">A9</f><v>3</v></c><c r="A2"><f t="shared" si="7"/><v>4</v></c>';
  expect(markSharedFormulas(xml)).toBe(
    '<c r="A1"><f t= "shared" si="7">\x007\x00A9</f><v>3</v></c><c r="A2"><f t= "shared" si="7"/>\x007\x00</f><v>4</v></c>',
  );
  const prefix = "\x007\x00";
  const text = "A1+Z9+$Z$9+A$9+$A9+AA9+AAA1+XAA1+XFD1+SUM(X1)+A1.foo+v_A1+A1x";
  const sheet = { A1: { f: prefix + text }, B2: { f: prefix }, C3: { f: "normal" } };
  expandSharedFormulas({ SheetNames: ["one"], Sheets: { one: sheet } });
  expect(sheet.A1.f).toBe(text);
  expect(sheet.B2.f).toBe("B2+AA10+$Z$9+B$9+$A10+AB10+AAB2+XAB2+XFE2+SUM(Y2)+A1.foo+v_A1+A1x");
  expect(sheet.C3.f).toBe("normal");
  for (const error of [
    new ImportColumnOutOfRangeError("Y".repeat(300), 705),
    new ImportRowOutOfRangeError("Y".repeat(300), 12),
  ]) {
    expect(error.message).not.toContain("Y".repeat(300));
  }
});

it("keeps array-like strings outside formulas and normalizes qualified formula elements only", () => {
  const text = '<faux t="array"/><s:f t="array">t="array"</s:f><f>t="array"</f>t="array"';
  expect(new TextDecoder().decode(ooxmlReadBytes(bytes(text)))).toBe(
    '<faux t="array"/><s:f t="&#97;rray">t="&#97;rray"</s:f><f>t="&#97;rray"</f>t="array"',
  );
  const plain = bytes("<x:f>SUM(A1:B3)</x:f>");
  expect(ooxmlReadBytes(plain)).toBe(plain);
  const point = (n: number) => `<c:pt idx="${n}"><c:v>1</c:v></c:pt>`;
  const block = (s: string) => `<c:numCache>${s}</c:numCache>`;
  expect(countChartCacheSteps(block(point(12) + point(4)) + point(100) + block(point(31)))).toBe(
    45,
  );
});

it("retains paragraph offsets while stripping unwanted ODF features", () => {
  const xml =
    "<p>text</p><office:annotation><text:p>note</text:p></office:annotation><annotation/><p>end</p>";
  expect(importedOdf(xml)).toBe(
    "<p>text</p><office:_nnotation><text:_>note</text:_></office:_nnotation><_nnotation/><p>end</p>",
  );
  for (const name of [
    "a",
    "named-range",
    "database-range",
    "number-style",
    "currency-style",
    "percentage-style",
    "date-style",
    "time-style",
    "text-style",
    "boolean-style",
  ]) {
    expect(importedOdf(`<o:${name} x="1"/>`)).toBe(`<o:_${name.slice(1)} x="1"/>`);
    expect(importedOdf(`<${name}s/>`)).toBe(`<${name}s/>`);
  }
});

it("marks uncached shared cells and leaves string caches and names alone", () => {
  const marker = "\x0012\x00";
  const tag = '<f si="12" t="shared">';
  const result = '<f si="12" t= "shared">';
  for (const flags of ["", ' t="n"', ' t="s"']) {
    expect(markSharedFormulas(`<c${flags}>${tag}A1</f></c>`)).toBe(
      `<c${flags} t="str">${result}${marker}\0A1</f></c>`,
    );
  }
  for (const flags of [' t="str"', ' t="b"']) {
    expect(markSharedFormulas(`<c${flags}>${tag}A1</f></c>`)).toBe(
      `<c${flags}>${result}${marker}A1</f></c>`,
    );
  }
  expect(markSharedFormulas(`${tag}A2</f>`)).toBe(`${result}${marker}A2</f>`);
  expect(markSharedFormulas('<f t="shared">A2</f>')).toBe('<f t= "shared">A2</f>');
  expect(markSharedFormulas('<f t="array">3</f>')).toBe('<f t= "array">3</f>');
  expect(markSharedFormulas("<f>3</f>")).toBe("<f>3</f>");
  const sheet = {
    B2: { f: marker + "\0A1+B2" },
    A1: { f: marker },
    C2: { f: marker },
    B3: { f: marker },
  };
  expandSharedFormulas({ SheetNames: ["T"], Sheets: { T: sheet } });
  expect(sheet).toEqual({ A1: { f: "#REF!+A1" }, C2: { f: "B1+C2" }, B3: { f: "A2+B3" } });
});

it("recognizes the OOXML grid edges and keeps identifier boundaries", () => {
  const marker = "\x001\x00";
  const moved = (f: string) => {
    const sheet = { A1: { f: marker + f }, B2: { f: marker } };
    expandSharedFormulas({ SheetNames: ["T"], Sheets: { T: sheet } });
    return sheet.B2.f;
  };
  for (const r of [
    1, 9, 10, 99999, 999999, 1000000, 1039999, 1040000, 1047999, 1048000, 1048499, 1048500, 1048569,
    1048570, 1048576,
  ]) {
    expect(moved(`A${r}`)).toBe(`B${r + 1}`);
  }
  expect(moved("A1+Z1+AA1+ZZ1+AAA1+WZZ1+XAA1+XEZ1+XFA1+XFD1")).toBe(
    "B2+AA2+AB2+AAA2+AAB2+XAA2+XAB2+XFA2+XFB2+XFE2",
  );
  for (const id of [
    "XFE1",
    "XGA1",
    "YAA1",
    "A1048577",
    "A0",
    "A01",
    "A1_",
    "A1.",
    "A1(",
    "A1a",
    "A1Z",
    "_A1",
    ".A1",
    "0A1",
    "XFDZ1",
  ]) {
    expect(moved(id)).toBe(id);
  }
});

import { chargeXmlSharedFormulaCopies as charge } from "../src/lib/xlsx-import.ts";
import { parseAddSheetRequest, rewriteSheetReferences } from "../src/lib/multi-sheet-import.ts";

it("charges shifted formula widths for implicit row and cell indices after explicit coordinates", () => {
  const ref = '<c t="n"><f si="1"/></c>';
  const base = '<c r="Y8"><f t="shared" si="1">Z9+$Z9+Z$9+$Z$9</f></c>';
  const prior = 13;
  const length = "Z9+$Z9+Z$9+$Z$9".length;
  const calc = (rows: string) => charge(`<sheetData>${rows}</sheetData>`, prior);
  expect(calc(`<row r="8">${base}${ref}</row>`)).toBe(prior + length + 2);
  expect(calc(`<row r="8">${base}</row><row><c r="Y9"><f si="1"/></c></row>`)).toBe(
    prior + length + 2,
  );
  expect(calc(`<row r="8">${base}</row><row><c r='Y9'><v>3</v></c>${ref}</row>`)).toBe(
    prior + length + 4,
  );
  expect(calc(`<row r="8">${base}</row><row r="99">${ref}</row>`)).toBe(prior + length + 4);
  const small = '<row><c r="ABC123"><f t="shared" si="1">2</f></c>' + ref + "</row>";
  expect(calc(small)).toBe(prior + 6);
  expect(calc(small.replace("shared", "normal"))).toBe(prior);
  expect(calc(small.replace("shared", "array"))).toBe(prior);
});

it("retains namespaces, formula boundaries and cached value markers", () => {
  for (const prefix of ["", "w:", "X_2:"]) {
    const c = `<${prefix}c r="A1">`;
    const f = `<${prefix}f t="shared" si='12'>`;
    const end = `XY\n34</${prefix}f>`;
    const value = `<${prefix}v>7</${prefix}v>`;
    const tagged = f.replace('t="', 't= "') + "\0" + "12\0";
    expect(markSharedFormulas(c + " \n" + f + end + " " + value)).toBe(
      c + " \n" + tagged + end + " " + value,
    );
    for (const empty of [`<${prefix}v/>`, `<${prefix}v></${prefix}v>`, ""]) {
      expect(markSharedFormulas(c + f + end + empty)).toBe(
        c.replace(">", ' t="str">') + tagged + "\0" + end + empty,
      );
    }
    const reference = `<${prefix}f si="12"/>`;
    expect(markSharedFormulas(f + end + reference)).toBe(
      tagged + end + reference + (prefix ? "" : "\0" + "12\0") + "</f>",
    );
  }
});

it("renames sheet references in any order while retaining embedded literals and duplicate punctuation", () => {
  const names = ["Zoo", "Q1's", "Other", "ABC", "Data", "April"];
  const source = `Zoo!A1+'Q1''s'!C1+"ABC!A1 and ""Zoo!C4"""+April!A9+Data!A8+ABC!A2+Other!B1`;
  expect(rewriteSheetReferences(source, names, "book", 9)).toBe(
    `'book.9'!A1+'book.10'!C1+"ABC!A1 and ""Zoo!C4"""+'book.14'!A9+'book.13'!A8+'book.12'!A2+'book.11'!B1`,
  );
  expect(rewriteSheetReferences(source, [], "book", 9)).toBe(source);
  expect(rewriteSheetReferences("X!A1+X!B2", ["X"], "book", 9, 3, 17)).toBe(
    "'book.9'!A1+'book.9'!B2",
  );
  expect(() => rewriteSheetReferences("X!A1+X!B2", ["X"], "book", 9, 3, 16)).toThrow();
  const title = "表".repeat(256);
  for (const requestId of ["R_9-A", "Z".repeat(128)]) {
    expect(parseAddSheetRequest(JSON.stringify({ title: title + "尾", requestId }))).toEqual({
      title,
      requestId,
    });
  }
  for (const requestId of ["", "a".repeat(129), null])
    expect(parseAddSheetRequest(JSON.stringify({ title, requestId }))).toBeNull();
});
