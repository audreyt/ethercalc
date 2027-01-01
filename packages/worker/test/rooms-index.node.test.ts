import { describe, it, expect, vi } from 'vite-plus/test';

import {
  bulkMirrorRoomsToD1,
  deleteRoomFromD1,
  joinPages,
  listRooms,
  listRoomTimes,
  mirrorRoomToD1,
  PAGE_BYTES,
  PAGE_ROWS,
  renderRoomLinks,
} from '../src/lib/rooms-index.ts';
import { encodeRoom } from '../src/lib/room-name.ts';

/**
 * Pure-helper tests for `src/lib/rooms-index.ts` (Phase 5.1). Covers every
 * branch of every export. Istanbul 100% gate applies via
 * `vitest.node.config.ts`.
 *
 * We fake `D1Database` with a tiny in-memory SQLite-like store. The
 * helpers only use `db.prepare(sql).bind(...).run()` / `.all<T>()` /
 * `.first()`, so the stub just needs to reproduce those. We don't run the
 * SQL — instead we assert the SQL + bound parameters are what we
 * expect, and return synthetic result rows for reads.
 */

interface Call {
  sql: string;
  params: unknown[];
  op: 'run' | 'all' | 'first';
}

// Spelled out here on purpose; D1 executes the paging SQL in routes-rooms.test.ts.
const pageSql = (next: string, order: string): string =>
  'WITH RECURSIVE page(id, room, updated_at, bytes) AS (VALUES (?1, ?2, ?3, 0) UNION ALL ' +
  'SELECT rooms.rowid, rooms.room, rooms.updated_at, bytes + length(CAST(rooms.room AS BLOB)) ' +
  `FROM page CROSS JOIN rooms INDEXED BY sqlite_autoindex_rooms_1 ON rooms.room = ${next} ` +
  `WHERE bytes < 262144 LIMIT 10000 OFFSET 1) SELECT * FROM page ORDER BY ${order}`;
const BY_NAME =
  '(SELECT min(room) FROM rooms INDEXED BY sqlite_autoindex_rooms_1 WHERE room > page.room)';
const ROOMS_SQL = pageSql(BY_NAME, 'room ASC');
const TIMES_SQL = pageSql(
  'coalesce((SELECT room FROM rooms INDEXED BY rooms_updated_at ' +
    'WHERE updated_at = page.updated_at AND rowid > page.id ORDER BY rowid ASC LIMIT 1), ' +
    '(SELECT room FROM rooms INDEXED BY rooms_updated_at ' +
    'WHERE updated_at < page.updated_at ORDER BY updated_at DESC, rowid ASC LIMIT 1))',
  'updated_at DESC, room ASC',
);
const MISSED_SQL = pageSql(BY_NAME, 'updated_at DESC, room ASC');
const SIZE_SQL = 'SELECT coalesce(max(rowid), 0) / 8 + 1 AS size FROM rooms';

async function collect<T>(pages: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const page of pages) out.push(page);
  return out;
}

/** `readResults` gives, per query, the rows that each read in turn returns. */
function makeFakeDb(
  readResults: Record<string, Array<Array<Record<string, unknown>>>> = {},
): { db: D1Database; calls: Call[] } {
  const calls: Call[] = [];
  const makeStatement = (sql: string, params: unknown[] = []): D1PreparedStatement => {
    return {
      bind(...more: unknown[]) {
        return makeStatement(sql, [...params, ...more]);
      },
      async run() {
        calls.push({ sql, params, op: 'run' });
        return { success: true, meta: {} } as unknown as D1Response;
      },
      async all<T>(): Promise<D1Result<T>> {
        calls.push({ sql, params, op: 'all' });
        const rows = (readResults[sql]?.shift() ?? []) as T[];
        return { results: rows, success: true, meta: {} } as unknown as D1Result<T>;
      },
      async first(column: string) {
        calls.push({ sql, params, op: 'first' });
        return readResults[sql]?.shift()?.[0]?.[column] ?? null;
      },
    } as unknown as D1PreparedStatement;
  };
  const db = {
    prepare: vi.fn((sql: string) => makeStatement(sql)),
  } as unknown as D1Database;
  return { db, calls };
}

describe('mirrorRoomToD1', () => {
  it('UPSERTs the room + updated_at', async () => {
    const { db, calls } = makeFakeDb();
    await mirrorRoomToD1(db, 'my-room', 12345);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.op).toBe('run');
    expect(calls[0]!.sql).toContain('INSERT INTO rooms');
    expect(calls[0]!.sql).toContain('ON CONFLICT(room) DO UPDATE');
    expect(calls[0]!.params).toEqual(['my-room', 12345]);
  });

  it('passes the updatedAt through unchanged (numeric)', async () => {
    const { db, calls } = makeFakeDb();
    const t = Date.now();
    await mirrorRoomToD1(db, 'r', t);
    expect(calls[0]!.params[1]).toBe(t);
  });

  it('skips form-data sibling rooms (#533)', async () => {
    const { db, calls } = makeFakeDb();
    await mirrorRoomToD1(db, 'sheet_formdata', 99);
    expect(calls).toHaveLength(0);
  });
});

describe('bulkMirrorRoomsToD1', () => {
  it('no-ops on an empty array (would otherwise hit an empty VALUES clause)', async () => {
    const { db, calls } = makeFakeDb();
    await bulkMirrorRoomsToD1(db, []);
    expect(calls).toHaveLength(0);
  });

  it('emits one INSERT with N placeholder pairs + flat params', async () => {
    const { db, calls } = makeFakeDb();
    await bulkMirrorRoomsToD1(db, [
      { room: 'a', updatedAt: 1 },
      { room: 'b', updatedAt: 2 },
      { room: 'c', updatedAt: 3 },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.op).toBe('run');
    expect(calls[0]!.sql).toContain('INSERT INTO rooms (room, updated_at) VALUES (?, ?), (?, ?), (?, ?)');
    expect(calls[0]!.sql).toContain('ON CONFLICT(room) DO UPDATE');
    expect(calls[0]!.params).toEqual(['a', 1, 'b', 2, 'c', 3]);
  });

  it('accepts a single-row batch (boundary)', async () => {
    const { db, calls } = makeFakeDb();
    await bulkMirrorRoomsToD1(db, [{ room: 'solo', updatedAt: 99 }]);
    expect(calls[0]!.sql).toContain('VALUES (?, ?)');
    expect(calls[0]!.params).toEqual(['solo', 99]);
  });

  it('drops form-data siblings from bulk batches (#533)', async () => {
    const { db, calls } = makeFakeDb();
    await bulkMirrorRoomsToD1(db, [
      { room: 'main', updatedAt: 1 },
      { room: 'main_formdata', updatedAt: 2 },
    ]);
    expect(calls[0]!.params).toEqual(['main', 1]);
  });

  it('no-ops when every entry is a form-data sibling', async () => {
    const { db, calls } = makeFakeDb();
    await bulkMirrorRoomsToD1(db, [{ room: 'x_formdata', updatedAt: 1 }]);
    expect(calls).toHaveLength(0);
  });
});

describe('deleteRoomFromD1', () => {
  it('runs a DELETE with the room bound', async () => {
    const { db, calls } = makeFakeDb();
    await deleteRoomFromD1(db, 'gone');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.op).toBe('run');
    expect(calls[0]!.sql).toContain('DELETE FROM rooms WHERE room = ?1');
    expect(calls[0]!.params).toEqual(['gone']);
  });
});

describe('listRooms', () => {
  it('returns the room column sorted ascending', async () => {
    const { db, calls } = makeFakeDb({
      [ROOMS_SQL]: [[
        { room: 'alpha', bytes: 5 },
        { room: 'beta', bytes: 9 },
        { room: 'gamma', bytes: 14 },
      ]],
    });
    const out = await collect(listRooms(db));
    expect(out).toEqual([['alpha', 'beta', 'gamma']]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.op).toBe('all');
    expect(calls[0]!.params).toEqual([0, '', Number.MAX_VALUE]);
  });

  it('yields no page when the table is empty', async () => {
    const { db } = makeFakeDb({});
    expect(await collect(listRooms(db))).toEqual([]);
  });

  it('filters form-data siblings from the listing (#533)', async () => {
    const { db } = makeFakeDb({
      [ROOMS_SQL]: [[
        { room: 'alpha', bytes: 5 },
        { room: 'alpha_formdata', bytes: 19 },
        { room: 'beta', bytes: 23 },
      ]],
    });
    expect(await collect(listRooms(db))).toEqual([['alpha', 'beta']]);
  });

  it('reads on after a page that reached the byte limit', async () => {
    const { db, calls } = makeFakeDb({
      [ROOMS_SQL]: [
        [
          { id: 7, room: 'a', updated_at: 1, bytes: 1 },
          { id: 3, room: 'b', updated_at: 2, bytes: PAGE_BYTES },
        ],
        [{ id: 5, room: 'c', updated_at: 3, bytes: PAGE_BYTES - 1 }],
      ],
    });
    expect(await collect(listRooms(db))).toEqual([['a', 'b'], ['c']]);
    expect(calls.map((call) => call.params).slice(1)).toEqual([[3, 'b', 2]]);
  });

  it('reads on after a page that reached the row limit, even one it hides', async () => {
    const hidden = Array.from({ length: PAGE_ROWS }, (_, i) => (
      { id: i, room: `${i}_formdata`, updated_at: 0, bytes: i + 1 }
    ));
    const { db, calls } = makeFakeDb({
      [ROOMS_SQL]: [hidden, [...hidden.slice(2), { room: 'z', bytes: PAGE_ROWS }]],
    });
    expect(await collect(listRooms(db))).toEqual([['z']]);
    expect(calls.map((call) => call.params).slice(1)).toEqual([[9999, '9999_formdata', 0]]);
  });

  it('lets other tasks run between two reads', async () => {
    const { db, calls } = makeFakeDb({
      [ROOMS_SQL]: [[{ id: 1, room: 'a', updated_at: 1, bytes: PAGE_BYTES }]],
    });
    let readsSeen = 0;
    setTimeout(() => {
      readsSeen = calls.length;
    }, 0);
    await collect(listRooms(db));
    expect(readsSeen).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

describe('listRoomTimes', () => {
  it('returns a hash with insertion order matching the query order', async () => {
    const { db, calls } = makeFakeDb({
      [SIZE_SQL]: [[{ size: 1 }]],
      [TIMES_SQL]: [[
        { id: 3, room: 'newer', updated_at: 300, bytes: 5 },
        { id: 1, room: 'middle', updated_at: 200, bytes: 11 },
        { id: 2, room: 'oldest', updated_at: 100, bytes: 17 },
      ]],
    });
    const out = await collect(listRoomTimes(db));
    expect(out).toEqual([{ newer: 300, middle: 200, oldest: 100 }]);
    // Object property insertion order is preserved (§10.2 relies on it for
    // the `/_roomtimes` JSON body).
    expect(Object.keys(out[0]!)).toEqual(['newer', 'middle', 'oldest']);
    // A single read sees the table at one instant, so no room can have
    // slipped past it and the walk by name is not needed.
    expect(calls.map((call) => call.sql)).toEqual([SIZE_SQL, TIMES_SQL]);
  });

  it('yields no page when the table is empty', async () => {
    const { db } = makeFakeDb({ [SIZE_SQL]: [[{ size: 1 }]] });
    expect(await collect(listRoomTimes(db))).toEqual([]);
  });

  it('filters form-data siblings from the times hash (#533)', async () => {
    const { db } = makeFakeDb({
      [SIZE_SQL]: [[{ size: 1 }]],
      [TIMES_SQL]: [[
        { id: 1, room: 'newer_formdata', updated_at: 300, bytes: 14 },
        { id: 2, room: 'newer', updated_at: 250, bytes: 19 },
        { id: 3, room: 'oldest', updated_at: 100, bytes: 25 },
      ]],
    });
    expect(await collect(listRoomTimes(db))).toEqual([{ newer: 250, oldest: 100 }]);
  });

  it('preserves a __proto__ room as data without prototype mutation', async () => {
    const { db } = makeFakeDb({
      [SIZE_SQL]: [[{ size: 1 }]],
      [TIMES_SQL]: [[{ id: 1, room: '__proto__', updated_at: 100, bytes: 9 }]],
    });
    const [out] = await collect(listRoomTimes(db));
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect(Object.hasOwn(out!, '__proto__')).toBe(true);
    expect(out!['__proto__']).toBe(100);
  });

  it('resumes a tie from the last row read, wherever its name sorts', async () => {
    const { db, calls } = makeFakeDb({
      [SIZE_SQL]: [[{ size: 1 }]],
      [TIMES_SQL]: [
        [
          { id: 1, room: 'a', updated_at: 0, bytes: 1 },
          { id: 3, room: 'b', updated_at: 0, bytes: PAGE_BYTES },
          { id: 2, room: 'c', updated_at: 0, bytes: 2 },
        ],
        [{ id: 4, room: 'd', updated_at: 0, bytes: 1 }],
      ],
    });
    expect(await collect(listRoomTimes(db))).toEqual([{ a: 0, b: 0, c: 0 }, { d: 0 }]);
    expect(calls[2]!.params).toEqual([3, 'b', 0]);
  });

  it('lists each room once when times change between reads', async () => {
    const { db, calls } = makeFakeDb({
      [SIZE_SQL]: [[{ size: 2 }]],
      [TIMES_SQL]: [
        [{ id: 15, room: 'a', updated_at: 5, bytes: PAGE_BYTES }],
        // By now `a` has dropped behind the cursor and `c` has jumped ahead of it.
        [
          { id: 7, room: 'b', updated_at: 4, bytes: 1 },
          { id: 15, room: 'a', updated_at: 3, bytes: 2 },
        ],
      ],
      [MISSED_SQL]: [
        [
          { id: 7, room: 'b', updated_at: 4, bytes: PAGE_BYTES },
          { id: 15, room: 'a', updated_at: 3, bytes: 1 },
        ],
        [
          { id: 16, room: 'added', updated_at: 10, bytes: 6 },
          { id: 8, room: 'c', updated_at: 9, bytes: 1 },
        ],
      ],
    });
    expect(await collect(listRoomTimes(db))).toEqual([{ a: 5 }, { b: 4 }, { c: 9 }]);
    expect(calls.map((call) => call.sql)).toEqual(
      [SIZE_SQL, TIMES_SQL, TIMES_SQL, MISSED_SQL, MISSED_SQL],
    );
  });
});

describe('joinPages', () => {
  const FRAME = ['[', ',', ']'] as const;
  async function* pagesOf(pages: string[], failure?: Error): AsyncGenerator<string, void> {
    yield* pages;
    if (failure) throw failure;
  }

  it('returns a string for no page or one page', async () => {
    expect(await joinPages(pagesOf([]), String, FRAME)).toBe('[]');
    expect(await joinPages(pagesOf(['é']), (page) => `<${page}>`, FRAME)).toBe('[<é>]');
  });

  it('streams every page of a longer listing', async () => {
    const body = await joinPages(pagesOf(['é', 'b', 'c']), (page) => `<${page}>`, FRAME);
    expect(body).toBeInstanceOf(ReadableStream);
    expect(await new Response(body).text()).toBe('[<é>,<b>,<c>]');
  });

  it('renders a page only when the client pulls it', async () => {
    const render = vi.fn(String);
    const body = await joinPages(pagesOf(['a', 'b', 'c']), render, FRAME);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(render).not.toHaveBeenCalled();
    await (body as ReadableStream<Uint8Array>).getReader().read();
    expect(render.mock.calls).toEqual([['a']]);
  });

  it('errors the stream when a later read fails', async () => {
    const body = await joinPages(pagesOf(['a', 'b'], new Error('D1 down')), String, FRAME);
    await expect(new Response(body).text()).rejects.toThrow('D1 down');
  });
});

describe('renderRoomLinks', () => {
  it('returns the empty-state "[]" when the list is empty', () => {
    expect(renderRoomLinks([], '')).toBe('[]');
    // basepath has no effect on the empty case.
    expect(renderRoomLinks([], '/base')).toBe('[]');
  });

  it('renders a single room as one <a>', () => {
    expect(renderRoomLinks(['foo'], '')).toBe('<a href="/foo">foo</a>');
  });

  it('renders multiple rooms as concatenated <a> tags', () => {
    expect(renderRoomLinks(['a', 'b'], '')).toBe(
      '<a href="/a">a</a><a href="/b">b</a>',
    );
  });

  it('prepends the basepath into hrefs', () => {
    expect(renderRoomLinks(['foo'], '/app')).toBe(
      '<a href="/app/foo">foo</a>',
    );
  });

  it('HTML-escapes &, <, >, ", \' in both href and text', () => {
    const out = renderRoomLinks(['a&b<c>d"e\'f'], '');
    // `<` / `>` / `&` must be escaped, single + double quotes too.
    expect(out).toBe(
      '<a href="/a&amp;b%3Cc%3Ed%22e&#39;f">a&amp;b&lt;c&gt;d&quot;e&#39;f</a>',
    );
  });

  /**
   * Renders the page for `rows` and follows every anchor the way a browser
   * would: each must land on `/:room` below `basepath`, with the anchor's
   * text as the room. Returns the anchor texts in page order.
   */
  function linkedRooms(rows: string[], basepath: string): string[] {
    const page = `https://sheets.example${basepath}/_roomlinks`;
    const anchors = renderRoomLinks(rows, basepath).matchAll(
      /<a href="(.*?)">(.*?)<\/a>/g,
    );
    return [...anchors].map(([, href, text]) => {
      const target = new URL(href!, page);
      const segment = target.pathname.slice(basepath.length + 1);
      expect(target.href).toBe(`https://sheets.example${basepath}/${segment}`);
      expect(segment).not.toContain('/');
      expect(decodeURIComponent(segment)).toBe(text);
      return text!;
    });
  }

  it.each([
    '/evil.example/budget',
    '//evil.example',
    '\\evil.example/x',
    '/Budget-2026@evil.example',
    '=/../x',
    'plan#2',
    'plan?2',
    '../other/x',
    '.. ',
    '...',
    '試算表 📈',
    '50%',
    '%61bc',
    '%2e%2e',
    '%2Fevil.example',
    '%e8%a9%a6',
    'a%0Ab',
    'a%20b c',
  ])('links %j to that room alone, under the basepath', (room) => {
    expect(linkedRooms([room], '')).toEqual([room]);
    expect(linkedRooms([room], '/calc')).toEqual([room]);
  });

  it.each([
    'a b',
    'a%20b',
    '50%',
    '表',
    '%E8%A1%A8',
    'v[2]',
    '\\evil.example',
    '/evil.example/a b',
    '../a b#2',
  ])('links both the room named like the storage key of %j and that room', (room) => {
    const key = encodeRoom(room);
    expect(linkedRooms([key], '')).toEqual([key, room]);
    expect(linkedRooms([key], '/calc')).toEqual([key, room]);
  });

  it('lists a room once when it has a row by name and a row by key', () => {
    expect(linkedRooms(['a b', 'a%20b', 'c'], '')).toEqual(['a b', 'a%20b', 'c']);
  });

  it('reads a row too long to be a name as a storage key only', () => {
    const room = '表'.repeat(1_000);
    expect(linkedRooms([encodeRoom(room)], '')).toEqual([room]);
  });

  it('keeps the characters a browser leaves bare in a path segment', () => {
    expect(renderRoomLinks(['a.~!()*+,;=:@|[]^-_'], '')).toBe(
      '<a href="/a.~!()*+,;=:@|[]^-_">a.~!()*+,;=:@|[]^-_</a>',
    );
  });

  it('escapes `$` only where the sheet page refuses it', () => {
    expect(renderRoomLinks(['$a$b$', '=$a$b'], '')).toBe(
      '<a href="/$a%24b%24">$a$b$</a><a href="/=$a$b">=$a$b</a>',
    );
  });

  it('leaves out names that no URL can open', () => {
    expect(
      renderRoomLinks(['.', '..', '\t/evil.example', 'a', '\ud800'], '/calc'),
    ).toBe('<a href="/calc/a">a</a>');
  });
});
