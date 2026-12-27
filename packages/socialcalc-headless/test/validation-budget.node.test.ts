import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createSpreadsheet, loadSocialCalc, newSocialCalcNamespace } from '../src/index.js';

type Spreadsheet = ReturnType<typeof createSpreadsheet>;
type Rule = { kind: string; mode?: string; [field: string]: unknown };

const CUSTOM_SUM: Rule = { kind: 'custom', formula: 'SUM(B1:B1000)>0' };

function setRule(range: string, rule: Rule): string {
  const { encodeForSave } = loadSocialCalc() as unknown as {
    encodeForSave: (text: string) => string;
  };
  const encoded = encodeForSave(JSON.stringify({ allowBlank: false, mode: 'reject', ...rule }));
  return `set ${range} validation ${encoded}`;
}

function value(sheet: Spreadsheet, coord: string): unknown {
  return (sheet.exportCell(coord) as { datavalue?: unknown } | null)?.datavalue;
}

function sheetWithRule(range: string, rule: Rule): Spreadsheet {
  const sheet = createSpreadsheet();
  expect(sheet.executeCommand(`set B1:B1000 value n 1\n${setRule(range, rule)}`)).toBe(true);
  return sheet;
}

describe('data validation budget', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, Rule]>([
    ['a custom formula', CUSTOM_SUM],
    ['a generated array', { kind: 'custom', formula: 'SUM(SEQUENCE(1000))>0' }],
    ['a custom formula that only warns', { ...CUSTOM_SUM, mode: 'warn' }],
    ['a custom formula that hides errors', { kind: 'custom', formula: 'ISERROR(SUM(B1:B1000))+1' }],
    ['a computed bound', { kind: 'number', op: 'ge', bound1: '=SUM(B1:B1000)-999' }],
    ['a list read from cells', { kind: 'list', sourceRange: 'B1:B1000' }],
    ['a long formula', { kind: 'custom', formula: `1${'+1'.repeat(5_000)}` }],
    ['a long list', { kind: 'list', values: ['1', 'x'.repeat(100_000)] }],
  ])('refuses a batch that checks %s too often', (_name, rule) => {
    const sheet = sheetWithRule('A1:A3000', rule);

    expect(sheet.executeCommand('set A1:A100 value n 1')).toBe(true);
    expect(value(sheet, 'A100')).toBe(1);

    expect(sheet.executeCommand('set A1:A3000 value n 1')).toBe(false);
    expect(value(sheet, 'A3000')).not.toBe(1);
  });

  it('adds up the checks of every line and starts the next batch afresh', () => {
    const sheet = sheetWithRule('A1:A1200', CUSTOM_SUM);
    const first = 'set A1:A600 value n 5';
    const second = 'set A601:A1200 value n 5';

    expect(sheet.executeCommand(first)).toBe(true);
    expect(sheet.executeCommand(second)).toBe(true);
    expect(sheet.executeCommand(`${first}\n${second}`)).toBe(false);
  });

  it('leaves the recalculation after a batch its own budget', () => {
    const sheet = sheetWithRule('A1:A600', CUSTOM_SUM);

    const batch = 'set C1:C600 formula SUM(B1:B1000)\nset A1:A600 value n 5';
    expect(sheet.executeCommand(batch)).toBe(true);

    expect(value(sheet, 'A600')).toBe(5);
    expect(value(sheet, 'C600')).toBe(1000);
  });

  it('still runs the rest of a batch after a rule rejects or fails', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sheet = createSpreadsheet();
    sheet.executeCommand(
      [
        setRule('A1', { kind: 'custom', formula: '1/0' }),
        setRule('A2', { kind: 'list', values: [1] }),
      ].join('\n'),
    );

    const batch = 'set A1 value n 5\nset A2 value n 1\nset A3 value n 7';
    expect(sheet.executeCommand(batch)).toBe(true);

    expect([value(sheet, 'A1'), value(sheet, 'A2'), value(sheet, 'A3')]).toEqual(['', '', 7]);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('reads no list from a range larger than a formula may use', () => {
    const sheet = sheetWithRule('A1', { kind: 'list', sourceRange: 'B1:ZZ100000' });

    expect(sheet.executeCommand('set A1 value n 1')).toBe(true);
    expect(value(sheet, 'A1')).toBe('');
  });

  it('rejects a single over-budget check made outside a batch, as in the page', () => {
    const SC = newSocialCalcNamespace();
    const { sheet } = new SC.SpreadsheetControl();
    const { EvaluateRule } = SC.DataValidation as {
      EvaluateRule: (sheet: unknown, rule: Rule, raw: string) => string;
    };
    const warn = { kind: 'custom', mode: 'warn' };

    expect(EvaluateRule(sheet, { ...warn, formula: '0' }, '5')).toBe('warn');
    expect(EvaluateRule(sheet, { ...warn, formula: `0${'+0'.repeat(2_500_000)}` }, '5')).toBe(
      'reject',
    );
    expect(EvaluateRule(sheet, { ...warn, formula: '1' }, '5')).toBe('pass');
  });
});
