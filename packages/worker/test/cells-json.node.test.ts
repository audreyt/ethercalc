// not Bend: compare the host serializer's exact wire representation to its budget.
import { expect, it } from 'vite-plus/test';
import { cellsJson, cellsJsonLimit } from '../src/lib/cells-json.ts';

function check(value: unknown, expected: unknown, nonemptyContainers = 0) {
  const wire = JSON.stringify(expected);
  // The preflight reserves one extra separator per nonempty array or object.
  const bytes = new TextEncoder().encode(wire).length + nonemptyContainers;
  expect(cellsJson(value, bytes)).toBe(wire);
  expect(cellsJson(value, bytes - 1)).toBeNull();
}

it('sizes every JSON escape and UTF-8 width at exactly the limit', () => {
  for (const code of [
    ...Array.from({ length: 33 }, (_, i) => i), 34, 92, 127, 128, 2047, 2048,
    0xd7ff, 0xd800, 0xdfff, 0xe000, 0xffff, 0x10000, 0x10ffff,
  ]) {
    check(String.fromCodePoint(code), String.fromCodePoint(code));
  }
  check('🧮計算', '🧮計算');
  for (const x of [null, false, true, -1.25, 12, NaN, Infinity, '', [], {}]) check(x, x);
});

it('charges nested keys and values but not caches or false unlocked', () => {
  const cell = { '頁\t🗂': [false, undefined, 3, { unlocked: true }], formula: 'A1' };
  check({ ...cell, skip: undefined, unlocked: false, parseinfo: [1], displaystring: 'stale' }, cell, 3);
  check([[], {}, null, ['a', 'b']], [[], {}, null, ['a', 'b']], 2);
  check({ unlocked: 0 }, { unlocked: 0 }, 1);
  expect(cellsJsonLimit(0)).toBe(25_600_000);
  expect(cellsJsonLimit(21)).toBe(25_600_084);
  expect(cellsJsonLimit(20_000_000)).toBe(67_108_864);
});
