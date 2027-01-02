// not Bend: SheetJS export adapter; the import-bounds core chooses UTF-16 cuts.
import { cutText } from './sheet-title.ts';
/**
 * Spreadsheet binary exporters — xlsx / ods / fods.
 *
 * We use SheetJS (`xlsx` npm package) rather than the legacy `j` lib:
 *   - `xlsx` publishes a pure-JS ESM entry (`xlsx.mjs`) that works under
 *     workerd with `nodejs_compat` (verified via the workers-pool
 *     integration tests in `test/exports.test.ts`).
 *   - `j` depends on Node `Buffer` and has stale transitive deps that break
 *     in modern environments (§7 item 3).
 *
 * Single-sheet pipeline:
 *   csvText  →  parseCSV  →  string[][]  →  XLSX.utils.aoa_to_sheet
 *   →  XLSX.utils.book_new + book_append_sheet (name: "Sheet1")
 *   →  XLSX.write({ bookType, type: 'buffer' }) → Uint8Array.
 *
 * The CSV intermediate is the same one SocialCalc emits for `exportCSV`, so
 * every value that survived SocialCalc survives here. Purely numeric cells
 * become JS numbers (SheetJS infers type from the AOA); everything else is
 * left as a string, which is how the legacy `j` pipeline also treated
 * non-numeric cells (it re-parsed the text-based intermediate anyway).
 *
 * Multi-sheet pipeline (Phase 8.1):
 *   - `buildMultiSheetWorkbook`: an array of `{name, csv}` → one sheet per
 *     entry, names passed through `sanitizeSheetName` so SheetJS accepts
 *     them (31-char cap + `:\/?*[]` forbidden + unique).
 *   - `parseMultiSheetWorkbook`: inverse; bytes → array of `{name, csv}`
 *     keyed by the original SheetNames order. Used by `PUT /=:room.xlsx`.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
// xlsx ships its own d.ts. We reach through `any` rather than importing
// the individual typed symbols because the public ESM surface we use
// (aoa_to_sheet + book_new + book_append_sheet + write) is typed more
// liberally in the library than what we actually hit.
import * as XLSX from '@e965/xlsx';

import { columnNumber, encodeColumn } from './columns.ts';
import { MAX_SHEET_CELLS } from './command-limits.ts';
import { parseCSV } from './csv-parse.ts';

export { encodeColumn };

/** Binary workbook formats we support (single-sheet for Phase 8). */
export type BinaryFormat = 'xlsx' | 'ods' | 'fods';

/**
 * SheetJS keeps its number-format table in a module variable that every
 * `XLSX.read` / `XLSX.write` extends; capture the built-in table once at module
 * load so every exported workbook gets a pristine copy.
 */
const BUILTIN_NUMBER_FORMATS: Readonly<Record<number, string>> = {
  ...(XLSX as any).SSF.get_table(),
};

/** `XLSX.utils.book_new()` with a pristine number-format table. */
function newExportWorkbook(): any {
  const book = (XLSX as any).utils.book_new();
  book.SSF = { ...BUILTIN_NUMBER_FORMATS };
  return book;
}

// ─── Cells-based high-fidelity exporter ───────────────────────────────────
//
// The CSV intermediate at `csvToBinaryWorkbook` flattens everything to
// strings, so formulas, number formats, and merged ranges are lost. For
// rooms where the user cares about roundtrip ("open in Excel, edit,
// re-import") we walk `sheet.cells` directly and emit SheetJS
// `{v, t, f, z, c}` cells. Graceful-degrade: unknown valuetype → string
// with stringified datavalue; unrecognized format → omitted. Excel still
// shows the cached computed value alongside a preserved formula, so even
// if a SocialCalc-specific function doesn't exist in Excel's formula
// dialect the user sees the right value on open.

/** Single cell view from a SocialCalc sheet. */
export interface SocialCalcCell {
  readonly coord?: string;
  readonly datavalue?: string | number;
  readonly datatype?: 'v' | 't' | 'f' | 'c' | null;
  readonly formula?: string;
  readonly valuetype?: string;
  readonly nontextvalueformat?: number;
  readonly textvalueformat?: number;
  readonly colspan?: number;
  readonly rowspan?: number;
  readonly comment?: string;
}

/**
 * Structural sheet view — matches `@ethercalc/socialcalc-headless`'s
 * `SheetData`. Redeclared here so this lib stays dependency-free of
 * the headless package (pure Node unit-testable).
 */
export interface SocialCalcSheetView {
  // Typed as `unknown` to accept the structurally-compatible `SheetData`
  // from `@ethercalc/socialcalc-headless` without needing a shared type
  // import. Each entry is cast to `SocialCalcCell` inside the walker.
  readonly cells: Readonly<Record<string, unknown>>;
  readonly valueformats?: readonly string[];
  readonly cellformats?: readonly string[];
  readonly attribs?: Readonly<Record<string, unknown>>;
  /**
   * Overrides {@link MAX_WORKBOOK_TEXT_CHARS} for this export only.
   * Production sheets omit it. A test can set a small ceiling so the
   * written-text guard is reachable without a multi-megabyte payload —
   * Stryker instruments the per-character counter and the real ceiling
   * does not finish inside the dry-run timeout.
   */
  readonly maxTextChars?: number;
}

/** Parse "A1" / "AA12" into zero-based `{r, c}`. Returns null on invalid input. */
export function parseCoord(coord: string): { r: number; c: number } | null {
  const m = /^([A-Z]+)(\d+)$/.exec(coord);
  if (!m) return null;
  const letters = m[1] as string;
  const rowStr = m[2] as string;
  const col = columnNumber(letters);
  const row = parseInt(rowStr, 10) - 1;
  if (row < 0) return null;
  return { r: row, c: col - 1 };
}

/**
 * Grid positions a workbook writer visits for a sheet that stores `coords`.
 */
export function exportGridArea(coords: Iterable<string>): number {
  let rows = 0;
  let columns = 0;
  for (const coord of coords) {
    const rc = parseCoord(coord);
    if (!rc) continue;
    rows = Math.max(rows, rc.r + 1);
    columns = Math.max(columns, rc.c + 1);
  }
  return rows * columns;
}


/**
 * Longest number format the exporters pass on, which is also the longest
 * Excel accepts.
 */
export const MAX_NUMBER_FORMAT_CHARS = 255;

/**
 * Translate one SocialCalc cell into a SheetJS cell object. Returns `null`
 * when the cell should be omitted (truly blank — `valuetype` starts with
 * 'b' AND no formula). Rules:
 *
 * - Numeric (`valuetype[0] === 'n'`):
 *     - `nl` → `t: 'b'` (logical / boolean)
 *     - anything else → `t: 'n'` with `cell.datavalue` as the value
 *     - `nontextvalueformat` pointing at a non-'General' / non-`text-*`
 *       entry of at most `MAX_NUMBER_FORMAT_CHARS` → `z: <format string>`
 *       (SocialCalc's format dialect already matches Excel's for the
 *       common subset: decimals, percents, currency, dates)
 * - Text (`valuetype[0] === 't'`): `t: 's'`, `v: datavalue`. Subtypes
 *   (`th`/`tl`/`tw`) degrade to plain text — the raw markup survives.
 * - Error (`valuetype[0] === 'e'`): `t: 'e'`, `v: 0x2A` (#N/A).
 * - Formula (`datatype === 'f'`): adds `f: <formula>` alongside the cached
 *   value. SocialCalc stores formulas without a leading `=`, matching
 *   SheetJS's expected shape.
 * - Merge (`colspan > 1 || rowspan > 1`): caller collects into `!merges`.
 * - Comment: `c: [{t: <comment>}]`.
 *
 * Unknown valuetypes degrade to string via `String(datavalue)`.
 */
export function translateCell(
  cell: SocialCalcCell,
  valueformats: readonly string[] = [],
): Record<string, unknown> | null {
  const valuetype = String(cell.valuetype ?? '');
  const main = valuetype[0] ?? '';
  const isFormula = cell.datatype === 'f' && typeof cell.formula === 'string' && cell.formula.length > 0;

  // Skip truly blank non-formula cells.
  if ((main === 'b' || main === '') && !isFormula) return null;

  const out: Record<string, unknown> = {};

  if (main === 'n') {
    const raw = cell.datavalue;
    // Stryker disable next-line all : parseFloat(String(x)) on a JS number
    // is identity for every representable value we receive from SocialCalc,
    // so the `typeof raw === 'number'` fast-path and the `raw ?? ''`
    // fallback produce identical numeric output. Equivalent mutants.
    const n = typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
    if (valuetype === 'nl') {
      // SocialCalc stores 1/0 as numeric for logical values.
      out.v = Number.isFinite(n) ? n !== 0 : false;
      out.t = 'b';
    } else {
      out.v = Number.isFinite(n) ? n : 0;
      out.t = 'n';
    }
  } else if (main === 't') {
    out.v = cell.datavalue ?? '';
    out.t = 's';
  } else if (main === 'e') {
    out.v = 0x2a; // xlsx code for #N/A
    out.t = 'e';
  } else if (isFormula) {
    // Formula with blank / unknown value — Excel will show #N/A-ish until
    // it recalculates on open. Seed with 0 so the cell is numeric-typed.
    out.v = 0;
    out.t = 'n';
  } else {
    // Graceful degrade: stringify.
    out.v = String(cell.datavalue ?? '');
    out.t = 's';
  }

  if (isFormula) {
    out.f = cell.formula;
  }

  // Number format pass-through.
  const fmtIdx = cell.nontextvalueformat;
  if (typeof fmtIdx === 'number' && fmtIdx > 0) {
    const fmt = valueformats[fmtIdx];
    if (
      fmt &&
      fmt !== 'General' &&
      !fmt.startsWith('text-') &&
      fmt.length <= MAX_NUMBER_FORMAT_CHARS
    ) {
      out.z = fmt;
    }
  }

  if (cell.comment) {
    out.c = [{ t: String(cell.comment) }];
  }

  return out;
}

/**
 * Build a SheetJS worksheet object from a SocialCalc sheet view. The
 * returned object has `!ref`, `!merges` (when any), and one cell entry per
 * non-blank coord. Suitable for `book_append_sheet`.
 */
export function sheetViewToWorksheet(view: SocialCalcSheetView): Record<string, unknown> {
  const ws: Record<string, unknown> = {};
  const merges: Array<{
    s: { r: number; c: number };
    e: { r: number; c: number };
  }> = [];
  let minR = Infinity;
  let minC = Infinity;
  let maxR = -Infinity;
  let maxC = -Infinity;

  for (const [coord, cell] of Object.entries(view.cells)) {
    const rc = parseCoord(coord);
    if (!rc) continue;
    const scCell = cell as SocialCalcCell;
    const xcell = translateCell(scCell, view.valueformats);
    if (!xcell) continue;
    ws[coord] = xcell;
    // Stryker disable EqualityOperator : flipping `<` / `>` to `<=` / `>=`
    // is a no-op at equality because the value being assigned equals the
    // current accumulator. Equivalent mutants on all four guards.
    if (rc.r < minR) minR = rc.r;
    if (rc.c < minC) minC = rc.c;
    if (rc.r > maxR) maxR = rc.r;
    if (rc.c > maxC) maxC = rc.c;
    // Stryker restore EqualityOperator

    const colspan = Number(scCell.colspan ?? 1);
    const rowspan = Number(scCell.rowspan ?? 1);
    if (colspan > 1 || rowspan > 1) {
      merges.push({
        s: { r: rc.r, c: rc.c },
        e: { r: rc.r + rowspan - 1, c: rc.c + colspan - 1 },
      });
    }
  }

  if (maxR === -Infinity) {
    // No cells — emit a minimal 1x1 blank so readers don't reject the file.
    ws['!ref'] = 'A1';
    ws['A1'] = { t: 's', v: '' };
  } else {
    // parseCoord guarantees r >= 0 and c >= 0 for every cell we kept,
    // so minR/minC are always valid zero-based indices here.
    ws['!ref'] = `${encodeColumn(minC)}${minR + 1}:${encodeColumn(maxC)}${maxR + 1}`;
  }

  if (merges.length > 0) {
    ws['!merges'] = merges;
  }

  return ws;
}

/**
 * Most text a workbook may hold, in the UTF-16 code units the writer turns it
 * into.
 */
export const MAX_WORKBOOK_TEXT_CHARS = 32 * 1024 * 1024;

/**
 * Live export ceiling. Production keeps this at {@link MAX_WORKBOOK_TEXT_CHARS}.
 * Tests narrow it so a multi-sheet export can cross the writer budget without
 * scanning a million tabs: that walk is what times out Stryker's dry run.
 */
let workbookTextLimit = MAX_WORKBOOK_TEXT_CHARS;

/** Narrow or restore the export text ceiling. Returns the previous value. */
export function setWorkbookTextLimit(limit: number): number {
  const previous = workbookTextLimit;
  workbookTextLimit = limit;
  return previous;
}

/**
 * Ceiling on the XML one workbook is written as: UTF-8 bytes, markup included.
 * SheetJS keeps the whole document in memory, more than once, so this figure is
 * what limits the memory and time a single export takes. It leaves room for
 * {@link MAX_WORKBOOK_TEXT_CHARS} of ASCII text spread over a column of
 * `MAX_SHEET_CELLS` cells, whichever the format.
 */
export const MAX_WORKBOOK_XML_BYTES = 64 * 1024 * 1024;

/**
 * Thrown instead of writing a workbook over {@link MAX_WORKBOOK_TEXT_CHARS} or
 * {@link MAX_WORKBOOK_XML_BYTES}.
 */
export class WorkbookTooLargeError extends Error {
  constructor() {
    super(
      `workbook export exceeds ${MAX_WORKBOOK_TEXT_CHARS} characters of text or ${MAX_WORKBOOK_XML_BYTES} bytes of XML`,
    );
    this.name = 'WorkbookTooLargeError';
  }
}

/**
 * Merge-list comparisons one ods/fods export may cost.
 */
export const MAX_ODS_MERGE_WORK = MAX_SHEET_CELLS * 2_000;

/** Thrown by the ods/fods exporters when a workbook exceeds {@link MAX_ODS_MERGE_WORK}. */
export class ExportMergeWorkTooLargeError extends Error {
  readonly work: number;
  constructor(work: number) {
    super(`ods/fods export exceeds ${MAX_ODS_MERGE_WORK} merge lookups (${work}); export as xlsx instead`);
    this.name = 'ExportMergeWorkTooLargeError';
    this.work = work;
  }
}

/**
 * Length of `text` once SheetJS has written it, without building the result.
 * The unit is the UTF-16 code unit, or the byte when `utf8` is set.
 */
export function writtenTextChars(text: string, odsParagraph = false, utf8 = false): number {
  let chars = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x26) {
      chars += 5; // &amp;
    } else if (code === 0x3c || code === 0x3e) {
      chars += 4; // &lt; &gt;
    } else if (code === 0x22 || code === 0x27) {
      chars += 6; // &quot; &apos;
    } else if (code === 0x09 || code === 0x0a) {
      // <text:tab/> and </text:p><text:p>; left alone everywhere else.
      chars += !odsParagraph ? 1 : code === 0x09 ? 11 : 17;
    } else if (code < 0x20 || code >= 0xfffe) {
      chars += 7; // _x0001_
    } else if (code === 0x20 && odsParagraph) {
      let end = i + 1;
      while (text.charCodeAt(end) === 0x20) end++;
      const run = end - i;
      if (run > 1) {
        chars += 19 + String(run).length; // <text:s text:c="2"/>
      } else {
        chars += i === 0 || end === text.length ? 9 : 1; // <text:s/>
      }
      i = end - 1;
    } else if (code < 0x80 || !utf8) {
      chars += 1;
    } else if (text.codePointAt(i)! > 0xffff) {
      chars += 4; // both halves of a pair; an unpaired half comes out as U+FFFD
      i++;
    } else {
      chars += code < 0x800 ? 2 : 3;
    }
  }
  return chars;
}

const ODS_FORMULA_REFERENCE = /[A-Z]\$?\d/g;

function writtenCellChars(
  cell: { readonly v?: unknown; readonly f?: unknown; readonly c?: ReadonlyArray<{ readonly t?: unknown }> },
  format: BinaryFormat,
  utf8 = false,
): number {
  const ods = format !== 'xlsx';
  let chars = 0;
  if (typeof cell.v === 'string') chars += writtenTextChars(cell.v, ods, utf8);
  if (typeof cell.f === 'string') {
    chars += writtenTextChars(cell.f, false, utf8);
    if (ods) {
      ODS_FORMULA_REFERENCE.lastIndex = 0;
      while (ODS_FORMULA_REFERENCE.test(cell.f)) chars += 3;
    }
  }
  for (const comment of cell.c ?? []) {
    chars += writtenTextChars(String(comment.t), ods, utf8);
  }
  return chars;
}

/**
 * Ceiling on what the ods/fods writer emits for one distinct number format,
 * i.e. its `<number:…-style>` and the `ce…` cell style that points at it. The
 * 256 pays for both wrappers and for fixed-size elements of short formats
 * (`$0` comes closest); the 60 per character is there because a single `m`
 * turns into a 59-character `<number:month …/>`. Only a bound for formats
 * that {@link odsWriterFinishes} accepts.
 */
export function writtenOdsStyleChars(numberFormat: string): number {
  return 256 + 60 * numberFormat.length;
}

const ODS_LEADING_LITERAL = /^"(?:[^"]|"")*"(?!")\*?/;
const ODS_UNCLOSED_LITERAL = /^"(?:[^"]|"")*$/;
const ODS_DATE_PART = /^(?:\\[^]?|"(?:[^"]|"")*"(?!")|[mM](?![^ydhs]*[hs])|[^"hHmMsS])*/;
const ODS_NUMBER_PART = /^[^#0]*[#0][0#,]*(?:\.[0#]*)?(?:E\+?0*)?/i;

/**
 * Whether the ods/fods writer reaches the end of `numberFormat`. When it reads
 * a quote as the opening of a string literal and no closing quote follows, it
 * keeps appending beyond the end of the format until the heap is exhausted.
 * This retraces the writer's own steps rather than the format grammar, so it
 * also rejects valid formats the writer misreads (`0";"`, `ss\"`,
 * `[Red]"#"0`). The writer's early exits for fractions and percentages are
 * not retraced, so a few formats it would finish are rejected as well.
 */
export function odsWriterFinishes(numberFormat: string): boolean {
  const [section] = numberFormat.replace(/"[$]"/g, '$').split(';') as [string];
  let rest = section.replace(ODS_LEADING_LITERAL, '');
  if (/^[ymd]/.test(rest)) rest = rest.replace(ODS_DATE_PART, '');
  // No escapes in the time part: it ends iff its quotes come in pairs.
  if (/^\[?[hms]/.test(rest)) return rest.split('"').length % 2 === 1;
  rest = rest.replace(/^\$/, '').replace(ODS_LEADING_LITERAL, '');
  return (
    !ODS_UNCLOSED_LITERAL.test(rest) &&
    !ODS_UNCLOSED_LITERAL.test(rest.replace(ODS_NUMBER_PART, ''))
  );
}

/**
 * The most markup, in bytes, that each writer puts around a cell. ods/fods
 * emits every position of the grid, adds a stored cell to its position, and
 * repeats a number or logical as an attribute (`value`). `space` stands for
 * ` xml:space="preserve"`, written for text that matches `spaced`: xlsx puts it
 * on the cell as well, and once on the row, which `row` already includes.
 */
const XLSX_MARKUP = {
  row: 44, position: 0, cell: 37, value: 0, formula: 7, format: 8, comment: 750, merge: 64,
  space: 42, spaced: /^\s|\s$|\n/,
};
const ODS_MARKUP = {
  row: 53, position: 38, cell: 54, value: 25, formula: 21, format: 28, comment: 78, merge: 110,
  space: 21, spaced: /^\s|\s$/,
};

/**
 * A cell is copied by each escaping pass and each element wrapped around it.
 * Above this size those copies are still alive when the next one is made, so
 * the cell is counted three times.
 */
const LARGE_CELL_BYTES = 2 * 1024 * 1024;

const ODS_FORMAT_ELEMENT = /y+|m+|d+|h+|s+|[ae"\\/:$]/gi;

/**
 * Styles ods/fods writes for number format `z`. Only its first section is
 * used: some fixed elements, the literals (a leading one may be written
 * twice), and one element for each date or time part.
 */
function writtenOdsStyleBytes(z: string): number {
  const section = z.split(';', 1)[0] as string;
  // A quoted literal is a single element; with a backslash its end is unsure.
  const parts = section.includes('\\') ? section : section.replace(/"[^"]*"/g, '"');
  const elements = parts.match(ODS_FORMAT_ELEMENT)?.length ?? 0;
  return 350 + 2 * writtenTextChars(section, false, true) + 64 * elements;
}

/**
 * Upper bound on the bytes of XML `book` is written as. What a sheet or a
 * workbook carries only once is left out (xlsx holds some 330 number formats
 * at most).
 */
export function writtenXmlBytes(book: any, format: BinaryFormat): number {
  const ods = format !== 'xlsx';
  const markup = ods ? ODS_MARKUP : XLSX_MARKUP;
  const odsStyles = new Set<string>();
  let bytes = 0;
  for (const name of book.SheetNames as string[]) {
    const ws = book.Sheets[name];
    let cells = 0;
    for (const [ref, cell] of Object.entries(ws as Record<string, any>)) {
      if (ref.startsWith('!')) continue;
      cells++;
      let size = markup.cell + writtenCellChars(cell, format, true);
      if (typeof cell.v !== 'string') size += markup.value + String(cell.v).length * (ods ? 2 : 1);
      else if (markup.spaced.test(cell.v)) size += markup.space;
      if (cell.f) size += markup.formula + (markup.spaced.test(cell.f) ? markup.space : 0);
      if (cell.c) size += markup.comment;
      if (cell.z) size += markup.format;
      if (cell.z && ods) odsStyles.add(cell.z);
      bytes += size > LARGE_CELL_BYTES ? size * 3 : size;
    }
    const { s, e } = (XLSX as any).utils.decode_range(ws['!ref']);
    const rows = e.r - s.r + 1;
    // ods/fods writes from the first row and column on; xlsx leaves empty rows out.
    bytes += markup.row * (ods ? e.r + 1 : Math.min(rows, cells));
    bytes += markup.position * rows * (e.c + 1);
    bytes += markup.merge * (ws['!merges']?.length ?? 0);
  }
  for (const z of odsStyles) bytes += writtenOdsStyleBytes(z);
  return bytes;
}

function assertOdsMergeWork(book: any, format: BinaryFormat): void {
  if (format === 'xlsx') return;
  let work = 0;
  for (const name of book.SheetNames as string[]) {
    const ws = book.Sheets[name];
    const merges = ws['!merges'] as unknown[] | undefined;
    if (!merges) continue;
    const { s, e } = (XLSX as any).utils.decode_range(ws['!ref']);
    work += (e.r - s.r + 1) * (e.c - s.c + 1) * merges.length;
  }
  if (work > MAX_ODS_MERGE_WORK) throw new ExportMergeWorkTooLargeError(work);
}

/** Call `work` while SheetJS's console diagnostics, which quote the workbook, are muted. */
export function withoutSheetJsDiagnostics<T>(work: () => T): T {
  const consoleError = console.error;
  console.error = () => {};
  try {
    return work();
  } finally {
    console.error = consoleError;
  }
}

/**
 * Enforce export size & merge bounds, strip number formats the ODS writer
 * would never finish, suppress its format console diagnostics, and serialize
 * `book` into `format`.
 */
function writeWorkbook(book: any, format: BinaryFormat, maxTextChars: number): Uint8Array {
  let chars = 0;
  // The writer keeps one pair of styles per distinct format for the whole book.
  const odsStyles = new Map<string, boolean>();
  for (const name of book.SheetNames as string[]) {
    for (const [ref, cell] of Object.entries(book.Sheets[name] as Record<string, any>)) {
      if (ref.startsWith('!')) continue;
      // Excel cannot store an overlong cached string. Clear the cache,
      // never shorten the formula, a literal value, or the source sheet.
      if (format === 'xlsx' && cell.f && typeof cell.v === 'string' && cell.v.length > 32_767) {
        cell.v = ''; // SheetJS omits the formula too when v is undefined.
      }
      chars += writtenCellChars(cell, format);
      if (format !== 'xlsx' && cell.z) {
        if (!odsStyles.has(cell.z)) {
          odsStyles.set(cell.z, odsWriterFinishes(cell.z));
          chars += writtenOdsStyleChars(cell.z);
        }
        if (!odsStyles.get(cell.z)) delete cell.z;
      }
      if (chars > maxTextChars) throw new WorkbookTooLargeError();
    }
  }
  assertOdsMergeWork(book, format);
  if (writtenXmlBytes(book, format) > MAX_WORKBOOK_XML_BYTES) throw new WorkbookTooLargeError();
  const out = withoutSheetJsDiagnostics(() =>
    (XLSX as any).write(book, {
      bookType: format,
      // 'array' is built from a JS array holding one entry for each archive byte.
      type: 'buffer',
      compression: true,
    }) as Uint8Array,
  );
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * Single-sheet high-fidelity exporter. Replaces the CSV-based pipeline.
 * Throws {@link WorkbookTooLargeError} or {@link ExportMergeWorkTooLargeError}.
 */
export function sheetViewToBinaryWorkbook(
  view: SocialCalcSheetView,
  format: BinaryFormat,
  sheetName: string = 'Sheet1',
): Uint8Array {
  const ws = sheetViewToWorksheet(view);
  const book = newExportWorkbook();
  (XLSX as any).utils.book_append_sheet(book, ws, sheetName);
  return writeWorkbook(book, format, view.maxTextChars ?? workbookTextLimit);
}

/** Multi-sheet high-fidelity exporter. Parallels `buildMultiSheetWorkbook`. */
export function buildMultiSheetWorkbookFromSheets(
  sheets: ReadonlyArray<{ readonly name: string; readonly subroom?: string; readonly view: SocialCalcSheetView }>,
  format: BinaryFormat,
  maxTextChars: number = workbookTextLimit,
): Uint8Array {
  const book = newExportWorkbook();
  const used: string[] = [];
  if (sheets.length === 0) {
    const blank = (XLSX as any).utils.aoa_to_sheet([['']]);
    (XLSX as any).utils.book_append_sheet(book, blank, 'Sheet1');
  }
  // Resolve forward references against the final sanitized, deduplicated names.
  // Only map sheets that passed the caller's read checks. Never edit a cached view.
  const local = new Map<string, string>();
  for (const s of sheets) {
    const name = sanitizeSheetName(s.name, used);
    used.push(name);
    if (s.subroom && !local.has(s.subroom)) local.set(s.subroom, `'${name.replaceAll("'", "''")}'!`);
  }
  let growth = 0;
  for (const [index, s] of sheets.entries()) {
    const ws = sheetViewToWorksheet(s.view);
    if (local.size) {
      for (const item of Object.values(ws)) {
        const cell = item as { f?: string };
        if (!cell.f) continue;
        // Match *whole* quoted tokens, including strings that merely contain
        // a reference. Doubled delimiters are part of a single token.
        cell.f = cell.f.replace(/'(?:[^']|'')*'!?|"(?:[^"]|"")*"!?/g, token => {
          if (!token.endsWith('!')) return token;
          const replacement = local.get(token.slice(1, -2));
          if (!replacement) return token;
          growth += Math.max(0, replacement.length - token.length);
          if (growth > maxTextChars) throw new WorkbookTooLargeError();
          return replacement;
        });
      }
    }
    (XLSX as any).utils.book_append_sheet(book, ws, used[index]);
  }
  return writeWorkbook(book, format, maxTextChars);
}

/**
 * Convert a CSV string (typically from `socialcalc.exportCSV()`) to a binary
 * workbook in the requested format. Returns a freshly-allocated Uint8Array.
 */
export function csvToBinaryWorkbook(
  csv: string,
  format: BinaryFormat,
  maxTextChars: number = workbookTextLimit,
): Uint8Array {
  const grid = parseCSV(csv);
  // SheetJS requires at least one row/cell to infer dimensions; an empty
  // export produces a minimal 1x1 blank sheet so the output is a valid file
  // readers won't reject. Matches the legacy behavior of `j` which emitted
  // an empty-but-valid Sheet1 for an empty room.
  const aoa: unknown[][] = grid.length === 0 ? [['']] : coerceNumericCells(grid);
  const sheet = (XLSX as any).utils.aoa_to_sheet(aoa);
  const book = newExportWorkbook();
  (XLSX as any).utils.book_append_sheet(book, sheet, 'Sheet1');
  return writeWorkbook(book, format, maxTextChars);
}

/**
 * SheetJS infers cell types from JS values — strings stay strings, numbers
 * stay numbers. SocialCalc's CSV output is all strings; to get "real" numeric
 * cells in the output .xlsx (so SUM etc still work in Excel) we coerce values
 * that parse cleanly as numbers.
 *
 * Coercion rules:
 *   - A value matching `/^-?\d+(\.\d+)?$/` becomes a JS number.
 *   - Everything else (including `""`) stays as a string.
 *
 * This matches the legacy `j` lib's behavior: it also looked at the text
 * intermediate and promoted decimal strings to numbers.
 */
function coerceNumericCells(grid: readonly (readonly string[])[]): unknown[][] {
  const out: unknown[][] = [];
  for (const row of grid) {
    const cells: unknown[] = [];
    for (const value of row) {
      if (value === '') {
        cells.push('');
      } else if (/^-?\d+(\.\d+)?$/.test(value)) {
        cells.push(Number(value));
      } else {
        cells.push(value);
      }
    }
    out.push(cells);
  }
  return out;
}

/** MIME type table for the binary formats. Re-exported for the route layer. */
export const BINARY_CONTENT_TYPES: Readonly<Record<BinaryFormat, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  // fods is the flat (single-XML) ODS variant; same MIME type legally.
  fods: 'application/vnd.oasis.opendocument.spreadsheet',
};

// ─── Multi-sheet helpers (Phase 8.1) ──────────────────────────────────────
//
// Multi-sheet rooms (prefix `=`) in legacy EtherCalc are a TOC sheet whose
// rows are `<url>,<title>` pairs pointing at sub-sheet rooms. The TOC is
// itself a SocialCalc save. For export we:
//   1. fetch the TOC's CSV + each sub-room's CSV save;
//   2. feed them into SheetJS as a multi-sheet workbook with one worksheet
//      per sub-sheet (the TOC itself is NOT exported — it's an internal
//      routing artifact);
//   3. serialize to xlsx/ods/fods bytes.
//
// For import we run the pipeline in reverse — split the workbook into one
// CSV per sheet, give each one to `csvToSave` in the caller (that lives in
// `@ethercalc/socialcalc-headless` and isn't a dependency of this pure
// lib), and PUT the saves into individual sub-room DOs.

/**
 * Sanitize a sheet name so SheetJS `book_append_sheet` accepts it.
 *
 * Rules (from SheetJS's `check_ws_name`):
 *   - must not exceed 31 characters;
 *   - must not contain any of `:`, `\`, `/`, `?`, `*`, `[`, `]`;
 *   - must be unique within the workbook.
 *
 * Strategy:
 *   - replace every forbidden character with `_`;
 *   - if the result is empty, fall back to `Sheet`;
 *   - truncate to 31 characters;
 *   - deduplicate by appending ` (n)` (legacy spreadsheet convention,
 *     same as Excel's own save-as dedupe) — truncating again if that
 *     suffix pushes the length past 31.
 *
 * The dedupe logic reserves room for the ` (n)` suffix by shortening the
 * base before appending. We only bump `n` up to the number of existing
 * sheets — guaranteed to terminate because each new candidate gets a
 * different suffix.
 */
export function sanitizeSheetName(
  raw: string,
  existing: readonly string[] = [],
): string {
  // SheetJS forbids: : \ / ? * [ ]
  const replaced = raw.replace(/[:\\/?*[\]]/g, '_');
  const base = replaced.length === 0 ? 'Sheet' : replaced;
  const truncated = cutText(base, 31);
  if (!existing.includes(truncated)) return truncated;

  // Dedupe: append " (n)". The suffix width (including the space + parens)
  // is 3 + log10(n); we conservatively keep the first 27 chars of the base
  // so we can fit " (n)" up through n=999 under the 31-char cap. The loop
  // must find a free candidate within `existing.length + 1` iterations
  // (pigeonhole); the while(true) avoids an unreachable loop-exit branch.
  let n = 2;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const suffix = ` (${n})`;
    const budget = 31 - suffix.length;
    const candidate = cutText(truncated, budget) + suffix;
    if (!existing.includes(candidate)) return candidate;
    n++;
  }
}

/**
 * Build a multi-sheet workbook from an array of `{name, csv}` entries.
 *
 * Sheet names are sanitized via `sanitizeSheetName` so SheetJS accepts them
 * without throwing (see FINDINGS for the drop list). Empty CSVs are coerced
 * to a `1x1` blank cell so every worksheet has at least one cell — this is
 * a legacy convention (an empty sheet in xlsx is technically valid but some
 * readers, notably older LibreOffice, reject it).
 */
export function buildMultiSheetWorkbook(
  sheets: ReadonlyArray<{ readonly name: string; readonly csv: string }>,
  format: BinaryFormat,
  maxTextChars: number = workbookTextLimit,
): Uint8Array {
  const book = newExportWorkbook();
  const used: string[] = [];
  // If the caller handed us zero sheets, produce a single blank Sheet1 so
  // the output is still a valid workbook (matches legacy `j` behavior for
  // empty TOC sheets — the route layer is expected to 404 on an empty
  // TOC; this is a defensive fallback).
  if (sheets.length === 0) {
    const blank = (XLSX as any).utils.aoa_to_sheet([['']]);
    (XLSX as any).utils.book_append_sheet(book, blank, 'Sheet1');
  }
  for (const sheet of sheets) {
    const grid = parseCSV(sheet.csv);
    const aoa: unknown[][] = grid.length === 0 ? [['']] : coerceNumericCells(grid);
    const ws = (XLSX as any).utils.aoa_to_sheet(aoa);
    const name = sanitizeSheetName(sheet.name, used);
    used.push(name);
    (XLSX as any).utils.book_append_sheet(book, ws, name);
  }
  return writeWorkbook(book, format, maxTextChars);
}

/**
 * Parse a workbook (any format SheetJS can read — xlsx/ods/fods) and return
 * one `{name, csv}` entry per sheet, in workbook order.
 *
 * CSV values are produced via `XLSX.utils.sheet_to_csv` with default FS/RS
 * (`,` and `\n`) so the result round-trips through `parseCSV`.
 */
export function parseMultiSheetWorkbook(
  bytes: Uint8Array,
  readFn: (data: any, opts: any) => any = (XLSX as any).read,
): Array<{ name: string; csv: string }> {
  const wb = readFn(bytes, { type: 'array' });
  // Defensive fallback: SheetJS always produces an Array for SheetNames,
  // but a hand-forged workbook might not. The `: []` branch is covered
  // by the tests.
  const names: string[] = Array.isArray(wb.SheetNames) ? wb.SheetNames : [];
  const out: Array<{ name: string; csv: string }> = [];
  for (const name of names) {
    const sheet = wb.Sheets[name];
    // Same defensive guard: a SheetName without a matching Sheets entry
    // would throw on `sheet_to_csv`.
    if (!sheet) continue;
    const csv: string = (XLSX as any).utils.sheet_to_csv(sheet, {
      FS: ',',
      RS: '\n',
    });
    out.push({ name, csv });
  }
  return out;
}
