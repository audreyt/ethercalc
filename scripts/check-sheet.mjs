import assert from 'node:assert/strict';

// Compare both b2r ABIs with independent, observable spreadsheet semantics.
export function checkSheet(core, reference) {
  function expect(name, args, expected) {
    assert.equal(core[name](...args), expected, `${name}(${args}) scalar ABI`);
    assert.equal(reference[name](...args), expected, `${name}(${args}) b2r wire`);
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let index = 0;
  for (const first of ['', ...alphabet]) {
    for (const last of alphabet) {
      const packed = (first ? first.charCodeAt(0) * 256 : 0) + last.charCodeAt(0);
      expect('letters', [index], packed);
      expect('column', [alphabet.indexOf(first) + (first ? 1 : 0), last.charCodeAt(0)], ++index);
    }
  }
  assert.equal(index, 702);
  for (const a of [1, 2, 26, 702, 200000, 1048576]) {
    for (const b of [1, 3, 27, 701, 1048576]) {
      const width = Math.abs(a - b) + 1;
      expect('span', [a, b], width);
      expect('rectangle', [a, 702, b, 1], width * 702);
      expect('tiled', [a, b, 30, 4], Math.max(width, 27));
    }
  }
  console.log('A..ZZ (702), reversed ranges, full grid and paste extents: OK');
}
