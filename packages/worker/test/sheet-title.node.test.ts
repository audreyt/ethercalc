// not Bend: tests of the title allocator through its shipped kernels.
import { MAX_MULTI_SHEET_TITLE_LENGTH as MAX, MAX_MULTI_SHEETS } from '@ethercalc/shared';
import { describe, expect, it } from 'vite-plus/test';

import { allocateSheetTitles, cutText } from '../src/lib/sheet-title.ts';

describe('allocateSheetTitles', () => {
  it('keeps a title that no sheet has', () => {
    expect(allocateSheetTitles(['Data', ' Costs '], 3, ['Rates', 'Data 2'])).toEqual(['Data', 'Costs']);
    expect(allocateSheetTitles(['Data'], 1, [])).toEqual(['Data']);
    expect(allocateSheetTitles([], 3, ['Data'])).toEqual([]);
  });

  it('adds the number of the sheet to a title in use, whatever its letter case', () => {
    expect(allocateSheetTitles(['data'], 3, ['Rates', 'DATA'])).toEqual(['data_3']);
    expect(allocateSheetTitles(['É'], 2, ['é'])).toEqual(['É_2']);
  });

  it('goes on to the next number when that title is in use as well', () => {
    expect(allocateSheetTitles(['Data'], 3, ['Data', 'Data_3'])).toEqual(['Data_4']);
    expect(allocateSheetTitles(['Data'], 3, ['Data', 'DATA_3', 'Data_4', 'Data_6'])).toEqual(['Data_5']);
    // `Data_03` is another title, and so is a number for another name.
    expect(allocateSheetTitles(['Data'], 3, ['Data', 'Data_03', 'Rates_3'])).toEqual(['Data_3']);
  });

  it('keeps new titles apart from each other too', () => {
    expect(allocateSheetTitles(['Data', 'Data', 'data'], 1, [])).toEqual(['Data', 'Data_2', 'data_3']);
    expect(allocateSheetTitles(['Data_2', 'Data', 'Data'], 1, ['data'])).toEqual(['Data_2', 'Data_3', 'Data_4']);
    const same = allocateSheetTitles(Array<string>(MAX_MULTI_SHEETS).fill('S'), 1, []);
    expect(new Set(same.map((title) => title.toLowerCase())).size).toBe(MAX_MULTI_SHEETS);
    expect(same.at(-1)).toBe(`S_${MAX_MULTI_SHEETS}`);
  });

  it('names an untitled sheet after its number', () => {
    expect(allocateSheetTitles(['', '  '], 4, ['Sheet5'])).toEqual(['Sheet4', 'Sheet5_5']);
  });

  it('stays within the length clients accept, and never cuts a character in half', () => {
    const long = 'x'.repeat(MAX);
    expect(allocateSheetTitles([`${long}y`], 3, [])).toEqual([long]);
    expect(allocateSheetTitles([long], 3, [long])).toEqual([`${'x'.repeat(MAX - 2)}_3`]);
    expect(allocateSheetTitles([long], 12, [long])).toEqual([`${'x'.repeat(MAX - 3)}_12`]);
    // One emoji is two units; both leave when only one would fit.
    const emoji = `${'x'.repeat(MAX - 3)}😀y`;
    expect(allocateSheetTitles([emoji], 3, [emoji])).toEqual([`${'x'.repeat(MAX - 3)}_3`]);
    expect(allocateSheetTitles([`${'x'.repeat(MAX - 1)}😀`], 3, [])).toEqual(['x'.repeat(MAX - 1)]);
  });

  it('finds a title even when the numbered form of a long title is that title', () => {
    const own = `${'x'.repeat(MAX - 2)}_3`;
    expect(allocateSheetTitles([own], 3, [own])).toEqual([`${'x'.repeat(MAX - 2)}_4`]);
  });

  it('never repeats a title, for every set of these current titles', () => {
    const pool = ['a', 'A_1', 'a_2', 'a_3', 'a_2_2', 'b', 'b_3'];
    for (let bits = 0; bits < 2 ** pool.length; bits++) {
      const current = pool.filter((_, at) => bits & (2 ** at));
      for (const wanted of [['a', 'a'], ['A_2', 'b'], ['a_2', 'a_2']]) {
        for (const first of [1, 2, 3]) {
          const titles = allocateSheetTitles(wanted, first, current);
          const all = [...current, ...titles].map((title) => title.toLowerCase());
          expect(new Set(all).size, JSON.stringify({ current, wanted, first, titles })).toBe(all.length);
          // The first title that was free is given out unchanged.
          if (!current.some((title) => title.toLowerCase() === wanted[0]!.toLowerCase())) {
            expect(titles[0]).toBe(wanted[0]);
          }
        }
      }
    }
  });
});

describe('cutText', () => {
  it('keeps text that fits and cuts between characters', () => {
    expect(cutText('abc', 3)).toBe('abc');
    expect(cutText('abc', 2)).toBe('ab');
    expect(cutText('a😀b', 3)).toBe('a😀');
    expect(cutText('a😀b', 2)).toBe('a');
    expect(cutText('😀', 1)).toBe('');
    expect(cutText('abc', 0)).toBe('');
    expect(cutText('', 0)).toBe('');
  });
});
