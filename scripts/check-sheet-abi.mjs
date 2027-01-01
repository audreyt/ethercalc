import assert from 'node:assert/strict';

const abi = new Map([
  ['memory', 'memory'],
  ['__data_end', 'global'],
  ['__heap_base', 'global'],
  ['batch_end', 'i32,i32,i32->f64'],
  ['charge', 'i32,i32,i32->f64'],
  ['column', 'i32,i32->f64'],
  ['columns_after', 'i32,i32->f64'],
  ['consumed', 'i32->f64'],
  ['delimiter', 'i32,i32,i32->f64'],
  ['field_after', 'i32,i32->f64'],
  ['final_row', 'i32,i32,i32->f64'],
  ['fits', 'f64,f64,f64->i32'],
  ['grid_fits', 'i32,i32,f64,f64,f64->i32'],
  ['high_water', 'i32,i32->f64'],
  ['image_request_action', 'i32,i32,i32->f64'],
  ['letters', 'i32->f64'],
  ['paste_charge', 'i32,i32,i32->f64'],
  ['paste_end', 'i32,i32->f64'],
  ['private_copy_sanitize_mode', 'i32,i32->f64'],
  ['quoted_after', 'i32,i32->f64'],
  ['rectangle', 'i32,i32,i32,i32->f64'],
  ['repeated', 'i32,i32,i32->f64'],
  ['room_wipe_mode', 'i32,i32,i32->f64'],
  ['span', 'i32,i32->f64'],
  ['tiled', 'i32,i32,i32,i32->f64'],
  ['wipe_deletes_key', 'i32,i32->f64'],
  ['workbook_refusal', 'f64,f64,f64,f64,f64,f64,f64->i32'],
]);

// Compile first so the engine validates section sizes, indices and LEB128.
// Never instantiate here: even a start function must be rejected before it runs.
export function checkSheetAbi(bytes) {
  const data = new Uint8Array(bytes);
  const module = new WebAssembly.Module(data);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'sheet.wasm: unexpected imports');
  const exports = WebAssembly.Module.exports(module);
  assert.equal(exports.length, abi.size, 'sheet.wasm: wrong export count');

  let pos = 8; // magic and version
  function u32() {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = data[pos++];
      value |= (byte & 127) << shift;
      if (!(byte & 128)) return value >>> 0;
    }
  }
  const vector = (read) => Array.from({ length: u32() }, read);
  // Only the scalar function types emitted by this kernel, not a general parser.
  const scalar = () => {
    const type = ['i32', 'i64', 'f32', 'f64'][0x7f - data[pos++]];
    assert.ok(type, 'sheet.wasm: non-scalar type');
    return type;
  };

  let types;
  let functions;
  while (pos < data.length) {
    const id = data[pos++];
    const size = u32();
    const end = pos + size;
    switch (id) {
      case 1: // type
        types = vector(() => {
          assert.equal(data[pos++], 0x60, 'sheet.wasm: expected function type');
          return `${vector(scalar).join(',')}->${vector(scalar).join(',')}`;
        });
        break;
      case 3: // function indices start at zero because there are no imports
        functions = vector(() => types[u32()]);
        break;
      case 5: // one unshared wasm32 memory, with an explicit maximum
        assert.equal(u32(), 1, 'sheet.wasm: expected one memory');
        assert.equal(data[pos++], 1, 'sheet.wasm: expected bounded unshared memory');
        assert.deepEqual([u32(), u32()], [17, 17], 'sheet.wasm: memory must be fixed at 17 pages');
        break;
      case 7: // reflection gives names and kinds in section order, but not indices
        u32();
        for (const { name, kind } of exports) {
          const length = u32();
          pos += length + 1; // name and kind
          const index = u32();
          const actual = kind === 'function' ? functions[index] : kind;
          assert.equal(actual, abi.get(name), `sheet.wasm: unexpected export or signature: ${name}`);
        }
        break;
      case 8:
        assert.fail('sheet.wasm: start function forbidden');
    }
    pos = end;
  }
  return module;
}
