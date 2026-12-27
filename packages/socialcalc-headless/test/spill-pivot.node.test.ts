import { describe, expect, it } from 'vite-plus/test';
import { createSpreadsheet, HeadlessSpreadsheet, newSocialCalcNamespace } from '../src/index.js';

const SPILL_ERROR = 'Cannot change part of a spilled array.';
const PIVOT_ERROR =
  'Cannot change part of a pivot table output. Delete or refresh the pivot table instead.';

const SOURCE = [
  'set A1 text t Region',
  'set B1 text t Units',
  'set A2 text t West',
  'set B2 value n 3',
  'set A3 text t East',
  'set B3 value n 10',
  'set A4 text t West',
  'set B4 value n 7',
].join('\n');
const SPILL = 'set D1 formula SORT(B2:B4,1,1)';
const PIVOT = `definepivot F1 ${JSON.stringify({
  source: 'A1:B4',
  rowFields: ['Region'],
  colFields: [],
  valueFields: [{ field: 'Units', agg: 'sum' }],
}).replaceAll(':', '\\c')}`;

function workbook(...commands: string[]) {
  const SC = newSocialCalcNamespace();
  const control = new SC.SpreadsheetControl();
  const spreadsheet = new HeadlessSpreadsheet(SC, control);
  for (const command of [SOURCE, ...commands]) spreadsheet.executeCommand(command);
  return {
    spreadsheet,
    /** Runs one command and returns the engine's error, which `executeCommand` drops. */
    execute: (command: string) =>
      SC.ExecuteSheetCommand(control.context.sheetobj, new SC.Parse(command), false),
  };
}

function values(spreadsheet: HeadlessSpreadsheet, ...coords: string[]) {
  return coords.map(
    (coord) => (spreadsheet.exportCell(coord) as { datavalue: unknown } | null)?.datavalue,
  );
}

function state(spreadsheet: HeadlessSpreadsheet) {
  return {
    cells: structuredClone({ ...spreadsheet.exportCells() }),
    save: spreadsheet.createSpreadsheetSave(),
  };
}

describe('dynamic array spill and pivot output', () => {
  it('spills an array and rejects edits to a spilled child', () => {
    const { spreadsheet, execute } = workbook(SPILL);
    expect(values(spreadsheet, 'D1', 'D2', 'D3')).toEqual([3, 7, 10]);
    expect(spreadsheet.exportCell('D2')).toMatchObject({ spillowner: 'D1' });

    const before = state(spreadsheet);
    expect(execute('set D2 value n 99')).toBe(SPILL_ERROR);
    expect(state(spreadsheet)).toEqual(before);
  });

  it('renders a pivot and rejects edits to its output', () => {
    const { spreadsheet, execute } = workbook(PIVOT);
    expect(values(spreadsheet, 'F1', 'F2', 'G2', 'F3', 'G3')).toEqual([
      'Region', 'East', 10, 'West', 10,
    ]);
    expect(spreadsheet.exportCell('G2')).toMatchObject({ pivotowner: 'F1' });

    const before = state(spreadsheet);
    expect(execute('set G2 value n 99')).toBe(PIVOT_ERROR);
    expect(state(spreadsheet)).toEqual(before);
  });

  // The range holds one child of each kind; the engine reports whichever was
  // created first.
  it.each([
    { first: 'spill', commands: [SPILL, PIVOT], error: SPILL_ERROR },
    { first: 'pivot', commands: [PIVOT, SPILL], error: PIVOT_ERROR },
  ])('reports the $first child when it is the first protected one', ({ commands, error }) => {
    const { spreadsheet, execute } = workbook(...commands);
    const before = state(spreadsheet);
    expect(before.cells).toMatchObject({ D2: { spillowner: 'D1' }, F2: { pivotowner: 'F1' } });

    expect(execute('erase D2:F2 all')).toBe(error);
    expect(state(spreadsheet)).toEqual(before);
  });

  it('copies pivot output as ordinary values without changing the original', () => {
    const { spreadsheet } = workbook(PIVOT);
    // A single measure with no column grouping has an empty column label.
    const original = values(spreadsheet, 'F1', 'G1', 'F2', 'G2', 'F3', 'G3');
    expect(original).toEqual(['Region', '', 'East', 10, 'West', 10]);
    expect(spreadsheet.executeCommand('copy F1:G3 all\npaste J1 all')).toBe(true);
    expect(values(spreadsheet, 'J1', 'K1', 'J2', 'K2', 'J3', 'K3')).toEqual(original);
    expect(spreadsheet.exportCell('J1')).not.toHaveProperty('pivotrows');
    expect(spreadsheet.exportCell('K2')).not.toHaveProperty('pivotowner');
    expect(spreadsheet.exportCell('F1')).toMatchObject({ pivotrows: 3 });
  });

  it('keeps spill and pivot live and protected after a workbook round trip', () => {
    const { spreadsheet } = workbook(SPILL, PIVOT);
    expect(spreadsheet.exportCSV().split('\n')[0]?.split(',')[5]).toBe('Region');
    const loaded = createSpreadsheet({ snapshot: spreadsheet.createSpreadsheetSave() });
    expect(values(loaded, 'F1')).toEqual(['Region']);
    expect(values(loaded, 'D1', 'D2', 'D3')).toEqual([3, 7, 10]);
    expect(values(loaded, 'F2', 'G2', 'F3', 'G3')).toEqual(['East', 10, 'West', 10]);

    const before = state(loaded);
    loaded.executeCommand('set D2 value n 99\nset G2 value n 99\nerase D2:F2 all');
    expect(state(loaded)).toEqual(before);

    loaded.executeCommand('set B3 value n 1');
    expect(values(loaded, 'D1', 'D2', 'D3')).toEqual([1, 3, 7]);
    expect(values(loaded, 'F1', 'F2', 'G2', 'F3', 'G3')).toEqual([
      'Region', 'East', 1, 'West', 10,
    ]);
  });
});
