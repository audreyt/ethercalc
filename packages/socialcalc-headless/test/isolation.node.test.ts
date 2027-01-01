import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSpreadsheet } from '../src/index.js';

describe('headless spreadsheet state', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('keeps resolved sibling sheets within one spreadsheet', () => {
    const first = createSpreadsheet();
    first.executeCommand('set A1 formula "source"!A1');
    first.addSiblingSheet('source', 'version:1.5\ncell:A1:t:First\nsheet:c:1:r:1\n');
    first.recalc();
    expect(first.exportCSV()).toBe('First\n');

    const second = createSpreadsheet();
    second.executeCommand('set A1 formula "source"!A1');
    expect(second.exportCSV()).not.toContain('First');

    first.resetSiblingSheets();
    first.recalc();
    expect(first.exportCSV()).not.toContain('First');
  });

  describe('names of a sibling sheet', () => {
    const rates = (names: Record<string, string>): string =>
      [
        'version:1.5\ncell:A1:v:3\ncell:B1:v:30\ncell:A2:v:4\ncell:B2:v:40\nsheet:c:2:r:2',
        ...Object.entries(names).map(
          ([name, definition]) => `name:${name}::${definition.replaceAll(':', '\\c')}`,
        ),
      ].join('\n');

    /** What A1 shows on a sheet whose C1 is `secret`, next to a sibling "p.2" whose B7 is too. */
    function evaluate(
      formula: string,
      names: Record<string, string>,
      secret = 1,
      beforeRecalc = (): void => {},
    ): string {
      const sheet = createSpreadsheet();
      sheet.executeCommand(`set C1 value n ${secret}\nset A1 formula ${formula}`);
      sheet.addSiblingSheet('p.2', `version:1.5\ncell:B7:v:${secret}\nsheet:c:2:r:7\n`);
      sheet.addSiblingSheet('rates', rates(names));
      beforeRecalc();
      sheet.recalc();
      const cell = sheet.exportCell('A1') as { datavalue: unknown; valuetype: string };
      return cell.valuetype.startsWith('e') ? cell.valuetype : String(cell.datavalue);
    }

    it.each([
      ['B1', '30'],
      ['$b$1', '30'],
      ['A1:A2', '7'],
      ['$B$2:$A$1', '77'],
      ['=( A1 : B1 )', '33'],
      ['=B:B', '70'],
      ['=A2:B', '44'],
      ['=FIRST:LAST', '77'],
      ['=COLUMN_A', '7'],
      ['=INDEX(A1:B2,0,MATCH(30,A1:B1,0))', '70'],
      ['=INDEX(A1:B2,"rates"!A2-2,0)', '44'],
      ['=B1', 'e#REF!'],
      ['=NA()', 'e#N/A'],
      ['=TAX', 'e#NAME?'],
      ['A1:ZZ99999', 'e#NUM!'],
      ['#REF!', 'e#REF!'],
    ])('resolves %s within the sibling', (definition, sum) => {
      const names = { TAX: definition, FIRST: 'A1', LAST: 'B2', COLUMN_A: 'A1:A2' };
      expect(evaluate('SUM("rates"!TAX)', names)).toBe(sum);
    });

    it.each<[string, Record<string, string>, string]>([
      ['SUM("rates"!TAX)', { TAX: '=INDEX(A1:B2,"p.2"!B7,0)' }, 'e#VALUE!'],
      ['SUM("rates"!TAX)', { TAX: '=INDEX(A1:B2,LEAK,0)', LEAK: 'B7!p.2' }, 'e#VALUE!'],
      ['SUM("rates"!TAX)', { TAX: '=INDEX(LEAK,1,0)', LEAK: 'B7!p.2:C7' }, 'e#REF!'],
      ['SUM("rates"!TAX)', { TAX: '=B1', '#REF!': 'A1:A2' }, 'e#REF!'],
      ['SUM("rates"!A:B)', { A: '=INDEX(A1:B2,"p.2"!B7,0)' }, 'e#REF!'],
      ['SUM("rates"!A:C)', { A: 'B7!p.2|C7|' }, 'e#REF!'],
      ['SUM("rates"!A:C)', { A: 'C1|D1|' }, 'e#REF!'],
      // One recalculation of the referring sheet may spend 10,000 DDB iterations.
      [
        '0*DDB(1,0,9999,5999+C1)+SUM("rates"!TAX)',
        { TAX: '=INDEX(A1:B2,1+ISERROR(DDB(1,0,4000,4000)),0)' },
        '33',
      ],
      // To COPYVALUE, a cell some lookup passed through differs from an untouched one.
      [
        '0*ISNA(VLOOKUP(0,INDEX("rates"!C1:D2,C1,0),1,0))+SUM("rates"!TAX)',
        { TAX: '=INDEX(A1:B2,1+ISERROR(COPYVALUE(C2,A1,1)),0)' },
        '44',
      ],
    ])('keeps %s with %o apart from the other sheets', (formula, names, result) => {
      expect([1, 2].map((secret) => evaluate(formula, names, secret))).toEqual([result, result]);
    });

    it('cannot time the recalculation', () => {
      vi.useFakeTimers({ now: new Date(2026, 0, 1, 12, 30) });
      try {
        const names = { TAX: '=INDEX(A1:B2,HOUR(NOW())-11,0)' };
        const anHourLater = (): void => void vi.setSystemTime(new Date(2026, 0, 1, 13, 30));
        expect(evaluate('SUM("rates"!TAX)', names, 1, anHourLater)).toBe('33');
      } finally {
        vi.useRealTimers();
      }
    });

    it('splits one recalculation budget among the siblings', () => {
      const costing = (steps: number): string => `=INDEX(A1:B2,1+0*DDB(1,0,${steps},${steps}),0)`;
      const names = { X: costing(3000), Y: costing(2000), Z: costing(2001) };
      expect(evaluate('SUM("rates"!X,"rates"!X,"rates"!Y)', names)).toBe('99');
      expect(evaluate('SUM("rates"!X,"rates"!Z)', names)).toBe('e#VALUE!');

      const sheet = createSpreadsheet();
      sheet.executeCommand('set A1 formula SUM("rates"!X,"rates"!Z)');
      for (let round = 0; round < 2; round += 1) {
        sheet.resetSiblingSheets();
        sheet.addSiblingSheet('missing', '');
        sheet.addSiblingSheet('rates', rates(names));
        sheet.recalc();
        expect(sheet.exportCSV()).toBe('66\n');
      }
    });
  });

  it('keeps clipboard contents within one spreadsheet', () => {
    const first = createSpreadsheet();
    first.executeCommand('set A1 text t First\ncopy A1 all');

    const second = createSpreadsheet();
    second.executeCommand('COPY A1 all\npaste A1 all');
    expect(second.exportCell('A1')).toBeNull();
  });

  it('does not draw RAND from the generator all spreadsheets share (ANT-2026-N1C6FH53)', () => {
    const shared = vi.spyOn(Math, 'random');
    const source = vi.spyOn(crypto, 'getRandomValues');
    const draw = (high: number, low: number): unknown => {
      source.mockImplementation((words) => {
        (words as Uint32Array).set([high, low]);
        return words;
      });
      const sheet = createSpreadsheet();
      sheet.executeCommand('set A1 formula RAND()');
      return (sheet.exportCell('A1') as { datavalue: unknown }).datavalue;
    };

    expect(draw(0, 0)).toBe(0);
    expect(draw(0, 0x800)).toBe(2 ** -53);
    expect(draw(0x80000000, 0)).toBe(0.5);
    expect(draw(0xffffffff, 0xffffffff)).toBe(1 - 2 ** -53);
    expect(shared).not.toHaveBeenCalled();
  });
});
