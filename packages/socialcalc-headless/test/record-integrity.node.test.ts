import { describe, expect, it } from 'vite-plus/test';
import { createSpreadsheet, HeadlessSpreadsheet, newSocialCalcNamespace } from '../src/index.js';

const DATA = [
  'set A1 text t Region',
  'set B1 text t Units',
  'set A2 text t West',
  'set B2 value n 3',
  'set A3 text t East',
  'set B3 value n 10',
  'set A4 text t West',
  'set B4 value n 7',
  'set D1 formula SUBTOTAL(9,B2:B4)',
].join('\n');

const { encodeForSave } = newSocialCalcNamespace() as unknown as {
  encodeForSave: (text: string) => string;
};
const encode = (value: unknown) => encodeForSave(JSON.stringify(value));

function pivot(overrides: Record<string, unknown> = {}): string {
  return encode({
    source: 'A1:B4',
    rowFields: ['Region'],
    colFields: [],
    valueFields: [{ field: 'Units', agg: 'sum' }],
    ...overrides,
  });
}

function sheet(...commands: string[]) {
  const SC = newSocialCalcNamespace();
  const control = new SC.SpreadsheetControl();
  const spreadsheet = new HeadlessSpreadsheet(SC, control);
  for (const command of [DATA, ...commands]) spreadsheet.executeCommand(command);
  return {
    spreadsheet,
    execute: (command: string) =>
      SC.ExecuteSheetCommand(control.context.sheetobj, new SC.Parse(command), false),
    columnValues: (filter: string, offset: number) =>
      (
        SC as unknown as {
          CollectAutoFilterColumnValues: (sheet: unknown, id: string, offset: number) => string[];
        }
      ).CollectAutoFilterColumnValues(control.context.sheetobj, filter, offset),
  };
}

/** Load the data sheet with extra records placed ahead of all its cells. */
function load(...records: string[]): HeadlessSpreadsheet {
  const save = sheet().spreadsheet.createSpreadsheetSave();
  return createSpreadsheet({ snapshot: save.replace('cell:A1:', `${records.join('\n')}\ncell:A1:`) });
}

function value(spreadsheet: HeadlessSpreadsheet, coord: string): unknown {
  return (spreadsheet.exportCell(coord) as { datavalue?: unknown } | null)?.datavalue;
}

/** Sum of the rows no filter hides. */
function visibleUnits(spreadsheet: HeadlessSpreadsheet): unknown {
  spreadsheet.recalc();
  return value(spreadsheet, 'D1');
}

describe('AutoFilter records', () => {
  it('charges every refresh across all commands in a batch', () => {
    const { spreadsheet } = sheet('autofilter attach f A1:B100000');
    const ten = Array(10).fill('autofilter clearall f').join('\n');
    expect(spreadsheet.executeCommand(ten)).toBe(true);
    expect(spreadsheet.executeCommand(`${ten}\nautofilter clearall f`)).toBe(false);
  });

  it.each([
    'autofiltercol:f',
    'autofiltercol:f:0:{',
    'autofiltercol:f:0:null',
    'autofiltercol:f:0:[]',
    `autofiltercol:f:0:${encode({ values: { length: 1 } })}`,
    `autofiltercol:f:0:${encode({ op: { text: 'West' } })}`,
    `autofiltercol:f:0:${encode({ op: 'x'.repeat(256) })}`,
    `autofiltercol:f:-1:${encode({ values: [] })}`,
    `autofiltercol:f:702:${encode({ values: [] })}`,
  ])('skips a malformed criterion and keeps the cells after it: %s', (record) => {
    const loaded = load('autofilter:f:A1\\cB4', record);
    expect(loaded.exportCSV()).toBe(sheet().spreadsheet.exportCSV());
    expect(visibleUnits(loaded)).toBe(20);
    expect(loaded.createSheetSave()).toContain('autofilter:f:A1\\cB4\n');
    expect(loaded.createSheetSave()).not.toContain('autofiltercol:');
  });

  it('refuses a malformed criterion from a command', () => {
    const { spreadsheet, execute } = sheet('autofilter attach f A1:B4');
    const before = spreadsheet.createSheetSave();
    for (const args of ['x {}', '0 {', '0 null', '0 []', '702 {}']) {
      expect(execute(`autofilter criteria f ${args}`)).toContain('autofilter criteria');
    }
    expect(spreadsheet.createSheetSave()).toBe(before);
  });

  it.each(['f', '__proto__', 'constructor'])('filters, reloads and detaches the ID %s', (id) => {
    const { spreadsheet } = sheet(
      `autofilter attach ${id} A1:B4`,
      `autofilter criteria ${id} 0 ${encode({ values: ['West'] })}`,
      `autofilter criteria ${id} 1 ${encode({ op: '>3' })}`,
    );
    expect(visibleUnits(spreadsheet)).toBe(7);

    const loaded = createSpreadsheet({ snapshot: spreadsheet.createSpreadsheetSave() });
    expect(visibleUnits(loaded)).toBe(7);
    expect(loaded.createSheetSave()).toBe(spreadsheet.createSheetSave());

    loaded.executeCommand(`autofilter detach ${id}`);
    expect(visibleUnits(loaded)).toBe(20);
    expect(loaded.createSheetSave()).not.toContain('autofilter');
  });

  it('ignores criteria for an ID that was never declared', () => {
    const loaded = load(`autofiltercol:__proto__:0:${encode({ values: [] })}`);
    expect(visibleUnits(loaded)).toBe(20);
    expect(({} as { criteria?: unknown }).criteria).toBeUndefined();
  });

  it('lists column values named like object members once each', () => {
    const { columnValues } = sheet(
      'set A2:A3 text t __proto__',
      'set A4 text t constructor',
      'autofilter attach f A1:B4',
      'autofilter attach wide A1:B100001',
    );
    expect(columnValues('f', 0)).toEqual(['__proto__', 'constructor']);
    expect(columnValues('wide', 0)).toEqual([]);
  });

  it.each(['A1:B100001', 'A1:B99999999999', 'A0:B4', '__proto__'])(
    'keeps a filter over %s without walking it, beside one that works',
    (range) => {
      const none = encode({ values: [] });
      const { spreadsheet } = sheet(
        `autofilter attach big ${range}`,
        `autofilter criteria big 0 ${none}`,
      );
      expect(visibleUnits(spreadsheet)).toBe(20);

      spreadsheet.executeCommand('autofilter attach f A1:B4');
      spreadsheet.executeCommand(`autofilter criteria f 0 ${encode({ values: ['East'] })}`);
      expect(visibleUnits(spreadsheet)).toBe(10);

      const loaded = createSpreadsheet({ snapshot: spreadsheet.createSpreadsheetSave() });
      expect(visibleUnits(loaded)).toBe(10);
      expect(loaded.createSheetSave()).toContain('autofilter:big:');

      loaded.executeCommand('autofilter detach f');
      loaded.executeCommand('autofilter attach big A1:B4');
      loaded.executeCommand(`autofilter criteria big 0 ${none}`);
      expect(visibleUnits(loaded)).toBe(0);
    },
  );

  it('stops filtering once one pass has used its row budget', () => {
    const filters = Array.from({ length: 11 }, (_, index) => `autofilter:f${index}:C1\\cC100000`);
    const last = [
      'autofilter:last:A1\\cB4',
      `autofiltercol:last:0:${encode({ values: ['East'] })}`,
    ];
    expect(visibleUnits(load(...filters.slice(0, 10), ...last))).toBe(10);
    const loaded = load(...filters.slice(0, 10), 'autofilter:pad:C1\\cC10', ...last);
    expect(visibleUnits(loaded)).toBe(20);
    expect(loaded.createSheetSave()).toContain('autofilter:last:');
  });
});

describe('pivot records', () => {
  it('shares the command budget between pivot and filter work', () => {
    const { spreadsheet } = sheet(
      'autofilter attach f A1:B100000',
      `definepivot F1 ${pivot({ source: 'A1:B100000' })}`,
    );
    const four = Array(4).fill('refreshpivot F1').join('\n');
    expect(spreadsheet.executeCommand(four)).toBe(true);
    expect(spreadsheet.executeCommand(
      `${four}\nautofilter clearall f\nautofilter clearall f\nautofilter clearall f`,
    )).toBe(false);
  });

  it.each([
    'pivot',
    'pivot:F1',
    'pivot:F1:{',
    'pivot:F1:null',
    `pivot:__proto__:${pivot()}`,
    `pivot:f1:${pivot()}`,
    `pivot:F0:${pivot()}`,
    `pivot:AAA1:${pivot()}`,
    `pivot:F65537:${pivot()}`,
    `pivot:F1:${pivot({ source: 'A1:B99999999999' })}`,
    `pivot:F1:${pivot({ source: 'A1:C100000' })}`,
    `pivot:F1:${pivot({ valueFields: [{ field: 'Units', agg: 'constructor' }] })}`,
  ])('skips an invalid pivot and keeps the cells after it: %s', (record) => {
    const loaded = load(record);
    expect(visibleUnits(loaded)).toBe(20);
    expect(loaded.exportCSV()).toBe(sheet().spreadsheet.exportCSV());
    expect(loaded.createSheetSave()).not.toContain('pivot');
  });

  it.each(['__proto__', 'constructor', 'f1', '$F$1', 'F1:G2', 'F0', 'AAA1', 'F65537'])(
    'refuses the anchor %s',
    (anchor) => {
      const { spreadsheet, execute } = sheet();
      const before = spreadsheet.createSheetSave();
      expect(execute(`definepivot ${anchor} ${pivot()}`)).toBe(
        `Invalid pivot table anchor: ${anchor}`,
      );
      execute(`refreshpivot ${anchor}`);
      execute(`deletepivot ${anchor}`);
      expect(spreadsheet.createSheetSave()).toBe(before);
    },
  );

  it('keeps subtotals, totals, column groups and filters after a reload', () => {
    const { spreadsheet } = sheet(
      'set C1 text t Year',
      'set C2:C3 value n 2025',
      'set C4 value n 2026',
      `definepivot F1 ${pivot({
        source: 'A1:C4',
        rowFields: ['Region', 'Units'],
        colFields: ['Year'],
        filters: [{ field: 'Region', values: ['West', 'East'] }],
        showRowTotals: true,
        showColTotals: true,
      })}`,
    );
    const output = (from: HeadlessSpreadsheet) =>
      ['F', 'G', 'H', 'I', 'J'].map((column) =>
        [1, 2, 3, 4, 5, 6, 7].map((row) => value(from, column + row)),
      );
    const expected = [
      ['Region', 'East', 'East Total', 'West', 'West', 'West Total', 'Grand Total'],
      ['Units', 10, '', 3, 7, '', ''],
      ['2025', 10, 10, 3, 0, 3, 13],
      ['2026', 0, 0, 0, 7, 7, 7],
      ['Total', 10, 10, 3, 7, 10, 20],
    ];
    expect(output(spreadsheet)).toEqual(expected);

    const loaded = createSpreadsheet({ snapshot: spreadsheet.createSpreadsheetSave() });
    expect(output(loaded)).toEqual(expected);
    loaded.executeCommand('set B3 value n 20');
    expect(value(loaded, 'J3')).toBe(20);
    expect(value(loaded, 'J7')).toBe(30);
  });

  it('reads fields named like object members as ordinary headers', () => {
    const fields = { rowFields: ['__proto__'], valueFields: [{ field: 'constructor', agg: 'sum' }] };
    const { spreadsheet, execute } = sheet();
    expect(execute(`definepivot F1 ${pivot(fields)}`)).toBe('Unknown pivot field: __proto__');
    execute('set A1 text t __proto__');
    execute('set B1 text t constructor');
    expect(execute('refreshpivot F1')).toBe('');
    expect(value(spreadsheet, 'G2')).toBe(10);
    expect(value(spreadsheet, 'G3')).toBe(10);
  });

  it('drops a saved output extent larger than the sheet, then refreshes', () => {
    const { spreadsheet } = sheet(`definepivot F1 ${pivot()}`);
    const save = spreadsheet.createSpreadsheetSave();
    expect(save).toContain(':pivotrows:3:pivotcols:2');
    for (const extent of ['1000000000:pivotcols:2', '50000:pivotcols:2', '1.5:pivotcols:2']) {
      const loaded = createSpreadsheet({
        snapshot: save.replace('3:pivotcols:2', extent),
      });
      expect(loaded.createSheetSave()).not.toContain(':pivotrows:');
      loaded.executeCommand('erase G1:G3 all\nerase F2:F3 all');
      loaded.executeCommand('refreshpivot F1');
      expect(value(loaded, 'G3')).toBe(10);
    }
  });

  it('reports pivots past the pass budget and refreshes the earlier ones', () => {
    const wide = { source: 'A1:B100000', filters: [{ field: 'Region', values: ['West'] }] };
    const { spreadsheet } = sheet(
      ...['F1', 'I1', 'L1', 'O1'].map((anchor) => `definepivot ${anchor} ${pivot(wide)}`),
    );
    expect(value(spreadsheet, 'O2')).toBe('West');
    spreadsheet.executeCommand('set B2 value n 4');
    expect(['G2', 'J2', 'M2'].map((coord) => value(spreadsheet, coord))).toEqual([11, 11, 11]);
    expect(spreadsheet.exportCell('O1')).toMatchObject({
      datavalue: '#PIVOT!',
      errors: '#PIVOT! (source exceeds resource limits)',
    });
  });

  it('refuses an output that cannot fit before building it', () => {
    const { spreadsheet, execute } = sheet('set A2:B800 formula ROW()');
    expect(spreadsheet.exportCell('B800')).toMatchObject({ datavalue: 800 });
    expect(
      execute(`definepivot F1 ${pivot({ source: 'A1:B800', colFields: ['Units'] })}`),
    ).toBe('#PIVOT! (output does not fit: at least 800x800)');
  });
});
