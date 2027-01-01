import assert from 'node:assert/strict';

// Compare both b2r ABIs with independent, observable spreadsheet semantics.
export function checkSheet(core, reference) {
  function expect(name, args, expected) {
    const scalar = name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    assert.equal(core[scalar](...args), Number(expected), `${name}(${args}) scalar ABI`);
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
      expect('pasteEnd', [a, b], a + b - 1);
      for (const remaining of [a * b - 1, a * b, a * b + 1]) {
        // The scalar budget is u32; both real operands stay far below it.
        if (remaining < 2 ** 32) {
          expect('pasteCharge', [a, b, remaining], a * b <= remaining ? a * b : 0);
        }
      }
    }
  }
  // Every pair of charges, from an empty, partial, full or refused total.
  for (const cap of [0, 1, 200000, 2000000]) {
    for (const spent of [0, 1, cap, cap + 1]) {
      for (const work of [0, 1, cap, 736100352]) {
        expect('charge', [spent, work, cap], Math.min(spent + work, cap + 1));
        expect('highWater', [spent, work], Math.max(spent, work));
      }
    }
  }
  for (const [prev, next, cap] of [[0, 1, 1], [5, 5, 1], [5, 6, 1], [2 ** 34, 2 ** 34 + 1, 200000]]) {
    expect('fits', [prev, next, cap], next <= Math.max(prev, cap));
  }
  for (const total of [1, 127, 128, 129, 1025, 2048]) {
    for (let start = 0; start < total; start += 128) {
      expect('batchEnd', [start, total, 128], Math.min(start + 128, total));
    }
  }
  for (const quoted of [0, 1]) {
    for (const ch of [9, 10, 13, 34, 44]) {
      for (const next of [0, 10, 34, 65]) {
        const event = ch === 34 ? (quoted && next === 34 ? 2 : 1)
          : quoted ? 0 : ch === 13 && next === 10 ? 5 : ch === 10 || ch === 13 ? 4 : 3;
        expect('delimiter', [quoted, ch, next], event);
      }
      expect('finalRow', [2, quoted, ch], Boolean(quoted || (ch !== 10 && ch !== 13)));
    }
  }
  // Event, bytes taken, quote toggled, columns after 7, field bytes after 9.
  for (const [event, bytes, toggled, columns, field] of [
    [0, 1, 0, 7, 10], [1, 1, 1, 7, 10], [2, 2, 0, 7, 10], [3, 1, 0, 8, 0], [4, 1, 0, 1, 0], [5, 2, 0, 1, 0],
  ]) {
    expect('consumed', [event], bytes);
    expect('quotedAfter', [0, event], toggled);
    expect('quotedAfter', [1, event], 1 - toggled);
    expect('columnsAfter', [7, event], columns);
    expect('fieldAfter', [9, event], field);
  }
  expect('finalRow', [0, 0, 0], false);
  for (const size of [99999, 100000, 100001]) {
    expect('gridFits', [size, 2, 1048576, 702, 200000], size <= 100000);
  }
  for (const [rows, cols] of [[1, 0], [100000, 0], [100000, 2], [1, 702], [200000, 702]]) {
    for (const spent of [0, 199999]) {
      expect('repeated', [spent, rows, cols], spent + rows * (cols || 1));
    }
  }
  const caps = [200000, 1000, 2000000];
  const atCaps = [200000, 200000, 1000, 2000000];
  for (let excess = 0; excess < 16; excess++) {
    const totals = atCaps.map((cap, i) => cap + ((excess >> i) & 1));
    expect('workbookRefusal', [...totals, ...caps], [1, 2, 3, 4].find((i) => excess & (1 << (i - 1))) ?? 0);
  }
  assert.equal(core.workbook_refusal(0, 0, 2 ** 32, 0, ...caps), 3);
  assert.equal(core.workbook_refusal(0, 2 ** 64, 0, 0, ...caps), 2);
  assert.equal(core.workbook_refusal(NaN, 0, 0, 0, ...caps), 1);
  assert.equal(core.grid_fits(100000, 100000, Infinity, NaN, 1e10), 1);
  assert.equal(core.grid_fits(100000, 100000, Infinity, NaN, 1e10 - 1), 0);
  assert.equal(core.fits(2 ** 60, 2 ** 61, 200000), 0);
  for (const accessKind of [0, 1, 2, 3]) {
    for (const hasAcl of [0, 1]) {
      for (const hasParent of [0, 1]) {
        const expected = accessKind <= 1 && hasAcl === 0 && hasParent === 0 ? 0 : 1;
        expect('roomWipeMode', [accessKind, hasAcl, hasParent], expected);
      }
    }
  }
  for (const wipeMode of [0, 1]) {
    for (const keyKind of [0, 1, 2]) {
      expect('wipeDeletesKey', [wipeMode, keyKind], wipeMode === 0 || keyKind === 0 ? 1 : 0);
    }
  }
  for (const isImageDest of [0, 1]) {
    for (const assetOk of [0, 1]) {
      for (const isImageMime of [0, 1]) {
        const expected = isImageDest === 0 ? 0 : assetOk === 1 && isImageMime === 1 ? 1 : 2;
        expect('imageRequestAction', [isImageDest, assetOk, isImageMime], expected);
      }
    }
  }
  for (const sourceIsPrivate of [0, 1]) {
    for (const targetIsPrivate of [0, 1]) {
      expect('privateCopySanitizeMode', [sourceIsPrivate, targetIsPrivate], sourceIsPrivate === 0 && targetIsPrivate === 1 ? 1 : 0);
    }
  }
  console.log('A..ZZ (702), ranges, paste, budgets, storage batches, delimited text, capacity, workbook budgets and room wipe rules: OK');
}
