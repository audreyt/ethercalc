import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { MAX_CROSS_SHEET_REFS, MAX_WS_ROOM_CHARS } from '@ethercalc/shared';
import { installFormulaLimits } from '../../socialcalc-headless/src/formula-limits.ts';
import { createSocialCalcFactory } from '../../socialcalc-headless/src/socialcalc.bundled.ts';
import {
  parseQuery,
  installCallbacks,
  installBroadcast,
  installRecalcLoader,
  uninstallCallbacks,
  RECALC_ALLOWANCE_MS,
} from '../src/socialcalc-callbacks.ts';
import type { SheetObject, SocialCalcGlobal, SpreadsheetLike } from '../src/types.ts';
import { makeSocialCalc, makeEditor, makeSheet } from './mock-socialcalc.ts';

describe('parseQuery', () => {
  it('parses empty / leading ?', () => {
    expect(parseQuery('')).toEqual({});
    expect(parseQuery('?')).toEqual({});
    expect(parseQuery('?a=1')).toEqual({ a: '1' });
  });
  it('decodes URI components', () => {
    expect(parseQuery('?q=hello%20world&x=%26')).toEqual({ q: 'hello world', x: '&' });
  });
  it('handles missing = and dupes', () => {
    expect(parseQuery('?flag&a=1')).toEqual({ flag: '', a: '1' });
  });
  it('ignores empty key entries', () => {
    expect(parseQuery('&a=1&')).toEqual({ a: '1' });
    expect(parseQuery('=x&a=1')).toEqual({ a: '1' });
  });
  it('skips prototype-shaped keys', () => {
    expect(
      parseQuery('?ok=1&__proto__=x&prototype=z&constructor=y&after=2'),
    ).toEqual({ ok: '1', after: '2' });
  });
  it('keeps the first of a repeated key, as the entry route does', () => {
    expect(parseQuery('?auth=1&auth=0')).toEqual({ auth: '1' });
    expect(parseQuery('?%61uth=0&auth=1')).toEqual({ auth: '0' });
    expect(parseQuery('?auth&auth=0')).toEqual({ auth: '' });
  });
  it('keeps a key whose value is malformed, as the entry route does', () => {
    expect(parseQuery('?view=%zz&auth=0')).toEqual({ view: '%zz', auth: '0' });
    expect(parseQuery('?bad=%E0%A4%A&after=2')).toEqual({ bad: '\uFFFD%A', after: '2' });
  });
});

describe('installCallbacks', () => {
  it('is idempotent (Orig* sentinel guards it)', () => {
    const sc = makeSocialCalc();
    const calls: Array<[string, unknown]> = [];
    const b = (t: string, d?: unknown): void => void calls.push([t, d]);
    expect(installCallbacks(sc, { broadcast: b })).toBe(true);
    expect(installCallbacks(sc, { broadcast: b })).toBe(false);
  });

  it('DoPositionCalculations broadcasts ask.ecell and preserves return', () => {
    const sc = makeSocialCalc();
    const broadcasts: string[] = [];
    installBroadcast(sc, (t) => broadcasts.push(t));
    installCallbacks(sc, { broadcast: () => {} });
    const ret = sc.DoPositionCalculations!.call(sc, 'arg');
    expect(ret).toBe('pos');
    expect(broadcasts).toContain('ask.ecell');
  });

  it('DoPositionCalculations wrapper still fires ask.ecell when no original existed', () => {
    // Covers `if (origPos) SocialCalc.OrigDoPositionCalculations = origPos;`
    // false branch in installCallbacks.
    const sc = makeSocialCalc();
    delete sc.DoPositionCalculations;
    const broadcasts: string[] = [];
    installBroadcast(sc, (t) => broadcasts.push(t));
    installCallbacks(sc, { broadcast: () => {} });
    expect(sc.OrigDoPositionCalculations).toBeUndefined();
    sc.DoPositionCalculations!.call(sc, 'arg');
    expect(broadcasts).toContain('ask.ecell');
  });

  it('ScheduleSheetCommands wrapper installs even when no original existed', () => {
    // Covers `if (origSched) SocialCalc.OrigScheduleSheetCommands = origSched;`
    // false branch — optional chaining on the original must handle undefined.
    const sc = makeSocialCalc();
    delete sc.ScheduleSheetCommands;
    installBroadcast(sc, () => {});
    installCallbacks(sc, { broadcast: () => {} });
    expect(sc.OrigScheduleSheetCommands).toBeUndefined();
    const sheet = makeSheet();
    sheet._room = 'r';
    // Valid broadcast does not throw even without an original.
    expect(() => sc.ScheduleSheetCommands!(sheet, 'recalc', false, true)).not.toThrow();
  });

  it('LoadEditorSettings wires ethercalc save/load when CryptoJS is present', () => {
    const sc = makeSocialCalc();
    installBroadcast(sc, () => {});
    const CryptoJS = {
      MD5: (s: string) => ({ toString: () => `md5(${s})` }),
    };
    installCallbacks(sc, { broadcast: () => {}, win: { CryptoJS } });
    expect(sc.hadSnapshot).toBe(true);
    const editor = makeEditor();
    sc.LoadEditorSettings!(editor, 'str', null);
    const cb = editor.SettingsCallbacks['ethercalc']!;
    expect(cb.save(editor, '')).toMatch(/^ethercalc:md5\(SAVE\)/);
    cb.load(editor, 'ethercalc', 'ethercalc:md5(SAVE)', null);
    expect(sc.hadSnapshot).toBe(false);
    cb.load(editor, 'ethercalc', 'ethercalc:different-hash', null);
    expect(sc.hadSnapshot).toBe(true);
  });

  it('LoadEditorSettings: hadSnapshot false when CryptoJS missing', () => {
    const sc = makeSocialCalc();
    installBroadcast(sc, () => {});
    installCallbacks(sc, { broadcast: () => {} });
    expect(sc.hadSnapshot).toBe(false);
  });

  it('LoadEditorSettings: when CryptoJS present but original is missing, invocation deletes the property', () => {
    // Covers both the `if (origLoad)` false branch at install time AND the
    // `else delete SocialCalc.LoadEditorSettings` branch inside the wrapper.
    const sc = makeSocialCalc();
    delete sc.LoadEditorSettings;
    installBroadcast(sc, () => {});
    const CryptoJS = { MD5: (s: string) => ({ toString: () => `md5(${s})` }) };
    installCallbacks(sc, { broadcast: () => {}, win: { CryptoJS } });
    // Sentinel wasn't captured (there was nothing to capture).
    expect(sc.OrigLoadEditorSettings).toBeUndefined();
    const editor = makeEditor();
    sc.LoadEditorSettings!(editor, 'str', null);
    // After invocation the wrapper deleted itself (no original to restore).
    expect(sc.LoadEditorSettings).toBeUndefined();
    // The callbacks it installed on the editor remain usable.
    expect(editor.SettingsCallbacks['ethercalc']).toBeDefined();
  });

  it('SizeSSDiv guards null / missing parentNode', () => {
    const sc = makeSocialCalc();
    let inner = 0;
    sc.SizeSSDiv = () => {
      inner++;
    };
    installCallbacks(sc, { broadcast: () => {} });
    sc.SizeSSDiv!(undefined);
    sc.SizeSSDiv!({});
    sc.SizeSSDiv!({ parentNode: {} });
    expect(inner).toBe(1);
  });

  it('SizeSSDiv works when original is absent', () => {
    const sc = makeSocialCalc();
    delete sc.SizeSSDiv;
    installCallbacks(sc, { broadcast: () => {} });
    expect(() => sc.SizeSSDiv!({ parentNode: {} })).not.toThrow();
  });

  it('ScheduleSheetCommands collapses blank lines, skips whitespace commands, broadcasts non-remote', () => {
    const sc = makeSocialCalc();
    const calls: Array<[string, unknown]> = [];
    installBroadcast(sc, (t, d) => calls.push([t, d]));
    let origCalled = 0;
    sc.ScheduleSheetCommands = () => {
      origCalled++;
    };
    installCallbacks(sc, { broadcast: () => {} });
    const sheet = makeSheet();
    sheet._room = 'r1';
    sc.ScheduleSheetCommands!(sheet, '   \n  ', false, false);
    expect(origCalled).toBe(0);
    sc.ScheduleSheetCommands!(sheet, 'set A1 value n 1', false, false);
    expect(origCalled).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('execute');
    // redisplay/recalc shouldn't broadcast but should still call origCalled
    sc.ScheduleSheetCommands!(sheet, 'redisplay', false, false);
    expect(origCalled).toBe(2);
    expect(calls).toHaveLength(1);
    // isRemote=true: no broadcast.
    sc.ScheduleSheetCommands!(sheet, 'set A1 value n 2', false, true);
    expect(origCalled).toBe(3);
    expect(calls).toHaveLength(1);
  });

  it('does not broadcast or mutate local state for user commands in viewer mode', () => {
    const sc = makeSocialCalc();
    sc._view = true;
    const broadcasts: Array<[string, unknown]> = [];
    installBroadcast(sc, (type, data) => broadcasts.push([type, data]));
    let localApplications = 0;
    sc.ScheduleSheetCommands = () => {
      localApplications++;
    };
    installCallbacks(sc, { broadcast: () => {} });
    const sheet = makeSheet();
    sheet._room = 'private-room';

    sc.ScheduleSheetCommands!(sheet, 'set A1 text forbidden-local-change', false, false);
    expect(localApplications).toBe(0);
    expect(broadcasts).toHaveLength(0);

    sc.ScheduleSheetCommands!(sheet, 'redisplay', false, false);
    expect(localApplications).toBe(1);

    sc.ScheduleSheetCommands!(sheet, 'set A1 text remote-snapshot-change', false, true);
    expect(localApplications).toBe(2);
  });

  it('drops local settimetrigger and sendemail commands from recalculation, keeps remote and batches', () => {
    const sc = makeSocialCalc();
    const broadcasts: Array<[string, unknown]> = [];
    installBroadcast(sc, (type, data) => broadcasts.push([type, data]));
    const applied: string[] = [];
    sc.ScheduleSheetCommands = (_sheet, cmdstr) => {
      applied.push(cmdstr);
    };
    installCallbacks(sc, { broadcast: () => {} });
    const sheet = makeSheet();
    sheet._room = 'r1';

    // What `Formula.StoreIoEventFormula` schedules for EMAILAT / EMAILATIF / EMAILONEDIT:
    for (let row = 1; row <= 400; row++) {
      (sc.Sheet!.prototype.ScheduleSheetCommands as unknown as (cmd: string) => void).call(
        sheet,
        `settimetrigger A${row} 28000000`,
      );
      (sc.Sheet!.prototype.ScheduleSheetCommands as unknown as (cmd: string) => void).call(
        sheet,
        `sendemail {"to":"a@example.com"}`,
      );
    }
    expect(broadcasts).toHaveLength(0);
    expect(applied).toHaveLength(0);

    // Remote copies still pass through locally (no-op in engine).
    sc.ScheduleSheetCommands!(sheet, 'settimetrigger A1 28000000', false, true);
    sc.ScheduleSheetCommands!(sheet, 'sendemail {"to":"a@example.com"}', false, true);
    expect(applied).toEqual([
      'settimetrigger A1 28000000',
      'sendemail {"to":"a@example.com"}',
    ]);
    expect(broadcasts).toHaveLength(0);

    // Multi-line batches led by one still run and broadcast as normal mutations.
    sc.ScheduleSheetCommands!(sheet, 'settimetrigger A1 1\nset A1 value n 1', true, false);
    sc.ScheduleSheetCommands!(sheet, 'sendemail {"to":"a@example.com"}\nset A2 value n 2', true, false);
    expect(applied).toHaveLength(4);
    expect(broadcasts).toHaveLength(2);
  });

  it('does not queue EMAILONEDIT actions when their trigger cell is edited', () => {
    const sc = makeSocialCalc();
    let queued = 0;
    sc.EditedTriggerCell = () => {
      queued++;
    };
    installCallbacks(sc, { broadcast: () => {} });
    sc.EditedTriggerCell({ C1: 'C1' }, 'B2', makeEditor(), makeSheet());
    expect(queued).toBe(0);
  });

  it('ScheduleSheetCommands rewrites multi-sheet $Title refs', () => {
    const sc = makeSocialCalc();
    const calls: Array<[string, Record<string, unknown>]> = [];
    installBroadcast(sc, (t, d) => calls.push([t, d as Record<string, unknown>]));
    sc.ScheduleSheetCommands = () => {};
    installCallbacks(sc, {
      broadcast: () => {},
      win: { __MULTI__: { rows: [{ link: '/foo', title: 'Sales' }] } },
    });
    const sheet = makeSheet();
    sheet._room = 'r1';
    sc.ScheduleSheetCommands!(sheet, 'set A1 formula $Sales.B2', false, false);
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]['cmdstr']).toBe('set A1 formula "foo"!B2');
  });

  it('escapes regex titles and replacement tokens in multi-sheet references', () => {
    const sc = makeSocialCalc();
    const calls: Array<[string, Record<string, unknown>]> = [];
    installBroadcast(sc, (type, data) => calls.push([type, data as Record<string, unknown>]));
    sc.ScheduleSheetCommands = () => {};
    installCallbacks(sc, {
      broadcast: () => {},
      win: {
        __MULTI__: {
          rows: [{ link: '/$&room', title: 'Sales(2026)+' }],
        },
      },
    });
    const sheet = makeSheet();
    sheet._room = 'r1';
    sc.ScheduleSheetCommands!(
      sheet,
      'set A1 formula $Sales(2026)+.B2',
      false,
      false,
    );
    expect(calls[0]?.[1]['cmdstr']).toBe('set A1 formula "$&room"!B2');
  });

  it('ignores unsafe or unbounded multi-sheet rows', () => {
    const sc = makeSocialCalc();
    const calls: Array<[string, Record<string, unknown>]> = [];
    installBroadcast(sc, (type, data) => calls.push([type, data as Record<string, unknown>]));
    sc.ScheduleSheetCommands = () => {};
    installCallbacks(sc, {
      broadcast: () => {},
      win: {
        __MULTI__: {
          rows: [
            { link: '//evil.example', title: 'External' },
            { link: '/empty', title: '' },
            { link: '/huge', title: 'x'.repeat(257) },
          ],
        },
      },
    });
    const sheet = makeSheet();
    sheet._room = 'r1';
    const command = 'set A1 formula $External.A1+$empty.A1';
    sc.ScheduleSheetCommands!(sheet, command, false, false);
    expect(calls[0]?.[1]['cmdstr']).toBe(command);
  });

  it('Sheet.prototype.ScheduleSheetCommands delegates to SocialCalc.ScheduleSheetCommands', () => {
    const sc = makeSocialCalc();
    installBroadcast(sc, () => {});
    installCallbacks(sc, { broadcast: () => {} });
    const capture: unknown[][] = [];
    sc.ScheduleSheetCommands = (...args) => {
      capture.push(args);
    };
    const sheet = makeSheet();
    sc.Sheet!.prototype.ScheduleSheetCommands!.call(sheet, 'redisplay', false, true);
    expect(capture).toHaveLength(1);
    expect(capture[0]![0]).toBe(sheet);
  });

  it('MoveECell: same-coord is a no-op', () => {
    const sc = makeSocialCalc();
    installBroadcast(sc, () => {});
    installCallbacks(sc, { broadcast: () => {} });
    const editor = makeEditor();
    editor.ecell = { coord: 'A1', row: 1, col: 1 };
    expect(sc.MoveECell!(editor, 'A1')).toBe('A1');
  });

  it('MoveECell: moves, broadcasts, updates highlights, fires callbacks', () => {
    const sc = makeSocialCalc();
    const calls: Array<[string, Record<string, unknown>]> = [];
    installBroadcast(sc, (t, d) => calls.push([t, d as Record<string, unknown>]));
    installCallbacks(sc, { broadcast: () => {} });
    const editor = makeEditor();
    editor.ecell = { coord: 'A1', row: 1, col: 1 };
    editor.range2 = { hasrange: true, top: 1, bottom: 2, left: 1, right: 1 };
    let movecbCalls = 0;
    editor.MoveECellCallback = { k: () => movecbCalls++ };
    let statusCalls = 0;
    editor.StatusCallback = { k: { func: () => statusCalls++, params: 'p' } };
    editor.context.cellskip = { B2: 'B3' };
    editor.busy = false;
    const result = sc.MoveECell!(editor, 'B2');
    expect(result).toBe('B3');
    expect(calls).toEqual(
      expect.arrayContaining([
        ['ecell', expect.objectContaining({ original: 'A1', ecell: 'B2' })],
      ]),
    );
    expect(movecbCalls).toBe(1);
    expect(statusCalls).toBe(1);
    expect(editor.context.highlights['A1']).toBe('range2');
    expect(editor.context.highlights['B3']).toBe('cursor');
  });

  it('MoveECell: busy editor flips ensureecell but skips EnsureECellVisible', () => {
    const sc = makeSocialCalc();
    installBroadcast(sc, () => {});
    installCallbacks(sc, { broadcast: () => {} });
    const editor = makeEditor();
    editor.busy = true;
    let ensured = 0;
    editor.EnsureECellVisible = () => {
      ensured++;
    };
    sc.MoveECell!(editor, 'B2');
    expect(editor.ensureecell).toBe(true);
    expect(ensured).toBe(0);
  });

  it('MoveECell: no editor.ecell yet', () => {
    const sc = makeSocialCalc();
    const calls: string[] = [];
    installBroadcast(sc, (t) => calls.push(t));
    installCallbacks(sc, { broadcast: () => {} });
    const editor = makeEditor();
    // Simulate first focus where ecell is missing.
    (editor as unknown as { ecell: null }).ecell = null as unknown as never;
    sc.MoveECell!(editor, 'A2');
    expect(calls.includes('ecell')).toBe(true);
  });

  it('MoveECell: newcell not in cellskip, no range2', () => {
    const sc = makeSocialCalc();
    installBroadcast(sc, () => {});
    installCallbacks(sc, { broadcast: () => {} });
    const editor = makeEditor();
    editor.ecell = { coord: 'A1', row: 1, col: 1 };
    editor.range2 = { hasrange: false, top: 0, bottom: 0, left: 0, right: 0 };
    expect(sc.MoveECell!(editor, 'B2')).toBe('B2');
    expect(editor.context.highlights['A1']).toBeUndefined();
  });

  // The 5-way conjunction at socialcalc-callbacks.ts:180 decides whether
  // the old ecell should get the 'range2' highlight on move. Mutation
  // targets include each `&&` → `||` swap (7 distinct) plus the whole
  // expression → true. Kill them by exercising each corner + just-outside
  // case so the boundary AND conjunction shape is pinned behaviorally.
  describe('MoveECell range2 boundary', () => {
    const setup = (
      row: number,
      col: number,
      range2: { hasrange: boolean; top: number; bottom: number; left: number; right: number },
    ): { sc: ReturnType<typeof makeSocialCalc>; editor: ReturnType<typeof makeEditor> } => {
      const sc = makeSocialCalc();
      installBroadcast(sc, () => {});
      installCallbacks(sc, { broadcast: () => {} });
      const editor = makeEditor();
      editor.ecell = { coord: 'A1', row, col };
      editor.range2 = range2;
      return { sc, editor };
    };

    it('sets range2 highlight when ecell is at the top-left corner', () => {
      const { sc, editor } = setup(5, 3, { hasrange: true, top: 5, bottom: 10, left: 3, right: 7 });
      sc.MoveECell!(editor, 'B2');
      expect(editor.context.highlights['A1']).toBe('range2');
    });

    it('sets range2 highlight when ecell is at the bottom-right corner', () => {
      const { sc, editor } = setup(10, 7, { hasrange: true, top: 5, bottom: 10, left: 3, right: 7 });
      sc.MoveECell!(editor, 'B2');
      expect(editor.context.highlights['A1']).toBe('range2');
    });

    it('sets range2 highlight when ecell is strictly inside', () => {
      const { sc, editor } = setup(7, 5, { hasrange: true, top: 5, bottom: 10, left: 3, right: 7 });
      sc.MoveECell!(editor, 'B2');
      expect(editor.context.highlights['A1']).toBe('range2');
    });

    it('does NOT set range2 highlight when ecell row is just above top', () => {
      const { sc, editor } = setup(4, 5, { hasrange: true, top: 5, bottom: 10, left: 3, right: 7 });
      sc.MoveECell!(editor, 'B2');
      expect(editor.context.highlights['A1']).toBeUndefined();
    });

    it('does NOT set range2 highlight when ecell row is just below bottom', () => {
      const { sc, editor } = setup(11, 5, { hasrange: true, top: 5, bottom: 10, left: 3, right: 7 });
      sc.MoveECell!(editor, 'B2');
      expect(editor.context.highlights['A1']).toBeUndefined();
    });

    it('does NOT set range2 highlight when ecell col is just left of left', () => {
      const { sc, editor } = setup(7, 2, { hasrange: true, top: 5, bottom: 10, left: 3, right: 7 });
      sc.MoveECell!(editor, 'B2');
      expect(editor.context.highlights['A1']).toBeUndefined();
    });

    it('does NOT set range2 highlight when ecell col is just right of right', () => {
      const { sc, editor } = setup(7, 8, { hasrange: true, top: 5, bottom: 10, left: 3, right: 7 });
      sc.MoveECell!(editor, 'B2');
      expect(editor.context.highlights['A1']).toBeUndefined();
    });

    it('does NOT set range2 highlight when hasrange is false even with inside coords', () => {
      // Pins the `hasrange` conjunct — mutation to `||` would make the
      // rest of the condition matter on its own.
      const { sc, editor } = setup(7, 5, { hasrange: false, top: 5, bottom: 10, left: 3, right: 7 });
      sc.MoveECell!(editor, 'B2');
      expect(editor.context.highlights['A1']).toBeUndefined();
    });
  });
});

describe('installRecalcLoader', () => {
  it('fires ask.recalc with a lower-cased room', () => {
    const sc = makeSocialCalc();
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const b = (t: string, d?: Record<string, unknown>): void => void calls.push([t, d]);
    installRecalcLoader(sc, b, () => true, () => {});
    sc.RecalcInfo.LoadSheet!('MYROOM');
    expect(calls).toEqual([['ask.recalc', { room: 'myroom' }]]);
  });

  it('stops asking after MAX_CROSS_SHEET_REFS distinct sheet names', () => {
    const sc = makeSocialCalc();
    const rooms: unknown[] = [];
    const b = (_t: string, d?: Record<string, unknown>): void => void rooms.push(d?.room);
    installRecalcLoader(sc, b, () => true, () => {});
    const names = Array.from({ length: MAX_CROSS_SHEET_REFS + 5 }, (_, i) => `Sheet-${i}`);
    for (const name of names) sc.RecalcInfo.LoadSheet!(name);
    const admitted = names.slice(0, MAX_CROSS_SHEET_REFS).map((name) => name.toLowerCase());
    expect(rooms).toEqual(admitted);

    // An admitted name can be re-requested (forced recalc), in any case;
    // a name past the cap still cannot.
    sc.RecalcInfo.LoadSheet!('SHEET-0');
    sc.RecalcInfo.LoadSheet!(names[MAX_CROSS_SHEET_REFS]!);
    expect(rooms).toEqual([...admitted, 'sheet-0']);
  });

  describe('on the SocialCalc engine', () => {
    type Page = SocialCalcGlobal & {
      SpreadsheetControl: new () => SpreadsheetLike;
      RecalcInfo: { firstRenderScheduled: boolean };
      RecalcSetTimeout: () => void;
    };
    type Cells = Record<string, { datavalue: unknown }>;
    const names = [...'abcdefghijklmnop'];
    const fixed = names.map((name) => `"${name}"!A1`);
    // The sheet name of each reference is computed from the value of the one
    // above it, so a recalculation can discover only one new name.
    const chained = names.map((name, row) => `(IF(${row ? `B${row}` : 1},"${name}"))!A1`);
    // DDB loops once per period: this uses up `iterations` of the 10,000 that
    // one recalculation is allowed.
    const spend = (iterations: number): string => `DDB(1,0,10000,${iterations})`;

    /**
     * Open room `home` in a tab. As the real server does, every `ask.recalc`
     * is answered with the save of the room itself, whatever name was asked.
     */
    function openTab(formulas: string[], { manual = false, renderMs = 0 } = {}) {
      const save =
        'version:1.5\ncell:A1:v:1\n' +
        formulas.map((f, row) => `cell:B${row + 1}:vtf:e#REF!:0:${f.replaceAll(':', '\\c')}\n`).join('') +
        `sheet:c:2:r:${formulas.length}${manual ? ':recalc:off' : ''}\n`;
      const page = createSocialCalcFactory() as unknown as Page;
      installFormulaLimits(page);
      page._room = 'Home';
      page.RecalcInfo.firstRenderScheduled = true;
      let timer = false;
      page.RecalcSetTimeout = () => void (timer = true);
      page.DoRenderStep = () => vi.advanceTimersByTime(renderMs);
      const started: SheetObject[] = [];
      const recalcSheet = page.RecalcSheet!;
      page.RecalcSheet = (sheet) => {
        if (page.RecalcInfo.currentState === 0) started.push(sheet);
        recalcSheet(sheet);
      };
      const asked: string[] = [];
      installRecalcLoader(page, (_type, data) => asked.push(data!.room as string), () => true, () => {});
      const ss = new page.SpreadsheetControl();
      ss.ParseSheetSave(save);
      const sheet = ss.context.sheetobj;
      Object.assign(sheet, { statuscallback: null });
      const run = (): void => {
        while (timer) {
          timer = false;
          page.RecalcTimerRoutine!();
        }
        page.DoRenderStep!();
      };
      let answered = 0;
      const answer = (): void => {
        const room = asked[answered++]!;
        page.RecalcInfo.LoadSheetReply!(room, page.Formula!.AddSheetToCache!(room, save), sheet);
      };
      const tab = {
        page,
        sheet,
        asked,
        answer,
        run,
        edit(): void {
          page.RecalcSheet!(sheet);
          run();
        },
        answerOneByOne(): void {
          while (answered < asked.length) {
            answer();
            run();
          }
        },
        values: () => formulas.map((_, row) => (sheet.cells as Cells)[`B${row + 1}`]!.datavalue),
        runs: () => started.filter((s) => s === sheet).length,
        copies: () => started.filter((s) => s !== sheet),
      };
      tab.edit();
      return tab;
    }

    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it('recalculates the copies, then the sheet once, when all replies are in', () => {
      for (const references of [fixed, chained]) {
        const tab = openTab(references);
        tab.answerOneByOne();
        expect(tab.values()).toEqual(names.map(() => 1));
        expect(tab.copies()).toHaveLength(16);
        expect(tab.runs()).toBe(2);
      }
    });

    it('follows names that only the sheet itself reveals while that is cheap', () => {
      const tab = openTab(chained, { manual: true });
      tab.answerOneByOne();
      expect(tab.values()).toEqual(names.map(() => 1));
      expect(tab.copies()).toEqual([]);
    });

    it('does not let each reply buy a set of formula budgets', () => {
      for (const manual of [false, true]) {
        const tab = openTab([...chained, spend(9_999)], { manual });
        tab.answerOneByOne();
        expect(tab.copies()).toHaveLength(manual ? 0 : 1);
        expect(tab.runs()).toBe(2);
        expect(tab.values().at(-1)).toBeCloseTo(0, 3);

        // An edit opens a new allowance for the replies that follow it.
        tab.edit();
        tab.answerOneByOne();
        expect(tab.copies()).toHaveLength(manual ? 0 : 2);
        expect(tab.runs()).toBe(4);
      }
    });

    it('adds up what cheaper recalculations spend', () => {
      const tab = openTab([...chained, spend(2_000)], { manual: true });
      tab.answerOneByOne();
      expect(tab.runs()).toBe(4);
    });

    it('counts the time taken by work that no budget meters', () => {
      const tab = openTab(chained, { manual: true, renderMs: RECALC_ALLOWANCE_MS / 2 });
      tab.answerOneByOne();
      expect(tab.runs()).toBe(3);
    });

    it('gives a costly sheet whole budgets, and the copy of itself the first turn', () => {
      const tab = openTab(['"x"!A1', '"home"!A1*2', '"home"!B2+1', spend(10_000)]);
      tab.answerOneByOne();
      expect(tab.values().slice(0, 3)).toEqual([1, 2, 3]);
      expect(tab.values()[3]).toBeCloseTo(0, 3);
      expect(tab.copies()).toHaveLength(1);
      expect(tab.runs()).toBe(2);
    });

    it('waits for a running recalculation, and repeats one that came before the copies', () => {
      const tab = openTab(['"a"!A1*2', '"a"!B1+"b"!A1']);
      tab.answer();
      tab.edit();
      tab.page.RecalcSheet!(tab.sheet);
      tab.page.RecalcSheet!(tab.sheet);
      tab.answer();
      expect(tab.copies()).toEqual([]);
      tab.run();
      expect(tab.values()).toEqual([2, 3]);
      expect(tab.runs()).toBe(5);
    });

    it('asks at once for every sheet a formula spells out', () => {
      const count = (name: string): string => `COUNTIF(${name}!A1:A1,1)`;
      const long = 'x'.repeat(MAX_WS_ROOM_CHARS + 1);
      const tab = openTab(
        [
          '"c"',
          ['"a"', 'other', 'B1', '"A"'].map(count).join('+'),
          ['"d"', '"a"', '""', 'Z9', `"${long}"`].map(count).join('+'),
          `"${long}"!A1`,
          spend(10_000),
        ],
        { manual: true },
      );
      expect(tab.asked).toEqual(['a', 'other', 'c', 'd']);
      for (let reply = 0; reply < 4; reply += 1) tab.answer();
      tab.run();
      expect(tab.values()[1]).toBe(4);
    });

    it('survives a sheet name that cannot be evaluated', () => {
      const tab = openTab(['"a"!A1+other!A1']);
      delete tab.page.Formula!.SheetCache!.sheets!.a;
      const { OperandAsSheetName } = tab.page.Formula!;
      tab.page.Formula!.OperandAsSheetName = (sheet, operand) => {
        if (operand.at(-1)!.type === 'name') throw new Error('boom');
        return OperandAsSheetName!(sheet, operand);
      };
      tab.edit();
      expect(tab.asked).toEqual(['a', 'other', 'a']);
      expect(tab.values()).toEqual([0]);
    });
  });
});

describe('installBroadcast', () => {
  it('replaces SocialCalc.Callbacks.broadcast', () => {
    const sc = makeSocialCalc();
    let seen = false;
    installBroadcast(sc, () => {
      seen = true;
    });
    sc.Callbacks.broadcast!('x');
    expect(seen).toBe(true);
  });
  it('creates SocialCalc.Callbacks if missing', () => {
    const sc = makeSocialCalc();
    delete (sc as { Callbacks?: unknown }).Callbacks;
    installBroadcast(sc as unknown as ReturnType<typeof makeSocialCalc>, () => {});
    expect(sc.Callbacks?.broadcast).toBeDefined();
  });
});

describe('uninstallCallbacks', () => {
  it('restores the Orig* functions and deletes sentinel state', () => {
    const sc = makeSocialCalc();
    const origPos = sc.DoPositionCalculations;
    installCallbacks(sc, { broadcast: () => {} });
    expect(sc.DoPositionCalculations).not.toBe(origPos);
    uninstallCallbacks(sc);
    expect(sc.DoPositionCalculations).toBe(origPos);
    expect(sc.OrigDoPositionCalculations).toBeUndefined();
    // Now a re-install should succeed again.
    expect(installCallbacks(sc, { broadcast: () => {} })).toBe(true);
  });
  it('tolerates Sheet.prototype being missing', () => {
    const sc = makeSocialCalc();
    delete sc.Sheet;
    installCallbacks(sc, { broadcast: () => {} });
    expect(() => uninstallCallbacks(sc)).not.toThrow();
  });

  it('restores LoadEditorSettings when CryptoJS was present', () => {
    const sc = makeSocialCalc();
    const origLoad = sc.LoadEditorSettings;
    installCallbacks(sc, {
      broadcast: () => {},
      win: { CryptoJS: { MD5: () => ({ toString: () => 'x' }) } },
    });
    uninstallCallbacks(sc);
    expect(sc.LoadEditorSettings).toBe(origLoad);
  });

  it('skips Orig* restoration when sentinels were never populated', () => {
    // Covers the "false" arms of the `if (SocialCalc.Orig*)` guards in
    // uninstallCallbacks — running it on a fresh SocialCalc exercises the
    // empty-install branches without touching the happy path.
    const sc = makeSocialCalc();
    // Skip installCallbacks; all Orig* remain undefined.
    expect(() => uninstallCallbacks(sc)).not.toThrow();
    expect(sc.OrigDoPositionCalculations).toBeUndefined();
    expect(sc.OrigLoadEditorSettings).toBeUndefined();
    expect(sc.OrigSizeSSDiv).toBeUndefined();
    expect(sc.OrigScheduleSheetCommands).toBeUndefined();
  });
});

it('only looks up names admitted by the sheet request policy', () => {
  const sc = makeSocialCalc();
  const lookup = vi.fn((name:string) => name);
  sc.Formula = { FindInSheetCache: lookup };
  installRecalcLoader(sc, vi.fn(), () => true, vi.fn());
  expect(sc.Formula.FindInSheetCache!('Book')).toBe('Book');
  expect(sc.Formula.FindInSheetCache!('x'.repeat(10000))).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('keeps browser email callbacks local and returns no pending commands', () => {
  const sc = makeSocialCalc();
  sc.TriggerIoAction = { Email: vi.fn() };
  const broadcast = vi.fn();
  installCallbacks(sc, {broadcast});
  expect(sc.TriggerIoAction.Email!()).toEqual([]);
  expect(broadcast).not.toHaveBeenCalled();
});
