// not Bend: the SheetJS adapter measures UTF-16 offsets in actual XML.
import { expect, it } from "vite-plus/test";
import {
  flatOdfDocument,
  odfReadText,
  normalizeOdfXml,
  measureOdfXml as measure,
  ImportArchiveInvalidError,
  ImportOdfUnsupportedFeatureError,
  ImportArchiveTooLargeError,
} from "../src/lib/xlsx-import.ts";

const row = (cell: string) => `<table:table-row>${cell}</table:table-row>`;
const repeated = (value: string, attrs = "") =>
  row(`<table:table-cell table:number-columns-repeated="3"${attrs}>${value}</table:table-cell>`);
const cost = (text: string) => measure(text).expandedText;

it("selects the flat ODF root after declarations, comments and mixed whitespace", () => {
  const root = '<office:document xmlns:x="x" >臺北</office:document>';
  const xml = '\r\t \n<?xml version="1.0"?>\r<!--hello--><!--two-->' + root;
  expect(flatOdfDocument(xml)).toBe('<?xml version="1.0"?>'.padEnd(1024) + root);
  expect(flatOdfDocument("<office:document-content>")).toBeNull();
  expect(flatOdfDocument("<!-- no end")).toBeNull();
  expect(flatOdfDocument("<?xml")).toBeNull();
  expect(odfReadText("<!--lead-->x<!--y-->-matrix-rows-spanned")).toBe("x&#45;matrix-rows-spanned");
  expect(normalizeOdfXml("<!DOCTYPE test><office:document>")).toBe("<office:document>");
  expect(new ImportArchiveInvalidError().name).toBe("ImportArchiveInvalidError");
  const error = new ImportOdfUnsupportedFeatureError();
  expect(error.name).toBe("ImportOdfUnsupportedFeatureError");
  expect(error.message).toBe("ODF conditional style maps are unsupported for import");
  for (const tag of [
    "<style:map/>",
    '<map style:condition="x"/>',
    '<map style:apply-style-name="x"/>',
  ]) {
    expect(() => measure(tag)).toThrow(error);
  }
});

it("distinguishes source overlap from characters added by paragraph replay", () => {
  for (const p of ["p", "文本串"]) {
    const first = `<${p}>abc<text:s text:c="7"/>`;
    const end = `</${p}>`;
    const xml = first + end + end;
    expect(measure(xml)).toEqual({
      sourceRead: xml.length + first.length + 7,
      expandedText: 7 + first.length + 7 - (p.length + 2),
    });
    expect(measure(xml, 3, false)).toEqual({ sourceRead: xml.length, expandedText: 10 });
    const separate = `${first}${end}<${p}>XYZ${end}`;
    expect(measure(separate)).toEqual({ sourceRead: separate.length, expandedText: 7 });
    const prefix = '<text:s text:c="5"/>';
    expect(measure(prefix + xml).sourceRead).toBe(prefix.length + xml.length + first.length + 7);
  }
});

it("enters and leaves nested reader scopes, ignoring paragraphs directly in master styles", () => {
  const paragraph = "<p>page</p></p>";
  const master = (s: string) => `<master-styles>${s}</master-styles>`;
  for (const name of [
    "document",
    "document-content",
    "电子表格文档",
    "spreadsheet",
    "主体",
    "scripts",
    "styles",
    "font-face-decls",
    "annotation",
    "meta",
    "元数据",
    "settings",
    "config-item-set",
    "config-item-map-indexed",
    "config-item-map-entry",
    "config-item-map-named",
    "shapes",
    "frame",
    "text-box",
    "image",
    "data-pilot-tables",
    "list-style",
    "form",
    "dde-links",
    "event-listeners",
    "chart",
  ]) {
    const nested = master(`<${name}>${paragraph}</${name}>${paragraph}`);
    expect(measure(nested), name).toEqual({ sourceRead: nested.length + 7, expandedText: 4 });
    const empty = master(`<${name}/>${paragraph}`);
    expect(measure(empty)).toEqual({ sourceRead: empty.length, expandedText: 0 });
  }
  const plain = master(`<other>${paragraph}</other>`);
  expect(measure(plain)).toEqual({ sourceRead: plain.length, expandedText: 0 });
});

it("restores paragraph offsets around notes and ignores empty annotation bodies", () => {
  const text = "<p>old</p>";
  for (const inner of ["<annotation/>", "<annotation></annotation>"]) {
    const xml = text + "<p>before" + inner + "after</p>";
    expect(measure(xml).sourceRead).toBe(xml.length);
  }
  const annotated = "<p>X<annotation><p>abc</p></annotation>Y</p>";
  expect(measure(annotated).sourceRead).toBe(annotated.length + annotated.indexOf("</p>"));
  const reset = text + "<p>new<meta/></p>";
  expect(measure(reset).sourceRead).toBe(reset.length + text.indexOf("</p>"));
});

it("accounts for each paragraph after a self-closing paragraph and every literal in the cell", () => {
  expect(cost(repeated("<p/><p>z</p>"))).toBe(6);
  expect(cost(repeated("<p>z</p><p/>"))).toBe(4);
  expect(cost(repeated("<p/>"))).toBe(0);
  expect(cost(repeated("<p/></p>", ' office:string-value="A"'))).toBe(6);
  expect(cost(repeated("<p/></p>", ' table:formula="A"'))).toBe(2);
  expect(cost(repeated('<p>ab<text:s text:c="3"/><text:tab/><text:line-break/></p>'))).toBe(19);
  const embedded = '<span title="x>y">';
  expect(cost(repeated(`<p>${embedded}q</span></p>`))).toBe(2 * (embedded.length + 1));
  expect(cost(embedded)).toBe(0);
  expect(cost(repeated("<p>XX</p>", ' office:string-value="xy" table:formula="of:=1"'))).toBe(18);
  expect(() => measure(row('<table-cell number-columns-repeated="0"/>'))).toThrow(
    ImportArchiveInvalidError,
  );
  expect(() => measure('<text:s text:c="9007199254740992"/>')).toThrow(ImportArchiveTooLargeError);
  expect(cost('<text:s text:c="0"/>')).toBe(1);
});

it("tracks number literals, format aliases, denominator widths and longest definition", () => {
  const wrap = (v: string, name = "N") =>
    `<number:number-style style:name="${name}">${v}</number:number-style>`;
  const style = '<style:style style:name="C" style:data-style-name="N"/>';
  const cells = repeated("", ' table:style-name="C"');
  for (const kind of ["text", "fill-character", "currency-symbol", "embedded-text"]) {
    const value = `<number:${kind}>abc</number:${kind}>`;
    const digit = '<number:fraction number:denominator-value="16"/>';
    const copied = kind === "embedded-text" ? 19 : 9;
    expect(cost(wrap(digit + value) + style + cells)).toBe(copied + 2 * (19 + 8));
    expect(cost(wrap(value) + wrap("") + style + cells)).toBe(9 + 2 * 17);
  }
  expect(cost(wrap("<number:text/>") + style + cells)).toBe(2 * 16);
  expect(cost(wrap("", "NN") + style + cells)).toBe(0);
  expect(cost("<number-style><text>ab</text></number-style>" + style + cells)).toBe(7 + 2 * 15);
  expect(cost('<number-style xmlns:name="N"></number-style>' + style + cells)).toBe(16);
  expect(
    cost(
      "<number-style><text>xyz</text></number-style>".replaceAll(
        "number-style",
        "custom-number-style",
      ),
    ),
  ).toBe(0);
});

it("keeps closed-table and style replay counters separate", () => {
  for (const name of ["table", "工作表"]) {
    const open = `<${name} name="test">`;
    const close = `</${name}>`;
    expect(cost(open + close + close)).toBe(2 * open.length);
    expect(cost(open + close + open + close)).toBe(0);
    expect(cost(`<${name}/>${close}${close}`)).toBe(0);
  }
  const style = '<number-style><number decimal-places="4"/></number-style>';
  expect(cost(style + "</number-style>")).toBe(160 + style.length + 4);
  expect(cost(style + style)).toBe(320);
});
