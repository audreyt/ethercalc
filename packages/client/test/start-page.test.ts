import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vite-plus/test';

/**
 * `static/start-page.js` turns a workbook dropped on the start page into
 * SocialCalc saves, in the browser. The sheet name of a stored formula is the
 * name of a room, so the formula may stay only if each sheet SocialCalc would
 * read from it belongs to the same workbook.
 */
const source = readFileSync(new URL('../../../static/start-page.js', import.meta.url), 'utf8');

function importFormula(f: string): string | undefined {
  const element = { textContent: '', addEventListener: () => {} };
  const win: Record<string, unknown> = {
    matchMedia: () => ({ matches: true }),
    document: { getElementById: () => element },
    XLSX: {
      utils: {
        decode_range: () => ({ s: { r: 0, c: 0 }, e: { r: 0, c: 0 } }),
        encode_cell: () => 'A1',
      },
    },
  };
  win.window = win;
  runInNewContext(source, win);
  const toSave = win.sheet_to_socialcalc as (ws: object, refs: Record<string, string>) => string;
  return toSave({ '!ref': 'A1', A1: { t: 'n', v: 7, f } }, { Form: "'id.1'!", 'My Data': "'id.2'!" })
    .split('\n')
    .find((line) => line.startsWith('cell:'));
}

describe('start-page import sheet references', () => {
  it('follows the sheets of the file to their rooms', () => {
    expect(importFormula("SUM(Form!A1:B2, 'My Data'!$A:$B)*Form!C3%")).toBe(
      "cell:A1:vtf:n:7:SUM('id.1'!A1\\cB2, 'id.2'!$A\\c$B)*'id.1'!C3%",
    );
    expect(importFormula('Form!A1')).toBe("cell:A1:vtf:n:7:'id.1'!A1");
    expect(importFormula('SUM(B1:B2)')).toBe('cell:A1:vtf:n:7:SUM(B1\\cB2)');
    expect(importFormula('IF(B1="#",#N/A,Form!A1)')).toBe(
      `cell:A1:vtf:n:7:IF(B1="#",#N/A,'id.1'!A1)`,
    );
  });

  it('keeps the value of a formula that names any other sheet', () => {
    expect(importFormula('Gone!A1')).toBe('cell:A1:v:7');
    expect(importFormula('Form!A1+"b"!C1')).toBe('cell:A1:v:7');
  });

  it('keeps the value where the reference has another operand beside it', () => {
    // SocialCalc hands `!` the two operands that are on top of its stack.
    for (const f of [
      'CHOOSE(2,Form!"b" C1)',
      'CHOOSE(2,Form!B1 C1)',
      'CHOOSE(2,Form!B1 (C1))',
      'CHOOSE(2,Form!("b" C1))',
      'CHOOSE 1 "b" Form!C1',
      'CHOOSE 1 LOWER("b") Form!C1',
      '"b"Form!C1',
      'Form!A1+CHOOSE(2,Form!"b" C1)',
    ]) {
      expect(importFormula(f)).toBe('cell:A1:v:7');
    }
  });

  it('keeps the value where SocialCalc would not read a reference that lasts', () => {
    for (const f of [
      '#x+Form!A1',
      '#N/\u1e9a+Form!A1',
      '"it\'s "&Form!A1',
      `CHOOSE(1,Form!A${'9'.repeat(23)})`,
    ]) {
      expect(importFormula(f)).toBe('cell:A1:v:7');
    }
  });
});
