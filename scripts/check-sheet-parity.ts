// Differential checks against the TypeScript rules at 4186222. Only the
// actual results come from the Worker; no Git checkout or b2r build needed.
import assert from 'node:assert/strict';
import { isCommandBatchWithinLimits } from '../packages/worker/src/lib/command-limits.ts';
import {
  enforceTextImportLimits,
  type TextImportLimits,
} from '../packages/worker/src/lib/multi-sheet-import.ts';
import { encodeColumn, parseCoord } from '../packages/worker/src/lib/xlsx-build.ts';
import {
  countWorksheetMergedCells,
  ImportArchiveTooLargeError,
  ImportDimensionsTooLargeError,
} from '../packages/worker/src/lib/xlsx-import.ts';

const counts = { A1: 0, growth: 0, paste: 0, csv: 0, tsv: 0, txt: 0, merges: 0 };

function letters(column: number): string {
  let label = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
    label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
  }
  return label;
}

for (const column of [
  ...Array.from({ length: 702 }, (_, i) => i + 1),
  703, 16_384, 18_278, 18_279, 2 ** 32, 2 ** 40 + 1,
]) {
  const label = letters(column);
  assert.equal(encodeColumn(column - 1), label, `encode ${column - 1}`);
  assert.deepEqual(parseCoord(`${label}0012`), { r: 11, c: column - 1 }, label);
  counts.A1++;
}
for (const label of ['ZZZZZZZZZ', 'ABCDEFGHIJKLMN']) {
  const column = [...label].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0);
  assert.deepEqual(parseCoord(`${label}1`), { r: 0, c: column - 1 }, label);
  counts.A1++;
}
for (const invalid of ['A0', 'a1', '1A', '$A$1', 'A1:B2']) {
  assert.equal(parseCoord(invalid), null, invalid);
  counts.A1++;
}

// A legacy sheet can stay oversized or shrink, but cannot regain lost area.
const cap = 200_000;
for (const columns of [1, 2, 27, 702, 703, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
  const edge = Math.max(2, Math.floor(cap / columns));
  for (const rows of [1, edge, edge + 2]) {
    for (const next of [[edge - 1], [edge], [edge + 1], [rows], [edge + 1, edge + 2]]) {
      const command = next.map((r) => `set sheet lastrow ${r}`).join('\n');
      let area = rows * columns;
      const expected = next.every((r) => {
        const previous = area;
        area = r * columns;
        return area <= cap || area <= previous;
      });
      assert.equal(isCommandBatchWithinLimits(command, { rows, columns }), expected,
        `${rows}x${columns}: ${command}`);
      counts.growth++;
    }
  }
}
for (const n of [99_999, 100_000, 100_001]) {
  for (const [command, area] of [
    [`erase $b$${n}:A1 all`, 2 * n],
    [`set ${n}:1 hide yes\nset 1:${n} hide yes`, 2 * n],
    [`set sheet lastrow ${n}\ninsertcol A1`, 2 * n],
    [`set sheet lastrow ${n}\ninsertrow ${n}:1`, 2 * n],
    [`movepaste B2:A1 A${n} all`, 2 * (n + 1)],
  ] as const) {
    assert.equal(isCommandBatchWithinLimits(command), area <= cap, command);
    counts.growth++;
  }
}

// One-based clipboard extent and destination corners. Copy charges source
// work too; loadclipboard only validates it. Paste starts at the first corner.
for (const [width, height, x, y, endX, endY] of [
  [2, 1, 1, 1, 1, 100_000],
  [1, 100_000, 1, 1, 2, 1],
  [2, 50_000, 1, 1, 1, 1],
  [2, 50_001, 1, 1, 1, 1],
  [1, 2, 1, 99_999, 2, 99_999],
  [1, 2, 1, 100_000, 2, 100_000],
  [1, 1, 2, 66_666, 1, 66_665],
  [1, 1, 2, 66_665, 1, 66_664],
  [2, 1, 702, 284, 702, 284],
  [2, 1, 702, 285, 702, 285],
] as const) {
  const source = `${letters(width)}${height}:A1`;
  const target = `${letters(x)}${y}:${letters(endX)}${endY}`;
  const w = Math.max(width, Math.abs(endX - x) + 1);
  const h = Math.max(height, Math.abs(endY - y) + 1);
  for (const [first, cost] of [
    [`copy ${source}`, width * height],
    [`loadclipboard copiedfrom\\c${source.replace(':', '\\c')}`, 0],
  ] as const) {
    const command = `${first}\npaste ${target} all`;
    const expected = cost + w * h <= cap && (x + w - 1) * (y + h - 1) <= cap;
    assert.equal(isCommandBatchWithinLimits(command), expected, command);
    counts.paste++;
  }
}

// Walk bytes rather than the production regex/event stream. Measure each
// logical row and the largest field, then tighten one limit at a time.
function measure(bytes: Uint8Array, tsv: boolean) {
  const widths: number[] = [];
  let columns = 1;
  let quoted = false;
  let field = 0;
  let peak = 0;
  for (let i = 0; i < bytes.length; i++) {
    const ch = bytes[i];
    if (!quoted && (ch === 10 || ch === 13)) {
      widths.push(columns);
      columns = 1;
      field = 0;
      if (ch === 13 && bytes[i + 1] === 10) i++;
    } else if (!quoted && ch === (tsv ? 9 : 44)) {
      columns++;
      field = 0;
    } else {
      // A TSV quote starts quoting only at the beginning of a field.
      if (ch === 34 && (quoted || !tsv || field === 0)) {
        if (quoted && bytes[i + 1] === 34) i++;
        else quoted = !quoted;
      }
      peak = Math.max(peak, ++field);
    }
  }
  if (field || columns > 1) widths.push(columns);
  return { widths, peak };
}

for (const format of ['csv', 'tsv', 'txt'] as const) {
  for (const text of [
    '', ',', '\t', '\n', '\r', '\r\n', 'x,', 'a\tb,c', 'a,b\tc', 'a"b\tc', 'é水', '"', '""', '"""', '""""',
    '"a""b,c"\tx', 'a,"b\n', 'a,"\r', '"\r\n', '"a,\tb\r\nc",d\r', 'a,,b\r\nx\ry\nz',
    'x\n\r,\t\r\n', 'x\r\n"y""\n', 'x,\n"z"\r\n',
  ]) {
    const bytes = new TextEncoder().encode(text);
    const { widths, peak } = measure(bytes, format === 'tsv');
    const rows = widths.length;
    const cols = Math.max(0, ...widths);
    const limits = { maxRows: rows, maxCols: cols, maxCells: rows * cols, maxFieldBytes: peak };
    function check(bound: TextImportLimits, expected: string) {
      let actual = 'ok';
      try {
        enforceTextImportLimits(bytes, format, bound);
      } catch (error) {
        if (error instanceof ImportArchiveTooLargeError) {
          actual = `field ${error.byteCount}/${error.limit}`;
        } else if (error instanceof ImportDimensionsTooLargeError) {
          actual = `grid ${error.rows}x${error.columns}`;
        } else throw error;
      }
      assert.equal(actual, expected, JSON.stringify({ format, text, bound, actual, expected }));
      counts[format]++;
    }
    check(limits, 'ok');
    if (peak) check({ ...limits, maxFieldBytes: peak - 1 }, `field ${peak}/${peak - 1}`);
    if (rows) {
      check({ ...limits, maxRows: rows - 1 }, `grid ${rows}x${cols}`);
      check({ ...limits, maxCols: cols - 1 }, `grid ${widths.indexOf(cols) + 1}x${cols}`);
      check({ ...limits, maxCells: rows * cols - 1 }, `grid ${rows}x${cols}`);
    }
  }
}

const origin = { r: 0, c: 0 };
const block = { s: origin, e: { r: 499, c: 399 } };
const single = { s: origin, e: origin };
for (const merges of [
  [], [single], [block], [block, single], [block, block, { s: block.e, e: origin }],
  [{ s: { r: 283, c: 0 }, e: { r: 1, c: 701 } }],
]) {
  const area = merges.reduce((sum, { s, e }) =>
    sum + (Math.abs(e.r - s.r) + 1) * (Math.abs(e.c - s.c) + 1), 0);
  assert.equal(countWorksheetMergedCells({ '!merges': merges }), area, JSON.stringify(merges));
  counts.merges++;
}

console.log('Worker sheet parity vs 4186222: OK', counts);
