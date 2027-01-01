import { withRoomsSchema } from './d1-schema.ts';
import { isPublicRoomIndexEntry } from './formdata-sibling.ts';
import { decodeRoom, encodeRoom, isValidRoomName } from './room-name.ts';

/**
 * D1-backed cross-room index helpers (Phase 5.1).
 *
 * The DO owns the authoritative per-room state (snapshot/log/audit under
 * `state.storage`). Cross-room queries like `/_rooms`, `/_roomlinks`, and
 * `/_roomtimes` need a flat listing that D1 serves cheaply.
 *
 * Mirror semantics:
 *   - `mirrorRoomToD1(db, room, updatedAt)` — upsert `rooms(room, updated_at)`
 *     after every snapshot write in RoomDO.
 *   - `deleteRoomFromD1(db, room)` — on `DELETE /_do/all`.
 *   - `listRooms(db)` — pages of names ordered by room name (the `GET
 *     /_rooms` shape, one page at a time).
 *   - `listRoomTimes(db)` — pages of `{room: updated_at}` sorted desc by
 *     updated_at.
 *   - `joinPages(pages, render, frame)` — turns those pages into a single
 *     response body.
 *   - `renderRoomLinks(rooms, basepath)` — HTML `<a>` list body for
 *     `/_roomlinks` (Phase 5 sensible-fix per §13 Q1).
 *
 * All helpers are pure functions of their arguments: they take a
 * `D1Database` and compute/return a value with no hidden state. The
 * route/RoomDO layer is responsible for deciding whether a binding is
 * present at all — when `env.DB` is `undefined`, callers short-circuit
 * to the empty-index case before invoking these helpers. That keeps
 * this module simple, 100% coverage-gated, and platform-agnostic.
 *
 * Schema (migrations/0001_rooms.sql):
 *
 *   CREATE TABLE rooms (
 *     room        TEXT PRIMARY KEY,
 *     updated_at  INTEGER NOT NULL,
 *     cors_public INTEGER NOT NULL DEFAULT 0
 *   );
 *   CREATE INDEX rooms_updated_at ON rooms(updated_at DESC);
 *
 * `cors_public` is pre-wired for the Phase 9 `?cors=1` toggle; Phase 5.1
 * doesn't read or write it (the `DEFAULT 0` in the DDL handles inserts).
 */

/**
 * Upsert a row into `rooms`. Idempotent — repeated mirrors of the same
 * room with a newer `updatedAt` overwrite the timestamp but preserve
 * the `cors_public` flag (via `ON CONFLICT(room) DO UPDATE` clause that
 * only touches `updated_at`).
 */
export async function mirrorRoomToD1(
  db: D1Database,
  room: string,
  updatedAt: number,
): Promise<void> {
  if (!isPublicRoomIndexEntry(room)) return;
  await withRoomsSchema(db, async () => {
    await db
      .prepare(
        'INSERT INTO rooms (room, updated_at) VALUES (?1, ?2) ' +
          'ON CONFLICT(room) DO UPDATE SET updated_at = excluded.updated_at',
      )
      .bind(room, updatedAt)
      .run();
  });
}

/**
 * Upsert many rooms in a single SQL statement — the batched sibling of
 * {@link mirrorRoomToD1}. Migration seeds 1.8M rooms through
 * `PUT /_migrate/seed/:room` + `skipIndex: true`, then the migrator
 * flushes `(room, updatedAt)` pairs in chunks of ~200 through the
 * `PUT /_migrate/bulk-index` route (which calls this helper).
 *
 * One `INSERT … VALUES (?,?),(?,?),…` is ~100× cheaper than N single-
 * row inserts against D1's sqlite primary: each call is one network
 * round-trip, one transaction commit, one WAL fsync. Without this,
 * the full-migration wall-clock ends up D1-bound (~5 h at 100 rps).
 *
 * No-ops cleanly when `entries` is empty — D1 would reject the empty
 * `VALUES ()` clause otherwise. Prepared-statement parameter cap on
 * D1 is **100** (not SQLite's 999) — at two params per entry the safe
 * max is ~49 entries per call. The migrator's `HttpTarget` batches at
 * 50, so the ceiling comes from D1, not this helper. Over-batching
 * lands a generic `500 Internal Server Error` with no actionable
 * detail — see AGENTS.md §14 2026-04-21 for the incident.
 */
export async function bulkMirrorRoomsToD1(
  db: D1Database,
  entries: readonly { readonly room: string; readonly updatedAt: number }[],
): Promise<void> {
  const publicEntries = entries.filter((e) => isPublicRoomIndexEntry(e.room));
  if (publicEntries.length === 0) return;
  await withRoomsSchema(db, async () => {
    const placeholders = publicEntries.map(() => '(?, ?)').join(', ');
    const params: (string | number)[] = [];
    for (const e of publicEntries) {
      params.push(e.room, e.updatedAt);
    }
    await db
      .prepare(
        `INSERT INTO rooms (room, updated_at) VALUES ${placeholders} ` +
          'ON CONFLICT(room) DO UPDATE SET updated_at = excluded.updated_at',
      )
      .bind(...params)
      .run();
  });
}

/** Delete a room row. Safe to call on a room that doesn't exist. */
export async function deleteRoomFromD1(
  db: D1Database,
  room: string,
): Promise<void> {
  await withRoomsSchema(db, async () => {
    await db.prepare('DELETE FROM rooms WHERE room = ?1').bind(room).run();
  });
}

/**
 * Limits of a single read of `rooms`: it stops after this many rows, or
 * after the row whose name brings the running total to this many bytes.
 * Both the row count and the name lengths are chosen by whoever creates
 * rooms, and `/_roomlinks` can grow a name twelvefold when escaping it, so
 * no listing may hold the whole table in memory.
 */
export const PAGE_ROWS = 10_000;
export const PAGE_BYTES = 256 * 1024;

interface PageRow {
  id: number;
  room: string;
  updated_at: number;
  /** Running total of name bytes in this read, this row included. */
  bytes: number;
}

// Name of the room that comes after the row `page`. Rooms sharing one time
// can be more than a page holds (a migration without times stores 0 for
// all), so a tie is walked in rowid order, which is how the time index
// keeps it. `INDEXED BY` and `CROSS JOIN` hold each step to an index seek
// even when the planner's statistics are out of date.
const NEXT_BY_NAME =
  '(SELECT min(room) FROM rooms INDEXED BY sqlite_autoindex_rooms_1 WHERE room > page.room)';
const NEXT_BY_TIME =
  'coalesce((SELECT room FROM rooms INDEXED BY rooms_updated_at ' +
  'WHERE updated_at = page.updated_at AND rowid > page.id ORDER BY rowid ASC LIMIT 1), ' +
  '(SELECT room FROM rooms INDEXED BY rooms_updated_at ' +
  'WHERE updated_at < page.updated_at ORDER BY updated_at DESC, rowid ASC LIMIT 1))';

/**
 * Follow `next` from the start of the table to its end, one bounded read at
 * a time. Each read yields its public rows sorted by `order`; a read whose
 * rows are all hidden still yields (an empty array).
 */
async function* readPages(
  db: D1Database,
  next: string,
  order: string,
): AsyncGenerator<PageRow[], void> {
  const sql =
    'WITH RECURSIVE page(id, room, updated_at, bytes) AS (VALUES (?1, ?2, ?3, 0) UNION ALL ' +
    'SELECT rooms.rowid, rooms.room, rooms.updated_at, bytes + length(CAST(rooms.room AS BLOB)) ' +
    `FROM page CROSS JOIN rooms INDEXED BY sqlite_autoindex_rooms_1 ON rooms.room = ${next} ` +
    `WHERE bytes < ${PAGE_BYTES} LIMIT ${PAGE_ROWS} OFFSET 1) SELECT * FROM page ORDER BY ${order}`;
  let last: PageRow = { id: 0, room: '', updated_at: Number.MAX_VALUE, bytes: 0 };
  for (;;) {
    const { id, room, updated_at } = last;
    // D1's `.all()` guarantees `results: Array<T>` when the query is a
    // SELECT that succeeded. In practice the binding also sets it to an
    // empty array for zero-row responses, so we can read it directly.
    const { results } = await withRoomsSchema(db, () =>
      db.prepare(sql).bind(id, room, updated_at).all<PageRow>(),
    );
    yield results.filter((r) => isPublicRoomIndexEntry(r.room));
    if (results.length < PAGE_ROWS && results.every((r) => r.bytes < PAGE_BYTES)) return;
    last = results.reduce((a, b) => (b.bytes > a.bytes ? b : a));
    // A self-hosted D1 runs inside this process: hand the event loop back
    // before the next read so that the rooms are not starved meanwhile.
    const { promise: yielded, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await yielded;
  }
}

/**
 * Yield all room names in pages, ordered by name. Matches the legacy `KEYS
 * snapshot-*` path per §10.2 — there's no semantic order guarantee in
 * the Redis variant either, but Node's `.sort()` happened to yield
 * ascending bytes. We do the same via `ORDER BY room ASC`.
 */
export async function* listRooms(db: D1Database): AsyncGenerator<string[], void> {
  for await (const rows of readPages(db, NEXT_BY_NAME, 'room ASC')) {
    if (rows.length > 0) yield rows.map((r) => r.room);
  }
}

/**
 * Yield `{room: updated_at}` in pages sorted by `updated_at` desc. The
 * insertion order of each object's keys is what the HTTP
 * route serializes via `JSON.stringify`, which preserves property
 * insertion order for string keys. Matches the legacy
 * `HGETALL timestamps` + desc sort in `src/main.ls`.
 *
 * Every edit rewrites `updated_at`, so between two reads a row can jump
 * over the cursor. When the walk by time needed more than one read, a
 * second walk by name (which edits never change) follows it, and one bit
 * per rowid makes sure each room is yielded exactly once: a room the walk
 * by time did not meet is listed at the end with its new time. A room
 * created while the listing runs may be absent.
 */
export async function* listRoomTimes(
  db: D1Database,
): AsyncGenerator<Record<string, number>, void> {
  const size = await withRoomsSchema(db, () =>
    db.prepare('SELECT coalesce(max(rowid), 0) / 8 + 1 AS size FROM rooms').first<number>('size'),
  );
  const unsent = new Uint8Array(size!).fill(0xff);
  for (const next of [NEXT_BY_TIME, NEXT_BY_NAME]) {
    let reads = 0;
    for await (const rows of readPages(db, next, 'updated_at DESC, room ASC')) {
      reads += 1;
      const out = Object.create(null) as Record<string, number>;
      let empty = true;
      for (const row of rows) {
        const slot = Math.floor(row.id / 8);
        const bit = 1 << row.id % 8;
        if (!(unsent[slot]! & bit)) continue;
        unsent[slot]! ^= bit;
        out[row.room] = row.updated_at;
        empty = false;
      }
      if (!empty) yield out;
    }
    if (reads === 1) return;
  }
}

/**
 * Build one response body out of `pages`, none of which may be empty. Zero
 * or one page gives a plain string. More give a stream in which each pull
 * reads and renders a single page: the client still receives every room,
 * and it is the client that sets the pace. If a read fails the stream
 * errors without ever sending `close`, so a truncated JSON body cannot be
 * parsed as a complete one.
 */
export async function joinPages<T>(
  pages: AsyncIterator<T, void>,
  render: (page: T) => string,
  [open, separator, close]: readonly [string, string, string],
): Promise<string | ReadableStream<Uint8Array>> {
  const first = await pages.next();
  if (first.done) return open + close;
  const second = await pages.next();
  if (second.done) return open + render(first.value) + close;
  const ahead: IteratorResult<T, void>[] = [first, second];
  const encoder = new TextEncoder();
  let before = open;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const page = ahead.shift() ?? (await pages.next());
        if (page.done) {
          controller.enqueue(encoder.encode(close));
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(before + render(page.value)));
        before = separator;
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * HTML-encode a string for safe inclusion in `<a>` href/text. Targets
 * the five mandatory XML characters. That only stops a name from
 * leaving its attribute or text node; keeping it inside its URL is
 * the job of `roomLinkSegment`.
 */
function htmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Every room an index row may refer to. Normally the row is the room's
 * name, but until 0.20261124.0 a WS edit mirrored the storage key
 * (`encodeRoom(name)`) instead, and nothing has rewritten those rows.
 * So `a%20b` may be the room called `a%20b` or the key of `a b`; the
 * table cannot tell them apart, hence both are returned.
 */
function roomsOfRow(row: string): string[] {
  try {
    const decoded = decodeRoom(row);
    if (encodeRoom(decoded) === row) return [row, decoded];
  } catch {
    // Malformed `%` escape, or not a valid name: no room has this key.
  }
  return [row];
}

/**
 * Encode `room` as the single path segment under which it is served.
 * Put into a link as is, `/host` and `\host` point at another site,
 * `a#b`, `a?b` and `%61` at another room, `../a` at another path.
 * `encodeRoomPath` would be too eager here: the pages match names
 * against the URL as spelled (workbook tabs, form data), so whatever a
 * browser leaves bare in a segment stays bare. The one addition is `$`
 * where the sheet page's bootstrap would reject it.
 */
function roomLinkSegment(room: string): string {
  const segment = room.replace(
    /[^\w.~!$&'()*+,;=:@|[\]^-]+/g,
    encodeURIComponent,
  );
  return room.startsWith('=') ? segment : segment.replace(/(?!^)\$/g, '%24');
}

/**
 * Build the HTML `<a>` list body for `GET /_roomlinks`. Keeps the
 * Phase 5 sensible-fix shape (§13 Q1) — legacy returned a JSON array
 * inside a `text/html` response; we render actual anchors so browsers
 * can use the page.
 *
 * Empty-state body is `[]` for oracle-recording byte compatibility —
 * the baseline recording captured the legacy JSON-in-HTML bug exactly
 * once, at empty state, where the legacy body happens to be `[]`. When
 * rooms exist the HTML anchors diverge from the legacy JSON and that's
 * the documented sensible fix. `basepath` is passed through so deploys
 * behind a sub-path router get correct relative links.
 *
 * The text of each anchor is the room its href opens. A row that can be
 * read two ways (`roomsOfRow`) therefore yields two anchors. Names that
 * no URL reaches are skipped: invalid ones (`/_migrate/bulk-index`
 * stores rows unvalidated) and `.`/`..`, which a URL parser treats as
 * dot segments however they are escaped.
 */
export function renderRoomLinks(
  rooms: readonly string[],
  basepath: string,
): string {
  if (rooms.length === 0) return '[]';
  return [...new Set(rooms.flatMap(roomsOfRow))]
    .filter((r) => isValidRoomName(r) && r !== '.' && r !== '..')
    .map((r) => {
      const href = `${basepath}/${htmlEscape(roomLinkSegment(r))}`;
      return `<a href="${href}">${htmlEscape(r)}</a>`;
    })
    .join('');
}
