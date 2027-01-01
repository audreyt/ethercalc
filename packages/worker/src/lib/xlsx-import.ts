/**
 * Inverse of `xlsx-build.ts` — convert an xlsx/ods/fods workbook into a
 * SocialCalc spreadsheet save. Formula-preserving: Excel's `SUM(A1:A2)`
 * lands as a live SocialCalc formula rather than the cached value, so
 * editing the result in EtherCalc still recalculates.
 *
 * Pipeline:
 *   bytes → XLSX.read → for each cell emit a SocialCalc command
 *        → dispatch into a fresh SpreadsheetControl → CreateSpreadsheetSave
 *
 * We go through SocialCalc commands rather than hand-building the save
 * string so the resulting save includes every invariant (audit trail,
 * attribs, default cell/value formats) that `CreateSpreadsheetSave`
 * maintains — identical in shape to a save produced by `csvToSave` or
 * browser-driven edits.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as XLSX from '@e965/xlsx';
import { core } from './sheet-core.ts';
import {
  countFormulaChars,
  loadSocialCalc,
  MAX_SHEET_FORMULA_CHARS,
  newSocialCalcNamespace,
} from '@ethercalc/socialcalc-headless';
import { Buffer } from 'node:buffer';
import { inflateRawSync } from 'node:zlib';
import { encodeColumn, parseCoord, withoutSheetJsDiagnostics } from './xlsx-build.ts';
import {
  MAX_SHEET_CELLS,
  MAX_SOCIALCALC_COL,
  MAX_SOCIALCALC_ROW,
} from './command-limits.ts';

/**
 * Upper bound on the number of populated cells we will replay from an
 * imported workbook. Each cell drives a synchronous SocialCalc
 * `Parse` + `ExecuteSheetCommand` (plus a final full-sheet recalc), so an
 * unbounded count is a CPU/memory DoS primitive: a small, highly-compressed
 * xlsx/ods can declare millions of cells. 200k comfortably covers any real
 * spreadsheet while capping the replay work. Exported so callers/tests can
 * reference the limit.
 */
export const MAX_IMPORT_CELLS = MAX_SHEET_CELLS;

/** Thrown by `xlsxToSave` when an import exceeds {@link MAX_IMPORT_CELLS}. */
export class ImportTooLargeError extends Error {
  readonly cellCount: number;
  constructor(cellCount: number) {
    super(`xlsx/ods import exceeds ${MAX_IMPORT_CELLS} cells (${cellCount})`);
    this.name = 'ImportTooLargeError';
    this.cellCount = cellCount;
  }
}

/**
 * Longest prefix of a rejected cell address that an error message repeats.
 * The file supplies that text and can stretch it to the full inflated-size
 * budget; the message is the 400 body, kept in memory until the client reads.
 */
const MAX_QUOTED_COORD_CHARS = 64;

/**
 * Thrown when a workbook cell or merge ends beyond SocialCalc's ZZ column.
 * SocialCalc's `coordToCr("AAA1")` returns `{col:0}` and silently drops the
 * cell during `ExecuteSheetCommand` — that is unintentional data loss, so
 * imports reject the whole workbook before replay rather than clipping.
 */
export class ImportColumnOutOfRangeError extends Error {
  readonly coord: string;
  /** 1-based column index that exceeded {@link MAX_SOCIALCALC_COL}. */
  readonly column: number;
  constructor(coord: string, column: number) {
    super(
      `xlsx/ods import column ${coord.slice(0, MAX_QUOTED_COORD_CHARS)} exceeds SocialCalc max ZZ (${MAX_SOCIALCALC_COL}); column index ${column}`,
    );
    this.name = 'ImportColumnOutOfRangeError';
    this.coord = coord;
    this.column = column;
  }
}

/** Thrown when a workbook cell or merge exceeds the maintained row ceiling. */
export class ImportRowOutOfRangeError extends Error {
  readonly coord: string;
  readonly row: number;
  constructor(coord: string, row: number) {
    super(
      `xlsx/ods import row ${coord.slice(0, MAX_QUOTED_COORD_CHARS)} exceeds EtherCalc max ${MAX_SOCIALCALC_ROW}; row index ${row}`,
    );
    this.name = 'ImportRowOutOfRangeError';
    this.coord = coord;
    this.row = row;
  }
}

/** Thrown when a sparse workbook's declared rectangular extent is too large. */
export class ImportDimensionsTooLargeError extends Error {
  readonly rows: number;
  readonly columns: number;
  constructor(rows: number, columns: number) {
    super(
      `xlsx/ods import dimensions ${columns}x${rows} exceed ${MAX_SHEET_CELLS} cells`,
    );
    this.name = 'ImportDimensionsTooLargeError';
    this.rows = rows;
    this.columns = columns;
  }
}

export const MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
export const MAX_WORKBOOK_READ_BYTES = 100 * 1024 * 1024;
/**
 * SheetJS stores every relationship under a key made of its part's folder
 * plus the target, so the folder is copied once per relationship. Past
 * 16,383 characters V8 hashes a string by its length only, and keys that
 * share a long folder then all land in one bucket.
 */
const MAX_IMPORT_MEMBER_NAME_BYTES = 255;
export const MAX_WORKBOOK_LOOKUP_CHARS = 16 * 1024 * 1024;

export class ImportArchiveTooLargeError extends Error {
  readonly byteCount: number;
  readonly limit: number;
  constructor(byteCount: number, limit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES, unit = 'bytes') {
    super(`xlsx/ods import expands to ${byteCount} ${unit} (limit ${limit})`);
    this.name = 'ImportArchiveTooLargeError';
    this.byteCount = byteCount;
    this.limit = limit;
  }
}

export class ImportArchiveInvalidError extends Error {
  constructor() {
    super('invalid workbook archive');
    this.name = 'ImportArchiveInvalidError';
  }
}

export class ImportOdfUnsupportedFeatureError extends Error {
  constructor() {
    super('ODF conditional style maps are unsupported for import');
    this.name = 'ImportOdfUnsupportedFeatureError';
  }
}

const MAX_XML_ATTRIBUTE_LENGTH = 2048;
const ODF_FORMAT_STYLE = /^(?:number|currency|percentage|date|time|text|boolean)-style$/;
const ODF_FORMAT_LITERAL = /^(?:text|fill-character|currency-symbol|embedded-text)$/;
/** An upper bound on what one tag appends to a number format besides widths (`0.00E+00`). */
const ODF_FORMAT_TOKEN_LENGTH = 8;
/** Element names that SheetJS's content reader pushes on its state stack... */
const ODF_STATE =
  /^(?:document|document-content|电子表格文档|spreadsheet|主体|scripts|styles|font-face-decls|master-styles|annotation)$/;
/** ...and the ones whose tags reset the paragraph start to offset 0 as well. */
const ODF_REWINDING_STATE =
  /^(?:meta|元数据|settings|config-item-set|config-item-map-(?:indexed|entry|named)|shapes|frame|text-box|image|data-pilot-tables|list-style|form|dde-links|event-listeners|chart)$/;
/**
 * A tag spelled the way XML spells it. SheetJS reads attributes off closing
 * tags too, and out of the value of an attribute whose name contains a `/`.
 */
const ODF_PLAIN_TAG = /^<(?:\/[^\s/]+\s*|[^\s/]+(?:\s+[^\s/"]+"[^"]*")*\s*\/?)>$/;

/**
 * Every element the ODF reader in SheetJS pushes on its state stack. While
 * `master-styles` is the top one it reads no paragraph, and each name from
 * `annotation` onwards makes it lose the start of the paragraph that is open.
 */
const ODF_READER_SCOPES = new Set([
  'document', 'document-content', '电子表格文档', 'spreadsheet', '主体', 'scripts', 'styles',
  'font-face-decls', 'master-styles',
  'annotation', 'meta', '元数据', 'settings', 'config-item-set', 'config-item-map-indexed',
  'config-item-map-entry', 'config-item-map-named', 'shapes', 'frame', 'text-box', 'image',
  'data-pilot-tables', 'list-style', 'form', 'dde-links', 'event-listeners', 'chart',
]);

/**
 * Find the flat ODF root after XML declarations and comments of any length.
 * Returns the document from its root tag on, behind a minimal XML declaration,
 * or `null` when `xml` is not flat ODF. That text is what gets checked and
 * what gets read, so SheetJS never sees the skipped prolog and cannot read the
 * upload as anything but ODF.
 */
function flatOdfDocument(xml: string): string | null {
  // The flat ODF root tag in the one shape SheetJS's tag pattern (`xlmlregex`)
  // matches: whitespace-separated `name="value"` attributes, double-quoted,
  // with no `<` in a value. SheetJS skips a root it does not match, and the
  // first tag behind it then picks the reader.
  const flatOdfRoot = /^<office:document(?:\s+[^<>=?"'\s]+="[^"<]*")*\s*>/;
  // `XLSX.read` ignores the caller's format. For text it sniffs the first
  // 1,024 characters (`,` or `;` ahead of the first `>` selects delimited
  // text; `<table`, `<div`... without `<?xml` selects HTML) and then takes the
  // first tag it matches anywhere, inside a processing instruction too. Only
  // `<office:document>` there selects the ODF reader. This declaration directly
  // in front of the root tag settles all three.
  const flatOdfDeclaration = '<?xml version="1.0"?>'.padEnd(1024);
  // TextDecoder strips a UTF-8 BOM, if present.
  let offset = 0;
  while (offset < xml.length) {
    while (offset < xml.length) {
      const char = xml.charCodeAt(offset);
      if (char !== 0x20 && char !== 0x09 && char !== 0x0a && char !== 0x0d) break;
      offset++;
    }
    if (xml.startsWith('<!--', offset)) {
      const end = xml.indexOf('-->', offset + 4);
      if (end < 0) return null;
      offset = end + 3;
    } else if (xml.startsWith('<?', offset)) {
      const end = xml.indexOf('?>', offset + 2);
      if (end < 0) return null;
      offset = end + 2;
    } else {
      const fromRoot = xml.slice(offset);
      return flatOdfRoot.test(fromRoot) ? flatOdfDeclaration + fromRoot : null;
    }
  }
  return null;
}

/**
 * The ODF XML that SheetJS is given to parse. For every cell it walks the
 * whole list of matrix ranges met so far, ranges × cells of work, to fill in
 * a field this import never reads. Spelling one character of the attribute
 * name as a character reference leaves SheetJS with a name it does not look
 * for, while in text the reference still reads as that character. Comments
 * are removed first, as SheetJS does: one could otherwise join the name up.
 */
function odfReadText(xml: string): string {
  let stripped = '';
  let last = 0;
  for (let start = xml.indexOf('<!--'); start >= 0; start = xml.indexOf('<!--', last)) {
    const end = xml.indexOf('-->', start + 4);
    if (end < 0) throw new ImportArchiveInvalidError();
    stripped += xml.slice(last, start);
    last = end + 3;
  }
  stripped += xml.slice(last);
  // Flat files are stripped twice; the first pass must leave nothing for the second.
  if (stripped.includes('<!--')) throw new ImportArchiveInvalidError();
  return stripped.replace(/-(?=matrix-rows-spanned)/gi, '&#45;');
}

/**
 * Rewrite ODF XML the way SheetJS does before it looks for tags: comments
 * go first, then a leading DOCTYPE up to the first element. Either step can
 * hide a tag from the reader or splice one together.
 */
function normalizeOdfXml(xml: string): string {
  const stripped = odfReadText(xml);
  // A DOCTYPE in the first 1024 characters is cut out up to the first `<\w`;
  // if that lies ahead of it, the text between the two is read twice instead.
  const doctype = stripped.slice(0, 1024).indexOf('<!DOCTYPE');
  const element = doctype < 0 ? -1 : stripped.search(/<\w/);
  const normalized = element < 0 ? stripped : stripped.slice(0, doctype) + stripped.slice(element);
  // SheetJS repeats that cut inside every number style, so none may be left for it.
  if (normalized.includes('<!DOCTYPE')) throw new ImportArchiveInvalidError();
  return normalized;
}

/**
 * A tag's attributes, split the way SheetJS's `parsexmltag` splits them. The
 * name of each match ends at its first `=`, not where the pattern stopped,
 * and only spaces are skipped in front of the value. A namespace prefix is
 * then dropped, an unprefixed name is cut at `_`, and the reader keeps the
 * last duplicate; every occurrence is yielded, so callers see them all.
 */
const attributes = /\s[^"\s?>/]+\s*=\s*(?:"[^"]*"|'[^']*'|[^'">\s]+)/g;
function* sheetJsAttributes(tag: string): Generator<[key: string, value: string, rawName: string]> {
  for (const [attribute] of tag.matchAll(attributes)) {
    const equals = attribute.indexOf('=');
    const rawName = attribute.slice(1, equals).trim();
    if (rawName.length > MAX_XML_ATTRIBUTE_LENGTH) throw new ImportArchiveInvalidError();
    const colon = rawName.indexOf(':');
    const underscore = rawName.indexOf('_');
    const key = (colon >= 0
      ? rawName.slice(colon + 1)
      : underscore > 0 ? rawName.slice(0, underscore) : rawName).toLowerCase();
    let at = equals + 1;
    while (attribute[at] === ' ') at++;
    const quoted = attribute[at] === '"' || attribute[at] === "'";
    yield [key, quoted ? attribute.slice(at + 1, -1) : attribute.slice(at), rawName];
  }
}

/**
 * Number formats and hyperlinks are never used by the import, yet SheetJS
 * can make either many times the size of the XML it came from. It builds a
 * format when it meets the end tag and a link when it meets the start tag,
 * matching the exact name after comments are removed. Change the case of
 * one letter in those names and nothing else, so no offset the limits were
 * checked against moves.
 */
/**
 * SheetJS expands ODF row and cell repetition while parsing XML. Check the
 * expanded rectangular extent first, while the representation is still
 * small. This covers flat FODS and an ODS archive's content.xml alike.
 *
 * The content reader also remembers what the last opening tag left behind (an
 * offset, a parsed tag, the cell under construction) and copies from it at
 * every closing tag, even when no such element is open any more. When that
 * reader gets the text (`content`), track its state and charge every copy.
 */
function enforceOdfXmlLimits(source: string, expandedText = 0, isContent = true): number {
  const odfFormatDigitBytes = 40;
  const maxOdfTextSpaces = 1024 * 1024;
  const maxOdfFormatWidth = 4096;
  const odfFormatWidthAttributes = [
    'decimal-places',
    'min-decimal-places',
    'min-integer-digits',
    'min-exponent-digits',
    'min-numerator-digits',
    'min-denominator-digits',
  ];
  const xml = normalizeOdfXml(source);
  // SheetJS's ODF tokenizer (`xlmlregex`), anchored. The reader expands only
  // what this matches, so the preflight must split tags the same way.
  const tagAt = /<(\/?)([^\s?><!/:"]*:|)([^\s?<>:/"]+)(?:\s+[^<>=?"'\s]+="[^"]*?")*\s*\/?>/y;
  let offset = 0;
  let totalCells = 0;
  let tableRows = 0;
  let tableColumns = 0;
  let rowRepeat = 0;
  let rowColumns = 0;
  let cellRepeat = 1;
  let openCell = '';
  let cellMayRepeat = false;
  let annotations = 0;
  let cdataEnd = -1;
  let sourceRead = xml.length;
  // Positions below count each `<text:s>` at its expanded width.
  let spacesBefore = 0;
  let paragraphStart = 0;
  let annotatedStart = 0;
  let paragraphsEnd = 0;
  const scopes: string[] = [];
  // Running totals: the characters a paragraph keeps, and what expanded
  // spaces and format widths put ahead of an offset.
  let text = 0;
  let filledSpaces = 0;
  let filledWidths = 0;
  // Closing a number style parses it again from the last opening style tag.
  let style = { filledStart: 0, names: [] as string[], copies: 0 };
  let styleEnd = 0;
  let literalStart = xml.length;
  let format = 0;
  const formats = new Map<string, number>();
  const cellFormats = new Map<string, number>();
  // A paragraph is copied from `start`. A cell keeps it once `start` has moved.
  const rewound = { start: 0, text: 0, length: 0, moved: false };
  const inMasterStyles: boolean[] = [];
  let paragraph = rewound;
  let outerParagraph = rewound;
  let paragraphEnd = 0;
  let cell = { text: 0, format: 0, stringValue: false };
  let creator = { start: 0, length: 0 };
  let comment = 0;
  let comments = 0;
  let link = 0;
  let tableTag = 0;
  let closedTableTag = 0;

  const parseCount = (raw: string, allowZero: boolean): number => {
    if (!/^[0-9]+$/.test(raw) || (!allowZero && raw[0] === '0')) {
      throw new ImportArchiveInvalidError();
    }
    const count = Number(raw);
    if (!Number.isSafeInteger(count)) throw new ImportArchiveTooLargeError(count);
    return count;
  };
  const chargeText = (count: number): void => {
    expandedText += count;
    if (expandedText > MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new ImportArchiveTooLargeError(expandedText);
    }
  };
  const finishRow = (): void => {
    if (rowRepeat === 0) return;
    if (openCell) throw new ImportArchiveInvalidError();
    tableRows += rowRepeat;
    tableColumns = Math.max(tableColumns, Math.max(1, rowColumns));
    totalCells = core.repeated(totalCells, rowRepeat, rowColumns);
    if (
      !core.gridFits(tableRows, tableColumns, MAX_SOCIALCALC_ROW, MAX_SOCIALCALC_COL, MAX_SHEET_CELLS) ||
      !core.fits(0, totalCells, MAX_IMPORT_CELLS)
    ) {
      throw new ImportDimensionsTooLargeError(tableRows, tableColumns);
    }
    rowRepeat = 0;
    rowColumns = 0;
    cellRepeat = 1;
  };
  const define = (lengths: Map<string, number>, names: string[], length: number): void => {
    for (const name of names) {
      if (length > (lengths.get(name) ?? 0)) lengths.set(name, length);
    }
  };

  while (offset < xml.length) {
    const start = xml.indexOf('<', offset);
    if (start < 0) break;
    // The archive limit covers literal text once; a repeated row or cell
    // copies it per repetition.
    chargeText((start - offset) * (Math.max(1, rowRepeat) * cellRepeat - 1));
    text += start - offset;
    tagAt.lastIndex = start;
    const element = tagAt.exec(xml);
    if (!element) {
      if (xml.startsWith('<![CDATA[', start)) {
        if (cdataEnd < start + 9) cdataEnd = xml.indexOf(']]>', start + 9);
        if (cdataEnd < 0) throw new ImportArchiveInvalidError();
      } else {
        const end = xml.indexOf('>', start);
        const next = xml.indexOf('<', start + 1);
        if (end < 0 || (next >= 0 && next < end)) throw new ImportArchiveInvalidError();
      }
      offset = start + 1;
      continue;
    }
    const tag = element[0];
    offset = start + tag.length;
    // SheetJS removes an underscore suffix from element names before dispatch,
    // and matches them case-sensitively.
    const name = element[3]!.replace(/_.*/, '');
    const closing = element[1] === '/';
    const selfClosing = /\/\s*>$/.test(tag);
    // A closing tag holds a name and nothing else. SheetJS tokenizes attributes
    // and a trailing `/` on one too, then treats it like an opening tag.
    if (closing && (selfClosing || tag.includes('"'))) throw new ImportArchiveInvalidError();
    const isRow = name === 'table-row' || name === '行';
    const isCell = name === 'table-cell' || name === 'covered-table-cell' || name === '数据';
    const isSpace = name === 's';
    let styleMapAttribute = false;
    let repeatedRows = 1;
    let repeatedColumns = 1;
    let spaces = 1;
    let cellText = 0;
    let stringValue = false;
    let styleFormat = 0;
    const styleNames: string[] = [];
    for (const [key, raw, rawName] of sheetJsAttributes(tag)) {
      if (key === 'apply-style-name' || key === 'condition') styleMapAttribute = true;
      if (isRow && !closing && key === 'number-rows-repeated') {
        const count = parseCount(raw, false);
        if (count > MAX_IMPORT_CELLS) throw new ImportTooLargeError(count);
        repeatedRows = Math.max(repeatedRows, count);
      } else if (isCell && !closing && key === 'number-columns-repeated') {
        const count = parseCount(raw, false);
        if (count > MAX_IMPORT_CELLS) throw new ImportTooLargeError(count);
        repeatedColumns = Math.max(repeatedColumns, count);
      } else if (isSpace && !closing && key === 'c') {
        const count = parseCount(raw, true);
        if (count > maxOdfTextSpaces) {
          throw new ImportArchiveTooLargeError(count, maxOdfTextSpaces);
        }
        spaces = Math.max(spaces, count);
      } else if (odfFormatWidthAttributes.includes(key)) {
        const count = parseCount(raw, true);
        if (count > maxOdfFormatWidth) {
          throw new ImportArchiveTooLargeError(count, maxOdfFormatWidth);
        }
        chargeText(count * odfFormatDigitBytes);
        filledWidths += count;
        // A scientific number may write the same width out twice.
        format += 2 * count;
      } else if (isCell && !closing && (key === 'string-value' || key === 'formula')) {
        cellText += raw.length;
        stringValue ||= key === 'string-value';
      } else if (key === 'denominator-value') {
        format += raw.length;
      } else if (key === 'name' && !rawName.startsWith('xmlns:')) {
        styleNames.push(raw);
      } else if (key === (isCell ? 'style-name' : 'data-style-name')) {
        styleFormat = Math.max(styleFormat, (isCell ? cellFormats : formats).get(raw) ?? 0);
      }
    }
    if (isContent && !ODF_PLAIN_TAG.test(tag)) throw new ImportArchiveInvalidError();
    // The pattern passes over an attribute whose name holds a `/` and then
    // finds attributes inside its value, where SheetJS cuts name from value
    // at a different `=`. Such a tag keeps a quote once the matches are gone.
    if (tag.replace(attributes, '').includes('"')) throw new ImportArchiveInvalidError();
    if (name === 'map' && !closing &&
      (element[2]!.toLowerCase().startsWith('style:') || styleMapAttribute)) {
      throw new ImportOdfUnsupportedFeatureError();
    }
    if ((isSpace || name === 'line-break' || tag.startsWith('<text:tab')) && !closing) {
      chargeText(spaces * Math.max(1, rowRepeat) * cellRepeat);
      spacesBefore += spaces;
    }
    if (name === 'p' || name === '文本串') {
      // SheetJS copies, at each end tag, everything since the last paragraph
      // start it recorded, whichever paragraph that was. The part a previous
      // end tag copied already is read a second time and is charged as source.
      if (isContent && scopes.at(-1) !== 'master-styles') {
        if (closing) {
          sourceRead += Math.max(0, paragraphsEnd - paragraphStart);
          enforceImportTextLimit(sourceRead);
          paragraphsEnd = start + spacesBefore;
        } else if (!selfClosing) {
          paragraphStart = start + spacesBefore;
        }
      }
    } else if (ODF_READER_SCOPES.has(name)) {
      if (closing) scopes.pop();
      else if (!selfClosing) scopes.push(name);
      if (name !== 'annotation') {
        paragraphStart = 0;
      } else if (closing) {
        paragraphStart = annotatedStart;
      } else if (!selfClosing) {
        annotatedStart = paragraphStart;
        paragraphStart = 0;
      }
    }
    if ((isSpace || name === 'line-break' || tag.startsWith('<text:tab')) && !closing) {
      text += spaces;
      filledSpaces += spaces;
    }
    if (isContent) {
      // A style on which the reader sees no name is filed as "undefined".
      if (styleNames.length === 0 || !/[ \r\n]/.test(tag)) styleNames.push('undefined');
      const rewinds = ODF_REWINDING_STATE.test(name);
      if (rewinds || ODF_STATE.test(name)) {
        if (closing) inMasterStyles.pop();
        else if (!selfClosing) inMasterStyles.push(name === 'master-styles');
      }

      if (ODF_FORMAT_STYLE.test(name)) {
        if (closing) {
          // normalizeOdfXml already rejects DOCTYPE anywhere in the normalized text.
          chargeText(style.copies + Math.max(0, styleEnd - style.filledStart));
          styleEnd = offset + filledWidths;
          define(formats, style.names, format + ODF_FORMAT_TOKEN_LENGTH);
          format = 0;
        } else if (!selfClosing) {
          style = { filledStart: start + filledWidths, names: styleNames, copies: 0 };
          literalStart = xml.length;
          format = 0;
        }
      } else if (!ODF_FORMAT_LITERAL.test(name) || selfClosing) {
        format += ODF_FORMAT_TOKEN_LENGTH;
      } else if (closing) {
        // In quotes, each quote doubled. Embedded text splits the format built so far.
        const literal = 2 * Math.max(0, start - literalStart) + 3;
        format += literal;
        style.copies += name === 'embedded-text' ? format : literal;
      } else {
        literalStart = offset;
      }

      if (rewinds) {
        paragraph = rewound;
      } else if (name === 'annotation') {
        if (closing) {
          // A cell's comment list holds its last comment once per entry.
          comment = tag.length + paragraph.length + creator.length;
          comments++;
          paragraph = outerParagraph;
        } else if (!selfClosing) {
          outerParagraph = paragraph;
          paragraph = rewound;
        }
        creator = { start: 0, length: 0 };
      } else if (name === 'creator') {
        if (closing) creator.length = start - creator.start;
        else creator.start = offset;
      } else if (name === 'p' || name === '文本串') {
        // Paragraph tags directly under `master-styles` are ignored by the reader.
        if (!inMasterStyles.at(-1)) {
          if (closing) {
            chargeText(Math.max(0, paragraphEnd - paragraph.start));
            paragraphEnd = start + filledSpaces;
            paragraph = {
              ...paragraph,
              length: paragraph.length + Math.sign(paragraph.length) + text - paragraph.text,
              // After a `string-value` the reader treats this tag as an opening one.
              moved: paragraph.moved || cell.stringValue,
            };
          } else if (selfClosing) {
            paragraph = { ...paragraph, length: paragraph.length + 1 };
          } else {
            paragraph = { start: offset + filledSpaces, text, length: paragraph.length, moved: true };
          }
        }
      } else if (name === 'style') {
        define(cellFormats, styleNames, Math.max(styleFormat, formats.get('undefined') ?? 0));
      } else if (name === 'a') {
        // The parsed tag may list every attribute twice, the second time lower-cased.
        if (!closing) link = 2 * tag.length;
      } else if (name === 'table' || name === '工作表') {
        if (closing) {
          // Writes out the last opening tag; the archive limit covers the first time.
          chargeText(closedTableTag);
          closedTableTag = tableTag;
        } else if (!selfClosing) {
          tableTag = 2 * tag.length;
          closedTableTag = 0;
        }
      } else if (isCell && name !== 'covered-table-cell') {
        if (closing) {
          // Text inside the cell is charged above; this is what it holds beyond that.
          const taken = paragraph.moved ? paragraph.length - (text - cell.text) : 0;
          chargeText(Math.max(0, taken) * (rowRepeat * cellRepeat - 1));
          // Repeated rows share one cell. Every further column is a deep copy.
          chargeText((comments * comment + link + cell.format) * rowRepeat * (cellRepeat - 1));
        } else if (!selfClosing) {
          paragraph = outerParagraph = rewound;
          comments = 0;
          link = 0;
        }
      }

      // Text loses its markup through `<[^<>]*>`, which removes only part of a tag like this.
      if (tag.includes('<', 1) || tag.indexOf('>') < tag.length - 1) {
        if (openCell) chargeText(tag.length * (rowRepeat * cellRepeat - 1));
        text += tag.length;
      }
      if (isCell && !closing) cell = { text, format: styleFormat, stringValue };
    }
    if (name === 'table' || name === '工作表') {
      if (!closing) {
        finishRow();
        tableRows = 0;
        tableColumns = 0;
      }
    } else if (isRow) {
      if (closing) finishRow();
      else {
        finishRow();
        rowRepeat = repeatedRows;
        if (selfClosing) finishRow();
      }
    } else if (isCell) {
      // A covered cell that a table-cell end tag closes would store the text
      // of the cell before it, under its own repeat count.
      if (rowRepeat === 0 || openCell !== (closing ? name : '')) {
        throw new ImportArchiveInvalidError();
      }
      // The reader appends the same comment object for every `</annotation>`,
      // so a copied column carries the last note's text once per annotation.
      // Only non-covered cell tags not ending in `/>` clear or read that list.
      if (name !== 'covered-table-cell' && !selfClosing) {
        if (closing && cellMayRepeat && annotations > 1) throw new ImportArchiveInvalidError();
        annotations = 0;
      }
      if (closing) {
        openCell = '';
        cellRepeat = 1;
      } else {
        paragraphStart = annotatedStart = 0;
        rowColumns += repeatedColumns;
        openCell = selfClosing ? '' : name;
        cellRepeat = selfClosing ? 1 : repeatedColumns;
        // The reader may split attributes differently, but a tag that never
        // spells the attribute's name cannot give it a repeat count.
        cellMayRepeat = /number-columns-repeated/i.test(tag);
        if (rowColumns > MAX_SOCIALCALC_COL) {
          throw new ImportDimensionsTooLargeError(Math.max(1, tableRows + rowRepeat), rowColumns);
        }
        chargeText(cellText * (rowRepeat * cellRepeat - 1));
      }
    } else if (name === 'annotation' && closing) {
      annotations++;
    }
  }
  finishRow();
  return expandedText;
}

export function assertWorkbookFormat(
  bytes: Uint8Array,
  format: 'xlsx' | 'ods' | 'fods' | 'ods-or-fods',
): void {
  const zip =
    bytes.length >= 4 &&
    bytes[0] === 0x50 && bytes[1] === 0x4b &&
    bytes[2] === 0x03 && bytes[3] === 0x04;
  if (zip && format !== 'fods') return;
  if (format === 'fods' || format === 'ods-or-fods') {
    if (flatOdfDocument(new TextDecoder('utf-8').decode(bytes)) !== null) return;
  }
  throw new ImportArchiveInvalidError();
}

export function enforceImportArchiveLimit(bytes: Uint8Array): void {
  // Every read below is bounds-guarded, so the index is always populated —
  // the assertion keeps the bitwise arithmetic typed under
  // `noUncheckedIndexedAccess` without reaching for `any`.
  const b = (index: number): number => bytes[index] as number;
  const length = bytes.length;
  // Stryker disable all
  if (length < 2 || b(0) !== 0x50 || b(1) !== 0x4b) {
    return;
  }
  if (length < 22) {
    return;
  }
  let eocdOffset = -1;
  const startScan = length - 22;
  const endScan = Math.max(0, length - 22 - 0xffff);
  for (let i = startScan; i >= endScan; i--) {
    if (
      b(i) === 0x50 &&
      b(i + 1) === 0x4b &&
      b(i + 2) === 0x05 &&
      b(i + 3) === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
// Stryker restore all
  if (eocdOffset === -1) {
    return;
  }
  const entryCount = b(eocdOffset + 10) | (b(eocdOffset + 11) << 8);
  const cdSize = (b(eocdOffset + 12) | (b(eocdOffset + 13) << 8) | (b(eocdOffset + 14) << 16) | (b(eocdOffset + 15) << 24)) >>> 0;
  const cdOffset = (b(eocdOffset + 16) | (b(eocdOffset + 17) << 8) | (b(eocdOffset + 18) << 16) | (b(eocdOffset + 19) << 24)) >>> 0;

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ImportArchiveTooLargeError(Number.MAX_SAFE_INTEGER);
  }

  let offset = cdOffset;
  if (offset + 4 <= length) {
    const sig = (b(offset) | (b(offset + 1) << 8) | (b(offset + 2) << 16) | (b(offset + 3) << 24)) >>> 0;
    if (sig !== 0x02014b50) {
      const expectedEocdOffset = cdOffset + cdSize;
      if (expectedEocdOffset < eocdOffset) {
        const prefixLength = eocdOffset - expectedEocdOffset;
        const testOffset = cdOffset + prefixLength;
        /* istanbul ignore else -- expectedEocdOffset sits ~22B before buffer end, so testOffset + 4 <= length is always true. Defensive guard. */
        if (testOffset + 4 <= length) {
          const testSig = (b(testOffset) | (b(testOffset + 1) << 8) | (b(testOffset + 2) << 16) | (b(testOffset + 3) << 24)) >>> 0;
          if (testSig === 0x02014b50) {
            offset = testOffset;
          }
        }
      }
    }
  }

  let totalUncompressedSize = 0;
  for (let i = 0; i < entryCount; i++) {
    // Stryker disable next-line all : equivalent check on out-of-bounds offset
    if (offset + 46 > length) {
      return;
    }
    const signature = (b(offset) | (b(offset + 1) << 8) | (b(offset + 2) << 16) | (b(offset + 3) << 24)) >>> 0;
    if (signature !== 0x02014b50) {
      return;
    }
    const compressedSize = (b(offset + 20) | (b(offset + 21) << 8) | (b(offset + 22) << 16) | (b(offset + 23) << 24)) >>> 0;
    const uncompressedSize = (b(offset + 24) | (b(offset + 25) << 8) | (b(offset + 26) << 16) | (b(offset + 27) << 24)) >>> 0;
    const fileNameLength = b(offset + 28) | (b(offset + 29) << 8);
    const extraLength = b(offset + 30) | (b(offset + 31) << 8);
    const commentLength = b(offset + 32) | (b(offset + 33) << 8);

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new ImportArchiveTooLargeError(Number.MAX_SAFE_INTEGER);
    }

    // Stryker disable next-line all : equivalent check on out-of-bounds offset
    if (offset + 46 + fileNameLength > length) {
      return;
    }

    const nameBytes = bytes.subarray(offset + 46, offset + 46 + fileNameLength);
    const name = new TextDecoder().decode(nameBytes);
    const normName = name.replace(/^\/+/, '').toLowerCase();

    const isRelevant =
      normName === '[content_types].xml' ||
      normName === 'xl/workbook.xml' ||
      normName === 'xl/_rels/workbook.xml.rels' ||
      normName === 'xl/sharedstrings.xml' ||
      normName === 'xl/styles.xml' ||
      normName === 'content.xml' ||
      normName === 'styles.xml' ||
      normName === 'meta.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/.test(normName) ||
      /^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/.test(normName);

    if (isRelevant) {
      if (uncompressedSize > MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new ImportArchiveTooLargeError(uncompressedSize);
      }
      totalUncompressedSize += uncompressedSize;
      if (totalUncompressedSize > MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new ImportArchiveTooLargeError(totalUncompressedSize);
      }
    }

    offset += 46 + fileNameLength + extraLength + commentLength;
  }
}

/**
 * SheetJS's worksheet reader walks every address of each hyperlink range
 * while parsing and creates a cell wherever none exists, so the post-read
 * limits come too late. Charge one range the way that walk runs it: the row
 * loop turns even when the column span is empty, and it never ends once a row
 * index passes 2^53. Corners are zero-based, -1 for a missing part.
 */
function countHyperlinkRangeCells(
  start: { r: number; c: number },
  end: { r: number; c: number },
): number {
  if (start.r > end.r) return 0;
  if (end.r > MAX_SOCIALCALC_ROW - 1) {
    throw new ImportRowOutOfRangeError(`hyperlink:e.r=${end.r}`, end.r + 1);
  }
  if (start.c > end.c) return end.r - start.r + 1;
  if (end.c > MAX_SOCIALCALC_COL - 1) {
    throw new ImportColumnOutOfRangeError(`hyperlink:e.c=${end.c}`, end.c + 1);
  }
  return (end.r - start.r + 1) * (end.c - start.c + 1);
}

/** One corner of a range as SheetJS's `safe_decode_range` accumulates it. */
function decodeHyperlinkCorner(letters: string, digits: string): { r: number; c: number } {
  let column = 0;
  for (let i = 0; i < letters.length; i++) {
    column = 26 * column + letters.charCodeAt(i) - 64;
  }
  return { r: Number(digits) - 1, c: column - 1 };
}

/** SpreadsheetML worksheets: the `ref` of every `<hyperlink>` tag. */
function countXmlHyperlinkCells(xml: string): number {
  let cells = 0;
  for (const [tag] of xml.matchAll(/<(?:\w+:)?hyperlink [^<>]*>/g)) {
    for (const [key, ref] of sheetJsAttributes(tag)) {
      if (key !== 'ref') continue;
      const corners = /^([A-Z]*)([0-9]*)(?::([A-Z]*)([0-9]*))?/.exec(ref)!;
      const start = decodeHyperlinkCorner(corners[1]!, corners[2]!);
      const end = corners[3] === undefined
        ? start
        : decodeHyperlinkCorner(corners[3], corners[4]!);
      cells += countHyperlinkRangeCells(start, end);
    }
  }
  return cells;
}

/**
 * The text SheetJS may read from an archive entry: UTF-8, or UTF-16 behind a
 * byte-order mark. Its Buffer path looks for the big-endian mark one byte late.
 */
function decodeArchiveEntryTexts(content: Uint8Array): string[] {
  return [new TextDecoder('utf-8').decode(content), ...decodeUtf16EntryTexts(content)];
}

function decodeUtf16EntryTexts(content: Uint8Array): string[] {
  const texts: string[] = [];
  if (content[0] === 0xff && content[1] === 0xfe) {
    texts.push(new TextDecoder('utf-16le').decode(content.subarray(2)));
  }
  if (
    (content[0] === 0xfe && content[1] === 0xff) ||
    (content[1] === 0xfe && content[2] === 0xff)
  ) {
    texts.push(new TextDecoder('utf-16be').decode(content.subarray(2)));
  }
  return texts;
}

/** Tags where SheetJS's workbook and threaded-comment readers begin a span or copy one. */
const OOXML_SPAN_TAGS = new Map([
  ['<definedName', 0], ['</definedName>', 0],
  ['<threadedComment', 1], ['</threadedComment>', 1],
  ['<text', 2], ['<text>', 2], ['</text>', 2],
]);
/** Likewise for the VML reader, whose two elements share a single start. */
const VML_SPAN_TAGS = new Map([
  ['<Row', 0], ['<Row>', 0], ['</Row>', 0],
  ['<Column', 0], ['<Column>', 0], ['</Column>', 0],
]);

/** How many characters closing tags copy over again, counted from each span's start. */
function countRereadSpans(xml: string, spanTags: ReadonlyMap<string, number>): number {
  const starts = [0, 0, 0];
  const ends = [0, 0, 0];
  let reread = 0;
  // SheetJS's OOXML tokenizer (`tagregex`), then the tag name its readers switch on.
  for (const { 0: tag, index } of xml.matchAll(
    /<[/?]?[a-zA-Z0-9:_-]+(?:\s+[^"\s?<>/]+\s*=\s*(?:"[^"]*"|'[^']*'|[^'"<>\s=]+))*\s*[/?]?>/g,
  )) {
    const span = spanTags.get(tag.split(/[ \r\n]/, 1)[0]!.replace(/<(\/?)\w+:/, '<$1'));
    if (span === undefined) continue;
    if (tag[1] === '/') {
      reread += Math.max(0, ends[span]! - starts[span]!);
      ends[span] = index;
    } else {
      starts[span] = index;
    }
  }
  return reread;
}

/**
 * The text SheetJS copies a further time whenever it reads an OOXML part.
 * Which reader a part goes to depends on relationships, so count for each.
 */
function countRereadOoxmlText(content: Uint8Array): number {
  let reread = 0;
  decodeArchiveEntryTexts(content).forEach((xml, index) => {
    if (/<\/(?:\w+:)?(?:definedName|threadedComment|text)>/.test(xml)) {
      // Those readers split UTF-8 bytes into tags, and `\s` matches other bytes than characters.
      const bytes = index === 0 ? content : new TextEncoder().encode(xml);
      reread += countRereadSpans(new TextDecoder('latin1').decode(bytes), OOXML_SPAN_TAGS);
    }
    // The VML reader cuts out every shape and splits it into tags separately.
    for (const upToClose of xml.split(/<\/(?:\w+:)?shape>/).slice(0, -1)) {
      const shape = upToClose.search(/<(?:\w+:)?shape\b[^<>]*>/);
      if (shape >= 0) reread += countRereadSpans(upToClose.slice(shape), VML_SPAN_TAGS);
    }
  });
  return reread;
}

/**
 * A ZIP member's name as SheetJS compares it when it looks a member up: under
 * its `Root Entry/` container root, case-insensitive, with `\` for `/`.
 */
function sheetJsMemberName(name: string): string {
  const path = name.startsWith('Root Entry/')
    ? name
    : `Root Entry/${name}`.replace('//', '/');
  return path.slice('Root Entry/'.length).toLowerCase().replace(/\\/g, '/');
}

/** Charges whatever `SocialCalc.encodeForSave` escapes; the two must stay in step. */
function encodedTextLength(text: string): number {
  const escaped = /\r\n?|[\\:\n\u2028\u2029]/g;
  let length = text.length;
  while (escaped.test(text)) length += 2;
  return length;
}

/**
 * Charge OOXML `<f t="shared" si="N">` expansion before SheetJS copies the
 * base formula into every referencing cell. Tags are grouped by sorting on
 * purpose: a `Map` keyed by `si` goes quadratic on values picked to collide.
 */
function enforceOoxmlSharedFormulaLimit(xml: string): void {
  const formulaOpen = /<(?:[A-Za-z_][\w.-]*:)?f(?=[\s>/])([^<>]*)>/g;
  const formulas: Array<{ si: number; length: number }> = [];
  let bodyEnd = 0;
  let bodyLength = 0;
  let measured = 0;
  let match: RegExpExecArray | null;
  while ((match = formulaOpen.exec(xml)) !== null) {
    const rawAttrs = match[1]!;
    const selfClosing = rawAttrs.endsWith('/');
    const attrs = selfClosing ? rawAttrs.slice(0, -1) : rawAttrs;
    let isShared = false;
    let si = '';
    for (const [key, val] of sheetJsAttributes(attrs)) {
      if (key === 'si' && val.length > MAX_XML_ATTRIBUTE_LENGTH) throw new ImportArchiveInvalidError();
      if (key === 't' && val === 'shared') isShared = true;
      // The reader stores a base formula under `parseInt(si, 10)`.
      else if (key === 'si') si = String(Number.parseInt(val, 10));
    }
    if (!isShared || !si) continue;
    // Each body is measured once; a tag found inside it is charged its length.
    const bodyStart = formulaOpen.lastIndex;
    if (!selfClosing && bodyStart >= bodyEnd) {
      const closeAt = xml.indexOf('</', bodyStart);
      bodyEnd = closeAt < 0 ? xml.length : closeAt;
      bodyLength = encodedTextLength(xml.slice(bodyStart, bodyEnd));
      enforceImportTextLimit((measured += bodyLength));
    }
    // `parseInt(si, 10)` is the index SheetJS files the base formula under.
    formulas.push({ si: parseInt(si, 10) || 0, length: selfClosing ? 0 : bodyLength });
  }
  formulas.sort((a, b) => a.si - b.si || b.length - a.length);
  let base = formulas[0];
  let expanded = 0;
  for (const formula of formulas) {
    if (formula.si !== base!.si) base = formula;
    expanded += base!.length;
    if (expanded > MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new ImportArchiveTooLargeError(expanded);
    }
  }
}

/** The value SheetJS's `parsexmltag` files under the lower-case attribute `name` of a tag. */
function sheetJsAttribute(tag: string, name: string): string | undefined {
  if (!/[ \n\r]/.test(tag)) return undefined;
  const values: Record<string, string> = {};
  for (const [attribute] of tag.matchAll(attributes)) {
    const equals = attribute.indexOf('=');
    const rawName = attribute.slice(1, equals).trim();
    if (rawName.length > MAX_XML_ATTRIBUTE_LENGTH) throw new ImportArchiveInvalidError();
    const colon = rawName.indexOf(':');
    const underscore = rawName.indexOf('_');
    const key = colon >= 0
      ? rawName.slice(colon + 1)
      : underscore > 0 ? rawName.slice(0, underscore) : rawName;
    if (key.toLowerCase() !== name || rawName.startsWith('xmlns:')) continue;
    if (colon >= 0 && values[key] && rawName.slice(colon - 3, colon) === 'ext') continue;
    let at = equals + 1;
    while (attribute[at] === ' ') at++;
    const quoted = attribute[at] === '"' || attribute[at] === "'";
    values[key] = values[name] = quoted ? attribute.slice(at + 1, -1) : attribute.slice(at);
  }
  return values[name];
}

/** An element and its content, cut where SheetJS's `str_match_xml_ns` cuts the first one. */
function sheetJsElement(xml: string, opening: RegExp, closing: RegExp): [string, string] | null {
  const open = opening.exec(xml);
  if (!open) return null;
  const rest = xml.slice(open.index + open[0].length);
  const close = closing.exec(rest);
  if (!close) return null;
  const content = rest.slice(0, close.index);
  return [open[0] + content + close[0], content];
}

/**
 * What SheetJS stores as the formula of a shared base, given the raw text
 * between its tags. Named entities are left as NUL: each stands for a single
 * character (`&`, `<`, ...) that can neither extend an address nor stop one.
 */
function sheetJsFormula(content: string): string {
  const unescapeXml = (text: string): string => text
    .replace(/&(?:quot|apos|gt|lt|amp|#x?([\da-f]+));/gi, (entity, code: string) =>
      String.fromCharCode(parseInt(code, entity.includes('x') ? 16 : 10)))
    .replace(/_x([\da-f]{4})_/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  let text: string;
  try {
    // Malformed UTF-8 is refused: SheetJS's fallback readers may map it to ASCII.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(Buffer.from(content, 'latin1'));
  } catch {
    throw new ImportArchiveInvalidError();
  }
  let formula = '';
  let at = 0;
  for (let open = text.indexOf('<![CDATA['); open >= 0; open = text.indexOf('<![CDATA[', at)) {
    // With a CDATA marker out of place SheetJS emits the surrounding text twice.
    const close = text.indexOf(']]>', at);
    if (close < open) throw new ImportArchiveInvalidError();
    formula += unescapeXml(text.slice(at, open)) + text.slice(open + 9, close);
    at = close + 3;
  }
  return (formula + unescapeXml(text.slice(at))).replace(/_xlfn\./g, '');
}

/** The addresses SheetJS rewrites when it copies a shared formula (its `crefregex`). */
const SHIFTED_ADDRESS =
  /(?:^|[^._A-Z0-9])(\$?)([A-Z]{1,2}|[A-W][A-Z]{2}|X[A-E][A-Z]|XF[A-D])(\$?)(10[0-3]\d{4}|104[0-7]\d{3}|1048[0-4]\d{2}|10485[0-6]\d|104857[0-6]|[1-9]\d{0,5})(?![_.(A-Za-z0-9])/g;

/** XFD, the last column an OOXML worksheet has, as a zero-based index. */
const MAX_OOXML_COLUMN = 16_383;

/**
 * The post-read limits see a worksheet only once SheetJS has parsed it, by
 * which time every cell referring to a shared formula holds a shifted copy.
 * Walk `xml` (one character per byte) through rows, cells, addresses and `si`
 * keys as `parse_ws_xml_data` reads them, adding each such copy to `charged`.
 */
function chargeXmlSharedFormulaCopies(xml: string, charged: number): number {
  const sheetData = sheetJsElement(xml, /<(?:\w+:)?sheetData\b[^<>]*>/, /<\/(?:\w+:)?sheetData>/);
  // Keyed the way SheetJS keys its own table. Not a Map: V8 does not seed the
  // hash of integer-like keys, so an uploader could pick `si` values that collide.
  const bases: Record<string, { formula: string; address: string; r: number; c: number }> =
    Object.create(null);
  let r = -1;
  for (const untrimmed of (sheetData?.[1] ?? '').split(/<\/(?:\w+:)?row>/)) {
    const row = untrimmed.trim();
    if (!row) continue;
    const headEnd = row.search(/(?<!\/)>/) + 1 || row.length;
    const head = row.slice(Math.max(0, row.lastIndexOf('<', headEnd - 1)), headEnd);
    const rowNumber = sheetJsAttribute(head, 'r');
    r = rowNumber === undefined ? r + 1 : parseInt(rowNumber, 10) - 1;
    let c = -1;
    let leading = true;
    for (const piece of row.slice(headEnd).split(/<(?:\w+:)?c[ />]/)) {
      const text = piece.trim();
      leading &&= text[0] === '<';
      if (leading || !text) continue;
      const column = /r=["']([^"']*)["']/.exec(text);
      c = column ? XLSX.utils.decode_cell(/^[A-Z]*/.exec(column[1]!)![0]).c : c + 1;
      const cell = `<c ${text[0] === '<' ? '>' : ''}${text}`;
      const tagEnd = cell.indexOf('>') + 1;
      const content = cell.slice(tagEnd);
      const element = sheetJsElement(content, /<(?:\w+:)?f\b[^<>]*>/, /<\/(?:\w+:)?f>/);
      // Any self-closing `<f…/>` tag is taken for a reference, whatever its `t`.
      const tag = element ? element[0] : /<f[^<>]*\/>/.exec(content)?.[0];
      if (!tag || (element && !tag.includes('t="shared"'))) continue;
      const address = (): string =>
        sheetJsAttribute(cell.slice(0, tagEnd), 'r') || XLSX.utils.encode_cell({ r, c });
      if (element?.[1]) {
        if (tag.includes('t="array"')) continue;
        const from = address();
        bases[parseInt(String(sheetJsAttribute(tag, 'si')), 10)] = {
          formula: sheetJsFormula(element[1]),
          address: from,
          ...XLSX.utils.decode_range(from).s,
        };
        continue;
      }
      const base = bases[String(sheetJsAttribute(tag, 'si'))];
      if (!base) continue;
      const to = XLSX.utils.decode_cell(address());
      // Past XFD a shifted column only gets longer; at Infinity spelling it never returns.
      if (to.c > MAX_OOXML_COLUMN) {
        throw new ImportColumnOutOfRangeError(`shared-formula:c=${to.c}`, to.c + 1);
      }
      let length = base.formula.length;
      for (const [, fixedColumn, letters, fixedRow, digits] of base.formula.matchAll(SHIFTED_ADDRESS)) {
        if (!fixedColumn) {
          length += encodeColumn(XLSX.utils.decode_col(letters!) + to.c - base.c).length - letters!.length;
        }
        if (!fixedRow) {
          length += XLSX.utils.encode_row(Number(digits) - 1 + (to.r - base.r)).length - digits!.length;
        }
      }
      // A copy is never cheaper than one scan of the base and of its raw address.
      charged += Math.max(length, base.formula.length, base.address.length);
      enforceImportTextLimit(charged);
    }
  }
  return charged;
}

/**
 * Check what a workbook really expands to. Returns the bytes to hand to the
 * workbook reader: the input itself, or a copy in which the reader cannot
 * find XLSB parts. For a ZIP archive, `checked` receives the name and the
 * inflated content of every member of the returned bytes, in directory order.
 */
export function enforceActualImportArchiveLimit(
  bytes: Uint8Array,
  checked: Array<[name: string, content: Uint8Array]> = [],
): Uint8Array {
  if (bytes.length > MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES) {
    throw new ImportArchiveTooLargeError(bytes.length);
  }
  if (bytes.length < 2 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    if (
      bytes[0] === 0xff && bytes[1] === 0xfe &&
      /^[\n\r ]*</.test(new TextDecoder('utf-16le').decode(bytes.subarray(2)))
    ) {
      throw new ImportArchiveInvalidError();
    }
    const odf = flatOdfDocument(new TextDecoder('utf-8').decode(bytes));
    if (odf !== null) {
      // `workbookReadBytes` writes this text out again, where every byte that
      // is not UTF-8 becomes a three-byte U+FFFD the size check never saw.
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new ImportArchiveInvalidError();
      }
      enforceOdfXmlLimits(odf);
    }
    return bytes;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const validSpan = (start: number, size: number): boolean =>
    Number.isSafeInteger(start) && start >= 0 && size >= 0 && start + size <= bytes.length;
  const u16 = (at: number): number => view.getUint16(at, true);
  const u32 = (at: number): number => view.getUint32(at, true);
  const invalid = (): never => { throw new ImportArchiveInvalidError(); };
  let end = -1;
  // Start where SheetJS does, at the last four bytes, so both read the same record.
  for (let at = bytes.length - 4; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
    if (u32(at) === 0x06054b50) { end = at; break; }
  }
  if (end < 0 || !validSpan(end, 22) || end + 22 + u16(end + 20) !== bytes.length) invalid();
  const count = u16(end + 10);
  const cdSize = u32(end + 12);
  const cdStart = u32(end + 16);
  const cdEnd = cdStart + cdSize;
  if (
    u16(end + 4) !== 0 || u16(end + 6) !== 0 ||
    u16(end + 8) !== count || count > 4096 || count === 0xffff ||
    cdSize === 0xffffffff || cdStart === 0xffffffff ||
    !validSpan(cdStart, cdSize) || cdEnd > end
  ) invalid();

  let offset = cdStart;
  let total = 0;
  let storedTotal = 0;
  let hyperlinkCells = 0;
  let readable = bytes;
  let localEnd = 0;
  let inOrder = true;
  const members: string[] = [];
  let expandedText = 0;
  checked.length = 0;
  for (let index = 0; index < count; index++) {
    if (!validSpan(offset, 46) || offset + 46 > cdEnd || u32(offset) !== 0x02014b50) invalid();
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    const compressedSize = u32(offset + 20);
    const declaredSize = u32(offset + 24);
    const nameLength = u16(offset + 28);
    const extraLength = u16(offset + 30);
    const commentLength = u16(offset + 32);
    const localOffset = u32(offset + 42);
    const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (
      nameLength > MAX_IMPORT_MEMBER_NAME_BYTES ||
      compressedSize === 0xffffffff || declaredSize === 0xffffffff ||
      localOffset === 0xffffffff || entryEnd > cdEnd ||
      !validSpan(offset, entryEnd - offset) ||
      !validSpan(localOffset, 30) || u32(localOffset) !== 0x04034b50
    ) invalid();

    const localFlags = u16(localOffset + 6);
    const localMethod = u16(localOffset + 8);
    const localCompressedSize = u32(localOffset + 18);
    const localDeclaredSize = u32(localOffset + 22);
    const localNameLength = u16(localOffset + 26);
    const localExtraLength = u16(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (
      flags !== localFlags || method !== localMethod ||
      localNameLength !== nameLength ||
      !validSpan(localOffset + 30, localNameLength + localExtraLength) ||
      !validSpan(dataStart, compressedSize) || dataStart + compressedSize > cdStart ||
      (localCompressedSize !== 0 && localCompressedSize !== compressedSize) ||
      (localDeclaredSize !== 0 && localDeclaredSize !== declaredSize) ||
      ((flags & 8) === 0 && (localCompressedSize !== compressedSize || localDeclaredSize !== declaredSize))
    ) invalid();
    storedTotal += dataStart - localOffset + compressedSize;
    if (storedTotal > cdStart) invalid();
    let member = '';
    for (let i = 0; i < nameLength; i++) {
      if (bytes[offset + 46 + i] !== bytes[localOffset + 30 + i]) invalid();
      member += String.fromCharCode(bytes[offset + 46 + i]!);
    }
    members.push(sheetJsMemberName(member));
    if (localOffset < localEnd) inOrder = false;
    localEnd = dataStart + compressedSize;
    for (const [start, length] of [
      [offset + 46 + nameLength, extraLength],
      [localOffset + 30 + localNameLength, localExtraLength],
    ] as const) {
      let at = start;
      while (at < start + length) {
        if (at + 4 > start + length) invalid();
        const fieldLength = u16(at + 2);
        if (u16(at) === 1 || at + 4 + fieldLength > start + length) invalid();
        at += 4 + fieldLength;
      }
    }

    let content: Uint8Array = bytes.subarray(dataStart, dataStart);
    if (method === 0) {
      content = bytes.subarray(dataStart, dataStart + compressedSize);
    } else if (method === 8) {
      try {
        content = inflateRawSync(
          bytes.subarray(dataStart, dataStart + compressedSize),
          { maxOutputLength: MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES - total + 1 },
        );
      } catch {
        throw new ImportArchiveTooLargeError(MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES + 1);
      }
    } else {
      invalid();
    }
    const actualSize = content.length;
    total += actualSize;
    if (total > MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new ImportArchiveTooLargeError(total);
    }
    if (actualSize !== declaredSize) invalid();
    // A local size of 0 reads as "not known" to SheetJS, which then inflates
    // into a buffer of 256 KiB or more and holds on to it. Give it the length
    // just verified; a truly empty member has to be stored, as 0 says nothing.
    if (method === 8 && localDeclaredSize === 0) {
      if (readable === bytes) readable = new Uint8Array(bytes);
      const headers = new DataView(readable.buffer);
      headers.setUint32(localOffset + 22, actualSize, true);
      if (actualSize === 0) {
        // In the directory record these fields sit two bytes later.
        for (const header of [localOffset, offset + 2]) {
          headers.setUint16(header + 6, flags & ~8, true);
          headers.setUint16(header + 8, 0, true);
          headers.setUint32(header + 18, 0, true);
        }
      }
    }
    const name = new TextDecoder('utf-8').decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    const texts = decodeArchiveEntryTexts(content);
    for (const xml of texts) hyperlinkCells += countXmlHyperlinkCells(xml);
    if (hyperlinkCells > MAX_IMPORT_CELLS) throw new ImportTooLargeError(hyperlinkCells);
    if (/(?:^|[\\/])xl[\\/]workbook\.bin$/i.test(name)) invalid();
    if (name.toLowerCase().endsWith('.bin')) {
      if (readable === bytes) readable = new Uint8Array(bytes);
      readable[offset + 46 + nameLength - 1] = 0x5f;
      readable[localOffset + 30 + nameLength - 1] = 0x5f;
      member = `${member.slice(0, -1)}_`;
    }
    checked.push([member, content]);
    if (name.toLowerCase().endsWith('.xml')) {
      const canonical = sheetJsMemberName(name);
      const fatal = !canonical.startsWith('customxml/') || canonical.endsWith('/content.xml');
      let xml: string;
      try {
        // The reader keeps a BOM, which takes up one character of its DOCTYPE window.
        xml = new TextDecoder('utf-8', { fatal, ignoreBOM: true }).decode(content);
      } catch {
        throw new ImportArchiveInvalidError();
      }
      // For every `<prefix:Types>` SheetJS reads the property `'xmlns' + prefix`,
      // and V8 interns the prefix. An XML name cannot start with a digit.
      if (canonical === '[content_types].xml' && /<\d+:Types/.test(xml)) invalid();
      if (xml.includes('shared')) enforceOoxmlSharedFormulaLimit(xml);
      expandedText = enforceOdfXmlLimits(xml, expandedText, canonical === 'content.xml');
    }
    offset = entryEnd;
  }
  if (offset !== cdEnd) invalid();
  if (
    !members.includes('meta-inf/manifest.xml') &&
    (!members.includes('[content_types].xml') ||
      members.includes('objectdata.xml') ||
      members.includes('index/document.iwa'))
  ) invalid();
  if (readable !== bytes && !inOrder) return enforceActualImportArchiveLimit(readable, checked);
  return readable;
}

/**
 * The bytes to hand `XLSX.read` for a workbook that passed
 * {@link enforceActualImportArchiveLimit}. A ZIP archive is read as it is.
 * Flat ODF is read in the form that check scanned (see
 * {@link flatOdfDocument}), so SheetJS cannot take the same bytes for Excel
 * 2003 XML, HTML or delimited text, whose readers no ODF limit covers. Its
 * number formats and hyperlinks are hidden from the reader on the way.
 */
export function workbookReadBytes(bytes: Uint8Array): Uint8Array {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return bytes;
  const odf = flatOdfDocument(new TextDecoder('utf-8').decode(bytes));
  return odf === null ? bytes : new TextEncoder().encode(odfReadText(odf));
}

/**
 * For every column an ODF cell is repeated over, SheetJS clones the cell and
 * all that hangs off it with `JSON.parse(JSON.stringify(cell))`. Turn that
 * round trip into a one-level copy while `read` runs, so the columns of a
 * repeated cell point at the same content, as its rows always have. `read`
 * must be synchronous; cloning is the only thing it needs a JSON result for.
 */
function withShallowCopies(read: () => XLSX.WorkBook): XLSX.WorkBook {
  const { parse, stringify } = JSON;
  JSON.stringify = (value: any) => value;
  JSON.parse = (value: any) => ({ ...value });
  try {
    return read();
  } finally {
    JSON.stringify = stringify;
    JSON.parse = parse;
  }
}



/**
 * For a chart sheet SheetJS turns every `<c:numCache>` into a column: each
 * point its pattern accepts is stored at `column[idx]`, and the column is then
 * walked from 0, gaps and all. So one cache costs its largest stored `idx`
 * plus one, however few points it holds.
 */
function countChartCacheSteps(xml: string): number {
  let steps = 0;
  for (const [cache] of xml.matchAll(/<c:numCache>[^]*?(?:<\/c:numCache>|$)/g)) {
    let length = 0;
    for (const [, idx] of cache.matchAll(/<c:pt idx="(\d*)"[^<>/]*><c:v>[^<]<\/c:v><\/c:pt>/g)) {
      length = Math.max(length, Number(idx) + 1);
    }
    steps += length;
  }
  return steps;
}

/** `text.replace(pattern, replace)` taken one match at a time; V8 gathers every match first. */
function replaceEach(text: string, pattern: RegExp, replace: (match: string[]) => string): string {
  const parts: string[] = [];
  let done = '';
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(last, match.index), replace(match));
    last = match.index + match[0].length;
    if (parts.length >= 4096) done += parts.splice(0).join('');
  }
  parts.push(text.slice(last));
  return done + parts.join('');
}

/**
 * SheetJS looks for the literal `t="shared"` or `t="array"` in everything from
 * an `<f>` tag up to the next `</f>`. The first makes it copy the formula into
 * each cell that refers to it, the second makes it compare every later cell
 * with the array range. Neither happens once a space follows the `=`. The
 * group number (`si`) is written ahead of the formula text, where
 * {@link expandSharedFormulas} finds it after the parse.
 */
function markSharedFormulas(xml: string): string {
  if (!/t="(?:shared|array)"/.test(xml)) return xml;
  return replaceEach(
    xml,
    /(<(?:\w+:)?c\b[^<>]*>\s*|)(<(?:\w+:)?f\b[^<>]*>)(?:(?<=\/>)|([^]*?(?:<\/(?:\w+:)?f>|$)))(?=(\s*<(?:\w+:)?v\b[^<>]*(?<!\/)>(?!<\/))|)/g,
    ([, cell, tag, rest, value]) => {
      // A self-closed tag is a reference for SheetJS only if it is unprefixed.
      const shared = rest === undefined ? tag!.startsWith('<f') : tag!.includes('t="shared"');
      const si = shared ? /\ssi\s*=\s*["']?(\d{1,10})/.exec(tag!) : null;
      let mark = si ? `\0${si[1]}\0` : '';
      // SheetJS discards an untyped, numeric or shared-string cell that has no
      // value, and the formula goes with it. Make such a cell text so that it
      // survives the parse, and flag it for removal afterwards.
      if (si && rest && cell && !value && !/\st\s*=\s*["'](?![ns]["'])/.test(cell)) {
        cell = cell.replace('>', ' t="str">');
        mark += '\0';
      }
      return `${cell}${tag}${mark}${rest ?? '</f>'}`.replace(/t="(?=shared"|array")/g, 't= "');
    },
  );
}

/** How SheetJS spells a cell reference inside a formula (its `crefregex`). */
const FORMULA_CELL_REFERENCE =
  /(^|[^._A-Z0-9])(\$?)([A-Z]{1,2}|[A-W][A-Z]{2}|X[A-E][A-Z]|XF[A-D])(\$?)(10[0-3]\d{4}|104[0-7]\d{3}|1048[0-4]\d{2}|10485[0-6]\d|104857[0-6]|[1-9]\d{0,5})(?![_.(A-Za-z0-9])/g;

/**
 * Hand out the formulas {@link markSharedFormulas} held back: the first cell
 * of a group keeps its own text, every other cell of the group gets that text
 * moved to its own address. Each formula counts toward the import text limit
 * the moment it exists, and the count runs across all sheets.
 */
function expandSharedFormulas(wb: XLSX.WorkBook): void {
  let expanded = 0;
  for (const ws of new Set(wb.SheetNames.map((name) => wb.Sheets[name] || {}))) {
    const marked = Object.keys(ws)
      .filter((addr) => !addr.startsWith('!') && /^\0\d{1,10}\0/.test(ws[addr]?.f));
    if (marked.length === 0) continue;
    // With every address on the grid, a shift can lengthen a reference only so far.
    enforceSocialCalcColumnLimit(ws);
    const bases = new Map<string, { formula: string; r: number; c: number }>();
    for (const addr of marked) {
      const cell = ws[addr];
      const { r, c } = parseCoord(addr)!;
      const textAt = cell.f.indexOf('\0', 1) + 1;
      const si = cell.f.slice(0, textAt);
      const dropped = cell.f[textAt] === '\0';
      if (dropped) delete ws[addr];
      cell.f = cell.f.slice(dropped ? textAt + 1 : textAt);
      const base = bases.get(si);
      if (cell.f) {
        bases.set(si, { formula: cell.f, r, c });
      } else if (base) {
        cell.f = replaceEach(base.formula, FORMULA_CELL_REFERENCE, (reference) => {
          const [, lead, fixedColumn, letters, fixedRow, digits] = reference;
          const column = XLSX.utils.decode_col(letters!) + (fixedColumn ? 0 : c - base.c);
          const row = Number(digits) + (fixedRow ? 0 : r - base.r);
          return column < 0 || row < 1
            ? `${lead}#REF!`
            : `${lead}${fixedColumn}${encodeColumn(column)}${fixedRow}${row}`;
        });
      }
      expanded += cell.f.length;
      enforceImportTextLimit(expanded);
    }
  }
}

/**
 * Run `parse_zip` over an index of the member names instead of the archive
 * itself. SheetJS resolves each reference in a workbook by reading
 * `FullPaths`, calling `toLowerCase` on the wanted path, then testing every
 * name against it. That call is the one moment the wanted path is visible, so
 * reading `FullPaths` hooks the next `toLowerCase`: the hook bills the path
 * and hands SheetJS just the members that could be a match. `parse_zip` is
 * synchronous, so no other code can run while the hook is set. A listing of
 * the archive (`bookFiles`) comes back with no members.
 */
function parseIndexedZip(cfb: any, opts: unknown, charge: (chars: number) => void): XLSX.WorkBook {
  // Past 16,383 characters V8 derives a string's hash from its length only.
  const key = (lower: string): string => lower.slice(-16_000).replace(/\\/g, '/');
  const members = new Map<string, number[]>();
  (cfb.FullPaths as string[]).forEach((path, at) => {
    const name = key(path.slice('Root Entry/'.length).toLowerCase());
    members.set(name, [...(members.get(name) ?? []), at]);
  });
  const { toLowerCase } = String.prototype;
  const FullPaths: string[] = [];
  const FileIndex: unknown[] = [];
  let longestFound = 0;
  function lookUp(this: string): string {
    String.prototype.toLowerCase = toLowerCase;
    // Besides the path itself, SheetJS reworks names earlier lookups returned
    // (as the folder of the next path), and a failed lookup can cost an Error.
    charge(this.length + longestFound + 64);
    const path = this.toLowerCase();
    for (const at of members.get(key(path)) ?? []) {
      const name: string = cfb.FullPaths[at];
      charge(name.length + 64);
      longestFound = Math.max(longestFound, name.length);
      FullPaths.push(name);
      FileIndex.push(cfb.FileIndex[at]);
    }
    return path;
  }
  try {
    return (XLSX as any).parse_zip({
      FileIndex,
      get FullPaths() {
        FullPaths.length = FileIndex.length = 0;
        String.prototype.toLowerCase = lookUp;
        return FullPaths;
      },
    }, opts);
  } finally {
    String.prototype.toLowerCase = toLowerCase;
  }
}

/**
 * The bytes that SheetJS is given for one member of an OOXML package; any
 * member may turn out to be a worksheet. A literal `t="array"` anywhere from
 * `<f>` to `</f>` sets off the same ranges × cells walk as described at
 * {@link odfReadText}, so it is respelled there with a character reference.
 * The formula text comes out of the reader as it was written.
 */
function ooxmlReadBytes(content: Uint8Array): Uint8Array {
  const texts = decodeArchiveEntryTexts(content);
  if (!texts.some((xml) => xml.includes('t="array"'))) return content;
  let inFormula = false;
  // UTF-8 output carries no UTF-16 mark, so only this reading of the member
  // remains. A Buffer is what an inflated member is, and what SheetJS decodes
  // fastest.
  return Buffer.from((texts[1] ?? texts[0]!).replace(
    /<(?:\w+:)?f\b|<\/(?:\w+:)?f>|t="array"/g,
    (token) => {
      if (token[0] === 't') return inFormula ? 't="&#97;rray"' : token;
      inFormula = token[1] !== '/';
      return token;
    },
  ));
}

export interface WorkbookReadLimits {
  /** Optional smaller per-conversion budgets. Hard ceilings always apply. */
  readonly maxReadBytes?: number;
  readonly maxLookupChars?: number;
  readonly maxCells: number;
  readonly maxMarkup: number;
  readonly maxSheets: number;
}

/**
 * SheetJS spends its time per token rather than per byte, and millions of
 * short tokens fit inside the byte budget. `maxMarkup` (weighted as in
 * {@link workbookMarkupBudget}) comes to roughly one unit for every three
 * bytes of the archive limit, which is dense for what spreadsheet writers
 * usually emit. An archive holds at most 4,096 members, one per sheet, and
 * the workbook part listing them is read twice when no content type
 * declares it.
 */
export const DEFAULT_WORKBOOK_READ_LIMITS: WorkbookReadLimits = {
  maxCells: MAX_IMPORT_CELLS,
  maxMarkup: 40 * MAX_IMPORT_CELLS,
  maxSheets: 2 * 4096,
};

/**
 * Build the charge for one workbook read: the returned function scans a text
 * and adds each token to a running total, weighted by what SheetJS does with
 * it, and throws as soon as a total goes over its limit. The patterns are
 * stateful and so belong to the one read.
 */
function workbookMarkupBudget(limits: WorkbookReadLimits) {
  const sheets = { limit: limits.maxSheets, unit: 'sheets', total: 0 };
  const markup = { limit: limits.maxMarkup, unit: 'markup units', total: 0 };
  const charges = [
    [/<(?:\w+:)?sheet[ \r\n]/g, sheets, 1],
    // Extra for formulas and for the ends of shared strings and ODF paragraphs.
    [/<(?:\w+:)?f\b/g, markup, 8],
    [/<\/(?:[^ <>:]*:)?(?:si|sstItem|p)(?![a-zA-Z])/g, markup, 4],
    // Every tag, entity and `_xHHHH_` escape; then every attribute.
    [/[<&]|_x/gi, markup, 2],
    [/=/g, markup, 1],
  ] as const;
  // Record just five costs. Replaying them in order preserves the first
  // over-limit token, including partial groups with a weight above one.
  return (text: string) => {
    const costs: number[] = [];
    for (const [token, budget, weight] of charges) {
      const start = budget.total;
      while (token.test(text)) {
        budget.total += weight;
        if (budget.total > budget.limit) {
          throw new ImportArchiveTooLargeError(budget.total, budget.limit, budget.unit);
        }
      }
      costs.push(budget.total - start);
    }
    return () => {
      for (const [index, [, budget, weight]] of charges.entries()) {
        const next = budget.total + costs[index]!;
        if (next > budget.limit) {
          const fits = Math.floor((budget.limit - budget.total) / weight);
          throw new ImportArchiveTooLargeError(budget.total + (fits + 1) * weight, budget.limit, budget.unit);
        }
        budget.total = next;
      }
    };
  };
}

/** ODF keeps a cell's text and its formula in these attributes; both may be long. */
const ODF_CELL_CONTENT_ATTRIBUTE = /^\s(?:[\w.-]{1,64}:)?(?:string-value|formula)=/;

/**
 * Empty an attribute that is longer than {@link MAX_XML_ATTRIBUTE_LENGTH}
 * rather than drop it: ordinary files carry long hyperlinks and shape data,
 * and some SheetJS readers fail when the name is missing. A CDATA marker,
 * which well-formed XML never has inside an attribute, is emptied at any
 * length because SheetJS's unescaping multiplies the text in front of it.
 */
function boundXmlAttribute(text: string): string {
  const overlong =
    text.includes('<![CDATA[') ||
    (text.length > MAX_XML_ATTRIBUTE_LENGTH && !ODF_CELL_CONTENT_ATTRIBUTE.test(text));
  return overlong && /^\s/.test(text)
    ? `${text.slice(0, MAX_XML_ATTRIBUTE_LENGTH).split('=')[0]}=""`
    : text;
}

/**
 * SheetJS splits a tag into attributes with a global `match`, and that is the
 * only global match whose results begin with white space. Bounding the results
 * at that point covers every string a reader treats as a tag, whichever part
 * or encoding it came from. Because the read is synchronous, no other code
 * can run while `match` is replaced.
 */
function withBoundedXmlAttributes<T>(read: () => T): T {
  const match = String.prototype.match;
  String.prototype.match = function (this: string, pattern: any): any {
    const found = match.call(this, pattern);
    return found && pattern.global ? found.map(boundXmlAttribute) : found;
  };
  try {
    return read();
  } finally {
    String.prototype.match = match;
  }
}

/**
 * A member as the "binary string" SheetJS parses: its UTF-8 bytes, one
 * character each. UTF-16 with a byte order mark is transcoded first, so the
 * text that is checked is the text that is read.
 */
function sheetJsText(content: Uint8Array): string {
  const mark = (content[0]! << 8) | content[1]!;
  const utf16 = mark === 0xfffe ? 'utf-16le' : mark === 0xfeff ? 'utf-16be' : null;
  const utf8 = utf16
    ? Buffer.from(new TextDecoder(utf16).decode(content))
    : Buffer.from(content.buffer, content.byteOffset, content.length);
  return utf8.toString('latin1');
}

/**
 * SheetJS finds comments, threaded comments and the note drawing of a sheet
 * through the sheet's relationships, not through the content types, after it
 * has stored the sheet. It visits relationships in key order and abandons the
 * rest at the first comments part that fails to load. This relationship has
 * the key `0`, which is visited first, takes the place of any other with that
 * key, and points at a member that {@link readBoundedWorkbook} never serves.
 */
const UNREADABLE_COMMENTS =
  '<Relationship Id="!" Target="/0" ' +
  'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"/>';

/**
 * The text of an OOXML part with everything an import throws away put out of
 * SheetJS's reach: the parts it would be led to and the elements it would
 * parse in place. Some of those parsers are quadratic or worse in their input.
 */
function importedOoxml(name: string, xml: string): string {
  // A declared type is matched literally and is what sends SheetJS to styles,
  // properties, metadata, people and external links. Only the workbook and
  // shared-strings types keep theirs.
  const declared = name === '[content_types].xml'
    ? xml.replace(/(=\s*["']?)application(?=\/vnd\.(?![\w.-]*\.(?:main|sharedStrings)))/g, '$1unread')
    : xml;
  const used = declared.replace(/(<\/?(?:\w+:)?)(?:hyperlink(?= )|definedName\b)/g, '$1_');
  // SheetJS may take any member for a relationships part, so the name decides nothing.
  return used.includes('<Relationship') ? used + UNREADABLE_COMMENTS : used;
}

/**
 * Matches an ODF tag from `<` to the end of its prefix, when the name behind
 * it is `p` or one whose element an import throws away. The text is UTF-8
 * read bytewise, so a byte above 0x7f can be part of a prefix and can also
 * stand where the name ends.
 */
const ODF_DISCARDED_TAG =
  /<\/?(?:[^\t-\r ?><!/:"]*:)?(?=(a|p|annotation|(?:named|database)-range|(?:number|currency|percentage|date|time|text|boolean)-style)(?=[\s/>_\x80-\xff])([^<>]*\/>)?)/g;

/**
 * The text of ODF content with the number formats, notes, links and ranges
 * put out of SheetJS's reach: an import throws them away, and SheetJS parses
 * them in quadratic time or copies them into each repeated cell. A name
 * loses only its first letter and the text keeps its length, so tags are
 * still split exactly where {@link enforceOdfXmlLimits} split them.
 */
function importedOdf(xml: string): string {
  const stripped = odfReadText(xml);
  const bytes = Buffer.from(stripped, 'latin1');
  let inNote = false;
  for (const tag of stripped.matchAll(ODF_DISCARDED_TAG)) {
    const [start, name, selfClosing] = tag;
    if (name === 'annotation' && !selfClosing) inNote = start[1] !== '/';
    // With the note itself gone, its paragraphs would be read as the cell's text.
    if (name !== 'p' || inNote) bytes[tag.index + start.length] = 0x5f;
  }
  return bytes.toString('latin1');
}

/**
 * SheetJS parks the shared strings and the number formats of the xlsx it read
 * last in module variables, and reassigns them only when it reads the next
 * one. Left there they outlive the request and take heap from every room in
 * the isolate, and no import limit counts them. The library exports no way to
 * reset them, so read an empty workbook: that read replaces both tables.
 */
function releaseSheetJsReadState(): void {
  const { cfb_new, cfb_add } = (XLSX as any).CFB.utils;
  const encoder = new TextEncoder();
  const empty = cfb_new();
  cfb_add(empty, '[Content_Types].xml', encoder.encode(
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  ));
  cfb_add(empty, 'xl/workbook.xml', encoder.encode(
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
  ));
  (XLSX as any).parse_zip(empty);
}

/**
 * Check and parse a workbook using only verified ZIP members,
 * capping markup, cells and how many bytes SheetJS may read
 * across repeated archive member references (e.g. 256 `<sheet>` aliases,
 * repeated `externalLink` or case-variant `comments`). Of an archive only the
 * sheets are returned: they are all the import limits count, so a caller that
 * holds the workbook across an `await` does not hold its shared strings too.
 */
export function readBoundedWorkbook(
  bytes: Uint8Array,
  readFn: typeof XLSX.read = XLSX.read,
  opts: Record<string, unknown> = { type: 'array', cellFormula: true },
  limits: WorkbookReadLimits = DEFAULT_WORKBOOK_READ_LIMITS,
): XLSX.WorkBook {
  return withoutSheetJsDiagnostics(() => readWithinByteBudget(bytes, readFn, opts, limits));
}

function readWithinByteBudget(
  bytes: Uint8Array,
  readFn: typeof XLSX.read,
  opts: Record<string, unknown>,
  limits: WorkbookReadLimits,
): XLSX.WorkBook {
  const members: Array<[name: string, content: Uint8Array]> = [];
  const target = workbookReadBytes(enforceActualImportArchiveLimit(bytes, members));
  if ((readFn as unknown) === XLSX.read) {
    // SheetJS would otherwise add an HTML-escaped copy `h` to every string: up
    // to eight times the text, read by nothing here and counted by no limit.
    // For inline strings and comments the option is only obeyed thanks to the
    // SheetJS patch in `third-party/patches`, which has to stay with it.
    const readOpts = { ...opts, cellText: false, cellHTML: false };
    const chargeMarkup = workbookMarkupBudget(limits);
    if (target.length >= 2 && target[0] === 0x50 && target[1] === 0x4b) {
      const cfb = (XLSX as any).CFB.utils.cfb_new();
      for (const [name, content] of members) {
        (XLSX as any).CFB.utils.cfb_add(cfb, name, content, { unsafe: true });
      }
      const names: string[] = cfb.FullPaths.map(sheetJsMemberName);
      const odf = names.includes('meta-inf/manifest.xml');
      const readLimit = Math.min(MAX_WORKBOOK_READ_BYTES, limits.maxReadBytes ?? MAX_WORKBOOK_READ_BYTES);
      const lookupLimit = Math.min(MAX_WORKBOOK_LOOKUP_CHARS, limits.maxLookupChars ?? MAX_WORKBOOK_LOOKUP_CHARS);
      if (!(readLimit >= 0 && lookupLimit >= 0)) throw new RangeError('Invalid workbook budget');
      let reads = 0;
      const chargeRead = (amount: number) => {
        reads += amount;
        if (reads > readLimit) throw new ImportArchiveTooLargeError(reads, readLimit);
      };
      let lookups = 0;
      let copied = 0;
      // Only retain one decoded part. Repeated sheet references can reuse
      // immutable XML, but each reference still pays the entire read cost.
      let recent: {
        index: number;
        recharge: () => void;
        result: string;
        shared: string | undefined;
        steps: number;
      } | undefined;
      let lastRead: string | undefined;
      let cells = -1;
      let probed = false;
      // SheetJS catches and drops most errors, so the first refusal is kept
      // and every later hook throws it again.
      let exceeded: unknown;
      const refusing = <T>(get: () => T) => (): T => {
        if (exceeded) throw exceeded;
        try {
          return get();
        } catch (err) {
          throw (exceeded = err);
        }
      };
      for (const [index, entry] of cfb.FileIndex.entries()) {
        const name = names[index]!;
        if (!entry.content || entry.type !== 2) continue;
        let raw = entry.content;
        if (!odf) raw = ooxmlReadBytes(raw);
        else if (names[index] === 'content.xml' || names[index] === 'styles.xml') {
          // SheetJS gets the very text `enforceOdfXmlLimits` measured.
          raw = Buffer.from(odfReadText(new TextDecoder('utf-8').decode(raw)));
        }
        let size = raw.length + (odf ? 0 : countRereadOoxmlText(raw));
        for (const text of decodeArchiveEntryTexts(raw)) {
          for (let at = text.indexOf("<Relationship"); at >= 0; at = text.indexOf("<Relationship", at + 1)) {
            size += cfb.FullPaths[index].length;
          }
        }
        // A member with no `content` is read through `asBinary`: one call per
        // read, and the string it returns is what SheetJS parses.
        entry.content = null;
        if (name === '0') continue;
        entry.asBinary = refusing(() => {
          lastRead = undefined;
          // An ODS package's number formats and document properties, found by name.
          if (odf && (name === 'styles.xml' || name === 'meta.xml')) return '';
          // SheetJS first asks for this member only to learn whether it has content.
          if (name === 'xl/worksheets/sheet.xml' && !probed) {
            probed = true;
            return sheetJsText(raw.subarray(0, 1));
          }
          // Each read counts twice, for the member's bytes and for its text;
          // the limit allows for both.
          chargeRead(size + raw.length);
          if (recent && recent.index === index) {
            recent.recharge();
            chargeRead(recent.steps);
          } else {
            recent = undefined;
            const text = sheetJsText(raw);
            const recharge = chargeMarkup(text);
            const parsed = odf && name === 'content.xml' ? importedOdf(text) : importedOoxml(name, text);
            const steps = odf ? 0 : countChartCacheSteps(parsed);
            chargeRead(steps);
            recent = {
              index, recharge, steps,
              shared: parsed.includes('t="shared"') ? parsed : undefined,
              result: odf ? parsed : markSharedFormulas(parsed),
            };
          }
          lastRead = recent.shared;
          return recent.result;
        });
      }
      // SheetJS reads `cellNF` once before it starts and then once for each
      // worksheet cell it keeps, just before it reads `cellText`. A throw from
      // `cellNF` is caught there; the one from `cellText` ends the parse.
      Object.defineProperties(readOpts, {
        // A worksheet asks for dense before parsing cells. Account for
        // the actual binary string delivered by asBinary only once per read.
        dense: {
          get: refusing(() => {
            const part = lastRead;
            lastRead = undefined;
            if (part) copied = chargeXmlSharedFormulaCopies(part, copied);
            return opts.dense;
          }),
        },
        cellNF: {
          get: refusing(() => {
            if (++cells > limits.maxCells) throw new ImportTooLargeError(cells);
            return false;
          }),
        },
        cellText: { get: refusing(() => false) },
      });
      let wb: XLSX.WorkBook;
      try {
        wb = withShallowCopies(() => withBoundedXmlAttributes(() => parseIndexedZip(cfb, readOpts, (chars) => {
          lookups += chars;
          if (lookups > lookupLimit) {
            throw (exceeded ??= new ImportArchiveTooLargeError(lookups, lookupLimit));
          }
        })));
      } catch (err) {
        // SheetJS may report a refused read as something else, e.g. "Could not find workbook".
        throw exceeded ?? err;
      } finally {
        releaseSheetJsReadState();
      }
      if (exceeded) throw exceeded;
      if (!odf) expandSharedFormulas(wb);
      return { SheetNames: wb.SheetNames, Sheets: wb.Sheets };
    }
    const text = sheetJsText(target);
    chargeMarkup(text);
    return withShallowCopies(() => withBoundedXmlAttributes(() => readFn(importedOdf(text), { ...readOpts, type: 'binary' })));
  }
  return readFn(target, opts as any);
}

/**
 * Count the populated cells on a SheetJS worksheet (keys that aren't
 * `!`-prefixed metadata like `!ref` / `!merges`). This is the number of
 * synchronous SocialCalc commands the import replay will dispatch.
 */
export function countWorksheetCells(ws: Record<string, unknown>): number {
  return Object.keys(ws).filter((a) => !a.startsWith('!')).length;
}

/**
 * Sum the areas of a SheetJS worksheet's `!merges`: the number of cells the
 * replayed SocialCalc `merge` commands will visit. Ranges are not
 * deduplicated (repeated or overlapping merges each pay their full area), so
 * this is the merge work and not the merged extent. Call only after
 * {@link enforceSocialCalcColumnLimit} has validated the merge endpoints.
 */
export function countWorksheetMergedCells(ws: Record<string, unknown>): number {
  const merges: Array<{
    s: { r: number; c: number };
    e: { r: number; c: number };
  }> = Array.isArray(ws['!merges']) ? ws['!merges'] : [];
  let total = 0;
  for (const { s, e } of merges) {
    total += core.rectangle(s.r, s.c, e.r, e.c);
  }
  return total;
}

/**
 * Count the characters of cell text the import replay will inline into
 * SocialCalc commands (including `:` / `\` / line break save escaping overhead).
 * After crossing the limit count only plain lengths for the remaining
 * cells. The reported total stays exact for plain text without rescanning
 * shared strings for escape sequences after a refusal is certain.
 */
export function countWorksheetText(
  ws: Record<string, unknown>,
  limit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): number {
  let chars = 0;
  const length = (text: unknown): number =>
    typeof text !== 'string' ? 0 : chars > limit ? text.length : encodedTextLength(text);
  for (const addr of Object.keys(ws)) {
    if (addr.startsWith('!')) continue;
    const cell = ws[addr] as SheetJSCell;
    chars += Math.max(length(cell.f), length(cell.v), length(cell.w));
  }
  return chars;
}

export function enforceImportTextLimit(
  textLength: number,
  limit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): void {
  if (textLength > limit) {
    throw new ImportArchiveTooLargeError(textLength, limit);
  }
}

/**
 * Formula text a single import may store, added up across its sheets the way
 * {@link MAX_IMPORT_CELLS} is. The replay talks to SocialCalc directly and so
 * bypasses the check `HeadlessSpreadsheet.executeCommand` runs ahead of its
 * recalculation.
 */
export function newFormulaTextBudget(): (chars: number) => void {
  let total = 0;
  return (chars) => {
    total += chars;
    enforceImportTextLimit(total, MAX_SHEET_FORMULA_CHARS);
  };
}

export function enforceImportLimit(cellCount: number): void {
  if (!core.fits(0, cellCount, MAX_IMPORT_CELLS)) {
    throw new ImportTooLargeError(cellCount);
  }
}

export function enforceSocialCalcColumnLimit(
  ws: Record<string, unknown>,
): number {
  let maxRow = 1;
  let maxColumn = 1;

  const ref = typeof ws['!ref'] === 'string' ? ws['!ref'] : '';
  if (ref) {
    const parts = ref.split(':');
    const startCoord = parseCoord(parts[0] as string);
    if (startCoord !== null) {
      const endCoord = parts[1] !== undefined ? parseCoord(parts[1]) : startCoord;
      if (endCoord !== null) {
        const refLabel = parts.length > 1 ? (parts[1] as string) : ref;
        if (endCoord.c > MAX_SOCIALCALC_COL - 1) {
          throw new ImportColumnOutOfRangeError(refLabel, endCoord.c + 1);
        }
        if (!Number.isSafeInteger(endCoord.r) || endCoord.r > MAX_SOCIALCALC_ROW - 1) {
          throw new ImportRowOutOfRangeError(refLabel, endCoord.r + 1);
        }
        const refRows = Math.max(1, endCoord.r - startCoord.r + 1);
        const refCols = Math.max(1, endCoord.c - startCoord.c + 1);
        maxRow = Math.max(maxRow, refRows);
        maxColumn = Math.max(maxColumn, refCols);
      }
    }
  }

  for (const addr of Object.keys(ws)) {
    if (addr.startsWith('!')) continue;
    const rc = parseCoord(addr);
    if (rc === null) {
      throw new ImportColumnOutOfRangeError(
        `unparseable:${addr}`,
        Number.NaN,
      );
    }
    if (rc.c > MAX_SOCIALCALC_COL - 1) {
      throw new ImportColumnOutOfRangeError(addr, rc.c + 1);
    }
    if (
      !Number.isSafeInteger(rc.r) ||
      rc.r > MAX_SOCIALCALC_ROW - 1
    ) {
      throw new ImportRowOutOfRangeError(addr, rc.r + 1);
    }
    maxRow = Math.max(maxRow, rc.r + 1);
    maxColumn = Math.max(maxColumn, rc.c + 1);
  }
  const merges: Array<{
    s?: { r?: number; c?: number };
    e?: { r?: number; c?: number };
  }> = Array.isArray(ws['!merges'])
    ? (ws['!merges'] as Array<{
        s?: { r?: number; c?: number };
        e?: { r?: number; c?: number };
      }>)
    : [];
  for (const merge of merges) {
    for (const endpointName of ['s', 'e'] as const) {
      const endpoint = merge[endpointName];
      const column = endpoint?.c;
      const row = endpoint?.r;
      if (
        typeof column !== 'number' ||
        !Number.isSafeInteger(column) ||
        column < 0 ||
        column > MAX_SOCIALCALC_COL - 1
      ) {
        if (Number.isSafeInteger(column) && (column as number) >= 0) {
          const labelRow =
            typeof row === 'number' && Number.isFinite(row) ? row + 1 : 1;
          throw new ImportColumnOutOfRangeError(
            `${encodeColumn(column as number)}${labelRow}`,
            (column as number) + 1,
          );
        }
        throw new ImportColumnOutOfRangeError(
          `merge:${endpointName}.c=${String(column)}`,
          typeof column === 'number' && Number.isFinite(column)
            ? Math.trunc(column)
            : Number.NaN,
        );
      }
      if (
        typeof row !== 'number' ||
        !Number.isSafeInteger(row) ||
        row < 0 ||
        row > MAX_SOCIALCALC_ROW - 1
      ) {
        throw new ImportRowOutOfRangeError(
          `${encodeColumn(column)}${
            typeof row === 'number' && Number.isFinite(row)
              ? row + 1
              : String(row)
          }`,
          typeof row === 'number' ? row + 1 : Number.NaN,
        );
      }
      maxRow = Math.max(maxRow, row + 1);
      maxColumn = Math.max(maxColumn, column + 1);
    }
  }
  if (maxRow * maxColumn > MAX_SHEET_CELLS) {
    throw new ImportDimensionsTooLargeError(maxRow, maxColumn);
  }
  return maxRow * maxColumn;
}

interface SheetJSCell {
  readonly v?: unknown;
  readonly t?: string;
  readonly f?: string;
  readonly w?: string;
}

/**
 * Emit the SocialCalc command string to populate `coord` from a SheetJS cell.
 * Returns `null` when the cell shape has nothing to set (e.g. pure error cells
 * — Excel stores `#N/A` with no usable value to transplant).
 *
 * Rules:
 *   - formula cells (`f` present) → `set <coord> formula <f>` (SocialCalc
 *     stores formulas `=`-less, matching SheetJS's shape).
 *   - numeric (`t:'n'`) → `set <coord> value n <v>`.
 *   - string (`t:'s'`) → `set <coord> text t <v>`.
 *   - boolean (`t:'b'`) → `set <coord> value n <0|1>`.
 *   - date (`t:'d'`) → serialized Date → Excel serial number → value n.
 *   - anything else graceful-degrades to the formatted text (`w`) or the
 *     stringified `v`.
 */
function encodeCellTextForCommand(value: unknown): string {
  const SC = loadSocialCalc() as any;
  return SC.encodeForSave(String(value ?? ''));
}

/**
 * Longest formula {@link sheetReferences} will tokenize: as much as one
 * command body can carry. Every token of a formula is held in memory at the
 * same time, whether or not the import goes on to keep the formula.
 */
export const MAX_SCANNED_FORMULA_CHARS = 1024 * 1024;

/**
 * The sheet named before each `!` of a formula, as SocialCalc reads it: the
 * text of a quoted name (`'My Sheet'!A1`), or `null` where anything else
 * stands there — a bare name, which SocialCalc may resolve further, a cell,
 * a closing parenthesis, nothing. SocialCalc's own tokenizer decides, so a
 * `!` inside a string literal or an error value (`#REF!`) does not count.
 *
 * A name is reported only for a reference that stands by itself, with an
 * operator or nothing on either side. SocialCalc lets operands follow one
 * another with nothing in between and gives `!` the last two on its stack,
 * so `'a'!"b" C1` and `CHOOSE 1 "b" 'a'!C1` both read sheet `b`: those are
 * `null` as well.
 *
 * Pasting, or inserting, deleting or moving rows and columns, writes the
 * formula out again from its tokens. A token that would not be read back as
 * one token is therefore `null` too: a `#…!` other than the known error
 * values, since its text is upper-cased, and a cell whose row number is so
 * long that it would be printed with an exponent.
 */
export function sheetReferences(formula: string): Array<string | null> {
  // Stryker disable next-line ConditionalExpression,StringLiteral : fast path
  // only — without a `!` the tokenizer finds no sheet operator either.
  if (!formula.includes('!')) return [];
  enforceImportTextLimit(formula.length, MAX_SCANNED_FORMULA_CHARS);
  const SC = loadSocialCalc() as any;
  const tokens: Array<{ text: string; type: unknown; opcode: unknown }> =
    SC.Formula.ParseFormulaIntoTokens(formula);
  const type = SC.Formula.TokenType;
  const names: Array<string | null> = [];
  tokens.forEach((token, index) => {
    if (token.type === type.name && token.text[0] === '#') {
      if (!SC.Formula.SpecialConstants[token.text]) names.push(null);
      return;
    }
    if (token.opcode !== '!') return;
    const [before, name, target, after] = [-2, -1, 1, 2].map((offset) => tokens[index + offset]);
    const alone =
      (!before || (before.type === type.op && before.text !== ')' && before.text !== '%')) &&
      target &&
      (target.type === type.name ||
        (target.type === type.coord && Number.isSafeInteger(SC.coordToCr(target.text).row))) &&
      (!after || (after.type === type.op && after.text !== '('));
    names.push(alone && name && name.type === type.string ? name.text : null);
  });
  return names;
}

/** True when a formula invokes `INDIRECT` (which can dereference cached siblings without `!`). */
function hasIndirectCall(formula: string): boolean {
  if (!/indirect/i.test(formula)) return false;
  const SC = loadSocialCalc() as any;
  const { TokenType } = SC.Formula;
  const tokens: Array<{ text: string; type: unknown }> =
    SC.Formula.ParseFormulaIntoTokens(formula);
  return tokens.some(
    (token) =>
      token.type === TokenType.name &&
      typeof token.text === 'string' &&
      token.text.toUpperCase() === 'INDIRECT',
  );
}

/**
 * Strip references to other sheets (and `INDIRECT` calls) from a SocialCalc
 * save uploaded into a private room or workbook (ANT-2026-DIXHAZLD).
 *
 * In a private workbook, cross-sheet `!` operators resolve with the parent
 * workbook's authority, which the author of an uploaded file does not hold.
 * References to public rooms are dropped too because foreign defined names
 * evaluate inside the importing sheet. Only standalone references naming
 * `ownRoom` itself may remain. A formula naming anything else becomes its
 * stored value (`vt:<type>:<value>`) for SocialCalc saves, or literal text
 * (`t:=<formula>`) for CSV saves without stored values; foreign `name:`
 * definitions become `=#REF!` and foreign `condfmt:` lines are dropped.
 */
export function dropSheetReferences(save: string, ownRoom?: string): string {
  const cellFieldValues = new Map([
    ['vt', 2],
    ['vtf', 3],
    ['vtc', 3],
    ['b', 4],
  ]);
  const SC = loadSocialCalc() as any;
  const isForeign = (formula: string): boolean =>
    hasIndirectCall(formula) || sheetReferences(formula).some((name) => name !== ownRoom);
  // Same lines as `ParseSheetSave` sees: only LF and CRLF end one.
  return save.replace(/(?<=^|\n)(?:cell|name|condfmt):[^\n]*?(?=\r?\n|$)/g, (line) => {
    // Stryker disable next-line ConditionalExpression,StringLiteral : fast path
    // only — lines without `!` or `INDIRECT` would be returned unchanged.
    if (!line.includes('!') && !/indirect/i.test(line)) return line;
    const parts = line.split(':');
    if (parts[0] === 'condfmt') {
      return '';
    }
    if (parts[0] === 'name') {
      // Without a leading `=` the definition is read as a coordinate: `B2!sheet`.
      const range: string = SC.decodeFromSave(parts[3]);
      if (range.startsWith('=') ? isForeign(range.slice(1)) : range.includes('!')) {
        parts[3] = '=#REF!';
      }
      return parts.join(':');
    }
    const kept = parts.slice(0, 2);
    for (let at = 2; at < parts.length; ) {
      const key = parts[at]!;
      if (key === '') {
        kept.push(...parts.slice(at));
        break;
      }
      const next = at + 1 + (cellFieldValues.get(key) ?? 1);
      const field = parts.slice(at, next);
      const [, type, value, formula] = field;
      if ((key === 'vtf' || key === 'vtc') && isForeign(SC.decodeFromSave(formula))) {
        kept.push(ownRoom === undefined ? `t:=${formula}` : `vt:${type}:${value}`);
      } else {
        kept.push(...field);
      }
      at = next;
    }
    return kept.join(':');
  });
}

/**
 * What a formula that refers to another sheet is imported as: the formula
 * to store, or `null` for the value the file carries for the cell.
 */
export type SheetRefImport = (formula: string) => string | null;

/** A single-sheet import brings along none of the sheets such a formula names. */
function importSheetRefAsValue(): null {
  return null;
}

// Stryker disable all
export function cellToCommand(
  coord: string,
  cell: SheetJSCell,
  importSheetRef?: SheetRefImport,
): string | null {
  // Formulas take priority — the cached value is kept by recalc.
  let formula = typeof cell.f === 'string' && cell.f.length > 0 ? cell.f : null;
  if (formula !== null && importSheetRef && sheetReferences(formula).length > 0) {
    formula = importSheetRef(formula);
  }
  if (formula !== null) {
    // SocialCalc's `set A1 formula FOO(…)` stores without leading `=`,
    // which is already the shape SheetJS uses.
    return `set ${coord} formula ${formula}`;
  }
  switch (cell.t) {
    case 'n': {
      const v = Number(cell.v);
      if (!Number.isFinite(v)) return null;
      return `set ${coord} value n ${v}`;
    }
    case 's':
      // Allow empty string — preserves explicitly-blanked cells.
      return `set ${coord} text t ${encodeCellTextForCommand(cell.v ?? '')}`;
    case 'b':
      return `set ${coord} value n ${cell.v ? 1 : 0}`;
    case 'd': {
      // SheetJS v0.x and later returns Date objects for `t:'d'`. Convert
      // to an Excel serial (days since 1900-01-00 with the leap-year bug).
      if (!(cell.v instanceof Date)) return null;
      const ms = cell.v.getTime();
      const serial = ms / 86_400_000 + 25569; // Unix epoch day = 25569
      return `set ${coord} value n ${serial}`;
    }
    case 'e':
      // Error cell — skip; leaving the cell blank on import is safer than
      // hard-coding an error into a fresh sheet.
      return null;
    default:
      // Unknown type — try the formatted text, then raw value.
      if (cell.w !== undefined) return `set ${coord} text t ${encodeCellTextForCommand(cell.w)}`;
      if (cell.v !== undefined) return `set ${coord} text t ${encodeCellTextForCommand(cell.v)}`;
      return null;
  }
}

function replayWorksheetCells(
  SC: any,
  sheet: any,
  ws: Record<string, unknown>,
  importSheetRef?: SheetRefImport,
  chargeFormulaText = newFormulaTextBudget(),
): void {
  const merges: Array<{
    s: { r: number; c: number };
    e: { r: number; c: number };
  }> = Array.isArray(ws['!merges']) ? ws['!merges'] : [];

  for (const addr of Object.keys(ws)) {
    if (addr.startsWith('!')) continue;
    const cell = ws[addr] as SheetJSCell;
    const cmd = cellToCommand(addr, cell, importSheetRef);
    if (!cmd) continue;
    try {
      const parse = new SC.Parse(cmd);
      // Stryker disable next-line BooleanLiteral
      SC.ExecuteSheetCommand(sheet, parse, false);
    } catch {
      /* istanbul ignore next -- defensive fallback */
      if (typeof cell.f === 'string' && cell.v !== undefined) {
        const fallback =
          typeof cell.v === 'number'
            ? `set ${addr} value n ${cell.v}`
            : `set ${addr} text t ${encodeCellTextForCommand(cell.v)}`;
        try {
          const parse = new SC.Parse(fallback);
          SC.ExecuteSheetCommand(sheet, parse, false);
        } catch {
          // Give up on this cell.
        }
      }
    }
  }

  for (const m of merges) {
    const top = `${encodeColumn(m.s.c)}${m.s.r + 1}`;
    const bot = `${encodeColumn(m.e.c)}${m.e.r + 1}`;
    try {
      const parse = new SC.Parse(`merge ${top}:${bot}`);
      // Stryker disable next-line BooleanLiteral
      SC.ExecuteSheetCommand(sheet, parse, false);
    } catch {
    }
  }

  // Counted on the replayed sheet, where a formula kept only as its value is absent.
  chargeFormulaText(countFormulaChars(sheet.cells));
  if (sheet.attribs.needsrecalc === 'yes' || sheet.recalconce === true) {
    try {
      SC.RecalcSheet(sheet);
    } catch {
      // RecalcSheet failures leave computed values unset but don't
      // corrupt the save — user sees the imported formulas anyway.
    }
    sheet.attribs.needsrecalc = 'no';
  }
}

/**
 * Make the next save of `sheet` give up as soon as its cell lines add up to
 * more than `textLimit`. Recalculated text never passes through the text
 * budget, and a save keeps each escaped cell alive until it is complete.
 */
function limitSheetSave(sheet: any, textLimit: number): void {
  const cellToString = sheet.CellToString;
  let chars = 0;
  sheet.CellToString = (cell: unknown): string => {
    const line: string = cellToString.call(sheet, cell);
    enforceImportTextLimit((chars += line.length), textLimit);
    return line;
  };
}

function replayWorkbook(
  bytes: Uint8Array,
  importSheetRef: SheetRefImport | undefined,
  textLimit: number,
): { ss: any; sheet: any } {
  const SC = newSocialCalcNamespace() as any;
  const ss = new SC.SpreadsheetControl();
  const sheet = ss.context.sheetobj;

  enforceImportArchiveLimit(bytes);
  const wb = readBoundedWorkbook(bytes, XLSX.read, { type: 'array', cellFormula: true, sheets: 0 });
  const firstName = (wb.SheetNames as string[])[0];
  /* istanbul ignore next -- SheetJS always populates SheetNames[0] */
  if (!firstName) return { ss, sheet };
  const ws = wb.Sheets[firstName];
  /* istanbul ignore next -- SheetJS guarantees Sheets[SheetNames[0]] */
  if (!ws) return { ss, sheet };

  enforceImportLimit(countWorksheetCells(ws));
  enforceSocialCalcColumnLimit(ws);
  enforceImportLimit(countWorksheetMergedCells(ws));
  enforceImportTextLimit(countWorksheetText(ws, textLimit), textLimit);

  replayWorksheetCells(SC, sheet, ws, importSheetRef);

  return { ss, sheet };
}

export function xlsxToSave(
  bytes: Uint8Array,
  textLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): string {
  const { ss } = replayWorkbook(bytes, importSheetRefAsValue, textLimit);
  return ss.CreateSpreadsheetSave();
}

export function worksheetToSave(
  ws: Record<string, unknown>,
  importSheetRef?: SheetRefImport,
  namespace?: unknown,
  chargeFormulaText?: (chars: number) => void,
  textLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): string {
  enforceSocialCalcColumnLimit(ws);
  const SC = (namespace ?? newSocialCalcNamespace()) as any;
  const ss = new SC.SpreadsheetControl();
  replayWorksheetCells(SC, ss.context.sheetobj, ws, importSheetRef, chargeFormulaText);
  limitSheetSave(ss.context.sheetobj, textLimit);
  return ss.CreateSpreadsheetSave();
}

export function workbookToLoadClipboardCommand(
  bytes: Uint8Array,
  importSheetRef?: SheetRefImport,
  textLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): string | null {
  return sheetToLoadClipboardCommand(
    replayWorkbook(bytes, importSheetRef, textLimit).sheet,
    textLimit,
  );
}

/**
 * Convert CSV text into a single `loadclipboard <encoded-clipboard-save>`
 * command with SocialCalc's own CSV converter. CR and CRLF are rewritten to
 * LF first, the way `csvToSocialCalc` does it, so that a lone CR closes a
 * record here exactly where `enforceTextImportLimits` counted one.
 */
export function csvToLoadClipboardCommand(
  csv: string,
  textLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
  isPrivate = false,
): string | null {
  const SC = loadSocialCalc() as any;
  const normalized = csv.replace(/\r\n?/g, '\n');
  const clipboardSave: string = SC.ConvertOtherFormatToSave(normalized, 'csv');
  if (clipboardSave === '') return null;
  const encoded: string = SC.encodeForSave(
    isPrivate ? dropSheetReferences(clipboardSave) : clipboardSave,
  );
  const command = `loadclipboard ${encoded}`;
  if (command.length > textLimit) {
    throw new ImportArchiveTooLargeError(command.length, textLimit);
  }
  return command;
}

function replayTextRows(rows: readonly (readonly string[])[]): { ss: any; sheet: any } {
  const SC = newSocialCalcNamespace() as any;
  const ss = new SC.SpreadsheetControl();
  const sheet = ss.context.sheetobj;
  replayWorksheetCells(SC, sheet, (XLSX as any).utils.aoa_to_sheet(rows));
  return { ss, sheet };
}

/** Rows of literal text as a full SocialCalc spreadsheet save of text cells. */
export function textRowsToSave(rows: readonly (readonly string[])[]): string {
  return replayTextRows(rows).ss.CreateSpreadsheetSave();
}

/**
 * Rows of literal text as a single `loadclipboard <encoded-clipboard-save>`
 * command of text cells. Returns `null` when there is nothing to paste.
 */
export function textRowsToLoadClipboardCommand(
  rows: readonly (readonly string[])[],
  textLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): string | null {
  return sheetToLoadClipboardCommand(replayTextRows(rows).sheet, textLimit);
}

function sheetToLoadClipboardCommand(sheet: any, textLimit: number): string | null {
  const SC = loadSocialCalc() as any;

  if (Object.keys(sheet.cells as Record<string, unknown>).length === 0) {
    return null;
  }

  const lastCol = encodeColumn((sheet.attribs.lastcol as number) - 1);
  const lastRow = sheet.attribs.lastrow as number;
  const range = `A1:${lastCol}${lastRow}`;
  limitSheetSave(sheet, textLimit);
  const clipboardSave: string = sheet.CreateSheetSave(range);
  const encoded: string = SC.encodeForSave(clipboardSave);
  const command = `loadclipboard ${encoded}`;
  if (command.length > textLimit) {
    throw new ImportArchiveTooLargeError(command.length, textLimit);
  }
  return command;
}

export function xlsxToLoadClipboardCommands(
  bytes: Uint8Array,
  textLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): string[] {
  const command = workbookToLoadClipboardCommand(bytes, importSheetRefAsValue, textLimit);
  return command === null ? [] : [command, 'paste A1 all'];
}

// Stryker restore all

/** @internal XML adapters: test their contracts separately from SheetJS parser versions. */
export { enforceOdfXmlLimits, chargeXmlSharedFormulaCopies, sheetJsText, boundXmlAttribute, ooxmlReadBytes };
