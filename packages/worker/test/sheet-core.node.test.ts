import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { core as raw } from '#sheet-core';
import { core } from '../src/lib/sheet-core.ts';
import { isCommandBatchWithinLimits } from '../src/lib/command-limits.ts';
import { enforceTextImportLimits } from '../src/lib/multi-sheet-import.ts';
import { isSnapshotWithinSizeLimit } from '../src/lib/snapshot-storage.ts';
import { countWorksheetMergedCells, ImportDimensionsTooLargeError } from '../src/lib/xlsx-import.ts';

// WebAssembly exports are immutable. Copy the real functions and inject one
// fault at a time to exercise the JS side independently of the compiler.
vi.mock('#sheet-core', async (original) => {
  const module = await original<typeof import('#sheet-core')>();
  return { core: { ...module.core } };
});

afterEach(() => { vi.restoreAllMocks(); });

describe('sheet scalar boundary', () => {
  it('rejects out-of-domain inputs before i32 narrowing', () => {
    for (const value of [-1, 0.5, NaN, Infinity, 2 ** 32]) {
      expect(() => core.column(value, 65)).toThrow(RangeError);
      expect(() => core.letters(value)).toThrow(RangeError);
      expect(() => core.span(1, value)).toThrow(RangeError);
      expect(() => core.tiled(value, 1, 1, 1)).toThrow(RangeError);
      expect(() => core.gridFits(value, 1, 5, 5, 5)).toThrow(RangeError);
    }
    expect(() => core.column(0, 64)).toThrow(RangeError);
    expect(() => core.column(0, 91)).toThrow(RangeError);
    expect(core.column(0xffff_ffff, 90)).toBe(2 ** 32 * 26);
    expect(() => core.letters(702)).toThrow(RangeError);
    expect(() => core.gridFits(1, 0, 5, 5, 5)).toThrow(RangeError);
    expect(() => core.span(1, 1_048_577)).toThrow(RangeError);
    expect(() => core.rectangle(1, 703, 2, 1)).toThrow(RangeError);
    expect(() => countWorksheetMergedCells({
      '!merges': [{ s: { r: 0, c: 0 }, e: { r: 2 ** 32, c: 1 } }],
    })).toThrow(RangeError);
  });

  it('allows exactly the legal full-sheet ranges in either coordinate system', () => {
    expect(core.span(1_048_576, 1)).toBe(1_048_576);
    expect(core.tiled(1, 1, 1_048_576, 1)).toBe(1_048_576);
    expect(core.rectangle(0, 0, 1_048_575, 701)).toBe(736_100_352);
    expect(core.rectangle(1_048_576, 702, 1, 1)).toBe(736_100_352);
  });

  it('preserves large products, but never approves invalid growth or import limits', () => {
    expect(core.fits(2 ** 60, 2 ** 60, 0)).toBe(true);
    expect(core.fits(2 ** 60, 2 ** 61, 0)).toBe(false);
    expect(core.fits(0, 0, 0)).toBe(true);
    for (const value of [-1, 0.5, NaN, Infinity]) {
      expect(core.fits(value, 0, 1)).toBe(false);
      expect(core.fits(1, value, 1)).toBe(false);
      expect(core.fits(1, 0, value)).toBe(false);
    }
    for (const cap of [NaN, -1]) {
      expect(core.gridFits(1, 1, cap, 1, 1)).toBe(false);
      expect(core.gridFits(1, 1, 1, cap, 1)).toBe(false);
      expect(core.gridFits(1, 1, 1, 1, cap)).toBe(false);
    }
    expect(core.gridFits(1, 1, Infinity, 1.5, 1)).toBe(true);
  });

  it('does not grant permission on non-boolean tags', () => {
    vi.spyOn(raw, 'fits').mockReturnValue(2);
    vi.spyOn(raw, 'grid_fits').mockReturnValue(-1);
    expect(isCommandBatchWithinLimits('set A1 value n 1')).toBe(false);
    expect(isSnapshotWithinSizeLimit('hello', null)).toBe(false);
    expect(() => enforceTextImportLimits(Uint8Array.of(65), 'csv'))
      .toThrow(ImportDimensionsTooLargeError);
  });

  it('does not skip a field or final row on unrecognized events', () => {
    vi.spyOn(raw, 'delimiter').mockReturnValue(6);
    expect(() => enforceTextImportLimits(Uint8Array.of(44), 'csv')).toThrow(RangeError);
    vi.spyOn(raw, 'final_row').mockReturnValue(2);
    expect(() => enforceTextImportLimits(Uint8Array.of(65), 'csv')).toThrow(RangeError);
  });

  it('does not charge zero or non-integral work or decode malformed column labels', () => {
    vi.spyOn(raw, 'rectangle').mockReturnValue(0);
    expect(() => isCommandBatchWithinLimits('erase A1:B2 all')).toThrow(RangeError);
    vi.spyOn(raw, 'span').mockReturnValue(1.5);
    expect(() => isCommandBatchWithinLimits('set 1:2 hide yes')).toThrow(RangeError);
    vi.spyOn(raw, 'tiled').mockReturnValue(NaN);
    expect(() => core.tiled(2, 1, 1, 1)).toThrow(RangeError);
    vi.spyOn(raw, 'letters').mockReturnValueOnce(0x4140).mockReturnValueOnce(0x5b41);
    expect(() => core.letters(26)).toThrow(RangeError);
    expect(() => core.letters(701)).toThrow(RangeError);
    vi.spyOn(raw, 'column').mockReturnValue(26);
    expect(() => core.column(1, 65)).toThrow(RangeError);
  });

  it('enforces roomWipeMode and wipeDeletesKey bounds and rejects malformed kernel tags', () => {
    expect(core.roomWipeMode(0, false, false)).toBe(0);
    expect(core.roomWipeMode(1, false, false)).toBe(0);
    expect(core.roomWipeMode(2, false, false)).toBe(1);
    expect(core.roomWipeMode(3, false, false)).toBe(1);
    expect(core.roomWipeMode(0, true, false)).toBe(1);
    expect(core.roomWipeMode(0, false, true)).toBe(1);
    expect(core.wipeDeletesKey(0, 0)).toBe(true);
    expect(core.wipeDeletesKey(0, 1)).toBe(true);
    expect(core.wipeDeletesKey(1, 0)).toBe(true);
    expect(core.wipeDeletesKey(1, 1)).toBe(false);
    expect(core.wipeDeletesKey(1, 2)).toBe(false);
    vi.spyOn(raw, 'room_wipe_mode').mockReturnValue(2);
    expect(() => core.roomWipeMode(2, false, false)).toThrow(RangeError);
    vi.spyOn(raw, 'wipe_deletes_key').mockReturnValue(2);
    expect(() => core.wipeDeletesKey(1, 1)).toThrow(RangeError);
  });

  it('decides image-destination admission and private-copy sanitization through Wasm', () => {
    expect(core.imageRequestAction(false, false, false)).toBe(0);
    expect(core.imageRequestAction(true, true, true)).toBe(1);
    expect(core.imageRequestAction(true, false, true)).toBe(2);
    expect(core.imageRequestAction(true, true, false)).toBe(2);
    expect(core.privateCopySanitizeMode(false, true)).toBe(true);
    expect(core.privateCopySanitizeMode(true, true)).toBe(false);
    expect(core.privateCopySanitizeMode(false, false)).toBe(false);
  });
});
