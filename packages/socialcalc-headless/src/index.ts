import { HtmlSizeError, ShimNode, escapedLength, withHtmlLimit } from './dom-shim';
import { createSocialCalcFactory } from './socialcalc.bundled';
import {
  installFormulaLimits,
  FormatLimitError,
  CommandWorkLimitError,
  withSharedRecalcBudget,
  LIMIT_ERROR_RESULT_CHARS,
  limitError,
  textLength,
} from './formula-limits';

export { HtmlSizeError } from './dom-shim';
export { withSharedRecalcBudget } from './formula-limits';

/** Rebuilds one formula with its cell references offset, adjusted or replaced. */
type FormulaRewriter = (formula: string, ...args: unknown[]) => string;

type FormulaToken = { text: string; type: number; opcode: unknown };

type SocialCalcNamespace = Record<string, unknown> & {
  SpreadsheetControl: new (idPrefix?: string) => SpreadsheetControl;
  Sheet: new () => Sheet;
  ConvertSaveToOtherFormat: (savestr: string, format: string, dorecalc?: boolean) => string;
  ConvertOtherFormatToSave: (inputstr: string, inputformat: string) => string;
  Parse: new (cmdstr: string) => {
    EOF: () => boolean;
    NextLine: () => void;
  };
  ExecuteSheetCommand: (sheet: unknown, cmd: unknown, saveundo: boolean) => string | undefined;
  ScheduleSheetCommands: (sheet: unknown, cmdstr: string, saveundo: boolean) => void;
  RecalcSheet: (sheet: unknown) => void;
  OffsetFormulaCoords: FormulaRewriter;
  AdjustFormulaCoords: FormulaRewriter;
  ReplaceFormulaCoords: FormulaRewriter;
  DetermineValueType: (rawvalue: string) => { type: string };
  Clipboard: { clipboard: string; parsedText?: string | null; parsedSheet?: unknown };
  CreateSheetSave: (sheet: Sheet, range?: string, canonicalize?: boolean) => string;
  CellToString: (sheet: Sheet, cell: unknown) => string;
  crToCoord: (column: number, row: number) => string;
  ChargeSortKey?: (sheet: Sheet, value: unknown) => void;
  ChargeBatchSort?: (key: unknown) => void;
  ReindexStyles: (sheet: Sheet) => void;
  GetStyleNum: (sheet: Sheet, atype: StyleType, style: string, keepEmpty?: boolean) => number;
  SafeCellStyle: (style: string) => string;
  CalculateCellSkipData: (context: { skipwork: number }) => void;
  FormatValueForDisplay: (sheet: Sheet, value: unknown, ...args: unknown[]) => unknown;
  FormatNumber: { parse_format_string: (definitions: unknown, format: string) => void };
  ChargeDisplayText?: (text: string) => void;
  special_chars: (text: string) => string;
  encodeForSave: (value: unknown) => unknown;
  decodeFromSave: (value: unknown) => unknown;
  FormatCellForExport: (sheet: Sheet, cell: unknown, coord: string) => string;
  coordToCr: (coord: string) => { row: number; col: number };
  /** Which style table the number in each cell property indexes. */
  CellPropertiesTable: Record<string, StyleKind>;
  /** Sheet-default attributes and, at the same index, their style table. */
  sheetfieldsxlat: string[];
  sheetfieldsxlatxlt: StyleKind[];
  Formula?: {
    AddSheetToCache: (name: string, str: string, live?: boolean) => unknown;
  };
  document: { createElement: (tag: string) => ShimNode };
};

interface SpreadsheetControl {
  sheet: Sheet;
  context: { sheetobj: Sheet; rowpanes: unknown; colpanes: unknown };
  CreateSheetSave(): string;
  CreateSpreadsheetSave(): string;
  CreateSheetHTML(): string;
  DecodeSpreadsheetSave(snapshot: string): { sheet?: { start: number; end: number } } | null;
  ParseSheetSave(str: string): void;
  ExecuteCommand(cmdstr: string, saveundo?: boolean): void;
}

const STYLE_TYPES = ['borderstyle', 'cellformat', 'color', 'font', 'layout', 'valueformat'] as const;
type StyleType = (typeof STYLE_TYPES)[number];

/** For each style type, the table cells index into and the map from style text back to index. */
type StyleIndex = Pick<Map<string, number>, 'clear' | 'get'> & { set(key: string, slot: number): void };
type StyleTables = Record<`${StyleType}s`, string[]> &
  Record<`${StyleType}hash`, StyleIndex>;

interface Sheet extends StyleTables {
  cells: Record<string, unknown>;
  names: Record<string, { definition?: string } | undefined>;
  attribs: { needsrecalc?: string; lastrow: number; lastcol: number } & Record<string, unknown>;
  rowattribs: Record<'height' | 'hide', Record<string, unknown>>;
  colattribs: Record<'width' | 'hide', Record<string, unknown>>;
  recalconce?: boolean;
  ioParameterList: Record<string, object>;
  xlt?: { maxrow: number; maxcol: number } & Record<`${StyleType}sUsed`, Record<number, 1>>;
  sci: { sheetobj: Sheet };
  statuscallback?: StatusCallback;
  statuscallbackparams?: unknown;
  ResetSheet(): void;
  ParseSheetSave(str: string): void;
  GetAssuredCell(coord: string): { datavalue: unknown; errors?: string };
  CanonicalizeSheet(full?: boolean): void;
  GetStyleNum(kind: StyleKind, style: string): number;
  ScheduleSheetCommands(cmdstr: string, saveundo: boolean, isRemote?: boolean): void;
}

/**
 * Structural view of a SocialCalc sheet sufficient to build a high-fidelity
 * xlsx/ods export (formulas, number formats, merges, comments). Keep this
 * shape stable — `packages/worker/src/lib/xlsx-build.ts` depends on it.
 */
export interface SheetData {
  cells: Record<string, unknown>;
  valueformats: readonly string[];
  cellformats: readonly string[];
  attribs: Record<string, unknown>;
}

const STYLE_KINDS = ['borderstyle', 'cellformat', 'color', 'font', 'layout', 'valueformat'] as const;
type StyleKind = (typeof STYLE_KINDS)[number];
type RestoredStyleTables = Record<`${StyleKind}s`, Array<string | undefined>> &
  Record<`${StyleKind}hash`, StyleIndex>;

/** The parts of a live sheet that reloading its own save would not bring back. */
interface UnsavedState {
  rowpanes: unknown;
  colpanes: unknown;
  lastrow: number;
  lastcol: number;
  recalconce: boolean;
  /** The live style tables, in `STYLE_KINDS` order, numbered as clients know them. */
  styles: Array<Array<string | null | undefined>>;
  /** Form-widget parameters by cell; they exist only once a recalc has run. */
  widgets: Record<string, object>;
  /** Save-format `cell:` lines for the cells the save does not reach. */
  cells: string;
}

type StatusCallback = (data: unknown, status: string, arg: unknown, params: unknown) => void;

/**
 * Formula text one sheet may hold: a 20-character formula in every cell of
 * the worker's largest new sheet (`MAX_SHEET_CELLS`).
 *
 * `paste`, the fills, the moves and `sort` rebuild a formula for every cell
 * they write, row and column edits rebuild every formula of the sheet, a
 * ranged `set` stores one in every cell of its range, and the recalc that
 * follows parses each copy and keeps its tokens on the cell. The text a
 * constant or an overwritten formula leaves in `cell.formula` counts too:
 * those verbs copy it, and the save and `/cells` write it once per cell.
 */
export const MAX_SHEET_FORMULA_CHARS = 4 * 1024 * 1024;

/** Formula text held by `cells`, in the unit `MAX_SHEET_FORMULA_CHARS` caps. */
export function countFormulaChars(cells: Record<string, unknown>): number {
  let chars = 0;
  for (const coord in cells) {
    const cell = cells[coord] as { datatype?: string; formula?: string };
    chars += cell.formula?.length ?? 0;
  }
  return chars;
}

const FORMULA_REWRITERS = [
  'OffsetFormulaCoords',
  'AdjustFormulaCoords',
  'ReplaceFormulaCoords',
] as const;

/**
 * Cell text one command batch may serialize. `fillright`/`filldown`/`paste`
 * hand every target cell a reference to one value string, and the recalculation
 * budget that trims computed text only runs after the last command. Until then
 * a `sort`, `copy` or `cut` turns each reference into its own string, and a
 * `sort` also folds and compares every key it reads from outside its range.
 */
const MAX_BATCH_SERIALIZED_CHARS = 64 * 1024 * 1024;
/**
 * Sort key text one command batch may read. Each row's key counts, even when
 * rows share a single string, because a `sort` reads it on every comparison.
 * A `sort` takes up to four keys, so with this size one whose key columns are
 * all inside its range runs into the serialization limit above before this one.
 */
const MAX_BATCH_SORT_KEY_CHARS = 4 * MAX_BATCH_SERIALIZED_CHARS;
/**
 * How much of that budget a sheet with cross-sheet formulas may use for their
 * results. Such results carry text written in other sheets, and that text must
 * not get this sheet's batch refused: once the share is spent, further long
 * results are serialized as the limit error, for the recalculation to redo.
 */
const MAX_BATCH_LINKED_RESULT_CHARS = 8 * 1024 * 1024;
/** Largest clipboard kept once its batch is over. */
const MAX_RETAINED_CLIPBOARD_CHARS = 1024 * 1024;
/**
 * Style text a batch may put into the style tables on top of its own length.
 * A style that went through `copy` can come back from `paste` as another
 * string, so a short command line is enough to store a long style once more.
 */
const MAX_BATCH_ADDED_STYLE_CHARS = 4 * 1024 * 1024;
/**
 * Text of styles no longer referred to that a sheet may hold from one batch
 * to the next. They are absent from the save, hence from every limit taken
 * on it, yet the undo of a connected client can still name their indexes.
 */
const MAX_UNUSED_STYLE_CHARS = 512 * 1024;
/** Indexes a single style table may give out; a dropped style's index is never given out again. */
const MAX_STYLE_TABLE_LENGTH = 1024 * 1024;
/** Charge for a style table entry on top of its text. */
const STYLE_ENTRY_OVERHEAD = 32;
/** Most display text a sheet's cells may go on caching after an HTML export. */
const MAX_RETAINED_DISPLAY_CHARS = 1024 * 1024;
/**
 * Display characters one character of a number format counts as within its
 * cell: the format is parsed into records of its own, and a single character
 * of it can stand for a whole run of output.
 */
const DISPLAY_CHARS_PER_FORMAT_CHAR = 64;
const BATCH_LIMIT_ERROR = 'Command batch exceeds text limits';

/**
 * Command lines of one batch allowed to fail with a `TypeError`. To word its
 * message V8 parses the function that threw once more, and for the whole of
 * `ExecuteSheetCommand` that is about 1 ms a line; the strings and `Error`s
 * SocialCalc throws deliberately take microseconds and are not counted.
 */
const MAX_BATCH_TYPE_ERRORS = 100;

/**
 * Merged cells one command batch may expand: as many as the whole-sheet work
 * the worker admits per batch (`MAX_COMMAND_SHEET_WORK`). Each row or column
 * edit expands every stored `colspan`/`rowspan` again, and a span can cover
 * far more cells than the declared area the worker charges for.
 */
const MAX_BATCH_SPAN_CELLS = 2_000_000;

/**
 * Keys of the row and column settings that reach a save. The engine writes
 * rows `1`.. and columns `A`..`ZZ` only, so any other key (row `0`, column
 * `a`) stays in memory and costs the save nothing.
 */
const SAVED_ROW_OR_COLUMN = /^(?:[1-9]\d*|[A-Z]{1,2})$/;
/**
 * How many characters number formats may put on top of the stored values in
 * one `exportGrid()`. A sheet stores a format once and shows it in every cell
 * that points at it, and each `@` or `General` in it writes the value again,
 * so what a sheet displays has no relation to what it stores. Each cell gets
 * its first `FREE_FORMATTED_CHARS` for nothing, which covers dates and
 * currencies.
 */
const MAX_EXPORT_FORMATTED_CHARS = 32 * 1024 * 1024;
const FREE_FORMATTED_CHARS = 32;
/**
 * Longest number format `exportGrid()` is willing to apply (Excel stops at
 * 255 characters). Every token of a format takes heap while it is parsed,
 * which is before any text exists that could be counted.
 */
const MAX_EXPORT_FORMAT_CHARS = 4096;

/** What a caught SocialCalc error contributes to the log. */
const MAX_LOGGED_ERROR_LENGTH = 500;

export class FormulaTextLimitError extends Error {}
class BatchTextLimitError extends Error {}
class SpanLimitError extends Error {}
class SaveTextLimitError extends Error {}

/** A text export was given up because it would grow far beyond its sheet. */
export class ExportSizeError extends Error {
  constructor() {
    super('Export exceeds resource limits');
    this.name = 'ExportSizeError';
  }
}

function errorExcerpt(error: unknown): string {
  if (error instanceof BatchTextLimitError) return String(error);
  const text = error instanceof Error && error.stack ? error.stack : String(error);
  const head = text.length > MAX_LOGGED_ERROR_LENGTH
    ? `${text.slice(0, MAX_LOGGED_ERROR_LENGTH)}...`
    : text;
  // SocialCalc repeats the input it refused. Kept to one line of printable
  // ASCII, it cannot start a log line that `wrangler dev` takes for a stack frame.
  return head.replace(/[^\x20-\x7e]/g, (ch) =>
    ch === '\n' ? '\\n' : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function styleCost(style: string): number {
  return style.length + STYLE_ENTRY_OVERHEAD;
}

/**
 * A string that `+=` or `replace` put together stays a tree in V8, one heap
 * node per appended piece, until something reads it. A regexp match is such
 * a read: it turns the same string into one flat piece and frees the nodes.
 */
function flatten<T>(value: T): T {
  if (typeof value === 'string') /^/.test(value);
  return value;
}

let cachedNamespace: SocialCalcNamespace | null = null;

/**
 * Build a SocialCalc namespace of its own. Everything a replay touches besides
 * the sheet lives on the namespace — `Formula.SheetCache` holds the sibling
 * sheets injected into it, `Clipboard` the last copy — so each
 * unit of work that executes commands or recalculates (a room, an import)
 * takes a fresh one and lets it go with its result. A `lifetimeMultiplier`
 * goes to `installFormulaLimits` unchanged.
 */
export function newSocialCalcNamespace(lifetimeMultiplier?: number): SocialCalcNamespace {
  // Double-cast through `unknown`: the bundled factory is `@ts-nocheck`
  // so tsgo infers its return type as void/undefined, but at runtime it
  // always yields the SocialCalc namespace (see `socialcalc.bundled.ts`
  // bottom — `return SocialCalc`).
  const namespace = createSocialCalcFactory() as unknown as SocialCalcNamespace;
  // A save, written or parsed, holds the (un)escaped text of every cell at
  // the same time, so none of them may keep a node per escape.
  const { encodeForSave, decodeFromSave } = namespace;
  namespace.encodeForSave = (value) => flatten(encodeForSave(value));
  namespace.decodeFromSave = (value) => flatten(decodeFromSave(value));
  // Sibling sheets are injected with `addSiblingSheet` before a recalc;
  // nothing can deliver one during it. Answering "no such sheet" on the
  // spot prevents nested re-entry across every missing sheet reference.
  // Upstream's lookup also stores each miss under the name it was asked
  // for, and a formula can make up a new name in every cell. So only read
  // the cache here: a miss is answered and leaves no entry behind.
  const formula = namespace.Formula as unknown as {
    SheetCache: { sheets: Record<string, { sheet: unknown } | undefined> };
    NormalizeSheetName: (name: string) => string;
    FindInSheetCache: (name: string) => unknown;
  };
  // Headless commands go straight to `ExecuteSheetCommand`. All that is ever
  // scheduled is EMAILAT/EMAILATIF's `settimetrigger`, which the engine ignores
  // but whose end queues one more full recalc with formula budgets of its own.
  namespace.ScheduleSheetCommands = () => {};
  formula.FindInSheetCache = (name) =>
    formula.SheetCache.sheets[formula.NormalizeSheetName(name)]?.sheet ?? null;
  // Installed last, so that the limits wrap the lookup defined above.
  installFormulaLimits(namespace, lifetimeMultiplier);
  return namespace;
}

/**
 * The namespace shared by the whole isolate, for its stateless helpers only
 * (`encodeForSave` and the like). It is never released, so whatever a
 * recalculation stores on it stays for good: replay sheets in a
 * {@link newSocialCalcNamespace} instead.
 */
export function loadSocialCalc(): SocialCalcNamespace {
  return cachedNamespace ??= newSocialCalcNamespace();
}

type SheetNames = Record<string, { definition: string }>;
type Operand = { type: string; value: unknown };

export interface HeadlessSpreadsheetOptions {
  snapshot?: string;
  log?: readonly string[];
  /** What `exportUnsaved()` returned for the sheet `snapshot` was saved from. */
  unsaved?: string;
}

export class HeadlessSpreadsheet {
  readonly #SC: SocialCalcNamespace;
  readonly #ss: SpreadsheetControl;
  /** Formula text the current command batch may still rewrite. */
  #formulaRewriteBudget = MAX_SHEET_FORMULA_CHARS;
  /** Siblings now in the cache; each gets an equal part of one recalc budget for its names. */
  #siblingCount = 0;

  constructor(SC: SocialCalcNamespace, ss: SpreadsheetControl) {
    this.#SC = SC;
    this.#ss = ss;
  }

  #limitFormulaRewrites(): () => void {
    const SC = this.#SC;
    const originals = new Map<(typeof FORMULA_REWRITERS)[number], FormulaRewriter>();
    for (const name of FORMULA_REWRITERS) {
      const rewrite = SC[name];
      originals.set(name, rewrite);
      SC[name] = (formula, ...args) => {
        this.#formulaRewriteBudget -= formula.length;
        if (this.#formulaRewriteBudget < 0) throw new FormulaTextLimitError();
        return rewrite.call(SC, formula, ...args);
      };
    }
    return () => {
      for (const [name, original] of originals) {
        SC[name] = original;
      }
    };
  }

  #limitSpanExpansion(): () => void {
    const SC = this.#SC;
    const calculateSkipData = SC.CalculateCellSkipData;
    let budget = MAX_BATCH_SPAN_CELLS;
    SC.CalculateCellSkipData = (context) => {
      calculateSkipData.call(SC, context);
      budget -= context.skipwork;
      if (budget < 0) throw new SpanLimitError();
    };
    return () => {
      SC.CalculateCellSkipData = calculateSkipData;
    };
  }

  /**
   * Charge every cell the coming commands serialize, as well as every sort key
   * they read from a cell they did not serialize, against
   * `MAX_BATCH_SERIALIZED_CHARS`. Call the returned cleanup once the batch is
   * over; it takes both hooks out again and reports whether the budget held.
   */
  #limitBatchText(styleBudget: number): () => boolean {
    const SC = this.#SC;
    const cellToString = SC.CellToString;
    const createSheetSave = SC.CreateSheetSave;
    const getStyleNum = SC.GetStyleNum;
    let budget = MAX_BATCH_SERIALIZED_CHARS;
    let sortKeyBudget = MAX_BATCH_SORT_KEY_CHARS;
    let resultBudget =
      this.findCrossSheetRefs(1).length > 0
        ? MAX_BATCH_LINKED_RESULT_CHARS
        : Number.POSITIVE_INFINITY;
    const boundedResult = (cell: Record<string, unknown>): unknown => {
      if (cell.datatype !== 'f') return cell;
      const chars =
        textLength(cell.datavalue) + textLength(cell.valuetype) + textLength(cell.errors);
      if (chars <= LIMIT_ERROR_RESULT_CHARS) return cell;
      if (chars > resultBudget) {
        const { value, type, error } = limitError();
        return { ...cell, datavalue: value, valuetype: type, errors: error };
      }
      resultBudget -= chars;
      return cell;
    };
    let exceeded = false;
    const charge = (sheet: Sheet, text: string) => {
      if (text.length > budget) {
        exceeded = true;
        delete sheet.xlt;
        throw new BatchTextLimitError(BATCH_LIMIT_ERROR);
      }
      budget -= text.length;
    };
    SC.CellToString = (sheet, cell) => {
      const text = cellToString.call(SC, sheet, boundedResult(cell as Record<string, unknown>));
      charge(sheet, text);
      return text;
    };
    SC.CreateSheetSave = (sheet, range, canonicalize) => {
      const before = budget;
      // One setting string can sit on every row or column, just as one value
      // can sit in every cell. Add those up first: the save only becomes a
      // single string when it joins its lines, and that is too late to refuse.
      for (const table of [...Object.values(sheet.rowattribs), ...Object.values(sheet.colattribs)]) {
        for (const key in table) charge(sheet, String(table[key]));
      }
      const text = createSheetSave.call(SC, sheet, range, canonicalize);
      // Styles, names and sheet attributes are in the result as well, so
      // forget the partial counts and charge the finished text a single time.
      budget = before;
      charge(sheet, text);
      return text;
    };
    SC.ChargeBatchSort = (key) => {
      if (typeof key !== "string") return;
      if (key.length > sortKeyBudget) {
        exceeded = true;
        throw new BatchTextLimitError(BATCH_LIMIT_ERROR);
      }
      sortKeyBudget -= key.length;
    };
    SC.ChargeSortKey = (sheet, value) => {
      if (typeof value === 'string') charge(sheet, value);
    };
    SC.GetStyleNum = (sheet, atype, style, keepEmpty) => {
      const slot = sheet[`${atype}hash`].get(style);
      if ((style || keepEmpty) && (!slot || sheet[`${atype}s`][slot] !== style)) {
        styleBudget -= styleCost(style);
        if (styleBudget < 0 || sheet[`${atype}s`].length >= MAX_STYLE_TABLE_LENGTH) {
          exceeded = true;
          throw new BatchTextLimitError(BATCH_LIMIT_ERROR);
        }
      }
      return getStyleNum.call(SC, sheet, atype, style, keepEmpty);
    };
    return () => {
      SC.CellToString = cellToString;
      SC.CreateSheetSave = createSheetSave;
      delete SC.ChargeSortKey;
      delete SC.ChargeBatchSort;
      SC.GetStyleNum = getStyleNum;
      if (SC.Clipboard.clipboard.length > MAX_RETAINED_CLIPBOARD_CHARS) {
        SC.Clipboard.clipboard = '';
      }
      SC.Clipboard.parsedText = null;
      SC.Clipboard.parsedSheet = null;
      return !exceeded;
    };
  }

  /**
   * SocialCalc only ever appends to its style tables. When the entries that
   * neither a cell nor a sheet default points at exceed
   * `MAX_UNUSED_STYLE_CHARS`, keep the oldest of them up to half that much
   * and delete the rest. A deleted entry leaves a hole behind, so every style
   * that remains keeps the index it had.
   */
  #dropUnusedStyles(): void {
    const sheet = this.#ss.sheet;
    let styles = STYLE_TYPES.flatMap((atype) =>
      sheet[`${atype}s`].flatMap((style, num) => num && typeof style === 'string' ? [{ atype, style, num }] : []),
    );
    const withinLimit = (): boolean =>
      styles.reduce((chars, { style }) => chars + styleCost(style), 0) <= MAX_UNUSED_STYLE_CHARS;
    if (withinLimit()) return;
    sheet.CanonicalizeSheet(true);
    const xlt = sheet.xlt!;
    // As in `saveDimensions`: a leftover `xlt` would make `CellToString`
    // write the save's style numbering instead of the live one.
    delete sheet.xlt;
    styles = styles.filter(({ atype, num }) => !xlt[`${atype}sUsed`][num]);
    if (withinLimit()) return;
    let keep = MAX_UNUSED_STYLE_CHARS / 2;
    for (const { atype, style, num } of styles.sort((a, b) => a.num - b.num)) {
      if (styleCost(style) <= keep) {
        keep -= styleCost(style);
      } else {
        delete sheet[`${atype}s`][num];
      }
    }
    this.#SC.ReindexStyles(sheet);
  }

  /**
   * Run a command batch and recalculate. Returns false when refused because of
   * the formula text it rewrites/leaves (`MAX_SHEET_FORMULA_CHARS`), the cell
   * text it serializes (`MAX_BATCH_SERIALIZED_CHARS`) or the work its
   * validation, filter and pivot checks take, merged cell expansion, or repeated engine TypeErrors;
   * callers that persist the sheet must discard it rather than saving partial
   * changes.
   */
  executeCommand(cmdstr: string, saveundo = false, discardBeforeRecalc?: () => boolean): boolean {
    const trimmed = cmdstr.replace(/\n\n+/g, '\n');
    if (!/\S/.test(trimmed)) return true;
    const sheet = this.#ss.context.sheetobj;
    const formulaChars = countFormulaChars(sheet.cells);
    const formulaLimit = Math.max(MAX_SHEET_FORMULA_CHARS, formulaChars);
    this.#formulaRewriteBudget = formulaChars + MAX_SHEET_FORMULA_CHARS;
    const parse = new this.#SC.Parse(trimmed);
    const restoreRewriters = this.#limitFormulaRewrites();
    const endBatch = this.#limitBatchText(trimmed.length + MAX_BATCH_ADDED_STYLE_CHARS);
    const restoreSkipData = this.#limitSpanExpansion();
    let withinLimits: boolean;
    let completed: boolean;
    let failures = 0;
    let typeErrors = 0;
    let firstError = '';
    try {
      completed = withSharedRecalcBudget(this.#SC, () => {
        while (!parse.EOF()) {
          try {
            this.#SC.ExecuteSheetCommand(sheet, parse, saveundo);
          } catch (e) {
            if (e instanceof TypeError && ++typeErrors > MAX_BATCH_TYPE_ERRORS) return false;
            if (e instanceof FormulaTextLimitError || e instanceof CommandWorkLimitError || e instanceof SpanLimitError) {
              return false;
            }
            if (failures === 0) firstError = errorExcerpt(e);
            failures += 1;
            if (e instanceof BatchTextLimitError) break;
          }
          parse.NextLine();
        }
        return true;
      });
    } finally {
      restoreRewriters();
      restoreSkipData();
      withinLimits = endBatch();
    }
    this.#dropUnusedStyles();
    if (!completed) return false;
    if (failures > 1) firstError += ` (first of ${failures} failed lines)`;
    if (failures > 0) console.error('Error in ExecuteSheetCommand:', firstError);
    if (countFormulaChars(sheet.cells) > formulaLimit) return false;
    // RoomDO may need sibling saves that must be fetched outside its lock.
    // Only skip work on the speculative sheet the caller will discard.
    if (withinLimits && discardBeforeRecalc?.()) return true;
    if (sheet.attribs.needsrecalc === 'yes' || sheet.recalconce === true) {
      try {
        this.#SC.RecalcSheet(sheet);
      } catch (e) { console.error('Error in RecalcSheet:', errorExcerpt(e)); }
      sheet.attribs.needsrecalc = 'no';
    }
    return withinLimits;
  }

  createSheetSave(): string { return this.#ss.CreateSheetSave(); }
  /**
   * Serialize the whole spreadsheet. Given a `limit`, stop and return null as
   * soon as the save is certain to be longer than that many characters. One
   * ranged `set` or fill shares a single string among every cell, row or
   * column in its range, while the save writes a separate copy for each, so
   * the finished text can outgrow the heap or the longest string V8 allows.
   */
  createSpreadsheetSave(): string;
  createSpreadsheetSave(limit: number): string | null;
  createSpreadsheetSave(limit = Number.POSITIVE_INFINITY): string | null {
    if (limit === Number.POSITIVE_INFINITY) return this.#ss.CreateSpreadsheetSave();
    const SC = this.#SC;
    const { rowattribs, colattribs } = this.#ss.sheet;
    let budget = limit;
    // Row and column settings never pass through `CellToString`. Count the
    // ones the save writes: saved keys only, and only truthy values.
    for (const settings of [rowattribs.height, rowattribs.hide, colattribs.width, colattribs.hide]) {
      for (const key in settings) {
        if (SAVED_ROW_OR_COLUMN.test(key)) budget -= String(settings[key] || '').length;
      }
    }
    if (budget < 0) return null;
    const cellToString = SC.CellToString;
    SC.CellToString = (sheet, cell) => {
      const text = cellToString.call(SC, sheet, cell);
      budget -= text.length;
      if (budget < 0) {
        // The save is abandoned midway, before the engine drops its
        // translation tables; a stale `xlt` would skew later encodings.
        delete sheet.xlt;
        throw new SaveTextLimitError();
      }
      return text;
    };
    try {
      const save = this.#ss.CreateSpreadsheetSave();
      return save.length > limit ? null : save;
    } catch (e) {
      if (!(e instanceof SaveTextLimitError)) throw e;
      return null;
    } finally {
      SC.CellToString = cellToString;
    }
  }
  /**
   * Rows and columns the next `createSheetSave()`/`createSpreadsheetSave()`
   * will serialize. SocialCalc sizes a save by canonicalizing the sheet to
   * its farthest populated cell and row/column setting — not by
   * `attribs.lastrow`/`lastcol` — and then visits every coordinate of that
   * rectangle. This runs the same canonicalization without the scan, so a
   * caller can bound the area before paying for the save.
   */
  saveDimensions(): { rows: number; columns: number } {
    const sheet = this.#ss.sheet;
    sheet.CanonicalizeSheet(true);
    const { maxrow, maxcol } = sheet.xlt!;
    // `CreateSheetSave` drops its translation tables the same way; a stale
    // `xlt` would change how `CellToString` encodes cell styles.
    delete sheet.xlt;
    return { rows: maxrow, columns: maxcol };
  }
  /**
   * Hold SocialCalc to `limit` while it prepares a cell, which is before the
   * cell is a node that `withHtmlLimit` could charge. A format can paste the
   * escaped value into the display text over and over, so every piece of that
   * text is charged to its cell before it is built. A style or a number
   * format is stored once and yet processed whole for each cell that uses it,
   * whether or not much of it reaches the output, so all of those passes draw
   * on a single allowance for the export. Call the returned cleanup once the
   * render is over.
   */
  #limitCellRendering(limit: number): () => void {
    const SC = this.#SC;
    const { FormatNumber, FormatValueForDisplay, SafeCellStyle, special_chars, ChargeDisplayText } = SC;
    const { parse_format_string } = FormatNumber;
    let displayLeft = limit;
    let sharedLeft = limit;
    const chargeDisplay = (chars: number) => {
      displayLeft -= chars;
      if (displayLeft < 0) throw new HtmlSizeError();
    };
    const chargeShared = (text: string) => {
      sharedLeft -= text.length;
      if (sharedLeft < 0) throw new HtmlSizeError();
    };
    SC.FormatValueForDisplay = (sheet, value, ...args) => {
      displayLeft = limit;
      const text = FormatValueForDisplay(sheet, value, ...args);
      // What formatting returns is a V8 rope, or a slice of a longer string,
      // and either can pin many times its own length. Cache a flat copy.
      return text === value ? value : ` ${text}`.slice(1);
    };
    SC.special_chars = (text) => {
      chargeDisplay(escapedLength(String(text)));
      return special_chars(text);
    };
    SC.ChargeDisplayText = (text) => chargeDisplay(text.length);
    FormatNumber.parse_format_string = (definitions, format) => {
      chargeDisplay(format.length * DISPLAY_CHARS_PER_FORMAT_CHAR);
      chargeShared(format);
      parse_format_string(definitions, format);
    };
    SC.SafeCellStyle = (style) => {
      chargeShared(style);
      return SafeCellStyle(style);
    };
    return () => {
      Object.assign(SC, { FormatValueForDisplay, SafeCellStyle, special_chars, ChargeDisplayText });
      FormatNumber.parse_format_string = parse_format_string;
    };
  }

  /**
   * Everything this sheet holds that `createSpreadsheet({ snapshot })` could
   * not recover from its save; hand it back as `unsaved` together with that
   * save. Null when it would run past roughly `limit` characters. The save
   * covers only the `saved` rectangle (`saveDimensions()`), so blank cells
   * outside it that are merged, locked or annotated are missing from it; it
   * also numbers the styles afresh and writes panes that no load restores.
   */
  exportUnsaved(saved: { rows: number; columns: number }, limit: number): string | null {
    const sheet = this.#ss.sheet;
    let cells = '';
    for (const coord in sheet.cells) {
      const { row, col } = this.#SC.coordToCr(coord);
      if (row <= saved.rows && col <= saved.columns) continue;
      const line = this.#SC.CellToString(sheet, sheet.cells[coord]);
      if (line) cells += `cell:${coord}${line}\n`;
      if (cells.length > limit) return null;
    }
    const widgets: UnsavedState['widgets'] = {};
    // Each entry is an array that also has named properties; copied into a
    // plain object so that JSON keeps the names as well as the indices.
    for (const coord in sheet.ioParameterList) widgets[coord] = { ...sheet.ioParameterList[coord] };
    const state: UnsavedState = {
      rowpanes: this.#ss.context.rowpanes,
      colpanes: this.#ss.context.colpanes,
      lastrow: sheet.attribs['lastrow'],
      lastcol: sheet.attribs['lastcol'],
      recalconce: sheet.recalconce === true,
      styles: STYLE_KINDS.map((kind) => (sheet as unknown as StyleTables)[`${kind}s`]),
      widgets,
      cells,
    };
    let budget = limit;
    try {
      return JSON.stringify(state, (key, value: unknown) => {
        budget -= key.length + (typeof value === 'string' ? value.length : 1);
        if (budget < 0) throw new RangeError('unsaved state is over the limit');
        return value;
      });
    } catch {
      return null;
    }
  }
  /**
   * Render the sheet as an HTML table. With `limit`, the render is stopped
   * with `HtmlSizeError` once markup or cell style input passes that many characters. With
   * `confineCell`, each cell's raw HTML markup is passed through it before
   * being spliced into the cell's `<td>`.
   */
  createSheetHTML(
    limit = Number.POSITIVE_INFINITY,
    confineCell?: (html: string) => string,
  ): string {
    const endRender = this.#limitCellRendering(limit);
    try {
      return withSharedRecalcBudget(this.#SC, () =>
        withHtmlLimit(limit, () => this.#ss.CreateSheetHTML(), confineCell),
      );
    } catch (error) {
      if (error instanceof FormatLimitError) throw new HtmlSizeError();
      throw error;
    } finally {
      endRender();
      const cells = Object.values(this.#ss.sheet.cells) as { displaystring?: string | undefined }[];
      const chars = cells.reduce((sum, cell) => sum + (cell.displaystring?.length ?? 0), 0);
      if (chars > MAX_RETAINED_DISPLAY_CHARS) {
        // Assigned, not `delete`d: a deleted property turns each cell into a
        // larger and slower V8 dictionary object.
        for (const cell of cells) cell.displaystring &&= undefined;
      }
    }
  }
  /**
   * Every cell as `exportCSV()` would show it, one array per row, before any
   * CSV quoting. Throws `ExportSizeError` when number formats would add more
   * than `MAX_EXPORT_FORMATTED_CHARS` to the stored values.
   */
  exportGrid(): string[][] {
    const SC = this.#SC;
    const sheet = new SC.Sheet();
    sheet.ParseSheetSave(this.#ss.CreateSheetSave());
    const parseFormat = SC.FormatNumber.parse_format_string;
    SC.FormatNumber.parse_format_string = (definitions, format) => {
      if (format.length > MAX_EXPORT_FORMAT_CHARS) throw new ExportSizeError();
      parseFormat(definitions, format);
    };
    let budget = MAX_EXPORT_FORMATTED_CHARS;
    const grid: string[][] = [];
    try {
      for (let row = 1; row <= sheet.attribs.lastrow; row++) {
        const texts: string[] = [];
        for (let column = 1; column <= sheet.attribs.lastcol; column++) {
          const coord = SC.crToCoord(column, row);
          const cell = sheet.GetAssuredCell(coord);
          const text = cell.errors || SC.FormatCellForExport(sheet, cell, coord);
          const added = text.length - String(cell.errors || cell.datavalue).length;
          // A cell whose format hides part of its value gives nothing back.
          budget -= Math.max(0, added - FREE_FORMATTED_CHARS);
          if (budget < 0) throw new ExportSizeError();
          texts.push(flatten(text));
        }
        grid.push(texts);
      }
    } catch (error) {
      // Enough `@` over a long text ask for a string no engine can hold.
      throw error instanceof RangeError ? new ExportSizeError() : error;
    } finally {
      SC.FormatNumber.parse_format_string = parseFormat;
    }
    return grid;
  }
  /** Has no size limit: whatever answers a request calls `exportGrid()`. */
  exportCSV(): string { return this.#SC.ConvertSaveToOtherFormat(this.#ss.CreateSheetSave(), 'csv'); }
  exportCells(): Record<string, unknown> { return this.#ss.sheet.cells; }
  exportCell(coord: string): unknown { const cell = this.#ss.sheet.cells[coord]; return cell === undefined ? null : cell; }
  /**
   * Full structural sheet view for high-fidelity export (formulas + number
   * formats + merges). Unlike `exportCSV()`, which flattens to string values,
   * this exposes the raw cell attributes that an xlsx/ods writer can walk.
   */
  exportSheetData(): SheetData {
    const sheet = this.#ss.sheet;
    return {
      cells: sheet.cells,
      valueformats: sheet.valueformats ?? [],
      cellformats: sheet.cellformats ?? [],
      attribs: sheet.attribs,
    };
  }

  /**
   * Enumerate unique sheet names referenced by any formula in this
   * spreadsheet — e.g. `"other"!A1`, `'other'!A1`, or `other!A1`. Used by the DO to
   * pre-fetch sibling sheets into SocialCalc's cache before recalc, so
   * cross-sheet formulas resolve to real values instead of `#NAME?`.
   *
   * Each returned name is fetched as a room and charged to a single
   * first-come budget, so the decision is left to SocialCalc's own parser:
   * a `!` in a string (`"OK!"`) or in an error value (`#REF!`) refers to no
   * sheet, while `A1-other!B1` refers to `other`. A name defined as a formula
   * has no known target outside a recalculation, so those come last in the list.
   */
  findCrossSheetRefs(limit = Number.POSITIVE_INFINITY, maxChars = Number.POSITIVE_INFINITY): string[] {
    const Formula = this.#SC.Formula as unknown as {
      TokenType: { string: number; name: number; coord: number };
      ParseFormulaIntoTokens: (formula: string) => FormulaToken[];
      ConvertInfixToPolish: (tokens: FormulaToken[]) => unknown[] | string;
    };
    const { string, name, coord } = Formula.TokenType;
    const seen: string[] = [];
    const computed: string[] = [];
    const isSheet = new Map<string, boolean>();
    const cells = this.#ss.sheet.cells as Record<
      string,
      { datatype?: string; formula?: string; parseinfo?: FormulaToken[] }
    >;
    for (const { datatype, formula, parseinfo } of Object.values(cells)) {
      // A constant or a cell typed over a formula still carries `formula` text.
      if (datatype !== 'f' || !formula?.includes('!')) continue;
      const tokens = parseinfo ?? Formula.ParseFormulaIntoTokens(formula);
      // The evaluator never runs a formula it cannot parse.
      if (typeof Formula.ConvertInfixToPolish(tokens) === 'string') continue;
      const texts = formula.split('!');
      let marks = 0;
      for (const [index, token] of tokens.entries()) {
        marks += token.text.split('!').length - 1;
        if (token.opcode !== '!') continue;
        const prior = tokens[index - 1];
        if (!prior) continue;
        const { type, text } = prior;
        const after = tokens[index + 1];
        // No sheet yields a value unless a cell follows, nor in a chain (`a!b!c`).
        if (after?.type !== coord && after?.type !== name && after?.opcode !== '(') continue;
        if (tokens[index - 2]?.opcode === '!' || tokens[index + 2]?.opcode === '!') continue;
        if (type === string) {
          if (text && text.length <= maxChars && !seen.includes(text)) seen.push(text);
        } else if (type === name || type === coord) {
          // Tokens are upper-cased; the room keeps the spelling typed before this `!`.
          const word = (texts[marks - 1] ?? '').trimEnd().slice(-text.length);
          if (type === name && this.#ss.sheet.names[text]?.definition?.startsWith('=')) {
            if (word.length <= maxChars && computed.length < limit && !computed.includes(word)) computed.push(word);
            continue;
          }
          if (!isSheet.has(text)) {
            isSheet.set(text, this.#resolvesToItself(type === name ? 'name' : 'coord', text));
          }
          if (word && word.length <= maxChars && isSheet.get(text) && !seen.includes(word)) seen.push(word);
        }
        if (seen.length >= limit) return structuredClone(seen);
      }
    }
    return structuredClone(seen.concat(computed.filter(word => !seen.includes(word))).slice(0, limit));
  }

  /**
   * Tells whether a bare `word` in front of `!` makes the evaluator open the
   * sheet called `word`. A cell, a column or a defined name is replaced by
   * what it holds, and only counts when that is its own spelling.
   */
  #resolvesToItself(type: 'name' | 'coord', word: string): boolean {
    const Formula = this.#SC.Formula as unknown as {
      OperandAsSheetName: (sheet: Sheet, operand: unknown[]) => { value: unknown; error?: string };
    };
    try {
      const { value, error } = Formula.OperandAsSheetName(this.#ss.sheet, [{ type, value: word }]);
      return (
        !error &&
        typeof value === 'string' &&
        value.length === word.length &&
        value.toLowerCase() === word.toLowerCase()
      );
    } catch {
      // The engine could not look the word up; a recalculation fails that formula as well.
      return false;
    }
  }

  /**
   * Inject a sibling sheet's SocialCalc save into the formula-evaluator
   * cache. Must be called *before* `recalc()` for cross-sheet refs to
   * resolve. Idempotent — SocialCalc replaces any existing cache entry
   * under the same (normalized) name.
   */
  addSiblingSheet(name: string, save: string): void {
    const Formula = this.#SC.Formula as unknown as {
      AddSheetToCache: (name: string, str: string, live?: boolean) => { names: SheetNames } | null;
    };
    if (!Formula?.AddSheetToCache) return;
    const sheet = Formula.AddSheetToCache(name, save, false);
    if (!sheet) return;
    this.#siblingCount += 1;
    sheet.names = this.#confineNames(name, save, sheet.names);
  }

  /**
   * Stand-in for the `names` table of a sibling: all this sheet can get out
   * of it is a cell of the sibling, a range of the sibling, or an error
   * constant.
   *
   * The people who can write a sibling's definitions are not necessarily
   * allowed to read this sheet or the other siblings in the cache, yet anyone
   * can observe how long a recalc runs. A definition is therefore worked out
   * the first time it is asked for, and in a namespace that knows none of
   * that: its budgets are separate, its clock was read before the recalc
   * began, and the only sheet it holds is a copy of the sibling parsed anew
   * (the cached one is no substitute, since every lookup this sheet makes
   * leaves a blank cell behind in it).
   */
  #confineNames(name: string, save: string, names: SheetNames): SheetNames {
    type FormulaApi = {
      AddSheetToCache: (name: string, str: string, live?: boolean) => unknown;
      FunctionList: Record<'NOW', [(name: string, operand: Operand[]) => unknown]>;
      LookupName: (sheet: unknown, name: string) => { type: string; value: string };
      OrderRangeParts: (start: string, end: string) => Record<'c1' | 'r1' | 'c2' | 'r2', number>;
      SpecialConstants: Record<string, string>;
    };
    const now: Operand[] = [];
    (this.#SC.Formula as unknown as FormulaApi).FunctionList.NOW[0]('NOW', now);
    let Formula: FormulaApi | undefined;
    let copy: unknown;
    const resolve = (key: string, definition: string): string => {
      if (!Formula) {
        Formula = newSocialCalcNamespace(1 / this.#siblingCount).Formula as unknown as FormulaApi;
        Formula.FunctionList.NOW[0] = (_name, operand) => void operand.push({ ...now[0]! });
      }
      try {
        const { type, value } = Formula.LookupName(
          definition.startsWith('=') ? (copy ??= Formula.AddSheetToCache(name, save)) : { names },
          key,
        );
        if (type === 'coord' && /^\$?[A-Z]{1,2}\$?[1-9]\d{0,6}$/.test(value)) return value;
        if (type === 'range' && !value.includes('!')) {
          const [start, end] = value.split('|', 2) as [string, string];
          const { c1, r1, c2, r2 } = Formula.OrderRangeParts(start, end);
          return `${this.#SC.crToCoord(c1, r1)}:${this.#SC.crToCoord(c2, r2)}`;
        }
        if (Object.hasOwn(Formula.SpecialConstants, type.slice(1))) return `=${type.slice(1)}`;
      } catch {
        // Whatever made the evaluation throw, the name refers to nothing.
      }
      return '=#REF!';
    };
    return new Proxy(Object.create(null) as SheetNames, {
      // `#REF!` can itself be defined as a name in a save; keeping `#` keys
      // out of sight makes sure the error constant is never redirected.
      get: (resolved, key: string) =>
        names[key] && !key.startsWith('#')
          ? (resolved[key] ??= { definition: resolve(key, names[key].definition) })
          : undefined,
    });
  }

  resetSiblingSheets(): void {
    const Formula = this.#SC.Formula as unknown as {
      SheetCache: { sheets: Record<string, unknown>; waitingForLoading: string | null };
      FreshnessInfo: { sheets: Record<string, unknown> };
    };
    Formula.SheetCache.sheets = Object.create(null) as Record<string, unknown>;
    Formula.SheetCache.waitingForLoading = null;
    Formula.FreshnessInfo.sheets = Object.create(null) as Record<string, unknown>;
    this.#siblingCount = 0;
  }

  /**
   * Re-run recalc. Useful after `addSiblingSheet(...)` populates the
   * formula-evaluator cache so cross-sheet refs that previously returned
   * `#NAME?` compute to real values.
   */
  recalc(): void {
    const sheet = this.#ss.context.sheetobj;
    sheet.attribs.needsrecalc = 'yes';
    try {
      this.#SC.RecalcSheet(sheet);
    } catch (e) {
      console.error('Error in RecalcSheet:', errorExcerpt(e));
    }
    sheet.attribs.needsrecalc = 'no';
  }
}

/**
 * Convert CSV text into a FULL SocialCalc save (multipart envelope with
 * sheet + edit + audit parts), suitable for storage as a room snapshot.
 *
 * `ConvertOtherFormatToSave(csv, 'csv')` alone only returns a clipboard-
 * style bare-sheet snippet with a `copiedfrom:A1:C2` trailer — fine for
 * paste. Continue creating a full room save for older decoders even though
 * this build also reads bare rooms. Legacy used
 * `J.utils.to_socialcalc(J.read(csv))` for this path, which delegated
 * through a different decoder that produced a full save.
 *
 * We reproduce the legacy shape by: (a) parsing the CSV via SocialCalc's
 * clipboard decoder, (b) pasting it into a fresh SpreadsheetControl at
 * A1, (c) emitting `CreateSpreadsheetSave` — the same format a live
 * client's PUT /_/:room would produce.
 *
 * Found while browser-smoke-testing PUT /_/room with CSV bodies on
 * 2026-04-20: GET /_/:room/csv returned empty after a successful PUT
 * because the rehydrated DO couldn't parse its own stored snapshot.
 *
 * Throws `FormulaTextLimitError` if the CSV carries more formula text than
 * `MAX_SHEET_FORMULA_CHARS` and the paste is therefore refused.
 */
export function csvToSave(
  csv: string,
  editClipboard: (save: string) => string = (save) => save,
): string {
  const SC = newSocialCalcNamespace();
  const clipboardSave = editClipboard(SC.ConvertOtherFormatToSave(csv, 'csv'));
  const ss = new SC.SpreadsheetControl();
  // The legacy `loadclipboard <encoded-save>` command decodes the save
  // through `SocialCalc.decodeFromSave` then assigns Clipboard.clipboard.
  // We skip the round-trip through encode/decode since we already have
  // the decoded form; Clipboard is a plain namespace value (see socialcalc
  // asset `Clipboard = { clipboard: "" }`).
  SC.Clipboard.clipboard = clipboardSave;
  if (!new HeadlessSpreadsheet(SC, ss).executeCommand('paste A1 all')) {
    throw new FormulaTextLimitError();
  }
  return ss.CreateSpreadsheetSave();
}

/** Apply `exportUnsaved()` text to a sheet freshly parsed from the save it belongs to. */
function restoreUnsaved(SC: SocialCalcNamespace, ss: SpreadsheetControl, unsaved: string): void {
  const state = JSON.parse(unsaved) as UnsavedState;
  const sheet = ss.sheet;
  const tables = sheet as unknown as RestoredStyleTables;
  const parsed = { ...tables };
  STYLE_KINDS.forEach((kind, index) => {
    const styles = state.styles[index]!.map((style) => style ?? undefined);
    tables[`${kind}s`] = styles;
    tables[`${kind}hash`].clear();
    styles.forEach((style, num) => {
      if (style !== undefined && num > 0) tables[`${kind}hash`].set(style, num);
    });
  });
  const renumber = (owner: Record<string, unknown>, property: string, kind: StyleKind): void => {
    const num = owner[property] as number;
    if (num) owner[property] = sheet.GetStyleNum(kind, parsed[`${kind}s`][num] ?? '');
  };
  const cellStyles = Object.entries(SC.CellPropertiesTable);
  for (const cell of Object.values(sheet.cells)) {
    for (const [property, kind] of cellStyles) {
      renumber(cell as Record<string, unknown>, property, kind);
    }
  }
  SC.sheetfieldsxlat.forEach((field, index) => {
    renumber(sheet.attribs, field, SC.sheetfieldsxlatxlt[index]!);
  });
  ss.ParseSheetSave(state.cells);
  for (const coord in state.widgets) {
    sheet.ioParameterList[coord] = Object.assign([], state.widgets[coord]);
  }
  sheet.attribs['lastrow'] = state.lastrow;
  sheet.attribs['lastcol'] = state.lastcol;
  sheet.recalconce = state.recalconce;
  ss.context.rowpanes = state.rowpanes;
  ss.context.colpanes = state.colpanes;
}

export function createSpreadsheet(opts: HeadlessSpreadsheetOptions = {}): HeadlessSpreadsheet {
  const SC = newSocialCalcNamespace();
  const ss = new SC.SpreadsheetControl();
  if (opts.snapshot) {
    try {
      const parts = ss.DecodeSpreadsheetSave(opts.snapshot);
      if (parts?.sheet) {
        ss.sheet.ResetSheet();
        ss.ParseSheetSave(opts.snapshot.substring(parts.sheet.start, parts.sheet.end));
        if (opts.unsaved) restoreUnsaved(SC, ss, opts.unsaved);
      }
    } catch (e) { if (opts.unsaved) throw e; console.error('Error in DecodeSpreadsheetSave:', errorExcerpt(e)); }
  }
  const wrapped = new HeadlessSpreadsheet(SC, ss);
  if (opts.log) {
    for (const line of opts.log) {
      if (!line) continue;
      if (/^re(calc|display)$/.test(line)) continue;
      wrapped.executeCommand(line);
    }
  }
  return wrapped;
}
