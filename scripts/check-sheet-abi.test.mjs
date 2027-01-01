import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSheetAbi } from './check-sheet-abi.mjs';

// A small, independently encoded scalar ABI. All bodies trap if executed.
// Export order deliberately differs from function order.
function fixture({
  memory = [1, 1, 17, 17],
  start = false,
  imported = false,
  batch = 'batch_end',
  heapKind = 3,
  fitsParam = 0x7c,
  extra = false,
} = {}) {
  // Two-byte LEB128 sizes also exercise padded section lengths.
  const section = (id, bytes) => [id, (bytes.length & 127) | 128, bytes.length >> 7, ...bytes];
  const entry = (name, kind, index) => [name.length, ...Buffer.from(name), kind, index];
  const i = 0x7f;
  const d = 0x7c;
  const signature = (result, ...args) => [0x60, args.length, ...args, 1, result];
  const functions = [
    'letters', 'span', 'column', 'rectangle', 'tiled', batch, 'delimiter', 'final_row', 'fits', 'grid_fits',
    'paste_charge', 'paste_end', 'charge', 'high_water', 'repeated', 'workbook_refusal',
    'consumed', 'quoted_after', 'columns_after', 'field_after',
    'room_wipe_mode', 'wipe_deletes_key', 'image_request_action', 'private_copy_sanitize_mode',
  ];
  const exports = [
    entry('memory', 2, 0), entry('__heap_base', heapKind, 0), entry('__data_end', 3, 1),
    ...functions.map((name, index) => entry(name, 0, index)).reverse(),
  ];
  if (extra) exports.push(entry('extra', 0, 0));
  return Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [
      8, ...signature(d, i), ...signature(d, i, i), ...signature(d, i, i, i, i),
      ...signature(d, i, i, i), ...signature(i, fitsParam, d, d), ...signature(i, i, i, d, d, d),
      0x60, 0, 0, ...signature(i, d, d, d, d, d, d, d),
    ]),
    ...(imported ? section(2, [1, 1, 109, 1, 110, 3, i, 0]) : []),
    ...section(3, [functions.length + 1, 0, 1, 1, 2, 2, 3, 3, 3, 4, 5, 3, 1, 3, 1, 3, 7, 0, 1, 1, 1, 3, 1, 3, 1, 6]),
    ...section(5, memory),
    ...section(6, [2, i, 0, 0x41, 0, 11, i, 0, 0x41, 1, 11]),
    ...section(7, [exports.length, ...exports.flat()]),
    ...(start ? section(8, [functions.length]) : []),
    ...section(10, [functions.length + 1, ...Array(functions.length + 1).fill([3, 0, 0, 11]).flat()]),
  ]);
}

test('returns the compiled module for the fixed-memory scalar ABI', () => {
  const module = checkSheetAbi(fixture());
  assert.ok(module instanceof WebAssembly.Module);
});

for (const [violation, options, reason] of [
  ['imports', { imported: true }, /imports/],
  ['start function', { start: true }, /start function/],
  ['extra export', { extra: true }, /export count/],
  ['renamed batch_end', { batch: 'batch' }, /signature: batch/],
  ['function in place of a global', { heapKind: 0 }, /__heap_base/],
  ['same-arity parameter type drift', { fitsParam: 0x7f }, /signature: fits/],
  ['a second private memory', { memory: [2, 1, 17, 17, 1, 17, 17] }, /one memory/],
  ['unbounded memory', { memory: [1, 0, 17] }, /bounded unshared/],
  ['shared memory', { memory: [1, 3, 17, 17] }, /bounded unshared/],
  ['smaller initial memory', { memory: [1, 1, 16, 17] }, /17 pages/],
  ['larger maximum', { memory: [1, 1, 17, 18] }, /17 pages/],
]) {
  test(`rejects valid Wasm with ${violation}`, () => {
    const bytes = fixture(options);
    assert.ok(WebAssembly.validate(bytes));
    assert.throws(() => checkSheetAbi(bytes), reason);
  });
}
