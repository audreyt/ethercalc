// not Bend: compares the shipped text scanner with independent readers.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { core as raw } from '#sheet-core';
import { core, type CountStep } from '../src/lib/sheet-core.ts';
import { MAX_SHEET_CELLS } from '../src/lib/command-limits.ts';
import {
  DEFAULT_TEXT_IMPORT_LIMITS,
  enforceTextImportLimits,
  type TextImportLimits,
} from '../src/lib/multi-sheet-import.ts';
import { parseCSV } from '../src/lib/csv-parse.ts';
import { ImportArchiveTooLargeError, ImportDimensionsTooLargeError } from '../src/lib/xlsx-import.ts';

// Real kernel functions, copied so one transition at a time can be faulted.
vi.mock('#sheet-core', async (original) => {
  const module = await original<typeof import('#sheet-core')>();
  return { core: { ...module.core } };
});

afterEach(() => { vi.restoreAllMocks(); });

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const unlimited: TextImportLimits = {
  maxFieldBytes: Infinity, maxRows: Infinity, maxCols: Infinity, maxCells: Infinity,
};

function outcome(input: Uint8Array, format: 'csv' | 'tsv', limits: TextImportLimits): string {
  try {
    enforceTextImportLimits(input, format, limits);
    return 'ok';
  } catch (error) {
    if (error instanceof ImportArchiveTooLargeError) return `field ${error.byteCount}/${error.limit}`;
    if (error instanceof ImportDimensionsTooLargeError) return `grid ${error.rows}x${error.columns}`;
    throw error;
  }
}

// An independent reader that never looks ahead. It remembers a quote or CR
// and decides on the following byte, so it can stop and resume anywhere.
interface Reader {
  quoted: boolean;
  held: '' | 'quote' | 'cr';
  columns: number;
  field: number;
  peak: number;
  widths: number[];
}

const start = (): Reader => ({ quoted: false, held: '', columns: 1, field: 0, peak: 0, widths: [] });

function resume(from: Reader, chunk: Uint8Array, format: 'csv' | 'tsv'): Reader {
  const s = { ...from, widths: [...from.widths] };
  for (const byte of chunk) {
    const held = s.held;
    s.held = '';
    if (held === 'quote') {
      if (byte === 34) continue; // the pair was charged with its first byte
      s.quoted = false;
    }
    if (held === 'cr' && byte === 10) continue;
    if (!s.quoted && byte === (format === 'tsv' ? 9 : 44)) {
      s.columns++;
      s.field = 0;
    } else if (!s.quoted && (byte === 10 || byte === 13)) {
      s.widths.push(s.columns);
      s.columns = 1;
      s.field = 0;
      if (byte === 13) s.held = 'cr';
    } else {
      s.peak = Math.max(s.peak, ++s.field);
      if (byte === 34) {
        if (s.quoted) s.held = 'quote';
        else if (format === 'csv' || s.field === 1) s.quoted = true;
      }
    }
  }
  return s;
}

function finish({ widths, columns, field, peak }: Reader): { widths: number[]; peak: number } {
  return { widths: field || columns > 1 ? [...widths, columns] : widths, peak };
}

// The preflight has no return value. Tighten one limit at a time to read its
// row, column and field counts out of the exact rejection.
function expectMeasured(input: Uint8Array, format: 'csv' | 'tsv', reader: Reader): void {
  const { widths, peak } = finish(reader);
  const rows = widths.length;
  const cols = Math.max(0, ...widths);
  const exact = { maxFieldBytes: peak, maxRows: rows, maxCols: cols, maxCells: rows * cols };
  const actual = [
    outcome(input, format, exact),
    peak && outcome(input, format, { ...unlimited, maxFieldBytes: peak - 1 }),
    rows && outcome(input, format, { ...unlimited, maxRows: rows - 1 }),
    rows && outcome(input, format, { ...unlimited, maxCols: cols - 1 }),
  ];
  expect(actual, JSON.stringify([format, new TextDecoder().decode(input)])).toEqual([
    'ok',
    peak && `field ${peak}/${peak - 1}`,
    rows && `grid ${rows}x${cols}`,
    rows && `grid ${widths.indexOf(cols) + 1}x${cols}`,
  ]);
}

function generatedSplitInputs(separator: string): string[] {
  let inputs = separator === '\t' ? ['', 'a,'] : [''];
  for (let i = 0; i < 4; i++) {
    inputs = inputs.flatMap((text) => ['"', separator, '\r', '\n', 'x'].map((ch) => text + ch));
  }
  return inputs;
}

function extraSplitInput(separator: string): string {
  return `"a""${separator}\r\n",\t\r\n"""\r"""${separator}é\r\r\n"open\r\n`;
}

function assertSplitsAgree(format: 'csv' | 'tsv', texts: readonly string[]): void {
  for (const text of texts) {
    const input = bytes(text);
    const whole = resume(start(), input, format);
    expectMeasured(input, format, whole);
    for (let at = 0; at <= input.length; at++) {
      const head = input.subarray(0, at);
      const tail = input.subarray(at);
      const paused = resume(start(), head, format);
      // End of input at this boundary, a fresh scan after it, and their join.
      expectMeasured(head, format, paused);
      expectMeasured(tail, format, resume(start(), tail, format));
      expect(finish(resume(paused, tail, format))).toEqual(finish(whole));
    }
  }
}

// Stryker's dry run times out at 5s. The full 626-input × every-split sweep
// sits on that budget once the kernel is instrumented, so keep the same
// assertions in independent chunks that each finish well under 5s.
const SPLIT_INPUT_CHUNK = 50;

describe('text import transitions', () => {
  it.each([['csv', ','], ['tsv', '\t']] as const)('%s generated split corpus includes all four-byte combinations', (_format, separator) => {
    expect(generatedSplitInputs(separator)).toHaveLength(separator === '\t' ? 1250 : 625);
  });

  it.each(
    ([['csv', ','], ['tsv', '\t']] as const).flatMap(([format, separator]) => {
      const inputs = generatedSplitInputs(separator);
      const chunks: Array<readonly [typeof format, number, readonly string[]]> = [];
      for (let offset = 0; offset < inputs.length; offset += SPLIT_INPUT_CHUNK) {
        chunks.push([format, offset, inputs.slice(offset, offset + SPLIT_INPUT_CHUNK)]);
      }
      return chunks;
    }),
  )('agrees with a resumable reader at every %s split (inputs from %i)', (format, _offset, chunk) => {
    assertSplitsAgree(format, chunk);
  });

  it.each([['csv', ','], ['tsv', '\t']] as const)(
    'agrees with a resumable reader at every %s split (mixed extra input)',
    (format, separator) => {
      assertSplitsAgree(format, [extraSplitInput(separator)]);
    },
  );

  it('rejects data hidden behind escaped quotes and quoted CRLF exactly', () => {
    // Opening quote, a, escaped pair, comma, CR, LF, closing quote: seven bytes charged.
    const hidden = '"a"",\r\n"';
    expect(outcome(bytes(`${hidden}\r\n`), 'csv', { ...unlimited, maxFieldBytes: 7, maxRows: 1, maxCols: 1 })).toBe('ok');
    expect(outcome(bytes(`${hidden}\r\n`), 'csv', { ...unlimited, maxFieldBytes: 6 })).toBe('field 7/6');
    // Three quotes leave the field open. A fourth closes it, so CRLF ends a record.
    expect(outcome(bytes('"""\r\nx'), 'csv', { ...unlimited, maxRows: 1 })).toBe('ok');
    expect(outcome(bytes('""""\r\nx'), 'csv', { ...unlimited, maxRows: 1 })).toBe('grid 2x1');
    expect(outcome(bytes('a\r\n\r\nb,c'), 'csv', { ...unlimited, maxCells: 5 })).toBe('grid 3x2');
  });

  it('counts the rows and columns that a TSV import builds', () => {
    const least = (text: string, limit: 'maxRows' | 'maxCols'): number => {
      let n = 0;
      while (outcome(bytes(text), 'tsv', { ...unlimited, [limit]: n }) !== 'ok') n++;
      return n;
    };
    const read = (text: string): string[][] => parseCSV(text.replace(/\r\n?/g, '\n'), '\t');
    let texts = [''];
    for (let i = 0; i < 4; i++) {
      texts = texts.flatMap((text) => ['"', '\t', '\r', '\n', 'x'].map((ch) => text + ch));
      for (const text of texts) {
        const grid = read(text);
        // A lone opening quote at the very end is counted, though it imports nothing.
        const rows = text.endsWith('"') ? read(`${text}"`).length : grid.length;
        const cols = Math.max(0, ...read(rows > grid.length ? `${text}"` : text).map((row) => row.length));
        for (const input of [text, `\ufeff${text}`]) {
          expect([least(input, 'maxRows'), least(input, 'maxCols')], JSON.stringify(input)).toEqual([rows, cols]);
        }
      }
    }
  });

  // One scan of a full sheet per test: mutation instrumentation makes each slow.
  it.each(['12" monitor\n', 'a\t12"\n', '"a\n"\t1\n', '\ufeff"a\n"\t1\n'])(
    'refuses a TSV whose stray quotes hide more cells than a sheet can hold: %j',
    (start) => {
      expect(() => enforceTextImportLimits(bytes(start + 'v\n'.repeat(MAX_SHEET_CELLS)), 'tsv')).toThrow(
        ImportDimensionsTooLargeError,
      );
    },
  );

  it('accepts a TSV with a stray quote that exactly fills a sheet', () => {
    expect(outcome(bytes(`12" monitor\n${'v\n'.repeat(MAX_SHEET_CELLS - 1)}`), 'tsv', DEFAULT_TEXT_IMPORT_LIMITS)).toBe('ok');
  });

  it('rejects invalid tags and counts before i32 narrowing', () => {
    for (const event of [-1, 0.5, 6, NaN, 2 ** 32]) {
      expect(() => core.consumed(event)).toThrow(RangeError);
      expect(() => core.quotedAfter(true, event)).toThrow(RangeError);
      expect(() => core.columnsAfter(1, event)).toThrow(RangeError);
      expect(() => core.fieldAfter(0, event)).toThrow(RangeError);
    }
    for (const count of [-1, 0.5, NaN, 2 ** 32]) {
      expect(() => core.columnsAfter(count, 3)).toThrow(RangeError);
      expect(() => core.fieldAfter(count, 0)).toThrow(RangeError);
    }
    expect(core.columnsAfter(0xffff_ffff, 3)).toBe(2 ** 32);
    expect(core.fieldAfter(0xffff_ffff, 0)).toBe(2 ** 32);
  });

  it('materializes the real kernel for every event and state', () => {
    const keep = { carries: true, grows: false };
    const grow = { carries: true, grows: true };
    const first = { carries: false, grows: true };
    const empty = { carries: false, grows: false };
    const steps = core.textSteps();
    expect(steps).toEqual([
      { consumed: 1, fromUnquoted: false, fromQuoted: true, columns: keep, field: grow },
      { consumed: 1, fromUnquoted: true, fromQuoted: false, columns: keep, field: grow },
      { consumed: 2, fromUnquoted: false, fromQuoted: true, columns: keep, field: grow },
      { consumed: 1, fromUnquoted: false, fromQuoted: true, columns: grow, field: empty },
      { consumed: 1, fromUnquoted: false, fromQuoted: true, columns: first, field: empty },
      { consumed: 2, fromUnquoted: false, fromQuoted: true, columns: first, field: empty },
    ]);
    // The derivation reads two counts. Check the rest against the raw kernel.
    const next = (count: number, { carries, grows }: CountStep): number => (carries ? count : 0) + (grows ? 1 : 0);
    const counts = [...Array.from({ length: 1025 }, (_, i) => i), 2 ** 20, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1];
    for (const [event, step] of steps.entries()) {
      expect(raw.consumed(event)).toBe(step.consumed);
      expect(raw.quoted_after(0, event)).toBe(Number(step.fromUnquoted));
      expect(raw.quoted_after(1, event)).toBe(Number(step.fromQuoted));
      for (const count of counts) {
        expect(next(count, step.columns)).toBe(raw.columns_after(count, event));
        expect(next(count, step.field)).toBe(raw.field_after(count, event));
      }
    }
  });

  it('makes one kernel call per delimiter after a fixed setup', () => {
    const names = ['delimiter', 'consumed', 'quoted_after', 'columns_after', 'field_after'] as const;
    const spies = names.map((name) => vi.spyOn(raw, name));
    const calls = (text: string): number[] => {
      for (const spy of spies) spy.mockClear();
      enforceTextImportLimits(bytes(text), 'csv');
      return spies.map((spy) => spy.mock.calls.length);
    };
    expect(calls('')).toEqual([0, 6, 12, 12, 12]);
    // Per record: open, escaped pair, quoted comma, close, comma, CRLF.
    expect(calls('"a"",",b\r\n'.repeat(1000))).toEqual([6000, 6, 12, 12, 12]);
  });

  it.each([
    ['columns_after', 1, [[1, 3], [2, 1], [2, 2]]],
    ['field_after', 0, [[0, 2], [1, 0]]],
  ] as const)('stops the preflight when two valid %s results form no rule', (name, from, pairs) => {
    for (const [first, second] of pairs) {
      vi.spyOn(raw, name).mockImplementation((count) => count === from ? first : second);
      expect(() => enforceTextImportLimits(bytes(','), 'csv')).toThrow('Invalid sheet kernel scalar');
    }
  });

  it('rejects delimiter tags with no step', () => {
    for (const event of [-1, 0.5, 6, NaN, 2 ** 32]) {
      vi.spyOn(raw, 'delimiter').mockReturnValue(event);
      expect(() => enforceTextImportLimits(bytes(','), 'csv')).toThrow('Invalid sheet kernel delimiter event');
    }
  });

  it.each([
    ['consumed', [0, 3, 1.5]],
    ['quoted_after', [-1, 2, NaN]],
    ['columns_after', [0, 3, 1.5]],
    ['field_after', [-1, 2, NaN]],
  ] as const)('stops the preflight on an impossible %s result', (name, results) => {
    for (const result of results) {
      vi.spyOn(raw, name).mockReturnValue(result);
      expect(() => enforceTextImportLimits(bytes(','), 'csv')).toThrow('Invalid sheet kernel scalar');
    }
  });
});
