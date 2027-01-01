// not Bend: SocialCalc save records and AsyncLocalStorage scheduling contracts.
import { expect, it } from 'vite-plus/test';
import {
  isCommandBatchWithinLimits as accepts, isSnapshotWithinSheetLimits as fits,
  storedSnapshotEntries,
} from '../src/lib/command-limits.ts';
import { alarmSlot, asErrand, resetLiveRooms } from '../src/lib/live-rooms.ts';

it('counts stored extents in either record order, including settings on empty rows and columns', () => {
  for (const [col, n] of [['A', 1], ['Z', 26], ['aa', 27], ['ZZ', 702]] as const) {
    const header = `sheet:c:${n}:r:19:tvf:1`;
    const cell = `cell:${col}19:t:paper`;
    for (const records of [[header, cell], [cell, header], [`row:19`, `col:${col}`, header]]) {
      const save = records.join('\r\n');
      expect(fits(save, n * 19)).toBe(true);
      expect(fits(save, n * 19 - 1)).toBe(false);
    }
    expect(fits(`${header}\nrow:20`)).toBe(false);
    expect(fits(`${cell}\nsheet:c:${n}:r:18`)).toBe(false);
  }
  expect(fits('sheet:c:1:r:1048576\nrow:1048576', 1048576)).toBe(true);
  expect(fits('sheet:c:1:r:1048577', 1048577)).toBe(false);
  expect(fits('sheet:c:703:r:1')).toBe(false);
  expect(fits('sheet:c:702:r:1\ncol:AAA')).toBe(false);
  expect(fits('sheet:c:2:r:3:label:c:format:r')).toBe(true);
  for (const dimension of ['c', 'r']) {
    expect(fits(`sheet:c:2:r:3:label:ok:${dimension}:1`)).toBe(false);
    expect(fits(`sheet:c:2:r:3:${dimension}:1`)).toBe(false);
  }
  expect(fits('sheet:c:5:r:1\nsheet:c:1:r:7', 34)).toBe(false);
  expect(fits('sheet:c:5:r:1\nsheet:c:1:r:7', 35)).toBe(true);
  expect(storedSnapshotEntries('name:X\nsheet:c:3:r:4\nname:Y\nsheet:c:2:r:5')).toBe(14);
});

it('charges per-cell payloads separately from sheet-wide style records', () => {
  // 65,536 targets x (397 payload characters + three separators) = 25 MiB.
  const payload = 'a'.repeat(397);
  const set = (attr: string, extra = '') => `set A1:A65536 ${attr} ${payload}${extra}`;
  expect(accepts(set('comment'))).toBe(true);
  expect(accepts(set('comment', 'a'))).toBe(false);
  for (const attr of ['bt', 'br', 'bb', 'bl', 'color', 'bgcolor', 'layout', 'cellformat',
    'font', 'textvalueformat', 'nontextvalueformat']) {
    expect(accepts(set(attr, 'a'))).toBe(true);
  }
});

it('spaces alarms independently by client, with one to 256 slots per 20-second lease', () => {
  try {
    for (const [limit, spacing] of [[1, 20000], [191, 10000], [192, 6667], [32768, 79]] as const) {
      resetLiveRooms();
      const env = { ETHERCALC_LIVE_ROOM_LIMIT: String(limit) };
      const slot = (client: string, at: number) => asErrand({ client, kind: 'write' }, () => alarmSlot(env, at));
      expect(slot('a', 500)).toBe(500);
      expect(slot('b', 500)).toBe(500);
      expect(slot('a', 501)).toBe(500 + spacing);
      expect(slot('b', 501)).toBe(500 + spacing);
      expect(slot('a', 550 + 2 * spacing)).toBe(550 + 2 * spacing);
    }
  } finally {
    resetLiveRooms();
  }
});
