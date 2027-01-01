import { describe, expect, it, vi } from 'vite-plus/test';
import { MAX_CROSS_SHEET_TOTAL_CHARS } from '@ethercalc/shared';
import { runMain, deriveBaseUrl, createDispatcher, stripRoom, type MainHost } from '../src/main.ts';
import { makeSheet, makeSocialCalc, makeSpreadsheet } from './mock-socialcalc.ts';
import { createMockFactory, createFakeTimers } from './mock-ws.ts';
import type { SocialCalcGlobal, SpreadsheetLike } from '../src/types.ts';

function makeHost(overrides: Partial<MainHost> = {}): MainHost {
  const SocialCalc = overrides.SocialCalc ?? makeSocialCalc();
  const host: MainHost = {
    SocialCalc,
    location: overrides.location ?? { search: '?auth=hmac', hash: '#room1', pathname: '/room1/edit' },
    history: overrides.history ?? { pushState: () => {} },
    spreadsheet: overrides.spreadsheet ?? makeSpreadsheet(),
    setTimeout: overrides.setTimeout ?? ((fn: () => void) => {
      fn();
      return 1;
    }),
  };
  if (overrides.EtherCalc) host.EtherCalc = overrides.EtherCalc;
  if (overrides.addmsg) host.addmsg = overrides.addmsg;
  if (overrides.DoGraph) host.DoGraph = overrides.DoGraph;
  if (overrides.Drupal) host.Drupal = overrides.Drupal;
  return host;
}

describe('deriveBaseUrl', () => {
  it('strips /edit and room suffixes', () => {
    expect(deriveBaseUrl('/room1/edit', 'room1')).toBe('/');
    expect(deriveBaseUrl('/room1/view', 'room1')).toBe('/');
    expect(deriveBaseUrl('/room1/app', 'room1')).toBe('/');
    expect(deriveBaseUrl('/prefix/room1', 'room1')).toBe('/prefix');
    expect(deriveBaseUrl('/other', 'room1')).toBe('/other');
  });
});

describe('stripRoom', () => {
  it('drops exactly one leading underscore', () => {
    // Pins the `+` quantifier — mutation to `/^_/` (single underscore)
    // would leave the trailing one behind.
    expect(stripRoom('__room')).toBe('room');
    expect(stripRoom('___room')).toBe('room');
  });

  it('only strips underscores at the start', () => {
    // Pins the `^` anchor — mutation to `/_+/` (unanchored) would
    // munch the underscore between words.
    expect(stripRoom('a_b')).toBe('a_b');
    expect(stripRoom('room_name')).toBe('room_name');
    expect(stripRoom('_room_name')).toBe('room_name');
  });

  it('drops everything from the first `?` onward', () => {
    // Pins the `.*` greedy match — mutation to `/\?./` (single char)
    // would leave the tail after that one char in place.
    expect(stripRoom('room?key=val&x=1')).toBe('room');
    expect(stripRoom('room?')).toBe('room');
  });

  it('only strips from `?` — not `#` or other punctuation', () => {
    expect(stripRoom('room#anchor')).toBe('room#anchor');
    expect(stripRoom('room&q=1')).toBe('room&q=1');
  });

  it('composes: leading underscores + query string', () => {
    expect(stripRoom('__room?x=1')).toBe('room');
    expect(stripRoom('_room?')).toBe('room');
  });

  it('returns the input unchanged when no marker is present', () => {
    expect(stripRoom('room')).toBe('room');
    expect(stripRoom('')).toBe('');
  });
});

describe('runMain', () => {
  it('parses query + sets session flags + connects', () => {
    const host = makeHost({
      location: { search: '?auth=abc&app=1', hash: '', pathname: '/my-room/app' },
    });
    (host.SocialCalc as SocialCalcGlobal)._room = 'my-room';
    const { factory, sockets } = createMockFactory();
    const handle = runMain({ host, randomUsername: () => 'user-x', wsFactory: factory });
    expect(handle).not.toBeNull();
    expect(host.SocialCalc._username).toBe('user-x');
    expect(host.SocialCalc._auth).toBe('abc');
    expect(host.SocialCalc._app).toBe(true);
    expect(host.SocialCalc._view).toBeUndefined();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toContain('/_ws/my-room');
    expect(sockets[0]?.url).toContain('auth=abc');
    handle?.stop();
  });

  it('falls back to EtherCalc._room, never to location.hash', () => {
    const hostA = makeHost({
      EtherCalc: { _room: 'from-ec' },
      location: { search: '', hash: '', pathname: '/' },
    });
    delete hostA.SocialCalc._room;
    const { factory: factoryA, sockets: socketsA } = createMockFactory();
    runMain({ host: hostA, wsFactory: factoryA })?.stop();
    expect(socketsA[0]?.url).toContain('from-ec');

    const hostB = makeHost({ location: { search: '', hash: '#=book', pathname: '/' } });
    delete hostB.SocialCalc._room;
    const { factory: factoryB, sockets: socketsB } = createMockFactory();
    expect(runMain({ host: hostB, wsFactory: factoryB })).toBeNull();
    expect(socketsB).toHaveLength(0);
  });

  it('returns null when no room is resolvable', () => {
    const host = makeHost({ location: { search: '', hash: '', pathname: '/' } });
    delete host.SocialCalc._room;
    const { factory } = createMockFactory();
    const handle = runMain({ host, wsFactory: factory });
    expect(handle).toBeNull();
  });

  it('view flag and no auth yield "/view"', () => {
    const host = makeHost({
      location: { search: '?view=1', hash: '', pathname: '/room/view' },
    });
    host.SocialCalc._room = 'room';
    const pushes: string[] = [];
    host.history.pushState = (_s, _t, url) => pushes.push(url);
    const { factory } = createMockFactory();
    const handle = runMain({ host, wsFactory: factory });
    expect(pushes).toEqual(['./room/view']);
    handle?.stop();
  });

  it('no flags yields empty suffix', () => {
    const host = makeHost({
      location: { search: '', hash: '', pathname: '/room' },
    });
    host.SocialCalc._room = 'room';
    const pushes: string[] = [];
    host.history.pushState = (_s, _t, url) => pushes.push(url);
    const { factory } = createMockFactory();
    const handle = runMain({ host, wsFactory: factory });
    expect(pushes).toEqual(['./room']);
    handle?.stop();
  });

  it('uses custom baseUrl when provided', () => {
    const host = makeHost();
    host.SocialCalc._room = 'r';
    const { factory, sockets } = createMockFactory();
    const handle = runMain({
      host,
      baseUrl: 'wss://explicit.example',
      wsFactory: factory,
    });
    expect(sockets[0]?.url.startsWith('wss://explicit.example')).toBe(true);
    handle?.stop();
  });

  it('joins and follows the room its URL names when that URL percent-encodes it', () => {
    const host = makeHost({ location: { search: '?auth=1', hash: '', pathname: '/%61bc' } });
    host.SocialCalc._room = '%61bc';
    const cmds: string[] = [];
    host.spreadsheet!.context.sheetobj.ScheduleSheetCommands = (c) => cmds.push(c);
    const { factory, sockets } = createMockFactory();
    const handle = runMain({ host, randomUsername: () => 'me', wsFactory: factory });
    // `/%61bc` is room `abc` to every HTTP route; `/_ws/%2561bc` would join
    // the unrelated room literally named `%61bc`.
    expect(sockets[0]?.url).toBe('/_ws/%61bc?user=me&auth=1');
    sockets[0]!.acceptOpen();
    // Frames in both directions carry the server's label for that room.
    handle?.broadcast('ask.log', {});
    expect(JSON.parse(sockets[0]!.sent[0]!).room).toBe('abc');
    sockets[0]!.acceptMessage(
      JSON.stringify({ type: 'execute', room: 'abc', user: 'peer', cmdstr: 'set A1 text t x' }),
    );
    expect(cmds).toEqual(['set A1 text t x']);
    handle?.stop();
  });

  it('forwards all adapter option overrides', () => {
    const host = makeHost();
    host.SocialCalc._room = 'r';
    const timers = createFakeTimers();
    const statuses: Array<{ type: string }> = [];
    const { factory } = createMockFactory();
    const handle = runMain({
      host,
      wsFactory: factory,
      reconnectDelayMs: 999,
      maxReconnectAttempts: 1,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      onStatus: (s) => statuses.push(s),
    });
    handle?.stop();
  });

  it('stops expecting a referenced sheet once its request is lost or overdue', () => {
    const overdue: Array<() => void> = [];
    const host = makeHost({ setTimeout: (fn) => overdue.push(fn) });
    host.SocialCalc._room = 'room1';
    const sc = host.SocialCalc;
    const recalculated: unknown[] = [];
    sc.RecalcSheet = (sheet) => recalculated.push(sheet);
    const timers = createFakeTimers();
    const statuses: string[] = [];
    const { factory, sockets } = createMockFactory();
    const handle = runMain({
      host,
      wsFactory: factory,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      onStatus: (s) => statuses.push(s.type),
    });
    const reply = (socket: number, room: string): void =>
      sockets[socket]!.acceptMessage(JSON.stringify({ type: 'recalc', room, log: [], snapshot: room }));

    // The request for `b` is lost when the first socket closes. The one for
    // `c` never left the send queue: it outlasts a reconnect that fails, is
    // sent on the third socket and is lost when that one closes.
    sockets[0]!.acceptOpen();
    sc.RecalcInfo.LoadSheet!('a');
    sc.RecalcInfo.LoadSheet!('b');
    reply(0, 'a');
    sockets[0]!.readyState = 2;
    sc.RecalcInfo.LoadSheet!('c');
    sockets[0]!.acceptClose(1008);
    timers.advance();
    sockets[1]!.acceptClose(1006);
    timers.advance();
    sockets[2]!.acceptOpen();
    expect(recalculated).toEqual([]);
    sockets[2]!.acceptClose(1008);
    expect(recalculated).toEqual([host.spreadsheet!.sheet]);
    expect(statuses.slice(0, 3)).toEqual(['open', 'close', 'reconnecting']);

    timers.advance();
    sockets[3]!.acceptOpen();
    sc.RecalcInfo.LoadSheet!('d');
    sc.RecalcInfo.LoadSheet!('e');
    reply(3, 'e');
    expect(recalculated).toHaveLength(1);
    overdue[3]!();
    expect(recalculated).toHaveLength(2);
    handle?.stop();
  });

  it('default randomUsername yields a Math.random toString', () => {
    const host = makeHost();
    host.SocialCalc._room = 'r';
    const { factory } = createMockFactory();
    const handle = runMain({ host, wsFactory: factory });
    expect(host.SocialCalc._username).toMatch(/^[0-9.]+(?:e.*)?$/);
    handle?.stop();
  });

  it('installs a broadcast that forwards to the adapter', () => {
    const host = makeHost();
    host.SocialCalc._room = 'r';
    const { factory, sockets } = createMockFactory();
    const handle = runMain({ host, wsFactory: factory });
    sockets[0]?.acceptOpen();
    host.SocialCalc.Callbacks.broadcast?.('chat', { msg: 'hi' });
    expect(sockets[0]?.sent[0]).toContain('"msg":"hi"');
    handle?.stop();
  });
});

// ─── Dispatcher scenarios ────────────────────────────────────────────────

function setup(): {
  host: MainHost;
  dispatch: ReturnType<typeof createDispatcher>;
  sc: SocialCalcGlobal;
  ss: SpreadsheetLike;
} {
  const sc = makeSocialCalc();
  sc._username = 'me';
  sc._room = 'room1';
  sc.isConnected = true;
  const ss = makeSpreadsheet();
  ss.tabnums = { graph: 3 };
  const host = makeHost({ SocialCalc: sc, spreadsheet: ss });
  const dispatch = createDispatcher(host);
  (globalThis as unknown as { SocialCalc: SocialCalcGlobal }).SocialCalc = sc;
  return { host, dispatch, sc, ss };
}

describe('createDispatcher', () => {
  it('no-ops when SocialCalc disconnected', () => {
    const { dispatch, sc } = setup();
    sc.isConnected = false;
    expect(() => dispatch({ type: 'snapshot', snapshot: 'SAVE-hello' })).not.toThrow();
  });

  it('no-ops without a spreadsheet', () => {
    const { host, dispatch } = setup();
    delete (host as { spreadsheet?: unknown }).spreadsheet;
    expect(() => dispatch({ type: 'snapshot', snapshot: 'X' })).not.toThrow();
  });

  it('drops self-echo', () => {
    const { dispatch, sc, ss } = setup();
    let scheduled = 0;
    ss.context.sheetobj.ScheduleSheetCommands = () => {
      scheduled++;
    };
    dispatch({
      type: 'execute',
      room: sc._room!,
      user: sc._username!,
      cmdstr: 'set A1',
    });
    expect(scheduled).toBe(0);
  });

  it('drops data.to for someone else', () => {
    const { dispatch, ss } = setup();
    let scheduled = 0;
    ss.context.sheetobj.ScheduleSheetCommands = () => {
      scheduled++;
    };
    dispatch({
      type: 'execute',
      room: 'room1',
      user: 'other',
      cmdstr: 'x',
      // @ts-expect-error — `to` is a legacy internal field.
      to: 'not-me',
    });
    expect(scheduled).toBe(0);
  });

  it('cross-room log gets dropped (no form viewer)', () => {
    const { dispatch, ss } = setup();
    let reset = 0;
    ss.sheet.ResetSheet = () => {
      reset++;
    };
    dispatch({
      type: 'log',
      room: 'otherRoom',
      log: [],
      chat: [],
      snapshot: 'SAVE',
    });
    expect(reset).toBe(0);
  });

  it('cross-room execute for formDataViewer is routed', () => {
    const { dispatch, ss } = setup();
    const viewerSheet = { ...ss.sheet, _room: 'room1_formdata' };
    ss.formDataViewer = {
      ...ss,
      sheet: viewerSheet,
      context: { sheetobj: ss.context.sheetobj },
      _room: 'room1_formdata',
      loaded: false,
    } as unknown as NonNullable<SpreadsheetLike['formDataViewer']>;
    let targetSS: unknown = null;
    ss.formDataViewer.context.sheetobj.ScheduleSheetCommands = (cmd) => {
      targetSS = cmd;
    };
    dispatch({
      type: 'execute',
      room: 'room1_formdata',
      user: 'them',
      cmdstr: 'set A1 value n 1',
    });
    expect(targetSS).toBe('set A1 value n 1');
  });

  it('cross-room execute without matching formData is dropped', () => {
    const { dispatch, ss } = setup();
    let scheduled = 0;
    ss.context.sheetobj.ScheduleSheetCommands = () => {
      scheduled++;
    };
    dispatch({
      type: 'execute',
      room: 'yet-another',
      user: 'u',
      cmdstr: 'set A1',
    });
    expect(scheduled).toBe(0);
  });

  it('confirmemailsent routes through EditorSheetStatusCallback', () => {
    const { dispatch, sc } = setup();
    const calls: unknown[] = [];
    sc.EditorSheetStatusCallback = (a, b, c) => calls.push([a, b, c]);
    dispatch({ type: 'confirmemailsent', message: 'ok' });
    expect(calls).toEqual([[null, 'confirmemailsent', 'ok']]);
  });

  it('chat → addmsg', () => {
    const { host, dispatch } = setup();
    const seen: string[] = [];
    host.addmsg = (m) => seen.push(m);
    dispatch({ type: 'chat', room: 'room1', user: 'u', msg: 'hi' });
    expect(seen).toEqual(['hi']);
  });

  it('ecells: adds peerClass for non-self users, no-op in app mode', () => {
    const { dispatch, sc } = setup();
    const fakeCell = { element: { className: '' } };
    sc.GetEditorCellElement = () => fakeCell;
    dispatch({
      type: 'ecells',
      room: 'room1',
      ecells: { me: 'A1', her: 'B2' },
    });
    expect(fakeCell.element.className).toBe(' peer-her defaultPeer');
    // In _app mode, no-op.
    fakeCell.element.className = '';
    sc._app = true;
    dispatch({
      type: 'ecells',
      room: 'room1',
      ecells: { other: 'B2' },
    });
    expect(fakeCell.element.className).toBe('');
    sc._app = false;
    // No cell for the user → no change.
    sc.GetEditorCellElement = () => undefined;
    fakeCell.element.className = '';
    dispatch({
      type: 'ecells',
      room: 'room1',
      ecells: { absent: 'Z9' },
    });
    expect(fakeCell.element.className).toBe('');
    // No coord (coordToCr returns undefined).
    sc.coordToCr = () => undefined as unknown as ReturnType<NonNullable<SocialCalcGlobal['coordToCr']>>;
    expect(() => dispatch({ type: 'ecells', room: 'room1', ecells: { z: 'x' } })).not.toThrow();
  });

  it('ecell: clears original peer class and echoes when landing on self', () => {
    const { dispatch, sc, ss } = setup();
    const bcastCalls: string[] = [];
    sc.Callbacks.broadcast = (t) => bcastCalls.push(t);
    const cellA = { element: { className: ' peer-u defaultPeer foo' } };
    const cellB = { element: { className: '' } };
    const map: Record<string, { element: { className: string } }> = { '1,1': cellA, '2,1': cellB };
    sc.GetEditorCellElement = (_e, r, c) => map[`${r},${c}`];
    sc.coordToCr = (coord) => ({ coord, row: coord === 'A1' ? 1 : 2, col: 1 });
    ss.editor.ecell = { coord: 'A1', row: 1, col: 1 };
    dispatch({
      type: 'ecell',
      room: 'room1',
      user: 'u',
      ecell: 'B1',
      original: 'A1',
    });
    expect(cellA.element.className).toBe(' foo');
    expect(bcastCalls).toContain('ecell');

    // No original → just highlight, no echo.
    cellB.element.className = '';
    dispatch({
      type: 'ecell',
      room: 'room1',
      user: 'u',
      ecell: 'B1',
    });
    expect(cellB.element.className).toBe(' peer-u defaultPeer');
  });

  it('ecell/ecells: peer username is one literal class token, never a pattern or class list', () => {
    const { dispatch, sc } = setup();
    const cell = { element: { className: '' } };
    const elsewhere = { element: { className: '' } };
    sc.GetEditorCellElement = (_e, r) => (r === 1 ? cell : elsewhere);
    sc.coordToCr = (coord) => ({ coord, row: coord === 'B1' ? 1 : 2, col: 2 });
    // Catastrophic-backtracking pair, CSS class smuggling, invalid RegExp.
    const users = ['a'.repeat(200), '(a+)+b', 'ui-widget-overlay ui-front', '('];
    for (const user of users) {
      dispatch({ type: 'ecell', room: 'room1', user, ecell: 'B1', original: 'B1' });
    }
    const expected = [
      `peer-${'a'.repeat(200)}`,
      'defaultPeer',
      'peer-_a___b',
      'defaultPeer',
      'peer-ui-widget-overlay_ui-front',
      'defaultPeer',
      'peer-_',
      'defaultPeer',
    ];
    expect(cell.element.className.trim().split(/\s+/)).toEqual(expected);
    // The `ecells` roster takes the same path and finds them already there.
    dispatch({
      type: 'ecells',
      room: 'room1',
      ecells: Object.fromEntries(users.map((u) => [u, 'B1'])),
    });
    expect(cell.element.className.trim().split(/\s+/)).toEqual(expected);
    // A cursor move away removes exactly that peer's token pair.
    dispatch({ type: 'ecell', room: 'room1', user: '(a+)+b', ecell: 'B2', original: 'B1' });
    expect(cell.element.className.trim().split(/\s+/)).toEqual(
      expected.filter((_, i) => i !== 2 && i !== 3),
    );
    expect(elsewhere.element.className).toBe(' peer-_a___b defaultPeer');
  });

  it('ecell: no-op in app mode after original cleanup', () => {
    const { dispatch, sc, ss } = setup();
    const cellA = { element: { className: ' peer-u defaultPeer' } };
    sc.GetEditorCellElement = () => cellA;
    sc.coordToCr = (c) => ({ coord: c, row: 1, col: 1 });
    sc._app = true;
    ss.editor.ecell = { coord: 'A1', row: 1, col: 1 };
    dispatch({
      type: 'ecell',
      room: 'room1',
      user: 'u',
      ecell: 'C3',
      original: 'A1',
    });
    expect(cellA.element.className).toBe('');
  });

  it('ecell: original with no cr found', () => {
    const { dispatch, sc, ss } = setup();
    sc.coordToCr = () => undefined as unknown as ReturnType<NonNullable<SocialCalcGlobal['coordToCr']>>;
    sc.GetEditorCellElement = () => undefined;
    ss.editor.ecell = { coord: 'A1', row: 1, col: 1 };
    expect(() =>
      dispatch({ type: 'ecell', room: 'room1', user: 'u', ecell: 'X', original: 'Y' }),
    ).not.toThrow();
  });

  it('ecell: original cr resolves but GetEditorCellElement returns undefined', () => {
    // Covers the `if (origCell)` false branch in applyEcell — original
    // coordinate parses fine but the cell element lookup misses.
    const { dispatch, sc, ss } = setup();
    sc.coordToCr = (coord) => ({ coord, row: 1, col: 1 });
    sc.GetEditorCellElement = () => undefined;
    ss.editor.ecell = { coord: 'A1', row: 1, col: 1 };
    expect(() =>
      dispatch({ type: 'ecell', room: 'room1', user: 'u', ecell: 'B1', original: 'A1' }),
    ).not.toThrow();
  });

  it('ecell: cell already has peer class (no double-add)', () => {
    // Covers the `cell && !className.includes(peerClass)` false branch in
    // applyEcell — the existing className already carries the peer class.
    const { dispatch, sc, ss } = setup();
    const existing = { element: { className: ' peer-u defaultPeer' } };
    sc.GetEditorCellElement = () => existing;
    sc.coordToCr = (coord) => ({ coord, row: 2, col: 2 });
    ss.editor.ecell = { coord: 'A1', row: 1, col: 1 };
    dispatch({ type: 'ecell', room: 'room1', user: 'u', ecell: 'B2' });
    // unchanged
    expect(existing.element.className).toBe(' peer-u defaultPeer');
  });

  it('log: applies snapshot, schedules commands, calls addmsg', () => {
    const { host, dispatch, sc, ss } = setup();
    sc.hadSnapshot = false;
    const cmds: string[] = [];
    ss.context.sheetobj.ScheduleSheetCommands = (c) => cmds.push(c);
    const msgs: string[] = [];
    host.addmsg = (m) => msgs.push(m);
    dispatch({
      type: 'log',
      room: 'room1',
      log: ['set A1 value n 1', 'recalc'],
      chat: ['hi'],
      snapshot: 'xxxxxxxxabc',
    });
    expect(sc.hadSnapshot).toBe(true);
    expect(cmds[0]).toContain('set A1 value n 1');
    expect(cmds[0]?.trim().endsWith('recalc')).toBe(true);
    expect(msgs).toEqual(['hi']);
  });

  it('log: hadSnapshot=true short-circuits', () => {
    const { dispatch, sc, ss } = setup();
    sc.hadSnapshot = true;
    let scheduled = 0;
    ss.context.sheetobj.ScheduleSheetCommands = () => {
      scheduled++;
    };
    dispatch({
      type: 'log',
      room: 'room1',
      log: ['x'],
      chat: [],
      snapshot: 'y',
    });
    expect(scheduled).toBe(0);
  });

  it('log: empty log still schedules recalc', () => {
    const { dispatch, sc, ss } = setup();
    sc.hadSnapshot = false;
    ss.DecodeSpreadsheetSave = () => ({ sheet: { start: 0, end: 1 } });
    const cmds: string[] = [];
    ss.context.sheetobj.ScheduleSheetCommands = (c) => cmds.push(c);
    dispatch({
      type: 'log',
      room: 'room1',
      log: [],
      chat: [],
      snapshot: 'SAVE',
    });
    expect(cmds).toContain('recalc\n');
  });

  it('log with no snapshot skips parse but still schedules', () => {
    const { dispatch, sc, ss } = setup();
    sc.hadSnapshot = false;
    const cmds: string[] = [];
    ss.context.sheetobj.ScheduleSheetCommands = (c) => cmds.push(c);
    dispatch({
      type: 'log',
      room: 'room1',
      log: [],
      chat: [],
      snapshot: '',
    });
    expect(cmds).toContain('recalc\n');
  });

  it('log: formDataViewer route', () => {
    const { host, dispatch, ss } = setup();
    const viewer = {
      ...ss,
      _room: 'room1_formdata',
      loaded: false,
      sheet: { ...ss.sheet, ResetSheet: () => {} },
      context: { sheetobj: { ...ss.context.sheetobj } },
    } as unknown as NonNullable<SpreadsheetLike['formDataViewer']>;
    ss.formDataViewer = viewer;
    const cmds: string[] = [];
    viewer.context.sheetobj.ScheduleSheetCommands = (c: string) => {
      cmds.push(c);
    };
    host.SocialCalc.Callbacks.broadcast = () => {};
    dispatch({
      type: 'log',
      room: 'room1_formdata',
      log: [],
      chat: [],
      snapshot: 'xSAVExx',
    });
    expect(cmds[0]).toBe('recalc\n');
    expect(viewer.loaded).toBe(true);
  });

  it('log: formDataViewer with empty snapshot skips decoding', () => {
    // Covers applyFormDataLog `msg.snapshot` falsy branch — no DecodeSpreadsheetSave call.
    const { host, dispatch, ss } = setup();
    let decoded = 0;
    const viewer = {
      ...ss,
      _room: 'room1_formdata',
      loaded: false,
      sheet: { ...ss.sheet, ResetSheet: () => {} },
      context: { sheetobj: { ...ss.context.sheetobj } },
    } as unknown as NonNullable<SpreadsheetLike['formDataViewer']>;
    ss.formDataViewer = viewer;
    ss.DecodeSpreadsheetSave = () => {
      decoded++;
      return undefined;
    };
    host.SocialCalc.Callbacks.broadcast = () => {};
    dispatch({
      type: 'log',
      room: 'room1_formdata',
      log: [],
      chat: [],
      snapshot: '',
    });
    expect(decoded).toBe(0);
    expect(viewer.loaded).toBe(true);
  });

  it('log: formDataViewer with parts but no .sheet key skips ParseSheetSave', () => {
    // Covers applyFormDataLog `parts.sheet`-false branch — the
    // spreadsheet decoder returns an object without a .sheet key (rare but
    // observed when snapshot has only an edit section).
    const { host, dispatch, ss } = setup();
    const viewer = {
      ...ss,
      _room: 'room1_formdata',
      loaded: false,
      sheet: { ...ss.sheet, ResetSheet: () => {} },
      context: { sheetobj: { ...ss.context.sheetobj } },
      ParseSheetSave: () => {
        parsed++;
      },
      DecodeSpreadsheetSave: () => ({ edit: { start: 0, end: 3 } }),
    } as unknown as NonNullable<SpreadsheetLike['formDataViewer']>;
    ss.formDataViewer = viewer;
    // IMPORTANT: the `ss` host also needs the same override so applyFormDataLog
    // sees `parts` without a sheet key.
    ss.DecodeSpreadsheetSave = () => ({ edit: { start: 0, end: 3 } });
    let parsed = 0;
    const cmds: string[] = [];
    viewer.context.sheetobj.ScheduleSheetCommands = (c: string) => {
      cmds.push(c);
    };
    host.SocialCalc.Callbacks.broadcast = () => {};
    dispatch({
      type: 'log',
      room: 'room1_formdata',
      log: [],
      chat: [],
      snapshot: 'EDITonly',
    });
    // No ParseSheetSave and no recalc schedule because parts.sheet is absent.
    expect(parsed).toBe(0);
    expect(cmds).toHaveLength(0);
    // But the viewer still flips loaded + ResetSheet runs.
    expect(viewer.loaded).toBe(true);
  });

  it('log: applies edit section even when sheet section is absent', () => {
    // Covers applyLog `parts.sheet`-false + `parts.edit`-true branch. Also
    // asserts that the default LoadEditorSettings is used when present.
    const { host, dispatch, sc, ss } = setup();
    sc.hadSnapshot = false;
    let loaderCalls = 0;
    sc.LoadEditorSettings = () => {
      loaderCalls++;
    };
    ss.DecodeSpreadsheetSave = () => ({ edit: { start: 2, end: 6 } });
    let resetCount = 0;
    ss.sheet.ResetSheet = () => {
      resetCount++;
    };
    const cmds: string[] = [];
    ss.context.sheetobj.ScheduleSheetCommands = (c) => cmds.push(c);
    host.addmsg = () => {};
    dispatch({
      type: 'log',
      room: 'room1',
      log: [],
      chat: [],
      snapshot: 'EDITsection',
    });
    expect(loaderCalls).toBe(1);
    expect(resetCount).toBe(0);
    expect(cmds).toContain('recalc\n');
  });

  it('log: parts.edit with no SocialCalc.LoadEditorSettings falls back to noop arrow', () => {
    // Covers the fallback `(() => {})` arrow on the `??` operator in
    // `applyLog` when `SocialCalc.LoadEditorSettings` is undefined.
    const { host, dispatch, sc, ss } = setup();
    sc.hadSnapshot = false;
    delete sc.LoadEditorSettings;
    ss.DecodeSpreadsheetSave = () => ({ edit: { start: 0, end: 3 } });
    const cmds: string[] = [];
    ss.context.sheetobj.ScheduleSheetCommands = (c) => cmds.push(c);
    host.addmsg = () => {};
    dispatch({
      type: 'log',
      room: 'room1',
      log: [],
      chat: [],
      snapshot: 'EDITonly',
    });
    // Fallback arrow is a no-op; schedule still fires.
    expect(cmds).toContain('recalc\n');
  });

  it('snapshot: applies when a sheet section is decoded', () => {
    const { dispatch, sc, ss } = setup();
    let resetCount = 0;
    ss.sheet.ResetSheet = () => {
      resetCount++;
    };
    dispatch({ type: 'snapshot', snapshot: 'abc12345678' });
    expect(resetCount).toBe(1);
    expect(sc.hadSnapshot).toBe(true);
  });

  it('snapshot: no decode parts → no reset', () => {
    const { dispatch, ss } = setup();
    ss.DecodeSpreadsheetSave = () => undefined;
    let reset = 0;
    ss.sheet.ResetSheet = () => {
      reset++;
    };
    dispatch({ type: 'snapshot', snapshot: '' });
    expect(reset).toBe(0);
  });

  it('recalc: loads a sheet, updates cache, leaves recalculating to the loader', () => {
    const { dispatch, sc, ss } = setup();
    sc.RecalcInfo.LoadSheetCache = {};
    const copy = makeSheet();
    const add = vi.fn(() => copy);
    sc.Formula = { AddSheetToCache: add };
    const replied = vi.fn();
    sc.RecalcInfo.LoadSheetReply = replied;
    const cmds: string[] = [];
    ss.context.sheetobj.ScheduleSheetCommands = (c) => cmds.push(c);
    dispatch({ type: 'recalc', room: 'other', log: [], snapshot: '12345678abc' });
    expect(add.mock.calls).toEqual([['other', '12345']]);
    expect(sc.RecalcInfo.LoadSheetCache?.other).toBe('12345678abc');
    expect(replied.mock.calls).toEqual([['other', copy, ss.context.sheetobj]]);
    expect(cmds).toEqual([]);
    // Force path: clears sheet cache, and still schedules its own recalc,
    // which does not depend on what earlier replies used up.
    sc.Formula = { SheetCache: { sheets: { other: {} } } };
    dispatch({ type: 'recalc', room: 'other', log: [], snapshot: '54321678abc', force: true });
    expect(sc.Formula.SheetCache?.sheets?.other).toBeUndefined();
    expect(cmds).toEqual(['recalc\n']);
  });

  it("accepts a bare committed sibling without scheduling its formulas again", () => {
    const { dispatch, sc, ss } = setup();
    sc.RecalcInfo.LoadSheetCache = {};
    const add = vi.fn(() => makeSheet());
    sc.Formula = { AddSheetToCache: add };
    const replied = vi.fn();
    sc.RecalcInfo.LoadSheetReply = replied;
    const snapshot = "version:1.5\ncell:A1:v:42\n";
    dispatch({ type: "recalc", room: "other", snapshot, log: [], savedCopy: true });
    expect(add).toHaveBeenCalledWith("other", snapshot);
    expect(replied).toHaveBeenCalledWith("other", undefined, ss.context.sheetobj);
    dispatch({ type: "recalc", room: "other", snapshot: "", log: [], savedCopy: true });
    expect(add).toHaveBeenLastCalledWith("other", "");
  });

  it("replaces a cached sibling within the record limit without counting the prior copy", () => {
    const { dispatch, sc } = setup();
    const add = vi.fn(() => makeSheet());
    sc.Formula = { AddSheetToCache: add };
    const copy = { type: "recalc", room: "r", log: [], snapshot: "a", savedCopy: true } as const;
    dispatch(copy);
    sc.RecalcInfo.LoadSheetCache = { r: "a", other: "\n".repeat(99999) };
    dispatch(copy);
    expect(add).toHaveBeenCalledTimes(2);
    dispatch({ ...copy, snapshot: "a\nb" });
    expect(add).toHaveBeenCalledTimes(2);
  });
  it('recalc: force without Formula.SheetCache', () => {
    const { dispatch, sc } = setup();
    delete sc.Formula;
    expect(() =>
      dispatch({ type: 'recalc', room: 'x', log: [], snapshot: '12345678abc', force: true }),
    ).not.toThrow();
  });

  it('recalc: no snapshot sheet section → load empty', () => {
    const { dispatch, sc, ss } = setup();
    ss.DecodeSpreadsheetSave = () => undefined;
    const add = vi.fn(() => null);
    sc.Formula = { AddSheetToCache: add };
    const replied = vi.fn();
    sc.RecalcInfo.LoadSheetReply = replied;
    dispatch({ type: 'recalc', room: 'r', log: [], snapshot: '' });
    expect(add.mock.calls).toEqual([['r', '']]);
    expect(replied.mock.calls).toEqual([['r']]);
  });

  it('recalc: cached sheetdata → no schedule', () => {
    const { dispatch, sc, ss } = setup();
    const cache: Record<string, string> = { r: 'SAVE_' };
    sc.RecalcInfo.LoadSheetCache = cache;
    ss.DecodeSpreadsheetSave = () => ({ sheet: { start: 0, end: 5 } });
    const replied = vi.fn();
    sc.RecalcInfo.LoadSheetReply = replied;
    dispatch({ type: 'recalc', room: 'r', log: [], snapshot: 'SAVE_' });
    expect(replied.mock.calls).toEqual([['r', undefined, undefined]]);
  });

  it('recalc: keeps at most MAX_CROSS_SHEET_TOTAL_CHARS of sibling sheet text', () => {
    const { dispatch, sc, ss } = setup();
    const half = 'x'.repeat(MAX_CROSS_SHEET_TOTAL_CHARS / 2);
    const cache: Record<string, string> = { a: half, b: 'stale' };
    sc.RecalcInfo.LoadSheetCache = cache;
    ss.DecodeSpreadsheetSave = (save) => ({ sheet: { start: 0, end: save.length } });
    const add = vi.fn(() => null);
    sc.Formula = { AddSheetToCache: add };
    const replied = vi.fn();
    sc.RecalcInfo.LoadSheetReply = replied;

    // `b`'s own stale entry is replaced, not counted: a + b lands exactly on the cap.
    dispatch({ type: 'recalc', room: 'b', log: [], snapshot: half });
    expect(add.mock.calls).toEqual([['b', half]]);
    expect(cache.b).toBe(half);

    // One more character than fits: the reply is ignored, nothing is parsed or
    // rescheduled, and the copies already kept stay as they are.
    dispatch({ type: 'recalc', room: 'c', log: [], snapshot: 'y' });
    dispatch({ type: 'recalc', room: 'b', log: [], snapshot: `${half}y` });
    expect(add).toHaveBeenCalledTimes(1);
    expect(cache).toEqual({ a: half, b: half });
    expect(replied.mock.calls).toEqual([['b', null, ss.context.sheetobj], ['c'], ['b']]);
  });

  it('execute: schedules + triggers graph tab redraw', () => {
    const { host, dispatch, ss } = setup();
    host.DoGraph = vi.fn();
    host.setTimeout = (fn) => {
      fn();
      return 1;
    };
    ss.currentTab = 3 as unknown as string;
    ss.tabnums = { graph: 3 };
    let scheduled = 0;
    ss.context.sheetobj.ScheduleSheetCommands = () => {
      scheduled++;
    };
    dispatch({
      type: 'execute',
      room: 'room1',
      user: 'u2',
      cmdstr: 'set B2 value n 2',
    });
    expect(scheduled).toBe(1);
    expect(host.DoGraph).toHaveBeenCalled();
  });

  it('execute: no DoGraph when not on graph tab', () => {
    const { host, dispatch, ss } = setup();
    host.DoGraph = vi.fn();
    ss.currentTab = 'sheet';
    dispatch({
      type: 'execute',
      room: 'room1',
      user: 'u2',
      cmdstr: 'set A1',
    });
    expect(host.DoGraph).not.toHaveBeenCalled();
  });

  it('stopHuddle is handled without throw', () => {
    const { dispatch } = setup();
    expect(() => dispatch({ type: 'stopHuddle', room: 'room1' })).not.toThrow();
  });

  it('ignore and my.ecell messages are silent no-ops', () => {
    const { dispatch, sc, ss } = setup();
    let resetCount = 0;
    ss.sheet.ResetSheet = () => {
      resetCount++;
    };
    dispatch({ type: 'ignore' });
    // my.ecell needs a distinct room so the self-echo filter doesn't kick in.
    dispatch({ type: 'my.ecell', room: 'room1', user: 'someone-else', ecell: 'A1' });
    expect(resetCount).toBe(0);
    void sc;
  });

  /**
   * `ask.ecell` — peer asks "where are you?". Legacy `player.ls:128-132`:
   * reply with `ecell` broadcast targeted at the asker, carrying our
   * current cursor. App mode opts out. Missing cursor → don't reply.
   */
  describe('ask.ecell reply', () => {
    it('replies with ecell broadcast when cursor is set', () => {
      const { dispatch, sc, ss } = setup();
      ss.editor.ecell.coord = 'B3';
      const broadcasts: Array<{ type: string; payload?: unknown }> = [];
      sc.Callbacks.broadcast = (type, payload) => broadcasts.push({ type, ...(payload !== undefined ? { payload } : {}) });
      dispatch({ type: 'ask.ecell', room: 'room1', user: 'peer' });
      expect(broadcasts).toEqual([
        {
          type: 'ecell',
          payload: { ecell: 'B3', to: 'peer' },
        },
      ]);
    });

    it('opts out when in app mode', () => {
      const { dispatch, sc, ss } = setup();
      sc._app = true;
      ss.editor.ecell.coord = 'B3';
      let called = 0;
      sc.Callbacks.broadcast = () => {
        called++;
      };
      dispatch({ type: 'ask.ecell', room: 'room1', user: 'peer' });
      expect(called).toBe(0);
    });

    it('does not reply when cursor coord is empty', () => {
      const { dispatch, sc, ss } = setup();
      ss.editor.ecell.coord = '';
      let called = 0;
      sc.Callbacks.broadcast = () => {
        called++;
      };
      dispatch({ type: 'ask.ecell', room: 'room1', user: 'peer' });
      expect(called).toBe(0);
    });

    it('omits `to` when the asker user is undefined', () => {
      const { dispatch, sc, ss } = setup();
      ss.editor.ecell.coord = 'C4';
      const broadcasts: Array<{ type: string; payload?: unknown }> = [];
      sc.Callbacks.broadcast = (type, payload) => broadcasts.push({ type, ...(payload !== undefined ? { payload } : {}) });
      // Legacy server's catch-all preserves `user` from the frame; still,
      // defensively don't stamp `to: undefined`.
      dispatch({ type: 'ask.ecell', room: 'room1' } as unknown as Parameters<typeof dispatch>[0]);
      expect(broadcasts[0]?.payload).toEqual({ ecell: 'C4' });
    });
  });
});

it.each([['', ''], ['?view=1', '?auth=1&view=1'], ['?app=1', '?auth=1&app=1']])('preserves served path for a literal percent in %s', (search, mode) => {
  const pushState = vi.fn();
  const host = makeHost({location:{search, hash:'#tab', pathname:'/notes'}, history:{pushState}});
  host.SocialCalc._room = '50%';
  const handle = runMain({ host, randomUsername: () => 'user-x', wsFactory: createMockFactory().factory });
  expect(pushState).toHaveBeenCalledWith({}, '', `./notes${mode}#tab`);
  handle?.stop();
});
