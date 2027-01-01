import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { computeAuth } from '../src/lib/auth.ts';
import {
  COLLECT_INTERVAL_MS,
  DEFAULT_LIVE_ROOM_LIMIT,
  LIVE_ROOM_MS,
  RECOUNT_BATCH,
  admitRoom,
  admitSocket,
  collectSockets,
  claimedWorkbook,
  endRoomLoan,
  isViewerRequest,
  liveRoomCount,
  liveRoomLimit,
  noteRoomAwake,
  noteRoomSockets,
  resetLiveRooms,
  roomsToRecount,
  socketShare,
  viewerRoomLimit,
} from '../src/lib/live-rooms.ts';

const limited = (limit: string | null) => ({ ETHERCALC_LIVE_ROOM_LIMIT: limit });

describe('live-room budget', () => {
  beforeEach(() => resetLiveRooms());

  it('counts nothing where the variable is not bound (Cloudflare)', () => {
    expect(liveRoomLimit({})).toBeNull();
    for (let n = 0; n < DEFAULT_LIVE_ROOM_LIMIT * 2; n += 1) {
      expect(admitRoom({}, `id${n}`, 0)).toBe(true);
    }
    noteRoomAwake({}, 'woken', 0);
    noteRoomSockets({}, 'socket', 1);
    expect(admitSocket({}, 'socket')).toBe(true);
    expect(collectSockets({}, 0)).toBe(true);
    expect(liveRoomCount()).toBe(0);
  });

  it('takes the default when workerd binds the variable but nothing sets it', () => {
    expect(DEFAULT_LIVE_ROOM_LIMIT).toBe(282);
    for (const raw of [null, '', ' ', '0', '-5', '2.5', 'off', 'Infinity']) {
      expect(liveRoomLimit(limited(raw))).toBe(DEFAULT_LIVE_ROOM_LIMIT);
    }
    expect(liveRoomLimit(limited('1'))).toBe(1);
    expect(liveRoomLimit(limited(' 4096 '))).toBe(4096);
  });

  it('refuses a room beyond the budget and keeps serving the ones awake', () => {
    const env = limited('2');
    expect(admitRoom(env, 'a', 0)).toBe(true);
    expect(admitRoom(env, 'b', 0)).toBe(true);
    expect(admitRoom(env, 'c', 1)).toBe(false);
    expect(admitRoom(env, 'a', 1)).toBe(true);
    expect(admitRoom(env, 'b', 1)).toBe(true);
    expect(liveRoomCount()).toBe(2);
  });

  it('frees a place once a room has been idle for LIVE_ROOM_MS', () => {
    const env = limited('2');
    expect(LIVE_ROOM_MS).toBe(20_000);
    admitRoom(env, 'a', 0);
    admitRoom(env, 'b', 5);
    // `a` is handed work again, so `b` is now the oldest.
    admitRoom(env, 'a', 10);
    expect(admitRoom(env, 'c', 5 + LIVE_ROOM_MS - 1)).toBe(false);
    expect(admitRoom(env, 'c', 5 + LIVE_ROOM_MS)).toBe(true);
    expect(admitRoom(env, 'b', 5 + LIVE_ROOM_MS)).toBe(false);
    expect(admitRoom(env, 'b', 10 + LIVE_ROOM_MS)).toBe(true);
    expect(liveRoomCount()).toBe(2);
  });

  it('reserves headroom above viewerRoomLimit for editors and writes', () => {
    expect(viewerRoomLimit(1)).toBe(1);
    expect(viewerRoomLimit(3)).toBe(2);
    expect(viewerRoomLimit(DEFAULT_LIVE_ROOM_LIMIT)).toBe(273);
    const env = limited('3');
    expect(admitRoom(env, 'v1', 0, true)).toBe(true);
    expect(admitRoom(env, 'v2', 0, true)).toBe(true);
    // Viewers are capped at 2 so editors still get the reserved 3rd slot.
    expect(admitRoom(env, 'v3', 1, true)).toBe(false);
    expect(admitRoom(env, 'v1', 1, true)).toBe(true);
    expect(admitRoom(env, 'editor', 1, false)).toBe(true);
    expect(admitRoom(env, 'editor2', 1, false)).toBe(false);
    // An expired entry is no longer treated as awake.
    expect(admitRoom(env, 'v2', LIVE_ROOM_MS + 1, true)).toBe(true);
  });

  describe('loans to a workbook token', () => {
    /**
     * A table whose viewer share was filled at time 0 (`fill` does it again
     * at another time). `borrow` asks for a room as the viewer holding its
     * workbook's token, `view` as any other viewer.
     */
    function fullViewerShare(limit: number) {
      const env = limited(String(limit));
      const fill = (at: number): void => {
        for (let n = 0; n < viewerRoomLimit(limit); n += 1) admitRoom(env, `v${n}`, at, true);
      };
      fill(0);
      return {
        env,
        fill,
        borrow: (id: string, at = 0) => admitRoom(env, id, at, true, id.split('.')[0]),
        view: (id: string, at = 0) => admitRoom(env, id, at, true),
      };
    }

    it.each([
      [1, 0],
      [2, 1],
      [64, 1],
      [65, 1],
      [128, 1],
      [129, 2],
      [300, 3],
      [385, 4],
      [1228, 4],
    ])('at a limit of %i, lets one workbook borrow %i rooms', (limit, lent) => {
      const { borrow } = fullViewerShare(limit);
      const admitted = [1, 2, 3, 4, 5, 6].filter((n) => borrow(`book.${n}`));
      expect(admitted).toHaveLength(lent);
      expect(liveRoomCount()).toBe(viewerRoomLimit(limit) + lent);
    });

    it('leaves a single reserved slot at a 32-room limit', () => {
      const { borrow } = fullViewerShare(32);
      expect([borrow('a.1'), borrow('b.1')]).toEqual([true, false]);
      expect(liveRoomCount()).toBe(32);
    });

    it('counts loans per workbook and never lends past the limit', () => {
      const { borrow } = fullViewerShare(64);
      expect(['a.1', 'a.2', 'b.1', 'c.1'].map((id) => borrow(id))).toEqual([true, false, true, false]);
      // A full table does not keep the borrower from the room it already has.
      expect(borrow('a.1')).toBe(true);
    });

    it('makes no loan for an awake room, nor while viewers still have a place', () => {
      const env = limited('48');
      for (let n = 0; n < 44; n += 1) admitRoom(env, `v${n}`, 0, true);
      expect(admitRoom(env, 'book.1', 0, true, 'book')).toBe(true);
      expect(admitRoom(env, 'book.1', 0, true, 'book')).toBe(true);
      expect(admitRoom(env, 'book.1', 0, true)).toBe(true);
      expect(admitRoom(env, 'book.2', 0, true, 'book')).toBe(true);
    });

    it('does not let other viewers renew a loan or take its slot', () => {
      const { env, fill, borrow, view } = fullViewerShare(48);
      expect(borrow('book.1')).toBe(true);
      noteRoomAwake(env, 'book.1', 1);
      fill(2);
      expect(view('book.1', LIVE_ROOM_MS)).toBe(false);
      expect(borrow('book.2', LIVE_ROOM_MS)).toBe(false);
      expect(view('book.1', LIVE_ROOM_MS + 1)).toBe(false);
      expect(borrow('book.2', LIVE_ROOM_MS + 1)).toBe(true);
      expect(liveRoomCount()).toBe(viewerRoomLimit(48) + 1);
    });

    it('moves a lent room into the viewer share as soon as that has a place', () => {
      const { fill, borrow, view } = fullViewerShare(48);
      expect(borrow('book.1', 1)).toBe(true);
      expect(view('book.1', LIVE_ROOM_MS)).toBe(true);
      fill(LIVE_ROOM_MS);
      expect(view('book.1', LIVE_ROOM_MS)).toBe(true);
      expect(borrow('book.2', LIVE_ROOM_MS)).toBe(true);
    });

    it.each<[string, (env: ReturnType<typeof limited>) => void]>([
      ['the room is confirmed as a sheet of the workbook', () => endRoomLoan('book.1')],
      ['an editor wants the room', (env) => admitRoom(env, 'book.1', 0)],
      ['the room is kept awake by its own sockets', (env) => noteRoomAwake(env, 'book.1', 0)],
    ])('settles a loan when %s', (_when, end) => {
      const { env, borrow, view } = fullViewerShare(48);
      expect(borrow('book.1')).toBe(true);
      noteRoomAwake(env, 'book.1', 0);
      expect([view('book.1'), borrow('book.2')]).toEqual([false, false]);
      end(env);
      expect([view('book.1'), borrow('book.2')]).toEqual([true, true]);
    });

    it('keeps the loan when the borrower returns and the room wakes anew', () => {
      const { env, borrow, view } = fullViewerShare(48);
      for (const at of [0, 15_000]) {
        expect(borrow('book.1', at)).toBe(true);
        noteRoomAwake(env, 'book.1', at);
      }
      expect([view('book.1', 15_000), borrow('book.2', 15_000)]).toEqual([false, false]);
    });
  });

  it('counts a room the runtime woke, which no budget can refuse', () => {
    const env = limited('1');
    noteRoomAwake(env, { toString: () => 'socket-woken' }, 0);
    noteRoomAwake(env, { toString: () => 'alarm-woken' }, 0);
    expect(liveRoomCount()).toBe(2);
    expect(admitRoom(env, 'other', 1)).toBe(false);
    expect(admitRoom(env, 'socket-woken', 1)).toBe(true);
    expect(admitRoom(env, 'other', 1 + LIVE_ROOM_MS)).toBe(true);
    expect(liveRoomCount()).toBe(1);
  });

  it('keeps a share of the descriptors for sockets that no room can take', () => {
    expect(socketShare(1)).toBe(1);
    expect(socketShare(8)).toBe(3);
    expect(socketShare(DEFAULT_LIVE_ROOM_LIMIT)).toBe(105);
    const env = limited('8');
    for (let n = 0; n < 8; n += 1) expect(admitRoom(env, `id${n}`, 0)).toBe(true);
    expect(admitRoom(env, 'ninth', 0)).toBe(false);
    for (let n = 1; n <= 3; n += 1) {
      expect(admitSocket(env, 'id0', 0)).toBe(true);
      noteRoomSockets(env, 'id0', n, false, 0);
    }
    expect(admitSocket(env, 'id0', 0)).toBe(false);
    expect(admitSocket(env, 'id1', 0)).toBe(false);
    expect(admitRoom(env, 'id0', 0)).toBe(true);
  });

  it('gives sockets beyond their share the place of rooms', () => {
    const env = limited('3');
    // The share is one socket: that one is free, the next costs a room.
    noteRoomSockets(env, 'a', 1, false, 0);
    expect(admitRoom(env, 'b', 0, true)).toBe(true);
    noteRoomSockets(env, 'a', 2, false, 0);
    expect(admitRoom(env, 'c', 0)).toBe(false);
    noteRoomSockets(env, 'a', 3, false, 0);
    expect(admitSocket(env, 'b', 0)).toBe(true);
    noteRoomSockets(env, 'a', 4, false, 0);
    expect(admitSocket(env, 'b', 0)).toBe(false);
    // By now `b` sleeps, but whichever room asks is running and counts again.
    expect(admitSocket(env, 'a', LIVE_ROOM_MS)).toBe(true);
    expect(admitRoom(env, 'c', LIVE_ROOM_MS, true)).toBe(false);
    expect(admitSocket(env, 'b', LIVE_ROOM_MS)).toBe(false);
    expect(admitRoom(env, 'c', LIVE_ROOM_MS * 2)).toBe(true);
  });

  it('keeps the place of a room until its last socket is gone', () => {
    const env = limited('1');
    expect(admitRoom(env, 'a', 0)).toBe(true);
    noteRoomSockets(env, 'a', 1, false, 0);
    noteRoomAwake(env, 'a', 0);
    expect(liveRoomCount()).toBe(1);
    const later = LIVE_ROOM_MS * 10;
    expect(admitRoom(env, 'b', later)).toBe(false);
    noteRoomSockets(env, 'a', 0, true, later);
    expect(liveRoomCount()).toBe(1);
    expect(roomsToRecount(later * 2)).toEqual([]);
    expect(admitRoom(env, 'b', later + LIVE_ROOM_MS - 1)).toBe(false);
    expect(admitRoom(env, 'b', later + LIVE_ROOM_MS)).toBe(true);
  });

  it('wants a socket count checked until it was taken on waking', () => {
    const env = limited('9');
    noteRoomSockets(env, 'a', 1, false, 0);
    noteRoomSockets(env, 'b', 1, false, 1);
    // The check stays due when it was, whatever work or counts come between.
    admitRoom(env, 'a', 2);
    noteRoomSockets(env, 'a', 2, false, 2);
    expect(roomsToRecount(LIVE_ROOM_MS - 1)).toEqual([]);
    expect(roomsToRecount(LIVE_ROOM_MS)).toEqual(['a']);
    expect(roomsToRecount(LIVE_ROOM_MS)).toEqual([]);
    expect(roomsToRecount(LIVE_ROOM_MS + 1)).toEqual(['b']);
    expect(roomsToRecount(LIVE_ROOM_MS * 3)).toEqual(['a', 'b']);
    noteRoomSockets(env, 'b', 1, true, LIVE_ROOM_MS * 3);
    noteRoomSockets(env, 'a', 1, true, LIVE_ROOM_MS * 3);
    noteRoomSockets(env, 'a', 1, false, LIVE_ROOM_MS * 3);
    noteRoomSockets(env, 'c', 1, true, LIVE_ROOM_MS * 3);
    expect(roomsToRecount(LIVE_ROOM_MS * 9)).toEqual([]);
    noteRoomAwake(env, 'b', LIVE_ROOM_MS * 9);
    expect(roomsToRecount(LIVE_ROOM_MS * 10)).toEqual(['b']);
    expect(liveRoomCount()).toBe(3);
    // Once a room has no socket left, time alone takes it off the table.
    noteRoomSockets(env, 'b', 0, false, LIVE_ROOM_MS * 10);
    expect(roomsToRecount(LIVE_ROOM_MS * 20)).toEqual([]);
    noteRoomAwake(env, 'a', 0);
    resetLiveRooms();
    expect(roomsToRecount(LIVE_ROOM_MS * 20)).toEqual([]);
    expect(admitRoom(limited('1'), 'c', 0)).toBe(true);
  });

  it('hands out the due rooms a batch at a time, longest overdue first', () => {
    const env = limited('999');
    const keys = Array.from({ length: RECOUNT_BATCH + 1 }, (_, n) => `id${n}`);
    for (const key of keys) noteRoomSockets(env, key, 1, false, 0);
    expect(roomsToRecount(LIVE_ROOM_MS)).toEqual(keys.slice(0, RECOUNT_BATCH));
    expect(roomsToRecount(LIVE_ROOM_MS)).toEqual(keys.slice(RECOUNT_BATCH));
    expect(RECOUNT_BATCH).toBe(32);
  });

  it('forces a collection only when one is wanted, due and possible', () => {
    const env = limited('86');
    const gc = vi.fn();
    try {
      vi.stubGlobal('gc', gc);
      // The share is 32 here, and one socket is under a sixteenth of it.
      noteRoomSockets(env, 'a', 1, false, 0);
      expect(collectSockets(env, 0, 0)).toBe(true);
      expect(gc).not.toHaveBeenCalled();
      noteRoomSockets(env, 'a', 2, false, 0);
      expect(collectSockets(env, 0, 1)).toBe(true);
      expect(collectSockets(env, 0, COLLECT_INTERVAL_MS * 2)).toBe(true);
      expect(collectSockets(env, 1, COLLECT_INTERVAL_MS)).toBe(false);
      expect(gc).toHaveBeenCalledTimes(1);
      expect(collectSockets(env, 1, COLLECT_INTERVAL_MS + 1)).toBe(true);
      expect(gc).toHaveBeenCalledTimes(2);
      expect(COLLECT_INTERVAL_MS).toBe(1_000);
      vi.stubGlobal('gc', undefined);
      expect(collectSockets(env, Date.now())).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reads the clock when no time is passed', () => {
    const env = limited('1');
    expect(admitRoom(env, 'a')).toBe(true);
    noteRoomAwake(env, 'a');
    expect(admitRoom(env, 'b')).toBe(false);
    expect(admitSocket(env, 'a')).toBe(true);
    noteRoomSockets(env, 'a', 1);
    expect(roomsToRecount()).toEqual([]);
  });

  it('classifies Sandstorm viewers and anonymous non-Sandstorm callers as viewers', async () => {
    const principal = { uid: 'u1', exp: Number.MAX_SAFE_INTEGER };
    const sandstorm = { ETHERCALC_SANDSTORM: '1' };
    const request = (permissions?: string) =>
      new Request('https://ec.test/r?auth=r', {
        headers: permissions ? { 'X-Sandstorm-Permissions': permissions } : {},
      });
    // No key is configured here, so the `?auth=` value carries no weight.
    expect(await isViewerRequest({}, request(), null, 'r')).toBe(true);
    expect(await isViewerRequest({}, request(), principal, 'r')).toBe(false);
    expect(await isViewerRequest(sandstorm, request(), null, 'r')).toBe(true);
    expect(await isViewerRequest(sandstorm, request('read'), principal, 'r')).toBe(true);
    expect(await isViewerRequest(sandstorm, request('modify'), null, 'r')).toBe(false);
  });

  it.each([
    ['r', 'r', false, undefined],
    ['a b', 'a%20b', false, undefined],
    ['=book', '=book', false, undefined],
    ['book', '=book', false, 'book'],
    ['book.12', '=book', true, 'book'],
    ['a b.1', '=a%20b', true, 'a b'],
    ['a.1.2', '=a.1', true, 'a.1'],
    ['r', 'another', true, undefined],
    ['a%20b', 'a%20b', true, undefined],
    ['=book', 'book', true, undefined],
    ['book.1', 'book', true, undefined],
    ['book.0', '=book', true, undefined],
    ['book.01', '=book', true, undefined],
    ['book.1x', '=book', true, undefined],
    ['book.1x', '=bookx', true, undefined],
    ['book.1.2', '=book', true, undefined],
    ['book1', '=boo', true, undefined],
    ['bad\u0000name', 'r', true, undefined],
    ['x'.repeat(2_048), 'r', true, undefined],
  ])('for room %s, the token of %s gives viewer %s and workbook %s', async (room, signed, viewer, workbook) => {
    const request = new Request(`https://ec.test/?auth=${await computeAuth('key', signed)}`);
    expect(await isViewerRequest({ ETHERCALC_KEY: 'key' }, request, null, room)).toBe(viewer);
    expect(await claimedWorkbook({ ETHERCALC_KEY: 'key' }, request, room)).toBe(workbook);
  });

  it('ignores the token when no room is named and under Sandstorm', async () => {
    const keyed = { ETHERCALC_KEY: 'key' };
    for (const query of ['', '?auth=', '?auth=0']) {
      expect(await isViewerRequest(keyed, new Request(`https://ec.test/r${query}`), null, 'r')).toBe(true);
    }
    const request = new Request(`https://ec.test/?auth=${await computeAuth('key', '=null')}`);
    expect(await isViewerRequest(keyed, request, null, null)).toBe(true);
    const sandstorm = { ...keyed, ETHERCALC_SANDSTORM: '1' };
    expect(await isViewerRequest(sandstorm, request, null, 'null')).toBe(true);
    expect(await claimedWorkbook(sandstorm, request, 'null.1')).toBeUndefined();
  });
});
