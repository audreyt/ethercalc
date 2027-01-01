import { describe, expect, it, vi } from 'vite-plus/test';

import {
  buildLegacyExportUrl,
  deriveExportFilename,
  initializeSpreadsheet,
  installLegacyExportBindings,
  installSocialCalcLogoLink,
  isExportType,
  openLegacyExportDialog,
  type BootHost,
  type DialogHostElement,
} from '../src/boot.ts';
import { createSocialCalcFactory } from '../../socialcalc-headless/src/socialcalc.bundled.ts';
import { makeSocialCalc, makeSpreadsheet } from './mock-socialcalc.ts';
import { MockWebSocket } from './mock-ws.ts';

interface FakeDialogElement extends DialogHostElement {
  style: Record<string, string>;
  dataset: Record<string, string>;
  replaceChildren: () => void;
  readonly tag: string;
  readonly children: DialogHostElement[];
  readonly listeners: Record<string, Array<() => void>>;
  parent: FakeDialogElement | undefined;
}

function makeFakeDialogElement(tag: string): FakeDialogElement {
  const children: DialogHostElement[] = [];
  const listeners: Record<string, Array<() => void>> = {};
  const element: FakeDialogElement = {
    style: {}, dataset: {}, replaceChildren: vi.fn(),
    tag,
    children,
    listeners,
    parent: undefined,
    id: '',
    slot: '',
    textContent: '',
    dismissible: false,
    setAttribute: vi.fn(),
    appendChild: vi.fn((child: DialogHostElement) => {
      children.push(child);
      const fakeChild = child as FakeDialogElement;
      fakeChild.parent = element;
      // Mirrors `ActionElementBase.connectedCallback()` (real
      // `m3e-dialog-action`'s base class): a nested action element
      // registers ITS OWN click listener on its *parent* element, not
      // itself, and closes the nearest `m3e-dialog` ancestor. No
      // `stopPropagation()` in the real implementation either, so a
      // sibling listener boot.ts attaches directly to that same parent
      // (e.g. the export side effect) also fires.
      if (fakeChild.tag === 'm3e-dialog-action') {
        element.addEventListener('click', () => {
          let ancestor: FakeDialogElement | undefined = element;
          while (ancestor && ancestor.tag !== 'm3e-dialog') ancestor = ancestor.parent;
          ancestor?.hide();
        });
      }
    }),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      (listeners[type] ??= []).push(listener);
    }),
    show: vi.fn(),
    // Faithful to the real `m3e-dialog`: `hide()` dispatches `closed`
    // synchronously (verified against `M3eDialogElement`'s source
    // during the passkey UI rewrite).
    hide: vi.fn(() => {
      for (const listener of listeners.closed ?? []) listener();
    }),
    remove: vi.fn(),
  };
  return element;
}

/** Fake `document` for `openLegacyExportDialog`'s M3E dialog seam. */
function makeFakeDialogDocument(): {
  readonly createElement: (tag: string) => DialogHostElement;
  readonly body: { readonly appendChild: (el: DialogHostElement) => void };
  readonly created: FakeDialogElement[];
} {
  const created: FakeDialogElement[] = [];
  return {
    createElement: (tag: string) => {
      const element = makeFakeDialogElement(tag);
      created.push(element);
      return element;
    },
    body: { appendChild: vi.fn() },
    created,
  };
}

function makeHost(overrides: Partial<BootHost> = {}): BootHost {
  const SocialCalc = overrides.SocialCalc ?? makeSocialCalc();
  const host: BootHost = {
    SocialCalc,
    location: overrides.location ?? { search: '', hash: '', pathname: '/room1' },
    history: overrides.history ?? { pushState: () => {} },
    setTimeout: overrides.setTimeout ?? ((fn: () => void) => {
      fn();
      return 1;
    }),
    __ETHERCALC_BASE__: overrides.__ETHERCALC_BASE__ ?? 'http://h/',
  };
  if (overrides.spreadsheet) host.spreadsheet = overrides.spreadsheet;
  if (overrides.DoGraph) host.DoGraph = overrides.DoGraph;
  if (overrides.addmsg) host.addmsg = overrides.addmsg;
  if (overrides.EtherCalc) host.EtherCalc = overrides.EtherCalc;
  if (overrides.Drupal) host.Drupal = overrides.Drupal;
  if (overrides.document) host.document = overrides.document;
  if (overrides.open) host.__exportOpen = overrides.open;
  return host;
}

describe('initializeSpreadsheet', () => {
  it('constructs a control, initializes tableeditor, and requests the room log', () => {
    const host = makeHost();
    const ss = makeSpreadsheet();
    const broadcast = vi.fn();
    const initControl = vi.fn();
    const initViewer = vi.fn();
    const exec = vi.fn();
    ss.InitializeSpreadsheetControl = initControl;
    ss.InitializeSpreadsheetViewer = initViewer;
    ss.ExecuteCommand = exec;
    host.SocialCalc._room = 'room1';
    host.SocialCalc.Callbacks.broadcast = broadcast;
    host.SocialCalc.Cell = function Cell(this: { coord?: string; displaystring?: string }, coord: string) {
      this.coord = coord;
    } as unknown as NonNullable<typeof host.SocialCalc.Cell>;
    host.SocialCalc.SpreadsheetControl = function SpreadsheetControl() {
      return ss;
    } as unknown as NonNullable<typeof host.SocialCalc.SpreadsheetControl>;

    initializeSpreadsheet(host);

    expect(host.spreadsheet).toBe(ss);
    expect(initViewer).toHaveBeenCalledWith('tableeditor', 0, 0, 0);
    expect(initControl).toHaveBeenCalledWith('tableeditor', 0, 0, 0);
    expect(broadcast).toHaveBeenCalledWith('ask.log');
    expect(exec).toHaveBeenCalledWith('redisplay', '');
    expect(exec).toHaveBeenCalledWith('set sheet defaulttextvalueformat text-wiki');
    expect((ss.sheet.cells['A1'] as { displaystring?: string } | undefined)?.displaystring).toBe(
      '<div class="loader"></div>',
    );
  });

  it('uses SpreadsheetViewer in app/view mode', () => {
    const host = makeHost();
    const viewer = makeSpreadsheet();
    host.SocialCalc._room = 'room1';
    host.SocialCalc._app = true;
    host.SocialCalc.Callbacks.broadcast = vi.fn();
    host.SocialCalc.SpreadsheetViewer = function SpreadsheetViewer() {
      return viewer;
    } as unknown as NonNullable<typeof host.SocialCalc.SpreadsheetViewer>;

    initializeSpreadsheet(host);

    expect(host.spreadsheet).toBe(viewer);
  });

  it('reuses CurrentSpreadsheetControlObject when one already exists', () => {
    const host = makeHost();
    const existing = makeSpreadsheet();
    host.SocialCalc.Callbacks.broadcast = vi.fn();
    host.SocialCalc.CurrentSpreadsheetControlObject = existing;
    host.SocialCalc.SpreadsheetControl = vi.fn(() => {
      throw new Error('should not construct');
    }) as unknown as NonNullable<typeof host.SocialCalc.SpreadsheetControl>;

    initializeSpreadsheet(host);

    expect(host.spreadsheet).toBe(existing);
  });

  it('wires doresize to the active spreadsheet', () => {
    const host = makeHost();
    const ss = makeSpreadsheet();
    const resize = vi.fn();
    ss.DoOnResize = resize;
    host.SocialCalc.Callbacks.broadcast = vi.fn();
    host.SocialCalc.CurrentSpreadsheetControlObject = ss;

    initializeSpreadsheet(host);
    host.doresize?.();

    expect(resize).toHaveBeenCalled();
  });

  it('requests formdata then main-room log when a formDataViewer is present', () => {
    const host = makeHost();
    const ss = makeSpreadsheet();
    const formDataViewer = makeSpreadsheet() as NonNullable<typeof ss.formDataViewer>;
    const broadcast = vi.fn();
    ss.formDataViewer = formDataViewer;
    host.SocialCalc._room = 'room1';
    host.SocialCalc.Callbacks.broadcast = broadcast;
    host.SocialCalc.CurrentSpreadsheetControlObject = ss;

    initializeSpreadsheet(host);

    expect(formDataViewer._room).toBe('room1_formdata');
    expect(formDataViewer.sheet._room).toBe('room1_formdata');
    expect(broadcast.mock.calls).toEqual([
      ['ask.log', { room: 'room1_formdata' }],
      ['ask.log'],
    ]);
  });

  it('returns quietly when no spreadsheet constructor is available', () => {
    const host = makeHost();
    host.SocialCalc.Callbacks.broadcast = vi.fn();

    expect(() => initializeSpreadsheet(host)).not.toThrow();
    expect(host.spreadsheet).toBeUndefined();
  });
});

describe('deriveExportFilename', () => {
  it('reads a quoted filename up to its closing quote', () => {
    expect(deriveExportFilename('./room1.csv', 'attachment; filename="room1.csv"')).toBe(
      'room1.csv',
    );
    // `;` is legal in a room name and inside a quoted-string; stopping there
    // would save the CSV of room `a.hta;b` as `a.hta`.
    expect(deriveExportFilename('./a.hta;b.csv', 'attachment; filename="a.hta;b.csv"')).toBe(
      'a.hta;b.csv',
    );
    expect(
      deriveExportFilename('./a.xlsx', 'attachment; filename="a;filename=b.hta;.xlsx"'),
    ).toBe('a;filename=b.hta;.xlsx');
  });

  it('ends an unquoted filename at the next parameter', () => {
    expect(deriveExportFilename('./x.csv', 'attachment; filename=room1.csv; size=3')).toBe(
      'room1.csv',
    );
  });

  it('falls back to the last path segment of the URL', () => {
    expect(deriveExportFilename('../sheet1.html', null)).toBe('sheet1.html');
    expect(deriveExportFilename('./sheet1.csv?x=/y', 'attachment')).toBe('sheet1.csv');
    expect(deriveExportFilename('./sheet1.csv', 'attachment; filename=""')).toBe('sheet1.csv');
    expect(deriveExportFilename('./sheet1.csv', 'attachment; filename="sheet1')).toBe(
      'sheet1.csv',
    );
  });
});

describe('legacy export bindings', () => {
  it('builds the legacy export URLs under the app directory', () => {
    expect(
      buildLegacyExportUrl('xlsx', 'room1', {
        isMultiple: false,
        base: 'http://h/sheets/',
      }),
    ).toBe('http://h/sheets/room1.xlsx');

    expect(
      buildLegacyExportUrl('ods', 'room1.2', {
        isMultiple: true,
        base: 'http://127.0.0.1:3210/',
      }),
    ).toBe('http://127.0.0.1:3210/=room1.ods');

    // #232 — viewer mode must not build multi-sheet export URLs for single rooms.
    expect(
      buildLegacyExportUrl('xlsx', 'sheet1', {
        isMultiple: false,
        base: 'http://h/',
      }),
    ).toBe('http://h/sheet1.xlsx');
  });

  it('accepts only the media type of the chosen format', () => {
    expect(isExportType('csv', 'text/csv; charset=utf-8')).toBe(true);
    expect(isExportType('html', 'text/html; charset=utf-8')).toBe(true);
    expect(
      isExportType('xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    ).toBe(true);
    expect(isExportType('ods', 'application/vnd.oasis.opendocument.spreadsheet')).toBe(true);
    // What the raw-save route and the JSON exports answer with.
    expect(isExportType('html', 'text/plain; charset=utf-8')).toBe(false);
    expect(isExportType('csv', 'application/json; charset=utf-8')).toBe(false);
    expect(isExportType('csv', null)).toBe(false);
  });

  it('binds the top-left export cell and opens the legacy dialog', () => {
    const listeners: Record<string, Array<(event: { target?: EventTarget | null }) => void>> = {};
    const cell = { setAttribute: vi.fn() };
    const target = {
      closest: vi.fn(() => cell),
    } as unknown as EventTarget;
    const open = vi.fn();
    const fakeDocument = makeFakeDialogDocument();
    const host = makeHost({
      document: {
        addEventListener: (type, listener) => {
          (listeners[type] ??= []).push(listener);
        },
        createElement: fakeDocument.createElement,
        body: fakeDocument.body,
      },
      open,
    });
    host.SocialCalc._room = 'room1';
    host.SocialCalc.Constants.s_loc_export = 'Export';
    host.SocialCalc.Constants.s_loc_export_format = 'Please choose an export format.';
    host.SocialCalc.Constants.s_loc_cancel = 'Cancel';

    installLegacyExportBindings(host);
    installLegacyExportBindings(host);

    listeners.mouseover?.[0]?.({ target });
    expect(cell.setAttribute).toHaveBeenCalledWith('title', 'Export');

    listeners.click?.[0]?.({ target });

    const dialog = fakeDocument.created.find((el) => el.tag === 'm3e-dialog');
    expect(dialog?.show).toHaveBeenCalledTimes(1);
    expect(dialog?.dismissible).toBe(true);
    expect(host.SocialCalc.Keyboard?.passThru).toBe(true);

    const buttons = fakeDocument.created.filter((el) => el.tag === 'm3e-button');
    expect(buttons.map((button) => button.children[0]?.textContent)).toEqual([
      'Excel',
      'CSV',
      'HTML',
      'ODS',
      'Cancel',
    ]);

    const csvButton = buttons.find((button) => button.children[0]?.textContent === 'CSV');
    for (const listener of csvButton?.listeners.click ?? []) listener();
    expect(open).toHaveBeenCalledWith('http://h/room1.csv', 'csv');
    // Clicking a format button's nested `m3e-dialog-action` calls
    // `dialog.hide()` (see the fake element's `appendChild`, mirroring
    // `ActionElementBase`), which — faithful to the real `m3e-dialog` —
    // dispatches `closed` synchronously, which is what resets
    // `Keyboard.passThru` (see the `closed` listener in
    // `openLegacyExportDialog`).
    expect(host.SocialCalc.Keyboard?.passThru).toBe(false);
    expect(dialog?.remove).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['embedded', '/embedded', ['./embedded.xlsx', './embedded.csv', './embedded.html', './embedded.ods']],
    ['abc', '/abc/edit', ['../abc.xlsx', '../abc.csv', '../abc.html', '../abc.ods']],
    ['abc.1', '/abc.1/edit', ['../=abc.xlsx', '../abc.1.csv', '../abc.1.html', '../=abc.ods']],
    ['shared.1', '/shared.1', ['./=shared.xlsx', './shared.1.csv', './shared.1.html', './=shared.ods']],
  ])('exports %s by its own name and path, regardless of the framing workbook', (room, pathname, expected) => {
    const fakeDocument = makeFakeDialogDocument();
    const open = vi.fn();
    const host = makeHost({
      document: {
        addEventListener: vi.fn(),
        createElement: fakeDocument.createElement,
        body: fakeDocument.body,
      },
      location: { search: '', hash: '', pathname },
      __ETHERCALC_BASE__: 'http://h/',
      open,
    });
    Object.assign(host, {
      parent: { location: { href: 'http://h/=shared', pathname: '/=shared' } },
      __MULTI__: { rows: [{ link: '/shared.1', title: 'Sheet1', row: 2 }] },
    });
    host.SocialCalc._room = room;

    openLegacyExportDialog(host);
    const buttons = fakeDocument.created.filter((el) => el.tag === 'm3e-button');
    for (const button of buttons.slice(0, 4)) {
      for (const listener of button.listeners.click ?? []) listener();
    }
    expect(open.mock.calls.map(([url]) => url)).toEqual(expected.map(path => new URL(path, `http://h${pathname}`).href));
  });

  it('resets Keyboard.passThru on Cancel without downloading anything', () => {
    const listeners: Record<string, Array<(event: { target?: EventTarget | null }) => void>> = {};
    const cell = { setAttribute: vi.fn() };
    const target = { closest: vi.fn(() => cell) } as unknown as EventTarget;
    const open = vi.fn();
    const fakeDocument = makeFakeDialogDocument();
    const host = makeHost({
      document: {
        addEventListener: (type, listener) => {
          (listeners[type] ??= []).push(listener);
        },
        createElement: fakeDocument.createElement,
        body: fakeDocument.body,
      },
      open,
    });
    host.SocialCalc._room = 'room1';

    installLegacyExportBindings(host);
    listeners.click?.[0]?.({ target });
    expect(host.SocialCalc.Keyboard?.passThru).toBe(true);

    const cancelButton = fakeDocument.created.find(
      (el) => el.tag === 'm3e-button' && el.children[0]?.textContent === 'Cancel',
    );
    for (const listener of cancelButton?.listeners.click ?? []) listener();
    expect(open).not.toHaveBeenCalled();
    expect(host.SocialCalc.Keyboard?.passThru).toBe(false);
  });

  it('does not treat empty __MULTI__.rows as multi-sheet (#232)', () => {
    const open = vi.fn();
    const fakeDocument = makeFakeDialogDocument();
    const cell = { setAttribute: vi.fn() };
    const listeners: Record<string, Array<(event: { target?: EventTarget | null }) => void>> = {};
    const target = {
      closest: vi.fn(() => cell),
    } as unknown as EventTarget;
    const host = makeHost({
      open,
      document: {
        addEventListener: (type, listener) => {
          (listeners[type] ??= []).push(listener);
        },
        createElement: fakeDocument.createElement,
        body: fakeDocument.body,
      },
      location: { search: '', hash: '', pathname: '/sheet1/view' },
      __ETHERCALC_BASE__: 'http://h/',
    });
    (host as BootHost & { __MULTI__?: { rows: unknown[] } }).__MULTI__ = { rows: [] };
    host.SocialCalc._room = 'sheet1';
    host.SocialCalc.Constants.s_loc_export_format = 'fmt';
    host.SocialCalc.Constants.s_loc_cancel = 'Cancel';

    installLegacyExportBindings(host);
    listeners.click?.[0]?.({ target });

    const excelButton = fakeDocument.created.find(
      (el) => el.tag === 'm3e-button' && el.children[0]?.textContent === 'Excel',
    );
    for (const listener of excelButton?.listeners.click ?? []) listener();
    expect(open).toHaveBeenCalledWith('http://h/sheet1.xlsx', 'xlsx');
  });
});

describe('installSocialCalcLogoLink', () => {
  it('opens the socialcalc repo when a td[id$="_logo"] cell is clicked', () => {
    const listeners: Record<string, Array<(event: { target?: EventTarget | null }) => void>> = {};
    const logoCell = { id: 'te_logo' };
    const target = {
      closest: vi.fn((selector: string) =>
        selector === 'td[id$="_logo"]' ? logoCell : null,
      ),
    } as unknown as EventTarget;
    const logoOpen = vi.fn();
    const host = makeHost({
      document: {
        addEventListener: (type, listener) => {
          (listeners[type] ??= []).push(listener);
        },
      },
    });
    host.__logoOpen = logoOpen;

    installSocialCalcLogoLink(host);
    installSocialCalcLogoLink(host); // idempotent

    listeners.click?.[0]?.({ target });

    expect(logoOpen).toHaveBeenCalledTimes(1);
    expect(logoOpen).toHaveBeenCalledWith(
      'https://github.com/audreyt/socialcalc/blob/main/LEGAL.txt',
    );
  });

  it('ignores clicks that do not hit the logo cell', () => {
    const listeners: Record<string, Array<(event: { target?: EventTarget | null }) => void>> = {};
    const logoOpen = vi.fn();
    const host = makeHost({
      document: {
        addEventListener: (type, listener) => {
          (listeners[type] ??= []).push(listener);
        },
      },
    });
    host.__logoOpen = logoOpen;

    installSocialCalcLogoLink(host);

    // null target
    listeners.click?.[0]?.({ target: null });
    // non-object target
    listeners.click?.[0]?.({ target: 'string' as unknown as EventTarget });
    // object without closest()
    listeners.click?.[0]?.({ target: {} as EventTarget });
    // closest() returns null (no logo ancestor)
    listeners.click?.[0]?.({
      target: {
        closest: () => null,
      } as unknown as EventTarget,
    });

    expect(logoOpen).not.toHaveBeenCalled();
  });

  it('is a no-op when neither host.document nor a global document exists', () => {
    const host = makeHost();
    // Node test env has no `document` global, and we don't pass one here —
    // so the handler never attaches and the flag stays false.
    installSocialCalcLogoLink(host);
    expect(host.__ETHERCALC_LOGO_BOUND__).toBeUndefined();
  });
});

describe('page boot', () => {
  it('bounds formula evaluation before it connects to the room', async () => {
    const SocialCalc = createSocialCalcFactory() as unknown as BootHost['SocialCalc'] & {
      Sheet: new () => unknown;
      Formula: {
        FunctionList: Record<string, [unknown]>;
        ParseFormulaIntoTokens: (formula: string) => unknown;
        evaluate_parsed_formula: (
          parsed: unknown,
          sheet: unknown,
          allowRange: boolean,
        ) => { value: unknown; type: string };
      };
    };
    const formula = SocialCalc.Formula;
    const upstreamSubstitute = formula.FunctionList['SUBSTITUTE']![0];
    vi.stubGlobal('document', { readyState: 'complete', baseURI: 'http://h/' });
    vi.stubGlobal('window', {
      SocialCalc,
      location: { search: '', hash: '', pathname: '/' },
    });
    vi.resetModules();
    try {
      await import('../src/boot.ts');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(SocialCalc.isConnected).toBe(true);

    expect(formula.FunctionList['SUBSTITUTE']![0]).not.toBe(upstreamSubstitute);
    expect(
      formula.evaluate_parsed_formula(
        formula.ParseFormulaIntoTokens('SUBSTITUTE("x","","")'),
        new SocialCalc.Sheet(),
        false,
      ),
    ).toMatchObject({ type: 't', value: 'x' });
  });

  // Columns: parent's address, address the page is served at, room, address
  // after the boot-time push, expected Excel/ODS path, expected CSV/HTML path.
  it.each([
    ['/=abc', '/abc.1?auth=t', 'abc.1', '/abc.1/edit', '/=abc', '/abc.1'],
    ['/=abc', '/abc.1?auth=0&view=1', 'abc.1', '/abc.1/view', '/=abc', '/abc.1'],
    ['/%3Dabc', '/abc.1?auth=t', 'abc.1', '/abc.1/edit', '/=abc', '/abc.1'],
    ['/xyz/appeditor', '/xyz?auth=t', 'xyz', '/xyz/edit', '/xyz', '/xyz'],
    ['/calc/=wb/edit', '/calc/wb.1?auth=t', 'wb.1', '/calc/wb.1/edit', '/calc/=wb', '/calc/wb.1'],
    ['/calc/portal', '/calc/edit', 'edit', '/calc/edit', '/calc/edit', '/calc/edit'],
    ['/calc/view/view', '/calc/view?view=1', 'view', '/calc/view/view', '/calc/view', '/calc/view'],
  ])('exports the room on screen: parent at %s, page served at %s', async (parent, served, room, pushed, book, sheet) => {
    const fakeDocument = makeFakeDialogDocument();
    const clicks: Array<(event: { target: unknown }) => void> = [];
    const location = new URL(served, 'http://h');
    const open = vi.fn();
    const SocialCalc = makeSocialCalc();
    SocialCalc._room = room;
    SocialCalc.CurrentSpreadsheetControlObject = makeSpreadsheet();
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('document', {
      ...fakeDocument,
      readyState: 'complete',
      get baseURI(): string {
        return location.href;
      },
      addEventListener: (type: string, listener: (typeof clicks)[number]) => {
        if (type === 'click') clicks.push(listener);
      },
    });
    vi.stubGlobal('window', {
      SocialCalc,
      location,
      history: {
        pushState: (_state: unknown, _title: string, url: string) => {
          location.href = new URL(url, location).href;
        },
      },
      parent: { location: { href: `http://h${parent}` } },
      fetch: () => Promise.resolve(Response.json({ enabled: false })),
      addEventListener: vi.fn(),
      __exportOpen: open,
    });
    vi.resetModules();
    try {
      await import('../src/boot.ts');
      expect(location.pathname).toBe(pushed);
      // Click through the dialog twice: where the push left the address,
      // then back at the served address, as after the Back button.
      for (const address of [pushed, served]) {
        location.href = `http://h${address}`;
        fakeDocument.created.length = 0;
        open.mockClear();
        clicks[0]?.({ target: { closest: () => ({}) } });
        const buttons = fakeDocument.created.filter((el) => el.tag === 'm3e-button');
        for (const button of buttons.slice(0, 4)) {
          for (const listener of button.listeners.click ?? []) listener();
        }
        expect(open.mock.calls.map(([url]) => new URL(url, location).pathname)).toEqual([
          `${book}.xlsx`,
          `${sheet}.csv`,
          `${sheet}.html`,
          `${book}.ods`,
        ]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('notes the app directory before the location is rewritten', async () => {
    const SocialCalc = createSocialCalcFactory() as unknown as BootHost['SocialCalc'];
    SocialCalc._room = 'room';
    SocialCalc.CurrentSpreadsheetControlObject = makeSpreadsheet();
    const doc = {
      ...makeFakeDialogDocument(),
      readyState: 'complete',
      baseURI: 'http://h/sheets/?app=1#room',
      addEventListener: vi.fn(),
    };
    const win = {
      SocialCalc,
      location: { search: '?app=1', hash: '#room', pathname: '/sheets/' },
      history: {
        pushState: (_state: unknown, _title: string, url: string) => {
          doc.baseURI = new URL(url, doc.baseURI).href;
        },
      },
      fetch: async () => new Response('{}'),
      addEventListener: vi.fn(),
    };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', win);
    vi.stubGlobal('WebSocket', class { addEventListener(): void {} });
    vi.resetModules();
    try {
      await import('../src/boot.ts');
    } finally {
      vi.unstubAllGlobals();
    }
    expect(doc.baseURI).toBe('http://h/sheets/room/app');
    expect((win as Partial<BootHost>).__ETHERCALC_BASE__).toBe('http://h/sheets/');
  });
});
