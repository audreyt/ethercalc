import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  transformSocialCalcSource,
  wrapSocialCalcSource,
} from '../scripts/build.js';
import { createSpreadsheet, newSocialCalcNamespace } from '../src/index.js';


/**
 * Genuine pre-3.1.0 oracle save (same bytes as MINIMAL_SCSAVE /
 * tests/oracle/recorded/exports/get-snapshot.json).
 */
const LEGACY_ORACLE_SCSAVE = [
  'socialcalc:version:1.5',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary=SocialCalcSpreadsheetControlSave',
  '--SocialCalcSpreadsheetControlSave',
  'Content-type: text/plain; charset=UTF-8',
  '',
  '# SocialCalc Spreadsheet Control Save',
  'version:1.0',
  'part:sheet',
  '--SocialCalcSpreadsheetControlSave',
  'Content-type: text/plain; charset=UTF-8',
  '',
  'version:1.5',
  'cell:A1:t:oracle',
  'sheet:c:1:r:1:tvf:1',
  '--SocialCalcSpreadsheetControlSave--',
  '',
].join('\n');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const DOM_SHIM_SRC = path.resolve(HERE, '../src/dom-shim.ts');

type CellView = {
  datavalue?: unknown;
  datatype?: unknown;
  valuetype?: unknown;
  formula?: string;
};

type SpreadsheetControl = {
  sheet: {
    cells: Record<string, CellView>;
    attribs: Record<string, unknown>;
    valueformats?: unknown[];
    ResetSheet(): void;
  };
  DecodeSpreadsheetSave(snapshot: string): { sheet?: { start: number; end: number } } | null;
  ParseSheetSave(str: string): void;
  CreateSheetSave(): string;
  CreateSpreadsheetSave(): string;
};

type SocialCalcNs = {
  SpreadsheetControl: new () => SpreadsheetControl;
  ConvertSaveToOtherFormat: (savestr: string, format: string) => string;
  EscapeUntrustedHtml?: unknown;
};

type Factory = () => SocialCalcNs;

/**
 * Resolve the genuine pre-3.1.0 SocialCalc UMD via the declared
 * `socialcalc-308` package alias (`npm:socialcalc@3.0.8` devDependency).
 * Do not probe `node_modules/.bun/socialcalc@3.0.8/…` — that path is an
 * orphaned local store and is absent on clean CI installs.
 */
function resolveSocialCalc308Source(): string {
  const requireFromPkg = createRequire(
    path.resolve(HERE, '../package.json'),
  );
  try {
    const pkgJson = requireFromPkg.resolve('socialcalc-308/package.json');
    const rawPkg: unknown = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
    const version =
      rawPkg &&
      typeof rawPkg === 'object' &&
      'version' in rawPkg &&
      typeof rawPkg.version === 'string'
        ? rawPkg.version
        : undefined;
    if (version !== '3.0.8') {
      throw new Error(
        `socialcalc-308 resolved version ${version ?? 'unknown'}, expected 3.0.8`,
      );
    }
    return requireFromPkg.resolve('socialcalc-308/dist/SocialCalc.js');
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new Error(
      'socialcalc-308 (npm:socialcalc@3.0.8) is not resolvable; ' +
        'install package devDependencies so reverse snapshot compatibility ' +
        `can load the genuine 3.0.8 runtime. Underlying error: ${detail}`,
    );
  }
}



function hydrate(factory: Factory, snapshot: string): {
  err: string | null;
  cells: Record<string, CellView>;
  csv: string;
  hasEscape: boolean;
  valueformats: unknown[] | null;
  save: string;
} {
  const SC = factory();
  const ss = new SC.SpreadsheetControl();
  let err: string | null = null;
  try {
    const parts = ss.DecodeSpreadsheetSave(snapshot);
    if (!parts?.sheet) throw new Error('DecodeSpreadsheetSave returned no sheet part');
    ss.sheet.ResetSheet();
    ss.ParseSheetSave(snapshot.substring(parts.sheet.start, parts.sheet.end));
  } catch (e) {
    err = e instanceof Error ? (e.stack ?? e.message) : String(e);
  }
  const cells: Record<string, CellView> = {};
  for (const [k, v] of Object.entries(ss.sheet.cells ?? {})) {
    cells[k] = {
      datavalue: v.datavalue,
      datatype: v.datatype,
      valuetype: v.valuetype,
      formula: v.formula ?? '',
    };
  }
  let csv = '';
  try {
    csv = SC.ConvertSaveToOtherFormat(ss.CreateSheetSave(), 'csv');
  } catch (e) {
    csv = `CSV_ERR:${e instanceof Error ? e.message : String(e)}`;
  }
  return {
    err,
    cells,
    csv,
    hasEscape: typeof SC.EscapeUntrustedHtml === 'function',
    valueformats: ss.sheet.valueformats ? [...ss.sheet.valueformats] : null,
    save: ss.CreateSpreadsheetSave(),
  };
}

describe('reverse snapshot compat: ordinary saves from the current engine → genuine SocialCalc 3.0.8', () => {
  let tmpDir = '';
  let factory308: Factory;

  beforeAll(async () => {
    const src308 = resolveSocialCalc308Source();
    const raw = fs.readFileSync(src308, 'utf8');
    // Confirm this really is 3.0.8 before transforming.
    expect(raw.includes('EscapeUntrustedHtml')).toBe(false);

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc308-factory-'));
    // Generated bundle imports `./dom-shim` — place a real shim beside it.
    fs.copyFileSync(DOM_SHIM_SRC, path.join(tmpDir, 'dom-shim.ts'));
    // Also copy .js-less resolution helpers if the runtime wants extensionless.
    fs.writeFileSync(
      path.join(tmpDir, 'dom-shim.js'),
      // Re-export the TS shim via a tiny relative re-export that bun/vitest can load.
      `export { ShimNode } from ${JSON.stringify(pathToFileURL(DOM_SHIM_SRC).href)};\n`,
    );

    let moduleText = wrapSocialCalcSource(transformSocialCalcSource(raw));
    // Point the relative import at our local shim file with explicit extension.
    moduleText = moduleText.replace(
      "import { ShimNode } from './dom-shim';",
      "import { ShimNode } from './dom-shim.js';",
    );
    const factoryPath = path.join(tmpDir, 'socialcalc.bundled.308.ts');
    fs.writeFileSync(factoryPath, moduleText);

    const mod = (await import(pathToFileURL(factoryPath).href)) as {
      createSocialCalcFactory: Factory;
    };
    factory308 = mod.createSocialCalcFactory;
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('loads a real socialcalc@3.0.8 runtime without EscapeUntrustedHtml', () => {
    const SC = factory308();
    expect(typeof SC.SpreadsheetControl).toBe('function');
    // Marker that this is genuinely 3.0.8, not the 3.1.0 security model.
    expect(typeof SC.EscapeUntrustedHtml).toBe('undefined');
  });

  it('parses a reserialised oracle save (edit/audit parts + optional tvf:undefined)', () => {
    const rewritten = createSpreadsheet({ snapshot: LEGACY_ORACLE_SCSAVE }).createSpreadsheetSave();
    // The rewrite still carries the cell and the expanded envelope.
    expect(rewritten).toContain('part:edit');
    expect(rewritten).toContain('part:audit');
    expect(rewritten).toContain('cell:A1:t:oracle');

    const loaded = hydrate(factory308, rewritten);
    expect(loaded.err).toBeNull();
    expect(loaded.cells.A1?.datavalue).toBe('oracle');
    expect(loaded.cells.A1?.datatype).toBe('t');
    expect(loaded.csv).toBe('oracle\n');
  });

  it('parses a realistic multi-cell save with legacy formulas', () => {
    const ss = createSpreadsheet();
    ss.executeCommand(
      [
        'set A1 text t hello',
        'set B1 value n 42',
        'set B2 value n 3.5',
        'set B3 formula B1*B2',
        'set C1 text t world',
        'set B1 nontextvalueformat #,##0.00',
        'recalc',
      ].join('\n'),
    );
    const save = ss.createSpreadsheetSave();
    expect(save).toContain('part:edit');
    expect(save).toContain('cell:B3:vtf:n:147:B1*B2');
    // Realistic sheets must not emit the literal token "undefined".
    expect(save.includes('undefined')).toBe(false);

    const loaded = hydrate(factory308, save);
    expect(loaded.err).toBeNull();
    expect(loaded.cells.A1?.datavalue).toBe('hello');
    expect(loaded.cells.B1?.datavalue).toBe(42);
    expect(loaded.cells.B2?.datavalue).toBe(3.5);
    expect(loaded.cells.B3?.datavalue).toBe(147);
    expect(loaded.cells.B3?.formula).toBe('B1*B2');
    expect(loaded.cells.C1?.datavalue).toBe('world');
    // B1 carries nontextvalueformat #,##0.00 — CSV export applies it (42.00).
    // That is format preservation under 3.0.8, not cell-value loss.
    expect(loaded.csv).toBe('hello,42.00,world\n,3.5,\n,147,\n');
  });
});

describe('tvf:undefined serialisation characterisation', () => {
  let tmpDir = '';
  let factory308: Factory;

  beforeAll(async () => {
    const src308 = resolveSocialCalc308Source();
    const raw = fs.readFileSync(src308, 'utf8');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc308-tvf-'));
    fs.writeFileSync(
      path.join(tmpDir, 'dom-shim.js'),
      `export { ShimNode } from ${JSON.stringify(pathToFileURL(DOM_SHIM_SRC).href)};\n`,
    );
    let moduleText = wrapSocialCalcSource(transformSocialCalcSource(raw));
    moduleText = moduleText.replace(
      "import { ShimNode } from './dom-shim';",
      "import { ShimNode } from './dom-shim.js';",
    );
    const factoryPath = path.join(tmpDir, 'socialcalc.bundled.308.ts');
    fs.writeFileSync(factoryPath, moduleText);
    const mod = (await import(pathToFileURL(factoryPath).href)) as {
      createSocialCalcFactory: Factory;
    };
    factory308 = mod.createSocialCalcFactory;
  });

  afterAll(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('is a dangling-index artifact of the oracle fixture, not a general write bug', () => {
    // (a) The oracle fixture carries sheet:…:tvf:1 but NO valueformat:1:… line.
    // On load the patched engine clears a style number whose table has no entry.
    const afterLegacy = createSpreadsheet({ snapshot: LEGACY_ORACLE_SCSAVE }).createSpreadsheetSave();
    expect(afterLegacy.includes('undefined')).toBe(false);

    // Genuine 3.0.8 keeps the hole and resaves it as the literal "undefined".
    const from308 = hydrate(factory308, LEGACY_ORACLE_SCSAVE);
    expect(from308.err).toBeNull();
    expect(from308.save).toContain('tvf:undefined');
    expect(from308.save).toContain('valueformat:1:undefined');

    // (b) New sheets (no pre-seeded dangling tvf index) do not emit it.
    const native = createSpreadsheet();
    native.executeCommand('set A1 text t oracle\nrecalc');
    const nativeSave = native.createSpreadsheetSave();
    expect(nativeSave.includes('undefined')).toBe(false);
    expect(nativeSave).toContain('cell:A1:t:oracle');

    // (c) Realistic multi-cell sheet with a real nontext value format does not emit it.
    const real = createSpreadsheet();
    real.executeCommand(
      [
        'set A1 text t hello',
        'set B1 value n 42',
        'set B1 nontextvalueformat #,##0.00',
        'recalc',
      ].join('\n'),
    );
    const realSave = real.createSpreadsheetSave();
    expect(realSave.includes('undefined')).toBe(false);
    expect(realSave).toContain('valueformat:1:#,##0.00');
    expect(realSave).toContain('ntvf:1');
  });
});

describe('style table round trips', () => {
  it('resolves an undo style by text on a tab with different slot numbers', () => {
    const tab = createSpreadsheet();
    expect(tab.executeCommand('set A1 text t kept\nset A1 color red')).toBe(true);
    const engine = newSocialCalcNamespace() as unknown as {
      Sheet: new () => { GetStyleNum: (kind: string, value: string) => number };
      DefineStyles: (sheet: unknown, commands: string) => string;
    };
    const source = new engine.Sheet();
    expect(source.GetStyleNum('color', 'blue')).toBe(1);
    const undo = 'set B1:C1 all :t:restored:c:1';
    const definitions = engine.DefineStyles(source, undo);
    expect(definitions).toBe('set style\nset style color 1 blue\n');
    expect(tab.executeCommand(definitions + undo)).toBe(true);
    const saved = tab.createSpreadsheetSave();
    const reopened = createSpreadsheet({ snapshot: saved });
    const cells = reopened.exportCells() as Record<string, { color: number }>;
    const colors = new Map(Array.from(saved.matchAll(/^color:(\d+):([^\n]+)/gm), (m) => [Number(m[1]), m[2]]));
    expect(colors.get(cells.A1!.color)).toBe('red');
    expect(colors.get(cells.B1!.color)).toBe('blue');
    expect(cells.C1!.color).toBe(cells.B1!.color);
  });

  it('saves the current slot text even when its earlier name is reused', () => {
    const snapshot = LEGACY_ORACLE_SCSAVE.replace('cell:A1:t:oracle',
      'cell:A1:t:oracle:c:1\ncolor:1:red\ncolor:1:blue');
    const tab = createSpreadsheet({ snapshot });
    tab.executeCommand('set B1 text t next\nset B1 color red');
    const saved = tab.createSpreadsheetSave();
    expect(saved).toMatch(/^color:\d+:blue$/m);
    expect(saved).toMatch(/^color:\d+:red$/m);
  });
});
it("keeps text indexes local to one host object and clears the full index on reset", () => {
  const engine = newSocialCalcNamespace() as unknown as {
    TextIndex: new () => {
      set(k: string, n: number): void;
      get(k: string): number | undefined;
      clear(): void;
      has(k: string): boolean;
    };
  };
  const a = new engine.TextIndex();
  const b = new engine.TextIndex();
  const keys = Array.from({ length: 4096 }, (_, i) => String((i * 991) % 4096).padStart(5, "0"));
  for (const [i, k] of keys.entries()) a.set(k, i);
  expect(keys.map((k) => a.get(k))).toEqual(keys.map((_, i) => i));
  expect(b.has("00000")).toBe(false);
  a.set("00000", 128);
  expect(a.get("00000")).toBe(128);
  a.clear();
  expect(keys.some((k) => a.has(k))).toBe(false);
});
it("discards replaced style keys while preserving live slot ownership", () => {
  const engine = newSocialCalcNamespace() as unknown as {
    Sheet: new () => {
      ParseSheetSave(s: string): void;
      colorhash: { get(k: string): number | undefined };
    };
  };
  const sheet = new engine.Sheet();
  sheet.ParseSheetSave("version:1.5\ncolor:1:blue\ncolor:1:green\ncolor:2:red\n");
  expect(sheet.colorhash.get("blue")).toBeUndefined();
  expect(sheet.colorhash.get("green")).toBe(1);
  expect(sheet.colorhash.get("red")).toBe(2);
});

it.each(["", "\uFEFF", "socialcalc:", "\uFEFFsocialcalc:"])(
  "retains the first cell of a raw room through an edit and multipart reopen (%j)",
  (prefix) => {
    const raw = prefix + "version:1.5\r\ncell:A1:v:40\r\nsheet:c:1:r:1\r\n";
    const book = createSpreadsheet({ snapshot: raw });
    expect(book.exportCell("A1")).toMatchObject({ datavalue: 40 });
    expect(book.executeCommand("set B1 formula A1+2")).toBe(true);
    const reopened = createSpreadsheet({ snapshot: book.createSpreadsheetSave() });
    expect(reopened.exportCell("A1")).toMatchObject({ datavalue: 40 });
    expect(reopened.exportCell("B1")).toMatchObject({ datavalue: 42 });
  },
);
