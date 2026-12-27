import { describe, expect, it } from 'vitest';
import { encodeColumn, parseCoord } from '../src/lib/xlsx-build.ts';

describe('workbook and SocialCalc column boundary', () => {
  it('round-trips the entire legal alphabet including the Z → AA carry', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let index = 0;
    for (const prefix of ['', ...alphabet]) {
      for (const suffix of alphabet) {
        const label = prefix + suffix;
        expect(encodeColumn(index)).toBe(label);
        expect(parseCoord(`${label}1048576`)).toEqual({ r: 1048575, c: index });
        index++;
      }
    }
  });

  it('does not wrap missing, negative or out-of-grid workbook columns into the grid', () => {
    expect(encodeColumn(-1)).toBe('');
    expect(encodeColumn(Number.NaN)).toBe('');
    expect(encodeColumn(Infinity)).toBe('');
    expect(encodeColumn(702)).toBe('AAA');
    expect(parseCoord('AAA1')).toEqual({ r: 0, c: 702 });
    expect(parseCoord('ZZZZZZZZZ1')?.c).toBe(26 * (26 ** 9 - 1) / 25 - 1);
    expect(encodeColumn(1.5)).toBe('B');
  });
});
