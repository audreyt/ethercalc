import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { core as raw } from '#sheet-core';
import { core } from '../src/lib/sheet-core.ts';
import {
  isCommandBatchWithinLimits,
  MAX_COMMAND_RANGE_WORK,
  MAX_SHEET_CELLS,
  planPaste,
} from '../src/lib/command-limits.ts';

// Copy the real, immutable Wasm exports so a test can inject one fault.
vi.mock('#sheet-core', async (original) => {
  const module = await original<typeof import('#sheet-core')>();
  return { core: { ...module.core } };
});

afterEach(() => { vi.restoreAllMocks(); });

/** Corners in the order the user selected them. */
function range(startRow: number, startColumn: number, endRow = startRow, endColumn = startColumn) {
  return {
    work: core.rectangle(startRow, startColumn, endRow, endColumn),
    startRow, startColumn, endRow, endColumn,
  };
}

const empty = Object.freeze({ rows: 1, columns: 1 });

describe('planPaste', () => {
  it('tiles each axis separately, forward from the first selected corner', () => {
    // 2 rows x 3 columns of clipboard over 4 rows x 1 column.
    for (const clipboard of [range(5, 7, 6, 9), range(6, 9, 5, 7)]) {
      expect(planPaste(empty, 12, range(10, 4, 13, 4), clipboard))
        .toEqual({ work: 12, rows: 13, columns: 6 });
      // Selected backwards, the same block starts at row 13 instead.
      expect(planPaste(empty, 12, range(13, 4, 10, 4), clipboard))
        .toEqual({ work: 12, rows: 16, columns: 6 });
    }
  });

  it('never shrinks an axis the paste does not reach', () => {
    expect(planPaste({ rows: 50, columns: 2 }, 100, range(3, 4), range(1, 1)))
      .toEqual({ work: 1, rows: 50, columns: 4 });
  });

  it('spends the budget to equality and refuses the next cell', () => {
    const clipboard = range(1, 1, 400, 500);
    expect(planPaste(empty, MAX_SHEET_CELLS, range(1, 1), clipboard))
      .toEqual({ work: 200_000, rows: 400, columns: 500 });
    expect(planPaste(empty, MAX_SHEET_CELLS - 1, range(1, 1), clipboard)).toBeNull();
    expect(planPaste(empty, 0, range(1, 1), range(1, 1))).toBeNull();
    // The largest product must not wrap into an affordable one.
    expect(planPaste(empty, MAX_COMMAND_RANGE_WORK,
      range(1, 1), range(1, 1, 1_048_576, 702))).toBeNull();
  });

  it('refuses growth past the cap but edits an oversized sheet in place', () => {
    expect(planPaste(empty, 10, range(100_000, 2), range(1, 1)))
      .toEqual({ work: 1, rows: 100_000, columns: 2 });
    expect(planPaste(empty, 10, range(100_000, 2), range(1, 1, 2, 1))).toBeNull();

    for (const legacy of [
      { rows: 300_000, columns: 2 },
      { rows: Number.MAX_SAFE_INTEGER, columns: Number.MAX_SAFE_INTEGER },
    ]) {
      Object.freeze(legacy);
      expect(planPaste(legacy, 4, range(9, 1), range(1, 1, 2, 2)))
        .toEqual({ work: 4, ...legacy });
    }
    expect(planPaste({ rows: 300_000, columns: 2 }, 4, range(9, 2), range(1, 1, 2, 2)))
      .toBeNull();
    expect(planPaste({ rows: Number.MAX_SAFE_INTEGER, columns: 2 }, 4, range(9, 3), range(1, 1)))
      .toBeNull();
  });
});

describe('paste commands', () => {
  it('commits both the charge and the dimensions of an admitted paste', () => {
    const paste = 'loadclipboard copiedfrom\\cA1\\cB50000\npaste A1 all';
    expect(isCommandBatchWithinLimits(`${paste}\nerase A1:B50000 all`)).toBe(true);
    expect(isCommandBatchWithinLimits(`${paste}\nerase A1:B50000 all\nerase A1 all`)).toBe(false);
    expect(isCommandBatchWithinLimits(`${paste}\nset D1 value n 1`)).toBe(true);
    expect(isCommandBatchWithinLimits(`${paste}\nset E1 value n 1`)).toBe(false);
  });

  it('takes the decision from the shared kernel', () => {
    const paste = 'loadclipboard\npaste A1 all';
    expect(isCommandBatchWithinLimits(paste)).toBe(true);
    vi.spyOn(raw, 'paste_charge').mockReturnValueOnce(0);
    expect(isCommandBatchWithinLimits(paste)).toBe(false);
    vi.spyOn(raw, 'paste_end').mockReturnValueOnce(MAX_SHEET_CELLS + 1);
    expect(isCommandBatchWithinLimits(paste)).toBe(false);
  });
});

describe('paste scalar boundary', () => {
  it('rejects out-of-domain inputs before i32 narrowing', () => {
    for (const value of [-1, 0.5, NaN, Infinity, 2 ** 32]) {
      expect(() => core.pasteEnd(value, 1)).toThrow(RangeError);
      expect(() => core.pasteEnd(1, value)).toThrow(RangeError);
      expect(() => core.pasteCharge(value, 1, 1)).toThrow(RangeError);
      expect(() => core.pasteCharge(1, value, 1)).toThrow(RangeError);
      expect(() => core.pasteCharge(1, 1, value)).toThrow(RangeError);
    }
    expect(() => core.pasteEnd(1, 0)).toThrow(RangeError);
    expect(() => core.pasteCharge(0, 1, 1)).toThrow(RangeError);
    expect(() => core.pasteCharge(1, 0, 1)).toThrow(RangeError);
    expect(() => core.pasteCharge(1, 703, 1)).toThrow(RangeError);
    expect(core.pasteEnd(1_048_576, 1_048_576)).toBe(2_097_151);
    expect(core.pasteCharge(1_048_576, 702, 736_100_352)).toBe(736_100_352);
  });

  it('never accepts an overdraft or an end before the start', () => {
    for (const work of [-1, 1.5, NaN, 6]) {
      vi.spyOn(raw, 'paste_charge').mockReturnValueOnce(work);
      expect(() => core.pasteCharge(1, 1, 5)).toThrow(RangeError);
    }
    for (const end of [2, 3.5, NaN, Infinity]) {
      vi.spyOn(raw, 'paste_end').mockReturnValueOnce(end);
      expect(() => core.pasteEnd(3, 1)).toThrow(RangeError);
    }
  });
});
