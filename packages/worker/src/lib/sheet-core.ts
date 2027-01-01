import { core as wasm } from '#sheet-core';

/** SocialCalc supports A..ZZ. The scheduler uses the same row ceiling. */
export const MAX_SOCIALCALC_COL = 702;
export const MAX_SOCIALCALC_ROW = 1_048_576;

// JS silently narrows Wasm i32 arguments. Check the original numbers, not
// the coerced values. Also reject non-integral/invalid results before they
// become loop bounds or charges against a work budget.
function integer(n: number, min: number, max: number): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new RangeError('Invalid sheet kernel scalar');
  }
  return n;
}

function axis(n: number): number {
  return integer(n, 0, MAX_SOCIALCALC_ROW);
}
function column(n: number): number {
  return integer(n, 0, MAX_SOCIALCALC_COL);
}
function ascii(n: number): number {
  return integer(n, 65, 90);
}
// Any amount past the cap is refused alike. Stop there, so that a legacy
// sheet's area, which can exceed 2^53, never narrows into an affordable one.
function saturated(n: number, cap: number): number {
  const refused = integer(cap, 0, 0xffff_fffe) + 1;
  return integer(Math.min(n, refused), 0, refused);
}
function count(n: number): number {
  return integer(n, 0, 0xffff_ffff);
}
function textEvent(n: number): number {
  return integer(n, 0, 5);
}

/** The next count carries over or restarts from zero, then may grow by one. */
export interface CountStep {
  readonly carries: boolean;
  readonly grows: boolean;
}

/** What one delimiter event does to the text scanner. */
export interface TextStep {
  readonly consumed: number;
  readonly fromUnquoted: boolean;
  readonly fromQuoted: boolean;
  readonly columns: CountStep;
  readonly field: CountStep;
}

// AnTT proves that these two samples reconstruct every count for both rules
// (text_columns_table_exact and text_field_table_exact). Check at runtime
// that each coefficient is a bit before the scanner relies on it.
function countStep(after: (count: number) => number, from: number): CountStep {
  const first = after(from);
  const carried = integer(after(from + 1) - first, 0, 1);
  const grown = integer(first - carried * from, 0, 1);
  return { carries: carried === 1, grows: grown === 1 };
}

/** The only Worker view of the scalar ABI. No memory or storage operations. */
export const core = {
  column(prefix: number, letter: number): number {
    const value = wasm.column(integer(prefix, 0, 0xffff_ffff), ascii(letter));
    return integer(value, prefix * 26 + 1, prefix * 26 + 26);
  },

  letters(index: number): number {
    const packed = wasm.letters(integer(index, 0, MAX_SOCIALCALC_COL - 1));
    if (index < 26) return ascii(packed);
    ascii(Math.floor(packed / 256));
    ascii(packed % 256);
    return packed;
  },

  span(a: number, b: number): number {
    return integer(wasm.span(axis(a), axis(b)), 1, MAX_SOCIALCALC_ROW);
  },

  rectangle(r1: number, c1: number, r2: number, c2: number): number {
    const area = wasm.rectangle(axis(r1), column(c1), axis(r2), column(c2));
    return integer(area, 1, MAX_SOCIALCALC_ROW * MAX_SOCIALCALC_COL);
  },

  tiled(a: number, b: number, c: number, d: number): number {
    return integer(wasm.tiled(axis(a), axis(b), axis(c), axis(d)), 1, MAX_SOCIALCALC_ROW);
  },

  pasteEnd(start: number, extent: number): number {
    const end = wasm.paste_end(axis(start), integer(extent, 1, MAX_SOCIALCALC_ROW));
    return integer(end, start, 2 * MAX_SOCIALCALC_ROW);
  },

  /** The whole cost of a tiled paste, or 0 if the remaining budget refuses it. */
  pasteCharge(rows: number, columns: number, remaining: number): number {
    const work = wasm.paste_charge(integer(rows, 1, MAX_SOCIALCALC_ROW),
      integer(columns, 1, MAX_SOCIALCALC_COL), integer(remaining, 0, 0xffff_ffff));
    return integer(work, 0, remaining);
  },

  /** Running total after some work. `cap + 1` means refused, and stays so. */
  charge(spent: number, work: number, cap: number): number {
    const before = saturated(spent, cap);
    return integer(wasm.charge(before, saturated(work, cap), cap), before, cap + 1);
  },

  /** Largest size seen so far, up to `cap + 1`. */
  highWater(previous: number, size: number, cap: number): number {
    const before = saturated(previous, cap);
    return integer(wasm.high_water(before, saturated(size, cap)), before, cap + 1);
  },

  // These are f64, not i32: products of legacy dimensions can exceed 2^53.
  // Retain their JS ordering. Only the literal success tag grants permission.
  fits(previous: number, proposed: number, cap: number): boolean {
    return Number.isInteger(previous) && previous >= 0 &&
      Number.isInteger(proposed) && proposed >= 0 &&
      Number.isSafeInteger(cap) && cap >= 0 &&
      wasm.fits(previous, proposed, cap) === 1;
  },

  gridFits(rows: number, cols: number, rowCap: number, colCap: number, areaCap: number): boolean {
    return rowCap >= 0 && colCap >= 0 && areaCap >= 0 &&
      wasm.grid_fits(integer(rows, 1, 0xffff_ffff), integer(cols, 1, 0xffff_ffff),
        rowCap, colCap, areaCap) === 1;
  },

  /** Positions charged so far, plus a run of `rows` copies of a row. */
  repeated(spent: number, rows: number, cols: number): number {
    const value = wasm.repeated(integer(spent, 0, 0xffff_ffff), integer(rows, 1, 0xffff_ffff), column(cols));
    return integer(value, spent + rows, spent + rows * MAX_SOCIALCALC_COL);
  },

  /**
   * The first exhausted workbook budget: 0 none, 1 cells, 2 merged cells,
   * 3 text, 4 grid positions. Totals stay f64, so none can wrap below a cap.
   */
  workbookRefusal(
    totals: { readonly cells: number; readonly merged: number; readonly text: number; readonly grid: number },
    caps: { readonly cells: number; readonly text: number; readonly grid: number },
  ): number {
    const cap = (n: number): number => integer(n, 0, Number.MAX_SAFE_INTEGER);
    const refusal = wasm.workbook_refusal(totals.cells, totals.merged, totals.text, totals.grid,
      cap(caps.cells), cap(caps.text), cap(caps.grid));
    return integer(refusal, 0, 4);
  },

  // The scanner selects the current character by regex. Normalize an absent
  // lookahead explicitly rather than relying on NaN being converted to zero.
  delimiter(quoted: boolean, text: string, at: number): number {
    return wasm.delimiter(Number(quoted), text.charCodeAt(at), text.charCodeAt(at + 1) || 0);
  },

  // Transitions for one delimiter event. Each result must be a possible
  // successor of the original value, or the scan and its budgets stop.
  consumed(event: number): number {
    return integer(wasm.consumed(textEvent(event)), 1, 2);
  },

  quotedAfter(quoted: boolean, event: number): boolean {
    return integer(wasm.quoted_after(Number(quoted), textEvent(event)), 0, 1) === 1;
  },

  columnsAfter(columns: number, event: number): number {
    return integer(wasm.columns_after(count(columns), textEvent(event)), 1, columns + 1);
  },

  fieldAfter(size: number, event: number): number {
    return integer(wasm.field_after(count(size), textEvent(event)), 0, size + 1);
  },

  // All of the above, indexed by event. Reading them once per import keeps
  // the scan at one kernel call per delimiter.
  textSteps(): readonly TextStep[] {
    return [0, 1, 2, 3, 4, 5].map((event) => ({
      consumed: core.consumed(event),
      fromUnquoted: core.quotedAfter(false, event),
      fromQuoted: core.quotedAfter(true, event),
      columns: countStep((columns) => core.columnsAfter(columns, event), 1),
      field: countStep((size) => core.fieldAfter(size, event), 0),
    }));
  },

  finalRow(bytes: Uint8Array, quoted: boolean): boolean {
    const event = wasm.final_row(count(bytes.length), Number(quoted), bytes.at(-1) ?? 0);
    return integer(event, 0, 1) === 1;
  },

  /**
   * Whether wiping a room must preserve its tombstone (1) instead of calling
   * `storage.deleteAll()` (0). Access kinds: 0 absent, 1 public, 2 private,
   * 3 malformed/other. Only the literal `0` permits `deleteAll()`.
   */
  roomWipeMode(accessKind: number, hasAcl: boolean, hasParent: boolean): 0 | 1 {
    const mode = wasm.room_wipe_mode(
      integer(accessKind, 0, 3),
      Number(hasAcl),
      Number(hasParent),
    );
    return integer(mode, 0, 1) as 0 | 1;
  },

  /**
   * Whether a key of `keyKind` (0 data, 1 tombstone metadata, 2 `meta:updated_at`)
   * should be deleted during a wipe with `wipeMode`. Only `1` permits deletion.
   */
  wipeDeletesKey(wipeMode: 0 | 1, keyKind: number): boolean {
    const decision = wasm.wipe_deletes_key(
      integer(wipeMode, 0, 1),
      integer(keyKind, 0, 2),
    );
    return integer(decision, 0, 1) === 1;
  },

  /**
   * Image-destination request gate (ANT-2026-5S7H8BK6):
   * 0 pass-through, 1 serve static image asset, 2 deny (403 Forbidden).
   */
  imageRequestAction(isImageDest: boolean, assetOk: boolean, isImageMime: boolean): 0 | 1 | 2 {
    const action = wasm.image_request_action(
      Number(isImageDest),
      Number(assetOk),
      Number(isImageMime),
    );
    return integer(action, 0, 2) as 0 | 1 | 2;
  },

  /**
   * Whether copying a template must flatten untrusted formulas and constants
   * (public/unknown source copied to private target, ANT-2026-YTCUADOW).
   */
  privateCopySanitizeMode(sourceIsPrivate: boolean, targetIsPrivate: boolean): boolean {
    const decision = wasm.private_copy_sanitize_mode(
      Number(sourceIsPrivate),
      Number(targetIsPrivate),
    );
    return integer(decision, 0, 1) === 1;
  },
};
