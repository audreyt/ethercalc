import type * as XLSX from '@e965/xlsx';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { core as raw } from '#sheet-core';
import { buildMultiSheetImport, prepareAppendImportPlan } from '../src/lib/multi-sheet-import.ts';
import { core } from '../src/lib/sheet-core.ts';
import {
  enforceActualImportArchiveLimit,
  ImportArchiveTooLargeError,
  ImportDimensionsTooLargeError,
  ImportTooLargeError,
} from '../src/lib/xlsx-import.ts';

// WebAssembly exports are immutable. Copy the real functions so one fault at a
// time can be injected on the JS side.
vi.mock('#sheet-core', async (original) => {
  const module = await original<typeof import('#sheet-core')>();
  return { core: { ...module.core } };
});

afterEach(() => { vi.restoreAllMocks(); });

type Merge = { s: { r: number; c: number }; e: { r: number; c: number } };
type Sheet = Record<string, unknown>;

const merge = (r1: number, c1: number, r2: number, c2: number): Merge =>
  ({ s: { r: r1, c: c1 }, e: { r: r2, c: c2 } });

/** Visit every position of every merge, as the replay does. No area formula. */
function visits(merges: readonly Merge[]): number {
  let count = 0;
  for (const { s, e } of merges) {
    for (let r = Math.min(s.r, e.r); r <= Math.max(s.r, e.r); r++) {
      for (let c = Math.min(s.c, e.c); c <= Math.max(s.c, e.c); c++) count++;
    }
  }
  return count;
}

const mergedSheet = (merges: readonly Merge[]): Sheet =>
  ({ '!ref': 'A1', '!merges': merges, A1: { t: 'n', v: 1 } });
const sparseSheet = (rows: number): Sheet =>
  ({ '!ref': `A1:A${rows}`, A1: { t: 'n', v: 1 }, [`A${rows}`]: { t: 'n', v: 2 } });

function reader(sheets: readonly Sheet[]): typeof XLSX.read {
  const names = sheets.map((_, i) => `S${i + 1}`);
  return (() => ({
    SheetNames: names,
    Sheets: Object.fromEntries(names.map((name, i) => [name, sheets[i]])),
  })) as unknown as typeof XLSX.read;
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

type ImportMode = 'append' | 'replace';

/** One workbook door: append (`prepareAppendImportPlan`) or replace (`buildMultiSheetImport`). */
function refusal(mode: ImportMode, sheets: readonly Sheet[], textLimit?: number): unknown {
  const read = reader(sheets);
  return mode === 'append'
    ? caught(() => prepareAppendImportPlan(new Uint8Array(), 'xlsx', undefined, read, textLimit))
    : caught(() => buildMultiSheetImport(new Uint8Array(), 'room', read, 1, textLimit));
}

const IMPORT_MODES = ['append', 'replace'] as const;
const doorOutcomes = new Map<string, { append?: unknown; replace?: unknown }>();

/**
 * Run one door and, once both doors for this case have been recorded, require
 * the same full error (or the same null success) that the old combined helper
 * asserted with `expect(replace).toEqual(append)`.
 */
function agreedRefusal(
  key: string,
  mode: ImportMode,
  sheets: readonly Sheet[],
  textLimit?: number,
): unknown {
  const pair = doorOutcomes.get(key) ?? {};
  doorOutcomes.set(key, pair);
  if (!(mode in pair)) pair[mode] = refusal(mode, sheets, textLimit);
  if ('append' in pair && 'replace' in pair) {
    expect(pair.replace).toEqual(pair.append);
  }
  return pair[mode];
}

describe('workbook merge budget', () => {
  // The first sheet repeats one block; the second overlaps two others.
  const block = merge(0, 0, 249, 199);
  const sheets = [[block, block], [merge(0, 0, 249, 199), merge(449, 299, 200, 100)]];

  it('charges overlapping and repeated merges in full, up to the exact ceiling', () => {
    expect(sheets.map(visits)).toEqual([100_000, 100_000]);
  });

  it.each(IMPORT_MODES)('accepts overlapping and repeated merges at the exact ceiling (%s)', (mode) => {
    expect(agreedRefusal('merge-ceiling', mode, sheets.map(mergedSheet))).toBeNull();
  });

  it.each(IMPORT_MODES)('refuses one more merged position, on whichever sheet it lies (%s)', (mode) => {
    const extra = merge(5, 5, 5, 5);
    for (const [index, over] of [
      [[...sheets[0]!, extra], sheets[1]!],
      [sheets[0]!, [extra, ...sheets[1]!]],
      [...sheets, [extra]],
    ].entries()) {
      const error = agreedRefusal(`merge-over-${index}`, mode, over.map(mergedSheet));
      expect(error).toBeInstanceOf(ImportTooLargeError);
      expect((error as ImportTooLargeError).cellCount).toBe(visits(over.flat()));
    }
  });
});

describe('workbook refusal order', () => {
  const merged = mergedSheet(Array.from({ length: 5 }, () => merge(0, 0, 249, 199)));
  const sparse = Array.from({ length: 10 }, () => sparseSheet(200_000));
  const text: Sheet = { '!ref': 'A1', A1: { t: 's', v: 'x'.repeat(9) } };

  it.each(IMPORT_MODES)('accepts sparse sheets whose combined extent is exactly the grid ceiling (%s)', (mode) => {
    expect(agreedRefusal('sparse-ceiling', mode, sparse)).toBeNull();
  });

  it.each(IMPORT_MODES)('refuses one more sparse sheet past the grid ceiling (%s)', (mode) => {
    const error = agreedRefusal('sparse-over', mode, [...sparse, { '!ref': 'A1', A1: { t: 'n', v: 1 } }]);
    expect(error).toBeInstanceOf(ImportDimensionsTooLargeError);
    expect((error as ImportDimensionsTooLargeError).rows).toBe(2_000_001);
  });

  // Building 100,001 cells is the expensive part of the cells-first fixture.
  // Cache one sheet and reuse it so append and replace stay independent tests.
  let cachedHalf: Sheet | undefined;
  const halfCells = (): Sheet => {
    cachedHalf ??= Object.fromEntries(
      Array.from({ length: 100_001 }, (_, i) => [`A${i + 1}`, { t: 'n', v: 1 }]),
    );
    return cachedHalf;
  };
  const cellsFirstSheets = (): Sheet[] => {
    const half = halfCells();
    return [half, half, merged, text, ...sparse];
  };

  it.each(IMPORT_MODES)('names cells before merges, text, and grid positions (%s)', (mode) => {
    expect(agreedRefusal('cells-first', mode, cellsFirstSheets(), 8)).toEqual(
      new ImportTooLargeError(200_002 + 1 + 1 + 20),
    );
  });

  it.each(IMPORT_MODES)('names merges before text and grid positions (%s)', (mode) => {
    expect(agreedRefusal('merges-first', mode, [merged, text, ...sparse], 8)).toEqual(
      new ImportTooLargeError(250_000),
    );
  });

  it.each(IMPORT_MODES)('names text before grid positions (%s)', (mode) => {
    const error = agreedRefusal('text-first', mode, [text, ...sparse], 8);
    expect(error).toBeInstanceOf(ImportArchiveTooLargeError);
    expect(error).toMatchObject({ byteCount: 9, limit: 8 });
  });

  it.each(IMPORT_MODES)('names grid positions once cells, merges, and text fit (%s)', (mode) => {
    expect(agreedRefusal('grid-first', mode, [text, ...sparse], 9)).toBeInstanceOf(
      ImportDimensionsTooLargeError,
    );
  });

  it.each(IMPORT_MODES)('accepts a text cell that exactly meets the text ceiling (%s)', (mode) => {
    expect(agreedRefusal('text-ceiling', mode, [text], 9)).toBeNull();
  });
});

describe('ODS repetition budget', () => {
  const row = (rows: number, ...widths: number[]): string =>
    `<table:table-row table:number-rows-repeated="${rows}">` +
    widths.map((n) => `<table:table-cell table:number-columns-repeated="${n}"/>`).join('') +
    '</table:table-row>';
  const fods = (...tables: string[]): Uint8Array => new TextEncoder().encode(
    '<office:document>' +
    tables.map((rows) => `<table:table>${rows}</table:table>`).join('') +
    '</office:document>',
  );

  it('accepts the exact ceiling, however the repetition is split', () => {
    for (const tables of [
      [row(200_000)],
      [row(100_000, 2)],
      [row(60_000, 1, 1) + row(40_000, 2)],
      [row(99_999, 2), row(1, 1), row(1)],
    ]) {
      expect(() => enforceActualImportArchiveLimit(fods(...tables)), tables.join()).not.toThrow();
    }
  });

  it('refuses one more position, including a blank row, before the reader runs', () => {
    const read = vi.fn(() => { throw new Error('the reader ran'); }) as unknown as typeof XLSX.read;
    for (const [tables, rows, columns] of [
      [[row(200_000), row(1)], 1, 1],
      [[row(100_000, 2), row(1, 1)], 1, 1],
      [[row(100_000, 2) + row(1)], 100_001, 2],
      // Few positions, but the rectangle they span is too large.
      [[row(1000) + row(1, 200)], 1001, 200],
    ] as const) {
      const bytes = fods(...tables);
      for (const error of [
        caught(() => buildMultiSheetImport(bytes, 'room', read)),
        caught(() => prepareAppendImportPlan(bytes, 'fods', undefined, read)),
      ]) {
        expect(error, tables.join()).toBeInstanceOf(ImportDimensionsTooLargeError);
        expect(error).toMatchObject({ rows, columns });
      }
    }
    expect(read).not.toHaveBeenCalled();
  });
});

describe('workbook scalar boundary', () => {
  const none = { cells: 0, merged: 0, text: 0, grid: 0 };
  const caps = { cells: 5, text: 5, grid: 5 };

  it('never wraps a total beyond u32 or the safe integers below a cap', () => {
    for (const total of [6, 2 ** 32, 2 ** 53, 2 ** 64, Infinity, NaN]) {
      expect(core.workbookRefusal({ ...none, cells: total }, caps)).toBe(1);
      expect(core.workbookRefusal({ ...none, merged: total }, caps)).toBe(2);
      expect(core.workbookRefusal({ ...none, text: total }, caps)).toBe(3);
      expect(core.workbookRefusal({ ...none, grid: total }, caps)).toBe(4);
    }
    const large = { cells: 5, text: 2 ** 40, grid: 5 };
    expect(core.workbookRefusal({ ...none, text: 2 ** 40 }, large)).toBe(0);
    expect(core.workbookRefusal({ ...none, text: 2 ** 40 + 1 }, large)).toBe(3);
  });

  it('rejects invalid caps and runs before narrowing them', () => {
    for (const value of [-1, 0.5, NaN, Infinity, 2 ** 53]) {
      expect(() => core.workbookRefusal(none, { ...caps, cells: value })).toThrow(RangeError);
      expect(() => core.workbookRefusal(none, { ...caps, text: value })).toThrow(RangeError);
      expect(() => core.workbookRefusal(none, { ...caps, grid: value })).toThrow(RangeError);
      expect(() => core.repeated(value, 1, 1)).toThrow(RangeError);
      expect(() => core.repeated(0, value, 1)).toThrow(RangeError);
      expect(() => core.repeated(0, 1, value)).toThrow(RangeError);
    }
    expect(() => core.repeated(0, 0, 1)).toThrow(RangeError);
    expect(() => core.repeated(0, 1, 703)).toThrow(RangeError);
    expect(core.repeated(0xffff_ffff, 0xffff_ffff, 702)).toBe(0xffff_ffff * 703);
  });

  it('does not admit a workbook on an unknown tag or an undercharged run', () => {
    vi.spyOn(raw, 'workbook_refusal').mockReturnValue(5);
    const append = refusal('append', [sparseSheet(2)]);
    const replace = refusal('replace', [sparseSheet(2)]);
    expect(replace).toEqual(append);
    expect(append).toBeInstanceOf(RangeError);
    expect(replace).toBeInstanceOf(RangeError);
    vi.spyOn(raw, 'repeated').mockReturnValue(0);
    const blank = '<office:document><table:table><table:table-row/></table:table></office:document>';
    expect(() => enforceActualImportArchiveLimit(new TextEncoder().encode(blank))).toThrow(RangeError);
  });
});
