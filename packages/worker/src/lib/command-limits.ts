/**
 * CPU/memory limits for attacker-controlled SocialCalc command batches.
 *
 * SocialCalc accepts arbitrary decimal row numbers and expands declared sheet
 * dimensions and command-target ranges with synchronous loops. This preflight
 * parses only command argument positions; cell text and formula payloads are
 * intentionally opaque so ordinary content cannot be mistaken for a range.
 * Their length alone is measured, wherever a range repeats it.
 */
import { MAX_SHEET_FORMULA_CHARS } from '@ethercalc/socialcalc-headless';

import { core, MAX_SOCIALCALC_COL, MAX_SOCIALCALC_ROW } from './sheet-core.ts';
import { columnNumber as parseColumn } from './columns.ts';
import { MAX_SNAPSHOT_BYTES } from './snapshot-storage.ts';

export { MAX_SOCIALCALC_COL, MAX_SOCIALCALC_ROW };

/** Shared declared-area, populated-cell, and direct range-operation budget. */
export const MAX_SHEET_CELLS = 200_000;
/** Bounded headroom for sheets that were already larger before this limit. */
export const MAX_LEGACY_SHEET_CELLS = MAX_SHEET_CELLS * 2;

/** Maximum statically visible range work in one command batch. */
export const MAX_COMMAND_RANGE_WORK = MAX_SHEET_CELLS;

/**
 * Maximum characters the `set` commands of one batch may make SocialCalc read:
 * it parses a command's payload afresh, numbers included, for each cell of the
 * target range, so a command counts its length once per cell.
 */
export const MAX_COMMAND_SET_CHARS = 64 * 1024 * 1024;

/** Maximum entries whole-sheet verbs may walk in one command batch. */
export const MAX_COMMAND_SHEET_WORK = MAX_SHEET_CELLS * 10;

/**
 * Maximum payload the `set` commands of one batch may spread, charged once
 * for every cell, row or column they target. Each target scans its payload
 * and writes it to the save separately, and a save cannot hold more than this.
 */
export const MAX_COMMAND_PAYLOAD_CHARS = MAX_SNAPSHOT_BYTES;

/** `set` attributes kept once in a sheet-wide table; cells store an index. */
const STYLE_TABLE_ATTRIBUTES: ReadonlySet<string> = new Set([
  'bt',
  'br',
  'bb',
  'bl',
  'color',
  'bgcolor',
  'layout',
  'cellformat',
  'font',
  'textvalueformat',
  'nontextvalueformat',
]);

/**
 * Verbs SocialCalc runs over the whole sheet whatever their target. `copy`
 * and `cut` canonicalize it to serialize a clipboard that carries every named
 * range and row setting, which each `paste` parses again; structural edits
 * shift the declared area and rewrite every formula and named range; `pane`
 * steps over every hidden row.
 *
 * An array rather than a `Set`: V8 interns every string a `Set` is asked for,
 * in a single table per isolate, and a client can pick the first word of a
 * line so that it collides there.
 */
const WHOLE_SHEET_VERBS: readonly string[] = [
  'copy',
  'cut',
  'paste',
  'insertrow',
  'insertcol',
  'deleterow',
  'deletecol',
  'movepaste',
  'moveinsert',
  'pane',
];

export interface SheetDimensions {
  readonly rows: number;
  readonly columns: number;
  /**
   * Entries the sheet already holds: cells, named ranges, saved area. The
   * declared rows and columns alone do not bound them, because
   * `set sheet lastrow 1` shrinks the area without dropping anything.
   */
  readonly entries?: number;
  /**
   * The rectangle a save of the sheet would cover. Inserting or deleting rows
   * and columns first grows the declared area to it, so it is measured only
   * when one of those verbs asks.
   */
  readonly saved?: () => SheetDimensions;
}

interface MutableDimensions {
  rows: number;
  columns: number;
}

/** Work charged to one command batch so far. Never mutated. */
export interface CommandBudget {
  /** Range work, at most MAX_COMMAND_RANGE_WORK. */
  readonly range: number;
  /** Whole-sheet work, at most MAX_COMMAND_SHEET_WORK. */
  readonly sheet: number;
  /** High-water mark of the entries one whole-sheet verb walks. */
  readonly size: number;
}

/** What one command adds to the budget. */
export interface CommandCost {
  /** Cells its ranges cover. */
  readonly work: number;
  /** Named ranges it defines. */
  readonly names: number;
  /** Declared area once it has run. */
  readonly area: number;
  /** Whether it walks every entry of the sheet. */
  readonly wholeSheet: boolean;
}

interface TargetAnalysis {
  readonly work: number;
  readonly startRow: number;
  readonly startColumn: number;
  readonly endRow: number;
  readonly endColumn: number;
}

const OPAQUE_TARGET: TargetAnalysis = {
  work: 0,
  startRow: 0,
  startColumn: 0,
  endRow: 0,
  endColumn: 0,
};

function columnNumber(name: string): number {
  return parseColumn(name.toUpperCase());
}

function isValidDimension(value: string, maximum: number): boolean {
  // A whitespace-only word is 0 to `Number`, but SocialCalc coerces everything
  // left on the line, so it would pick up whatever number comes after it.
  if (!value || /^\s/.test(value)) return false;
  const parsed = Number(value);
  return (
    Number.isSafeInteger(parsed) &&
    parsed >= 0 &&
    parsed <= maximum
  );
}

/**
 * Seed the model from the size the sheet reports. A size past the addressable
 * maximum is kept, not reset: SocialCalc's loops run to that value, and
 * judging the sheet as one column wide would multiply the area limit by it.
 */
function initialDimension(value: number | undefined): number {
  return Number.isSafeInteger(value) && value !== undefined && value >= 1
    ? value
    : 1;
}

/**
 * Parse one command target without looking at payload text or formulas.
 * `unrecognized` is the result for a token that is not a coordinate; only a
 * verb whose SocialCalc branch ignores such a token may pass OPAQUE_TARGET.
 */
function analyzeTarget(
  rawTarget: string,
  unrecognized: TargetAnalysis | null = null,
): TargetAnalysis | null {
  const target = rawTarget.replaceAll('$', '');
  const cells =
    /^([a-z]{1,2})([0-9]+)(?::([a-z]{1,2})([0-9]+))?$/i.exec(target);
  if (cells) {
    const startColumn = columnNumber(cells[1]!);
    const startRow = Number(cells[2]);
    const endColumn =
      cells[3] === undefined ? startColumn : columnNumber(cells[3]);
    const endRow = cells[4] === undefined ? startRow : Number(cells[4]);
    if (
      !Number.isSafeInteger(startRow) ||
      startRow < 1 ||
      startRow > MAX_SOCIALCALC_ROW ||
      !Number.isSafeInteger(endRow) ||
      endRow < 1 ||
      endRow > MAX_SOCIALCALC_ROW
    ) {
      return null;
    }
    return {
      work: core.rectangle(startRow, startColumn, endRow, endColumn),
      startRow,
      startColumn,
      endRow,
      endColumn,
    };
  }

  const rows = /^([0-9]+)(?::([0-9]+))?$/.exec(target);
  if (rows) {
    const startRow = Number(rows[1]);
    const endRow = rows[2] === undefined ? startRow : Number(rows[2]);
    if (
      !Number.isSafeInteger(startRow) ||
      startRow < 1 ||
      startRow > MAX_SOCIALCALC_ROW ||
      !Number.isSafeInteger(endRow) ||
      endRow < 1 ||
      endRow > MAX_SOCIALCALC_ROW
    ) {
      return null;
    }
    return {
      work: core.span(startRow, endRow),
      startRow,
      startColumn: 1,
      endRow,
      endColumn: 1,
    };
  }

  const columns = /^([a-z]{1,2})(?::([a-z]{1,2}))?$/i.exec(target);
  if (columns) {
    const startColumn = columnNumber(columns[1]!);
    const endColumn =
      columns[2] === undefined ? startColumn : columnNumber(columns[2]);
    return {
      work: core.span(startColumn, endColumn),
      startRow: 1,
      startColumn,
      endRow: 1,
      endColumn,
    };
  }

  // SocialCalc does not resolve defined names in command targets. ParseRange
  // and coordToCr read whatever token they are given and skip characters they
  // do not know, so `A1:@ZZ1048576` executes as A1:ZZ1048576. A target that
  // cannot be bounded lexically is therefore never free.
  return unrecognized;
}

function declaredArea(dimensions: SheetDimensions): number {
  return dimensions.rows * dimensions.columns;
}

/** Allow legacy oversized sheets to shrink/edit, but never grow their area. */
function canResize(
  dimensions: SheetDimensions,
  rows: number,
  columns: number,
): boolean {
  return core.fits(declaredArea(dimensions), rows * columns, MAX_SHEET_CELLS);
}

function setDimensions(
  dimensions: MutableDimensions,
  rows: number,
  columns: number,
): boolean {
  if (!canResize(dimensions, rows, columns)) return false;
  dimensions.rows = rows;
  dimensions.columns = columns;
  return true;
}

function expandForTarget(
  dimensions: MutableDimensions,
  target: TargetAnalysis,
): boolean {
  if (target.endRow === 0 || target.endColumn === 0) return true;
  return setDimensions(
    dimensions,
    Math.max(dimensions.rows, target.startRow, target.endRow),
    Math.max(dimensions.columns, target.startColumn, target.endColumn),
  );
}

/**
 * Charge one command to both budgets, or return null to refuse all of it.
 * The sheet is measured at its high-water mark: a later `set sheet lastrow 1`
 * shrinks the declared area but keeps every cell the batch has stored.
 */
export function advanceBudget(
  budget: CommandBudget,
  cost: CommandCost,
): CommandBudget | null {
  const range = core.charge(budget.range, cost.work, MAX_COMMAND_RANGE_WORK);
  const size = core.highWater(
    budget.size + cost.names, cost.area, MAX_COMMAND_SHEET_WORK,
  );
  const sheet = core.charge(
    budget.sheet, cost.wholeSheet ? size : 0, MAX_COMMAND_SHEET_WORK,
  );
  return range <= MAX_COMMAND_RANGE_WORK && sheet <= MAX_COMMAND_SHEET_WORK
    ? { range, sheet, size }
    : null;
}

/** Work to charge and declared dimensions to commit for one paste. */
export interface PastePlan {
  readonly work: number;
  readonly rows: number;
  readonly columns: number;
}

/**
 * Decide one paste without changing any state; null refuses all of it.
 * SocialCalc tiles the clipboard over the destination range: on each axis it
 * writes the larger of the two extents, starting from the destination's first
 * corner.
 */
export function planPaste(
  dimensions: SheetDimensions,
  remaining: number,
  destination: TargetAnalysis,
  clipboard: TargetAnalysis,
): PastePlan | null {
  const height = core.tiled(
    destination.startRow, destination.endRow,
    clipboard.startRow, clipboard.endRow,
  );
  const width = core.tiled(
    destination.startColumn, destination.endColumn,
    clipboard.startColumn, clipboard.endColumn,
  );
  const work = core.pasteCharge(height, width, remaining);
  if (work === 0) return null;
  const rows = Math.max(
    dimensions.rows,
    core.pasteEnd(destination.startRow, height),
  );
  const columns = Math.max(
    dimensions.columns,
    core.pasteEnd(destination.startColumn, width),
  );
  return canResize(dimensions, rows, columns) ? { work, rows, columns } : null;
}

/**
 * Range declared by a `loadclipboard` save, read the way `paste` reads it:
 * decodeFromSave, then ParseSheetSave's last `copiedfrom:<from>:<to>` record
 * handed to ParseRange, which takes a missing range as A1:A1. `\b` stays as
 * it is: cell text may carry millions of them, and a range is free of backslashes decoded or not.
 */
function parseClipboardRange(line: string): TargetAnalysis | null {
  const save = line
    .slice(line.indexOf(' ') + 1)
    .replace(/\\c/g, ':')
    .replace(/\\n/g, '\n');
  let found = analyzeTarget('A1');
  for (const record of save.split(/\r\n|\n/)) {
    const parts = record.split(':');
    if (parts[0] !== 'copiedfrom') continue;
    found = analyzeTarget(`${parts[1]}:${parts[2]}`);
    if (found === null || found.work > MAX_SHEET_CELLS) return null;
  }
  return found;
}

function boundedStructuralSheet(dimensions: MutableDimensions): boolean {
  return declaredArea(dimensions) <= MAX_SHEET_CELLS;
}

/**
 * Return false when command arguments or their resulting declared dimensions
 * can statically expand beyond limits. Callers handling an existing room must
 * pass its current dimensions so separate command batches cannot bypass the
 * product bound one axis at a time.
 */
export function isCommandBatchWithinLimits(
  command: string,
  initial?: SheetDimensions,
): boolean {
  const dimensions: MutableDimensions = {
    rows: initialDimension(initial?.rows),
    columns: initialDimension(initial?.columns),
  };
  let setChars = 0;
  let budget: CommandBudget = {
    range: 0,
    sheet: 0,
    size: Math.max(initial?.entries ?? 0, declaredArea(dimensions)),
  };
  let clipboard: TargetAnalysis | null = null;
  // Upper bound on what the batch itself has stored; `set sheet` declares a
  // smaller area but removes nothing.
  const written: MutableDimensions = { rows: 1, columns: 1 };
  let saved: SheetDimensions | undefined;
  const coverSavedArea = (): boolean => {
    saved ??= initial?.saved?.() ?? written;
    dimensions.rows = Math.max(dimensions.rows, written.rows, saved.rows);
    dimensions.columns = Math.max(dimensions.columns, written.columns, saved.columns);
    return boundedStructuralSheet(dimensions);
  };
  let payloadChars = 0;

  for (const line of command.split('\n')) {
    const parts = line.split(' ', 3);
    // `String.prototype.split` always yields at least one element, so the
    // verb needs no default — the argument positions do.
    const verb = parts[0]!;
    const first = parts[1] ?? '';
    const second = parts[2] ?? '';
    // SocialCalc turns the whole remainder of a `set sheet` line into the
    // number, so the model reads that remainder rather than a single word.
    const rest = line.slice(verb.length + first.length + second.length + 3);
    let work = 0;
    let names = 0;
    let wholeSheet = WHOLE_SHEET_VERBS.includes(verb);
    switch (verb) {
      case 'set': {
        // SocialCalc matches `sheet` and its attribute names exactly. Any
        // other spelling is a no-op there, so folding case here would let
        // `set sheet LASTROW 1` shrink this model while the engine keeps its
        // real dimensions.
        if (first === 'sheet') {
          const dimension = second;
          if (dimension === 'lastrow') {
            if (!isValidDimension(rest, MAX_SOCIALCALC_ROW)) return false;
            if (
              !setDimensions(
                dimensions,
                Math.max(1, Number(rest)),
                dimensions.columns,
              )
            ) {
              return false;
            }
          } else if (dimension === 'lastcol') {
            if (!isValidDimension(rest, MAX_SOCIALCALC_COL)) return false;
            if (
              !setDimensions(
                dimensions,
                dimensions.rows,
                Math.max(1, Number(rest)),
              )
            ) {
              return false;
            }
          } else if (
            dimension === 'usermaxrow' &&
            !isValidDimension(rest, MAX_SOCIALCALC_ROW)
          ) {
            return false;
          } else if (
            dimension === 'usermaxcol' &&
            !isValidDimension(rest, MAX_SOCIALCALC_COL)
          ) {
            return false;
          } else if (
            dimension === 'defaulttextvalueformat' ||
            dimension === 'defaultnontextvalueformat'
          ) {
            // A default value format drops every cell's cached display string.
            wholeSheet = true;
          }
          break;
        }
        // SocialCalc's `set` matches its target against anchored coordinate
        // patterns and ignores any other token, so unrecognized names cost 0.
        // Whole-row height/hide and whole-column width/hide still extend the
        // canonical sheet rectangle and count toward sheet dimensions.
        const target = analyzeTarget(first, OPAQUE_TARGET);
        if (target === null || !expandForTarget(dimensions, target)) return false;
        work = target.work;
        setChars += target.work * line.length;
        if (setChars > MAX_COMMAND_SET_CHARS) return false;
        if (!STYLE_TABLE_ATTRIBUTES.has(second)) {
          payloadChars += target.work * (line.length - verb.length - first.length - second.length);
          if (payloadChars > MAX_COMMAND_PAYLOAD_CHARS) return false;
        }
        break;
      }
      case 'copy': {
        const target = analyzeTarget(first);
        if (target === null) return false;
        work = target.work;
        clipboard = target;
        break;
      }
      case 'loadclipboard':
        clipboard = parseClipboardRange(line);
        if (clipboard === null) return false;
        break;
      case 'paste': {
        const destination = analyzeTarget(first);
        // A server clipboard is isolate-global and non-durable. Requiring the
        // same batch to establish it prevents cross-room/stale clipboard use.
        if (destination === null || clipboard === null) return false;
        const plan = planPaste(
          dimensions,
          MAX_COMMAND_RANGE_WORK - budget.range,
          destination,
          clipboard,
        );
        if (plan === null) return false;
        work = plan.work;
        dimensions.rows = plan.rows;
        dimensions.columns = plan.columns;
        break;
      }
      case 'insertrow':
      case 'insertcol': {
        if (!coverSavedArea()) return false;
        const target = analyzeTarget(first);
        if (target === null || !expandForTarget(dimensions, target)) return false;
        work = target.work;
        const insertingRows = verb === 'insertrow';
        const targetRows = core.span(target.startRow, target.endRow);
        const targetColumns = core.span(target.startColumn, target.endColumn);
        if (
          !setDimensions(
            dimensions,
            dimensions.rows + (insertingRows ? targetRows : 0),
            dimensions.columns + (insertingRows ? 0 : targetColumns),
          )
        ) {
          return false;
        }
        break;
      }
      case 'deletecol':
      case 'deleterow': {
        if (!coverSavedArea()) return false;
        const target = analyzeTarget(first);
        // SocialCalc shifts by `start - end - 1` without ordering the corners,
        // so a reversed range adds rows/columns (`deleterow A284:A1` inserts
        // 282) that this model never sees.
        if (
          target === null ||
          (verb === 'deleterow'
            ? target.endRow < target.startRow
            : target.endColumn < target.startColumn) ||
          !expandForTarget(dimensions, target)
        ) {
          return false;
        }
        work = target.work;
        break;
      }
      case 'movepaste':
      case 'moveinsert': {
        if (verb.toLowerCase() === 'moveinsert' && !boundedStructuralSheet(dimensions)) {
          return false;
        }
        const source = analyzeTarget(first);
        // The destination goes to coordToCr alone, which skips the colon and
        // reads a range as one coordinate (`A1:Z9` is AZ19).
        const destination = second.includes(':') ? null : analyzeTarget(second);
        if (
          source === null ||
          destination === null ||
          !expandForTarget(dimensions, source)
        ) {
          return false;
        }
        work = source.work;
        const rows = core.span(source.startRow, source.endRow);
        const columns = core.span(source.startColumn, source.endColumn);
        if (
          !setDimensions(
            dimensions,
            Math.max(
              dimensions.rows,
              core.pasteEnd(destination.startRow, rows),
            ),
            Math.max(
              dimensions.columns,
              core.pasteEnd(destination.startColumn, columns),
            ),
          )
        ) {
          return false;
        }
        if (
          verb === 'moveinsert' &&
          !setDimensions(
            dimensions,
            dimensions.rows + rows,
            dimensions.columns + columns,
          )
        ) {
          return false;
        }
        break;
      }
      case 'merge':
      case 'unmerge':
      case 'erase':
      case 'cut':
      case 'fillright':
      case 'filldown':
      case 'sort': {
        const target = analyzeTarget(first);
        if (target === null || !expandForTarget(dimensions, target)) return false;
        work = target.work;
        // `sort` goes on with up to four `<column> <direction>` pairs and
        // looks up the cell `<column><row>` for every row of the range, so a
        // key that is not a column multiplies its own length by the rows.
        if (verb === 'sort') {
          const keys = line.split(' ', 10);
          for (let index = 2; index < keys.length; index += 2) {
            if (!/^[a-z]{0,2}$/i.test(keys[index]!)) return false;
          }
        }
        // SocialCalc's `cut` saves its range to the clipboard before erasing
        // it, exactly as `copy` does, so a later `paste` expands this range.
        if (verb === 'cut') clipboard = target;
        break;
      }
      case 'name':
        // A definition is one more entry for structural verbs to rewrite.
        names = 1;
        break;
      case 'pane': {
        const kind = first.toLowerCase();
        if (
          kind === 'row' &&
          !isValidDimension(second, MAX_SOCIALCALC_ROW)
        ) {
          return false;
        }
        if (
          kind === 'col' &&
          !isValidDimension(second, MAX_SOCIALCALC_COL)
        ) {
          return false;
        }
        break;
      }
      default:
        break;
    }
    const next = advanceBudget(
      budget,
      { work, names, area: declaredArea(dimensions), wholeSheet },
    );
    if (next === null) return false;
    budget = next;
    if (verb !== "set" || first !== "sheet") {
      written.rows = Math.max(written.rows, dimensions.rows);
      written.columns = Math.max(written.columns, dimensions.columns);
    }
  }

  return true;
}

/**
 * Bound the rectangle SocialCalc is about to serialize. Canonicalization
 * derives it from the sheet's content rather than from the declared
 * dimensions the command preflight tracks, and the save visits every
 * coordinate in it, so this has to hold before the save is created rather
 * than be discovered from its `sheet:c:r` line afterwards.
 */
export function isSaveAreaWithinLimits(
  dimensions: SheetDimensions,
  maxArea = MAX_SHEET_CELLS,
): boolean {
  return dimensions.rows * dimensions.columns <= maxArea;
}

/**
 * Validate both the declared dimensions and the coordinates SocialCalc will
 * use when it next serializes a save. A small `sheet:c/r` claim cannot hide a
 * distant cell or row/column setting: canonicalization expands the sheet to
 * include those records, even if the command being applied is innocuous.
 */
export function isSnapshotWithinSheetLimits(
  snapshot: string,
  maxArea = MAX_SHEET_CELLS,
): boolean {
  let declaredRows = 1;
  let declaredColumns = 1;
  let actualRows = 1;
  let actualColumns = 1;
  // Records are the lines SocialCalc's ParseSheetSave sees: it splits on LF
  // or CRLF only, so a bare CR inside a field stays on the same record line.
  for (const record of snapshot.matchAll(/(?:^|\n)(cell|row|col|sheet):([^\n]*)/g)) {
    const kind = record[1]!;
    const payload = record[2]!.replace(/\r$/, '');
    if (kind === 'sheet') {
      // A bare `sheet:` is the default for an empty sheet. Other sheet
      // records must begin with the canonical c/r pair.
      if (payload.length === 0) continue;
      const dimensions = /^c:(\d+):r:(\d+)(?::|$)/.exec(payload);
      if (dimensions === null) return false;
      // The rest of the line is name:value fields as well, and a later `c`
      // or `r` replaces the leading one, so that pair must be the only one.
      const fields = payload.split(':');
      for (let i = 4; i < fields.length; i += 2) {
        if (fields[i] === 'c' || fields[i] === 'r') return false;
      }
      const columns = Number(dimensions[1]);
      const rows = Number(dimensions[2]);
      if (
        !Number.isSafeInteger(columns) ||
        columns < 1 ||
        columns > MAX_SOCIALCALC_COL ||
        !Number.isSafeInteger(rows) ||
        rows < 1 ||
        rows > MAX_SOCIALCALC_ROW
      ) return false;
      // The engine loads the `sheet:` record of the sheet part only, and a row
      // or column edit then grows it to content that a different record
      // covered: the widest and the tallest claim are bounded as one area.
      declaredColumns = Math.max(declaredColumns, columns);
      declaredRows = Math.max(declaredRows, rows);
      if (declaredRows * declaredColumns > maxArea) return false;
      continue;
    }

    const coordinate = payload.split(':', 1)[0]!;
    if (kind === 'row') {
      if (!/^[1-9][0-9]*$/.test(coordinate)) return false;
      const row = Number(coordinate);
      if (!Number.isSafeInteger(row) || row > MAX_SOCIALCALC_ROW) return false;
      actualRows = Math.max(actualRows, row);
    } else {
      const parsed = kind === 'cell'
        ? /^([A-Za-z]{1,2})([1-9][0-9]*)$/.exec(coordinate)
        : /^([A-Za-z]{1,2})$/.exec(coordinate);
      if (parsed === null) return false;
      const column = columnNumber(parsed[1]!);
      actualColumns = Math.max(actualColumns, column);
      if (kind === 'cell') {
        const row = Number(parsed[2]);
        if (!Number.isSafeInteger(row) || row > MAX_SOCIALCALC_ROW) return false;
        actualRows = Math.max(actualRows, row);
      }
    }
    if (actualRows * actualColumns > maxArea) return false;
  }
  // Empty/log-only rooms legitimately have no sheet line. In that case the
  // parser's implicit 1x1 dimensions still constrain any saved coordinates.
  return actualRows <= declaredRows && actualColumns <= declaredColumns;
}

/**
 * Cap the formula text of a save before it is stored as a new room. A sheet
 * that loads with more than the cap is allowed by the engine to stay that
 * large, so an oversized save would make its own size the room's limit.
 */
export function isSnapshotWithinFormulaLimit(snapshot: string): boolean {
  // `vtf:<type>:<value>:<formula>`. The match consumes the marker alone, so
  // the fields after a value that happens to read `vtf` are still examined.
  const formulaField = /:vtf(?=:[^:\n]*:[^:\n]*:([^:\n]*))/g;
  let chars = 0;
  let match: RegExpExecArray | null;
  while ((match = formulaField.exec(snapshot)) !== null) {
    // Each save escape decodes to one character; a CRLF's CR is not loaded.
    chars += match[1]!.replace(/\\[cnb]/g, ' ').replace(/\r$/, '').length;
    if (chars > MAX_SHEET_FORMULA_CHARS) return false;
  }
  return true;
}

/**
 * Entries a stored save gives whole-sheet verbs to walk: its declared area,
 * which contains every saved cell and row or column setting, plus its named
 * ranges.
 */
export function storedSnapshotEntries(snapshot: string): number {
  let area = 0;
  let names = 0;
  for (const match of snapshot.matchAll(/(?:^|\n)(?:name:|sheet:c:(\d+):r:(\d+)(?=[:\r\n]|$))/g)) {
    if (match[1] === undefined) names += 1;
    else {
      const count = Number(match[1]) * Number(match[2]);
      if (!Number.isSafeInteger(count)) return MAX_COMMAND_SHEET_WORK + 1;
      area = Math.max(area, count);
    }
  }
  return area + names;
}

/** Permit existing oversized rooms to keep editing within their old area. */
export function storedSnapshotAreaLimit(snapshot: string): number {
  let area = MAX_SHEET_CELLS;
  for (const match of snapshot.matchAll(/(?:^|\n)sheet:c:(\d+):r:(\d+)(?=[:\r\n]|$)/g)) {
    area = Math.max(MAX_SHEET_CELLS, Math.min(Number(match[1]) * Number(match[2]), MAX_LEGACY_SHEET_CELLS));
  }
  return area;
}
