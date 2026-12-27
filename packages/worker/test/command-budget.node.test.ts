import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { core as raw } from '#sheet-core';
import { core } from '../src/lib/sheet-core.ts';
import {
  advanceBudget,
  isCommandBatchWithinLimits,
  MAX_COMMAND_RANGE_WORK as RANGE,
  MAX_COMMAND_SHEET_WORK as SHEET,
  MAX_SHEET_CELLS,
  type CommandBudget,
  type CommandCost,
} from '../src/lib/command-limits.ts';

// Copy the real, immutable Wasm exports so a test can inject one fault.
vi.mock('#sheet-core', async (original) => {
  const module = await original<typeof import('#sheet-core')>();
  return { core: { ...module.core } };
});

afterEach(() => { vi.restoreAllMocks(); });

const start: CommandBudget = Object.freeze({ range: 0, sheet: 0, size: 1 });
const cost = (fields: Partial<CommandCost>): CommandCost =>
  Object.freeze({ work: 0, names: 0, area: 1, wholeSheet: false, ...fields });

/** Advance through a history, stopping at the first refusal as the preflight does. */
function run(budget: CommandBudget, history: readonly CommandCost[]): CommandBudget | null {
  let state: CommandBudget | null = budget;
  for (const step of history) {
    state = advanceBudget(Object.freeze(state), step);
    if (state === null) return null;
  }
  return state;
}

describe('advanceBudget', () => {
  it('accumulates range work to equality, however it is split', () => {
    for (const parts of [[RANGE], [1, RANGE - 1], [RANGE - 1, 0, 1], [70_000, 60_000, 70_000]]) {
      const spent = run(start, parts.map((work) => cost({ work })));
      expect(spent).toEqual({ range: RANGE, sheet: 0, size: 1 });
      expect(advanceBudget(spent!, cost({}))).toEqual(spent);
      expect(advanceBudget(spent!, cost({ work: 1 }))).toBeNull();
    }
  });

  it('charges whole-sheet work at the largest size seen, not the current one', () => {
    const grown = advanceBudget(start, cost({ area: 1000 }))!;
    expect(grown).toEqual({ range: 0, sheet: 0, size: 1000 });
    expect(advanceBudget(grown, cost({ area: 1, wholeSheet: true })))
      .toEqual({ range: 0, sheet: 1000, size: 1000 });
    // Growth in the charged command itself counts too.
    expect(advanceBudget(grown, cost({ area: 1500, wholeSheet: true })))
      .toEqual({ range: 0, sheet: 1500, size: 1500 });
  });

  it('counts each named range on top of the size', () => {
    const named = run({ ...start, size: 10 }, [cost({ names: 1 }), cost({ names: 1 })]);
    expect(named).toEqual({ range: 0, sheet: 0, size: 12 });
    expect(advanceBudget({ ...start, size: SHEET }, cost({ wholeSheet: true })))
      .toEqual({ range: 0, sheet: SHEET, size: SHEET });
    expect(advanceBudget({ ...start, size: SHEET }, cost({ names: 1, wholeSheet: true })))
      .toBeNull();
  });

  it('refuses both charges together and leaves the earlier state usable', () => {
    const before = Object.freeze({ range: RANGE - 5, sheet: SHEET - 5, size: 5 });
    // One budget has room each time, but neither may be spent.
    expect(advanceBudget(before, cost({ work: 6, wholeSheet: true }))).toBeNull();
    expect(advanceBudget(before, cost({ work: 5, area: 6, wholeSheet: true }))).toBeNull();
    expect(before).toEqual({ range: RANGE - 5, sheet: SHEET - 5, size: 5 });
    expect(advanceBudget(before, cost({ work: 5, wholeSheet: true })))
      .toEqual({ range: RANGE, sheet: SHEET, size: 5 });
  });

  it('keeps an enormous legacy sheet editable but never walks all of it', () => {
    for (const area of [SHEET + 1, 2 ** 32, 2 ** 32 + 1, 2 ** 106, Infinity]) {
      const legacy = advanceBudget({ ...start, size: area }, cost({ area, work: 1 }));
      expect(legacy).toEqual({ range: 1, sheet: 0, size: SHEET + 1 });
      expect(advanceBudget(legacy!, cost({ names: 1 }))).toEqual({ range: 1, sheet: 0, size: SHEET + 1 });
      expect(advanceBudget(legacy!, cost({ wholeSheet: true }))).toBeNull();
    }
  });
});

describe('command history', () => {
  const full = `A1:B${MAX_SHEET_CELLS / 2}`;

  it('shares one range budget between every charging verb', () => {
    // Small enough that no verb reaches the declared-area limit instead.
    const cells = 'A1:A1000';
    const earlier = Array(RANGE / 1000 - 1).fill(`erase ${cells} all`).join('\n');
    for (const line of [
      `set ${cells} font 1`, `copy ${cells} all`, `erase ${cells} all`, `cut ${cells} all`,
      `merge ${cells}`, `unmerge ${cells}`, `sort ${cells} a up`, `filldown ${cells} all`,
      `fillright ${cells} all`, `insertrow ${cells}`, `insertcol ${cells}`, `deleterow ${cells}`,
      `deletecol ${cells}`, `movepaste ${cells} A1 all`, `moveinsert ${cells} A1 all`,
      `loadclipboard copiedfrom\\cA1\\cA1000\npaste A1 all`,
    ]) {
      const history = `${earlier}\n${line}`;
      expect(isCommandBatchWithinLimits(history), line).toBe(true);
      expect(isCommandBatchWithinLimits(`${history}\nerase A1 all`), line).toBe(false);
    }
  });

  it('recovers no range work by shrinking the sheet', () => {
    const shrink = 'set sheet lastrow 1\nset sheet lastcol 1';
    expect(isCommandBatchWithinLimits(`erase ${full} all\n${shrink}`)).toBe(true);
    expect(isCommandBatchWithinLimits(`erase ${full} all\n${shrink}\nerase A1 all`)).toBe(false);
  });

  it('recovers no whole-sheet work by shrinking the sheet', () => {
    const grow = `set sheet lastrow ${MAX_SHEET_CELLS}`;
    const walks = SHEET / MAX_SHEET_CELLS;
    for (const walk of ['pane row 1', 'set sheet defaulttextvalueformat x']) {
      for (const shrink of ['', 'set sheet lastrow 1\n']) {
        const history = `${grow}\n${shrink}${Array(walks).fill(walk).join('\n')}`;
        expect(isCommandBatchWithinLimits(history), history).toBe(true);
        expect(isCommandBatchWithinLimits(`${history}\nset sheet lastrow 1\n${walk}`), history)
          .toBe(false);
      }
    }
  });

  it('stays refused whatever follows', () => {
    const refused = `erase ${full} all\nerase A1 all`;
    expect(isCommandBatchWithinLimits(refused)).toBe(false);
    for (const later of ['set sheet lastrow 1', 'recalc', 'set A1 value n 1']) {
      expect(isCommandBatchWithinLimits(`${refused}\n${later}`), later).toBe(false);
    }
  });

  it('takes the decision from the shared kernel', () => {
    expect(isCommandBatchWithinLimits('pane row 1')).toBe(true);
    vi.spyOn(raw, 'charge').mockReturnValueOnce(RANGE + 1);
    expect(isCommandBatchWithinLimits('pane row 1')).toBe(false);
    vi.spyOn(raw, 'high_water').mockReturnValueOnce(SHEET + 1);
    expect(isCommandBatchWithinLimits('pane row 1')).toBe(false);
  });
});

describe('budget scalar boundary', () => {
  it('saturates large amounts and rejects invalid ones before i32 narrowing', () => {
    for (const large of [11, 2 ** 32, 2 ** 53, Infinity]) {
      expect(core.charge(large, 0, 10)).toBe(11);
      expect(core.charge(0, large, 10)).toBe(11);
      expect(core.highWater(large, 0, 10)).toBe(11);
      expect(core.highWater(0, large, 10)).toBe(11);
    }
    for (const value of [-1, 0.5, NaN]) {
      expect(() => core.charge(value, 1, 10)).toThrow(RangeError);
      expect(() => core.charge(1, value, 10)).toThrow(RangeError);
      expect(() => core.highWater(value, 1, 10)).toThrow(RangeError);
      expect(() => core.highWater(1, value, 10)).toThrow(RangeError);
    }
    for (const cap of [-1, 0.5, NaN, Infinity, 2 ** 32 - 1]) {
      expect(() => core.charge(0, 0, cap)).toThrow(RangeError);
      expect(() => core.highWater(0, 0, cap)).toThrow(RangeError);
    }
    expect(core.charge(0, 0, 0)).toBe(0);
    expect(core.charge(2 ** 32 - 2, 1, 2 ** 32 - 2)).toBe(2 ** 32 - 1);
  });

  it('never accepts a total that fell or passed the refusal mark', () => {
    for (const total of [4, 5.5, NaN, 12]) {
      vi.spyOn(raw, 'charge').mockReturnValueOnce(total);
      expect(() => core.charge(5, 1, 10)).toThrow(RangeError);
      vi.spyOn(raw, 'high_water').mockReturnValueOnce(total);
      expect(() => core.highWater(5, 1, 10)).toThrow(RangeError);
    }
  });
});
