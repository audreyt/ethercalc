// not Bend: pin the SheetJS coordinate and XML writer contracts.
import { expect, it } from 'vite-plus/test';
import {
  enforceSocialCalcColumnLimit as area, ImportColumnOutOfRangeError as BadColumn,
  ImportRowOutOfRangeError as BadRow, ImportDimensionsTooLargeError as TooLarge,
} from '../src/lib/xlsx-import.ts';
import { writtenTextChars, writtenXmlBytes, writtenOdsStyleChars, odsWriterFinishes } from '../src/lib/xlsx-build.ts';

it('accounts for the declared rectangle and actual coordinates independently', () => {
  expect(area({})).toBe(1);
  expect(area({ '!ref': 'B3:E5' })).toBe(12);
  expect(area({ '!ref': 'B3:E5', A7: {}, F1: {} })).toBe(42);
  expect(area({ '!ref': 'ZZ1048576' })).toBe(1);
  expect(area({ '!ref': 'A1:B100000' })).toBe(200000);
  expect(area({ ZZ1: {} })).toBe(702);
  expect(() => area({ A1048576: {} })).toThrow(new TooLarge(1048576, 1));
  for (const coord of ['AAA3', 'AAC17']) {
    const error = new BadColumn(coord, coord === 'AAA3' ? 703 : 705);
    for (const ref of [coord, `B2:${coord}`]) expect(() => area({ '!ref': ref })).toThrow(error);
    expect(() => area({ [coord]: {} })).toThrow(error);
  }
  for (const ref of ['A1048577', 'A2:A1048577']) {
    expect(() => area({ '!ref': ref })).toThrow(new BadRow('A1048577', 1048577));
  }
  expect(() => area({ A1048577: {} })).toThrow(new BadRow('A1048577', 1048577));
  expect(() => area({ bad: {} })).toThrow(new BadColumn('unparseable:bad', NaN));
});

it.each(['s', 'e'])('reports the exact failing merge endpoint %s', (end) => {
  const measure = (c: unknown, r: unknown) => area({
    '!merges': [{ s: { c: 0, r: 0 }, e: { c: 0, r: 0 }, [end]: { c, r } }],
  });
  expect(measure(701, 2)).toBe(2106);
  expect(() => measure(702, 7)).toThrow(new BadColumn('AAA8', 703));
  expect(() => measure(703, undefined)).toThrow(new BadColumn('AAB1', 704));
  for (const [c, value] of [[-1, -1], [3.25, 3], [Infinity, NaN], ['3', NaN]] as const) {
    expect(() => measure(c, 1)).toThrow(new BadColumn(`merge:${end}.c=${c}`, value));
  }
  for (const r of [-1, 2.5, 1048576]) expect(() => measure(1, r)).toThrow(new BadRow(`B${r + 1}`, r + 1));
  expect(() => measure(0, undefined)).toThrow(new BadRow('Aundefined', NaN));
});

it('accounts for escaped text, paragraph whitespace and UTF-8 independently', () => {
  for (const [raw, xml] of [
    ['&<>"\'', '&amp;&lt;&gt;&quot;&apos;'], ['\t\n', '<text:tab/></text:p><text:p>'],
    [' a b ', '<text:s/>a b<text:s/>'], ['  ', '<text:s text:c="2"/>'],
    ['x          y', 'x<text:s text:c="10"/>y'], ['\u001f\ufffe', '_x001F__xFFFE_'],
    ['\x7f\x80\u07ff\u0800\ufffd😀', '\x7f\x80\u07ff\u0800\ufffd😀'],
  ] as const) {
    expect(writtenTextChars(raw, true)).toBe(xml.length);
    expect(writtenTextChars(raw, true, true)).toBe(new TextEncoder().encode(xml).length);
  }
  expect(writtenTextChars(' \t\n ')).toBe(4);
});

function book(sheet: Record<string, unknown>) {
  return { SheetNames: ['Page'], Sheets: { Page: { '!ref': 'A1', ...sheet } } };
}

it('counts sparse rows, positions, merges, cached values, formulas, styles and notes', () => {
  const grid = book({
    '!ref': 'B3:D6', '!merges': [{ s: { c: 1, r: 2 }, e: { c: 2, r: 2 } }],
    B3: { v: 123, z: '0' }, C4: { v: ' a', f: 'B3+Z$1', z: '0', c: [{ t: '&' }] },
  });
  expect(writtenXmlBytes(grid, 'xlsx')).toBe(2 * 44 + 64 + 2 * 37 + 3 + 2 + 42 + 7 + 6 + 2 * 8 + 750 + 5);
  for (const format of ['ods', 'fods'] as const) {
    expect(writtenXmlBytes(grid, format)).toBe(6 * 53 + 16 * 38 + 110 + 2 * 54 + 25 + 6 + 10 + 21 + 21 + 6 + 6 + 2 * 28 + 78 + 5 + 352);
  }
});

it('accounts for large cells only above two MiB, including wrapper bytes', () => {
  const size = 2 * 1024 * 1024;
  // Each &quot; costs six bytes. Keep the exact wire boundary without
  // instrumenting two million individual iterations per assertion.
  const textBytes = size - 37;
  const v = '"'.repeat(Math.floor(textBytes / 6)) + 'a'.repeat(textBytes % 6);
  expect(writtenXmlBytes(book({ A1: { v } }), 'xlsx')).toBe(44 + size);
  expect(writtenXmlBytes(book({ A1: { v: v + 'a' } }), 'xlsx')).toBe(44 + 3 * (size + 1));
});

it('measures distinct ODF formats once per book using the first section', () => {
  for (const [z, chars, elements] of [
    ['YYYY-MM-DD;0', 10, 3], ['hh:mm:ss', 8, 5], ['"day"0', 16, 1], ['0.00', 4, 0],
    ['aE$/:', 5, 5], ['\\y', 2, 2],
  ] as const) {
    const cell = { v: 1, z };
    const grid = { SheetNames: ['A', 'B'], Sheets: { A: book({ A1: cell }).Sheets.Page, B: book({ A1: cell }).Sheets.Page } };
    expect(writtenXmlBytes(grid, 'ods')).toBe(2 * (53 + 38 + 54 + 25 + 2 + 28) + 350 + 2 * chars + 64 * elements);
    expect(writtenOdsStyleChars(z)).toBe(256 + 60 * z.length);
  }
  for (const format of ['0.00E+00', 'yyyy-mm-dd hh:mm:ss', '[h]:mm', '"$"0', '0"kg"']) expect(odsWriterFinishes(format)).toBe(true);
  for (const format of ['0";"', 'ss\\"', '[Red]"#"0', '#,##0.00E+00"kg']) expect(odsWriterFinishes(format)).toBe(false);
});
