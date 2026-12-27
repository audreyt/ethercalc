import { describe, expect, it } from 'vite-plus/test';

import { createSpreadsheet, loadSocialCalc } from '../src/index.js';

type Spreadsheet = ReturnType<typeof createSpreadsheet>;

function setNumberRule(coord: string, rule: { op: string; bound1: unknown; bound2?: unknown }): string {
  const { encodeForSave } = loadSocialCalc() as unknown as {
    encodeForSave: (text: string) => string;
  };
  const encoded = encodeForSave(
    JSON.stringify({ kind: 'number', allowBlank: false, mode: 'reject', ...rule }),
  );
  return `set ${coord} validation ${encoded}`;
}

function value(sheet: Spreadsheet, coord: string): unknown {
  return (sheet.exportCell(coord) as { datavalue?: unknown } | null)?.datavalue;
}

/** A1 accepts 1 to 100 and holds 5; B1 doubles it. */
function sheetWithRule(): Spreadsheet {
  const sheet = createSpreadsheet();
  sheet.executeCommand(
    [
      'set A1 value n 5',
      'set B1 formula A1*2',
      setNumberRule('A1', { op: 'between', bound1: 1, bound2: 100 }),
    ].join('\n'),
  );
  return sheet;
}

describe('data validation and recalculation', () => {
  it.each(['value n 500', 'constant n$ 500 $500', 'text t many'])(
    'leaves the whole save unchanged when a rule rejects "%s"',
    (edit) => {
      const sheet = sheetWithRule();
      const before = sheet.createSpreadsheetSave();

      sheet.executeCommand(`set A1 ${edit}`);

      expect(value(sheet, 'A1')).toBe(5);
      expect(value(sheet, 'B1')).toBe(10);
      expect(sheet.createSpreadsheetSave()).toBe(before);
    },
  );

  it('recalculates dependents of an accepted edit, before and after a reload', () => {
    const sheet = sheetWithRule();
    sheet.executeCommand('set A1 value n 7');
    expect(sheet.exportCSV()).toBe('7,14\n');

    const snapshot = sheet.createSpreadsheetSave();
    const reloaded = createSpreadsheet({ snapshot });
    expect(reloaded.createSpreadsheetSave()).toBe(snapshot);

    reloaded.executeCommand('set A1 value n 500');
    expect(reloaded.exportCSV()).toBe('7,14\n');
    reloaded.executeCommand('set A1 value n 9');
    expect(reloaded.exportCSV()).toBe('9,18\n');
  });

  it('checks an edit against a bound that an earlier command recalculated', () => {
    const sheet = createSpreadsheet({
      log: [
        'set B1 value n 10',
        'set C1 formula B1*2',
        setNumberRule('A1', { op: 'le', bound1: '=C1' }),
        'set A1 value n 15',
      ],
    });
    expect(value(sheet, 'A1')).toBe(15);

    const reloaded = createSpreadsheet({ snapshot: sheet.createSpreadsheetSave() });
    reloaded.executeCommand('set A1 value n 21');
    expect(value(reloaded, 'A1')).toBe(15);
    reloaded.executeCommand('set B1 value n 11');
    reloaded.executeCommand('set A1 value n 21');
    expect(value(reloaded, 'A1')).toBe(21);
  });
});
