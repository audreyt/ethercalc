// not Bend: Vitest observes the actual sheet cells and recalc diagnostics.
import { describe, expect, it } from 'vite-plus/test';

import { createSpreadsheet, HeadlessSpreadsheet, newSocialCalcNamespace } from '../src/index.js';

type Cell = {
  datavalue?: unknown;
  valuetype?: string;
  errors?: string;
  spillrows?: number;
  spillcols?: number;
  spillowner?: string;
};
type Sheet = { cells: Record<string, Cell> };

const SPILL_ERROR = 'Cannot change part of a spilled array.';
const LIMIT = { valuetype: 'e#NUM!', errors: 'Formula exceeds resource limits' };
// 2^60 calls, well inside the engine's nesting limit of 200.
const DOUBLING =
  'LAMBDA(f,f(f,60))(LAMBDA(f,n,IF(n<1,1,f(f,n-1)+f(f,n-1))))';

function workbook(...commands: string[]) {
  const SC = newSocialCalcNamespace();
  const control = new SC.SpreadsheetControl();
  const spreadsheet = new HeadlessSpreadsheet(SC, control);
  const sheet = control.context.sheetobj as unknown as Sheet;
  if (commands.length > 0) spreadsheet.executeCommand(commands.join('\n'));
  return {
    SC,
    sheet,
    spreadsheet,
    execute: (command: string) => SC.ExecuteSheetCommand(sheet, new SC.Parse(command), false),
  };
}

function values(sheet: Sheet, ...coords: string[]) {
  return coords.map((coord) => sheet.cells[coord]?.datavalue);
}

/** The result of one formula in A1 of an otherwise empty sheet. */
function result(formula: string): Cell | undefined {
  return workbook(`set A1 formula ${formula}`).sheet.cells.A1;
}

describe('editing next to spills', () => {
  it('checks a single target without visiting the sheet', () => {
    const { sheet, execute } = workbook('set A1:A50 value n 1', 'set C1 formula SEQUENCE(3)');
    let scans = 0;
    sheet.cells = new Proxy(sheet.cells, {
      ownKeys: (cells) => {
        scans += 1;
        return Reflect.ownKeys(cells);
      },
    });

    expect(execute('set A7 value n 2')).toBeFalsy();
    expect(execute('set Z99 value n 3')).toBeFalsy();
    expect(execute('set C2 value n 4')).toBe(SPILL_ERROR);
    expect(scans).toBe(0);
    expect(values(sheet, 'A7', 'Z99', 'C2')).toEqual([2, 3, 2]);

    expect(execute('set C2:C3 value n 4')).toBe(SPILL_ERROR);
    expect(scans).toBe(1);
  });

  it('clears the children when the anchor is replaced, unless it is read-only', () => {
    const { sheet, execute } = workbook('set A1 formula SEQUENCE(3)', 'set A1 readonly yes');
    execute('set A1 value n 9');
    expect(values(sheet, 'A1', 'A2', 'A3')).toEqual([1, 2, 3]);
    expect(sheet.cells.A1).toMatchObject({ spillrows: 3, spillcols: 1 });

    const editable = workbook('set A1 formula SEQUENCE(3)');
    editable.execute('set A1 value n 9');
    expect(Object.keys(editable.sheet.cells)).toEqual(['A1']);
    expect(editable.sheet.cells.A1).not.toHaveProperty('spillrows');
  });

  it.each(['A2', 'AB2'])('protects a child saved in lower case at %s', (child) => {
    const anchor = child.replace('2', '1');
    const { spreadsheet } = workbook(`set ${anchor} formula SEQUENCE(2)`);
    const snapshot = spreadsheet
      .createSpreadsheetSave()
      .replace(`cell:${child}:`, `cell:${child.toLowerCase()}:`);
    const loaded = createSpreadsheet({ snapshot });

    loaded.executeCommand(`set ${child} value n 9`);

    expect(loaded.exportCell(child)).toBeNull();
    expect(loaded.exportCell(child.toLowerCase())).toMatchObject({ datavalue: 2 });
  });
});

describe('ordinary array formulas', () => {
  it('keeps the results of array, lambda and regression functions', () => {
    const { sheet } = workbook(
      'set A1 value n 3',
      'set A2 value n 1',
      'set A3 value n 2',
      'set C1 formula SORT(A1:A3)',
      'set D1 formula MAP(A1:A3,LAMBDA(x,x*10))',
      'set E1 formula LET(a,SEQUENCE(4),SUM(a)+REDUCE(0,a,LAMBDA(t,x,t+x)))',
      'set F1 formula LAMBDA(f,n,f(f,n))(LAMBDA(f,n,IF(n<2,1,n*f(f,n-1))),10)',
      'set G1 formula CHOOSEROWS(A1:A3,3,1)',
      'set H1 formula TEXTSPLIT("a,b;c",",",";")',
      'set K1 formula CORREL(A1:A3,C1:C3)',
      'set L1 formula MAKEARRAY(2,1,LAMBDA(r,c,r+c))',
    );
    expect(values(sheet, 'C1', 'C2', 'C3')).toEqual([1, 2, 3]);
    expect(values(sheet, 'D1', 'D2', 'D3')).toEqual([30, 10, 20]);
    expect(values(sheet, 'E1', 'F1')).toEqual([20, 3628800]);
    expect(values(sheet, 'G1', 'G2')).toEqual([2, 3]);
    expect(values(sheet, 'H1', 'I1', 'H2')).toEqual(['a', 'b', 'c']);
    expect(sheet.cells.K1!.datavalue).toBeCloseTo(-0.5);
    expect(values(sheet, 'L1', 'L2')).toEqual([2, 3]);
  });

  it('reads blank cells of a range without creating them', () => {
    const { sheet } = workbook('set A2 value n 5', 'set C1 formula SORT(A1:A3)');
    expect(sheet.cells).not.toHaveProperty('A1');
    expect(sheet.cells).not.toHaveProperty('A3');
    // 3.4 sorts blanks last and preserves their type in the spill.
    expect(sheet.cells.C1).toMatchObject({ datavalue: 5, valuetype: 'n' });
    expect(sheet.cells.C2).toMatchObject({ datavalue: '', valuetype: 'b' });
    expect(sheet.cells.C3).toMatchObject({ datavalue: '', valuetype: 'b' });
  });

  it('spills the largest array the engine allows', () => {
    const { sheet } = workbook('set A1 formula MAP(SEQUENCE(50000,2),LAMBDA(x,x*2+x*3-x/4+1-x))');
    expect(sheet.cells.A1).toMatchObject({ spillrows: 50000, spillcols: 2 });
    expect(sheet.cells.B50000!.datavalue).toBe(375001);
  });

  it('admits an intermediate array of exactly 200,000 cells', () => {
    expect(result('SUM(MAKEARRAY(200000,1,LAMBDA(r,c,c)))')).toMatchObject({ datavalue: 200000 });
    expect(result('SUM(MAKEARRAY(200001,1,LAMBDA(r,c,c)))')).toMatchObject(LIMIT);
  });
});

describe('array work of a recalculation', () => {
  it.each([
    ['a lambda that doubles', DOUBLING],
    ['an oversized MAKEARRAY', 'MAKEARRAY(1000000000,1000000000,LAMBDA(r,c,1))'],
    ['repeated CHOOSECOLS picks', `CHOOSECOLS(SEQUENCE(65536)${',1'.repeat(50)})`],
    ['repeated SORT keys', `SORT(SEQUENCE(65536)${',1,1'.repeat(50)})`],
    ['repeated reads of one array', `LET(a,SEQUENCE(65536),${Array(50).fill('SUM(a)').join('+')})`],
    ['a split with one long row', 'TEXTSPLIT(REPT(",",1000)&REPT(";",1000),",",";")'],
  ])('refuses %s', (_name, formula) => {
    expect(result(formula)).toMatchObject(LIMIT);
  });

  it('does not let a formula hide the refusal', () => {
    expect(result(`IFERROR(${DOUBLING},1)`)).toMatchObject(LIMIT);
  });

  it('shares one budget between formulas and renews it for the next recalculation', () => {
    const formulas = Array.from({ length: 30 }, (_, i) => `set A${i + 1} formula SUM(SEQUENCE(65536))`);
    const { sheet, spreadsheet } = workbook(...formulas);
    const refused = () =>
      Object.values(sheet.cells).filter(({ valuetype }) => valuetype === LIMIT.valuetype).length;
    expect(refused()).toBe(11);

    spreadsheet.executeCommand('erase A1:A11 all');
    expect(refused()).toBe(0);
  });

  it('bounds the cells that many spills write together', () => {
    const { sheet } = workbook(
      ...['A', 'B', 'C', 'D'].map((column) => `set ${column}1 formula SEQUENCE(65536)`),
    );
    const spilled = ['A', 'B', 'C', 'D'].filter((column) => sheet.cells[`${column}65536`]);
    const refused = ['A', 'B', 'C', 'D'].filter((column) => sheet.cells[`${column}1`]!.errors === '#SPILL!');
    expect(spilled).toHaveLength(3);
    expect(refused).toHaveLength(1);
    expect(sheet.cells).not.toHaveProperty(`${refused[0]}2`);
  });

  it('never stores an evaluator operand as a cell value', () => {
    for (const body of ['SEQUENCE(2)', 'B1:B2', 'LAMBDA(y,y)']) {
      const { sheet } = workbook(`set A1 formula MAP(SEQUENCE(2),LAMBDA(x,${body}))`);
      expect(sheet.cells.A1!.errors).toBe('#SPILL!');
      expect(sheet.cells).not.toHaveProperty('A2');
    }
  });

  it('drops saved spill sizes that claim more cells than the sheet has', () => {
    const { spreadsheet } = workbook('set A1 formula SEQUENCE(3)');
    const save = spreadsheet.createSpreadsheetSave();
    expect(createSpreadsheet({ snapshot: save }).exportCell('A1')).toMatchObject({ spillrows: 3 });

    const loaded = createSpreadsheet({ snapshot: save.replace(':spillrows:3', ':spillrows:60000') });
    expect(loaded.exportCell('A1')).not.toHaveProperty('spillrows');
    loaded.recalc();
    expect(loaded.exportCell('A3')).toMatchObject({ datavalue: 3, spillowner: 'A1' });
  });
});
