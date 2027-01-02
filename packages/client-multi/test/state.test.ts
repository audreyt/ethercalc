// not Bend: checks the reducer on real row lists; which tab it selects is decided in ../src/tab-strip/kernel.mjs.
import { describe, it, expect } from 'vite-plus/test';
import { HackFoldr } from '../src/Foldr.ts';
import {
  computeNextRow,
  createInitialState,
  reducer,
  titleTaken,
} from '../src/state.ts';

function makeFoldr(rows: Array<{ link: string; title: string; row: number }>): HackFoldr {
  const f = new HackFoldr('http://x', {
    fetchImpl: async () => ({ ok: true, json: async () => [] }) as Response,
  });
  f.rows = rows.slice();
  return f;
}

describe('reducer', () => {
  it('initial state has rev=0, activeIndex=0', () => {
    const f = makeFoldr([]);
    const s = createInitialState(f);
    expect(s.activeIndex).toBe(0);
    expect(s.rev).toBe(0);
    expect(s.foldr).toBe(f);
  });

  it('setActive updates activeIndex only', () => {
    const f = makeFoldr([]);
    const s = reducer(createInitialState(f), { type: 'setActive', index: 3 });
    expect(s.activeIndex).toBe(3);
    expect(s.rev).toBe(0);
  });

  it('bumpRev increments rev only', () => {
    const f = makeFoldr([]);
    const s = reducer(createInitialState(f), { type: 'bumpRev' });
    expect(s.rev).toBe(1);
    expect(s.activeIndex).toBe(0);
  });

  it('bumpRev+setActive updates both', () => {
    const f = makeFoldr([]);
    const s = reducer(createInitialState(f), {
      type: 'bumpRev+setActive',
      index: 5,
    });
    expect(s.rev).toBe(1);
    expect(s.activeIndex).toBe(5);
  });

  it('syncToc bumps rev and clamps activeIndex to the last tab', () => {
    const f = makeFoldr([{ link: '/a', title: 'A', row: 2 }]);
    const s = reducer(
      { ...createInitialState(f), activeIndex: 4, rev: 2 },
      { type: 'syncToc' },
    );
    expect(s.rev).toBe(3);
    expect(s.activeIndex).toBe(0);
  });

  it('keeps the selected sheet when the rows move, also among sheets of the same name', () => {
    const a = { link: '/room.1', title: 'Same', row: 2 };
    const b = { link: '/room.2', title: 'Same', row: 3 };
    const c = { link: '/room.3', title: 'Same', row: 4 };
    const f = makeFoldr([a, b, c]);
    let s = reducer(createInitialState(f), { type: 'setActive', index: 1 });
    for (const rows of [[c, a, b], [b, c], [c, b, a], [b]]) {
      f.rows = rows;
      s = reducer(s, { type: 'syncToc' });
      expect(f.rows[s.activeIndex]).toBe(b);
    }
  });

  it('selects the sheet in its place, or the last one, when the selected sheet is gone', () => {
    const [a, b, c, d] = [1, 2, 3, 4].map((n) => ({ link: `/room.${n}`, title: `S${n}`, row: n + 1 }));
    const f = makeFoldr([a!, b!, c!, d!]);
    let s = reducer(createInitialState(f), { type: 'setActive', index: 2 });
    f.rows = [a!, b!, d!];
    s = reducer(s, { type: 'syncToc' });
    expect(f.rows[s.activeIndex]).toBe(d);
    // From here on that sheet is the selected one.
    f.rows = [d!, a!, b!];
    s = reducer(s, { type: 'syncToc' });
    expect(f.rows[s.activeIndex]).toBe(d);
    s = reducer(s, { type: 'setActive', index: 2 });
    f.rows = [d!, a!];
    s = reducer(s, { type: 'syncToc' });
    expect(f.rows[s.activeIndex]).toBe(a);
  });

  it('selects the first sheet that appears in a workbook without any', () => {
    const f = makeFoldr([]);
    // No tabs: the last index is -1.
    let s = reducer(createInitialState(f), { type: 'bumpRev+setActive', index: f.lastIndex() });
    s = reducer(s, { type: 'syncToc' });
    expect(s.activeIndex).toBe(0);
    f.rows = [{ link: '/room.1', title: 'A', row: 2 }];
    s = reducer(s, { type: 'syncToc' });
    expect(s.activeIndex).toBe(0);
  });

  it('follows the sheet that took the place of one deleted here', () => {
    const [a, b, c] = [1, 2, 3].map((n) => ({ link: `/room.${n}`, title: `S${n}`, row: n + 1 }));
    const f = makeFoldr([a!, b!, c!]);
    let s = reducer(createInitialState(f), { type: 'setActive', index: 1 });
    f.rows = [a!, c!];
    s = reducer(s, { type: 'bumpRev' });
    expect(f.rows[s.activeIndex]).toBe(c);
    f.rows = [c!, a!];
    s = reducer(s, { type: 'syncToc' });
    expect(f.rows[s.activeIndex]).toBe(c);
  });
});

describe('titleTaken', () => {
  it('matches case-insensitively', () => {
    expect(titleTaken(['Sheet1', 'Sheet2'], 'sheet1')).toBe(true);
  });
  it('returns false for unique titles', () => {
    expect(titleTaken(['Sheet1'], 'Sheet2')).toBe(false);
  });
  it('ignores the tab at exceptIndex so renames keep the same title', () => {
    expect(titleTaken(['Budget', 'Sheet2'], 'budget', 0)).toBe(false);
  });
});

describe('computeNextRow', () => {
  it('defaults to Sheet<n+1> / /<index>.<n+1> when there are no rows', () => {
    const f = makeFoldr([]);
    const r = computeNextRow(f, 'room');
    // size=0, so nextSheet starts at 1.
    expect(r).toEqual({ link: '/room.1', title: 'Sheet1', row: 0 });
  });

  it('extracts prefix from the last title when it matches', () => {
    const f = makeFoldr([{ link: '/room.1', title: 'Sheet1', row: 2 }]);
    const r = computeNextRow(f, 'room');
    expect(r.title).toBe('Sheet2');
    expect(r.link).toBe('/room.2');
  });

  it('honors an alphabetic-only prefix (Report, Tab…)', () => {
    const f = makeFoldr([
      { link: '/room.1', title: 'Report1', row: 2 },
      { link: '/room.2', title: 'Report2', row: 3 },
    ]);
    const r = computeNextRow(f, 'room');
    expect(r.title).toBe('Report3');
  });

  it('uses the default linkPrefix when the last link does not match', () => {
    const f = makeFoldr([
      { link: '/weird-no-dot', title: 'Sheet1', row: 2 },
    ]);
    const r = computeNextRow(f, 'room');
    expect(r.link).toBe('/room.2');
  });

  it('uses the /sheetN style when the last link matches `/sheet\\d+`', () => {
    const f = makeFoldr([{ link: '/sheet5', title: 'Sheet5', row: 2 }]);
    const r = computeNextRow(f, 'room');
    expect(r.link).toBe('/sheet6');
    expect(r.title).toBe('Sheet6');
  });

  it('skips numbers already taken by title', () => {
    const f = makeFoldr([
      { link: '/a', title: 'Sheet1', row: 2 },
      { link: '/b', title: 'Sheet2', row: 3 },
      { link: '/c', title: 'Sheet4', row: 4 },
    ]);
    const r = computeNextRow(f, 'room');
    // Last title regex won't match 'Sheet4'? Yes it does — prefix=Sheet, nextSheet=4.
    // Then 4 is in titles? yes. So bumps to 5.
    expect(r.title).toBe('Sheet5');
  });

  it('skips numbers already taken by link', () => {
    const f = makeFoldr([
      { link: '/room.5', title: 'Alpha', row: 2 },
    ]);
    const r = computeNextRow(f, 'room');
    // Title 'Alpha' doesn't match `<alpha><digits>`, so prefix=Sheet, next = size+1 = 2.
    // Link 'Alpha' doesn't match `[^=]+\.` or `sheet\d` — linkPrefix stays default `/room.`.
    // /room.2 not in links, Sheet2 not in titles → Sheet2.
    expect(r.title).toBe('Sheet2');
    expect(r.link).toBe('/room.2');
  });

  it('counts up from the largest number that stays exact', () => {
    // 2^53 - 1 - 2 * size: both steps the loop can take are still safe integers.
    const f = makeFoldr([{ link: '/room.1', title: 'Sheet9007199254740989', row: 2 }]);
    const r = computeNextRow(f, 'room');
    expect(r.title).toBe('Sheet9007199254740990');
    expect(r.link).toBe('/room.9007199254740990');
  });

  it('falls back to the defaults when the last title number cannot be counted up exactly', () => {
    // From 2^53 on, n + 1 === n: counting up from the title would never
    // leave the taken name. Each call must return, with an unused title.
    for (const title of [
      'Sheet9007199254740990', // 2^53 - 2: one step short of the margin
      'Sheet9007199254740992', // 2^53
      'Sheet100000000000000000000',
      `Sheet${'9'.repeat(250)}`,
    ]) {
      const f = makeFoldr([{ link: '/room.1', title, row: 2 }]);
      const r = computeNextRow(f, 'room');
      expect(r).toEqual({ link: '/room.2', title: 'Sheet2', row: 0 });
    }
  });

  it('terminates when the numbers just below 2^53 are all taken', () => {
    const f = makeFoldr([
      { link: '/room.1', title: 'Sheet9007199254740992', row: 2 },
      { link: '/room.2', title: 'Sheet9007199254740991', row: 3 },
    ]);
    const r = computeNextRow(f, 'room');
    expect(r).toEqual({ link: '/room.3', title: 'Sheet3', row: 0 });
  });

  it('bumps when both title and link conflict', () => {
    const f = makeFoldr([
      { link: '/x.', title: 'Sheet1', row: 2 },
      // fake conflict: next default would be /room.2 + Sheet2
      { link: '/room.2', title: 'Sheet2', row: 3 },
    ]);
    const r = computeNextRow(f, 'room');
    expect(r.title).toBe('Sheet3');
  });
});
