// not Bend: workbook and save I/O, bounds enforced through generated kernels.
import { rewriteSave } from './save-references.ts';
import { allocateSheetTitles, cutText } from './sheet-title.ts';
import bounds, { type FormulaState } from './import-bounds/kernel.mjs';
import { MAX_MULTI_SHEETS, MAX_MULTI_SHEET_TITLE_LENGTH } from '@ethercalc/shared';
import { newSocialCalcNamespace, withSharedRecalcBudget } from '@ethercalc/socialcalc-headless';
import * as XLSX from '@e965/xlsx';
import { core, type TextStep } from './sheet-core.ts';
import { csvToSocialCalc, tsvToSocialCalc } from './csv.ts';
import { MAX_SHEET_CELLS, MAX_SOCIALCALC_COL, MAX_SOCIALCALC_ROW } from './command-limits.ts';
import { utf8Bytes } from './snapshot-storage.ts';
import {
  countWorksheetCells,
  countWorksheetMergedCells,
  countWorksheetText,
  dropSheetReferences,
  enforceImportArchiveLimit,
  enforceSocialCalcColumnLimit,
  ImportArchiveTooLargeError,
  ImportDimensionsTooLargeError,
  ImportTooLargeError,
  MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
  MAX_IMPORT_CELLS,
  newFormulaTextBudget,
  readBoundedWorkbook,
  sheetReferences,
  textRowsToSave,
  worksheetToSave,
} from './xlsx-import.ts';
const TOC_HEADER: readonly string[] = ['#url', '#title'];
export const MAX_WORKBOOK_GRID_POSITIONS = 2_000_000;
const WORKBOOK_RECALC_MULTIPLIER = 4;

/** Binary multi-sheet workbook formats (PUT replace + POST append). */
export const WORKBOOK_IMPORT_FORMATS = ['xlsx', 'ods', 'fods'] as const;
/** Single-sheet text formats accepted only on the guarded POST append door. */
export const TEXT_IMPORT_FORMATS = ['csv', 'tsv', 'txt', 'socialcalc'] as const;
/** Every format the multi-sheet append route accepts. */
export const APPEND_IMPORT_FORMATS = [
  ...WORKBOOK_IMPORT_FORMATS,
  ...TEXT_IMPORT_FORMATS,
] as const;

export type WorkbookImportFormat = (typeof WORKBOOK_IMPORT_FORMATS)[number];
export type TextImportFormat = (typeof TEXT_IMPORT_FORMATS)[number];
export type AppendImportFormat = (typeof APPEND_IMPORT_FORMATS)[number];

export class ImportTooManySheetsError extends Error {
  readonly sheetCount: number;

  constructor(sheetCount: number) {
    super(`workbook exceeds ${MAX_MULTI_SHEETS} sheets (${sheetCount})`);
    this.name = 'ImportTooManySheetsError';
    this.sheetCount = sheetCount;
  }
}

export class ImportUnsupportedFormatError extends Error {
  constructor(format: string) {
    super(`unsupported multi-sheet import format: ${format}`);
    this.name = 'ImportUnsupportedFormatError';
  }
}

export interface MultiSheetImport {
  readonly tocSave: string;
  readonly subSheets: ReadonlyArray<{ readonly subroom: string; readonly save: string }>;
}

export interface MultiSheetAppendSheet {
  readonly subroom: string;
  readonly save: string;
  readonly link: string;
  readonly title: string;
}

export interface MultiSheetAppendImport {
  readonly subSheets: readonly MultiSheetAppendSheet[];
}

export interface BuildMultiSheetAppendImportOptions {
  readonly format?: string | undefined;
  /** Preferred sheet title for single-sheet text imports (usually the filename stem). */
  readonly titleHint?: string | undefined;
  readonly readFn?: typeof XLSX.read | undefined;
}

export function getMaxSubsheetIndex(links: readonly string[], room: string): number {
  const prefix = `/${room}.`;
  let max = 0;
  for (const link of links) {
    if (!link.startsWith(prefix)) continue;
    const suffix = link.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    const value = Number(suffix);
    // Stryker disable next-line EqualityOperator : `value >= max` only reassigns
    // the same number when equal, so the stored max is observationally identical.
    if (value > max) max = value;
  }
  return max;
}

/** Whether a UTF-16 code unit can be part of an unquoted sheet name. */
function isBareSheetNameCode(code: number): boolean {
  return (
    code > 0x7f || // any non-ASCII character
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x5f || // _
    code === 0x2e // .
  );
}

/**
 * Where the sheet name written before the `!` at `bang` starts, or -1 when
 * there is none. `'…'!` holds a quoted name, in which `''` is one apostrophe;
 * otherwise the name is the run of name characters that ends at the `!`.
 */
function sheetReferenceStart(body: string, bang: number): number {
  let at = bang - 1;
  if (body[at] !== "'") {
    while (isBareSheetNameCode(body.charCodeAt(at))) at--;
    if (at + 1 < bang) return at + 1;
  } else {
    for (at--; at >= 0; at -= 2) {
      at = body.lastIndexOf("'", at);
      if (at === -1 || body[at - 1] !== "'") return at;
    }
  }
  return -1;
}

/**
 * Looks a key up the way a `Map` built from `entries` would, but by binary
 * search. V8 interns every string a `Map` or `Set` is asked for, in a single
 * table per isolate, and an uploader can pick names that collide in it.
 * Comparing two strings interns neither of them.
 */
function lookupByComparison<T>(
  entries: Array<readonly [string, T]>,
): (key: string) => T | undefined {
  // A stable sort keeps equal keys in order, so the last one wins as in a `Map`.
  entries.sort(([a], [b]) => Number(a > b) - Number(a < b));
  return (key) => {
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (entries[mid]![0] <= key) low = mid + 1;
      else high = mid;
    }
    return low > 0 && entries[low - 1]![0] === key ? entries[low - 1]![1] : undefined;
  };
}

// Classify once through the kernel. Beyond ':' all characters are ordinary.
const formulaChars = Array.from({ length: 0x3b }, (_, code) => bounds.formula_char(code));
const specialChars = formulaChars.flatMap((ch, code) =>
  ch.$ === 'FcOther' ? [] : [String.fromCharCode(code)],
).join('');

function sheetReferenceRewriter(
  sheetNames: readonly string[],
  room: string,
  firstIndex: number,
  priorGrowth: number,
  byteLimit: number,
  inSave = false,
): (body: string, serialize?: (text: string) => string) => string {
  if (sheetNames.length === 0) return (body) => body;
  const targetOf = lookupByComparison(
    sheetNames.map((name, offset) => [name, `'${room}.${firstIndex + offset}'!`]),
  );
  let growth = priorGrowth;
  return (body, serialize = (text) => text) => {
    const pieces: string[] = [];
    let copied = body.length;
    // Keep main's reverse growth accounting. In a save, reset quote state
    // at field boundaries; in workbook formulas even colons can be literal.
    const operators = new Uint8Array(body.length);
    let state: FormulaState = { $: 'FsCode' };
    const special = new RegExp(`[${specialChars}]`, 'g');
    while (special.test(body)) {
      const at = special.lastIndex - 1;
      const ch = formulaChars[body.charCodeAt(at)]!;
      const same = body[at] === body[at + 1];
      const action = bounds.formula_action(state, ch, same, body[at + 1] === '!');
      if (action.$ === 'FaSkipEscaped') special.lastIndex++;
      if (bounds.is_rewrite(action)) {
        operators[action.$ === 'FaRewriteQuoted' ? at + 1 : at] = 1;
      }
      state = bounds.formula_next_state(state, ch, same, inSave);
    }
    let bang = body.lastIndexOf('!');
    while (bang > 0) {
      if (!operators[bang]) {
        bang = body.lastIndexOf('!', bang - 1);
        continue;
      }
      const start = sheetReferenceStart(body, bang);
      const target =
        start === -1
          ? undefined
          : targetOf(
              body[start] === "'"
                ? body.slice(start + 1, bang - 1).replace(/''/g, "'")
                : body.slice(start, bang),
            );
      if (target === undefined) {
        bang = body.lastIndexOf('!', bang - 1);
        continue;
      }
      growth += utf8Bytes(serialize(target)) - utf8Bytes(serialize(body.slice(start, bang + 1)));
      if (growth > byteLimit) {
        throw new ImportArchiveTooLargeError(utf8Bytes(body) + growth, byteLimit);
      }
      pieces.push(body.slice(bang + 1, copied), target);
      copied = start;
      bang = body.lastIndexOf('!', start - 1);
    }
    pieces.push(body.slice(0, copied));
    return pieces.reverse().join('');
  };
}

/**
 * Replace `<sheet>!` references with the quoted child room name in linear time.
 */
export function rewriteSheetReferences(
  body: string,
  sheetNames: readonly string[],
  room: string,
  firstIndex: number,
  priorGrowth = 0,
  byteLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): string {
  // The exported helper also accepts standalone formula fragments. Uploads
  // always go through rewriteSave, including saves with no formula records.
  const save = /^(?:cell|name|condfmt|version|sheet|chart|pivot|autofilter|autofiltercol|table):/m.test(body);
  const rewrite = sheetReferenceRewriter(sheetNames, room, firstIndex, priorGrowth, byteLimit, !save);
  return save ? rewriteSave(body, rewrite) : rewrite(body);
}

function workbookSheetsToSaves(
  wb: XLSX.WorkBook,
  sheetNames: readonly string[],
  room: string,
  firstIndex: number,
  byteLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): string[] {
  const isChildRoom = lookupByComparison(
    sheetNames.map((_, offset) => [`${room}.${firstIndex + offset}`, true]),
  );
  const toChildRooms = sheetReferenceRewriter(sheetNames, room, firstIndex, 0, byteLimit);
  const importSheetRef = (formula: string): string | null => {
    const rewritten = toChildRooms(formula);
    const inside = sheetReferences(rewritten).every(
      (name) => name !== null && isChildRoom(name),
    );
    return inside ? rewritten : null;
  };
  const sc = newSocialCalcNamespace();
  const chargeFormulaText = newFormulaTextBudget();
  let totalSaveBytes = 0;
  return withSharedRecalcBudget(
    sc,
    () =>
      sheetNames.map((name) => {
        const save = worksheetToSave(wb.Sheets[name]!, importSheetRef, sc, chargeFormulaText, byteLimit);
        totalSaveBytes += utf8Bytes(save);
        if (totalSaveBytes > byteLimit) {
          throw new ImportArchiveTooLargeError(totalSaveBytes, byteLimit);
        }
        return save;
      }),
    WORKBOOK_RECALC_MULTIPLIER,
  );
}

function enforceWorkbookSheetBudgets(
  wb: XLSX.WorkBook,
  names: readonly string[],
  textLimit: number,
): void {
  const totals = { cells: 0, merged: 0, text: 0, grid: 0 };
  // Several names may point at the same sheet. Measure that object once,
  // but count each appearance so refusal order and totals stay workbook-wide.
  const measured = new Map<XLSX.WorkSheet, typeof totals>();
  for (const name of names) {
    const ws = wb.Sheets[name]!;
    let cost = measured.get(ws);
    if (!cost) {
      cost = {
        grid: enforceSocialCalcColumnLimit(ws),
        cells: countWorksheetCells(ws),
        merged: countWorksheetMergedCells(ws),
        text: totals.text <= textLimit ? countWorksheetText(ws, textLimit - totals.text) : 0,
      };
      measured.set(ws, cost);
    }
    totals.grid += cost.grid;
    totals.cells += cost.cells;
    totals.merged += cost.merged;
    if (totals.text <= textLimit) totals.text += cost.text;
  }
  const caps = { cells: MAX_IMPORT_CELLS, text: textLimit, grid: MAX_WORKBOOK_GRID_POSITIONS };
  switch (core.workbookRefusal(totals, caps)) {
    case 1: throw new ImportTooLargeError(totals.cells);
    case 2: throw new ImportTooLargeError(totals.merged);
    case 3: throw new ImportArchiveTooLargeError(totals.text, textLimit);
    case 4: throw new ImportDimensionsTooLargeError(totals.grid, 1);
  }
}

function isTextImportFormat(format: string): format is TextImportFormat {
  return (TEXT_IMPORT_FORMATS as readonly string[]).includes(format);
}

function isWorkbookImportFormat(format: string): format is WorkbookImportFormat {
  return (WORKBOOK_IMPORT_FORMATS as readonly string[]).includes(format);
}

function enforceImportUploadBytes(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES) {
    throw new ImportArchiveTooLargeError(bytes.byteLength);
  }
}

export interface TextImportLimits {
  readonly maxFieldBytes: number;
  readonly maxRows: number;
  readonly maxCols: number;
  readonly maxCells: number;
}

export const DEFAULT_TEXT_IMPORT_LIMITS: TextImportLimits = {
  maxFieldBytes: 1024 * 1024,
  maxRows: MAX_SOCIALCALC_ROW,
  maxCols: MAX_SOCIALCALC_COL,
  maxCells: MAX_SHEET_CELLS,
};

export function enforceTextImportLimits(
  bytes: Uint8Array,
  format: 'csv' | 'tsv' | 'txt',
  limits: TextImportLimits = DEFAULT_TEXT_IMPORT_LIMITS,
): void {
  // Latin-1 maps each byte 1:1 to a code unit so regex offsets stay byte counts,
  // avoiding a per-byte JS loop over megabyte fields.
  const text = new TextDecoder('latin1').decode(bytes);
  const special = format === 'tsv' ? /["\t\r\n]/g : /[",\r\n]/g;
  const steps = core.textSteps();
  let rows = 0;
  let columns = 1;
  let widest = 0;
  let fieldBytes = 0;
  let quoted = false;
  let pos = text.startsWith("\xEF\xBB\xBF") ? 3 : 0;
  const setFieldBytes = (size: number): void => {
    fieldBytes = size;
    if (fieldBytes > limits.maxFieldBytes) {
      throw new ImportArchiveTooLargeError(fieldBytes, limits.maxFieldBytes);
    }
  };
  const checkRow = (): void => {
    rows++;
    widest = Math.max(widest, columns);
    if (!core.gridFits(rows, widest, limits.maxRows, limits.maxCols, limits.maxCells)) {
      throw new ImportDimensionsTooLargeError(rows, widest);
    }
  };
  // Each alternative consumes one code unit. The global regex gives us its
  // end offset without allocating a match array for every separator.
  while (special.test(text)) {
    const at = special.lastIndex - 1;
    setFieldBytes(fieldBytes + at - pos);
    if (format === 'tsv' && !quoted && fieldBytes > 0 && text[at] === '"') {
      setFieldBytes(fieldBytes + 1);
      pos = special.lastIndex;
      continue;
    }
    // One scalar call per delimiter, not per byte. The kernel's steps decide
    // what it does to the quotes, column, field budget and scan position.
    const step: TextStep | undefined = steps[core.delimiter(quoted, text, at)];
    if (!step) throw new RangeError('Invalid sheet kernel delimiter event');
    if (!step.columns.carries) checkRow(); // LF, bare CR or CRLF
    setFieldBytes((step.field.carries ? fieldBytes : 0) + (step.field.grows ? 1 : 0));
    columns = (step.columns.carries ? columns : 0) + (step.columns.grows ? 1 : 0);
    quoted = quoted ? step.fromQuoted : step.fromUnquoted;
    pos = special.lastIndex;
    // Skip the second byte of an escaped quote or CRLF. Moving the regex only
    // then matters: writing lastIndex for every delimiter doubles the scan.
    if (step.consumed === 2) special.lastIndex = ++pos;
  }
  setFieldBytes(fieldBytes + text.length - pos);
  // A line ending inside an unterminated quote is field content, not the end
  // of the final record, so that record still has to be counted.
  if (core.finalRow(bytes, quoted)) {
    checkRow();
  }
}

/**
 * Copy out the leading {@link MAX_MULTI_SHEET_TITLE_LENGTH} code units of a
 * title. A bare `slice` is a view in V8 and pins the whole text it came from.
 */
function clampTitle(title: string): string {
  return [...cutText(title, MAX_MULTI_SHEET_TITLE_LENGTH)].join('');
}

export function buildMultiSheetImport(
  bytes: Uint8Array,
  room: string,
  readFn: typeof XLSX.read = XLSX.read,
  firstIndex = 1,
  textLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): MultiSheetImport {
  if (!Number.isSafeInteger(firstIndex) || firstIndex < 1) {
    throw new RangeError('firstIndex must be a positive safe integer');
  }
  enforceImportArchiveLimit(bytes);
  const wb = readBoundedWorkbook(bytes, readFn, { type: 'array', cellFormula: true });
  const names: string[] = Array.isArray(wb.SheetNames) ? wb.SheetNames : [];
  if (names.length > MAX_MULTI_SHEETS) {
    throw new ImportTooManySheetsError(names.length);
  }
  if (!Number.isSafeInteger(firstIndex + (names.length - 1))) {
    throw new RangeError('child room namespace exhausted');
  }

  const present = names.filter((name) => Boolean(wb.Sheets[name]));
  enforceWorkbookSheetBudgets(wb, present, textLimit);

  const saves = workbookSheetsToSaves(wb, present, room, firstIndex);
  const subSheets: Array<{ subroom: string; save: string }> = [];
  const tocRows: string[][] = [[...TOC_HEADER]];
  present.forEach((name, offset) => {
    const subroom = `${room}.${firstIndex + offset}`;
    subSheets.push({ subroom, save: saves[offset]! });
    tocRows.push([`/${subroom}`, clampTitle(name)]);
  });

  return { tocSave: textRowsToSave(tocRows), subSheets };
}

/**
 * The two fields `POST /_/=:room/sheet` reads from its JSON body, or `null`
 * when they are missing or malformed; invalid JSON throws. Synchronous on
 * purpose: the parsed body is attacker-shaped and can take 25 times its size
 * in memory, so only these strings may outlive the call. A caller that parsed
 * inline would keep the whole tree reachable across its `await`s.
 */
export function parseAddSheetRequest(
  text: string,
): { readonly title: string; readonly requestId: string } | null {
  const raw: unknown = JSON.parse(text);
  if (
    raw === null ||
    typeof raw !== 'object' ||
    !('title' in raw) ||
    typeof raw.title !== 'string' ||
    !('requestId' in raw) ||
    typeof raw.requestId !== 'string' ||
    raw.requestId.length === 0 ||
    raw.requestId.length > 128 ||
    !/^[A-Za-z0-9_-]+$/.test(raw.requestId)
  ) {
    return null;
  }
  return { title: clampTitle(raw.title), requestId: raw.requestId };
}

/**
 * Parse an append upload into title preferences + save materializers without
 * consulting the live TOC. The parent RoomDO allocates concrete subroom indices
 * atomically; callers then materialize saves with the returned firstIndex.
 */
export interface AppendImportPlan {
  readonly count: number;
  /** Preferred display titles before live TOC uniqueness is applied. */
  readonly preferredTitles: readonly string[];
  materializeSaves(room: string, firstIndex: number, isPrivate?: boolean): readonly string[];
}

function readAppendWorkbook(
  readable: Uint8Array,
  readFn: typeof XLSX.read,
  textLimit: number,
): { readonly wb: XLSX.WorkBook; readonly present: readonly string[] } {
  const wb = readBoundedWorkbook(readable, readFn, { type: 'array', cellFormula: true });
  const names: string[] = Array.isArray(wb.SheetNames) ? wb.SheetNames : [];
  const present = names.filter((name) => Boolean(wb.Sheets[name]));
  if (present.length > MAX_MULTI_SHEETS) {
    throw new ImportTooManySheetsError(present.length);
  }

  enforceWorkbookSheetBudgets(wb, present, textLimit);
  return { wb, present };
}

export function prepareAppendImportPlan(
  bytes: Uint8Array,
  format: string,
  titleHint?: string,
  readFn: typeof XLSX.read = XLSX.read,
  textLimit = MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES,
): AppendImportPlan {
  const fmt = format.toLowerCase();

  if (isTextImportFormat(fmt)) {
    enforceImportUploadBytes(bytes);
    if (fmt !== 'socialcalc') enforceTextImportLimits(bytes, fmt);
    const preferred =
      (titleHint && titleHint.trim()) ||
      (fmt === 'socialcalc' ? 'SocialCalc' : fmt.toUpperCase());
    const referenceNames = [preferred];
    return {
      count: 1,
      preferredTitles: [preferred],
      materializeSaves(room: string, firstIndex: number, isPrivate = false): readonly string[] {
        if (fmt === 'socialcalc') {
          const body = new TextDecoder('utf-8').decode(bytes);
          const save = rewriteSave(body, sheetReferenceRewriter(referenceNames, room, firstIndex, 0, textLimit));
          return [isPrivate ? dropSheetReferences(save, `${room}.${firstIndex}`) : save];
        }
        const text = new TextDecoder('utf-8').decode(bytes);
        return [fmt === 'tsv' ? tsvToSocialCalc(text, isPrivate) : csvToSocialCalc(text, isPrivate)];
      },
    };
  }

  if (!isWorkbookImportFormat(fmt)) {
    throw new ImportUnsupportedFormatError(fmt);
  }

  enforceImportArchiveLimit(bytes);
  // Callers hold the plan across their `await`s, so it must not reach the
  // parsed workbook, whose sheet names and other metadata are uncapped. Keep
  // only the upload and the short titles, and parse again for the saves.
  const preferredTitles = readAppendWorkbook(bytes, readFn, textLimit).present.map(clampTitle);

  return {
    count: preferredTitles.length,
    preferredTitles,
    materializeSaves(room: string, firstIndex: number): readonly string[] {
      const { wb, present } = readAppendWorkbook(bytes, readFn, textLimit);
      return workbookSheetsToSaves(wb, present, room, firstIndex, textLimit);
    },
  };
}

export function buildMultiSheetAppendImport(
  bytes: Uint8Array,
  room: string,
  existingLinks: readonly string[],
  existingTitles: readonly string[],
  options: BuildMultiSheetAppendImportOptions | typeof XLSX.read = {},
): MultiSheetAppendImport {
  // Back-compat: older tests pass `readFn` as the 5th positional argument.
  const opts: BuildMultiSheetAppendImportOptions =
    typeof options === 'function' ? { readFn: options } : options;
  // Stryker disable next-line MethodExpression : prepareAppendImportPlan lowercases
  // `format` again before any includes() check, so toUpperCase() here is a no-op.
  const format = (opts.format ?? 'xlsx').toLowerCase();
  const readFn = opts.readFn ?? XLSX.read;

  const plan = prepareAppendImportPlan(bytes, format, opts.titleHint, readFn);
  if (existingLinks.length + plan.count > MAX_MULTI_SHEETS) {
    throw new ImportTooManySheetsError(existingLinks.length + plan.count);
  }

  const startMax = getMaxSubsheetIndex(existingLinks, room);
  const firstIndex = startMax + 1;
  const saves = plan.materializeSaves(room, firstIndex);
  const titles = allocateSheetTitles(plan.preferredTitles, firstIndex, existingTitles);
  return {
    subSheets: titles.map((title, offset) => {
      const subroom = `${room}.${firstIndex + offset}`;
      return { subroom, save: saves[offset]!, link: `/${subroom}`, title };
    }),
  };
}
