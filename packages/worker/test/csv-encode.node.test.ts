import { describe, it, expect } from 'vite-plus/test';

import { ExportSizeError } from '@ethercalc/socialcalc-headless';

import { encodeSafeCSV } from '../src/lib/csv-encode.ts';
import { parseCSV } from '../src/lib/csv-parse.ts';
import { ExportWriter } from '../src/lib/export-writer.ts';

const encodeCSV = (rows: string[][], out?: ExportWriter): string =>
  Buffer.concat(encodeSafeCSV(rows, out)).toString();
/** A field in the second column, where no `sep=` rule applies: as written, and as parsed. */
const encodeCSVField = (field: string): string => encodeCSV([['', field]]).slice(1, -1);
const neutralizeCSVFormula = (field: string): string => parseCSV(encodeCSV([['', field]]))[0]![1]!;
const neutralizeCSVDocument = (csv: string): string => encodeCSV(parseCSV(csv));

/**
 * Pure tests for the minimal CSV encoder. Exercises the field-level quoting
 * rules and the document-level encoder, plus a round-trip sanity check
 * against the sibling parser.
 */
describe('encodeCSVField', () => {
  it('emits plain fields verbatim', () => {
    expect(encodeCSVField('hello')).toBe('hello');
    expect(encodeCSVField('/room.1')).toBe('/room.1');
    expect(encodeCSVField('')).toBe('');
  });

  it('quotes fields containing commas', () => {
    expect(encodeCSVField('a,b')).toBe('"a,b"');
  });

  it('quotes fields containing double quotes and doubles them', () => {
    expect(encodeCSVField('he said "hi"')).toBe('"he said ""hi"""');
  });

  it('quotes fields containing LF', () => {
    expect(encodeCSVField('a\nb')).toBe('"a\nb"');
  });

  it('quotes fields containing CR', () => {
    expect(encodeCSVField('a\rb')).toBe('"a\rb"');
  });
});

describe('encodeCSV', () => {
  it('returns empty string for empty input', () => {
    expect(encodeCSV([])).toBe('');
  });

  it('emits LF-terminated rows', () => {
    expect(
      encodeCSV([
        ['a', 'b'],
        ['1', '2'],
      ]),
    ).toBe('a,b\n1,2\n');
  });

  it('quotes only the fields that need it', () => {
    expect(encodeCSV([['/room.1', 'Tab, the first']])).toBe(
      '/room.1,"Tab, the first"\n',
    );
  });

  it('round-trips through parseCSV', () => {
    const rows = [
      ['url', 'title'],
      ['/r.1', 'First'],
      ['/r.2', 'with "quotes"'],
      ['/r.3', 'with,comma'],
      ['/r.4', 'with\nnewline'],
    ];
    expect(parseCSV(encodeCSV(rows))).toEqual(rows);
  });

  it('charges doubled quotes and inner guards to the escape budget', () => {
    const rows = [['a""b', 'x;"=1;-5']];
    expect(encodeCSV(rows, new ExportWriter(4))).toBe('"a""""b","x;""\'=1;-5"\n');
    expect(() => encodeCSV(rows, new ExportWriter(3))).toThrow(ExportSizeError);
  });
});

describe('neutralizeCSVFormula', () => {
  it('prefixes formula-trigger leading characters with a quote', () => {
    expect(neutralizeCSVFormula('=1+1')).toBe("'=1+1");
    expect(neutralizeCSVFormula('+cmd')).toBe("'+cmd");
    expect(neutralizeCSVFormula('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(neutralizeCSVFormula('=HYPERLINK("http://x","go")')).toBe(
      '\'=HYPERLINK("http://x","go")',
    );
    // Tab/CR are trimmed by comma-splitting apps (hence the leading quote)
    // and are field/record breaks for others (hence the inner one).
    expect(neutralizeCSVFormula('\t=evil')).toBe("'\t'=evil");
    expect(neutralizeCSVFormula('\r=evil')).toBe("'\r'=evil");
  });

  it('prefixes triggers that a non-comma delimiter would make field-leading', () => {
    expect(neutralizeCSVFormula("x;=cmd|' /C calc'!A0")).toBe("x;'=cmd|' /C calc'!A0");
    expect(neutralizeCSVFormula('x\t+cmd')).toBe("x\t'+cmd");
    expect(neutralizeCSVFormula('x|@SUM(A1)')).toBe("x|'@SUM(A1)");
    expect(neutralizeCSVFormula('x\n=A5')).toBe("x\n'=A5");
    expect(neutralizeCSVFormula('x\r\n-A5')).toBe("x\r\n'-A5");
    expect(neutralizeCSVFormula('x;"=A5"')).toBe('x;"\'=A5"');
    expect(neutralizeCSVFormula('x;\uFEFF=A5')).toBe("x;'\uFEFF=A5");
    expect(neutralizeCSVFormula('=a;=b|=c')).toBe("'=a;'=b|'=c");
  });

  it('leaves inner plain numbers and mid-run trigger characters untouched', () => {
    expect(neutralizeCSVFormula('x;-5;+3.14|-1e9')).toBe('x;-5;+3.14|-1e9');
    expect(neutralizeCSVFormula('x;\uFEFF-5')).toBe('x;\uFEFF-5');
    expect(neutralizeCSVFormula('x;-5;-y')).toBe("x;-5;'-y");
    expect(neutralizeCSVFormula('a;b=c;d-e')).toBe('a;b=c;d-e');
    expect(neutralizeCSVFormula('a; =b')).toBe('a; =b');
  });

  it('looks past a leading U+FEFF, which readers drop as a BOM', () => {
    expect(neutralizeCSVFormula('\uFEFF=1+1')).toBe("'\uFEFF=1+1");
    expect(neutralizeCSVFormula('\uFEFF\uFEFF=1+1')).toBe("'\uFEFF\uFEFF=1+1");
    expect(neutralizeCSVFormula('\uFEFF-5+cmd')).toBe("'\uFEFF-5+cmd");
    expect(neutralizeCSVFormula('\uFEFF\t=evil')).toBe("'\uFEFF\t'=evil");
    // A number or plain text behind the BOM is still just that.
    expect(neutralizeCSVFormula('\uFEFF-5')).toBe('\uFEFF-5');
    expect(neutralizeCSVFormula('\uFEFFhello')).toBe('\uFEFFhello');
    // Only a leading run is skipped — a trigger further in is not a lead.
    expect(neutralizeCSVFormula('a\uFEFF=1+1')).toBe('a\uFEFF=1+1');
  });

  it('strips NUL, which readers discard, ahead of the trigger checks', () => {
    expect(neutralizeCSVFormula('\0=1+1')).toBe("'=1+1");
    expect(neutralizeCSVFormula('\0\0\uFEFF\0=1+1')).toBe("'\uFEFF=1+1");
    expect(neutralizeCSVFormula('x;\0=A5')).toBe("x;'=A5");
    expect(neutralizeCSVFormula('x;"\0"\0=A5')).toBe('x;""\'=A5');
    // A NUL beside every character makes the bytes decode as UTF-16.
    expect(neutralizeCSVFormula('\0=\0A\x005\0')).toBe("'=A5");
    expect(neutralizeCSVFormula('a,\0=\0A\x005\0\n\0')).toBe('a,=A5\n');
    expect(neutralizeCSVFormula('\0-\x005')).toBe('-5');
    expect(neutralizeCSVFormula('\0')).toBe('');
    // Fields that span several slices.
    expect(neutralizeCSVFormula('a\0')).toBe('a');
    expect(neutralizeCSVFormula(`${'\0'.repeat(10_000)}=A5`)).toBe("'=A5");
    expect(neutralizeCSVFormula('\0a \n'.repeat(5_000))).toBe('a \n'.repeat(5_000));
  });

  it('leaves plain numbers (including signed/scientific) untouched', () => {
    expect(neutralizeCSVFormula('-5')).toBe('-5');
    expect(neutralizeCSVFormula('+3.14')).toBe('+3.14');
    expect(neutralizeCSVFormula('-1e9')).toBe('-1e9');
    expect(neutralizeCSVFormula('.5')).toBe('.5');
    expect(neutralizeCSVFormula('42')).toBe('42');
    // Multi-digit integer part: pins the integer branch's `\d+` (a mutant
    // narrowing it to a single `\d` would reject '-12', wrongly quoting it).
    expect(neutralizeCSVFormula('-12')).toBe('-12');
    // Multi-digit decimal-only form: pins the `.\d+` alternative's digit
    // class and repetition (mutants swapping to `.\D+` or a single `.\d`
    // would reject '+.55', wrongly quoting it).
    expect(neutralizeCSVFormula('+.55')).toBe('+.55');
    // Multi-digit exponent: pins the exponent's `\d+` (a mutant narrowing
    // it to `\d?` would reject '+1e10', wrongly quoting it).
    expect(neutralizeCSVFormula('+1e10')).toBe('+1e10');
    // Negative exponent sign: pins the exponent sign class `[+-]?` (a
    // mutant negating it to `[^+-]?` would reject '-1e-10').
    expect(neutralizeCSVFormula('-1e-10')).toBe('-1e-10');
  });

  it('leaves ordinary text untouched', () => {
    expect(neutralizeCSVFormula('hello')).toBe('hello');
    expect(neutralizeCSVFormula('')).toBe('');
    expect(neutralizeCSVFormula('a=b')).toBe('a=b');
  });

  it('quotes trigger-led values that are near-numeric but not fully numeric', () => {
    // A leading numeric run followed by trailing non-digit garbage is not a
    // genuine number. Pins the `$` end anchor (a mutant dropping it would
    // let the leading '+5' match CSV_NUMERIC as a prefix, wrongly leaving
    // '+5xyz' unquoted even though it isn't a plain number).
    expect(neutralizeCSVFormula('+5xyz')).toBe("'+5xyz");
  });
});

describe('neutralizeCSVDocument', () => {
  it('round-trips benign documents byte-for-byte', () => {
    expect(neutralizeCSVDocument('a,b\n1,2\n')).toBe('a,b\n1,2\n');
    expect(neutralizeCSVDocument('')).toBe('');
  });

  it('defangs formula cells while preserving structure + numbers', () => {
    expect(neutralizeCSVDocument('=1+1,-5\n@foo,bar\n')).toBe(
      "'=1+1,-5\n'@foo,bar\n",
    );
  });

  it('quotes a defanged field that also needs CSV quoting', () => {
    // A single quoted field whose content is `=A,B`: leading `=` triggers
    // neutralization, and the embedded comma then forces RFC-4180 quoting of
    // the now-`'=`-prefixed value.
    expect(neutralizeCSVDocument('"=A,B"\n')).toBe("\"'=A,B\"\n");
  });

  it('defangs a formula hidden behind a BOM at the start of the document', () => {
    expect(neutralizeCSVDocument("\uFEFF=cmd|'/C calc'!A0,-5\n")).toBe(
      "'\uFEFF=cmd|'/C calc'!A0,-5\n",
    );
  });

  it('defangs triggers that a delimiter other than the comma would expose', () => {
    expect(neutralizeCSVDocument("x;=cmd|' /C calc'!A0\n")).toBe("x;'=cmd|' /C calc'!A0\n");
    expect(neutralizeCSVDocument('a,"x;""=A5"""\n')).toBe('a,"x;""\'=A5"""\n');
    expect(neutralizeCSVDocument('a,"x\n=A5"\n')).toBe('a,"x\n\'=A5"\n');
  });

  it('quotes a leading sep= directive so the document cannot pick its delimiter', () => {
    expect(neutralizeCSVDocument('sep=;\nx;=A5\n')).toBe("'sep=;\nx;'=A5\n");
    expect(neutralizeCSVDocument('sep=Z\nxZ=A5\n')).toBe("'sep=Z\nxZ=A5\n");
    expect(neutralizeCSVDocument('SEP=|,b\n')).toBe("'SEP=|,b\n");
    expect(neutralizeCSVDocument('"sep=;\nx"\n')).toBe('"\'sep=;\nx"\n');
    expect(neutralizeCSVDocument('\ufeffsep=;\n')).toBe("'\ufeffsep=;\n");
    expect(neutralizeCSVDocument(' sep=;\n')).toBe("' sep=;\n");
    expect(neutralizeCSVDocument('\0s\0ep=Z\nxZ=A5\n')).toBe("'sep=Z\nxZ=A5\n");
  });

  it('only treats sep= as a directive at the very start of the document', () => {
    expect(neutralizeCSVDocument('a,sep=;\nsep=;\n')).toBe('a,sep=;\nsep=;\n');
    expect(neutralizeCSVDocument('\nsep=;\n')).toBe('\nsep=;\n');
    expect(neutralizeCSVDocument('my sep=;\n')).toBe('my sep=;\n');
    expect(neutralizeCSVDocument('separator\n')).toBe('separator\n');
  });
});
