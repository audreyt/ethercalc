// not Bend: tests of the workbook exporter through real SheetJS files.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { buildMultiSheetImport } from '../src/lib/multi-sheet-import.ts';
import * as XLSX from '@e965/xlsx';
import { describe, expect, it, vi } from 'vite-plus/test';

import {
  BINARY_CONTENT_TYPES,
  ExportMergeWorkTooLargeError,
  MAX_NUMBER_FORMAT_CHARS,
  MAX_ODS_MERGE_WORK,
  MAX_WORKBOOK_TEXT_CHARS,
  WorkbookTooLargeError,
  buildMultiSheetWorkbook,
  buildMultiSheetWorkbookFromSheets,
  csvToBinaryWorkbook,
  encodeColumn,
  exportGridArea,
  parseCoord,
  parseMultiSheetWorkbook,
  sanitizeSheetName,
  sheetViewToBinaryWorkbook,
  sheetViewToWorksheet,
  translateCell,
  writtenTextChars,
} from '../src/lib/xlsx-build.ts';

/**
 * Node-level unit tests for the SheetJS bridge. Since SheetJS runs fine in
 * Node AND workerd (verified separately in the workers-pool integration
 * tests), we can cover 100% of `xlsx-build.ts`'s branches here without
 * needing the Workers environment.
 *
 * Strategy: build a workbook, then read it back with SheetJS and compare the
 * AOA shape we expect. That proves we can round-trip the data through each
 * binary format.
 */

function readBack(bytes: Uint8Array): string[][] {
  const wb = (XLSX as any).read(bytes, { type: 'array' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const aoa = (XLSX as any).utils.sheet_to_json(sheet, { header: 1, blankrows: false });
  // Normalize: SheetJS emits numbers for numeric cells; we rehydrate to string
  // for easy equality, mirroring what the caller would get if they exported
  // back to CSV.
  return (aoa as unknown[][]).map((row) => row.map((v) => (v === undefined ? '' : String(v))));
}

describe('csvToBinaryWorkbook', () => {
  it('builds a valid xlsx from a simple CSV', () => {
    const csv = 'a,b\n1,2\n';
    const bytes = csvToBinaryWorkbook(csv, 'xlsx');
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(readBack(bytes)).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('builds a valid ods from a simple CSV', () => {
    const bytes = csvToBinaryWorkbook('hello,world\n', 'ods');
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(readBack(bytes)[0]).toEqual(['hello', 'world']);
  });

  it('builds a valid fods from a simple CSV (XML flat ODS)', () => {
    const bytes = csvToBinaryWorkbook('x,y\n', 'fods');
    expect(bytes.byteLength).toBeGreaterThan(0);
    // fods is literally an XML document — first bytes should begin with `<`.
    expect(bytes[0]).toBe('<'.charCodeAt(0));
  });

  it('empty CSV still yields a valid workbook (1x1 blank cell)', () => {
    const bytes = csvToBinaryWorkbook('', 'xlsx');
    expect(bytes.byteLength).toBeGreaterThan(0);
    // sheet_to_json with header:1 + blankrows:false on an empty-string-only
    // cell yields []; we only need to assert the file itself is readable.
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Sheet1']);
    // A1 must be present and empty — pins the `[['']]` literal against
    // mutations to `[]`, `[[]]`, `[["Stryker was here!"]]`.
    const sheet = wb.Sheets['Sheet1'];
    expect(sheet['!ref']).toBe('A1');
    expect(sheet.A1?.v ?? '').toBe('');
  });

  it('coerces integer-looking strings into numbers', () => {
    const bytes = csvToBinaryWorkbook('42\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.v).toBe(42);
    expect(sheet.A1.t).toBe('n');
  });

  it('coerces decimal-looking strings into numbers', () => {
    const bytes = csvToBinaryWorkbook('3.14\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.v).toBeCloseTo(3.14);
  });

  it('coerces negative numbers', () => {
    const bytes = csvToBinaryWorkbook('-17\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.v).toBe(-17);
  });

  it('leaves non-numeric strings as strings', () => {
    const bytes = csvToBinaryWorkbook('hello\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.v).toBe('hello');
    expect(sheet.A1.t).toBe('s');
  });

  it('leaves empty-string cells as empty strings (no coercion)', () => {
    const bytes = csvToBinaryWorkbook(',a\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    // A1 is empty — SheetJS may or may not include it in the output depending
    // on the range; we only assert B1 is the non-empty value.
    expect(sheet.B1.v).toBe('a');
    // When A1 IS emitted it must be the empty string, not a placeholder.
    // Pins the `cells.push('')` branch at line 331 against a mutation
    // that would substitute the Stryker test sentinel.
    if (sheet.A1) {
      expect(sheet.A1.v ?? '').toBe('');
    }
  });

  // The next four pin specific regex mutations on the numeric-pattern at
  // xlsx-build.ts:84 — `/^-?\d+(\.\d+)?$/`. Each mutation is observable
  // via a carefully-chosen string that matches the mutant regex but not
  // the original (or vice-versa).

  it('does NOT coerce trailing-digit strings like "abc42" (`^` anchor)', () => {
    // Mutation `/-?\d+(\.\d+)?$/` (no `^`) would match "abc42" and
    // try `Number("abc42")` → NaN → cell type 'n' with bad value.
    const bytes = csvToBinaryWorkbook('abc42\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.t).toBe('s');
    expect(sheet.A1.v).toBe('abc42');
  });

  it('does NOT coerce leading-digit strings like "42abc" (`$` anchor)', () => {
    // Mutation `/^-?\d+(\.\d+)?/` (no `$`) would match "42abc" as a prefix.
    const bytes = csvToBinaryWorkbook('42abc\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.t).toBe('s');
    expect(sheet.A1.v).toBe('42abc');
  });

  it('coerces multi-digit fractions like "1.234" (`+` quantifier)', () => {
    // Mutation `/^-?\d+(\.\d)?$/` (no `+` after `\d`) would only match
    // a single fractional digit, leaving "1.234" as a string.
    const bytes = csvToBinaryWorkbook('1.234\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.t).toBe('n');
    expect(sheet.A1.v).toBeCloseTo(1.234);
  });

  it('does NOT coerce decimal-with-letters like "1.abc" (`\\d` vs `\\D`)', () => {
    // Mutation `/^-?\d+(\.\D+)?$/` (`\d` → `\D`) would match "1.abc"
    // (the fractional part matches non-digits). Number("1.abc") = NaN,
    // which would produce a numeric cell with a bogus value.
    const bytes = csvToBinaryWorkbook('1.abc\n', 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.t).toBe('s');
    expect(sheet.A1.v).toBe('1.abc');
  });
});

describe('BINARY_CONTENT_TYPES', () => {
  it('exports a content type for each supported format', () => {
    expect(BINARY_CONTENT_TYPES.xlsx).toContain('spreadsheetml');
    expect(BINARY_CONTENT_TYPES.ods).toContain('opendocument');
    expect(BINARY_CONTENT_TYPES.fods).toContain('opendocument');
  });
});

describe('sanitizeSheetName', () => {
  it('leaves normal names untouched', () => {
    expect(sanitizeSheetName('Sheet1')).toBe('Sheet1');
    expect(sanitizeSheetName('My Tab')).toBe('My Tab');
  });

  it('replaces forbidden characters with underscore', () => {
    expect(sanitizeSheetName('a/b')).toBe('a_b');
    expect(sanitizeSheetName('a\\b')).toBe('a_b');
    expect(sanitizeSheetName('a:b')).toBe('a_b');
    expect(sanitizeSheetName('a?b')).toBe('a_b');
    expect(sanitizeSheetName('a*b')).toBe('a_b');
    expect(sanitizeSheetName('a[b')).toBe('a_b');
    expect(sanitizeSheetName('a]b')).toBe('a_b');
    expect(sanitizeSheetName(':\\/?*[]')).toBe('_______');
  });

  it('truncates names longer than 31 characters', () => {
    const input = 'x'.repeat(50);
    const out = sanitizeSheetName(input);
    expect(out.length).toBe(31);
    expect(out).toBe('x'.repeat(31));
  });

  it('leaves names EXACTLY 31 characters untouched (boundary is strict >)', () => {
    // Pins the `base.length > 31` boundary — mutation to `>=` would
    // truncate a length-31 name to 31 (no-op result) but the predicate
    // difference is observable via the slice path. The assertion
    // `.toBe(input)` guarantees identity, not just equality.
    const input = 'x'.repeat(31);
    const out = sanitizeSheetName(input);
    expect(out).toBe(input);
    expect(out.length).toBe(31);
  });

  it('truncates 32-character names (one above the boundary)', () => {
    const input = 'x'.repeat(32);
    const out = sanitizeSheetName(input);
    expect(out.length).toBe(31);
  });

  it('falls back to "Sheet" when the input is empty', () => {
    expect(sanitizeSheetName('')).toBe('Sheet');
  });

  it('deduplicates against an existing list', () => {
    expect(sanitizeSheetName('Sheet1', ['Sheet1'])).toBe('Sheet1 (2)');
    expect(sanitizeSheetName('Sheet1', ['Sheet1', 'Sheet1 (2)'])).toBe(
      'Sheet1 (3)',
    );
  });

  it('shortens long base names to make room for the dedupe suffix', () => {
    const base = 'x'.repeat(31); // exactly the cap
    const existing = [base]; // one collision already
    const out = sanitizeSheetName(base, existing);
    expect(out.length).toBeLessThanOrEqual(31);
    expect(out.endsWith(' (2)')).toBe(true);
  });

  it('returns the original when it does not collide', () => {
    expect(sanitizeSheetName('Alpha', ['Beta', 'Gamma'])).toBe('Alpha');
  });

  it('default `existing` parameter is truly empty (no phantom collisions)', () => {
    // Pins the `existing: readonly string[] = []` default. A mutation
    // seeding it with a placeholder would cause an otherwise-unique
    // name to dedupe when the caller omits the argument.
    expect(sanitizeSheetName('Stryker was here')).toBe('Stryker was here');
  });

  it('never splits a UTF-16 surrogate pair when truncating or deduplicating', () => {
    const hasLoneSurrogate = (s: string): boolean =>
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

    const splitAt31 = sanitizeSheetName('表'.repeat(30) + '𠮷');
    expect(splitAt31).toBe('表'.repeat(30));
    expect(hasLoneSurrogate(splitAt31)).toBe(false);

    const exact31 = sanitizeSheetName('表'.repeat(29) + '𠮷');
    expect(exact31).toBe('表'.repeat(29) + '𠮷');
    expect(exact31.length).toBe(31);
    expect(hasLoneSurrogate(exact31)).toBe(false);

    const bmp31 = sanitizeSheetName('表'.repeat(31) + '𠮷');
    expect(bmp31).toBe('表'.repeat(31));
    expect(hasLoneSurrogate(bmp31)).toBe(false);

    const baseDedupe = '表'.repeat(26) + '𠮷' + 'x';
    const deduped = sanitizeSheetName(baseDedupe, [baseDedupe]);
    expect(deduped).toBe('表'.repeat(26) + ' (2)');
    expect(deduped.length).toBeLessThanOrEqual(31);
    expect(hasLoneSurrogate(deduped)).toBe(false);
  });
});

describe('buildMultiSheetWorkbook', () => {
  it('builds a workbook with one worksheet per sheet', () => {
    const bytes = buildMultiSheetWorkbook(
      [
        { name: 'Alpha', csv: 'a,b\n1,2\n' },
        { name: 'Beta', csv: 'c,d\n3,4\n' },
      ],
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Alpha', 'Beta']);
    const alpha = (XLSX as any).utils.sheet_to_json(wb.Sheets['Alpha'], {
      header: 1,
      blankrows: false,
    });
    expect(alpha[0]).toEqual(['a', 'b']);
    expect(alpha[1]).toEqual([1, 2]);
    const beta = (XLSX as any).utils.sheet_to_json(wb.Sheets['Beta'], {
      header: 1,
      blankrows: false,
    });
    expect(beta[1]).toEqual([3, 4]);
  });

  it('sanitizes sheet names containing forbidden characters', () => {
    const bytes = buildMultiSheetWorkbook([{ name: 'A/B', csv: '1\n' }], 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['A_B']);
  });

  it('truncates sheet names longer than 31 characters', () => {
    const long = 'This is a very long sheet name indeed-extra'; // > 31
    const bytes = buildMultiSheetWorkbook([{ name: long, csv: '1\n' }], 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames[0].length).toBeLessThanOrEqual(31);
    expect(wb.SheetNames[0]).toBe(long.slice(0, 31));
  });

  it('deduplicates colliding sheet names', () => {
    const bytes = buildMultiSheetWorkbook(
      [
        { name: 'Same', csv: '1\n' },
        { name: 'Same', csv: '2\n' },
        { name: 'Same', csv: '3\n' },
      ],
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Same', 'Same (2)', 'Same (3)']);
  });

  it('coerces empty CSVs to a 1x1 blank cell', () => {
    const bytes = buildMultiSheetWorkbook(
      [
        { name: 'Empty', csv: '' },
        { name: 'Full', csv: 'hi\n' },
      ],
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Empty', 'Full']);
    expect(wb.Sheets['Full'].A1.v).toBe('hi');
  });

  it('falls back to a blank Sheet1 when given zero sheets', () => {
    const bytes = buildMultiSheetWorkbook([], 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Sheet1']);
    // A1 exists as an empty cell — kills mutations on the blank-row
    // literal `[['']]` (→ `[]`, `[[]]`, `[["Stryker was here!"]]`).
    const sheet = wb.Sheets['Sheet1'];
    expect(sheet['!ref']).toBe('A1');
    expect(sheet.A1?.v ?? '').toBe('');
  });

  it('preserves a first-sheet name matching the mutator placeholder', () => {
    // Pins `used: string[] = []` initializer — a mutation seeding it
    // with `['Stryker was here']` would dedupe this exact name to
    // `'Stryker was here (2)'` even though the workbook has one sheet.
    const bytes = buildMultiSheetWorkbook(
      [{ name: 'Stryker was here', csv: 'x\n' }],
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Stryker was here']);
  });

  it('works for ods format', () => {
    const bytes = buildMultiSheetWorkbook(
      [
        { name: 'One', csv: 'a,b\n' },
        { name: 'Two', csv: 'c,d\n' },
      ],
      'ods',
    );
    // ods is a ZIP.
    expect(bytes[0]).toBe(0x50);
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['One', 'Two']);
  });

  it('works for fods format (XML flat)', () => {
    const bytes = buildMultiSheetWorkbook(
      [
        { name: 'One', csv: 'a,b\n' },
        { name: 'Two', csv: 'c,d\n' },
      ],
      'fods',
    );
    // fods is XML — first byte is `<`.
    expect(bytes[0]).toBe('<'.charCodeAt(0));
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['One', 'Two']);
  });
});

describe('parseCoord / encodeColumn', () => {
  it('parses A1 / Z99 / AA1 / AAA1', () => {
    expect(parseCoord('A1')).toEqual({ r: 0, c: 0 });
    expect(parseCoord('Z99')).toEqual({ r: 98, c: 25 });
    expect(parseCoord('AA1')).toEqual({ r: 0, c: 26 });
    expect(parseCoord('AAA1')).toEqual({ r: 0, c: 702 });
  });

  it('returns null for invalid coordinates', () => {
    expect(parseCoord('')).toBeNull();
    expect(parseCoord('1A')).toBeNull();
    expect(parseCoord('A')).toBeNull();
    expect(parseCoord('A0')).toBeNull();
    expect(parseCoord('a1')).toBeNull(); // lowercase
    expect(parseCoord('A1B')).toBeNull();
  });

  it('rejects coords whose letters are not at the start (`^` anchor)', () => {
    // Mutation drops the leading `^` in `/^([A-Z]+)(\d+)$/`. Without it,
    // `9A1` would match the `A1` suffix and wrongly parse as column A row 1.
    expect(parseCoord('9A1')).toBeNull();
    expect(parseCoord('1B2')).toBeNull();
  });

  it('encodeColumn is inverse of parseCoord column', () => {
    expect(encodeColumn(0)).toBe('A');
    expect(encodeColumn(25)).toBe('Z');
    expect(encodeColumn(26)).toBe('AA');
    expect(encodeColumn(701)).toBe('ZZ');
    expect(encodeColumn(702)).toBe('AAA');
  });

  it('round-trips encodeColumn → parseCoord for every column 0..701 (A..ZZ)', () => {
    // Complete inverse-law sweep over SocialCalc's supported 0-based column
    // domain. Point samples (0/25/26/701/702) cannot catch an off-by-one in
    // the encode while-loop or parse accumulator mid-range.
    for (let c = 0; c <= 701; c++) {
      const letters = encodeColumn(c);
      const parsed = parseCoord(`${letters}1`);
      if (parsed === null || parsed.c !== c || parsed.r !== 0) {
        throw new Error(
          `round-trip failed at c=${c}: encode=${letters} parse=${JSON.stringify(parsed)}`,
        );
      }
    }
  });
});

describe('exportGridArea', () => {
  it('is zero for a sheet with no cells', () => {
    expect(exportGridArea([])).toBe(0);
  });

  it('counts a single cell by its distance from A1', () => {
    expect(exportGridArea(['A1'])).toBe(1);
    expect(exportGridArea(['C2'])).toBe(6);
  });

  it('charges the span between distant cells, not the number stored', () => {
    expect(exportGridArea(['A1', 'A200000'])).toBe(200_000);
    expect(exportGridArea(['A200000', 'A1'])).toBe(200_000);
    expect(exportGridArea(['ZZ1', 'A10'])).toBe(7_020);
    expect(exportGridArea(['A10', 'ZZ1'])).toBe(7_020);
  });

  it('ignores keys that are not cell coordinates', () => {
    expect(exportGridArea(['bogus', 'B2', 'a9', 'A0'])).toBe(4);
  });
});

describe('translateCell', () => {
  it('numeric cell → {t:"n", v:<number>}', () => {
    expect(translateCell({ valuetype: 'n', datatype: 'v', datavalue: 42 })).toEqual({
      t: 'n',
      v: 42,
    });
  });

  it('numeric cell with string datavalue is parsed to a number', () => {
    expect(
      translateCell({ valuetype: 'n', datatype: 'v', datavalue: '3.14' }),
    ).toMatchObject({ t: 'n', v: 3.14 });
  });

  it('NaN datavalue coerces to 0 (graceful degrade)', () => {
    expect(
      translateCell({ valuetype: 'n', datatype: 'v', datavalue: 'not a number' }),
    ).toMatchObject({ t: 'n', v: 0 });
  });

  it('missing datavalue on numeric cell coerces to 0', () => {
    // `datavalue: undefined` exercises the `raw ?? ''` fallback.
    expect(translateCell({ valuetype: 'n', datatype: 'v' })).toMatchObject({
      t: 'n',
      v: 0,
    });
  });

  it('text cell → {t:"s", v:<string>}', () => {
    expect(
      translateCell({ valuetype: 't', datatype: 't', datavalue: 'hello' }),
    ).toEqual({ t: 's', v: 'hello' });
  });

  it('text with missing datavalue falls back to empty string', () => {
    expect(translateCell({ valuetype: 't', datatype: 't' })).toMatchObject({
      t: 's',
      v: '',
    });
  });

  it('formula cell includes `f` and cached value', () => {
    const out = translateCell({
      valuetype: 'n',
      datatype: 'f',
      datavalue: 10,
      formula: 'SUM(A1:A3)',
    });
    expect(out).toEqual({ t: 'n', v: 10, f: 'SUM(A1:A3)' });
  });

  it('formula with no cached value emits a numeric 0', () => {
    // valuetype=b but datatype=f → formula-without-recalc-yet case.
    const out = translateCell({
      valuetype: 'b',
      datatype: 'f',
      formula: 'NOW()',
    });
    expect(out).toMatchObject({ t: 'n', v: 0, f: 'NOW()' });
  });

  // The next four pin each clause of the three-way AND at xlsx-build.ts:138
  // `isFormula = datatype==='f' && typeof formula==='string' && formula.length>0`
  // by arranging for exactly one clause to fail. Each assertion uses
  // `Object.hasOwn` to distinguish "no `f` key" from "`f: undefined`" —
  // vitest's `toEqual` treats those as equal but `hasOwn` does not.

  it('non-"f" datatype with a formula string is NOT a formula', () => {
    // Mutation `datatype==='f' || …` or `true && …` would mark this as
    // a formula; original leaves `f` unset.
    const out = translateCell({
      valuetype: 'n',
      datatype: 'v',
      datavalue: 10,
      formula: 'SUM(A1:A2)',
    });
    expect(out).toEqual({ t: 'n', v: 10 });
    expect(Object.hasOwn(out ?? {}, 'f')).toBe(false);
  });

  it('"f" datatype with a non-string formula is NOT a formula', () => {
    // Mutation `typeof formula==='string'` → `true` would pass the
    // type check, then crash on `.length` of undefined.
    const out = translateCell({
      valuetype: 'n',
      datatype: 'f',
      datavalue: 10,
      // formula deliberately omitted
    });
    expect(Object.hasOwn(out ?? {}, 'f')).toBe(false);
  });

  it('"f" datatype with an empty-string formula is NOT a formula', () => {
    // Mutation `formula.length > 0` → `true` or `>= 0` would treat an
    // empty string as a formula and emit `f: ''`.
    const out = translateCell({
      valuetype: 'n',
      datatype: 'f',
      datavalue: 10,
      formula: '',
    });
    expect(out).toEqual({ t: 'n', v: 10 });
    expect(Object.hasOwn(out ?? {}, 'f')).toBe(false);
  });

  it('non-formula numeric cells never have an `f` key', () => {
    // Pins the `if (isFormula) out.f = cell.formula;` branch at line 173
    // against a `if (true)` mutation that would emit `f: undefined`.
    const out = translateCell({ valuetype: 'n', datatype: 'v', datavalue: 7 });
    expect(Object.hasOwn(out ?? {}, 'f')).toBe(false);
  });

  it('text cell with numeric datavalue preserves the numeric type of v', () => {
    // Kills the `main === 't'` branch mutations at line 156: falling
    // through to `else` wraps datavalue in `String(...)`, changing
    // `v: 42` (number) into `v: '42'` (string).
    const out = translateCell({ valuetype: 't', datatype: 't', datavalue: 42 });
    expect(out).toEqual({ t: 's', v: 42 });
  });

  it('blank non-formula cells are omitted (null)', () => {
    expect(translateCell({ valuetype: 'b' })).toBeNull();
    expect(translateCell({})).toBeNull();
  });

  it('error cell → {t:"e", v:0x2a}', () => {
    expect(
      translateCell({ valuetype: 'e', datatype: 'v', datavalue: '#N/A' }),
    ).toEqual({ t: 'e', v: 0x2a });
  });

  it('logical/boolean numeric (valuetype=nl) → {t:"b"}', () => {
    expect(
      translateCell({ valuetype: 'nl', datatype: 'v', datavalue: 1 }),
    ).toEqual({ t: 'b', v: true });
    expect(
      translateCell({ valuetype: 'nl', datatype: 'v', datavalue: 0 }),
    ).toEqual({ t: 'b', v: false });
  });

  it('logical with non-numeric garbage degrades to v:false', () => {
    expect(
      translateCell({ valuetype: 'nl', datatype: 'v', datavalue: 'nope' }),
    ).toEqual({ t: 'b', v: false });
  });

  it('unknown valuetype main char degrades to string', () => {
    expect(
      translateCell({ valuetype: 'q', datatype: 'v', datavalue: 'weird' }),
    ).toEqual({ t: 's', v: 'weird' });
  });

  it('unknown valuetype with undefined datavalue → empty string', () => {
    expect(translateCell({ valuetype: 'q' })).toEqual({ t: 's', v: '' });
  });

  it('number format from valueformats is carried through as `z`', () => {
    const fmts = ['', '0.00%'];
    expect(
      translateCell(
        { valuetype: 'n', datatype: 'v', datavalue: 0.5, nontextvalueformat: 1 },
        fmts,
      ),
    ).toEqual({ t: 'n', v: 0.5, z: '0.00%' });
  });

  it('"General" format is treated as no format', () => {
    const fmts = ['', 'General'];
    const out = translateCell(
      { valuetype: 'n', datatype: 'v', datavalue: 1, nontextvalueformat: 1 },
      fmts,
    );
    expect(out).not.toHaveProperty('z');
  });

  it('formats longer than Excel allows are dropped', () => {
    const cell = { valuetype: 'n', datatype: 'v', datavalue: 1, nontextvalueformat: 1 } as const;
    const longest = '0'.repeat(MAX_NUMBER_FORMAT_CHARS);
    expect(MAX_NUMBER_FORMAT_CHARS).toBe(255);
    expect(translateCell(cell, ['', longest])).toEqual({ t: 'n', v: 1, z: longest });
    expect(translateCell(cell, ['', `${longest}0`])).toEqual({ t: 'n', v: 1 });
  });

  it('text-* formats are dropped (SocialCalc-specific, graceful degrade)', () => {
    const fmts = ['', 'text-wiki'];
    const out = translateCell(
      { valuetype: 'n', datatype: 'v', datavalue: 1, nontextvalueformat: 1 },
      fmts,
    );
    expect(out).not.toHaveProperty('z');
  });

  it('formats longer than Excel allows are dropped', () => {
    const cell = { valuetype: 'n', datatype: 'v', datavalue: 1, nontextvalueformat: 1 } as const;
    const longest = '0'.repeat(MAX_NUMBER_FORMAT_CHARS);
    expect(MAX_NUMBER_FORMAT_CHARS).toBe(255);
    expect(translateCell(cell, ['', longest])).toEqual({ t: 'n', v: 1, z: longest });
    expect(translateCell(cell, ['', `${longest}0`])).toEqual({ t: 'n', v: 1 });
  });

  it('nontextvalueformat=0 or negative is ignored', () => {
    const fmts = ['0.00', '0.00%'];
    const out = translateCell(
      { valuetype: 'n', datatype: 'v', datavalue: 1, nontextvalueformat: 0 },
      fmts,
    );
    expect(out).not.toHaveProperty('z');
  });

  it('missing format index is tolerated', () => {
    const out = translateCell(
      { valuetype: 'n', datatype: 'v', datavalue: 1, nontextvalueformat: 99 },
      [],
    );
    expect(out).not.toHaveProperty('z');
  });

  it('non-numeric nontextvalueformat is rejected (typeof guard)', () => {
    // Mutation drops the `typeof fmtIdx === 'number'` guard. If fmtIdx
    // is a string like '1', `'1' > 0` is true and the lookup would fire
    // — smuggling `valueformats['1']` through a nominally numeric gate.
    const out = translateCell(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { valuetype: 'n', datatype: 'v', datavalue: 1, nontextvalueformat: '1' } as any,
      ['', '0.00%'],
    );
    expect(out).not.toHaveProperty('z');
  });

  it('comment is attached as `c: [{t: ...}]`', () => {
    const out = translateCell({
      valuetype: 't',
      datatype: 't',
      datavalue: 'x',
      comment: 'remember me',
    });
    expect(out).toEqual({
      t: 's',
      v: 'x',
      c: [{ t: 'remember me' }],
    });
  });
});

describe('sheetViewToWorksheet', () => {
  it('builds a worksheet with `!ref` spanning all non-blank cells', () => {
    const ws = sheetViewToWorksheet({
      cells: {
        A1: { valuetype: 't', datatype: 't', datavalue: 'a' },
        B2: { valuetype: 'n', datatype: 'v', datavalue: 2 },
        C3: { valuetype: 'n', datatype: 'v', datavalue: 3 },
      },
    });
    expect(ws['!ref']).toBe('A1:C3');
    expect((ws as any)['A1']).toEqual({ t: 's', v: 'a' });
    expect((ws as any)['B2']).toEqual({ t: 'n', v: 2 });
    expect((ws as any)['C3']).toEqual({ t: 'n', v: 3 });
  });

  it('iteration encountering an already-dominated coord leaves maxR/maxC alone', () => {
    // Iterating in insert order: A3 → A1 → B1 pulls `maxR` up to 2 then
    // stays there for A1/B1 (`rc.r > maxR` false), and `maxC` up to 1 at
    // B1 but stays put at A1 (`rc.c > maxC` false). Pins both branches.
    const ws = sheetViewToWorksheet({
      cells: {
        A3: { valuetype: 'n', datatype: 'v', datavalue: 3 },
        A1: { valuetype: 'n', datatype: 'v', datavalue: 1 },
        B1: { valuetype: 'n', datatype: 'v', datavalue: 2 },
      },
    });
    expect(ws['!ref']).toBe('A1:B3');
  });

  it('falls back to A1:A1 blank ref when no cells survive', () => {
    const ws = sheetViewToWorksheet({
      cells: {
        A1: { valuetype: 'b' },
        A2: {},
      },
    });
    expect(ws['!ref']).toBe('A1');
    expect((ws as any)['A1']).toEqual({ t: 's', v: '' });
  });

  it('skips invalid coords', () => {
    const ws = sheetViewToWorksheet({
      cells: {
        invalid: { valuetype: 't', datatype: 't', datavalue: 'x' },
        A1: { valuetype: 't', datatype: 't', datavalue: 'y' },
      },
    });
    expect(ws['!ref']).toBe('A1:A1');
    expect((ws as any)['A1']).toEqual({ t: 's', v: 'y' });
    expect((ws as any)['invalid']).toBeUndefined();
  });

  it('emits !merges for colspan/rowspan cells', () => {
    const ws = sheetViewToWorksheet({
      cells: {
        A1: {
          valuetype: 't',
          datatype: 't',
          datavalue: 'span',
          colspan: 3,
          rowspan: 2,
        },
      },
    });
    expect(ws['!merges']).toEqual([
      { s: { r: 0, c: 0 }, e: { r: 1, c: 2 } },
    ]);
  });

  it('does not emit !merges when no cell spans', () => {
    const ws = sheetViewToWorksheet({
      cells: {
        A1: { valuetype: 'n', datatype: 'v', datavalue: 1 },
      },
    });
    expect(ws['!merges']).toBeUndefined();
  });

  it('merge with only colspan (rowspan=1 default)', () => {
    const ws = sheetViewToWorksheet({
      cells: {
        A1: { valuetype: 't', datatype: 't', datavalue: 'x', colspan: 2 },
      },
    });
    expect(ws['!merges']).toEqual([
      { s: { r: 0, c: 0 }, e: { r: 0, c: 1 } },
    ]);
  });

  it('merge with only rowspan (colspan=1 default)', () => {
    // Pins the second half of `colspan > 1 || rowspan > 1` at line 223.
    // A mutation to `colspan > 1 || false` would drop this merge.
    const ws = sheetViewToWorksheet({
      cells: {
        A1: { valuetype: 't', datatype: 't', datavalue: 'x', rowspan: 3 },
      },
    });
    expect(ws['!merges']).toEqual([
      { s: { r: 0, c: 0 }, e: { r: 2, c: 0 } },
    ]);
  });

  it('!ref spans correctly when cells arrive in decreasing column order', () => {
    // Pins the `rc.c > maxC` guard at line 219 against a mutation that
    // unconditionally assigns `maxC = rc.c`. Iterating B1 then A1 sets
    // maxC to 1, then the A1 visit would clobber it back to 0 if the
    // guard were gone, collapsing !ref to `A1:A1`.
    const ws = sheetViewToWorksheet({
      cells: {
        B1: { valuetype: 'n', datatype: 'v', datavalue: 2 },
        A1: { valuetype: 'n', datatype: 'v', datavalue: 1 },
      },
    });
    expect(ws['!ref']).toBe('A1:B1');
  });
});

describe('sheetViewToBinaryWorkbook', () => {
  it('roundtrips formulas through xlsx', () => {
    const bytes = sheetViewToBinaryWorkbook(
      {
        cells: {
          A1: { valuetype: 'n', datatype: 'v', datavalue: 1 },
          A2: { valuetype: 'n', datatype: 'v', datavalue: 2 },
          A3: {
            valuetype: 'n',
            datatype: 'f',
            datavalue: 3,
            formula: 'SUM(A1:A2)',
          },
        },
      },
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.v).toBe(1);
    expect(sheet.A2.v).toBe(2);
    expect(sheet.A3.v).toBe(3);
    expect(sheet.A3.f).toBe('SUM(A1:A2)');
  });

  it('preserves number format strings', () => {
    const bytes = sheetViewToBinaryWorkbook(
      {
        cells: {
          A1: {
            valuetype: 'n',
            datatype: 'v',
            datavalue: 0.25,
            nontextvalueformat: 1,
          },
        },
        valueformats: ['', '0.00%'],
      },
      'xlsx',
    );
    // SheetJS drops style metadata on `read` by default — pass
    // `cellStyles: true` to retain the `z`/`w` format fields.
    const wb = (XLSX as any).read(bytes, { type: 'array', cellStyles: true });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A1.v).toBe(0.25);
    expect(sheet.A1.z).toBe('0.00%');
    expect(sheet.A1.w).toBe('25.00%');
  });

  it('preserves merged ranges', () => {
    const bytes = sheetViewToBinaryWorkbook(
      {
        cells: {
          A1: {
            valuetype: 't',
            datatype: 't',
            datavalue: 'header',
            colspan: 2,
          },
        },
      },
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet['!merges']).toEqual([
      { s: { r: 0, c: 0 }, e: { r: 0, c: 1 } },
    ]);
  });

  it('empty sheet still produces a valid file', () => {
    const bytes = sheetViewToBinaryWorkbook({ cells: {} }, 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Sheet1']);
  });

  it('honors custom sheet name', () => {
    const bytes = sheetViewToBinaryWorkbook(
      { cells: { A1: { valuetype: 't', datatype: 't', datavalue: 'x' } } },
      'xlsx',
      'Custom',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Custom']);
  });

  it('ods format also roundtrips formulas', () => {
    const bytes = sheetViewToBinaryWorkbook(
      {
        cells: {
          A1: { valuetype: 'n', datatype: 'v', datavalue: 5 },
          A2: {
            valuetype: 'n',
            datatype: 'f',
            datavalue: 25,
            formula: 'A1*A1',
          },
        },
      },
      'ods',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    expect(sheet.A2.v).toBe(25);
    // ODS formula prefix convention: SheetJS reads ODS formulas prefixed
    // with 'of=' or similar — we only assert the formula roundtrip is
    // non-empty, since the exact ODS syntax is format-specific.
    expect(sheet.A2.f).toBeTruthy();
  });
});

function unconvertibleFormatView() {
  const cell = { valuetype: 'n', datatype: 'v', datavalue: 1, nontextvalueformat: 1 };
  return { cells: { A1: cell, A2: cell }, valueformats: ['', 'dddddxx'] };
}

describe('SheetJS format diagnostics', () => {
  it('stay out of the log for every exporter and format', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const view = unconvertibleFormatView();
      for (const format of ['ods', 'fods', 'xlsx'] as const) {
        const single = (XLSX as any).read(sheetViewToBinaryWorkbook(view, format), {
          type: 'array',
        });
        expect(single.Sheets.Sheet1.A2.v).toBe(1);
        const multi = (XLSX as any).read(
          buildMultiSheetWorkbookFromSheets([{ name: 'One', view }], format),
          { type: 'array' },
        );
        expect(multi.Sheets.One.A2.v).toBe(1);
      }
      expect(consoleError).not.toHaveBeenCalled();
      expect(console.error).toBe(consoleError);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('are switched back on when the writer throws', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() =>
        sheetViewToBinaryWorkbook(unconvertibleFormatView(), 'no-such-format' as any),
      ).toThrow();
      expect(console.error).toBe(consoleError);
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('workbook text budget', () => {
  const textView = (text: string) => ({
    cells: { A1: { valuetype: 't', datatype: 't', datavalue: text, comment: text } },
  });

  const samples = [
    'plain',
    '&<>\'"',
    '\t\n',
    '\u0000\u0008\u000b\u000d\u001f\ufffe\uffff',
    ' ',
    '  ',
    ' a b ',
    'a  b' + ' '.repeat(12) + 'c   ',
    'é中😀',
  ];

  it('honors a per-view text ceiling below the production limit', () => {
    const tabs = '\t\t';
    const view = {
      cells: { A1: { valuetype: 't', datatype: 't', datavalue: tabs } },
      maxTextChars: 20,
    };
    // FODS writes each tab as `<text:tab/>` (11); xlsx leaves the character.
    expect(writtenTextChars(tabs, true)).toBe(22);
    expect(writtenTextChars(tabs)).toBe(2);
    expect(() => sheetViewToBinaryWorkbook(view, 'fods')).toThrow(WorkbookTooLargeError);
    expect(sheetViewToBinaryWorkbook(view, 'xlsx').byteLength).toBeGreaterThan(0);
    expect(
      sheetViewToBinaryWorkbook({ cells: view.cells }, 'fods').byteLength,
    ).toBeGreaterThan(0);
  });

  it('counts a cell and its comment as the FODS writer writes them', () => {
    for (const text of samples) {
      const fods = new TextDecoder().decode(sheetViewToBinaryWorkbook(textView(text), 'fods'));
      const written = /<text:p>(.*?)<\/text:p><\/office:annotation><text:p>(.*)<\/text:p><\/table:table-cell>/s.exec(fods);
      expect(written, JSON.stringify(text)).not.toBeNull();
      expect(writtenTextChars(text, true), JSON.stringify(text)).toBe(written![1]!.length);
      expect(written![2]).toBe(written![1]);
    }
  });

  it('counts text as the XLSX writer escapes it', () => {
    for (const text of samples) {
      const zip = (XLSX as any).CFB.read(sheetViewToBinaryWorkbook(textView(text), 'xlsx'), {
        type: 'array',
      });
      const entry = (XLSX as any).CFB.find(zip, '/xl/worksheets/sheet1.xml');
      const sheet = new TextDecoder().decode(new Uint8Array(entry.content));
      const written = /<v(?: xml:space="preserve")?>(.*)<\/v>/s.exec(sheet);
      expect(written, JSON.stringify(text)).not.toBeNull();
      expect(writtenTextChars(text), JSON.stringify(text)).toBe(written![1]!.length);
    }
  });

  it('counts a formula as each writer writes it', () => {
    const view = {
      cells: {
        A1: { valuetype: 'n', datatype: 'f', datavalue: 3, formula: 'B1+$C$2&"<"+SUM(D1:E9)' },
      },
    };
    const fods = new TextDecoder().decode(sheetViewToBinaryWorkbook(view, 'fods'));
    expect(fods).toContain(
      'table:formula="of:=[.B1]+[.$C$2]&amp;&quot;&lt;&quot;+SUM([.D1:.E9])"',
    );
    // 744 rows of 4096 tabs leave 32,768 characters under the production
    // ceiling. Pin that arithmetic here; the boundary itself is exercised
    // against a small injected ceiling so the dry run does not scan 32 MiB.
    const room = MAX_WORKBOOK_TEXT_CHARS - 744 * 4096 * 11;
    expect(room).toBe(32_768);
    // Formula cell is 51 written fods chars (39 escaped + 4 refs × 3).
    // Two tabs are 22. Pad of 10 lands exactly on the ceiling (`>` not `>=`).
    const formulaChars = 51;
    const tabChars = 22;
    const padChars = 10;
    const ceiling = formulaChars + tabChars + padChars;
    const pad = (chars: number) => ({
      valuetype: 't',
      datatype: 't',
      datavalue: 'a'.repeat(chars),
    });
    const sheet = (chars: number) => ({
      cells: {
        ...view.cells,
        A2: { valuetype: 't', datatype: 't', datavalue: '\t\t' },
        B1: pad(chars),
      },
      maxTextChars: ceiling,
    });
    expect(sheetViewToBinaryWorkbook(sheet(padChars), 'fods').byteLength).toBeGreaterThan(
      ceiling,
    );
    const over = sheet(padChars + 1);
    expect(() => sheetViewToBinaryWorkbook(over, 'fods')).toThrow(WorkbookTooLargeError);
    expect(sheetViewToBinaryWorkbook(over, 'xlsx').byteLength).toBeGreaterThan(0);
  });

  it('refuses a workbook whose written text is over the limit, in every exporter', () => {
    // Two tabs are 22 written fods/ods characters and 2 xlsx characters.
    // A ceiling of 20 is enough to tell the writers apart without a 32 MiB sheet.
    const ceiling = 20;
    const tabs = { valuetype: 't', datatype: 't', datavalue: '\t\t' };
    const view = { cells: { A1: tabs, A2: tabs }, maxTextChars: ceiling };
    for (const format of ['ods', 'fods'] as const) {
      expect(() => sheetViewToBinaryWorkbook(view, format)).toThrow(WorkbookTooLargeError);
    }
    expect(readBack(sheetViewToBinaryWorkbook(view, 'xlsx'))).toHaveLength(2);

    // One sheet of two tabs is 22 written characters; two sheets are 44.
    const multiCeiling = 30;
    const half = { cells: { A1: tabs } };
    expect(
      buildMultiSheetWorkbookFromSheets([{ name: 'a', view: half }], 'fods', multiCeiling)
        .byteLength,
    ).toBeGreaterThan(22);
    expect(() =>
      buildMultiSheetWorkbookFromSheets(
        [
          { name: 'a', view: half },
          { name: 'b', view: half },
        ],
        'fods',
        multiCeiling,
      ),
    ).toThrow(new WorkbookTooLargeError());

    // A C0 control is written as `_x0001_` (7 chars) by every exporter.
    expect(() =>
      sheetViewToBinaryWorkbook(
        {
          cells: { A1: { valuetype: 't', datatype: 't', datavalue: '\u0001\u0001\u0001' } },
          maxTextChars: ceiling,
        },
        'xlsx',
      ),
    ).toThrow(WorkbookTooLargeError);

    const csv = '"\t\t"\n';
    expect(() => csvToBinaryWorkbook(csv, 'fods', ceiling)).toThrow(WorkbookTooLargeError);
    expect(() => buildMultiSheetWorkbook([{ name: 'a', csv }], 'ods', ceiling)).toThrow(
      WorkbookTooLargeError,
    );
  });
});

describe('ods/fods merge-work budget', () => {
  function mergedColumn(rows: number): { cells: Record<string, unknown> } {
    const cells: Record<string, unknown> = {};
    for (let r = 1; r <= rows; r++) {
      cells[`A${r}`] = { valuetype: 'n', datatype: 'v', datavalue: 1, colspan: 2 };
    }
    return { cells };
  }

  it('budget is 2,000 merges on a full 200,000-cell sheet', () => {
    expect(MAX_ODS_MERGE_WORK).toBe(400_000_000);
  });

  it.each(['ods', 'fods'] as const)('rejects a %s sheet one row past the budget', (format) => {
    const view = mergedColumn(20_001);
    let thrown: unknown;
    try {
      sheetViewToBinaryWorkbook(view, format);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ExportMergeWorkTooLargeError);
    const err = thrown as ExportMergeWorkTooLargeError;
    expect(err.name).toBe('ExportMergeWorkTooLargeError');
    expect(err.work).toBe(20_001 * 20_001);
    expect(err.message).toBe(
      'ods/fods export exceeds 400000000 merge lookups (400040001); export as xlsx instead',
    );
  });

  it('exports a sheet exactly at the budget', () => {
    const bytes = sheetViewToBinaryWorkbook(mergedColumn(20_000), 'fods');
    const text = new TextDecoder().decode(bytes);
    expect(text.match(/table:number-columns-spanned="2"/g)).toHaveLength(20_000);
  });

  it('leaves xlsx unbounded: its writer emits merges in one pass', () => {
    const bytes = sheetViewToBinaryWorkbook(mergedColumn(20_001), 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.Sheets[wb.SheetNames[0]]['!merges']).toHaveLength(20_001);
  });

  it('counts every cell of !ref, not only the merged ones', () => {
    const view = mergedColumn(2_001);
    view.cells['A200000'] = { valuetype: 'n', datatype: 'v', datavalue: 1 };
    expect(() => sheetViewToBinaryWorkbook(view, 'ods')).toThrow(ExportMergeWorkTooLargeError);
    expect(() => sheetViewToBinaryWorkbook(mergedColumn(2_001), 'ods')).not.toThrow();
  });

  it.each(['ods', 'fods'] as const)('shares one %s budget across the sheets of a multi-sheet workbook', (format) => {
    const sheets = [
      { name: 'One', view: mergedColumn(15_000) },
      { name: 'Two', view: mergedColumn(15_000) },
    ];
    expect(() => buildMultiSheetWorkbookFromSheets(sheets, format)).toThrow(
      new ExportMergeWorkTooLargeError(2 * 15_000 * 15_000),
    );
  });

  it('leaves a multi-sheet xlsx workbook unbounded by the ods/fods merge budget', () => {
    const sheets = [
      { name: 'One', view: mergedColumn(15_000) },
      { name: 'Two', view: mergedColumn(15_000) },
    ];
    const wb = (XLSX as any).read(buildMultiSheetWorkbookFromSheets(sheets, 'xlsx'), {
      type: 'array',
    });
    expect(wb.SheetNames).toEqual(['One', 'Two']);
    expect(wb.Sheets['Two']['!merges']).toHaveLength(15_000);
  });

  it('multi-sheet ods under the budget keeps its merges', () => {
    const bytes = buildMultiSheetWorkbookFromSheets(
      [
        { name: 'Merged', view: mergedColumn(3) },
        { name: 'Plain', view: { cells: {} } },
      ],
      'ods',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Merged', 'Plain']);
    expect(wb.Sheets['Merged']['!merges']).toHaveLength(3);
    expect(wb.Sheets['Plain']['!merges']).toBeUndefined();
  });

  it('zero-sheet ods fallback is not affected', () => {
    const wb = (XLSX as any).read(buildMultiSheetWorkbookFromSheets([], 'ods'), { type: 'array' });
    expect(wb.SheetNames).toEqual(['Sheet1']);
  });
});

describe('buildMultiSheetWorkbookFromSheets', () => {
  it('builds a workbook with one view per sheet', () => {
    const bytes = buildMultiSheetWorkbookFromSheets(
      [
        {
          name: 'Alpha',
          view: {
            cells: {
              A1: { valuetype: 'n', datatype: 'v', datavalue: 1 },
            },
          },
        },
        {
          name: 'Beta',
          view: {
            cells: {
              A1: {
                valuetype: 'n',
                datatype: 'f',
                datavalue: 10,
                formula: 'Alpha!A1*10',
              },
            },
          },
        },
      ],
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Alpha', 'Beta']);
    expect(wb.Sheets['Beta'].A1.f).toBe('Alpha!A1*10');
  });

  it('falls back to blank Sheet1 when given zero sheets', () => {
    const bytes = buildMultiSheetWorkbookFromSheets([], 'xlsx');
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Sheet1']);
    const sheet = wb.Sheets['Sheet1'];
    expect(sheet['!ref']).toBe('A1');
    expect(sheet.A1?.v ?? '').toBe('');
  });

  it('preserves a first-sheet name matching the mutator placeholder', () => {
    // Parallels the same test on `buildMultiSheetWorkbook` — pins the
    // `used: string[] = []` initializer against a seed mutation.
    const bytes = buildMultiSheetWorkbookFromSheets(
      [
        {
          name: 'Stryker was here',
          view: { cells: { A1: { valuetype: 'n', datatype: 'v', datavalue: 1 } } },
        },
      ],
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['Stryker was here']);
  });

  it('sanitizes and deduplicates sheet names', () => {
    const bytes = buildMultiSheetWorkbookFromSheets(
      [
        { name: 'A/B', view: { cells: {} } },
        { name: 'A_B', view: { cells: {} } }, // collision after sanitize
      ],
      'xlsx',
    );
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    expect(wb.SheetNames).toEqual(['A_B', 'A_B (2)']);
  });
});

describe('parseMultiSheetWorkbook', () => {
  it('round-trips through build+parse preserving sheet order and content', () => {
    const input = [
      { name: 'Alpha', csv: 'a,b\n1,2\n' },
      { name: 'Beta', csv: 'c,d\n3,4\n' },
    ];
    const bytes = buildMultiSheetWorkbook(input, 'xlsx');
    const out = parseMultiSheetWorkbook(bytes);
    expect(out.map((s) => s.name)).toEqual(['Alpha', 'Beta']);
    // Assert the `\n` row separator survived — pins the RS option at
    // line 477 against a mutation to empty string, which would collapse
    // the two rows onto one line.
    expect(out[0]?.csv).toMatch(/a,b\n1,2/);
    expect(out[1]?.csv).toMatch(/c,d\n3,4/);
  });

  it('returns the blank Sheet1 from an empty-build workbook', () => {
    const bytes = buildMultiSheetWorkbook([], 'xlsx');
    const out = parseMultiSheetWorkbook(bytes);
    expect(out.length).toBe(1);
    expect(out[0]?.name).toBe('Sheet1');
  });

  it('skips sheets declared in SheetNames but missing from Sheets', () => {
    const syntheticWb = {
      SheetNames: ['Real', 'Phantom'],
      Sheets: { Real: (XLSX as any).utils.aoa_to_sheet([['x']]) },
    };
    const mockRead = () => syntheticWb;
    const out = parseMultiSheetWorkbook(new Uint8Array(), mockRead);
    expect(out.map((s) => s.name)).toEqual(['Real']);
  });

  it('tolerates a workbook whose SheetNames is missing (defensive)', () => {
    const mockRead = () => ({ Sheets: {} });
    const out = parseMultiSheetWorkbook(new Uint8Array(), mockRead);
    expect(out).toEqual([]);
  });
});

describe('number formats of earlier workbooks', () => {
  const CANARY = '"Offer for Initech: $"0"M"';
  const plain = { cells: { A1: { valuetype: 'n', datavalue: 5 } } };
  const formatted = {
    cells: { A1: { valuetype: 'n', datavalue: 48, nontextvalueformat: 1 } },
    valueformats: ['', CANARY],
  };
  const styles = (bytes: Uint8Array): string => {
    const zip = (XLSX as any).CFB.read(bytes, { type: 'array' });
    const file = (XLSX as any).CFB.find(zip, '/xl/styles.xml');
    return new TextDecoder().decode(Uint8Array.from(file.content));
  };
  const displayedA1 = (bytes: Uint8Array): string => {
    const wb = (XLSX as any).read(bytes, { type: 'array' });
    return wb.Sheets[wb.SheetNames[0]].A1.w;
  };
  const builders: Array<[string, () => Uint8Array]> = [
    ['sheetViewToBinaryWorkbook', () => sheetViewToBinaryWorkbook(plain, 'xlsx')],
    [
      'buildMultiSheetWorkbookFromSheets',
      () => buildMultiSheetWorkbookFromSheets([{ name: 'S', view: plain }], 'xlsx'),
    ],
    ['csvToBinaryWorkbook', () => csvToBinaryWorkbook('5', 'xlsx')],
    ['buildMultiSheetWorkbook', () => buildMultiSheetWorkbook([{ name: 'S', csv: '5' }], 'xlsx')],
  ];

  it.each(builders)('%s does not publish them', (_name, build) => {
    expect(styles(sheetViewToBinaryWorkbook(formatted, 'xlsx'))).toContain('Initech');
    expect(styles(build())).not.toContain('Initech');
  });

  it.each(builders)('%s does not take its format ids from them', (_name, build) => {
    (XLSX as any).SSF.load('General', 9);
    const bytes = build();
    expect(displayedA1(bytes)).toBe('5');
    expect(styles(bytes)).not.toMatch(/<xf numFmtId="(?!0")/);
  });
});

it('keeps the XLSX formula when its cached text exceeds Excel’s cell limit', () => {
  const value = '文'.repeat(32_768);
  const view = {cells:{ A1:{datatype:'f',valuetype:'t',formula:'REPT("文",32768)',datavalue:value},
    B1:{datatype:'f',valuetype:'t',formula:'"short"',datavalue:'short'} }};
  const bytes = sheetViewToBinaryWorkbook(view,'xlsx');
  const sheet = XLSX.read(bytes, {type:'array',cellFormula:true}).Sheets.Sheet1!;
  expect(sheet.A1.f).toBe(view.cells.A1.formula);
  expect(sheet.B1.v).toBe('short');
  expect(view.cells.A1.datavalue).toBe(value);
});

const localCell = (formula: string) => ({ valuetype: "n", datatype: "f", datavalue: 3, formula });
it.each(["xlsx", "ods", "fods"] as const)(
  "rebinds a forward reference on %s export and import into a new workbook",
  (format) => {
    const cell = localCell("'first.27'!A1+1");
    const bytes = buildMultiSheetWorkbookFromSheets(
      [
        { subroom: "first.19", name: "Total", view: { cells: { A1: cell } } },
        {
          subroom: "first.27",
          name: "Prices",
          view: { cells: { A1: { valuetype: "n", datatype: "v", datavalue: 2 } } },
        },
      ],
      format,
    );
    expect(cell.formula).toBe("'first.27'!A1+1");
    const imported = buildMultiSheetImport(bytes, "second", undefined, 5);
    expect(imported.subSheets[0]!.save).toContain("second.6");
    expect(imported.subSheets[0]!.save).not.toContain("first.27");
  },
);
it("uses the first matching final title and preserves constants and external formulas", () => {
  const cell = localCell(`"'old.2'!B1"&"old.2"!C1&'other'!A1`);
  const rows = [
    { name: "O'Brien", subroom: "old.1", view: { cells: { A1: cell } } },
    { name: "O'Brien", subroom: "old.2", view: { cells: { A1: cell } } },
    { name: "Alias", subroom: "old.2", view: { cells: { A1: cell } } },
  ];
  const file = buildMultiSheetWorkbookFromSheets(rows, "xlsx");
  expect(XLSX.read(file, { type: "array" }).Sheets.Alias!.A1.f).toBe(
    `"'old.2'!B1"&'O''Brien (2)'!C1&'other'!A1`,
  );
  expect(() => buildMultiSheetWorkbookFromSheets(rows, "xlsx", 1)).toThrow(WorkbookTooLargeError);
});
