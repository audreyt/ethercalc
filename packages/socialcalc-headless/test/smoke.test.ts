// not Bend: workerd integration through the public spreadsheet interface.
import { describe, it, expect } from 'vite-plus/test';
import { createSpreadsheet, csvToSave, loadSocialCalc } from '../src/index.js';

describe('socialcalc headless (Phase 1 spike — Plan A)', () => {
  it('loads SocialCalc namespace in workerd', () => {
    const SC = loadSocialCalc();
    expect(typeof SC).toBe('object');
    expect(typeof SC.SpreadsheetControl).toBe('function');
    expect(typeof SC.ConvertSaveToOtherFormat).toBe('function');
    expect(typeof SC.Parse).toBe('function');
  });

  it('evaluates scoped ranges, array text and literal replacement in workerd', () => {
    const ss = createSpreadsheet();
    ss.executeCommand([
      'set A1 value n 2',
      'set A2 value n 3',
      'set B1 formula LET(q,A1:A2,SUM(q))',
      'set C1 formula CONCAT(A1:A2+1)',
      'set D1 text tw hello',
      'set D2 text tw world',
      'set E1 formula VSTACK(D1:D2)&"!"',
      'set F1 formula LEN(REGEXREPLACE(REPT("a",1000),"z",REPT("b",1000)))',
      'set G1 formula CONCATENATE(LAMBDA(x,x))',
    ].join('\n'));
    expect(ss.exportCell('B1')).toMatchObject({ datavalue: 5, valuetype: 'n' });
    expect(ss.exportCell('C1')).toMatchObject({ datavalue: '34', valuetype: 't' });
    expect(ss.exportCell('E2')).toMatchObject({ datavalue: 'world!', valuetype: 'tpw' });
    expect(ss.exportCell('F1')).toMatchObject({ datavalue: 1000, valuetype: 'n' });
    expect(ss.exportCell('G1')).toMatchObject({ valuetype: 'e#VALUE!' });
  });

  it('instantiates a SpreadsheetControl with a default empty sheet', () => {
    const ss = createSpreadsheet();
    const save = ss.createSheetSave();
    expect(save).toContain('version:1.5');
    expect(save).toContain('sheet:');
  });

  it('executes set + SUM formula and exports CSV', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      ['set A1 value n 1', 'set A2 value n 2', 'set A3 formula SUM(A1:A2)', 'recalc'].join('\n'),
    );
    expect(ss.exportCSV()).toBe('1\n2\n3\n');
  });

  it('createSheetHTML renders merged cells with colspan/rowspan (#864)', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(['set A1 text t wide', 'merge A1:B1', 'set C1 text t tall', 'merge C1:C2'].join('\n'));
    const html = ss.createSheetHTML();
    expect(html).toMatch(/<td[^>]* colspan="2"[^>]*>wide<\/td>/);
    expect(html).toMatch(/<td[^>]* rowspan="2"[^>]*>tall<\/td>/);
  });

  it('csvToSave preserves formulas from leading = (#304)', () => {
    const save = csvToSave('1,=A1*2\n');
    const ss = createSpreadsheet({ snapshot: save });
    const cell = ss.exportCell('B1') as { datatype?: string; formula?: string } | null;
    expect(cell?.datatype).toBe('f');
    expect(cell?.formula).toBe('A1*2');
  });

  it('exportCSV applies number formats (#638)', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      ['set A1 value n 1.9859735', 'set A1 nontextvalueformat #,##0', 'recalc'].join('\n'),
    );
    expect(ss.exportCSV().trim()).toBe('2');
  });

  it('exportCSV formats date cells (#355)', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      ['set A1 value d 2010-01-01', 'set A1 nontextvalueformat m/d/yyyy', 'recalc'].join('\n'),
    );
    expect(ss.exportCSV().trim()).toMatch(/1\/1\/2010/);
  });

  it('formula division keeps currency valuetype (#577)', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      ['set A1 constant n$ 142.234 $142.234', 'set C1 formula A1/2', 'recalc'].join('\n'),
    );
    expect((ss.exportCell('C1') as { valuetype?: string } | null)?.valuetype).toBe('n$');
  });

  it('SUM(N:N) treats N as a column, not the N() function (#534)', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      [
        'set N1 value n 1',
        'set N2 value n 2',
        'set N3 value n 3',
        'set A1 formula SUM(N:N)',
        'recalc',
      ].join('\n'),
    );
    expect((ss.exportCell('A1') as { datavalue?: number } | null)?.datavalue).toBe(6);
  });

  it('OffsetFormulaCoords doubles every embedded quote (#88, #493, #512)', () => {
    const SC = loadSocialCalc();
    const inner =
      'IF(B4=TODAY(),"<span style=""background-color:rgb(81,184,72)"">_______</span>","")';
    const offset = SC.OffsetFormulaCoords(inner, 0, 1);
    expect(offset).toBe(
      'IF(B5=TODAY(),"<span style=""background-color:rgb(81,184,72)"">_______</span>","")',
    );
  });

  it('DetermineValueType treats https URLs as text-link (#501)', () => {
    const SC = loadSocialCalc();
    const url = 'https://www.linkedin.com/in/clémentine-delacroix';
    expect(SC.DetermineValueType(url).type).toBe('tl');
  });

  it('filldown without editor.range2 increments and persists (#314)', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      ['set A1 value n 1', 'set A2 value n 2', 'filldown A1:A5 all', 'recalc'].join('\n'),
    );
    expect(ss.exportCSV().trim().split('\n')).toEqual(['1', '2', '3', '4', '5']);
  });

  it('loads from snapshot and applies log', () => {
    const ss1 = createSpreadsheet();
    ss1.executeCommand('set A1 value n 42');
    // Use full spreadsheet save format — this is what the DO will persist,
    // matching the legacy `snapshot-<room>` Redis key.
    const snapshot = ss1.createSpreadsheetSave();

    const ss2 = createSpreadsheet({
      snapshot,
      log: ['set B1 formula A1*2', 'recalc'],
    });
    expect(ss2.exportCSV()).toBe('42,84\n');
  });

  it('survives a recalc where no formulas reference anything', () => {
    const ss = createSpreadsheet();
    ss.executeCommand('set A1 value n 7\nrecalc');
    expect(ss.exportCSV()).toBe('7\n');
  });

  it('handles text cells and basic arithmetic', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      [
        'set A1 text t hello',
        'set B1 value n 10',
        'set B2 value n 20',
        'set B3 formula B1+B2',
        'recalc',
      ].join('\n'),
    );
    expect(ss.exportCSV()).toBe('hello,10\n,20\n,30\n');
  });

  it('finds double-quoted cross-sheet references with dashes', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      [
        'set A1 formula "room-with-dashes"!B2',
        "set A2 formula 'single-quoted-room'!C3",
        'set A3 formula bare_room!D4',
      ].join('\n'),
    );
    expect(ss.findCrossSheetRefs()).toEqual([
      'room-with-dashes',
      'single-quoted-room',
      'bare_room',
    ]);
    expect(ss.findCrossSheetRefs(2)).toEqual([
      'room-with-dashes',
      'single-quoted-room',
    ]);
  });

  /**
   * `csvToSave` round-trip. The PUT /_/:room handler stores this as the
   * room snapshot; rehydrated, it must parse as a full spreadsheet save
   * (including the multipart envelope) and export back to the same CSV.
   *
   * Regression guard: `ConvertOtherFormatToSave(csv, 'csv')` alone
   * returns a clipboard-style snippet with a `copiedfrom:` trailer that
   * DecodeSpreadsheetSave can't handle — rehydrated exports came back
   * empty. Found by 2026-04-20 browser smoke PUT + GET CSV.
   */
  it('csvToSave produces a full save that round-trips through createSpreadsheet', () => {
    const csv = 'a,b,c\n1,2,3\n';
    const save = csvToSave(csv);
    // Envelope markers legacy clients + our DecodeSpreadsheetSave expect.
    expect(save).toContain('SocialCalcSpreadsheetControlSave');
    expect(save).toContain('part:sheet');
    // Round-trip: rehydrate and export CSV. Must match the input row
    // shape (trailing newline is SocialCalc's convention).
    const ss = createSpreadsheet({ snapshot: save });
    expect(ss.exportCSV()).toBe('a,b,c\n1,2,3\n');
  });
});

it('retains a formula at the saved edge even when its result is blank', () => {
  const ss = createSpreadsheet();
  ss.executeCommand('set D8 formula A1\nrecalc');
  const cell = ss.exportCell('D8') as { valuetype: string; datatype: string; datavalue: unknown };
  expect(cell.datatype).toBe('f');
  cell.valuetype = 'b';
  cell.datavalue = '';
  expect(ss.saveDimensions()).toMatchObject({ rows: 8, columns: 4 });
  const reopened = createSpreadsheet({ snapshot: ss.createSpreadsheetSave() });
  expect(reopened.exportCell('D8')).toMatchObject({ datatype: 'f', formula: 'A1' });
});

it('round trips a styled sheet through the live cache supplement', () => {
  const ss = createSpreadsheet();
  expect(ss.executeCommand('set A1 text t hello\nset A1 color rgb(20,30,40)\nset B2 value n 17')).toBe(true);
  const saved = ss.saveDimensions();
  const snapshot = ss.createSpreadsheetSave();
  const unsaved = ss.exportUnsaved(saved, 4 * 1024 * 1024);
  expect(unsaved).not.toBeNull();
  expect(ss.exportUnsaved(saved, 1)).toBeNull();
  const restored = createSpreadsheet({ snapshot, unsaved: unsaved! });
  expect(restored.exportGrid()).toEqual(ss.exportGrid());
  expect(restored.exportCell('A1')).toMatchObject({ datavalue: 'hello', color: 1 });
  expect(restored.createSpreadsheetSave()).toContain('rgb(20,30,40)');
});
