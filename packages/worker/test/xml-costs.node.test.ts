// not Bend: compare the XML preflight with independently counted host strings.
import { expect, it } from 'vite-plus/test';
import {
  chargeXmlSharedFormulaCopies as copies, enforceOdfXmlLimits as odf,
  ImportArchiveTooLargeError, ImportDimensionsTooLargeError,
  MAX_IMPORT_ARCHIVE_UNCOMPRESSED_BYTES as limit,
} from '../src/lib/xlsx-import.ts';

function table(rows: number, cols: number, content: string, attributes = '') {
  return `<table:table><table:table-row table:number-rows-repeated="${rows}">` +
    `<table:table-cell table:number-columns-repeated="${cols}"${attributes}>` +
    `${content}</table:table-cell></table:table-row></table:table>`;
}

it('charges only additional copies of the source, but every expanded space, tab and line break', () => {
  const content = '<text:p>紙😀<text:s text:c="6"/>12<text:tab/><text:line-break/></text:p>';
  for (const [rows, cols] of [[1, 1], [1, 5], [4, 1], [3, 2]] as const) {
    const xml = table(rows, cols, content, ' table:formula="of:=1+2"');
    const cost = (rows * cols - 1) * '紙😀12of:=1+2'.length + rows * cols * 8;
    expect(odf(xml, 21)).toBe(21 + cost);
    expect(odf(xml, limit - cost)).toBe(limit);
    expect(() => odf(xml, limit - cost + 1)).toThrow(new ImportArchiveTooLargeError(limit + 1));
  }
});

it('resets cell and row repeats and dimensions at the next sheet', () => {
  const a = table(2, 3, '<text:p>a</text:p>');
  const b = table(3, 2, '<text:p>b</text:p>', ' office:string-value="12"');
  expect(odf(a + b)).toBe(5 + 15);
  expect(odf(table(100000, 2, ''))).toBe(0);
  expect(() => odf(table(100001, 2, ''))).toThrow(new ImportDimensionsTooLargeError(100001, 2));
  expect(() => odf(table(2, 703, ''))).toThrow(new ImportDimensionsTooLargeError(2, 703));
  expect(() => odf(table(100000, 1, '') + table(100001, 1, ''))).toThrow(new ImportDimensionsTooLargeError(100001, 1));
});

it('accounts for copied annotations, links and repeated paragraphs separately', () => {
  const link = '<text:a xlink:href="page">';
  const note = '<office:annotation><dc:creator>Ann</dc:creator><text:p>note</text:p></office:annotation>';
  const xml = table(2, 3, note + `<text:p>${link}a</text:a></text:p><text:p>b</text:p>`);
  const repeatedText = 'Annnoteab'.length * 5;
  const extraColumn = '</office:annotation>'.length + 'Annnote'.length + 2 * link.length;
  expect(odf(xml)).toBe(repeatedText + 4 * extraColumn);
  expect(odf(table(3, 1, note))).toBe(2 * 'Annnote'.length);
  expect(odf(table(2, 4, '<text:p>a</text:p><text:p>b</text:p>'))).toBe(7 * 3);
});

it('measures number-format widths once, and style text per additional column', () => {
  for (const name of ['decimal-places', 'min-decimal-places', 'min-integer-digits',
    'min-exponent-digits', 'min-numerator-digits', 'min-denominator-digits']) {
    const format = (n: number) => `<number:number number:${name}="${n}"/>`;
    expect(odf(format(0))).toBe(0);
    expect(odf(format(4096))).toBe(4096 * 40);
    expect(() => odf(format(4097))).toThrow(new ImportArchiveTooLargeError(4097, 4096));
  }
  for (const kind of ['number', 'currency', 'percentage', 'date', 'time', 'text', 'boolean']) {
    const style = `<number:${kind}-style style:name="N"><number:number number:decimal-places="3"/>` +
      `<number:text>kg</number:text></number:${kind}-style>`;
    const mapping = '<style:style style:name="C" style:data-style-name="N"/>';
    const cells = table(2, 3, '', ' table:style-name="C"');
    expect(odf(style + mapping + cells)).toBe(120 + 7 + 4 * (6 + 8 + 7 + 8));
    expect(odf(style + mapping + cells, 0, false)).toBe(120);
  }
});

function worksheet(base: string, next: string, formula: string) {
  return `<worksheet><sheetData><row><c r="${base}"><f t="shared" si="7">${formula}</f></c></row>` +
    `<row><c r="${next}"><f t="shared" si="7"/></c></row></sheetData></worksheet>`;
}

it('charges shifted addresses including mixed absolute references and minimum scan cost', () => {
  for (const [from, to, formula, shifted] of [
    ['B1', 'C2', 'Z9+$Z9+Z$9+$Z$9', 'AA10+$Z10+AA$9+$Z$9'],
    ['A1', 'B2', 'ZZ99+Z999', 'AAA100+AA1000'],
    ['A1', 'B2', 'SUM(Z9:Z99)', 'SUM(AA10:AA100)'],
    ['AA10', 'Z9', 'AA10', 'Z9'],
    ['XFD1048575', 'XFD1048576', '1', '1'],
    ['A1', 'B2', '1+_x0041_1+&#x5A;9', '1+B2+AA10'],
    ['A1', 'B2', '_xlfn.SUM(<![CDATA[Z9]]>)', 'SUM(AA10)'],
  ] as const) {
    const source = formula.replace('_x0041_', 'A').replace('&#x5A;', 'Z').replace('_xlfn.', '').replace('<![CDATA[Z9]]>', 'Z9');
    const charge = Math.max(from.length, source.length, shifted.length);
    const xml = worksheet(from, to, formula);
    expect(copies(xml, 19)).toBe(19 + charge);
    expect(copies(xml, limit - charge)).toBe(limit);
    expect(() => copies(xml, limit - charge + 1)).toThrow(new ImportArchiveTooLargeError(limit + 1));
  }
});
