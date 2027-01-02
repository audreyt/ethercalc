// not Bend: tests of the room's storage, sockets and HTTP through fakes.
import { MAX_COMMAND_UTF8_BYTES, MAX_WS_FRAME_CHARS } from '@ethercalc/shared/messages';
import {
  auditKey,
  chatKey,
  ecellKey,
  logKey,
  STORAGE_KEYS,
  snapshotChunkKey,
} from '@ethercalc/shared/storage-keys';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import type { Env } from '../src/env.ts';
import { computeAuth } from '../src/lib/auth.ts';
import { core } from '../src/lib/sheet-core.ts';
import { ROOM_VISITS_PER_TURN } from '../src/lib/do-dispatch.ts';
import { cellsJsonLimit } from '../src/lib/cells-json.ts';
import { parseCSV } from '../src/lib/csv-parse.ts';
import {
  admitRoom,
  isRoomOnLoan,
  lendRoom,
  liveRoomCount,
  resetLiveRooms,
  LIVE_ROOM_MS, admitSocket, roomsToRecount,
} from '../src/lib/live-rooms.ts';
import { AUDIT_HISTORY_KEEP, CHAT_HISTORY_KEEP } from '../src/lib/seq-store.ts';
import { SheetHold } from '../src/lib/sheet-cache.ts';
import {
  MAX_SIBLING_TURNS,
  MAX_SNAPSHOT_BYTES_IN_FLIGHT,
  setSnapshotBytesInFlightLimit,
  SiblingTurn,
  withSnapshotBody,
} from '../src/lib/snapshot-budget.ts';
import {
  MAX_SNAPSHOT_BYTES,
  SNAPSHOT_CHUNK_BYTES,
  UNSAVED_PREFIX,
} from '../src/lib/snapshot-storage.ts';
import { lifelineTag, PEER_TAG, SOCKET_ID_HEADER } from '../src/lib/ws-lifeline.ts';
import { MAX_MULTI_SHEETS, MAX_MULTI_SHEET_TITLE_LENGTH } from '@ethercalc/shared';
import { RoomDO } from '../src/room.ts';

/**
 * RoomDO unit tests — direct construction with a Map-backed fake storage.
 * Runs in Node environment so istanbul tracks every line. Integration tests
 * that go through the real DO namespace (and exercise SocialCalc command
 * execution end-to-end) live in `room.test.ts` (workers pool).
 *
 * We intentionally stub the HeadlessSpreadsheet methods that we don't want
 * to exercise in Node — loading SocialCalc.js into Node requires the same
 * `new Function` eval scaffold the workers-pool tests use, which has been
 * shown to trigger pool-specific global collisions. For the coverage gate
 * it's enough to prove every branch is hit; the real SocialCalc end-to-end
 * path is proved in `room.test.ts`.
 */

interface FakeStorageRecord {
  map: Map<string, unknown>;
  /** Pending alarm time (ms epoch), or null when disarmed. */
  alarm?: number | null;
}

/** Minimal in-memory DO storage — enough for the behaviors RoomDO exercises. */
function fakeStorage(record: FakeStorageRecord): DurableObjectStorage {
  const m = record.map;
  if (record.alarm === undefined) record.alarm = null;
  const api = {
    async getAlarm(): Promise<number | null> {
      return record.alarm ?? null;
    },
    async setAlarm(scheduledTime: number): Promise<void> {
      record.alarm = scheduledTime;
    },
    async deleteAlarm(): Promise<void> {
      record.alarm = null;
    },
    async get(key: unknown): Promise<unknown> {
      // Support the single-key `get(key)` and the batched
      // `get(keys[])` forms — the chunked-snapshot reader uses the
      // batched form so it can fetch N chunk keys in one hop.
      if (typeof key === 'string') return m.get(key);
      if (Array.isArray(key)) {
        if (key.length > 128) {
          throw new RangeError('get(keys) supports at most 128 keys');
        }
        const out = new Map<string, unknown>();
        for (const k of key) {
          if (m.has(k as string)) out.set(k as string, m.get(k as string));
        }
        return out;
      }
      throw new Error('unexpected get argument shape');
    },
    async put(key: unknown, value: unknown): Promise<void> {
      // Support both the single-key `put(key, value)` and the batched
      // `put(entries)` forms — Phase 11b's #postSeed uses the batched
      // form to stay under the Workers-free-tier 10 ms CPU budget.
      if (typeof key === 'string') {
        m.set(key, value);
        return;
      }
      if (key !== null && typeof key === 'object') {
        const entries = Object.entries(key);
        if (entries.length > 128) {
          throw new RangeError('put(entries) supports at most 128 key-value pairs');
        }
        for (const [k, v] of entries) m.set(k, v);
        return;
      }
      throw new Error('unexpected put argument shape');
    },
    async delete(key: unknown): Promise<boolean | number> {
      // Single-key returns boolean; array form returns number deleted
      // (matching DurableObjectStorage.delete's overload shape).
      if (typeof key === 'string') return m.delete(key);
      if (Array.isArray(key)) {
        if (key.length > 128) {
          throw new RangeError('delete(keys) supports at most 128 keys');
        }
        let n = 0;
        for (const k of key) if (m.delete(k as string)) n += 1;
        return n;
      }
      throw new Error('unexpected delete argument shape');
    },
    async deleteAll(): Promise<void> {
      m.clear();
    },
    async list(opts?: {
      prefix?: string;
      startAfter?: string;
      start?: string;
      end?: string;
      reverse?: boolean;
      limit?: number;
    }): Promise<Map<string, unknown>> {
      const out = new Map<string, unknown>();
      const prefix = opts?.prefix ?? '';
      const startAfter = opts?.startAfter;
      const end = opts?.end;
      let keys = Array.from(m.keys())
        .filter(
          (k) =>
            k.startsWith(prefix) &&
            (startAfter === undefined || k > startAfter) &&
            (end === undefined || k < end),
        )
        .filter((k) => k >= (opts?.start ?? ''))
        .sort();
      if (opts?.reverse) keys.reverse();
      if (opts?.limit !== undefined) keys = keys.slice(0, opts.limit);
      for (const k of keys) out.set(k, m.get(k)!);
      return out;
    },
    async transaction<T>(
      cb: (txn: DurableObjectTransaction) => Promise<T>,
    ): Promise<T> {
      return cb(api as unknown as DurableObjectTransaction);
    },
  };
  return api as unknown as DurableObjectStorage;
}

/**
 * Side-channel augmentation on the fake state — we expose the queue of
 * promises passed to `waitUntil` so tests that want to assert the effect
 * of a `waitUntil`-ed write (e.g. Phase 11b's fire-and-forget D1 mirror
 * in `#postSeed`) can drain it explicitly via {@link drainWaitUntil}.
 */
interface WaitUntilTrack {
  readonly __waitUntilPromises: Promise<unknown>[];
}

function makeState(
  idString: string,
  record: FakeStorageRecord,
): DurableObjectState & WaitUntilTrack {
  const waitUntilPromises: Promise<unknown>[] = [];
  return {
    id: { toString: () => idString } as DurableObjectId,
    storage: fakeStorage(record),
    async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
      return cb();
    },
    // Broadcast handlers (fire-trigger, WS execute) call getWebSockets();
    // with no peers connected in the direct-construction tests, an empty
    // array keeps the broadcast a no-op without needing the hibernation API.
    getWebSockets(): WebSocket[] {
      return [];
    },
    waitUntil(p: Promise<unknown>): void {
      waitUntilPromises.push(p);
    },
    __waitUntilPromises: waitUntilPromises,
  } as unknown as DurableObjectState & WaitUntilTrack;
}

interface PitrStateOptions {
  readonly getBookmarkForTime?: (timestamp: number | Date) => Promise<string>;
  readonly onNextSessionRestoreBookmark?: (bookmark: string) => Promise<string>;
  readonly abort?: (reason?: string) => void;
}

/** Add only the platform PITR methods a test needs to the normal fake state. */
function makePitrState(
  idString: string,
  record: FakeStorageRecord,
  options: PitrStateOptions,
): DurableObjectState & WaitUntilTrack {
  const state = makeState(idString, record);
  if (options.getBookmarkForTime) {
    Object.assign(state.storage, {
      getBookmarkForTime: options.getBookmarkForTime,
    });
  }
  if (options.onNextSessionRestoreBookmark) {
    Object.assign(state.storage, {
      onNextSessionRestoreBookmark: options.onNextSessionRestoreBookmark,
    });
  }
  if (options.abort) Object.assign(state, { abort: options.abort });
  return state;
}

/** Await every promise passed to `state.waitUntil`. */
async function drainWaitUntil(
  state: DurableObjectState & WaitUntilTrack,
): Promise<void> {
  await Promise.all(state.__waitUntilPromises);
}


const FUTURE_SESSION_EXP = Number.MAX_SAFE_INTEGER;

function sessionFor(
  uid: string,
  exp: number = FUTURE_SESSION_EXP,
): string {
  return `session:${uid}:${exp}`;
}
/**
 * WebSocket + state extensions needed for the hibernation-API surface.
 * Node doesn't ship `WebSocketPair` or `state.acceptWebSocket`; we supply
 * an in-memory record of every ws/state primitive so the tests can assert
 * on them.
 */
interface FakeWsLog {
  sent: string[];
  closed?: boolean;
  serializedAttachment?: unknown;
  closeCode?: number;
  closeReason?: string;
}
function makeFakeWs(log: FakeWsLog, attachment?: unknown): WebSocket {
  const record =
    attachment !== null && typeof attachment === 'object'
      ? (attachment as Record<string, unknown>)
      : null;
  const initialAttachment =
    record !== null &&
    typeof record['uid'] === 'string' &&
    typeof record['sessionExp'] === 'number' &&
    !Object.hasOwn(record, 'session')
      ? {
          ...record,
          session: sessionFor(record['uid'], record['sessionExp']),
        }
      : attachment;
  return {
    send(data: string) {
      log.sent.push(data);
    },
    serializeAttachment(value: unknown) {
      log.serializedAttachment = value;
    },
    deserializeAttachment(): unknown {
      return log.serializedAttachment ?? initialAttachment ?? null;
    },
    close(code?: number, reason?: string) {
      log.closed = true;
      if (code !== undefined) log.closeCode = code;
      if (reason !== undefined) log.closeReason = reason;
    },
  } as unknown as WebSocket;
}
interface WsAwareState {
  state: DurableObjectState;
  accepted: WebSocket[];
  peers: WebSocket[];
}
function makeWsAwareState(
  idString: string,
  record: FakeStorageRecord,
  peers: WebSocket[] = [],
): WsAwareState {
  const accepted: WebSocket[] = [];
  const state = {
    id: { toString: () => idString } as DurableObjectId,
    storage: fakeStorage(record),
    async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
      return cb();
    },
    acceptWebSocket(ws: WebSocket) {
      accepted.push(ws);
    },
    getWebSockets(): WebSocket[] {
      return peers;
    },
  } as unknown as DurableObjectState;
  return { state, accepted, peers };
}

function withSessionAuth(
  env: Env,
  revoked: ReadonlySet<string> = new Set(),
  verifications: string[] = [],
): Env {
  return {
    ...env,
    ETHERCALC_AUTH: '1',
    AUTH: {
      idFromName: () => ({}) as DurableObjectId,
      get: () =>
        ({
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as { session?: unknown };
            if (typeof body.session === 'string') verifications.push(body.session);
            if (
              typeof body.session !== 'string' ||
              revoked.has(body.session)
            ) {
              return new Response('Invalid session', { status: 401 });
            }
            const match = /^session:([^:]+):(\d+)$/.exec(body.session);
            if (!match) {
              return new Response('Invalid session', { status: 401 });
            }
            return Response.json({ uid: match[1], exp: Number(match[2]) });
          },
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  };
}

function makeEnv(): Env {
  return withSessionAuth({
    ROOM: makeRoomNamespace(defaultRoomFetch),
  });
}

const PRIVATE_ACL = {
  owner: 'uid-owner',
  readers: ['uid-reader'],
  writers: ['uid-writer'],
};


function markPrivate(record: FakeStorageRecord): void {
  record.map.set(STORAGE_KEYS.metaAccess, 'private');
  record.map.set(STORAGE_KEYS.metaAcl, PRIVATE_ACL);
  record.map.set(STORAGE_KEYS.metaGroup, 'group-private');
}

type RoomFetch = (
  request: Request,
  roomName: string,
) => Response | Promise<Response>;

async function defaultRoomFetch(
  request: Request,
  _roomName: string,
): Promise<Response> {
  if (new URL(request.url).pathname === '/_do/child-snapshot') {
    const raw = await request.json().catch(() => null);
    const parent =
      raw !== null &&
      typeof raw === 'object' &&
      'parent' in raw &&
      typeof raw.parent === 'string'
        ? raw.parent
        : 'parent';
    return Response.json({ created: false, parent }, { status: 201 });
  }
  return new Response('version:1.5\ncell:A1:v:100\n');
}

function makeRoomNamespace(
  roomFetch: RoomFetch,
  roomIds: string[] = [],
): DurableObjectNamespace {
  type NamedId = DurableObjectId & { readonly roomName: string };
  return {
    idFromName(roomName: string): NamedId {
      roomIds.push(roomName);
      return { roomName } as unknown as NamedId;
    },
    get(id: NamedId): DurableObjectStub {
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const request =
            input instanceof Request ? input : new Request(input, init);
          return Promise.resolve(roomFetch(request, id.roomName));
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}

function appendTocRequest(
  roomName: string | null,
  body: unknown,
  uid: string | null = null,
): Request {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (uid !== null) headers.set('X-EC-Uid', uid);
  const query =
    roomName === null ? '' : `?name=${encodeURIComponent(roomName)}`;
  return new Request(`https://do/_do/import-append-toc${query}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/**
 * Build a fake D1Database that records every prepared statement plus
 * bound params. Enough for the rooms-index mirror assertions below.
 */
interface D1Call {
  sql: string;
  params: unknown[];
}
function makeEnvWithDb(calls: D1Call[]): Env {
  const prepare = (sql: string) => {
    const params: unknown[] = [];
    const stmt = {
      bind(...more: unknown[]) {
        params.push(...more);
        return stmt;
      },
      async run() {
        calls.push({ sql, params: [...params] });
        return { success: true };
      },
      async all<T>() {
        calls.push({ sql, params: [...params] });
        return { results: [] as T[], success: true };
      },
    };
    return stmt as unknown as D1PreparedStatement;
  };
  return {
    ROOM: makeRoomNamespace(defaultRoomFetch),
    DB: { prepare } as unknown as D1Database,
  };
}

function makeEnvWithParentAccess(
  parentFetch: (request: Request) => Response | Promise<Response>,
  requests: Request[] = [],
  options: {
    readonly d1Calls?: D1Call[];
    readonly parentIds?: string[];
  } = {},
): Env {
  const env = makeEnvWithDb(options.d1Calls ?? []);
  return withSessionAuth({
    ...env,
    ROOM: makeRoomNamespace(async (request) => {
      requests.push(request.clone() as unknown as Request);
      return parentFetch(request);
    }, options.parentIds),
  });
}

function childSnapshotRequest(
  roomName: string | null,
  body: unknown,
  uid: string | null = 'uid-owner',
): Request {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (uid !== null) headers.set('X-EC-Uid', uid);
  const query =
    roomName === null ? '' : `?name=${encodeURIComponent(roomName)}`;
  return new Request(`https://do/_do/child-snapshot${query}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function operatorRequest(
  path: '/_do/set-parent' | '/_do/backfill-children',
  roomName: string | null,
  body: unknown,
  uid: string | null = 'uid-owner',
  token: string | null = 'migrate-token',
): Request {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (uid !== null) headers.set('X-EC-Uid', uid);
  if (token !== null) headers.set('Authorization', `Bearer ${token}`);
  const query =
    roomName === null ? '' : `?name=${encodeURIComponent(roomName)}`;
  return new Request(`https://do${path}${query}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}


/**
 * Because `#getSpreadsheet` is a truly private field, subclass overrides
 * can't reach it. Instead we patch the module-level `createSpreadsheet`
 * via `vi.mock` at the import level for tests that would otherwise
 * instantiate real SocialCalc. See the two vi.mock blocks below.
 */


const mockCreate = vi.fn<(opts?: unknown) => void>();
const mockExec = vi.fn<(cmd: string) => boolean | void>();
const mockSave = vi.fn<(limit?: number) => string | null>(() => 'SNAP');
const mockSaveDimensions = vi.fn<() => { rows: number; columns: number }>(
  () => ({ rows: 1, columns: 1 }),
);
const mockExportCells = vi.fn<() => Record<string, unknown>>(() => ({ A1: 1 }));
/** When set, `exportSheetData` asks the exporter to use this text ceiling. */
let mockSheetMaxTextChars: number | undefined;
const mockExportCell = vi.fn<(coord: string) => unknown>((coord) =>
  coord === 'A1' ? { v: 1 } : null,
);
const mockExportCSV = vi.fn<() => string>(() => 'a,b\n1,2\n');
/** A single read of a TOC that displays four links; only `/r.1` is typed text. */
const SHOWN_TOC = '#url,#title\n/r.1,Typed\n/r.7,Formula\n/r.8,Format\n/r.9,Blank\n';
function mockShownToc(): void {
  mockExportCSV.mockReturnValueOnce(SHOWN_TOC);
  for (const cell of [
    { datatype: 't', datavalue: '#url' },
    { datatype: 't', datavalue: '/r.1' },
    { datatype: 'f', datavalue: '/r.7' },
    { datatype: 'v', datavalue: 8 },
    null,
  ]) {
    mockExportCell.mockReturnValueOnce(cell);
  }
}
const mockCreateSheetHTML = vi.fn<(limit?: number, confine?: (html: string) => string) => string>(
  () => '<table><tr><td>1</td></tr></table>',
);

const mockFindRefs = vi.fn<() => string[]>(() => []);
const mockAddSibling = vi.fn<(name: string, save: string) => void>();
const mockResetSibling = vi.fn<() => void>();
const mockRecalc = vi.fn<() => void>();
const mockExportUnsaved = vi.fn<() => string | null>(() => null);
/** Holds on to each sheet built, so that none goes before `collectSheets` says so. */
const builtSheets: object[] = [];
const deref = WeakRef.prototype.deref;

/** A different room is used and a GC follows: all sheets built up to now are gone. */
function collectSheets(): void {
  new SheetHold().get();
  const collected = new Set<unknown>(builtSheets);
  const spy = vi.spyOn(WeakRef.prototype, 'deref');
  spy.mockImplementation(function (this: WeakRef<object>) {
    const target = deref.call(this);
    return collected.has(target) ? undefined : target;
  });
  onTestFinished(() => spy.mockRestore());
}

vi.mock('@ethercalc/socialcalc-headless', () => ({
  HeadlessSpreadsheet: class MockSS {},
  ExportSizeError: class ExportSizeError extends Error {},
  HtmlSizeError: class HtmlSizeError extends Error {},
  MAX_SHEET_FORMULA_CHARS: 8,
  createSpreadsheet: (opts?: unknown) => {
    mockCreate(opts);
    const sheet = {
      // `.call(this)` records which sheet instance served the call
      // (`mock.contexts`), for tests about the DO's cached sheet.
      executeCommand(this: unknown, cmd: string, _undo?: boolean, beforeRecalc?: () => boolean) {
        if (mockExec.call(this, cmd) === false) return false;
        beforeRecalc?.();
        return true;
      },
      createSpreadsheetSave: (limit?: number) => mockSave(limit),
      saveDimensions: () => mockSaveDimensions(),
      exportCells: () => mockExportCells(),
      exportCell: (coord: string) => mockExportCell(coord),
      exportGrid(this: unknown) {
        return parseCSV(mockExportCSV.call(this));
      },
      exportSheetData: () => ({
        cells: mockExportCells(),
        valueformats: [],
        cellformats: [],
        attribs: {},
        maxTextChars: mockSheetMaxTextChars,
      }),
      findCrossSheetRefs: () => mockFindRefs(),
      resetSiblingSheets: () => mockResetSibling(),
      addSiblingSheet: (name: string, save: string) => mockAddSibling(name, save),
      recalc: () => mockRecalc(),
      createSheetHTML: (limit?: number, confine?: (html: string) => string) =>
        mockCreateSheetHTML(limit, confine),
      exportUnsaved: () => mockExportUnsaved(),
    };
    builtSheets.push(sheet);
    return sheet;
  },
}));

vi.mock('../src/lib/xlsx-import.ts', () => ({
  textRowsToLoadClipboardCommand: (rows: readonly (readonly string[])[]) => {
    const g = globalThis as {
      __loadClipboardForceNull?: boolean;
      __loadClipboardHuge?: boolean;
    };
    if (g.__loadClipboardForceNull) return null;
    if (g.__loadClipboardHuge) return `set A1 text t ${'x'.repeat(200_000)}`;
    return `loadclipboard ${JSON.stringify(rows)}`;
  },
}));
async function appendTocTwoPhase(
  targetRoom: RoomDO,
  name: string | null,
  titles: unknown[],
  uid: string | null = null,
  requestId: string = "req-test",
): Promise<{ reserve: Response; commit: Response | null }> {
  const reserve = await targetRoom.fetch(
    appendTocRequest(
      name,
      {
        phase: "reserve",
        requestId,
        sheets: titles.map((t) => (typeof t === "object" && t !== null && "title" in t ? t : { title: t })),
      },
      uid ?? undefined,
    ),
  );
  if (reserve.status !== 201) {
    return { reserve, commit: null };
  }
  const commit = await targetRoom.fetch(
    appendTocRequest(
      name,
      {
        phase: "commit",
        requestId,
      },
      uid ?? undefined,
    ),
  );
  return { reserve, commit };
}



describe('RoomDO (unit, direct construction)', () => {
  let record: FakeStorageRecord;
  let room: RoomDO;

  beforeEach(() => {
    record = { map: new Map() };
    room = new RoomDO(makeState('abc123', record), makeEnv());
    mockExec.mockClear();
    mockSave.mockClear();
    mockExportCells.mockClear();
    mockSheetMaxTextChars = undefined;
    mockExportCell.mockClear();
    mockExportCSV.mockClear();
    mockCreateSheetHTML.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ping echoes id and name plus a stable per-instance nonce', async () => {
    const first = await room.fetch(new Request('https://do/_do/ping?name=gamma'));
    const second = await room.fetch(new Request('https://do/_do/ping?name=gamma'));
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      id: string;
      name: string;
      nonce: string;
    };
    const secondBody = (await second.json()) as {
      id: string;
      name: string;
      nonce: string;
    };
    expect(firstBody).toEqual({
      id: 'abc123',
      name: 'gamma',
      nonce: expect.any(String),
    });
    expect(secondBody.nonce).toBe(firstBody.nonce);
  });

  it('ping nonce changes when a new RoomDO instance is constructed', async () => {
    const first = await room.fetch(new Request('https://do/_do/ping'));
    const replacement = new RoomDO(
      makeState('abc123', { map: new Map() }),
      makeEnv(),
    );
    const second = await replacement.fetch(new Request('https://do/_do/ping'));
    const firstBody = (await first.json()) as { nonce: string };
    const secondBody = (await second.json()) as { nonce: string };
    expect(secondBody.nonce).not.toBe(firstBody.nonce);
  });

  it('ping with no name yields a null name field', async () => {
    const res = await room.fetch(new Request('https://do/_do/ping'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      name: string | null;
      nonce: string;
    };
    expect(body.name).toBeNull();
    expect(body.nonce).toEqual(expect.any(String));
  });

  it('POST /_do/pitr-restore returns 501 without platform bookmark APIs', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ bookmark: 'target' }),
      }),
    );
    expect(res.status).toBe(501);
    expect(await res.text()).toBe('PITR is unavailable on this deployment');
  });

  it('POST /_do/pitr-restore rejects malformed and invalid JSON bodies', async () => {
    const state = makePitrState('pitr-invalid', record, {
      getBookmarkForTime: async () => 'resolved',
      onNextSessionRestoreBookmark: async () => 'undo',
    });
    const pitrRoom = new RoomDO(state, makeEnv());
    const malformed = await pitrRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: '{',
      }),
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).toBe('body must be valid JSON');

    const invalid = await pitrRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: '{}',
      }),
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toBe('send exactly one of {bookmark} or {at}');
  });

  it('dry-run resolves an at timestamp without scheduling recovery or abort', async () => {
    const getBookmarkForTime = vi.fn(async (_timestamp: number | Date) => 'resolved');
    const onNextSessionRestoreBookmark = vi.fn(async (_bookmark: string) => 'undo');
    const abort = vi.fn();
    const state = makePitrState('pitr-dry-at', record, {
      getBookmarkForTime,
      onNextSessionRestoreBookmark,
      abort,
    });
    const pitrRoom = new RoomDO(state, makeEnv());
    const res = await pitrRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ at: 1234, dryRun: true }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dryRun: true, bookmark: 'resolved' });
    expect(getBookmarkForTime).toHaveBeenCalledWith(1234);
    expect(onNextSessionRestoreBookmark).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
  });

  it('dry-run probes time lookup before echoing a supplied bookmark', async () => {
    const getBookmarkForTime = vi.fn(async (_timestamp: number | Date) => 'probe');
    const onNextSessionRestoreBookmark = vi.fn(async (_bookmark: string) => 'undo');
    const state = makePitrState('pitr-dry-bookmark', record, {
      getBookmarkForTime,
      onNextSessionRestoreBookmark,
    });
    const pitrRoom = new RoomDO(state, makeEnv());
    const res = await pitrRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ bookmark: 'direct', dryRun: true }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dryRun: true, bookmark: 'direct' });
    expect(getBookmarkForTime).toHaveBeenCalledOnce();
    expect(getBookmarkForTime).toHaveBeenCalledWith(expect.any(Number));
    expect(onNextSessionRestoreBookmark).not.toHaveBeenCalled();
  });

  it('returns 400 when timestamp resolution or restore scheduling rejects', async () => {
    const resolverRoom = new RoomDO(
      makePitrState('pitr-resolve-error', record, {
        getBookmarkForTime: async () => {
          throw new Error('outside retention');
        },
        onNextSessionRestoreBookmark: async () => 'undo',
      }),
      makeEnv(),
    );
    const resolverRes = await resolverRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ at: 1234 }),
      }),
    );
    expect(resolverRes.status).toBe(400);
    expect(await resolverRes.text()).toBe('PITR target is unavailable');

    const schedulerRoom = new RoomDO(
      makePitrState('pitr-schedule-error', record, {
        getBookmarkForTime: async () => 'resolved',
        onNextSessionRestoreBookmark: async () => {
          throw new Error('expired bookmark');
        },
      }),
      makeEnv(),
    );
    const schedulerRes = await schedulerRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ bookmark: 'expired' }),
      }),
    );
    expect(schedulerRes.status).toBe(400);
    expect(await schedulerRes.text()).toBe('PITR target is unavailable');
  });

  it('maps the exact local-workerd PITR error to 501 at either platform call', async () => {
    const unsupported = (): Error =>
      new Error(
        "This Durable Object's storage back-end does not implement point-in-time recovery.",
      );
    const resolverRoom = new RoomDO(
      makePitrState('pitr-local-resolve', record, {
        getBookmarkForTime: async () => {
          throw unsupported();
        },
        onNextSessionRestoreBookmark: async () => 'undo',
      }),
      makeEnv(),
    );
    const resolverRes = await resolverRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ at: 1234, dryRun: true }),
      }),
    );
    expect(resolverRes.status).toBe(501);
    expect(await resolverRes.text()).toBe(
      'PITR is unavailable on this deployment',
    );

    const schedulerRoom = new RoomDO(
      makePitrState('pitr-local-schedule', record, {
        getBookmarkForTime: async () => 'resolved',
        onNextSessionRestoreBookmark: async () => {
          throw unsupported();
        },
      }),
      makeEnv(),
    );
    const schedulerRes = await schedulerRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ bookmark: 'target' }),
      }),
    );
    expect(schedulerRes.status).toBe(501);
    expect(await schedulerRes.text()).toBe(
      'PITR is unavailable on this deployment',
    );
  });

  it('returns target and undo bookmarks before scheduling one instance abort', async () => {
    vi.useFakeTimers();
    const onNextSessionRestoreBookmark = vi.fn(async (_bookmark: string) => 'undo');
    const abort = vi.fn();
    const state = makePitrState('pitr-apply', record, {
      getBookmarkForTime: async () => 'resolved',
      onNextSessionRestoreBookmark,
      abort,
    });
    const pitrRoom = new RoomDO(state, makeEnv());
    const res = await pitrRoom.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ bookmark: 'target' }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bookmark: string;
      undoBookmark: string;
      nonce: string;
    };
    expect(body).toEqual({
      bookmark: 'target',
      undoBookmark: 'undo',
      nonce: expect.any(String),
    });
    expect(onNextSessionRestoreBookmark).toHaveBeenCalledWith('target');
    expect(abort).not.toHaveBeenCalled();
    expect(state.__waitUntilPromises).toHaveLength(1);
    await vi.runAllTimersAsync();
    await drainWaitUntil(state);
    expect(abort).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledWith('PITR restore scheduled');
  });

  it('POST /_do/pitr-touch leaves an empty restore empty', async () => {
    const d1Calls: D1Call[] = [];
    record.alarm = 1234;
    const state = makeState('pitr-touch-empty', record);
    const pitrRoom = new RoomDO(state, makeEnvWithDb(d1Calls));
    const res = await pitrRoom.fetch(
      new Request('https://do/_do/pitr-touch?name=empty-room', {
        method: 'POST',
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ exists: false });
    expect(record.map.has(STORAGE_KEYS.metaUpdatedAt)).toBe(false);
    expect(record.alarm).toBeNull();
    expect(
      d1Calls.find((call) => call.sql.includes('DELETE FROM rooms'))?.params,
    ).toEqual(['empty-room']);
  });

  it.each([
    ['single-key', STORAGE_KEYS.snapshot, 'save'],
    ['chunked', STORAGE_KEYS.snapshotMeta, { chunks: 1 }],
  ] as const)(
    'POST /_do/pitr-touch finalizes an existing %s snapshot',
    async (_label, key, value) => {
      const d1Calls: D1Call[] = [];
      record.map.set(key, value);
      const state = makeState('pitr-touch-existing', record);
      const pitrRoom = new RoomDO(state, makeEnvWithDb(d1Calls));
      const before = Date.now();
      const res = await pitrRoom.fetch(
        new Request('https://do/_do/pitr-touch?name=restored-room', {
          method: 'POST',
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        exists: boolean;
        updatedAt: number;
      };
      expect(body.exists).toBe(true);
      expect(body.updatedAt).toBeGreaterThanOrEqual(before);
      expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toBe(body.updatedAt);
      const roomsCall = d1Calls.find((call) =>
        call.sql.includes('INSERT INTO rooms'),
      );
      expect(roomsCall?.params).toEqual(['restored-room', body.updatedAt]);
      expect(record.alarm).not.toBeNull();
    },
  );

  it('unknown path returns 501', async () => {
    const res = await room.fetch(new Request('https://do/anything'));
    expect(res.status).toBe(501);
    expect(await res.text()).toBe('Not implemented');
  });

  it('denies anonymous access to every private /_do route before dispatch', async () => {
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-save');
    const routes = [
      ['GET', '/_do/snapshot'],
      ['PUT', '/_do/snapshot'],
      ['GET', '/_do/log'],
      ['POST', '/_do/commands'],
      ['DELETE', '/_do/all'],
      ['GET', '/_do/exists'],
      ['GET', '/_do/cells'],
      ['GET', '/_do/cells/A1'],
      ['GET', '/_do/html'],
      ['GET', '/_do/csv'],
      ['GET', '/_do/csv.json'],
      ['GET', '/_do/md'],
      ['GET', '/_do/xlsx'],
      ['GET', '/_do/ods'],
      ['GET', '/_do/fods'],
      ['GET', '/_do/sheet-data'],
      ['POST', '/_do/rename'],
      ['POST', '/_do/install'],
      ['POST', '/_do/clone'],
      ['POST', '/_do/seed'],
      ['POST', '/_do/snapshot-chunk?seq=0&chunks=1'],
      ['GET', '/_do/ws'],
      ['GET', '/_do/ws-lifeline'],
    ] as const;

    for (const [method, path] of routes) {
      const init: RequestInit = { method };
      if (method === 'PUT' || method === 'POST') init.body = '{}';
      const response = await room.fetch(
        new Request(`https://do${path}`, init),
      );
      expect(response.status, `${method} ${path}`).toBe(403);
    }
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('private-save');
  });

  it('exempts worker-internal operator paths from the private gate', async () => {
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-save');

    // /_do/ping carries no sheet content and is polled anonymously by
    // the PITR restore route to observe the instance-nonce swap — a 403
    // here would turn every private-room restore into a false failure.
    const ping = await room.fetch(new Request('https://do/_do/ping?name=r'));
    expect(ping.status).toBe(200);
    const pingBody = (await ping.json()) as { nonce: string };
    expect(pingBody.nonce).not.toBe('');

    // The pitr routes are reachable only through the deployment-operator
    // bearer at the worker (operator authority ≥ owner). On the fake
    // storage PITR is unavailable — the point is the gate does not 403.
    const restore = await room.fetch(
      new Request('https://do/_do/pitr-restore', {
        method: 'POST',
        body: JSON.stringify({ at: Date.now() }),
      }),
    );
    expect([409, 501]).toContain(restore.status);

    const touch = await room.fetch(
      new Request('https://do/_do/pitr-touch?name=r', { method: 'POST' }),
    );
    expect(touch.status).toBe(200);
    expect(await touch.json()).toEqual({
      exists: true,
      updatedAt: expect.any(Number),
    });

    // The public compatibility route authenticates ETHERCALC_KEY before
    // dispatch; the scheduled handler reaches the DO through its binding.
    const fire = await room.fetch(
      new Request('https://do/_do/fire-trigger?cell=A1', { method: 'POST' }),
    );
    expect(fire.status).toBe(200);
  });

  it('keeps a restored private room out of the rooms index on pitr-touch', async () => {
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-save');
    const d1Calls: D1Call[] = [];
    const privRoom = new RoomDO(
      makeState('pitr-touch-private', record),
      makeEnvWithDb(d1Calls),
    );

    const res = await privRoom.fetch(
      new Request('https://do/_do/pitr-touch?name=priv', { method: 'POST' }),
    );

    expect(res.status).toBe(200);
    const roomsInsert = d1Calls.find((c) =>
      c.sql.startsWith('INSERT INTO rooms'),
    );
    expect(roomsInsert).toBeUndefined();
    expect(
      d1Calls.find((call) => call.sql.includes('DELETE FROM rooms'))?.params,
    ).toEqual(['priv']);
  });

  it('keeps a restored managed child out of the rooms index on pitr-touch', async () => {
    record.map.set(STORAGE_KEYS.metaParent, 'parent');
    record.map.set(STORAGE_KEYS.snapshot, 'child-save');
    const d1Calls: D1Call[] = [];
    const childRoom = new RoomDO(
      makeState('pitr-touch-child', record),
      makeEnvWithDb(d1Calls),
    );

    const res = await childRoom.fetch(
      new Request('https://do/_do/pitr-touch?name=parent.1', {
        method: 'POST',
      }),
    );

    expect(res.status).toBe(200);
    expect(
      d1Calls.find((call) => call.sql.includes('DELETE FROM rooms'))?.params,
    ).toEqual(['parent.1']);
    expect(
      d1Calls.find((call) => call.sql.startsWith('INSERT INTO rooms')),
    ).toBeUndefined();
  });

  it('keeps a managed child out of the rooms index after a command write', async () => {
    const childRecord: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
    };
    const d1Calls: D1Call[] = [];
    const childRoom = new RoomDO(
      makeState('command-child', childRecord),
      makeEnvWithParentAccess(
        () =>
          Response.json({
            isPrivate: false,
            canRead: true,
            canWrite: true,
          }),
        [],
        { d1Calls },
      ),
    );

    const response = await childRoom.fetch(
      new Request('https://do/_do/commands?name=parent.1', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: 'set A1 value n 1',
      }),
    );

    expect(response.status).toBe(202);
    expect(d1Calls.find((call) => call.sql.startsWith('INSERT INTO rooms'))).toBeUndefined();
  });

  it('does not mirror a private child or malformed-access room after a command write', async () => {
    for (const [label, entries] of [
      [
        'private',
        [
          [STORAGE_KEYS.metaAccess, 'private'],
          [STORAGE_KEYS.metaAcl, PRIVATE_ACL],
        ],
      ],
      ['malformed', [[STORAGE_KEYS.metaAccess, 'reserved']]],
    ] as const) {
      const childRecord: FakeStorageRecord = {
        map: new Map<string, unknown>(entries as ReadonlyArray<readonly [string, unknown]>),
      };
      const d1Calls: D1Call[] = [];
      const childRoom = new RoomDO(
        makeState(`nonpublic-command-${label}`, childRecord),
        makeEnvWithParentAccess(
          () =>
            Response.json({
              isPrivate: false,
              canRead: true,
              canWrite: true,
            }),
          [],
          { d1Calls },
        ),
      );
      const response = await childRoom.fetch(
        new Request(`https://do/_do/commands?name=nonpublic-${label}`, {
          method: 'POST',
          headers: { 'X-EC-Uid': 'uid-owner' },
          body: 'set A1 value n 1',
        }),
      );
      expect(response.status).toBe(label === 'private' ? 202 : 403);
      expect(d1Calls.find((call) => call.sql.startsWith('INSERT INTO rooms'))).toBeUndefined();
    }
  });
  it('enforces private owner, reader, and writer roles', async () => {
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-save');

    const ownerRead = await room.fetch(
      new Request('https://do/_do/snapshot', {
        headers: { 'X-EC-Uid': 'uid-owner' },
      }),
    );
    const readerRead = await room.fetch(
      new Request('https://do/_do/snapshot', {
        headers: { 'X-EC-Uid': 'uid-reader' },
      }),
    );
    const writerRead = await room.fetch(
      new Request('https://do/_do/snapshot', {
        headers: { 'X-EC-Uid': 'uid-writer' },
      }),
    );
    const readerWrite = await room.fetch(
      new Request('https://do/_do/snapshot', {
        method: 'PUT',
        headers: { 'X-EC-Uid': 'uid-reader' },
        body: 'reader-write',
      }),
    );
    const writerWrite = await room.fetch(
      new Request('https://do/_do/snapshot', {
        method: 'PUT',
        headers: { 'X-EC-Uid': 'uid-writer' },
        body: 'writer-write',
      }),
    );

    expect(ownerRead.status).toBe(200);
    expect(readerRead.status).toBe(200);
    expect(writerRead.status).toBe(403);
    expect(readerWrite.status).toBe(403);
    expect(writerWrite.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('writer-write');
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
    expect(record.map.get(STORAGE_KEYS.metaGroup)).toBe('group-private');
  });

  it('reports the exact read and write capabilities for private room entry', async () => {
    markPrivate(record);

    const access = async (uid?: string): Promise<Response> =>
      room.fetch(
        new Request('https://do/_do/access', {
          ...(uid === undefined ? {} : { headers: { 'X-EC-Uid': uid } }),
        }),
      );

    await expect(access()).resolves.toMatchObject({ status: 200 });
    await expect(access('uid-owner')).resolves.toMatchObject({ status: 200 });
    await expect(access('uid-reader')).resolves.toMatchObject({ status: 200 });
    await expect(access('uid-writer')).resolves.toMatchObject({ status: 200 });
    await expect(access('uid-outsider')).resolves.toMatchObject({ status: 200 });

    await expect((await access()).json()).resolves.toMatchObject({
      isPrivate: true,
      canRead: false,
      canWrite: false,
      parented: false,
    });
    await expect((await access('uid-owner')).json()).resolves.toMatchObject({
      isPrivate: true,
      canRead: true,
      canWrite: true,
    });
    await expect((await access('uid-reader')).json()).resolves.toMatchObject({
      isPrivate: true,
      canRead: true,
      canWrite: false,
    });
    await expect((await access('uid-writer')).json()).resolves.toMatchObject({
      isPrivate: true,
      canRead: false,
      canWrite: true,
    });
    await expect((await access('uid-outsider')).json()).resolves.toMatchObject({
      isPrivate: true,
      canRead: false,
      canWrite: false,
    });
  });

  it('DELETE /_do/all by the owner leaves a private tombstone', async () => {
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-save');
    record.map.set(logKey(0), 'cmd');
    const res = await room.fetch(
      new Request('https://do/_do/all', {
        method: 'DELETE',
        headers: { 'X-EC-Uid': 'uid-owner' },
      }),
    );
    expect(res.status).toBe(201);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.map.has(logKey(0))).toBe(false);
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
    expect(record.map.get(STORAGE_KEYS.metaGroup)).toBe('group-private');
    expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toEqual(expect.any(Number));
    expect(record.alarm ?? null).toBeNull();
  });

  it('POST /_do/seed by a writer preserves the private access trio', async () => {
    markPrivate(record);
    const res = await room.fetch(
      new Request('https://do/_do/seed', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-writer' },
        body: JSON.stringify({ snapshot: 'S', updatedAt: 5 }),
      }),
    );
    expect(res.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
    expect(record.map.get(STORAGE_KEYS.metaGroup)).toBe('group-private');
  });

  it('POST /_do/install by a writer preserves the private access trio', async () => {
    markPrivate(record);
    const res = await room.fetch(
      new Request('https://do/_do/install', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-writer' },
        body: JSON.stringify({ snapshot: 'SAVE' }),
      }),
    );
    expect(res.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
    expect(record.map.get(STORAGE_KEYS.metaGroup)).toBe('group-private');
  });

  it('GET /_do/snapshot returns 404 when snapshot unset', async () => {
    const res = await room.fetch(new Request('https://do/_do/snapshot'));
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('');
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
  });

  it('GET /_do/workbook-kind classifies a room without a snapshot as absent', async () => {
    const res = await room.fetch(new Request('https://do/_do/workbook-kind'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'absent' });
    expect(mockExportCell).not.toHaveBeenCalled();
  });

  it('GET /_do/workbook-kind classifies an ordinary snapshot as single', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'save-text');
    mockExportCell
      .mockReturnValueOnce({ datavalue: 'ordinary' })
      .mockReturnValueOnce({ datavalue: 'heading' })
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(null);
    const res = await room.fetch(new Request('https://do/_do/workbook-kind'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'single' });
  });

  it('GET /_do/workbook-kind requires both TOC header cells', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'save-text');
    mockExportCell
      .mockReturnValueOnce({ datavalue: '#url' })
      .mockReturnValueOnce({ datavalue: 'wrong' })
      .mockReturnValueOnce({ datavalue: '#url' })
      .mockReturnValueOnce({ datavalue: 'wrong' });
    const res = await room.fetch(new Request('https://do/_do/workbook-kind'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'single' });
  });

  it('GET /_do/workbook-kind recognizes a migrated TOC header in row 1', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'save-text');
    mockExportCell
      .mockReturnValueOnce({ datavalue: '#url' })
      .mockReturnValueOnce({ datavalue: '#title' });
    const res = await room.fetch(new Request('https://do/_do/workbook-kind'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'multi' });
  });

  it('GET /_do/workbook-kind recognizes the cold-room TOC header in row 2', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'save-text');
    mockExportCell
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ datavalue: '#url' })
      .mockReturnValueOnce({ datavalue: '#title' });
    const res = await room.fetch(new Request('https://do/_do/workbook-kind'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: 'multi' });
  });

  it('PUT /_do/snapshot stores body, returns 201 OK', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/snapshot', {
        method: 'PUT',
        body:
          'socialcalc:version:1.5\nsheet:c:1:r:1:tvf:1\ncell:A1:t:hi',
      }),
    );
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('OK');
    expect(record.map.get(STORAGE_KEYS.snapshot)).toContain('cell:A1:t:hi');
    expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toEqual(expect.any(Number));
  });

  it.each([
    ['declared dimensions', 'socialcalc:version:1.5\nsheet:c:702:r:1048576:tvf:1\n'],
    ['formula text', 'cell:A1:vtf:n:15:1+2+3+4+5\nsheet:c:1:r:1\n'],
  ])('PUT /_do/snapshot rejects oversized %s atomically', async (_what, body) => {
    const res = await room.fetch(
      new Request('https://do/_do/snapshot', { method: 'PUT', body }),
    );
    expect(res.status).toBe(413);
    expect(await res.text()).toBe('snapshot exceeds sheet limits');
    expect(record.map.size).toBe(0);
  });

  it('PUT /_do/snapshot rejects coordinates outside its declared dimensions', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/snapshot', {
        method: 'PUT',
        body: 'socialcalc:version:1.5\nsheet:c:2:r:2:tvf:1\ncell:ZZ100000:t:hi\n',
      }),
    );
    expect(res.status).toBe(413);
    expect(record.map.size).toBe(0);
  });

  it('GET /_do/snapshot returns stored body after PUT', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'save-text');
    const res = await room.fetch(new Request('https://do/_do/snapshot'));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('save-text');
  });

  it('GET /_do/snapshot streams chunked snapshots via ReadableStream', async () => {
    // Simulate a prior chunked write: meta + three chunk keys. The
    // handler must walk them in-order and stitch the bytes back so a
    // reader sees the concatenated save.
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 3 });
    record.map.set(snapshotChunkKey(0), 'alpha-');
    record.map.set(snapshotChunkKey(1), 'beta-');
    record.map.set(snapshotChunkKey(2), 'gamma');
    const res = await room.fetch(new Request('https://do/_do/snapshot'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('alpha-beta-gamma');
  });

  it('GET /_do/snapshot stream surfaces a missing-chunk error', async () => {
    // Writer contract guarantees every chunk exists when meta is
    // present. A gap implies corruption, so the stream must fail loud
    // rather than silently truncate.
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 2 });
    record.map.set(snapshotChunkKey(0), 'alpha');
    // chunk 1 absent on purpose
    const res = await room.fetch(new Request('https://do/_do/snapshot'));
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow(/snapshot chunk 1 missing/);
  });

  it('GET /_do/snapshot stream fails when the save is replaced mid-download', async () => {
    // The reader paces the stream, and chunk keys are reused by every
    // save. A response admitted for one save must not go on to serve a
    // later one (e.g. after the reader's session was revoked).
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 4, bytes: 24 });
    record.map.set(STORAGE_KEYS.metaUpdatedAt, 1);
    for (let i = 0; i < 4; i++) record.map.set(snapshotChunkKey(i), 'before');
    const res = await room.fetch(new Request('https://do/_do/snapshot'));
    expect(res.headers.get('Content-Length')).toBe('24');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe('before');
    // The reader stalls here while the room is saved again.
    record.map.set(STORAGE_KEYS.metaUpdatedAt, 2);
    for (let i = 0; i < 4; i++) record.map.set(snapshotChunkKey(i), 'after');
    const received: string[] = [];
    const drain = async (): Promise<void> => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        received.push(decoder.decode(value));
      }
    };
    await expect(drain()).rejects.toThrow(/snapshot changed during download/);
    expect(received).not.toContain('after');
  });

  it('PUT /_do/snapshot clears prior log/audit/chat/ecell', async () => {
    record.map.set(logKey(0), 'set A1 value n 1');
    record.map.set(auditKey(0), 'set A1 value n 1');
    record.map.set(chatKey(0), 'hi');
    record.map.set(ecellKey('alice'), 'B2');
    const res = await room.fetch(
      new Request('https://do/_do/snapshot', { method: 'PUT', body: 'snap' }),
    );
    expect(res.status).toBe(201);
    expect(record.map.has(logKey(0))).toBe(false);
    expect(record.map.has(chatKey(0))).toBe(false);
    expect(record.map.has(ecellKey('alice'))).toBe(false);
  });

  it('GET /_do/log returns {log,chat} arrays', async () => {
    record.map.set(logKey(0), 'cmd-1');
    record.map.set(logKey(1), 'cmd-2');
    record.map.set(chatKey(0), 'hello');
    const res = await room.fetch(new Request('https://do/_do/log'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { log: string[]; chat: string[] };
    expect(body.log).toEqual(['cmd-1', 'cmd-2']);
    expect(body.chat).toEqual(['hello']);
  });

  it('POST /_do/commands with empty body is a no-op 202 with an empty body', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: '' }),
    );
    expect(res.status).toBe(202);
    // Pin the empty response body — StringLiteral → "Stryker was here!"
    // on room.ts:307 would otherwise leak a garbage body to the client.
    expect(await res.text()).toBe('');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('POST /_do/commands rejects declared-dimension expansion before execution', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'set sheet lastrow 200001',
      }),
    );
    expect(res.status).toBe(413);
    expect(await res.text()).toBe('command exceeds sheet limits');
    expect(mockExec).not.toHaveBeenCalled();
    expect(record.map.size).toBe(0);
  });

  it('POST /_do/commands charges whole-sheet verbs for the cells the engine holds', async () => {
    // attribs are empty here, so the declared area is 1x1: only the live
    // cell count can tell the preflight how much each `copy` walks.
    const cells = Object.fromEntries(
      Array.from({ length: 1000 }, (_, index) => [`A${index + 1}`, 1]),
    );
    const copies = (count: number) => Array<string>(count).fill('copy A1 all').join('\n');
    mockExportCells.mockReturnValueOnce(cells);
    const rejected = await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: copies(2001) }),
    );
    expect(rejected.status).toBe(413);
    expect(await rejected.text()).toBe('command exceeds sheet limits');
    expect(mockExec).not.toHaveBeenCalled();
    expect(record.map.size).toBe(0);

    mockExportCells.mockReturnValueOnce(cells);
    const accepted = await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: copies(2000) }),
    );
    expect(accepted.status).toBe(202);
    expect(mockExec).toHaveBeenCalledTimes(1);
  });

  it('POST /_do/commands charges whole-sheet verbs for what the stored snapshot holds', async () => {
    // The mocked engine reports one cell and no dimensions; the saved area
    // and named range are only visible in the snapshot.
    const snapshot = 'socialcalc:version:1.5\nsheet:c:1:r:999:tvf:1\nname:TOTAL::A1\n';
    record.map.set(STORAGE_KEYS.snapshot, snapshot);
    const copies = (count: number) => Array<string>(count).fill('copy A1 all').join('\n');
    const rejected = await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: copies(2001) }),
    );
    expect(rejected.status).toBe(413);
    expect(await rejected.text()).toBe('command exceeds sheet limits');
    expect(mockExec).not.toHaveBeenCalled();
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe(snapshot);

    const accepted = await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: copies(2000) }),
    );
    expect(accepted.status).toBe(202);
    expect(mockExec).toHaveBeenCalledTimes(1);
  });

  it('rejects a command that stretches the canonical sheet before serializing it', async () => {
    // 200_000 rows x 2 columns: each axis is legal alone, the save is not.
    mockSaveDimensions.mockReturnValueOnce({ rows: 200_000, columns: 2 });
    const rejected = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set B width 20',
    }));
    expect(rejected.status).toBe(413);
    expect(await rejected.text()).toBe('command exceeds sheet limits');
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(mockSave).not.toHaveBeenCalled();
    expect(record.map.size).toBe(0);

    // The mutated sheet was dropped, and an exactly-full rectangle still saves.
    mockSaveDimensions.mockReturnValueOnce({ rows: 200_000, columns: 1 });
    const retry = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set A1 value n 2',
    }));
    expect(retry.status).toBe(202);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(record.map.get(logKey(0))).toBe('set A1 value n 2');
  });

  it('holds an existing oversized sheet to its own area before serializing', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'sheet:c:500:r:500\ncell:SF500:t:old\n');
    mockSaveDimensions.mockReturnValueOnce({ rows: 500, columns: 500 });
    const kept = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set A1 value n 1',
    }));
    expect(kept.status).toBe(202);

    mockSave.mockClear();
    mockSaveDimensions.mockReturnValueOnce({ rows: 501, columns: 500 });
    const grown = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set 501 height 20',
    }));
    expect(grown.status).toBe(413);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('rejects edits against a previously stored snapshot with inconsistent dimensions', async () => {
    const snapshot = 'socialcalc:version:1.5\nsheet:c:2:r:2:tvf:1\ncell:ZZ100000:t:hi\n';
    record.map.set(STORAGE_KEYS.snapshot, snapshot);
    const res = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set A1 value n 1',
    }));
    expect(res.status).toBe(413);
    expect(mockExec).not.toHaveBeenCalled();
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe(snapshot);
  });

  it('rejects an invalid post-command snapshot without persisting the command', async () => {
    mockSave.mockReturnValueOnce(
      'socialcalc:version:1.5\nsheet:c:2:r:2:tvf:1\ncell:ZZ100000:t:hi\n',
    );
    const rejected = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set A1 value n 1',
    }));
    expect(rejected.status).toBe(413);
    expect(await rejected.text()).toBe('command exceeds sheet limits');
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.map.has(logKey(0))).toBe(false);
    expect(record.map.has(auditKey(0))).toBe(false);

    const retry = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set A1 value n 2',
    }));
    expect(retry.status).toBe(202);
    expect(record.map.get(logKey(0))).toBe('set A1 value n 2');
  });

  it('rejects a command whose serialized snapshot exceeds MAX_SNAPSHOT_BYTES', async () => {
    mockSave.mockReturnValueOnce('x'.repeat(MAX_SNAPSHOT_BYTES + 1));
    const rejected = await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'set A1 text t big',
      }),
    );
    expect(rejected.status).toBe(413);
    expect(await rejected.text()).toBe('command exceeds sheet limits');
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.map.has(logKey(0))).toBe(false);
  });

  it('discards the executed sheet when the post-command size check traps', async () => {
    const failure = new Error('sheet kernel trap');
    const fits = vi.spyOn(core, 'fits').mockImplementationOnce(() => { throw failure; });
    try {
      // Recalc has no range argument. The first size check is on the new save.
      await expect(room.fetch(new Request('https://do/_do/commands', {
        method: 'POST', body: 'recalc',
      }))).rejects.toBe(failure);
    } finally {
      fits.mockRestore();
    }
    expect(mockExec).toHaveBeenCalledOnce();
    expect(record.map.size).toBe(0);

    const read = await room.fetch(new Request('https://do/_do/csv'));
    expect(read.status).toBe(200);
    expect(mockExportCSV).toHaveBeenCalledOnce();
    expect(mockExportCSV.mock.contexts[0]).not.toBe(mockExec.mock.contexts[0]);
  });

  it('rejects a command whose save the engine stops at the snapshot size limit', async () => {
    mockSave.mockReturnValueOnce(null);
    const rejected = await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'set 1:99990 hide big',
      }),
    );
    expect(rejected.status).toBe(413);
    expect(mockSave).toHaveBeenCalledWith(MAX_SNAPSHOT_BYTES);
    expect(record.map.size).toBe(0);
  });

  it('POST /_do/commands fans out a frame of at most the inbound frame limit', async () => {
    // One accepted command becomes a frame for every socket in the room,
    // so a frame no socket could have sent is applied but not pushed: a
    // body of control characters JSON-encodes to six times its size.
    const envelope = JSON.stringify({ type: 'execute', room: 'draft', user: '', cmdstr: '' }).length;
    const largest = `set A1 text t ${'x'.repeat(MAX_WS_FRAME_CHARS - envelope - 14)}`;
    const cases: Array<[string, number]> = [
      [largest, 1],
      [`${largest}x`, 0],
      [`set A1 text t ${'\u0001'.repeat(200_000)}`, 0],
    ];
    for (const [body, delivered] of cases) {
      const peerLog: FakeWsLog = { sent: [] };
      const peer = makeFakeWs(peerLog, { user: 'bob', room: 'draft', auth: '' });
      const { state } = makeWsAwareState('commands-broadcast-cap', record, [peer]);
      const broadcastRoom = new RoomDO(state, makeEnv());

      const res = await broadcastRoom.fetch(
        new Request('https://do/_do/commands?name=draft', { method: 'POST', body }),
      );

      expect(res.status).toBe(202);
      expect(mockExec).toHaveBeenLastCalledWith(body);
      expect(peerLog.sent).toHaveLength(delivered);
      expect(peerLog.sent.every((frame) => frame.length <= MAX_WS_FRAME_CHARS)).toBe(true);
      expect(peerLog.closed).toBeUndefined();
    }
  });

  it('rejects a command the engine abandons over its formula or batch text limits', async () => {
    mockExec.mockReturnValueOnce(false);
    const rejected = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set A1:A190000 formula 1+1',
    }));
    expect(rejected.status).toBe(413);
    expect(await rejected.text()).toBe('command exceeds sheet limits');
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(mockSave).not.toHaveBeenCalled();
    expect(record.map.size).toBe(0);

    mockCreate.mockClear();
    const retry = await room.fetch(new Request('https://do/_do/commands', {
      method: 'POST',
      body: 'set A1 value n 2',
    }));
    expect(retry.status).toBe(202);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(record.map.get(logKey(0))).toBe('set A1 value n 2');
  });

  it('POST /_do/commands appends log+audit, runs through SC, updates snapshot', async () => {
    mockSave.mockReturnValueOnce('NEWSNAP');
    const res = await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'set A1 value n 1',
      }),
    );
    expect(res.status).toBe(202);
    // Pin the empty body on the success branch (room.ts:309) — pairs
    // with the empty-body case above to catch every StringLiteral
    // mutation on the #postCommands response.
    expect(await res.text()).toBe('');
    expect(mockExec).toHaveBeenCalledWith('set A1 value n 1');
    expect(record.map.get(logKey(0))).toBe('set A1 value n 1');
    expect(record.map.get(auditKey(0))).toBe('set A1 value n 1');
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('NEWSNAP');
  });

  it('persists a bounded audit marker for an oversized import command', async () => {
    mockSave.mockReturnValueOnce('NEWSNAP');
    const command = `set A1 text t ${'x'.repeat(MAX_COMMAND_UTF8_BYTES)}`;
    const res = await room.fetch(
      new Request('https://do/_do/commands?name=large-import', {
        method: 'POST',
        body: command,
      }),
    );
    expect(res.status).toBe(202);
    expect(mockExec).toHaveBeenCalledWith(command);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('NEWSNAP');
    expect(record.map.get(logKey(0))).toBe(
      `[oversized command omitted: ${command.length} UTF-16 code units]`,
    );
    expect(record.map.get(auditKey(0))).toBe(record.map.get(logKey(0)));
  });

  it('POST /_do/commands broadcasts the applied command to connected peers', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog, { legacy: false });
    const { state } = makeWsAwareState('commands-broadcast', record, [peer]);
    const broadcastRoom = new RoomDO(state, makeEnv());

    const res = await broadcastRoom.fetch(
      new Request('https://do/_do/commands?name=draft', {
        method: 'POST',
        body: 'set A10 text t foo bar',
      }),
    );

    expect(res.status).toBe(202);
    expect(peerLog.sent).toHaveLength(1);
    expect(JSON.parse(peerLog.sent[0]!)).toEqual({
      type: 'execute',
      room: 'draft',
      user: '',
      cmdstr: 'set A10 text t foo bar',
    });
  });

  it('POST /_do/commands excludes an expired private peer from the broadcast', async () => {
    const privateRecord: FakeStorageRecord = { map: new Map() };
    markPrivate(privateRecord);
    const expiredLog: FakeWsLog = { sent: [] };
    const readerLog: FakeWsLog = { sent: [] };
    const expired = makeFakeWs(expiredLog, {
      user: 'expired', room: 'private', auth: 'private',
      uid: 'uid-reader', sessionExp: Date.now() - 1,
    });
    const reader = makeFakeWs(readerLog, {
      user: 'reader', room: 'private', auth: 'private',
      uid: 'uid-reader', sessionExp: FUTURE_SESSION_EXP,
    });
    const { state } = makeWsAwareState('private-broadcast', privateRecord, [expired, reader]);
    const privateRoom = new RoomDO(state, makeEnv());

    const res = await privateRoom.fetch(
      new Request('https://do/_do/commands?name=private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: 'set A1 value n 1',
      }),
    );

    expect(res.status).toBe(202);
    expect(privateRecord.map.get(logKey(0))).toBe('set A1 value n 1');
    expect(expiredLog.closeCode).toBe(1008);
    expect(expiredLog.sent).toEqual([]);
    expect(readerLog.sent).toHaveLength(1);
  });

  it('POST /_do/commands atomically transitions a small snapshot to chunks', async () => {
    // Force the mock save to exceed the 100 KiB SNAPSHOT_CHUNK_BYTES
    // ceiling so `#appendCommand` routes through snapshotEntries'
    // chunked path: meta row + snapshot:chunk:<i> keys, no single
    // `snapshot` key.
    const big = 'B'.repeat(210 * 1024); // ~2.1× chunk size → 3 chunks
    record.map.set(STORAGE_KEYS.snapshot, 'old-small-snapshot');
    mockSave.mockReturnValueOnce(big);
    const res = await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'cmd',
      }),
    );
    expect(res.status).toBe(202);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.map.get(STORAGE_KEYS.snapshotMeta)).toEqual({ chunks: 3, bytes: big.length });
    expect(record.map.has(`snapshot:chunk:${String(0).padStart(16, '0')}`)).toBe(true);
    expect(record.map.has(`snapshot:chunk:${String(2).padStart(16, '0')}`)).toBe(true);
    const stored = await room.fetch(new Request('https://do/_do/snapshot'));
    expect(await stored.text()).toBe(big);
  });

  it('POST /_do/commands skips delete when prior-chunked state is re-chunked to same count', async () => {
    // Cover the `stale.length > 0` false branch: prior state was
    // chunked (2 chunks), new save is also chunked at 2 chunks. No
    // stale keys to clean up.
    const twoChunks = 'B'.repeat(110 * 1024); // 110 KiB → 2 chunks
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 2 });
    record.map.set(`snapshot:chunk:${String(0).padStart(16, '0')}`, 'old0');
    record.map.set(`snapshot:chunk:${String(1).padStart(16, '0')}`, 'old1');
    mockSave.mockReturnValueOnce(twoChunks);
    const res = await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'same-size',
      }),
    );
    expect(res.status).toBe(202);
    expect(record.map.get(STORAGE_KEYS.snapshotMeta)).toEqual({ chunks: 2, bytes: twoChunks.length });
    // Overwritten, not stale-deleted.
    expect(record.map.get(`snapshot:chunk:${String(0).padStart(16, '0')}`)).not.toBe('old0');
  });

  it('POST /_do/commands cleans up stale chunks when shrinking back to single-key', async () => {
    // Seed the DO with prior chunked state (5 chunks), then run a
    // command whose new save fits in a single key. The stale chunks
    // 0..4 and the meta key must be deleted; the new `snapshot` key
    // holds the small value.
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 5 });
    for (let i = 0; i < 5; i++) {
      record.map.set(`snapshot:chunk:${String(i).padStart(16, '0')}`, 'stale');
    }
    mockSave.mockReturnValueOnce('tiny');
    const res = await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'shrink',
      }),
    );
    expect(res.status).toBe(202);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('tiny');
    expect(record.map.has(STORAGE_KEYS.snapshotMeta)).toBe(false);
    for (let i = 0; i < 5; i++) {
      expect(record.map.has(`snapshot:chunk:${String(i).padStart(16, '0')}`)).toBe(false);
    }
  });

  it('POST /_do/commands twice increments sequence', async () => {
    await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: 'a' }),
    );
    await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: 'b' }),
    );
    expect(record.map.get(logKey(0))).toBe('a');
    expect(record.map.get(logKey(1))).toBe('b');
    expect(record.map.get(auditKey(0))).toBe('a');
    expect(record.map.get(auditKey(1))).toBe('b');
  });

  it('DELETE /_do/all wipes everything, returns 201 OK', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'x');
    record.map.set(logKey(0), 'y');
    const res = await room.fetch(
      new Request('https://do/_do/all', { method: 'DELETE' }),
    );
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('OK');
    expect(record.map.size).toBe(0);
  });

  it('GET /_do/exists returns {exists:0} on empty room', async () => {
    const res = await room.fetch(new Request('https://do/_do/exists'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { exists: 0 | 1 };
    expect(body).toEqual({ exists: 0 });
  });

  it('GET /_do/exists returns {exists:1} after a snapshot is set', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'data');
    const res = await room.fetch(new Request('https://do/_do/exists'));
    const body = (await res.json()) as { exists: 0 | 1 };
    expect(body).toEqual({ exists: 1 });
  });

  it('GET /_do/cells returns the full cells hash (unwrapped)', async () => {
    // Legacy (src/sc.ls:361) returned `JSON.stringify(ss.sheet.cells)` —
    // the cells map directly, not `{cells: ...}`. Clients destructure
    // `response.A1.datavalue` etc.
    const res = await room.fetch(new Request('https://do/_do/cells'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ A1: 1 });
  });

  it('GET /_do/cells/:cell returns a single cell record', async () => {
    const res = await room.fetch(new Request('https://do/_do/cells/A1'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ v: 1 });
  });

  it('cell JSON leaves out what SocialCalc caches as parseinfo and displaystring', async () => {
    // Recalculation stores one `{text,type,opcode}` object per formula
    // token on the cell, an HTML export the cell's formatted text; neither
    // is covered by any save-size limit.
    const formulaCell = () => ({
      coord: 'A1',
      datavalue: 2,
      datatype: 'f',
      formula: '1+1',
      valuetype: 'n',
      readonly: false,
      parseinfo: [
        { text: '1', type: 1, opcode: 0 },
        { text: '+', type: 3, opcode: '+' },
        { text: '1', type: 1, opcode: 0 },
      ],
      displaystring: '2',
    });
    const exported = {
      coord: 'A1',
      datavalue: 2,
      datatype: 'f',
      formula: '1+1',
      valuetype: 'n',
      readonly: false,
    };

    mockExportCells.mockReturnValueOnce({ A1: formulaCell() });
    const all = await room.fetch(new Request('https://do/_do/cells'));
    expect(all.headers.get('Content-Type')).toContain('application/json');
    expect(await all.text()).toBe(JSON.stringify({ A1: exported }));

    mockExportCell.mockReturnValueOnce(formulaCell());
    const one = await room.fetch(new Request('https://do/_do/cells/A1'));
    expect(one.headers.get('Content-Type')).toContain('application/json');
    expect(await one.text()).toBe(JSON.stringify(exported));

    mockExportCells.mockReturnValueOnce({ A1: formulaCell() });
    const view = await room.fetch(new Request('https://do/_do/sheet-data'));
    expect(((await view.json()) as { cells: unknown }).cells).toEqual({
      A1: exported,
    });
  });

  it('cell JSON omits the default unlocked:false and keeps unlocked:true', async () => {
    // SocialCalc 3.3.3 stamps `unlocked: false` on every cell. Legacy
    // `/cells` JSON left that default out; emit the flag only when true.
    const locked = {
      coord: 'A1',
      datavalue: 'oracle',
      datatype: 't',
      displaystring: 'oracle',
      formula: '',
      readonly: false,
      unlocked: false,
      valuetype: 't',
    };
    const unlocked = { ...locked, coord: 'B1', unlocked: true };
    const lockedJson = {
      coord: 'A1',
      datavalue: 'oracle',
      datatype: 't',
      formula: '',
      readonly: false,
      valuetype: 't',
    };
    const unlockedJson = { ...lockedJson, coord: 'B1', unlocked: true };

    mockExportCells.mockReturnValueOnce({ A1: locked, B1: unlocked });
    const all = await room.fetch(new Request('https://do/_do/cells'));
    expect(all.headers.get('Content-Type')).toContain('application/json');
    const allBody = (await all.json()) as Record<string, Record<string, unknown>>;
    expect(allBody).toEqual({ A1: lockedJson, B1: unlockedJson });
    expect(allBody.A1).not.toHaveProperty('unlocked');
    expect(allBody.A1).not.toHaveProperty("displaystring");
    expect(allBody.B1?.unlocked).toBe(true);

    mockExportCell.mockReturnValueOnce(locked);
    const oneLocked = await room.fetch(new Request('https://do/_do/cells/A1'));
    const lockedBody = (await oneLocked.json()) as Record<string, unknown>;
    expect(lockedBody).toEqual(lockedJson);
    expect(lockedBody).not.toHaveProperty('unlocked');

    mockExportCell.mockReturnValueOnce(unlocked);
    const oneUnlocked = await room.fetch(new Request('https://do/_do/cells/B1'));
    expect(await oneUnlocked.json()).toEqual(unlockedJson);
  });

  // Under per-test mutation instrumentation, counting millions of escaped
  // code points can take longer than the ordinary five-second unit timeout.
  // Keep the real one-chunk and two-chunk budgets in both tests.
  it.each(['cells', 'cells/A1', 'sheet-data'])(
    'cell JSON answers 413 past what the stored save accounts for: %s',
    { timeout: 30_000 },
    async (endpoint) => {
      const limit = cellsJsonLimit(SNAPSHOT_CHUNK_BYTES);
      // A control character costs six bytes in JSON. The plain text cases
      // exercise the fast size check without needing escape expansion.
      const plain = { comment: 'x'.repeat(limit + 1) };
      if (endpoint === 'cells/A1') mockExportCell.mockReturnValueOnce(plain);
      else mockExportCells.mockReturnValueOnce({
        A1: endpoint === 'cells' ? { comment: '\u0001'.repeat(Math.ceil(limit / 6)) } : plain,
      });
      const res = await room.fetch(new Request(`https://do/_do/${endpoint}`));
      expect(res.status).toBe(413);
      expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
      expect(await res.text()).toBe('cells export exceeds resource limits');
    },
  );

  it('allows the same escaped cell JSON for a two-chunk save', { timeout: 30_000 }, async () => {
    const limit = cellsJsonLimit(SNAPSHOT_CHUNK_BYTES);
    const cell = { comment: '\u0001'.repeat(Math.ceil(limit / 6)) };
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 2 });
    record.map.set(snapshotChunkKey(0), 'version:1.5\n');
    record.map.set(snapshotChunkKey(1), 'cell:A1:v:1\n');
    mockExportCells.mockReturnValueOnce({ A1: cell });
    expect((await room.fetch(new Request('https://do/_do/cells'))).status).toBe(200);
  });

  it('GET /_do/cells/:cell returns null for unknown coord', async () => {
    const res = await room.fetch(new Request('https://do/_do/cells/ZZ99'));
    expect(res.status).toBe(200);
    expect(await res.json()).toBeNull();
  });

  it('cells route URL-decodes coord param', async () => {
    const res = await room.fetch(new Request('https://do/_do/cells/A%201'));
    expect(res.status).toBe(200);
    expect(mockExportCell).toHaveBeenCalledWith('A 1');
  });

  it('rejects malformed percent encoding in a cell path', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/cells/%E0%A4%A'),
    );
    expect(res.status).toBe(400);
  });

  it('unknown /_do/cells/ path that is not a cell still falls through to 501 on other methods', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/cells/A1', { method: 'POST' }),
    );
    expect(res.status).toBe(501);
  });

  it('appendChat returns sequential seq and writes to chat prefix', async () => {
    const a = await room.appendChat('hi');
    const b = await room.appendChat('ho');
    expect(a).toBe(0);
    expect(b).toBe(1);
    expect(record.map.get(chatKey(0))).toBe('hi');
    expect(record.map.get(chatKey(1))).toBe('ho');
  });

  it('appendChat after pre-existing chat resumes at the next seq', async () => {
    record.map.set(chatKey(0), 'a');
    record.map.set(chatKey(1), 'b');
    const next = await room.appendChat('c');
    expect(next).toBe(2);
    expect(record.map.get(chatKey(2))).toBe('c');
  });

  it('putEcell + listEcells round-trip with prefix stripped', async () => {
    await room.putEcell('alice', 'A1');
    await room.putEcell('bob', 'B2');
    expect(await room.listEcells()).toEqual({ alice: 'A1', bob: 'B2' });
  });

  it('preserves a __proto__ username without mutating the result prototype', async () => {
    await room.putEcell('__proto__', 'C3');
    const ecells = await room.listEcells();
    expect(Object.getPrototypeOf(ecells)).toBeNull();
    expect(Object.hasOwn(ecells, '__proto__')).toBe(true);
    expect(ecells['__proto__']).toBe('C3');
  });

  it('POST /_do/commands resumes sequence from existing log+audit', async () => {
    record.map.set(logKey(0), 'first');
    record.map.set(logKey(1), 'second');
    record.map.set(auditKey(0), 'first');
    record.map.set(auditKey(1), 'second');
    await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: 'third' }),
    );
    expect(record.map.get(logKey(2))).toBe('third');
    expect(record.map.get(auditKey(2))).toBe('third');
  });

  it('POST /_do/commands hydrates spreadsheet from stored snapshot on first use', async () => {
    // Pre-seed snapshot so `#getSpreadsheet` takes the truthy branch of
    // `snapshot ? {snapshot,log} : {log}`. The mocked createSpreadsheet
    // ignores the payload, but the branch itself gets covered.
    record.map.set(STORAGE_KEYS.snapshot, 'socialcalc:v1');
    await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: 'cmd' }),
    );
    expect(mockExec).toHaveBeenCalledWith('cmd');
  });

  it('#getSpreadsheet caches after first call', async () => {
    // Two cell reads back-to-back must only instantiate the SS once.
    // createSpreadsheet mock is called per `createSpreadsheet()` invocation;
    // we observe the caching by counting executeCommand invocations instead
    // — two GETs should not call executeCommand at all, confirming the
    // non-throwing code path.
    await room.fetch(new Request('https://do/_do/cells'));
    await room.fetch(new Request('https://do/_do/cells'));
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('GET /_do/commands (wrong method) falls through to 501', async () => {
    const res = await room.fetch(new Request('https://do/_do/commands'));
    expect(res.status).toBe(501);
  });

  it('POST /_do/snapshot (wrong method) falls through to 501', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/snapshot', { method: 'POST', body: 'x' }),
    );
    expect(res.status).toBe(501);
  });

  it('DELETE /_do/all (wrong method) falls through to 501', async () => {
    const res = await room.fetch(new Request('https://do/_do/all'));
    expect(res.status).toBe(501);
  });

  it('GET /_do/exists with wrong method returns 501', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/exists', { method: 'POST' }),
    );
    expect(res.status).toBe(501);
  });

  // ─── Phase 8 export handlers ─────────────────────────────────────────
  it("keeps a single retry after a failed housekeeping visit and retires a completed room", async () => {
    const { HousekeepingQueue, ALARM_INTERVAL_MS } = await import("../src/lib/housekeeping.ts");
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(new Response("ok"));
    const ns = Object.assign(makeRoomNamespace(fetch), { idFromString: (id: string) => id });
    const q = new HousekeepingQueue(fakeStorage(record), { ...makeEnv(), ROOM: ns });
    await q.run();
    expect(record.alarm).toBeNull();
    await q.add("a");
    await q.add("a");
    expect(record.map.size).toBe(2);
    vi.advanceTimersByTime(ALARM_INTERVAL_MS);
    await q.run();
    expect(record.map.size).toBe(2);
    vi.advanceTimersByTime(ALARM_INTERVAL_MS);
    await q.run();
    expect(record.map.size).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("rechecks the principal when a read has waited for its room share", async () => {
    const { asErrand } = await import("../src/lib/live-rooms.ts");
    const { doFetch, RoomBusyError, shareRefusedResponse } =
      await import("../src/lib/do-dispatch.ts");
    vi.useFakeTimers();
    const principal = { uid: "reader", exp: FUTURE_SESSION_EXP };
    const fetch = vi.fn().mockImplementation(() => shareRefusedResponse());
    const pending = asErrand({ client: "reader", kind: "read", principal: async () => null }, () =>
      doFetch({ ...makeEnv(), ROOM: makeRoomNamespace(fetch) }, "alpha", "/_do/csv", {}, principal),
    );
    const check = expect(pending).rejects.toBeInstanceOf(RoomBusyError);
    await vi.runAllTimersAsync();
    await check;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("returns stable versions for polls but never reuses a same-millisecond save", async () => {
    vi.useFakeTimers();
    const get = (url: string, tag = "") =>
      room.fetch(
        new Request("https://do/_do/" + url, {
          headers: { "X-EC-Errand": "read test", "If-None-Match": tag },
        }),
      );
    record.map.set(STORAGE_KEYS.metaUpdatedAt, 123);
    const csv = await get("csv.json?since=");
    expect(csv.headers.get("ETag")).toBe('W/"123"');
    await csv.text();
    expect((await get("csv.json?since=123")).status).toBe(204);
    const sheet = await get("sheet-data");
    expect(sheet.headers.get("ETag")).toBe('"123"');
    await sheet.text();
    expect((await get("sheet-data", '"123"')).status).toBe(304);
    record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now());
    for (const url of ["sheet-data", "csv.json?since=" + Date.now()]) {
      const r = await get(url, `"${Date.now()}"`);
      expect(r.status).toBe(200);
      expect(r.headers.has("ETag")).toBe(false);
      await r.text();
    }
  });
  it("does not publish a body when another export owns the capacity", async () => {
    const { withExportHold, chargeExport, EXPORT_HOLD_HEADER, MAX_EXPORT_CHARS_PER_CLIENT } =
      await import("../src/lib/export-budget.ts");
    const ctx = { req: { raw: new Request("https://do/") } } as unknown as Parameters<
      typeof withExportHold
    >[0];
    await withExportHold(ctx, async (a) =>
      withExportHold(ctx, async (b) => {
        expect(chargeExport(a, MAX_EXPORT_CHARS_PER_CLIENT / 2 - 200000)).toBe(true);
        expect(
          chargeExport(b, (MAX_EXPORT_CHARS_PER_CLIENT / 2 + 200000 - 131072) / 2 - 131072),
        ).toBe(true);
        for (const path of ["csv", "html"]) {
          const res = await room.fetch(
            new Request("https://do/_do/" + path, { headers: { [EXPORT_HOLD_HEADER]: b } }),
          );
          expect(res.status).toBe(503);
        }
      }),
    );
  });

  it('GET /_do/html returns createSheetHTML with text/html', async () => {
    const res = await room.fetch(new Request('https://do/_do/html'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await res.text()).toBe('<table><tr><td>1</td></tr></table>');
    expect(mockCreateSheetHTML).toHaveBeenCalledWith(64 * 1024 * 1024, expect.any(Function));
  });

  it('GET /_do/html confines each cell independently', async () => {
    mockCreateSheetHTML.mockImplementationOnce((_limit, confine) =>
      ['a</td>', '<table>'].map(confine!).join('|'),
    );
    const res = await room.fetch(new Request('https://do/_do/html'));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('a|<table></table>');
  });

  it('GET /_do/html answers 413 when the export exceeds its size limit', async () => {
    const { HtmlSizeError } = await import('@ethercalc/socialcalc-headless');
    mockCreateSheetHTML.mockImplementationOnce(() => {
      throw new HtmlSizeError();
    });
    const res = await room.fetch(new Request('https://do/_do/html'));
    expect(res.status).toBe(413);
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('html export exceeds resource limits');

    mockCreateSheetHTML.mockImplementationOnce(() => {
      throw new Error('render failed');
    });
    await expect(room.fetch(new Request('https://do/_do/html'))).rejects.toThrow('render failed');
  });

  it('GET /_do/csv returns exportCSV with text/csv', async () => {
    const res = await room.fetch(new Request('https://do/_do/csv'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(await res.text()).toBe('a,b\n1,2\n');
  });

  it('GET /_do/csv.json parses CSV into a string[][] JSON', async () => {
    const res = await room.fetch(new Request('https://do/_do/csv.json'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    expect(await res.json()).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('GET /_do/csv.json?toc=1 keeps only typed links of a private room', async () => {
    const links = async (target: RoomDO, query: string): Promise<string[]> => {
      const res = await target.fetch(
        new Request(`https://do/_do/csv.json?${query}`, { headers: { 'X-EC-Uid': 'uid-owner' } }),
      );
      return ((await res.json()) as string[][]).map((row) => row.join());
    };
    const shown = SHOWN_TOC.trim().split('\n');
    const typed = ['#url,#title', '/r.1,Typed', ',Formula', ',Format', ',Blank'];

    mockExportCSV.mockReturnValueOnce(SHOWN_TOC);
    expect(await links(room, 'toc=1')).toEqual(shown);

    markPrivate(record);
    const privateRoom = new RoomDO(makeState('toc-private', record), makeEnv());
    mockExportCSV.mockReturnValueOnce(SHOWN_TOC);
    expect(await links(privateRoom, 'toc=0')).toEqual(shown);
    mockShownToc();
    expect(await links(privateRoom, 'toc=1')).toEqual(typed);
    expect(mockExportCell.mock.calls.flat()).toEqual(['A1', 'A2', 'A3', 'A4', 'A5']);

    const child = new RoomDO(
      makeState('toc-child', { map: new Map([[STORAGE_KEYS.metaParent, 'book']]) }),
      makeEnvWithParentAccess(() =>
        Response.json({ isPrivate: true, canRead: true, canWrite: true }),
      ),
    );
    mockShownToc();
    expect(await links(child, 'toc=1&name=book.2')).toEqual(typed);
  });

  it('numbers a new sheet of a private room from typed links only', async () => {
    const reserve = (target: RoomDO): Promise<Response> =>
      target.fetch(
        appendTocRequest(
          'r',
          { phase: 'reserve', requestId: 'next', sheets: [{ title: 'Next' }] },
          'uid-owner',
        ),
      );
    mockExportCSV.mockReturnValueOnce(SHOWN_TOC);
    expect(await (await reserve(room)).json()).toMatchObject({ firstIndex: 10 });

    const privateRecord: FakeStorageRecord = { map: new Map() };
    markPrivate(privateRecord);
    mockShownToc();
    const privateRoom = new RoomDO(makeState('next-private', privateRecord), makeEnv());
    expect(await (await reserve(privateRoom)).json()).toMatchObject({ firstIndex: 2 });
  });

  it('GET /_do/md returns a GFM markdown table', async () => {
    const res = await room.fetch(new Request('https://do/_do/md'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/x-markdown; charset=utf-8');
    expect(await res.text()).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
  });

  it.each(['csv', 'csv.json', 'md'])(
    'GET /_do/%s answers 413 when the export outgrows its limits',
    async (format) => {
      const { ExportSizeError } = await import('@ethercalc/socialcalc-headless');
      mockExportCSV.mockImplementationOnce(() => {
        throw new ExportSizeError();
      });
      const res = await room.fetch(new Request(`https://do/_do/${format}`));
      expect(res.status).toBe(413);
      expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
      expect(await res.text()).toBe(`${format} export exceeds resource limits`);

      mockExportCSV.mockImplementationOnce(() => {
        throw new Error('render failed');
      });
      await expect(room.fetch(new Request(`https://do/_do/${format}`))).rejects.toThrow(
        'render failed',
      );
    },
  );

  it('GET /_do/csv sends every chunk of a long export', async () => {
    const csv = `${'a'.repeat(50_000)}\n`.repeat(4);
    mockExportCSV.mockReturnValueOnce(csv);
    const res = await room.fetch(new Request('https://do/_do/csv'));
    expect(await res.text()).toBe(csv);
  });

  it('GET /_do/fods returns 413 when the written text would exceed the size limit', async () => {
    // Tabs stay one character in xlsx and become `<text:tab/>` (11) in fods.
    // Two tabs are 22 written fods characters and 2 xlsx characters. A ceiling
    // of 20 crosses the fods limit without the multi-megabyte sheet the
    // production ceiling (32 MiB) would need — that sheet does not finish
    // inside Stryker's 5s dry-run timeout once the counter is instrumented.
    mockSheetMaxTextChars = 20;
    const cells = {
      A1: { valuetype: 't', datatype: 't', datavalue: '\t\t' },
    };
    try {
      mockExportCells.mockReturnValueOnce(cells);
      const res = await room.fetch(new Request('https://do/_do/fods'));
      expect(res.status).toBe(413);
      expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
      expect(await res.text()).toBe('fods export exceeds resource limits');

      // The XLSX writer leaves a tab as it is, so the same sheet still exports.
      mockExportCells.mockReturnValueOnce(cells);
      expect((await room.fetch(new Request('https://do/_do/xlsx'))).status).toBe(200);
    } finally {
      mockSheetMaxTextChars = undefined;
    }
  });

  it('GET /_do/xlsx lets a writer failure that is not the size limit through', async () => {
    mockExportCells.mockReturnValueOnce({
      A1: { valuetype: 't', datatype: 't', datavalue: 'a'.repeat(32_768) },
    });
    await expect(room.fetch(new Request('https://do/_do/xlsx'))).rejects.toThrow(
      'Text length must not exceed 32767 characters',
    );
  });

  it('GET /_do/ods and /_do/fods return 413 when merges exceed the ODS writer budget', async () => {
    const cells: Record<string, unknown> = {};
    for (let r = 1; r <= 20_001; r++) {
      cells[`A${r}`] = { valuetype: 'n', datatype: 'v', datavalue: 1, colspan: 2 };
    }
    for (const format of ['ods', 'fods']) {
      mockExportCells.mockReturnValueOnce(cells);
      const res = await room.fetch(new Request(`https://do/_do/${format}`));
      expect(res.status).toBe(413);
      expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
      expect(await res.text()).toBe(
        'ods/fods export exceeds 400000000 merge lookups (400040001); export as xlsx instead',
      );
    }
    mockExportCells.mockReturnValueOnce(cells);
    const xlsx = await room.fetch(new Request('https://do/_do/xlsx'));
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers.get('Content-Type')).toContain('spreadsheetml');
  });

  it('GET /_do/ods rethrows exporter failures other than the merge/size budgets', async () => {
    mockExportCells.mockReturnValueOnce(null as unknown as Record<string, unknown>);
    await expect(room.fetch(new Request('https://do/_do/ods'))).rejects.toThrow(TypeError);
  });

  it('GET /_do/xlsx returns binary with xlsx content type', async () => {
    const res = await room.fetch(new Request('https://do/_do/xlsx'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('spreadsheetml');
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(buf.byteLength).toBeGreaterThan(0);
    // xlsx is a zip → starts with "PK"
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
  });

  it('GET /_do/ods returns binary with opendocument content type', async () => {
    const res = await room.fetch(new Request('https://do/_do/ods'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('opendocument');
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(buf.byteLength).toBeGreaterThan(0);
  });

  it('GET /_do/fods returns flat-ODS XML with opendocument content type', async () => {
    const res = await room.fetch(new Request('https://do/_do/fods'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('opendocument');
    const text = await res.text();
    expect(text.startsWith('<')).toBe(true);
  });

  it('GET /_do/sheet-data returns the structural SheetData as JSON', async () => {
    const res = await room.fetch(new Request('https://do/_do/sheet-data'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const data = (await res.json()) as {
      cells: Record<string, unknown>;
      valueformats: string[];
      cellformats: string[];
      attribs: Record<string, unknown>;
    };
    expect(data).toHaveProperty('cells');
    expect(data).toHaveProperty('valueformats');
    expect(data).toHaveProperty('cellformats');
    expect(data).toHaveProperty('attribs');
  });

  describe('#fetchSibling (cross-sheet hydration I/O)', () => {
    it('fetches the sibling DO, adds to cache, and recalcs when refs are present', async () => {
      // Make the mocked spreadsheet advertise a cross-sheet reference so
      // #hydrateSpreadsheet triggers #fetchSibling.
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
      mockFindRefs.mockReturnValueOnce(['neighbor']);
      const siblingCalls: string[] = [];
      const env: Env = {
        ROOM: {
          idFromName: (n: string) => ({ name: n } as unknown as DurableObjectId),
          get: () => ({
            fetch: (url: string) => {
              siblingCalls.push(url);
              return Promise.resolve(
                new Response('version:1.5\ncell:A1:v:42\n', { status: 200 }),
              );
            },
          } as unknown as DurableObjectStub),
        } as unknown as DurableObjectNamespace,
      } as Env;
      const state = makeState('xyz-nb', { map: new Map() });
      const freshRoom = new RoomDO(state, env);
      const res = await freshRoom.fetch(new Request('https://do/_do/csv'));
      expect(res.status).toBe(200);
      // Sibling was fetched.
      expect(siblingCalls.some((u) => u.includes('/_do/snapshot'))).toBe(true);
      // addSiblingSheet + recalc were called.
      expect(mockAddSibling).toHaveBeenCalledWith('neighbor', expect.any(String));
      expect(mockRecalc).toHaveBeenCalled();
    });

    it('treats sibling 404 as no save and recalculates the unresolved reference', async () => {
      // Make findCrossSheetRefs return ['missing'] only on this test's
      // first call. A prior test may have consumed its own queue already
      // so this mockReturnValueOnce is always the next outgoing value.
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
      mockFindRefs.mockReturnValueOnce(['missing']);
      let fetchCalls = 0;
      const env: Env = {
        ROOM: {
          idFromName: () => ({} as unknown as DurableObjectId),
          get: () => ({
            fetch: () => {
              fetchCalls++;
              return Promise.resolve(new Response('', { status: 404 }));
            },
          } as unknown as DurableObjectStub),
        } as unknown as DurableObjectNamespace,
      } as Env;
      const state = makeState('xyz-404', { map: new Map() });
      const freshRoom = new RoomDO(state, env);
      mockAddSibling.mockClear();
      mockRecalc.mockClear();
      const res = await freshRoom.fetch(new Request('https://do/_do/csv'));
      expect(res.status).toBe(200);
      expect(fetchCalls).toBe(1); // guard: sibling fetch actually ran
      expect(mockAddSibling).not.toHaveBeenCalled();
      expect(mockRecalc).toHaveBeenCalled();
    });

    it('treats empty sibling body as no save', async () => {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
      mockFindRefs.mockReturnValueOnce(['empty']);
      const env: Env = {
        ROOM: {
          idFromName: () => ({} as unknown as DurableObjectId),
          get: () => ({
            fetch: () =>
              Promise.resolve(new Response('', { status: 200 })),
          } as unknown as DurableObjectStub),
        } as unknown as DurableObjectNamespace,
      } as Env;
      const state = makeState('xyz-empty', { map: new Map() });
      const freshRoom = new RoomDO(state, env);
      mockAddSibling.mockClear();
      const res = await freshRoom.fetch(new Request('https://do/_do/csv'));
      expect(res.status).toBe(200);
      expect(mockAddSibling).not.toHaveBeenCalled();
    });
  });

  describe('#getSpreadsheet (requests that arrive during a hydrate)', () => {
    const siblingMissing = () => new Response('', { status: 404 });
    let held: Array<(res: Response) => void>;
    let holdFetches: number;
    let parentAccess: () => Promise<Response>;
    let slowRecord: FakeStorageRecord;
    let slowState: DurableObjectState;
    let slowRoom: RoomDO;
    let slowEnv: { -readonly [K in keyof Env]: Env[K] };
    const read = () => slowRoom.fetch(new Request('https://do/_do/cells'));
    const heldFetches = (count: number) =>
      vi.waitFor(() => expect(held).toHaveLength(count));

    beforeEach(() => {
      held = [];
      holdFetches = Infinity;
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => ['neighbor']);
      mockCreate.mockClear();
      const env: Env = {
        ROOM: {
          idFromName: (n: string) => ({ toString: () => `id:${n}` } as unknown as DurableObjectId),
          get: () => ({
            fetch: (url: string) => {
              if (new URL(url).pathname === '/_do/access') return parentAccess();
              return holdFetches-- > 0
                ? new Promise<Response>((resolve) => held.push(resolve))
                : Promise.resolve(siblingMissing());
            },
          } as unknown as DurableObjectStub),
        } as unknown as DurableObjectNamespace,
      } as Env;
      slowEnv = env;
      slowRecord = { map: new Map() };
      slowState = makeState('id:slow', slowRecord);
      slowRoom = new RoomDO(slowState, env);
    });

    afterEach(() => {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
      mockCreate.mockReset();
      mockRecalc.mockReset();
    });

    it('shares one hydrate between concurrent reads', async () => {
      const reads = [read(), read(), read()];
      await heldFetches(1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(held).toHaveLength(1);
      held[0]!(siblingMissing());
      for (const res of await Promise.all(reads)) expect(res.status).toBe(200);
      expect((await read()).status).toBe(200);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('lets a command take over the parsed sheet instead of waiting for a read', async () => {
      holdFetches = 1;
      const pendingRead = read();
      await heldFetches(1);
      // This command does not create a cross-sheet ref; let its own
      // post-exec check see no refs so it commits in one pass.
      mockFindRefs.mockReturnValueOnce([]);
      const command = await slowRoom.fetch(
        new Request('https://do/_do/commands', { method: 'POST', body: 'set A1 value n 1' }),
      );
      expect(command.status).toBe(202);
      expect(mockCreate).toHaveBeenCalledTimes(1);
      held[0]!(siblingMissing());
      expect((await pendingRead).status).toBe(200);
      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect((await read()).status).toBe(200);
      expect(mockCreate).toHaveBeenCalledTimes(2);
    });

    it('does not cache a hydrate that a write overtook', async () => {
      slowRecord.map.set(STORAGE_KEYS.snapshot, 'OLD');
      const pendingRead = read();
      await heldFetches(1);
      expect(mockCreate).toHaveBeenLastCalledWith({ snapshot: 'OLD' });
      const put = await slowRoom.fetch(
        new Request('https://do/_do/snapshot', { method: 'PUT', body: 'NEW' }),
      );
      expect(put.status).toBe(201);
      held[0]!(siblingMissing());
      expect((await pendingRead).status).toBe(200);
      holdFetches = 0;
      expect((await read()).status).toBe(200);
      // The read that was overtaken dropped its sheet and parsed its own save again.
      expect(mockCreate.mock.calls).toEqual([
        [{ snapshot: 'OLD' }],
        [{ snapshot: 'OLD' }],
        [{ snapshot: 'NEW' }],
      ]);
    });

    it('loads the sheet again when it was collected during the fetch', async () => {
      const pendingRead = read();
      await heldFetches(1);
      collectSheets();
      held[0]!(siblingMissing());
      expect((await pendingRead).status).toBe(200);
      expect((await read()).status).toBe(200);
      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect(mockRecalc).toHaveBeenCalledTimes(1);
    });

    it('authorizes the read again before loading what a write put in its place', async () => {
      const pendingRead = read();
      await heldFetches(1);
      collectSheets();
      const init = await slowRoom.fetch(
        new Request('https://do/_do/init-private', {
          method: 'POST',
          headers: { 'X-EC-Uid': PRIVATE_ACL.owner },
          body: JSON.stringify({ snapshot: 'SECRET', acl: PRIVATE_ACL }),
        }),
      );
      expect(init.status).toBe(201);
      held[0]!(siblingMissing());
      expect((await pendingRead).status).toBe(403);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('fails such a request when its body cannot be read twice', async () => {
      const owner = { 'X-EC-Uid': PRIVATE_ACL.owner };
      markPrivate(slowRecord);
        slowRecord.map.set('meta:linked-public-sources',['neighbor']);
      slowEnv.ETHERCALC_MIGRATE_TOKEN = 'secret';
      const backfill = slowRoom.fetch(
        new Request('https://do/_do/backfill-children?name=toc', {
          method: 'POST',
          headers: { ...owner, Authorization: 'Bearer secret' },
          body: JSON.stringify({ children: [], approved: true, dryRun: true }),
        }),
      );
      await heldFetches(1);
      collectSheets();
      const put = await slowRoom.fetch(
        new Request('https://do/_do/snapshot', { method: 'PUT', headers: owner, body: 'NEW' }),
      );
      expect(put.status).toBe(201);
      held[0]!(siblingMissing());
      await expect(backfill).rejects.toThrow();
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it("restarts when a replacement lands during reparse after collection", async () => {
      slowRecord.map.set(STORAGE_KEYS.snapshot, "BEFORE");
      const pending = read();
      await heldFetches(1);
      collectSheets();
      holdFetches = 0;
      const old = slowState.storage.get.bind(slowState.storage);
      let waiting!: () => void, release!: () => void;
      const reached = new Promise<void>((r) => (waiting = r));
      const gate = new Promise<void>((r) => (release = r));
      let block = true;
      Object.assign(slowState.storage, {
        async get(k: string) {
          const result = await old(k);
          if (block) {
            block = false;
            waiting();
            await gate;
          }
          return result;
        },
      });
      held[0]!(siblingMissing());
      await reached;
      const put = await slowRoom.fetch(
        new Request("https://do/_do/snapshot", { method: "PUT", body: "AFTER" }),
      );
      release();
      expect(put.status).toBe(201);
      expect((await pending).status).toBe(200);
      expect(mockCreate.mock.calls.at(-1)?.[0]).toMatchObject({ snapshot: "AFTER" });
    });
    it('does not cache a failed hydrate', async () => {
      holdFetches = 0;
      mockCreate.mockImplementationOnce(() => {
        throw new Error('hydrate failed');
      });
      await expect(read()).rejects.toThrow('hydrate failed');
      expect((await read()).status).toBe(200);
      expect(mockCreate).toHaveBeenCalledTimes(2);
    });

    it('keeps the current hydrate when one a write overtook fails', async () => {
      const overtaken = read();
      await heldFetches(1);
      const put = await slowRoom.fetch(
        new Request('https://do/_do/snapshot', { method: 'PUT', body: 'NEW' }),
      );
      expect(put.status).toBe(201);
      const current = read();
      await heldFetches(2);
      mockRecalc.mockImplementationOnce(() => {
        throw new Error('recalc failed');
      });
      held[0]!(siblingMissing());
      await expect(overtaken).rejects.toThrow('recalc failed');
      held[1]!(siblingMissing());
      expect((await current).status).toBe(200);
      expect((await read()).status).toBe(200);
      expect(mockCreate).toHaveBeenCalledTimes(3);
    });

    describe('when writes have overtaken every pending hydrate', () => {
      const SIBLING_SAVE = 'version:1.5\ncell:A1:v:42\n';
      const OWNER = { 'X-EC-Uid': 'uid-owner' };
      const send = (path: string, init?: RequestInit) =>
        slowRoom.fetch(new Request(`https://do/_do/${path}`, init));
      const put = async (body: string, headers: HeadersInit = {}) => {
        expect((await send('snapshot', { method: 'PUT', body, headers })).status).toBe(201);
      };
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
      const parsedSaves = () =>
        mockCreate.mock.calls.map(([opts]) => (opts as { snapshot?: string }).snapshot);
      /** Two reads end up waiting for the sibling, and neither is the cache. */
      const overtakeTwice = async (headers: HeadersInit = {}) => {
        slowRecord.map.set(STORAGE_KEYS.snapshot, 'ZERO');
        const overtaken: Array<Promise<Response>> = [];
        for (const body of ['ONE', 'TWO']) {
          overtaken.push(send('cells', { headers }));
          await heldFetches(overtaken.length);
          await put(body, headers);
        }
        return overtaken;
      };
      const releaseAll = () => {
        holdFetches = 0;
        for (const release of held) release(siblingMissing());
      };

      beforeEach(() => {
        mockAddSibling.mockClear();
      });

      it.each([
        ['older', 'answers', 0, 'ZERO'],
        ['newer', 'answers', 1, 'ONE'],
        ['older', 'fails', 0, 'ZERO'],
      ])('queues reads until the %s one %s', async (_which, outcome, first, save) => {
        const overtaken = await overtakeTwice();
        const queued = [read()];
        await settle();
        await put('THREE');
        queued.push(read());
        await settle();
        expect(parsedSaves()).toEqual(['ZERO', 'ONE']);
        expect(held).toHaveLength(2);
        if (outcome === 'fails') {
          mockRecalc.mockImplementationOnce(() => {
            throw new Error('recalc failed');
          });
        }
        held[first]!(siblingMissing());
        await Promise.allSettled([overtaken[first]]);
        // A single hydrate of the newest save, and it fetches the sibling itself.
        await heldFetches(3);
        held[2]!(new Response(SIBLING_SAVE));
        for (const res of await Promise.all(queued)) expect(res.status).toBe(200);
        expect(mockAddSibling).toHaveBeenCalledExactlyOnceWith('neighbor', SIBLING_SAVE);
        expect((await read()).status).toBe(200);
        expect(parsedSaves()).toEqual(['ZERO', 'ONE', save, 'THREE']);
        held[1 - first]!(siblingMissing());
        expect((await overtaken[1 - first]!).status).toBe(200);
      });

      it('counts the hydrates that refused commands overtake', async () => {
        const reads: Array<Promise<Response>> = [];
        for (let round = 0; round < 5; round++) {
          reads.push(read());
          await settle();
          mockExec.mockReturnValueOnce(false);
          const refused = await send('commands', { method: 'POST', body: 'set A1 value n 1' });
          expect(refused.status).toBe(413);
        }
        expect(held).toHaveLength(2);
        releaseAll();
        for (const res of await Promise.all(reads)) expect(res.status).toBe(200);
      });

      it('leaves the sheet of a command that ran meanwhile in the cache', async () => {
        const overtaken = await overtakeTwice();
        const queued = read();
        await settle();
        mockFindRefs.mockReturnValueOnce([]);
        const command = await send('commands', { method: 'POST', body: 'set A1 value n 1' });
        expect(command.status).toBe(202);
        releaseAll();
        expect((await queued).status).toBe(200);
        await Promise.all(overtaken);
        mockExportCSV.mockClear();
        expect((await send('csv')).status).toBe(200);
        expect(mockExportCSV.mock.contexts[0]).toBe(mockExec.mock.contexts.at(-1));
      });

      it('refuses a queued read of a room that became private, and caches nothing for it', async () => {
        const overtaken = await overtakeTwice();
        expect((await send('all', { method: 'DELETE' })).status).toBe(201);
        const outsider = read();
        await settle();
        const init = await send('init-private', {
          method: 'POST',
          headers: OWNER,
          body: JSON.stringify({ snapshot: 'SECRET', acl: PRIVATE_ACL }),
        });
        expect(init.status).toBe(201);
        // The scheduler carries no uid either; it must not vouch for anyone else.
        const trigger = send('fire-trigger?cell=A1', { method: 'POST' });
        await settle();
        releaseAll();
        const refused = await outsider;
        expect(refused.status).toBe(403);
        expect(await refused.text()).toBe('Forbidden');
        expect((await trigger).status).toBe(200);
        for (const res of await Promise.all(overtaken)) expect(res.status).toBe(200);
        holdFetches = 1;
        slowRecord.map.set('meta:linked-public-sources',['neighbor']);
        const owner = send('cells', { headers: OWNER });
        await heldFetches(3);
        held[2]!(new Response(SIBLING_SAVE));
        expect((await owner).status).toBe(200);
      });

      it('fetches the siblings as a reader that is still admitted', async () => {
        markPrivate(slowRecord);
        slowRecord.map.set('meta:linked-public-sources',['neighbor']);
        const overtaken = await overtakeTwice(OWNER);
        const removed = send('cells', { headers: { 'X-EC-Uid': 'uid-reader' } });
        await settle();
        const owner = send('cells', { headers: OWNER });
        await settle();
        slowRecord.map.set(STORAGE_KEYS.metaAcl, { ...PRIVATE_ACL, readers: [] });
        await put('THREE', OWNER);
        held[0]!(siblingMissing());
        await heldFetches(3);
        held[2]!(new Response(SIBLING_SAVE));
        expect((await removed).status).toBe(403);
        expect((await owner).status).toBe(200);
        expect(mockAddSibling).toHaveBeenCalledExactlyOnceWith('neighbor', SIBLING_SAVE);
        releaseAll();
        await Promise.all(overtaken);
      });

      it('keeps the turn of the queued reads while the parent is asked again', async () => {
        const allow = async () => Response.json({ isPrivate: false, canRead: true, canWrite: true });
        parentAccess = allow;
        slowRecord.map.set(STORAGE_KEYS.metaParent, 'book');
        const overtaken = await overtakeTwice();
        const queued = [read(), read()];
        await settle();
        const verdicts: Array<(res: Promise<Response>) => void> = [];
        parentAccess = () => new Promise((resolve) => verdicts.push(resolve));
        held[0]!(new Response(SIBLING_SAVE));
        expect((await overtaken[0]!).status).toBe(200);
        await settle();
        expect(verdicts).toHaveLength(1);
        // One slot is free now, yet later reads join the queue, across writes as well.
        parentAccess = allow;
        queued.push(read());
        await settle();
        await put('THREE');
        queued.push(read());
        await settle();
        expect(held).toHaveLength(2);
        verdicts[0]!(allow());
        await heldFetches(3);
        await put('FOUR');
        held[2]!(new Response(SIBLING_SAVE));
        for (const res of await Promise.all(queued)) expect(res.status).toBe(200);
        expect(parsedSaves()).toEqual(['ZERO', 'ONE', 'ZERO', 'THREE', 'THREE']);
        releaseAll();
        await overtaken[1];
      });

      it('starts over after the access check of a queued read failed', async () => {
        const overtaken = await overtakeTwice();
        const queued = read();
        await settle();
        await put('THREE');
        const get = slowState.storage.get;
        Object.assign(slowState.storage, {
          get: (key: string) => key === STORAGE_KEYS.snapshotMeta ? Promise.resolve(slowRecord.map.get(key)) : Promise.reject(new Error('storage failed')),
        });
        held[0]!(new Response(SIBLING_SAVE));
        await expect(queued).rejects.toThrow('storage failed');
        Object.assign(slowState.storage, { get });
        releaseAll();
        expect((await read()).status).toBe(200);
        await Promise.all(overtaken);
      });
    });
  });

  describe('cross-sheet siblings and blockConcurrencyWhile', () => {
    const SIBLING_SAVE = 'version:1.5\ncell:A1:v:42\n';

    function makeProbedRoom(
      name: string,
      siblingFetch: () => Response | Promise<Response> = () => new Response(SIBLING_SAVE),
    ) {
      const probeRecord: FakeStorageRecord = { map: new Map() };
      const probe = { held: 0, heldAtFetch: [] as number[], record: probeRecord };
      const state = makeState(name, probeRecord);
      Object.assign(state, {
        async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
          probe.held++;
          try {
            return await cb();
          } finally {
            probe.held--;
          }
        },
      });
      const env = withSessionAuth({
        ROOM: makeRoomNamespace((request, roomName) => {
          if (new URL(request.url).pathname !== '/_do/snapshot') {
            return defaultRoomFetch(request, roomName);
          }
          probe.heldAtFetch.push(probe.held);
          return siblingFetch();
        }),
      });
      const probed = new RoomDO(state, env);
      const post = (body: string): Promise<Response> =>
        probed.fetch(
          new Request(`https://do/_do/commands?name=${name}`, { method: 'POST', body }),
        );
      return { room: probed, state, probe, post };
    }

    beforeEach(() => {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => ['right']);
      mockAddSibling.mockClear();
      mockExec.mockClear();
      mockExportCSV.mockClear();
    });

    afterEach(() => {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
    });

    it('lets two rooms that refer to each other run a command at the same time', async () => {
      const rooms = new Map<string, { room?: RoomDO; locked: Promise<unknown> | null }>();
      const namespace = makeRoomNamespace(async (request, roomName) => {
        const target = rooms.get(roomName)!;
        while (target.locked) await target.locked;
        return target.room!.fetch(request);
      });
      for (const name of ['left', 'right']) {
        const entry: { room?: RoomDO; locked: Promise<unknown> | null } = { locked: null };
        const state = makeState(name, { map: new Map() });
        Object.assign(state, {
          async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
            const running = cb();
            entry.locked = running.catch(() => undefined);
            try {
              return await running;
            } finally {
              entry.locked = null;
            }
          },
        });
        entry.room = new RoomDO(state, withSessionAuth({ ROOM: namespace }));
        rooms.set(name, entry);
      }
      mockFindRefs.mockImplementation(() => ['left', 'right']);
      const post = (name: string): Promise<Response> =>
        rooms.get(name)!.room!.fetch(
          new Request(`https://do/_do/commands?name=${name}`, {
            method: 'POST',
            body: 'set D1 value n 1',
          }),
        );
      for (let round = 0; round < 2; round++) {
        const answers = await Promise.all([post('left'), post('right')]);
        expect(answers.map((answer) => answer.status)).toEqual([202, 202]);
      }
      expect(mockAddSibling).toHaveBeenCalledWith('right', 'SNAP');
      expect(mockAddSibling).toHaveBeenCalledWith('left', 'SNAP');
    });

    it('fetches the siblings a command needs before taking the lock', async () => {
      const { probe, post } = makeProbedRoom('left');
      const formula = 'set A1 formula "right"!A1';
      expect((await post(formula)).status).toBe(202);
      expect(mockExec.mock.calls).toEqual([[formula], [formula]]);
      expect(mockExec.mock.contexts[1]).not.toBe(mockExec.mock.contexts[0]);
      expect(mockAddSibling).toHaveBeenCalledExactlyOnceWith('right', SIBLING_SAVE);
      expect((await post('set B1 value n 3')).status).toBe(202);
      expect(mockExec).toHaveBeenCalledTimes(3);
      expect(mockExec.mock.contexts[2]).toBe(mockExec.mock.contexts[1]);
      expect(mockAddSibling).toHaveBeenCalledTimes(2);
      expect(probe.heldAtFetch).toEqual([0, 0]);
      expect(probe.record.map.get(logKey(0))).toBe(formula);
      expect(probe.record.map.get(logKey(1))).toBe('set B1 value n 3');
      expect(probe.record.map.has(logKey(2))).toBe(false);
    });

    it('rebuilds a collected sheet with what its save leaves out', async () => {
      const { room: probed, probe, post } = makeProbedRoom('left');
      const pieces = () => [...probe.record.map.keys()].filter((k) => k.startsWith(UNSAVED_PREFIX));
      const unsaved = 'u'.repeat(SNAPSHOT_CHUNK_BYTES + 1);
      mockExportUnsaved.mockReturnValueOnce(unsaved);
      expect((await post('merge B2:C3')).status).toBe(202);
      expect(pieces()).toHaveLength(2);
      collectSheets();
      mockCreate.mockClear();
      mockExportUnsaved.mockReturnValueOnce('short');
      expect((await post('set A1 value n 1')).status).toBe(202);
      // Two builds: the round that finds the reference, then the round that follows it.
      expect(mockCreate.mock.calls).toEqual([
        [{ snapshot: 'SNAP', unsaved }],
        [{ snapshot: 'SNAP', unsaved }],
      ]);
      expect(pieces().map((k) => probe.record.map.get(k))).toEqual(['short']);

      collectSheets();
      expect((await probed.fetch(new Request('https://do/_do/cells'))).status).toBe(200);
      expect(mockCreate).toHaveBeenLastCalledWith({ snapshot: 'SNAP', unsaved: 'short' });

      // Over the limit, so nothing is stored and only the save remains.
      expect((await post('set A2 value n 1')).status).toBe(202);
      expect(pieces()).toEqual([]);
      collectSheets();
      expect((await probed.fetch(new Request('https://do/_do/cells'))).status).toBe(200);
      expect(mockCreate).toHaveBeenLastCalledWith({ snapshot: 'SNAP' });
    });

    it('starts from the save alone where it dropped the sheet itself', async () => {
      const { room: probed, state, post } = makeProbedRoom('left');
      mockFindRefs.mockImplementation(() => []);
      mockExportUnsaved.mockReturnValueOnce('unsaved');
      expect((await post('set sheet lastrow 9')).status).toBe(202);
      const woken = new RoomDO(state, makeEnv());
      expect((await woken.fetch(new Request('https://do/_do/cells'))).status).toBe(200);
      expect(mockCreate).toHaveBeenLastCalledWith({ snapshot: 'SNAP' });
      mockExec.mockReturnValueOnce(false);
      expect((await post('refused')).status).toBe(413);
      mockCreate.mockClear();
      expect((await probed.fetch(new Request('https://do/_do/cells'))).status).toBe(200);
      expect(mockCreate).toHaveBeenCalledExactlyOnceWith({ snapshot: 'SNAP' });
    });

    it('builds, runs and saves the sheet inside the storage transaction', async () => {
      const { state, post } = makeProbedRoom('left');
      const events: string[] = [];
      const transaction = state.storage.transaction.bind(state.storage);
      state.storage.transaction = async (closure) => {
        events.push('begin');
        return transaction(closure).finally(() => events.push('end'));
      };
      mockFindRefs.mockImplementation(() => []);
      mockCreate.mockImplementationOnce(() => events.push('build'));
      mockExec.mockImplementationOnce(() => void events.push('run'));
      mockSave.mockImplementationOnce(() => {
        events.push('save');
        return 'SNAP';
      });
      expect((await post('set A1 value n 1')).status).toBe(202);
      expect(events).toEqual(['begin', 'build', 'run', 'save', 'end']);
    });

    it.each([
      ['right', 1],
      ['left', 0],
    ])('waits for a turn, unlocked, only to fetch a sibling (%s)', async (ref, fetches) => {
      mockFindRefs.mockImplementation(() => [ref]);
      const { room: probed, probe, post } = makeProbedRoom('left');
      const taken = Array.from({ length: MAX_SIBLING_TURNS }, () => new SiblingTurn());
      for (const turn of taken) turn.take();
      let answered = 0;
      const requests = [
        probed.fetch(new Request('https://do/_do/cells?name=left')),
        post('set A1 value n 1'),
      ].map((request) => request.finally(() => answered++));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(answered).toBe(fetches ? 0 : 2);
      expect(probe.held).toBe(0);
      expect(probe.heldAtFetch).toEqual([]);
      // A single turn coming free is enough for the two requests, in sequence.
      taken[0]!.release();
      expect((await Promise.all(requests)).map((res) => res.status)).toEqual([200, 202]);
      expect(probe.heldAtFetch).toHaveLength(2 * fetches);
      for (const turn of taken) turn.release();
    });

    it('looks the references up again after waiting for a turn', async () => {
      const { probe, post } = makeProbedRoom('left');
      expect((await post('set A1 formula "right"!A1')).status).toBe(202);
      const taken = Array.from({ length: MAX_SIBLING_TURNS }, () => new SiblingTurn());
      for (const turn of taken) turn.take();
      mockExec.mockClear();
      const command = post('set A2 value n 1');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(mockExec).not.toHaveBeenCalled();
      collectSheets();
      for (const turn of taken) turn.release();
      expect((await command).status).toBe(202);
      expect(mockExec).toHaveBeenCalledTimes(2);
      expect(probe.heldAtFetch).toEqual([0, 0]);
    });

    it('gives its turn back under the lock when the command fails', async () => {
      const { state, post } = makeProbedRoom('left');
      const others = Array.from({ length: MAX_SIBLING_TURNS }, () => new SiblingTurn());
      const lock = state.blockConcurrencyWhile.bind(state);
      let free: boolean[] = [];
      state.blockConcurrencyWhile = (section) =>
        lock(() => section().finally(() => (free = others.map((turn) => turn.take()))));
      mockSave.mockImplementationOnce(() => {
        throw new Error('save failed');
      });
      await expect(post('set A1 value n 1')).rejects.toThrow('save failed');
      expect(free).not.toContain(false);
      for (const turn of others) turn.release();
    });

    it('runs a command on a sheet without cross-sheet formulas once, as before', async () => {
      mockFindRefs.mockImplementation(() => []);
      mockResetSibling.mockClear();
      mockRecalc.mockClear();
      const { probe, post } = makeProbedRoom('left');
      expect((await post('set A1 value n 1')).status).toBe(202);
      expect(mockExec).toHaveBeenCalledTimes(1);
      expect(probe.heldAtFetch).toEqual([]);
      expect(mockResetSibling).not.toHaveBeenCalled();
      expect(mockRecalc).not.toHaveBeenCalled();
    });

    it('keeps commands in arrival order while one waits for a sibling', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let fetches = 0;
      const { probe, post } = makeProbedRoom('left', async () => {
        if (fetches++ === 0) await gate;
        return new Response(SIBLING_SAVE);
      });
      const first = post('set A1 formula "right"!A1');
      const second = post('set A1 value n 2');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(probe.record.map.has(logKey(0))).toBe(false);
      release();
      expect((await first).status).toBe(202);
      expect((await second).status).toBe(202);
      expect(probe.record.map.get(logKey(0))).toBe('set A1 formula "right"!A1');
      expect(probe.record.map.get(logKey(1))).toBe('set A1 value n 2');
      expect(probe.heldAtFetch).toEqual([0, 0]);
    });

    it('runs the next command after one that failed', async () => {
      const { state, probe, post } = makeProbedRoom('left');
      const transaction = state.storage.transaction.bind(state.storage);
      let failures = 1;
      Object.assign(state.storage, {
        async transaction<T>(cb: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> {
          if (failures-- > 0) throw new Error('storage transaction failed');
          return transaction(cb);
        },
      });
      const first = post('set A1 value n 1');
      const second = post('set A1 value n 2');
      await expect(first).rejects.toThrow('storage transaction failed');
      expect((await second).status).toBe(202);
      expect(probe.record.map.get(logKey(0))).toBe('set A1 value n 2');
      expect(probe.record.map.has(logKey(1))).toBe(false);
    });

    it('commits a TOC append on a sheet with cross-sheet formulas the same way', async () => {
      const { room: toc, probe } = makeProbedRoom('toc');
      mockFindRefs.mockReturnValueOnce([]);
      const { commit } = await appendTocTwoPhase(toc, 'toc', ['Added']);
      expect(commit?.status).toBe(201);
      expect(mockExec).toHaveBeenCalledTimes(2);
      expect(mockAddSibling).toHaveBeenCalledExactlyOnceWith('right', SIBLING_SAVE);
      expect(probe.heldAtFetch).toEqual([0]);
      expect(probe.record.map.has(logKey(0))).toBe(true);
      expect(probe.record.map.has(logKey(1))).toBe(false);
    });

    it('serves a read between the two rounds from the stored sheet', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let fetches = 0;
      const { room: left, probe, post } = makeProbedRoom('left', async () => {
        if (fetches++ === 0) await gate;
        return new Response(SIBLING_SAVE);
      });
      const command = post('set A1 formula "right"!A1');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockExec).toHaveBeenCalledTimes(1);
      const read = await left.fetch(new Request('https://do/_do/csv?name=left'));
      expect(read.status).toBe(200);
      expect(probe.heldAtFetch).toEqual([0]);
      expect(mockExportCSV.mock.contexts[0]).not.toBe(mockExec.mock.contexts[0]);
      release();
      expect((await command).status).toBe(202);
      expect(mockExec).toHaveBeenCalledTimes(2);
      expect(mockExec.mock.contexts[1]).toBe(mockExportCSV.mock.contexts[0]);
    });
  });

  it.each([
    ['/_do/html', 'POST'],
    ['/_do/csv', 'POST'],
    ['/_do/csv.json', 'POST'],
    ['/_do/md', 'POST'],
    ['/_do/xlsx', 'POST'],
    ['/_do/ods', 'POST'],
    ['/_do/fods', 'POST'],
  ])('wrong method on %s returns 501 (%s)', async (path, method) => {
    const res = await room.fetch(new Request(`https://do${path}`, { method }));
    expect(res.status).toBe(501);
  });

  // Method-gate mutation kills: `request.method === 'GET'` on lines
  // 144 (/_do/log), 156 (/_do/cells), and `=== 'DELETE'` on line 150
  // (/_do/all) all survived mutation to `true`, because no existing
  // test exercised the "right path, wrong method" combo for these
  // three endpoints. Each 501 assertion below pins one method gate.
  it.each([
    ['/_do/log', 'POST'],
    ['/_do/log', 'DELETE'],
    ['/_do/cells', 'POST'],
    ['/_do/cells', 'DELETE'],
    ['/_do/cells/A1', 'POST'],
    ['/_do/all', 'GET'],
    ['/_do/all', 'POST'],
  ])('method gate: %s + %s → 501', async (path, method) => {
    const res = await room.fetch(new Request(`https://do${path}`, { method }));
    expect(res.status).toBe(501);
  });

  it('expires an uncommitted append without reusing the child index', async () => {
    const target = new RoomDO(makeState('book', record), { ...makeEnv(), ETHERCALC_EXPIRE: '60' });
    const reserve = (requestId: string) => target.fetch(appendTocRequest('book', {
      phase: 'reserve', requestId, sheets: [{ title: 'One' }],
    }));
    expect(await (await reserve('first')).json()).toMatchObject({ sheets: [{ subroom: 'book.1' }] });
    expect(record.alarm).toEqual(expect.any(Number));
    record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now() - 120_000);
    record.alarm = null;
    await target.alarm();
    expect([...record.map.keys()]).toEqual([STORAGE_KEYS.metaNextChildIndex]);
    expect(await (await reserve('second')).json()).toMatchObject({ sheets: [{ subroom: 'book.2' }] });
  });

  it('POST /_do/import-append-toc reserves private-parent children without appending TOC', async () => {
    markPrivate(record);
    const privRoom = new RoomDO(makeState('private-parent', record), makeEnv());
    mockExportCSV.mockClear();
    mockExec.mockClear();
    const reserve = await privRoom.fetch(
      appendTocRequest(
        'private-parent',
        {
          phase: 'reserve',
          requestId: 'priv-op',
          sheets: [{ title: 'Secret' }],
        },
        'uid-owner',
      ),
    );
    expect(reserve.status).toBe(201);
    expect(await reserve.json()).toMatchObject({
      requestId: 'priv-op',
      sheets: [{ subroom: 'private-parent.1', title: 'Secret' }],
    });
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('POST /_do/import-append-toc allocates unique child indices and pastes TOC rows', async () => {
    mockExportCSV.mockReturnValue(
      '#url,#title\n/import-append-parent.1,First\n/import-append-parent.2,Second\n',
    );
    mockSave
      .mockReturnValueOnce('TOC-AFTER-1')
      .mockReturnValueOnce('TOC-AFTER-2');
    mockExec.mockClear();
    try {
      const { commit } = await appendTocTwoPhase(room, 'import-append-parent', ['First', 'Alpha']);
      expect(commit?.status).toBe(201);
      expect(await commit?.json()).toEqual({
        requestId: 'req-test',
        firstIndex: 3,
        sheets: [
          {
            subroom: 'import-append-parent.3',
            link: '/import-append-parent.3',
            title: 'First_3',
            row: 4,
          },
          {
            subroom: 'import-append-parent.4',
            link: '/import-append-parent.4',
            title: 'Alpha',
            row: 5,
          },
        ],
      });
      expect(mockExec).toHaveBeenCalledTimes(1);
      expect(String(mockExec.mock.calls[0]?.[0])).toContain('paste A4 all');
    } finally {
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc rejects over-cap title counts and missing room name', async () => {
    const tooMany = await room.fetch(
      appendTocRequest('x', {
        phase: 'reserve',
        requestId: 'too-many-op',
        sheets: Array.from({ length: 300 }, (_, i) => ({ title: `S${i}` })),
      }),
    );
    expect(tooMany.status).toBe(413);
    expect(await tooMany.text()).toBe(`workbook exceeds ${MAX_MULTI_SHEETS} sheets (300)`);

    mockExportCSV.mockReturnValueOnce('#url,#title\n');
    const atLimit = await room.fetch(
      appendTocRequest('x', {
        phase: 'reserve',
        requestId: 'at-limit-op',
        sheets: Array.from({ length: MAX_MULTI_SHEETS }, (_, i) => ({
          title: `S${i}`,
        })),
      }),
    );
    expect(atLimit.status).toBe(201);

    const noName = await room.fetch(
      appendTocRequest(null, {
        phase: 'reserve',
        requestId: 'no-name-op',
        sheets: [{ title: 'A' }],
      }),
    );
    expect(noName.status).toBe(400);
    expect(await noName.text()).toBe('room name required');
  });

  it('POST /_do/import-append-toc returns 413 when clipboard conversion fails', async () => {
    mockExportCSV.mockReturnValue('#url,#title\n');
    const reserve = await room.fetch(
      appendTocRequest('clip-fail', {
        phase: 'reserve',
        requestId: 'clip-fail-op',
        sheets: [{ title: 'X' }],
      }),
    );
    expect(reserve.status).toBe(201);
    mockExec.mockClear();
    (globalThis as { __loadClipboardForceNull?: boolean }).__loadClipboardForceNull = true;
    try {
      const commit = await room.fetch(
        appendTocRequest('clip-fail', {
          phase: 'commit',
          requestId: 'clip-fail-op',
        }),
      );
      expect(commit.status).toBe(413);
      expect(await commit.text()).toBe('command exceeds sheet limits');
      expect(mockExec).not.toHaveBeenCalled();
    } finally {
      (globalThis as { __loadClipboardForceNull?: boolean }).__loadClipboardForceNull = false;
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc returns 413 when the TOC outgrows the export limits', async () => {
    const { ExportSizeError } = await import('@ethercalc/socialcalc-headless');
    const tooLarge = (): never => {
      throw new ExportSizeError();
    };
    const reserveBody = { phase: 'reserve', requestId: 'big-toc-op', sheets: [{ title: 'X' }] };
    mockExportCSV.mockImplementationOnce(tooLarge);
    const refused = await room.fetch(appendTocRequest('big-toc', reserveBody));
    expect(refused.status).toBe(413);
    expect(await refused.text()).toBe('workbook TOC exceeds resource limits');

    expect((await room.fetch(appendTocRequest('big-toc', reserveBody))).status).toBe(201);
    mockExec.mockClear();
    mockExportCSV.mockImplementationOnce(tooLarge);
    const commit = await room.fetch(
      appendTocRequest('big-toc', { phase: 'commit', requestId: 'big-toc-op' }),
    );
    expect(commit.status).toBe(413);
    expect(await commit.text()).toBe('command exceeds sheet limits');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('POST /_do/import-append-toc rejects when existing TOC plus import exceeds sheet cap', async () => {
    const rows = ['#url,#title'];
    for (let i = 1; i <= 256; i++) rows.push(`/cap.${i},T${i}`);
    mockExportCSV.mockReturnValue(rows.join('\n') + '\n');
    try {
      const res = await room.fetch(
        appendTocRequest('cap', {
          phase: 'reserve',
          requestId: 'cap-exceed-op',
          sheets: [{ title: 'Extra' }],
        }),
      );
      expect(res.status).toBe(413);
      expect(await res.text()).toBe(
        `workbook exceeds ${MAX_MULTI_SHEETS} sheets`,
      );
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc rejects empty titles, non-array titles, and bad JSON', async () => {
    const empty = await room.fetch(
      appendTocRequest('x', {
        phase: 'reserve',
        requestId: 'empty-op',
        sheets: [],
      }),
    );
    expect(empty.status).toBe(400);
    expect(await empty.text()).toBe('sheets array required');

    const notArray = await room.fetch(
      appendTocRequest('x', {
        phase: 'reserve',
        requestId: 'not-array-op',
        sheets: 'nope',
      }),
    );
    expect(notArray.status).toBe(400);
    expect(await notArray.text()).toBe('sheets array required');

    const numberSheets = await room.fetch(
      appendTocRequest('x', {
        phase: 'reserve',
        requestId: 'number-sheets-op',
        sheets: 7,
      }),
    );
    expect(numberSheets.status).toBe(400);
    expect(await numberSheets.text()).toBe('sheets array required');

    const noPhase = await room.fetch(
      appendTocRequest('x', {
        requestId: 'no-phase-op',
      }),
    );
    expect(noPhase.status).toBe(400);
    expect(await noPhase.text()).toBe('phase required');

    const badJson = await room.fetch(appendTocRequest('x', '{'));
    expect(badJson.status).toBe(400);
    expect(await badJson.text()).toBe('invalid JSON body');
  });

  it('POST /_do/import-append-toc header-only TOC does not invent links', async () => {
    mockExportCSV.mockReturnValue('#url,#title\n');
    mockSave.mockReturnValueOnce('TOC');
    try {
      const { commit } = await appendTocTwoPhase(room, 'header-only', ['Only']);
      expect(commit?.status).toBe(201);
      const json = (await commit?.json()) as {
        firstIndex: number;
        sheets: Array<{ subroom: string; link: string; title: string; row: number }>;
      };
      expect(json.firstIndex).toBe(1);
      expect(json.sheets[0]).toEqual({
        subroom: 'header-only.1',
        link: '/header-only.1',
        title: 'Only',
        row: 2,
      });
    } finally {
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc tolerates single-column existing TOC rows', async () => {
    mockExportCSV.mockReturnValue('#url,#title\n\n/only-link\n');
    mockSave.mockReturnValueOnce('TOC');
    mockExec.mockClear();
    try {
      const { commit } = await appendTocTwoPhase(room, 'onecol', ['Added']);
      expect(commit?.status).toBe(201);
      const json = (await commit?.json()) as { firstIndex: number; sheets: Array<{ title: string; row: number }> };
      expect(json.firstIndex).toBe(1);
      expect(json.sheets[0]?.title).toBe('Added');
      expect(json.sheets[0]?.title).not.toContain('Stryker');
      const command = String(mockExec.mock.calls[0]?.[0]);
      expect(command).not.toContain('#url');
      expect(command).toContain('paste A4 all');
    } finally {
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc whitespace-only title becomes SheetN', async () => {
    mockExportCSV.mockReturnValue('#url,#title\n');
    mockSave.mockReturnValueOnce('TOC');
    try {
      const { commit } = await appendTocTwoPhase(room, 'ws', ['   ']);
      expect(commit?.status).toBe(201);
      const json = (await commit?.json()) as { sheets: Array<{ title: string; row: number }> };
      expect(json.sheets[0]?.title).toBe('Sheet1');
    } finally {
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc hands TOC rows to the text-cell importer as written', async () => {
    mockExportCSV.mockReturnValue('#url,#title\n');
    mockSave.mockReturnValueOnce('TOC');
    mockExec.mockClear();
    try {
      // Neither CSV-quoted nor typed: a title that looks like a formula, a
      // number or a quoted field is still the title.
      const titles = ['He said "hi"', "='other-room'!A1", '007'];
      const { commit } = await appendTocTwoPhase(room, 'quote', titles);
      expect(commit?.status).toBe(201);
      expect(mockExec.mock.calls[0]?.[0]).toBe(
        `loadclipboard ${JSON.stringify(titles.map((title, i) => [`/quote.${i + 1}`, title]))}\npaste A2 all`,
      );
    } finally {
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it.each([
    ['null sheet', [null]],
    ['number sheet', [7]],
    ['missing title', [{}]],
    ['non-string titles', [{ title: 123 }, { title: null }]],
  ])('POST /_do/import-append-toc rejects %s', async (_label, sheets) => {
    const reserve = await room.fetch(
      appendTocRequest('bad-title', {
        phase: 'reserve',
        requestId: `bad-title-${_label.replaceAll(' ', '-')}`,
        sheets,
      }),
    );
    expect(reserve.status).toBe(400);
    expect(await reserve.text()).toBe('sheets array required');
  });

  it('POST /_do/import-append-toc truncates sheet titles at the shared limit', async () => {
    const reserve = await room.fetch(
      appendTocRequest('long-title', {
        phase: 'reserve',
        requestId: 'long-title-op',
        sheets: [{ title: 'x'.repeat(MAX_MULTI_SHEET_TITLE_LENGTH + 1) }],
      }),
    );
    expect(reserve.status).toBe(201);
    const body = (await reserve.json()) as {
      sheets: Array<{ title: string }>;
    };
    expect(body.sheets[0]?.title).toBe('x'.repeat(MAX_MULTI_SHEET_TITLE_LENGTH));
  });

  it('POST /_do/import-append-toc broadcasts execute frames to connected peers', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog, { legacy: false });
    const { state } = makeWsAwareState('import-bcast', record, [peer]);
    const bcastRoom = new RoomDO(state, makeEnv());
    mockExportCSV.mockReturnValue('#url,#title\n');
    mockSave.mockReturnValueOnce('TOC');
    try {
      const { commit } = await appendTocTwoPhase(bcastRoom, 'import-bcast', ['B']);
      expect(commit?.status).toBe(201);
      expect(peerLog.sent.length).toBeGreaterThan(0);
      const payload = peerLog.sent.map(String).join('\n');
      expect(payload).toContain('execute');
      expect(payload).toContain('"user":""');
    } finally {
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc trims aged DO audit keys once seq reaches the keep window', async () => {
    record.map.set(auditKey(0), 'oldest-audit');
    record.map.set(auditKey(1), 'kept-audit');
    record.map.set(auditKey(AUDIT_HISTORY_KEEP - 1), 'aged-audit');
    record.map.set(logKey(AUDIT_HISTORY_KEEP - 1), 'aged-log');
    mockExportCSV.mockReturnValue('#url,#title\n');
    mockSave.mockReturnValueOnce('TOC');
    try {
      const { commit } = await appendTocTwoPhase(room, 'trim-audit', ['X']);
      expect(commit?.status).toBe(201);
      expect(record.map.has(auditKey(AUDIT_HISTORY_KEEP))).toBe(true);
      expect(record.map.has(auditKey(0))).toBe(false);
      expect(record.map.get(auditKey(1))).toBe('kept-audit');
    } finally {
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc returns 413 when the paste command exceeds sheet limits', async () => {
    mockExportCSV.mockReturnValue('#url,#title\n');
    const reserve = await room.fetch(
      appendTocRequest('huge-cmd', {
        phase: 'reserve',
        requestId: 'huge-cmd-op',
        sheets: [{ title: 'X' }],
      }),
    );
    expect(reserve.status).toBe(201);
    (globalThis as { __loadClipboardHuge?: boolean }).__loadClipboardHuge = true;
    try {
      const commit = await room.fetch(
        appendTocRequest('huge-cmd', {
          phase: 'commit',
          requestId: 'huge-cmd-op',
        }),
      );
      expect(commit.status).toBe(413);
      expect(await commit.text()).toBe('command exceeds sheet limits');
    } finally {
      (globalThis as { __loadClipboardHuge?: boolean }).__loadClipboardHuge = false;
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('returns row 2 for empty TOC commit', async () => {
    const roomName = 'empty-toc-parent';
    const emptyRoom = new RoomDO(makeState(roomName, record), makeEnv());
    mockExportCSV.mockReturnValue('');
    mockExportCells.mockReturnValueOnce({ A1: { datatype: null, datavalue: '' } });
    mockExec.mockClear();
    const reserve = await emptyRoom.fetch(
      appendTocRequest(roomName, {
        phase: "reserve",
        requestId: "empty-toc-op",
        sheets: [{ title: "First" }],
      }),
    );
    expect(reserve.status).toBe(201);

    const commit = await emptyRoom.fetch(
      appendTocRequest(roomName, {
        phase: "commit",
        requestId: "empty-toc-op",
      }),
    );
    expect(commit.status).toBe(201);
    const json = (await commit.json()) as { sheets: Array<{ row: number }> };
    expect(json.sheets[0]?.row).toBe(2);
    expect(mockExec.mock.calls[0]?.[0]).toBe(
      'loadclipboard [["#url","#title"],["/empty-toc-parent.1","First"]]\n' + 'paste A1 all',
    );
  });

  it('appends below cells that only display as blank', async () => {
    mockExportCSV.mockReturnValueOnce(',\n,\n').mockReturnValueOnce(',\n,\n');
    mockExportCells.mockReturnValueOnce({
      A1: { datatype: null, datavalue: '' },
      B2: { datatype: 'f', datavalue: '' },
    });
    const { commit } = await appendTocTwoPhase(room, 'blank', ['First']);
    expect(await commit?.json()).toMatchObject({ sheets: [{ row: 3 }] });
    expect(mockExec.mock.calls[0]?.[0]).toBe('loadclipboard [["/blank.1","First"]]\npaste A3 all');
  });

  it("returns row 3 for legacy TOC with blank row 1 and header at row 2", async () => {
    const roomName = "blank1-header2-parent";
    const blankRoom = new RoomDO(
      makeState(roomName, record),
      makeEnv(),
    );
    mockExportCSV.mockReturnValue("\n#url,#title\n");
    const reserve = await blankRoom.fetch(
      appendTocRequest(roomName, {
        phase: "reserve",
        requestId: "blank1-op",
        sheets: [{ title: "Child" }],
      }),
    );
    expect(reserve.status).toBe(201);

    const commit = await blankRoom.fetch(
      appendTocRequest(roomName, {
        phase: "commit",
        requestId: "blank1-op",
      }),
    );
    expect(commit.status).toBe(201);
    const json = (await commit.json()) as { sheets: Array<{ row: number }> };
    expect(json.sheets[0]?.row).toBe(3);
  });

  it("returns consecutive rows for multi-sheet commit", async () => {
    const roomName = "multi-sheet-parent";
    const multiRoom = new RoomDO(
      makeState(roomName, record),
      makeEnv(),
    );
    mockExportCSV.mockReturnValue("#url,#title\n");
    const reserve = await multiRoom.fetch(
      appendTocRequest(roomName, {
        phase: "reserve",
        requestId: "multi-op",
        sheets: [{ title: "S1" }, { title: "S2" }, { title: "S3" }],
      }),
    );
    expect(reserve.status).toBe(201);

    const commit = await multiRoom.fetch(
      appendTocRequest(roomName, {
        phase: "commit",
        requestId: "multi-op",
      }),
    );
    expect(commit.status).toBe(201);
    const json = (await commit.json()) as { sheets: Array<{ row: number }> };
    expect(json.sheets.map((s) => s.row)).toEqual([2, 3, 4]);
  });

  it('committed retry returns persisted same rows from reservation marker', async () => {
    const roomName = 'retry-row-parent';
    const retryRoom = new RoomDO(makeState(roomName, record), makeEnv());
    mockExportCSV.mockReturnValue('#url,#title\n/old.1,Old\n');
    mockExec.mockClear();
    const reserve = await retryRoom.fetch(
      appendTocRequest(roomName, {
        phase: "reserve",
        requestId: "retry-row-op",
        sheets: [{ title: "New1" }, { title: "New2" }],
      }),
    );
    expect(reserve.status).toBe(201);

    const firstCommit = await retryRoom.fetch(
      appendTocRequest(roomName, {
        phase: "commit",
        requestId: "retry-row-op",
      }),
    );
    expect(firstCommit.status).toBe(201);
    const firstJson = await firstCommit.json();

    const secondCommit = await retryRoom.fetch(
      appendTocRequest(roomName, {
        phase: "commit",
        requestId: "retry-row-op",
      }),
    );
    expect(secondCommit.status).toBe(201);
    const secondJson = await secondCommit.json();

    expect(secondJson).toEqual(firstJson);
    expect((secondJson as { sheets: Array<{ row: number }> }).sheets.map((s) => s.row)).toEqual([
      3, 4,
    ]);
    expect(mockExec).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["absent tocStartRow", undefined],
    ["non-number tocStartRow", "invalid-row"],
    ["non-integer tocStartRow", 2.5],
    ["row < 2", 1],
  ])("malformed committed marker with %s returns exact 500 and does not republish", async (_label, invalidRow) => {
    const roomName = "malformed-marker-parent";
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog, { legacy: false });
    const { state } = makeWsAwareState(roomName, record, [peer]);
    const d1Calls: D1Call[] = [];
    const malformedRoom = new RoomDO(
      state,
      makeEnvWithParentAccess(
        () =>
          Response.json(
            { created: false, parent: roomName },
            { status: 201 },
          ),
        [],
        { d1Calls },
      ),
    );

    const resKey = `meta:multi-reservation:malformed-op`;
    const reservation: Record<string, unknown> = {
      uid: null,
      createdAt: Date.now(),
      firstIndex: 1,
      requestedTitles: ["Sheet1"],
      committedAt: Date.now(),
      sheets: [{ subroom: `${roomName}.1`, link: `/${roomName}.1`, title: "Sheet1" }],
    };
    if (invalidRow !== undefined) {
      reservation.tocStartRow = invalidRow;
    }
    record.map.set(resKey, reservation);
    mockExec.mockClear();

    const commit = await malformedRoom.fetch(
      appendTocRequest(roomName, {
        phase: "commit",
        requestId: "malformed-op",
      }),
    );

    expect(commit.status).toBe(500);
    expect(await commit.text()).toBe("reservation row is unavailable");
    expect(mockExec).not.toHaveBeenCalled();
    expect(d1Calls).toHaveLength(0);
    expect(peerLog.sent).toHaveLength(0);
  });
});

describe('RoomDO — effective parent access and trusted reads', () => {
  const allowReadWrite = {
    isPrivate: true,
    canRead: true,
    canWrite: true,
  };

  it('derives each access verdict from the immutable parent marker', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
    };
    const requests: Request[] = [];
    const parentIds: string[] = [];
    const room = new RoomDO(
      makeState('child', record),
      makeEnvWithParentAccess(
        () => Response.json({
          isPrivate: true,
          canRead: true,
          canWrite: false,
        }),
        requests,
        { parentIds },
      ),
    );

    const response = await room.fetch(
      new Request('https://do/_do/access?name=child', {
        headers: { 'X-EC-Uid': 'uid-reader' },
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      isPrivate: true,
      canRead: true,
      canWrite: false,
      parented: true,
    });
    expect(parentIds).toEqual(['parent']);
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).pathname).toBe('/_do/access');
    expect(requests[0]!.headers.get('X-EC-Uid')).toBe('uid-reader');
  });

  it.each([
    ['HTTP snapshot', '/_do/snapshot'],
    ['export', '/_do/csv'],
  ])('denies anonymous derived-private child access over %s', async (_label, path) => {
    const record: FakeStorageRecord = {
      map: new Map([
        [STORAGE_KEYS.metaParent, 'parent'],
        [STORAGE_KEYS.snapshot, 'SECRET-SAVE'],
      ]),
    };
    const room = new RoomDO(
      makeState(`derived-private-${_label}`, record),
      makeEnvWithParentAccess(() =>
        Response.json({
          isPrivate: true,
          canRead: false,
          canWrite: false,
        }),
      ),
    );
    const response = await room.fetch(
      new Request(`https://do${path}?name=derived-private-${_label}`),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Forbidden');
  });

  it('closes an anonymous derived-private child WebSocket before dispatch', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
    };
    const { state } = makeWsAwareState('derived-private-ws', record, []);
    const room = new RoomDO(
      state,
      makeEnvWithParentAccess(() =>
        Response.json({
          isPrivate: true,
          canRead: false,
          canWrite: false,
        }),
      ),
    );
    const log: FakeWsLog = { sent: [] };
    const socket = makeFakeWs(log, {
      user: 'anonymous',
      room: 'derived-private-ws',
      auth: '',
    });
    await room.webSocketMessage(
      socket,
      JSON.stringify({
        type: 'ask.log',
        room: 'derived-private-ws',
        user: 'anonymous',
      }),
    );
    expect(log.closed).toBe(true);
    expect(log.closeCode).toBe(1008);
  });

  it('refuses to rename a child even when its parent allows every operation', async () => {
    const record: FakeStorageRecord = {
      map: new Map([
        [STORAGE_KEYS.metaParent, 'parent'],
        [STORAGE_KEYS.snapshot, 'SECRET-SAVE'],
      ]),
    };
    const room = new RoomDO(
      makeState('rename-child', record),
      makeEnvWithParentAccess(() =>
        Response.json({
          isPrivate: false,
          canRead: true,
          canWrite: true,
        }),
      ),
    );
    const response = await room.fetch(
      new Request('https://do/_do/rename?name=rename-child', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ to: 'public-target' }),
      }),
    );
    expect(response.status).toBe(409);
    expect(await response.text()).toBe('Private room rename is not supported');
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SECRET-SAVE');
  });

  it.each([
    ['answered', () => Response.json(allowReadWrite)],
    ['failed', () => {
      throw new Error('parent unavailable');
    }],
  ])('leaves no deadline timer armed once the parent has %s', async (_label, parentFetch) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const uncancellable = vi.spyOn(AbortSignal, 'timeout');
    vi.useFakeTimers();
    try {
      const room = new RoomDO(
        makeState(`deadline-released-${_label}`, {
          map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
        }),
        makeEnvWithParentAccess(parentFetch),
      );
      for (let i = 0; i < 3; i += 1) {
        await room.fetch(new Request('https://do/_do/access?name=child'));
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(uncancellable).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      uncancellable.mockRestore();
      consoleError.mockRestore();
    }
  });

  it('fails closed when the parent has not answered within 5 seconds', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const room = new RoomDO(
        makeState('deadline-elapsed', {
          map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
        }),
        makeEnvWithParentAccess(
          (request) =>
            new Promise<Response>((_resolve, reject) => {
              request.signal.addEventListener('abort', () => {
                reject(request.signal.reason);
              });
            }),
        ),
      );
      let settled = false;
      const pending = room
        .fetch(new Request('https://do/_do/access?name=child'))
        .finally(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await (await pending).json()).toMatchObject({
        isPrivate: true,
        canRead: false,
        canWrite: false,
      });
      expect(consoleError).toHaveBeenCalledWith(
        'room-parent-access-failed',
        expect.objectContaining({ reason: 'The operation timed out' }),
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      consoleError.mockRestore();
    }
  });

  /** A workbook sheet holding one socket per `uids` entry (`null` = anonymous). */
  function makeChildWithPeers(
    uids: ReadonlyArray<string | null>,
    verdict: (uid: string | null) => unknown,
  ) {
    const socket = (log: FakeWsLog, uid: string | null): WebSocket =>
      makeFakeWs(log, {
        user: 'u',
        room: 'child',
        auth: 'child',
        ...(uid === null ? {} : { uid, sessionExp: FUTURE_SESSION_EXP }),
      });
    const logs = uids.map((): FakeWsLog => ({ sent: [] }));
    const { state } = makeWsAwareState(
      'fan-out-child',
      { map: new Map([[STORAGE_KEYS.metaParent, 'parent']]) },
      uids.map((uid, index) => socket(logs[index]!, uid)),
    );
    const requests: Request[] = [];
    const room = new RoomDO(
      state,
      makeEnvWithParentAccess(
        async (request) => Response.json(await verdict(request.headers.get('X-EC-Uid'))),
        requests,
      ),
    );
    const sender = socket({ sent: [] }, 'uid-sender');
    return {
      relay: (ecell = 'A1') =>
        room.webSocketMessage(
          sender,
          JSON.stringify({ type: 'ecell', room: 'child', user: 'u', ecell }),
        ),
      lookups: () =>
        requests
          .map((request) => request.headers.get('X-EC-Uid'))
          .filter((uid) => uid !== 'uid-sender'),
      logs,
    };
  }
  const privateVerdict = (uid: string | null) => {
    const member = uid === 'uid-sender' || uid === 'uid-reader';
    return { isPrivate: true, canRead: member, canWrite: member };
  };

  it('asks a private parent once per distinct uid when relaying a frame to peers', async () => {
    const child = makeChildWithPeers(
      ['uid-reader', 'uid-reader', null, null, 'uid-revoked', 'uid-revoked'],
      privateVerdict,
    );
    await child.relay();

    expect(child.lookups()).toEqual(['uid-reader', null, 'uid-revoked']);
    expect(child.logs.map((log) => log.sent.length)).toEqual([1, 1, 0, 0, 0, 0]);
    expect(child.logs.map((log) => log.closed === true)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
  });

  it('asks a public parent once per relayed frame whatever uids the peers carry', async () => {
    const child = makeChildWithPeers(['uid-1', null, 'uid-2', 'uid-3'], () => ({
      isPrivate: false,
      canRead: true,
      canWrite: true,
    }));
    await child.relay();
    await child.relay();

    expect(child.lookups()).toEqual(['uid-1', 'uid-1']);
    expect(child.logs.map((log) => log.sent.length)).toEqual([2, 2, 2, 2]);
    expect(child.logs.some((log) => log.closed)).toBe(false);
  });

  it('does not share an unreadable verdict that is not marked private', async () => {
    const child = makeChildWithPeers(['uid-1', 'uid-2'], (uid) => ({
      isPrivate: false,
      canRead: uid === 'uid-sender',
      canWrite: uid === 'uid-sender',
    }));
    await child.relay();

    expect(child.lookups()).toEqual(['uid-1', 'uid-2']);
    expect(child.logs.map((log) => log.sent.length)).toEqual([0, 0]);
    expect(child.logs.every((log) => log.closed)).toBe(true);
  });

  it('pools frames relayed during a peer re-check into one later re-check', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const child = makeChildWithPeers(['uid-reader', 'uid-stranger', null], async (uid) => {
      if (uid !== 'uid-sender') await held;
      return privateVerdict(uid);
    });
    const first = child.relay('A1');
    await vi.waitFor(() => expect(child.lookups()).toEqual(['uid-reader']));
    const queued = [child.relay('A2'), child.relay('A3'), child.relay('A4')];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(child.lookups()).toEqual(['uid-reader']);
    release();
    await Promise.all([first, ...queued]);

    // Together the queued frames cost one more lookup, for the reader; the
    // sockets closed by the first re-check are not looked up a second time.
    expect(child.lookups()).toEqual(['uid-reader', 'uid-stranger', null, 'uid-reader']);
    expect(
      child.logs[0]!.sent.map((frame) => (JSON.parse(frame) as { ecell: string }).ecell),
    ).toEqual(['A1', 'A2', 'A3', 'A4']);
    expect(child.logs.map((log) => log.closeReason)).toEqual([
      undefined,
      'Session invalid',
      'Session invalid',
    ]);
    expect(child.logs[1]!.sent).toEqual([]);
    expect(child.logs[2]!.sent).toEqual([]);
  });

  it('does not synthesize a uid for an anonymous parent lookup', async () => {
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('anonymous-child', {
        map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
      }),
      makeEnvWithParentAccess(
        (request) =>
          request.headers.has('X-EC-Uid')
            ? Response.json({ isPrivate: false, canRead: true, canWrite: true })
            : Response.json({ isPrivate: true, canRead: false, canWrite: false }),
        requests,
      ),
    );
    const response = await room.fetch(new Request('https://do/_do/access?name=anonymous-child'));
    expect(await response.json()).toMatchObject({
      isPrivate: true,
      canRead: false,
      canWrite: false,
    });
    expect(requests[0]!.headers.get('X-EC-Uid')).toBeNull();
  });

  it.each([
    ['non-200', () => new Response('no', { status: 403 })],
    ['unexpected 2xx', () => Response.json(allowReadWrite, { status: 201 })],
    ['null body', () => Response.json(null)],
    ['missing fields', () => Response.json({ canRead: true })],
    ['wrong field types', () => Response.json({
      isPrivate: 'yes',
      canRead: true,
      canWrite: false,
    })],
    ['throw', () => {
      throw new Error('parent unavailable');
    }],
    ['throw non-Error', () => {
      throw 'parent unavailable';
    }],
  ])('fails parent access closed for %s', async (_label, parentFetch) => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
    };
    const room = new RoomDO(
      makeState(`child-${_label}`, record),
      makeEnvWithParentAccess(parentFetch),
    );
    const response = await room.fetch(
      new Request('https://do/_do/access?name=child'),
    );
    expect(await response.json()).toMatchObject({
      isPrivate: true,
      canRead: false,
      canWrite: false,
    });
  });

  it.each([
    [
      'conflicting metadata',
      new Map<string, unknown>([
        [STORAGE_KEYS.metaParent, 'parent'],
        [STORAGE_KEYS.metaAccess, 'private'],
        [STORAGE_KEYS.metaAcl, PRIVATE_ACL],
      ]),
    ],
    ['blank parent', new Map<string, unknown>([[STORAGE_KEYS.metaParent, '']])],
    ['self parent', new Map<string, unknown>([[STORAGE_KEYS.metaParent, 'child']])],
    ['non-string parent', new Map<string, unknown>([[STORAGE_KEYS.metaParent, 7]])],
  ])('fails closed for %s without querying the parent', async (_label, map) => {
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('child', { map }),
      makeEnvWithParentAccess(() => Response.json(allowReadWrite), requests),
    );
    const response = await room.fetch(
      new Request('https://do/_do/access?name=child', {
        headers: { 'X-EC-Uid': 'uid-owner' },
      }),
    );
    expect(await response.json()).toMatchObject({
      isPrivate: true,
      canRead: false,
      canWrite: false,
    });
    expect(requests).toHaveLength(0);
  });

  it.each([
    ['a direct lookup', '', '1'],
    ['a lookup two markers down the chain', '&depth=2', '3'],
    ['the last allowed lookup', '&depth=3', '4'],
  ])('counts the parent marker it follows for %s', async (_label, query, forwarded) => {
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('child', { map: new Map([[STORAGE_KEYS.metaParent, 'parent']]) }),
      makeEnvWithParentAccess(() => Response.json(allowReadWrite), requests),
    );
    const response = await room.fetch(
      new Request(`https://do/_do/access?name=child${query}`),
    );
    expect(await response.json()).toMatchObject({ canRead: true, canWrite: true });
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).searchParams.get('depth')).toBe(forwarded);
  });

  it.each([
    ['at the limit', 'name=child&depth=4', 'child'],
    ['past the limit', 'name=child&depth=400', 'child'],
    ['negative', 'name=child&depth=-1', 'child'],
    ['not a number', 'name=child&depth=deep', 'child'],
    ['at the limit in an unnamed room', 'depth=4', null],
  ])('stops a parent chain whose depth is %s without querying further', async (
    _label,
    query,
    name,
  ) => {
    const requests: Request[] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const room = new RoomDO(
      makeState('child', { map: new Map([[STORAGE_KEYS.metaParent, 'parent']]) }),
      makeEnvWithParentAccess(() => Response.json(allowReadWrite), requests),
    );
    try {
      const response = await room.fetch(new Request(`https://do/_do/access?${query}`));
      expect(await response.json()).toEqual({
        isPrivate: true,
        canRead: false,
        canWrite: false,
        parented: true,
        parent: 'parent',
      });
      expect(requests).toHaveLength(0);
      expect(consoleError).toHaveBeenCalledWith('room-parent-depth-exceeded', { room: name });
    } finally {
      consoleError.mockRestore();
    }
  });

  it('answers a chained lookup from its own ACL when it has no parent marker', async () => {
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('workbook', { map: new Map() }),
      makeEnvWithParentAccess(() => Response.json(allowReadWrite), requests),
    );
    const response = await room.fetch(
      new Request('https://do/_do/access?name=workbook&depth=4'),
    );
    expect(await response.json()).toMatchObject({
      isPrivate: false,
      canRead: true,
      canWrite: true,
      parented: false,
    });
    expect(requests).toHaveLength(0);
  });

  it('bounds a chain of nested sheets at four markers, on lookup and on creation', async () => {
    const sheet = (level: number) => `book${'.1'.repeat(level)}`;
    const requests: Request[] = [];
    const rooms = new Map<string, RoomDO>();
    const env = makeEnvWithParentAccess(
      (request) => rooms.get(new URL(request.url).searchParams.get('name')!)!.fetch(request),
      requests,
    );
    for (let level = 0; level <= 6; level++) {
      const map = new Map<string, unknown>();
      if (level > 0) map.set(STORAGE_KEYS.metaParent, sheet(level - 1));
      rooms.set(sheet(level), new RoomDO(makeState(sheet(level), { map }), env));
    }
    const verdict = async (level: number): Promise<unknown> => {
      requests.length = 0;
      const response = await rooms
        .get(sheet(level))!
        .fetch(new Request(`https://do/_do/access?name=${sheet(level)}`));
      return response.json();
    };
    const create = async (level: number): Promise<number> => {
      const child = new RoomDO(makeState(`new-${level}`, { map: new Map() }), env);
      const response = await child.fetch(
        childSnapshotRequest(
          `${sheet(level - 1)}.2`,
          { parent: sheet(level - 1), snapshot: '', mode: 'create' },
          null,
        ),
      );
      return response.status;
    };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await verdict(4)).toMatchObject({ isPrivate: false, canRead: true, canWrite: true });
      expect(requests.map((request) => new URL(request.url).searchParams.get('name'))).toEqual([
        sheet(3),
        sheet(2),
        sheet(1),
        sheet(0),
      ]);
      expect(consoleError).not.toHaveBeenCalled();
      expect(await create(4)).toBe(201);

      for (const level of [5, 6]) {
        expect(await verdict(level)).toMatchObject({
          isPrivate: true,
          canRead: false,
          canWrite: false,
        });
        expect(requests).toHaveLength(4);
      }
      expect(await create(5)).toBe(403);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('counts the marker a new child would carry, but not a dotted name', async () => {
    const requests: Request[] = [];
    const env = makeEnvWithParentAccess(
      () => Response.json({ isPrivate: false, canRead: true, canWrite: true }),
      requests,
    );
    const child = new RoomDO(makeState('new-child', { map: new Map() }), env);
    const created = await child.fetch(
      childSnapshotRequest('parent.1', { parent: 'parent', snapshot: '', mode: 'create' }),
    );
    expect(created.status).toBe(201);
    expect(new URL(requests[0]!.url).searchParams.get('depth')).toBe('1');

    const dotted = new RoomDO(makeState('dotted', { map: new Map() }), env);
    const write = await dotted.fetch(new Request('https://do/_do/snapshot?name=public.2', {
      method: 'PUT', body: 'SAVE',
    }));
    expect(write.status).toBe(201);
    expect(new URL(requests.at(-1)!.url).searchParams.get('depth')).toBe('0');
  });

  it.each([
    ['access only', STORAGE_KEYS.metaAccess, 'private'],
    ['ACL only', STORAGE_KEYS.metaAcl, PRIVATE_ACL],
  ])('denies a snapshot read for a parent marker with %s metadata', async (_label, key, value) => {
    const record: FakeStorageRecord = {
      map: new Map([
        [STORAGE_KEYS.metaParent, 'parent'],
        [key, value],
        [STORAGE_KEYS.snapshot, 'SECRET-SAVE'],
      ]),
    };
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState(`conflicting-${_label}`, record),
      makeEnvWithParentAccess(() => Response.json(allowReadWrite), requests),
    );
    const response = await room.fetch(
      new Request('https://do/_do/snapshot?name=child', {
        headers: {
          'X-EC-Uid': 'uid-owner',
          'X-EC-Parent-Read': 'parent',
        },
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Forbidden');
    expect(requests).toHaveLength(0);
  });

  it.each([
    ['null verdict', null],
    ['primitive verdict', 'public'],
    ['missing isPrivate', { canRead: true, canWrite: true }],
    ['missing canRead', { isPrivate: true, canWrite: true }],
    ['missing canWrite', { isPrivate: true, canRead: true }],
    ['invalid isPrivate', { isPrivate: 'yes', canRead: true, canWrite: true }],
    ['invalid canRead', { isPrivate: true, canRead: 'yes', canWrite: true }],
    ['invalid canWrite', { isPrivate: true, canRead: true, canWrite: 'yes' }],
  ])('denies an actual snapshot read for a parent verdict with %s', async (_label, verdict) => {
    const record: FakeStorageRecord = {
      map: new Map([
        [STORAGE_KEYS.metaParent, 'parent'],
        [STORAGE_KEYS.snapshot, 'SECRET-SAVE'],
      ]),
    };
    const room = new RoomDO(
      makeState(`malformed-verdict-${_label}`, record),
      makeEnvWithParentAccess(() => Response.json(verdict)),
    );
    const response = await room.fetch(
      new Request('https://do/_do/snapshot?name=child', {
        headers: { 'X-EC-Uid': 'uid-owner' },
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Forbidden');
  });

  it('denies a revoked reader when stale local ACL metadata remains beside the parent marker', async () => {
    const record: FakeStorageRecord = {
      map: new Map<string, unknown>([
        [STORAGE_KEYS.metaParent, 'parent'],
        [STORAGE_KEYS.metaAccess, 'private'],
        [STORAGE_KEYS.metaAcl, PRIVATE_ACL],
      ]),
    };
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('stale-reader-child', record),
      makeEnvWithParentAccess(
        () =>
          Response.json({
            isPrivate: true,
            canRead: false,
            canWrite: false,
          }),
        requests,
      ),
    );
    const response = await room.fetch(
      new Request('https://do/_do/access?name=stale-reader-child', {
        headers: { 'X-EC-Uid': 'uid-reader' },
      }),
    );
    expect(await response.json()).toMatchObject({
      isPrivate: true,
      canRead: false,
      canWrite: false,
    });
    expect(requests).toHaveLength(0);
  });

  it('accepts only a marker-matched trusted parent snapshot read', async () => {
    const record: FakeStorageRecord = {
      map: new Map([
        [STORAGE_KEYS.metaParent, 'parent'],
        [STORAGE_KEYS.snapshot, 'SECRET-SAVE'],
      ]),
    };
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('child', record),
      makeEnvWithParentAccess(
        () => Response.json({
          isPrivate: true,
          canRead: false,
          canWrite: false,
        }),
        requests,
      ),
    );

    const trusted = await room.fetch(
      new Request('https://do/_do/snapshot?name=child', {
        headers: { 'X-EC-Parent-Read': 'parent' },
      }),
    );
    expect(trusted.status).toBe(200);
    expect(await trusted.text()).toBe('SECRET-SAVE');
    expect(requests).toHaveLength(0);

    // Chunked snapshot also skips parent lookup on trustedParentRead and emits X-EC-Source-Private on direct private reads.
    const chunkedRecord: FakeStorageRecord = { map: new Map(), alarm: null };
    chunkedRecord.map.set(STORAGE_KEYS.metaParent, 'parent');
    chunkedRecord.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 1, bytes: 6 });
    chunkedRecord.map.set(snapshotChunkKey(0), 'CHUNK0');
    chunkedRecord.map.set(STORAGE_KEYS.metaUpdatedAt, 100);
    const chunkedRoom = new RoomDO(
      makeState('child-chunked', chunkedRecord),
      makeEnvWithParentAccess(
        () => Response.json({ isPrivate: true, canRead: true, canWrite: false }),
        requests,
      ),
    );
    const trustedChunked = await chunkedRoom.fetch(
      new Request('https://do/_do/snapshot?name=child-chunked', {
        headers: { 'X-EC-Parent-Read': 'parent' },
      }),
    );
    expect(trustedChunked.status).toBe(200);
    expect(await trustedChunked.text()).toBe('CHUNK0');
    expect(trustedChunked.headers.get('X-EC-Source-Private')).toBeNull();
    expect(requests).toHaveLength(0);

    const directPrivateChunked = await chunkedRoom.fetch(
      new Request('https://do/_do/snapshot?name=child-chunked', {
        headers: { 'X-EC-Uid': 'owner-1' },
      }),
    );
    expect(directPrivateChunked.status).toBe(200);
    expect(await directPrivateChunked.text()).toBe('CHUNK0');
    expect(directPrivateChunked.headers.get('X-EC-Source-Private')).toBe('1');

    const wrong = await room.fetch(
      new Request('https://do/_do/snapshot?name=child', {
        headers: { 'X-EC-Parent-Read': 'other' },
      }),
    );
    expect(wrong.status).toBe(403);

    const write = await room.fetch(
      new Request('https://do/_do/snapshot?name=child', {
        method: 'PUT',
        headers: { 'X-EC-Parent-Read': 'parent' },
        body: 'replacement',
      }),
    );
    expect(write.status).toBe(403);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SECRET-SAVE');
  });

  it('does not accept a trusted-parent header on another path or method', async () => {
    const record: FakeStorageRecord = {
      map: new Map([
        [STORAGE_KEYS.metaParent, 'parent'],
        [STORAGE_KEYS.snapshot, 'SECRET-SAVE'],
      ]),
    };
    const room = new RoomDO(
      makeState('trusted-read-scope', record),
      makeEnvWithParentAccess(() =>
        Response.json({
          isPrivate: true,
          canRead: false,
          canWrite: false,
        }),
      ),
    );
    for (const request of [
      new Request('https://do/_do/csv?name=trusted-read-scope', {
        headers: { 'X-EC-Parent-Read': 'parent' },
      }),
      new Request('https://do/_do/snapshot?name=trusted-read-scope', {
        method: 'HEAD',
        headers: { 'X-EC-Parent-Read': 'parent' },
      }),
    ]) {
      const response = await room.fetch(request);
      expect(response.status).toBe(403);
    }
  });

  it('never lets the trusted-read assertion override local ACL metadata', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.metaParent, 'parent');
    record.map.set(STORAGE_KEYS.snapshot, 'SECRET-SAVE');
    const room = new RoomDO(makeState('child', record), makeEnv());
    const response = await room.fetch(
      new Request('https://do/_do/snapshot?name=child', {
        headers: { 'X-EC-Parent-Read': 'parent' },
      }),
    );
    expect(response.status).toBe(403);
  });

  it('reads a public sibling without the requester identity', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const requests: Request[] = [];
    mockFindRefs.mockReset();
    mockFindRefs.mockReturnValueOnce(['sibling']);
    mockAddSibling.mockClear();
    try {
      const room = new RoomDO(
        makeState('parent', record),
        makeEnvWithParentAccess((request) => {
          if (new URL(request.url).pathname === '/_do/snapshot') {
            return new Response('SIBLING-SAVE');
          }
          return Response.json(allowReadWrite);
        }, requests),
      );
      const response = await room.fetch(
        new Request('https://do/_do/csv?name=parent', {
          headers: { 'X-EC-Uid': 'uid-owner' },
        }),
      );
      expect(response.status).toBe(200);
      const sibling = requests.find(
        (request) => new URL(request.url).pathname === '/_do/snapshot',
      );
      expect(sibling?.headers.get('X-EC-Uid')).toBeNull();
      expect(sibling?.headers.get('X-EC-Parent-Read')).toBeNull();
      expect(mockAddSibling).toHaveBeenCalledWith('sibling', 'SIBLING-SAVE');
    } finally {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
    }
  });

  it('reads a managed child through its parent marker', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const requests: Request[] = [];
    mockFindRefs.mockReset();
    mockFindRefs.mockReturnValueOnce(['parent.1']);
    mockAddSibling.mockClear();
    try {
      const room = new RoomDO(
        makeState('parent', record),
        makeEnvWithParentAccess((request) => {
          if (request.headers.get('X-EC-Parent-Read') === 'parent') {
            return new Response('CHILD-SAVE');
          }
          return new Response('Forbidden', { status: 403 });
        }, requests),
      );
      const response = await room.fetch(
        new Request('https://do/_do/csv?name=parent', {
          headers: { 'X-EC-Uid': 'uid-owner' },
        }),
      );
      expect(response.status).toBe(200);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.headers.get('X-EC-Uid')).toBeNull();
      expect(requests[1]?.headers.get('X-EC-Parent-Read')).toBe('parent');
      expect(mockAddSibling).toHaveBeenCalledWith('parent.1', 'CHILD-SAVE');
    } finally {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
    }
  });

  it('uses the stored parent when a child reads a sibling sheet', async () => {
    const requests: Request[] = [];
    mockFindRefs.mockReset();
    mockFindRefs.mockReturnValueOnce(['parent.2']);
    mockAddSibling.mockClear();
    try {
      const room = new RoomDO(
        makeState('child', { map: new Map([[STORAGE_KEYS.metaParent, 'parent']]) }),
        makeEnvWithParentAccess((request) => {
          if (new URL(request.url).pathname === '/_do/access') {
            return Response.json(allowReadWrite);
          }
          return request.headers.get('X-EC-Parent-Read') === 'parent'
            ? new Response('SIBLING-SAVE')
            : new Response('Forbidden', { status: 403 });
        }, requests),
      );
      const response = await room.fetch(
        new Request('https://do/_do/csv?name=child', {
          headers: { 'X-EC-Uid': 'uid-owner' },
        }),
      );
      expect(response.status).toBe(200);
      const snapshots = requests.filter(
        (request) => new URL(request.url).pathname === '/_do/snapshot',
      );
      expect(snapshots).toHaveLength(2);
      expect(snapshots[1]?.headers.get('X-EC-Parent-Read')).toBe('parent');
      expect(mockAddSibling).toHaveBeenCalledWith('parent.2', 'SIBLING-SAVE');
    } finally {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
    }
  });

  it('leaves a sibling unresolved when its parent assertion is refused', async () => {
    const requests: Request[] = [];
    mockFindRefs.mockReset();
    mockFindRefs.mockReturnValueOnce(['parent.2']);
    mockAddSibling.mockClear();
    mockRecalc.mockClear();
    try {
      const room = new RoomDO(
        makeState('parent', { map: new Map() }),
        makeEnvWithParentAccess((request) => {
          requests.push(request);
          return new Response('Forbidden', { status: 403 });
        }),
      );
      const response = await room.fetch(new Request('https://do/_do/csv?name=parent'));
      expect(response.status).toBe(200);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.headers.get('X-EC-Parent-Read')).toBe('parent');
      expect(mockAddSibling).not.toHaveBeenCalled();
      expect(mockRecalc).toHaveBeenCalled();
    } finally {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
    }
  });

  it('does not resolve a protected room into an unrelated public room', async () => {
    const requests: Request[] = [];
    mockFindRefs.mockReset();
    mockFindRefs.mockReturnValueOnce(['other']);
    mockAddSibling.mockClear();
    try {
      const room = new RoomDO(
        makeState('public', { map: new Map() }),
        makeEnvWithParentAccess((request) => {
          requests.push(request);
          return new Response('Forbidden', { status: 403 });
        }),
      );
      const response = await room.fetch(new Request('https://do/_do/csv?name=public'));
      expect(response.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.headers.get('X-EC-Uid')).toBeNull();
      expect(mockAddSibling).not.toHaveBeenCalled();
    } finally {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
    }
  });

  it('does not fetch siblings when a writer lacks read access', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
    };
    const requests: Request[] = [];
    mockFindRefs.mockReset();
    mockFindRefs.mockReturnValueOnce(['sibling']);
    try {
      const room = new RoomDO(
        makeState('child', record),
        makeEnvWithParentAccess((request) => {
          if (new URL(request.url).pathname === '/_do/access') {
            return Response.json({
              isPrivate: true,
              canRead: false,
              canWrite: true,
            });
          }
          return new Response('must not fetch', { status: 500 });
        }, requests),
      );
      const response = await room.fetch(
        new Request('https://do/_do/commands?name=child', {
          method: 'POST',
          headers: { 'X-EC-Uid': 'uid-writer' },
          body: 'set A1 value n 1',
        }),
      );
      expect(response.status).toBe(202);
      expect(
        requests.some(
          (request) => new URL(request.url).pathname === '/_do/snapshot',
        ),
      ).toBe(false);
    } finally {
      mockFindRefs.mockReset();
      mockFindRefs.mockImplementation(() => []);
    }
  });

  it('fails closed before a request has supplied a room name', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cases: Array<{
      record: FakeStorageRecord;
      env: Env;
      event: string;
    }> = [
      {
        record: {
          map: new Map([
            [STORAGE_KEYS.metaParent, 'parent'],
            [STORAGE_KEYS.metaAccess, 'private'],
          ]),
        },
        env: makeEnv(),
        event: 'room-access-metadata-conflict',
      },
      {
        record: {
          map: new Map([[STORAGE_KEYS.metaParent, '']]),
        },
        env: makeEnv(),
        event: 'room-parent-metadata-invalid',
      },
      {
        record: {
          map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
        },
        env: makeEnvWithParentAccess(() => {
          throw 'parent unavailable';
        }),
        event: 'room-parent-access-failed',
      },
    ];
    try {
      for (const testCase of cases) {
        const room = new RoomDO(
          makeState(`unnamed-${testCase.event}`, testCase.record),
          testCase.env,
        );
        const log: FakeWsLog = { sent: [] };
        await room.webSocketMessage(
          makeFakeWs(log, { user: 'u', room: '', auth: '' }),
          '{}',
        );
        expect(log.closed).toBe(true);
        expect(consoleError).toHaveBeenCalledWith(
          testCase.event,
          expect.objectContaining({ room: null }),
        );
      }
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('RoomDO — child snapshot initialization', () => {
  const allowParent = () =>
    Response.json({
      isPrivate: true,
      canRead: true,
      canWrite: true,
    });

  it('checks child availability without changing an occupied room', async () => {
    const pristineRecord: FakeStorageRecord = { map: new Map() };
    const pristine = new RoomDO(
      makeState('probe-pristine', pristineRecord),
      makeEnvWithParentAccess(allowParent),
    );
    const body = { parent: 'parent', snapshot: '', mode: 'probe' };
    const available = await pristine.fetch(childSnapshotRequest('parent.1', body));
    expect(available.status).toBe(200);
    expect(pristineRecord.map.size).toBe(0);

    const occupiedRecord: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.snapshot, 'EXISTING']]),
    };
    const occupied = new RoomDO(
      makeState('probe-occupied', occupiedRecord),
      makeEnvWithParentAccess(allowParent),
    );
    expect((await occupied.fetch(childSnapshotRequest('parent.1', body))).status).toBe(409);
    expect(occupiedRecord.map.get(STORAGE_KEYS.snapshot)).toBe('EXISTING');
  });

  it('keeps dotted public reads local and checks parent authority on writes', async () => {
    const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.snapshot, 'EXISTING']]) };
    const parentRequests: Request[] = [];
    const { state } = makeWsAwareState('dotted-room', record, []);
    const room = new RoomDO(
      state,
      makeEnvWithParentAccess(() => Response.json({
        isPrivate: true, canRead: false, canWrite: false,
      }), parentRequests),
    );
    const name = 'parent.7';
    const access = await room.fetch(new Request(`https://do/_do/access?name=${name}`));
    expect((await access.json()) as { canRead: boolean }).toMatchObject({ canRead: true });
    const read = await room.fetch(new Request(`https://do/_do/snapshot?name=${name}`));
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('EXISTING');
    expect(parentRequests).toHaveLength(0);

    const write = await room.fetch(new Request(`https://do/_do/snapshot?name=${name}`, {
      method: 'PUT', body: 'NEW',
    }));
    expect(write.status).toBe(403);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('EXISTING');
    expect(parentRequests).toHaveLength(1);

    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: name, auth: name });
    await room.webSocketMessage(ws, JSON.stringify({
      type: 'execute', room: name, user: 'u', auth: name,
      cmdstr: 'set A1 value n 1',
    }));
    expect(record.map.has(logKey(0))).toBe(false);
    expect(parentRequests).toHaveLength(2);
  });

  it.each(['parent.7', 'pärent 表.7'])(
    'checks parent authority on a WebSocket frame before any named request: %s',
    async (name) => {
      const record: FakeStorageRecord = { map: new Map() };
      const parentRequests: Request[] = [];
      const { state } = makeWsAwareState('ws-only-dotted', record, []);
      const room = new RoomDO(
        state,
        makeEnvWithParentAccess(() => Response.json({
          isPrivate: true, canRead: false, canWrite: false,
        }), parentRequests),
      );
      const encoded = encodeURI(name);
      const ws = makeFakeWs({ sent: [] }, { user: 'u', room: encoded, auth: encoded });
      await room.webSocketMessage(ws, JSON.stringify({
        type: 'execute', room: encoded, user: 'u', auth: encoded,
        cmdstr: 'set A1 value n 1',
      }));
      expect(record.map.has(logKey(0))).toBe(false);
      expect(parentRequests).toHaveLength(1);
      expect(new URL(parentRequests[0]!.url).searchParams.get('name')).toBe(
        name.slice(0, -2),
      );
    },
  );

  it('continues to write an independent dotted public room', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(
      makeState('public-dotted', record),
      makeEnvWithParentAccess(() => Response.json({
        isPrivate: false, canRead: true, canWrite: true,
      })),
    );
    const write = await room.fetch(new Request('https://do/_do/snapshot?name=public.2', {
      method: 'PUT', body: 'SAVE',
    }));
    expect(write.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
  });

  it('answers a write lookup from below with its own dotted write gate', async () => {
    const parentRequests: Request[] = [];
    const room = new RoomDO(
      makeState('future-sheet', { map: new Map() }),
      makeEnvWithParentAccess(() => Response.json({
        isPrivate: true, canRead: false, canWrite: false,
      }), parentRequests),
    );
    const read = await room.fetch(new Request('https://do/_do/access?name=parent.7'));
    expect(await read.json()).toMatchObject({ isPrivate: false, canRead: true, canWrite: true });
    expect(parentRequests).toHaveLength(0);

    const write = await room.fetch(new Request('https://do/_do/access?name=parent.7&write=1'));
    expect(await write.json()).toMatchObject({ isPrivate: true, canRead: false, canWrite: false });
    expect(parentRequests).toHaveLength(1);
    const asked = new URL(parentRequests[0]!.url).searchParams;
    expect(asked.get('name')).toBe('parent');
    expect(asked.get('write')).toBe('1');
  });

  it('asks the parent for a write verdict before initializing a child below it', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const parentRequests: Request[] = [];
    const room = new RoomDO(
      makeState('planted-child', record),
      makeEnvWithParentAccess((request) => Response.json(
        new URL(request.url).searchParams.get('write') === '1'
          ? { isPrivate: true, canRead: false, canWrite: false }
          : { isPrivate: false, canRead: true, canWrite: true },
      ), parentRequests),
    );
    const planted = await room.fetch(childSnapshotRequest(
      'parent.7.1',
      { parent: 'parent.7', snapshot: 'PLANTED', mode: 'create' },
      null,
    ));
    expect(planted.status).toBe(403);
    expect(record.map.size).toBe(0);
    expect(parentRequests).toHaveLength(1);
    expect(new URL(parentRequests[0]!.url).searchParams.get('name')).toBe('parent.7');
  });

  it.each([
    ['a write', '&write=1', '1'],
    ['a read', '', null],
    ['any other value', '&write=true', null],
  ])('forwards the purpose of %s lookup along its parent marker', async (_label, query, forwarded) => {
    const parentRequests: Request[] = [];
    const room = new RoomDO(
      makeState('marked-child', { map: new Map([[STORAGE_KEYS.metaParent, 'parent.7']]) }),
      makeEnvWithParentAccess(() => Response.json({
        isPrivate: false, canRead: true, canWrite: true,
      }), parentRequests),
    );
    const response = await room.fetch(
      new Request(`https://do/_do/access?name=parent.7.1${query}`),
    );
    expect(await response.json()).toMatchObject({ canRead: true, canWrite: true });
    expect(parentRequests).toHaveLength(1);
    expect(new URL(parentRequests[0]!.url).searchParams.get('write')).toBe(forwarded);
  });

  it.each([
    ['follows a name with eight dotted levels', 8, 201, 1],
    ['refuses a name with nine dotted levels unasked', 9, 403, 0],
  ])('%s on a write', async (_label, levels, status, lookups) => {
    const record: FakeStorageRecord = { map: new Map() };
    const parentRequests: Request[] = [];
    const room = new RoomDO(
      makeState(`dotted-${levels}`, record),
      makeEnvWithParentAccess(() => Response.json({
        isPrivate: false, canRead: true, canWrite: true,
      }), parentRequests),
    );
    const name = `public.x${'.1'.repeat(levels)}`;
    const write = await room.fetch(new Request(`https://do/_do/snapshot?name=${name}`, {
      method: 'PUT', body: 'SAVE',
    }));
    expect(write.status).toBe(status);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(status === 201);
    expect(parentRequests).toHaveLength(lookups);
  });

  it.each([
    [
      'missing room name',
      null,
      { parent: 'parent', snapshot: '', mode: 'create' },
      400,
      'room name required',
    ],
    ['invalid JSON', 'parent.1', '{', 400, 'child-snapshot body must be valid JSON'],
    ['non-object body', 'parent.1', null, 400, 'child-snapshot body must be an object'],
    ['number body', 'parent.1', 7, 400, 'child-snapshot body must be an object'],
    [
      'invalid parent',
      'parent.1',
      { parent: '', snapshot: '', mode: 'create' },
      400,
      'child-snapshot body must be {parent,snapshot,mode}',
    ],
    [
      'non-string snapshot',
      'parent.1',
      { parent: 'parent', snapshot: 3, mode: 'create' },
      400,
      'child-snapshot body must be {parent,snapshot,mode}',
    ],
    [
      'invalid mode',
      'parent.1',
      { parent: 'parent', snapshot: '', mode: 'other' },
      400,
      'child-snapshot body must be {parent,snapshot,mode}',
    ],
    [
      'outside namespace',
      'other.1',
      { parent: 'parent', snapshot: '', mode: 'create' },
      400,
      'child room is outside parent namespace',
    ],
    [
      'zero child index',
      'parent.0',
      { parent: 'parent', snapshot: '', mode: 'create' },
      400,
      'child room is outside parent namespace',
    ],
    [
      'parent missing',
      'parent.1',
      { snapshot: '', mode: 'create' },
      400,
      'child-snapshot body must be {parent,snapshot,mode}',
    ],
    [
      'snapshot missing',
      'parent.1',
      { parent: 'parent', mode: 'create' },
      400,
      'child-snapshot body must be {parent,snapshot,mode}',
    ],
    [
      'mode missing',
      'parent.1',
      { parent: 'parent', snapshot: '' },
      400,
      'child-snapshot body must be {parent,snapshot,mode}',
    ],
  ])('rejects %s', async (_label, roomName, body, status, message) => {
    const room = new RoomDO(
      makeState(`bad-child-${_label}`, { map: new Map() }),
      makeEnvWithParentAccess(allowParent),
    );
    const response = await room.fetch(
      childSnapshotRequest(roomName, body),
    );
    expect(response.status).toBe(status);
    expect(await response.text()).toBe(message);
  });

  it.each([
    'socialcalc:version:1.5\nsheet:c:702:r:1048576:tvf:1\n',
    'cell:A1:vtf:n:15:1+2+3+4+5\nsheet:c:1:r:1\n',
  ])('rejects a child snapshot that exceeds sheet limits', async (snapshot) => {
    const room = new RoomDO(
      makeState('oversized-child', { map: new Map() }),
      makeEnvWithParentAccess(allowParent),
    );
    const response = await room.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot,
        mode: 'create',
      }),
    );
    expect(response.status).toBe(413);
    expect(await response.text()).toBe('child snapshot exceeds sheet limits');
  });

  it.each([
    ['denied', () => Response.json({
      isPrivate: true,
      canRead: true,
      canWrite: false,
    })],
    ['malformed', () => Response.json({ canWrite: true })],
    ['wrong status', () => Response.json({
      isPrivate: true,
      canRead: true,
      canWrite: true,
    }, { status: 201 })],
  ])('fails closed when parent access is %s', async (_label, parentFetch) => {
    const room = new RoomDO(
      makeState(`denied-child-${_label}`, { map: new Map() }),
      makeEnvWithParentAccess(parentFetch),
    );
    const response = await room.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: '',
        mode: 'create',
      }),
    );
    expect(response.status).toBe(403);
  });

  it('refuses to verify a pristine child without writing metadata', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(
      makeState('pristine-child', record),
      makeEnvWithParentAccess(allowParent),
    );
    const response = await room.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: '',
        mode: 'verify',
      }),
    );
    const responseBody = await response.text();
    expect(response.status, responseBody).toBe(409);
    expect(responseBody).toBe('Child is not initialized for this parent');
    expect(record.map.size).toBe(0);
  });

  it('creates idempotently and then replaces a managed child', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(
      makeState('managed-child', record),
      makeEnvWithParentAccess(allowParent),
    );
    const create = () =>
      room.fetch(
        childSnapshotRequest('parent.1', {
          parent: 'parent',
          snapshot: 'SAVE-1',
          mode: 'create',
        }),
      );
    const first = await create();
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ created: true, parent: 'parent' });
    expect(record.map.get(STORAGE_KEYS.metaParent)).toBe('parent');
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE-1');
    const repeated = await room.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: 'ATTACKER-SAVE',
        mode: 'create',
      }),
    );
    expect(repeated.status).toBe(201);
    expect(await repeated.json()).toEqual({ created: false, parent: 'parent' });
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE-1');

    const verified = await room.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: '',
        mode: 'verify',
      }),
    );
    expect(verified.status).toBe(201);
    expect(await verified.json()).toEqual({
      created: false,
      parent: 'parent',
    });

    const replaced = await room.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: 'SAVE-2',
        mode: 'replace',
      }),
    );
    expect(replaced.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE-2');
    expect(record.map.get(STORAGE_KEYS.metaParent)).toBe('parent');

    const probed = await room.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: 'NOT-APPLIED',
        mode: 'probe',
      }),
    );
    expect(probed.status).toBe(200);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE-2');
  });

  it.each(['create', 'replace'] as const)(
    'rehydrates a sheet cached before the child was initialized (%s)',
    async (mode) => {
      const record: FakeStorageRecord = { map: new Map() };
      const room = new RoomDO(
        makeState(`cached-before-${mode}`, record),
        makeEnvWithParentAccess(allowParent),
      );
      const readCsv = (uid: string | null) =>
        room.fetch(
          new Request('https://do/_do/csv?name=parent.1', {
            headers: uid === null ? {} : { 'X-EC-Uid': uid },
          }),
        );
      mockFindRefs.mockClear();
      expect((await readCsv(null)).status).toBe(200);
      expect((await readCsv(null)).status).toBe(200);
      expect(mockFindRefs).toHaveBeenCalledTimes(1);
      expect(record.map.size).toBe(0);

      const created = await room.fetch(
        childSnapshotRequest('parent.1', { parent: 'parent', snapshot: 'IMPORTED', mode }),
      );
      expect(created.status).toBe(201);
      expect(await created.json()).toEqual({ created: true, parent: 'parent' });
      expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('IMPORTED');

      expect((await readCsv('uid-owner')).status).toBe(200);
      expect(mockFindRefs).toHaveBeenCalledTimes(2);
    },
  );

  it('refuses local ACL, a different parent, and occupied unmarked rooms', async () => {
    const localRecord: FakeStorageRecord = { map: new Map() };
    markPrivate(localRecord);
    const local = new RoomDO(
      makeState('local-child', localRecord),
      makeEnvWithParentAccess(allowParent),
    );
    const localResponse = await local.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: '',
        mode: 'create',
      }),
    );
    expect(localResponse.status).toBe(409);
    expect(await localResponse.text()).toBe('Child has local access metadata');

    for (const [label, key, value] of [
      ['access only', STORAGE_KEYS.metaAccess, 'private'],
      ['ACL only', STORAGE_KEYS.metaAcl, PRIVATE_ACL],
    ] as const) {
      const record: FakeStorageRecord = { map: new Map([[key, value]]) };
      const child = new RoomDO(
        makeState(`local-${label}`, record),
        makeEnvWithParentAccess(allowParent),
      );
      const response = await child.fetch(
        childSnapshotRequest('parent.1', {
          parent: 'parent',
          snapshot: 'ATTACKER-SAVE',
          mode: 'create',
        }),
      );
      expect(response.status).toBe(409);
      expect(await response.text()).toBe('Child has local access metadata');
      expect(record.map.has(STORAGE_KEYS.metaParent)).toBe(false);
    }

    const differentRecord: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaParent, 'old-parent']]),
    };
    const different = new RoomDO(
      makeState('different-child', differentRecord),
      makeEnvWithParentAccess(allowParent),
    );
    const differentResponse = await different.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: '',
        mode: 'create',
      }),
    );
    expect(differentResponse.status).toBe(409);
    expect(await differentResponse.text()).toBe(
      'Child belongs to a different parent',
    );

    for (const mode of ['create', 'replace'] as const) {
      const occupiedRecord: FakeStorageRecord = {
        map: new Map([[STORAGE_KEYS.snapshot, 'EXISTING']]),
      };
      const occupied = new RoomDO(
        makeState(`occupied-child-${mode}`, occupiedRecord),
        makeEnvWithParentAccess(allowParent),
      );
      const response = await occupied.fetch(
        childSnapshotRequest('parent.1', {
          parent: 'parent',
          snapshot: 'NEW',
          mode,
        }),
      );
      expect(response.status).toBe(409);
      expect(await response.text()).toBe(
        mode === 'replace'
          ? 'Child must be backfilled before replacement'
          : 'Child room is occupied',
      );
      expect(occupiedRecord.map.get(STORAGE_KEYS.snapshot)).toBe('EXISTING');
    }
  });

  it.each([
    ['audit residue', 'audit:0000000000000001', 'entry'],
    ['chat residue', 'chat:0000000000000001', 'entry'],
    ['updated-at residue', STORAGE_KEYS.metaUpdatedAt, 1],
  ])('refuses capture when an unmarked room contains %s', async (_label, key, value) => {
    const record: FakeStorageRecord = { map: new Map([[key, value]]) };
    const room = new RoomDO(
      makeState(`occupied-${_label}`, record),
      makeEnvWithParentAccess(allowParent),
    );
    const response = await room.fetch(
      childSnapshotRequest('parent.1', {
        parent: 'parent',
        snapshot: 'ATTACKER-SAVE',
        mode: 'create',
      }),
    );
    expect(response.status).toBe(409);
    expect(await response.text()).toBe('Child room is occupied');
    expect(record.map.has(STORAGE_KEYS.metaParent)).toBe(false);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
  });
});


describe('RoomDO — parent metadata management', () => {
  const approved = (child: string) =>
    Response.json({ children: [child], skipped: [] });

  function migrateEnv(
    parentFetch: (request: Request) => Response | Promise<Response> =
      () => approved('parent.1'),
    requests: Request[] = [],
    d1Calls: D1Call[] = [],
  ): Env {
    return {
      ...makeEnvWithParentAccess((request) => {
        if (new URL(request.url).pathname === '/_do/access') {
          return Response.json({
            isPrivate: true,
            canRead: true,
            canWrite: true,
          });
        }
        return parentFetch(request);
      }, requests, { d1Calls }),
      ETHERCALC_MIGRATE_TOKEN: 'migrate-token',
    };
  }

  it('enforces the operator capability before parsing set-parent bodies', async () => {
    const disabled = new RoomDO(
      makeState('set-parent-disabled', { map: new Map() }),
      makeEnv(),
    );
    const disabledResponse = await disabled.fetch(
      operatorRequest('/_do/set-parent', 'parent.1', {
        parent: 'parent',
        approved: true,
      }),
    );
    expect(disabledResponse.status).toBe(404);

    const enabled = new RoomDO(
      makeState('set-parent-enabled', { map: new Map() }),
      migrateEnv(),
    );
    const unauthorized = await enabled.fetch(
      operatorRequest(
        '/_do/set-parent',
        'parent.1',
        { parent: 'parent', approved: true },
        'uid-owner',
        'wrong-token',
      ),
    );
    expect(unauthorized.status).toBe(401);

    const noName = await enabled.fetch(
      operatorRequest(
        '/_do/set-parent',
        null,
        { parent: 'parent', approved: true },
      ),
    );
    expect(noName.status).toBe(400);
    expect(await noName.text()).toBe('room name required');
  });

  it.each([
    ['invalid JSON', '{'],
    ['non-object', null],
    ['missing parent', { approved: true }],
    ['invalid parent', { parent: '', approved: true }],
    ['approval missing', { parent: 'parent' }],
    ['approval false', { parent: 'parent', approved: false }],
    ['dryRun wrong type', {
      parent: 'parent',
      approved: true,
      dryRun: 'yes',
    }],
  ])('rejects a set-parent body with %s', async (_label, body) => {
    const room = new RoomDO(
      makeState(`set-parent-body-${_label}`, { map: new Map() }),
      migrateEnv(),
    );
    const response = await room.fetch(
      operatorRequest('/_do/set-parent', 'parent.1', body),
    );
    expect(response.status).toBe(400);
  });

  it('rejects set-parent outside the namespace and without a uid', async () => {
    const room = new RoomDO(
      makeState('set-parent-auth', { map: new Map() }),
      migrateEnv(),
    );
    const outside = await room.fetch(
      operatorRequest('/_do/set-parent', 'other.1', {
        parent: 'parent',
        approved: true,
      }),
    );
    expect(outside.status).toBe(400);

    const anonymous = await room.fetch(
      operatorRequest(
        '/_do/set-parent',
        'parent.1',
        { parent: 'parent', approved: true },
        null,
      ),
    );
    expect(anonymous.status).toBe(403);
  });

  it.each([
    ['approval 501', () => new Response('old', { status: 501 }), 501],
    ['approval denied', () => new Response('no', { status: 403 }), 403],
    ['approval unexpected 2xx', () => Response.json({
      children: ['parent.1'],
      skipped: [],
    }, { status: 201 }), 403],
    ['approval malformed', () => Response.json(null), 409],
    ['approval missing children', () => Response.json({ skipped: [] }), 409],
    ['child absent from TOC', () => Response.json({
      children: [],
      skipped: ['parent.1'],
    }), 409],
    ['approval fetch throws', () => {
      throw new Error('parent unavailable');
    }, 403],
  ])('fails closed for %s', async (_label, parentFetch, status) => {
    const room = new RoomDO(
      makeState(`set-parent-approval-${_label}`, { map: new Map() }),
      migrateEnv(parentFetch),
    );
    const response = await room.fetch(
      operatorRequest('/_do/set-parent', 'parent.1', {
        parent: 'parent',
        approved: true,
      }),
    );
    expect(response.status).toBe(status);
  });

  it('sends the exact owner-proof request and supports dry-run and set', async () => {
    const requests: Request[] = [];
    const d1Calls: D1Call[] = [];
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(
      makeState('set-parent-success', record),
      migrateEnv(() => approved('parent.1'), requests, d1Calls),
    );

    const dryRun = await room.fetch(
      operatorRequest('/_do/set-parent', 'parent.1', {
        parent: 'parent',
        approved: true,
        dryRun: true,
      }),
    );
    expect(dryRun.status).toBe(200);
    expect(await dryRun.json()).toEqual({
      child: 'parent.1',
      parent: 'parent',
      status: 'eligible',
    });
    expect(record.map.has(STORAGE_KEYS.metaParent)).toBe(false);

    const approvalRequest = requests[0]!;
    expect(new URL(approvalRequest.url).pathname).toBe(
      '/_do/backfill-children',
    );
    expect(approvalRequest.method).toBe('POST');
    expect(approvalRequest.headers.get('Authorization')).toBe(
      'Bearer migrate-token',
    );
    expect(approvalRequest.headers.get('X-EC-Uid')).toBe('uid-owner');
    expect(await approvalRequest.json()).toEqual({
      children: ['parent.1'],
      approved: true,
      dryRun: true,
    });

    const set = await room.fetch(
      operatorRequest('/_do/set-parent', 'parent.1', {
        parent: 'parent',
        approved: true,
      }),
    );
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({
      child: 'parent.1',
      parent: 'parent',
      status: 'set',
    });
    expect(record.map.get(STORAGE_KEYS.metaParent)).toBe('parent');
    expect(d1Calls.some((call) => call.sql.includes('DELETE FROM rooms'))).toBe(
      true,
    );
  });

  it.each([
    ['approved', () => approved('parent.1'), 200],
    ['refused', () => new Response('no', { status: 403 }), 403],
  ])('leaves no deadline timer armed once the owner proof is %s', async (_label, parentFetch, status) => {
    const uncancellable = vi.spyOn(AbortSignal, 'timeout');
    vi.useFakeTimers();
    try {
      const room = new RoomDO(
        makeState(`set-parent-deadline-${_label}`, { map: new Map() }),
        migrateEnv(parentFetch),
      );
      const response = await room.fetch(
        operatorRequest('/_do/set-parent', 'parent.1', {
          parent: 'parent',
          approved: true,
          dryRun: true,
        }),
      );
      expect(response.status).toBe(status);
      expect(vi.getTimerCount()).toBe(0);
      expect(uncancellable).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      uncancellable.mockRestore();
    }
  });

  it('reports already-parented, different-parent, and local-access conflicts', async () => {
    const cases: Array<{
      readonly label: string;
      readonly record: FakeStorageRecord;
      readonly expected: string;
      readonly status: number;
    }> = [
      {
        label: 'already',
        record: {
          map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
        },
        expected: 'already-parented',
        status: 200,
      },
      {
        label: 'different',
        record: {
          map: new Map([[STORAGE_KEYS.metaParent, 'other']]),
        },
        expected: 'Child belongs to a different parent',
        status: 409,
      },
      {
        label: 'local',
        record: { map: new Map() },
        expected: 'Child has local access metadata',
        status: 409,
      },
    ];
    markPrivate(cases[2]!.record);

    for (const testCase of cases) {
      const room = new RoomDO(
        makeState(`set-parent-${testCase.label}`, testCase.record),
        migrateEnv(),
      );
      const response = await room.fetch(
        operatorRequest('/_do/set-parent', 'parent.1', {
          parent: 'parent',
          approved: true,
        }),
      );
      expect(response.status).toBe(testCase.status);
      if (testCase.status === 200) {
        expect(await response.json()).toMatchObject({
          status: testCase.expected,
        });
      } else {
        expect(await response.text()).toBe(testCase.expected);
      }
    }
  });

  it('enforces operator and owner proof for backfill-children', async () => {
    const disabled = new RoomDO(
      makeState('backfill-disabled', { map: new Map() }),
      makeEnv(),
    );
    expect(
      (
        await disabled.fetch(
          operatorRequest('/_do/backfill-children', 'parent', {
            children: ['parent.1'],
            approved: true,
          }),
        )
      ).status,
    ).toBe(404);

    const publicRoom = new RoomDO(
      makeState('backfill-public', { map: new Map() }),
      migrateEnv(),
    );
    const publicResponse = await publicRoom.fetch(
      operatorRequest('/_do/backfill-children', 'parent', {
        children: ['parent.1'],
        approved: true,
      }),
    );
    expect(publicResponse.status).toBe(403);

    const privateRecord: FakeStorageRecord = { map: new Map() };
    markPrivate(privateRecord);
    const privateRoom = new RoomDO(
      makeState('backfill-private', privateRecord),
      migrateEnv(),
    );
    const anonymous = await privateRoom.fetch(
      operatorRequest(
        '/_do/backfill-children',
        'parent',
        { children: ['parent.1'], approved: true },
        null,
      ),
    );
    expect(anonymous.status).toBe(403);
    const wrongOwner = await privateRoom.fetch(
      operatorRequest(
        '/_do/backfill-children',
        'parent',
        { children: ['parent.1'], approved: true },
        'uid-reader',
      ),
    );
    expect(wrongOwner.status).toBe(403);
    const wrongToken = await privateRoom.fetch(
      operatorRequest(
        '/_do/backfill-children',
        'parent',
        { children: ['parent.1'], approved: true },
        'uid-owner',
        'wrong-token',
      ),
    );
    expect(wrongToken.status).toBe(401);
  });

  it.each([
    ['missing room name', null, { children: ['parent.1'], approved: true }, 400],
    ['invalid JSON', 'parent', '{', 400],
    ['non-object', 'parent', null, 400],
    ['children missing', 'parent', { approved: true }, 400],
    ['children non-array', 'parent', { children: 'parent.1', approved: true }, 400],
    ['child non-string', 'parent', { children: [3], approved: true }, 400],
    ['approval false', 'parent', { children: ['parent.1'], approved: false }, 400],
    ['approval missing', 'parent', { children: ['parent.1'] }, 400],
    ['dryRun wrong type', 'parent', {
      children: ['parent.1'],
      approved: true,
      dryRun: 1,
    }, 400],
  ])('rejects backfill body with %s', async (_label, roomName, body, status) => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const room = new RoomDO(
      makeState(`backfill-body-${_label}`, record),
      migrateEnv(),
    );
    const response = await room.fetch(
      operatorRequest('/_do/backfill-children', roomName, body),
    );
    expect(response.status).toBe(status);
  });

  it('refuses a backfill whose TOC outgrows the export limits', async () => {
    const { ExportSizeError } = await import('@ethercalc/socialcalc-headless');
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const room = new RoomDO(makeState('backfill-big-toc', record), migrateEnv());
    mockExportCSV.mockImplementationOnce(() => {
      throw new ExportSizeError();
    });
    const response = await room.fetch(
      operatorRequest('/_do/backfill-children', 'parent', {
        children: ['parent.1'],
        approved: true,
      }),
    );
    expect(response.status).toBe(413);
    expect(await response.text()).toBe('workbook TOC exceeds resource limits');
  });

  it('classifies backfill children from the live TOC in dry-run and apply modes', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const room = new RoomDO(
      makeState('backfill-list', record),
      migrateEnv(),
    );
    mockExportCSV.mockReturnValue(
      '#url,#title\n/parent.1,One\n/parent.3,Three\n/other.2,Other\n/parent.4,Formula\n',
    );
    const columnA = ['#url', '/parent.1', '/parent.3', '/other.2', '/parent.4'].map(
      (datavalue, index) => ({ datatype: index === 4 ? 'f' : 't', datavalue }),
    );
    for (const cell of [...columnA, ...columnA]) mockExportCell.mockReturnValueOnce(cell);
    try {
      const dryRun = await room.fetch(
        operatorRequest('/_do/backfill-children', 'parent', {
          children: ['parent.1', 'parent.2', 'parent.03', 'other.2',  'parent.3', 'parent.4'],
          approved: true,
          dryRun: true,
        }),
      );
      expect(dryRun.status).toBe(200);
      expect(await dryRun.json()).toEqual({
        parent: 'parent',
        dryRun: true,
        children: ['parent.1', 'parent.3'],
        skipped: ['parent.2', 'parent.03', 'other.2', 'parent.4'],
      });

      const apply = await room.fetch(
        operatorRequest('/_do/backfill-children', 'parent', {
          children: ['parent.1'],
          approved: true,
        }),
      );
      expect(await apply.json()).toEqual({
        parent: 'parent',
        dryRun: false,
        children: ['parent.1'],
        skipped: [],
      });
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });
});


describe('RoomDO — managed-child reservation edges', () => {
  function reserveRequest(
    roomName: string,
    requestId: unknown,
    sheets: unknown,
    uid: string | null = null,
  ): Request {
    return appendTocRequest(
      roomName,
      { phase: 'reserve', requestId, sheets },
      uid,
    );
  }

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too long', 'x'.repeat(129)],
    ['invalid characters', 'bad request'],
    ['non-string', 7],
  ])('rejects a %s requestId', async (_label, requestId) => {
    const room = new RoomDO(
      makeState(`reservation-id-${_label}`, { map: new Map() }),
      makeEnv(),
    );
    const body =
      requestId === undefined
        ? {
            phase: 'reserve',
            sheets: [{ title: 'One' }],
          }
        : {
            phase: 'reserve',
            requestId,
            sheets: [{ title: 'One' }],
          };
    const response = await room.fetch(
      appendTocRequest('reservation-parent', body),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('valid requestId required');
  });

  it('reuses an identical reservation but rejects uid, length, and title mismatches', async () => {
    const room = new RoomDO(
      makeState('reservation-reuse', { map: new Map() }),
      makeEnv(),
    );
    const first = await room.fetch(
      reserveRequest('reservation-parent', 'reuse-id', [{ title: 'One' }, { title: 'Two' }]),
    );
    expect(first.status).toBe(201);
    const allocation = await first.json();

    const repeated = await room.fetch(
      reserveRequest('reservation-parent', 'reuse-id', [{ title: 'One' }, { title: 'Two' }]),
    );
    expect(repeated.status).toBe(201);
    expect(await repeated.json()).toEqual(allocation);

    const conflicts = [
      reserveRequest('reservation-parent', 'reuse-id', [{ title: 'One' }, { title: 'Different' }]),
      reserveRequest('reservation-parent', 'reuse-id', [{ title: 'One' }]),
      reserveRequest(
        'reservation-parent',
        'reuse-id',
        [{ title: 'One' }, { title: 'Two' }],
        'uid-owner',
      ),
    ];
    for (const request of conflicts) {
      const response = await room.fetch(request);
      expect(response.status).toBe(409);
      expect(await response.text()).toBe('requestId already reserved');
    }
  });

  it('drops expired reservations and excludes committed reservations from pending capacity', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const staleKey = 'meta:multi-reservation:stale';
    const committedKey = 'meta:multi-reservation:committed';
    const sheet = {
      subroom: 'pending-parent.1',
      link: '/pending-parent.1',
      title: 'Old',
    };
    record.map.set(staleKey, {
      uid: null,
      createdAt: 0,
      firstIndex: 1,
      requestedTitles: ['Old'],
      sheets: [sheet],
    });
    record.map.set(committedKey, {
      uid: null,
      createdAt: Date.now(),
      committedAt: Date.now(),
      tocStartRow: 2,
      firstIndex: 1,
      requestedTitles: ['Old'],
      sheets: [sheet],
    });
    const room = new RoomDO(makeState('reservation-expiry', record), makeEnv());
    mockExportCSV.mockReturnValue('#url,#title\n');
    try {
      const response = await room.fetch(
        reserveRequest(
          'pending-parent',
          'fresh-id',
          [{ title: 'Fresh' }],
        ),
      );
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        firstIndex: 1,
        sheets: [{ subroom: 'pending-parent.1' }],
      });
      expect(record.map.has(staleKey)).toBe(false);
      expect(record.map.has(committedKey)).toBe(true);
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('keeps a one-minute-old pending reservation live', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const now = Date.now();
    const pendingKey = 'meta:multi-reservation:recent';
    record.map.set(pendingKey, {
      uid: null,
      createdAt: now - 60_000,
      firstIndex: 1,
      requestedTitles: ['Recent'],
      sheets: [
        {
          subroom: 'recent-parent.1',
          link: '/recent-parent.1',
          title: 'Recent',
        },
      ],
    });
    const room = new RoomDO(makeState('reservation-recent', record), makeEnv());
    mockExportCSV.mockReturnValue('#url,#title\n');
    try {
      const response = await room.fetch(
        reserveRequest('recent-parent', 'recent-next', [{ title: 'Next' }]),
      );
      expect(response.status).toBe(201);
      expect(record.map.has(pendingKey)).toBe(true);
      expect(await response.json()).toMatchObject({
        firstIndex: 2,
        sheets: [{ subroom: 'recent-parent.2' }],
      });
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('enforces pending-operation capacity', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const now = Date.now();
    for (let index = 0; index < 16; index++) {
      record.map.set(`meta:multi-reservation:pending-${index}`, {
        uid: null,
        createdAt: now,
        firstIndex: index + 1,
        requestedTitles: [`Pending${index}`],
        sheets: [{
          subroom: `capacity-parent.${index + 1}`,
          link: `/capacity-parent.${index + 1}`,
          title: `Pending${index}`,
        }],
      });
    }
    const room = new RoomDO(
      makeState('reservation-capacity', record),
      makeEnv(),
    );
    const response = await room.fetch(
      reserveRequest(
        'capacity-parent',
        'capacity-new',
        [{ title: 'New' }],
      ),
    );
    expect(response.status).toBe(429);
    expect(await response.text()).toBe('too many pending sheet operations');
  });

  it('accepts exactly the sheet cap while ignoring the header and blank rows', async () => {
    const rows = ['#url,#title', ''];
    for (let index = 1; index < MAX_MULTI_SHEETS; index++) {
      rows.push(`/boundary-parent.${index},T${index}`);
    }
    const room = new RoomDO(
      makeState('reservation-exact-sheet-cap', { map: new Map() }),
      makeEnv(),
    );
    mockExportCSV.mockReturnValue(`${rows.join('\n')}\n`);
    try {
      const response = await room.fetch(
        reserveRequest('boundary-parent', 'boundary-new', [{ title: 'Stryker was here' }]),
      );
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        firstIndex: MAX_MULTI_SHEETS,
        sheets: [
          {
            subroom: `boundary-parent.${MAX_MULTI_SHEETS}`,
            title: 'Stryker was here',
          },
        ],
      });
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('counts live pending sheets against the workbook sheet cap', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set('meta:multi-reservation:cap-live', {
      uid: null,
      createdAt: Date.now(),
      firstIndex: MAX_MULTI_SHEETS + 1,
      requestedTitles: ['Pending'],
      sheets: [
        {
          subroom: `pending-cap-parent.${MAX_MULTI_SHEETS + 1}`,
          link: `/pending-cap-parent.${MAX_MULTI_SHEETS + 1}`,
          title: 'Pending',
        },
      ],
    });
    const room = new RoomDO(makeState('reservation-pending-sheet-cap', record), makeEnv());
    const rows = ['#url,#title'];
    for (let index = 1; index <= MAX_MULTI_SHEETS; index++) {
      rows.push(`/pending-cap-parent.${index},T${index}`);
    }
    mockExportCSV.mockReturnValue(`${rows.join('\n')}\n`);
    try {
      const response = await room.fetch(
        reserveRequest('pending-cap-parent', 'pending-cap-new', [{ title: 'New' }]),
      );
      expect(response.status).toBe(413);
      expect(await response.text()).toBe(`workbook exceeds ${MAX_MULTI_SHEETS} sheets`);
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('accounts for live pending links and titles when allocating', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set('meta:multi-reservation:live', {
      uid: null,
      createdAt: Date.now(),
      firstIndex: 1,
      requestedTitles: ['Taken'],
      sheets: [{
        subroom: 'pending-links.1',
        link: '/pending-links.1',
        title: 'Taken',
      }],
    });
    const room = new RoomDO(
      makeState('reservation-pending-links', record),
      makeEnv(),
    );
    mockExportCSV.mockReturnValue('#url,#title\n');
    try {
      const response = await room.fetch(
        reserveRequest(
          'pending-links',
          'pending-new',
          [{ title: 'Taken' }],
        ),
      );
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        firstIndex: 2,
        sheets: [{
          subroom: 'pending-links.2',
          link: '/pending-links.2',
          title: 'Taken_2',
        }],
      });
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it.each([
    ['when the numbered title is in use, in another letter case', 'Data', 'Data,DATA_3', 'Data_4'],
    // The page shows a row without a title as Sheet<n>.
    ['when an untitled sheet shows that title', 'sheet2', 'Data,', 'sheet2_3'],
    ['next to an untitled sheet that shows another', 'Sheet3', 'Data,', 'Sheet3'],
    // Clients refuse titles past 256 units, so the number replaces the end.
    ['within the length limit', 'x'.repeat(300), `Data,${'x'.repeat(256)}`, `${'x'.repeat(254)}_3`],
    ['without half a character at its end', `${'x'.repeat(255)}😀`, 'Data,Rates', 'x'.repeat(255)],
  ])('gives a new sheet a title of its own %s', async (_label, wanted, titles, expected) => {
    const room = new RoomDO(makeState('reservation-titles', { map: new Map() }), makeEnv());
    const rows = titles.split(',').map((title, at) => `/titles.${at + 1},${title}\n`);
    mockExportCSV.mockReturnValue(`#url,#title\n${rows.join('')}`);
    try {
      const response = await room.fetch(reserveRequest('titles', 'titles-new', [{ title: wanted }]));
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        firstIndex: 3,
        sheets: [{ subroom: 'titles.3', link: '/titles.3', title: expected }],
      });
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('refuses an exhausted child namespace', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(
      makeState('reservation-exhausted', record),
      makeEnv(),
    );
    const response = await room.fetch(
      reserveRequest(
        'x'.repeat(2_048),
        'exhausted-id',
        [{ title: 'One' }],
      ),
    );
    expect(response.status).toBe(413);
    expect(await response.text()).toBe('child room namespace exhausted');
  });

  it.each([
    ['throws', () => {
      throw new Error('child unavailable');
    }, 503, 'child verification failed'],
    ['old version', () => new Response('old', { status: 501 }), 501, 'Not implemented'],
    ['unexpected 2xx', () => new Response('unexpected', { status: 200 }), 500, 'unexpected'],
    ['denied', () => new Response('denied', { status: 403 }), 403, 'denied'],
    ['bad request', () => new Response('bad child', { status: 400 }), 400, 'bad child'],
    ['empty denial', () => new Response('', { status: 409 }), 409, 'child verification failed'],
    ['unreadable denial', () => ({
      status: 403,
      text: () => Promise.reject(new Error('unreadable')),
    } as unknown as Response), 403, 'child verification failed'],
  ])('maps child verification that %s', async (_label, childFetch, status, body) => {
    const roomName = `verify-${_label.replaceAll(' ', '-')}`;
    const room = new RoomDO(
      makeState(`reservation-${roomName}`, { map: new Map() }),
      makeEnvWithParentAccess((request) => {
        if (new URL(request.url).pathname === '/_do/child-snapshot') {
          return childFetch();
        }
        return Response.json({
          isPrivate: true,
          canRead: true,
          canWrite: true,
        });
      }),
    );
    const reserve = await room.fetch(
      reserveRequest(
        roomName,
        'verify-id',
        [{ title: 'One' }],
      ),
    );
    expect(reserve.status).toBe(201);
    const commit = await room.fetch(
      appendTocRequest(roomName, {
        phase: 'commit',
        requestId: 'verify-id',
      }),
    );
    expect(commit.status).toBe(status);
    expect(await commit.text()).toBe(body);
    if (status === 503) expect(commit.headers.get('Retry-After')).toBe('5');
  });

  it.each([
    ['verified', () => Response.json({ created: false }, { status: 201 }), 201],
    ['unavailable', () => {
      throw new Error('child unavailable');
    }, 503],
  ])('leaves no deadline timer armed once each child is %s', async (_label, childFetch, status) => {
    const room = new RoomDO(
      makeState(`reservation-deadline-${_label}`, { map: new Map() }),
      makeEnvWithParentAccess((request) => {
        if (new URL(request.url).pathname === '/_do/child-snapshot') {
          return childFetch();
        }
        return Response.json({
          isPrivate: true,
          canRead: true,
          canWrite: true,
        });
      }),
    );
    const reserve = await room.fetch(
      reserveRequest(
        `deadline-${_label}`,
        'deadline-id',
        [{ title: 'One' }, { title: 'Two' }],
      ),
    );
    expect(reserve.status).toBe(201);
    const uncancellable = vi.spyOn(AbortSignal, 'timeout');
    // Time must pass here: the commit may find the turn spent and sleep.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const commit = await room.fetch(
        appendTocRequest(`deadline-${_label}`, {
          phase: 'commit',
          requestId: 'deadline-id',
        }),
      );
      expect(commit.status).toBe(status);
      expect(vi.getTimerCount()).toBe(0);
      expect(uncancellable).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      uncancellable.mockRestore();
    }
  });

  it('verifies a large append over a few event-loop turns', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const childrenPerTurn: number[] = [];
    const room = new RoomDO(
      makeState('reservation-paced', { map: new Map() }),
      makeEnvWithParentAccess(() => {
        const turn = timers.mock.calls.filter(([, delay]) => delay === 0).length;
        childrenPerTurn[turn] = (childrenPerTurn[turn] ?? 0) + 1;
        return Response.json({ created: false }, { status: 201 });
      }),
    );
    try {
      const titles = Array.from({ length: 3 * ROOM_VISITS_PER_TURN }, (_, index) => `S${index}`);
      const { commit } = await appendTocTwoPhase(room, 'book', titles);
      expect(commit?.status).toBe(201);
    } finally {
      timers.mockRestore();
    }
    expect(Math.max(...Object.values(childrenPerTurn))).toBe(ROOM_VISITS_PER_TURN);
    expect(childrenPerTurn.length).toBeLessThanOrEqual(4);
  });

  it('returns reservation-not-found when the marker vanishes during commit', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const state = makeState('reservation-race', record);
    const room = new RoomDO(state, makeEnv());
    const reserve = await room.fetch(
      reserveRequest(
        'race-parent',
        'race-id',
        [{ title: 'One' }],
      ),
    );
    expect(reserve.status).toBe(201);
    const reservationKey = 'meta:multi-reservation:race-id';
    const originalGet = state.storage.get.bind(state.storage);
    let reads = 0;
    state.storage.get = (async (key: string) => {
      if (key === reservationKey && ++reads === 2) return undefined;
      return originalGet(key);
    }) as DurableObjectStorage['get'];

    const commit = await room.fetch(
      appendTocRequest('race-parent', {
        phase: 'commit',
        requestId: 'race-id',
      }),
    );
    expect(commit.status).toBe(409);
    expect(await commit.text()).toBe('reservation not found');
  });

  it('honors a valid monotonic next-child index', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaNextChildIndex, 10]]),
    };
    const room = new RoomDO(
      makeState('reservation-stored-index', record),
      makeEnv(),
    );
    mockExportCSV.mockReturnValue('#url,#title\n');
    try {
      const response = await room.fetch(
        reserveRequest(
          'stored-index-parent',
          'stored-index-id',
          [{ title: 'One' }],
        ),
      );
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        firstIndex: 10,
        sheets: [{ subroom: 'stored-index-parent.10' }],
      });
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it.each([
    ['NaN', Number.NaN],
    ['fractional', 10.5],
    ['string', '10'],
  ])('ignores a %s stored child counter and allocates from the TOC', async (_label, stored) => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaNextChildIndex, stored]]),
    };
    const room = new RoomDO(makeState(`reservation-invalid-index-${_label}`, record), makeEnv());
    mockExportCSV.mockReturnValue('#url,#title\n/counter-parent.3,Existing\n');
    try {
      const response = await room.fetch(
        reserveRequest('counter-parent', `counter-${_label}`, [{ title: 'Next' }]),
      );
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        firstIndex: 4,
        sheets: [{ subroom: 'counter-parent.4' }],
      });
      expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(5);
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('never reuses an index after an abandoned child reservation', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('reservation-abandoned-index', record), makeEnv());
    mockExportCSV.mockReturnValue('#url,#title\n');
    try {
      const first = await room.fetch(
        reserveRequest('abandoned-parent', 'abandoned-first', [{ title: 'First' }]),
      );
      expect(first.status).toBe(201);
      expect(await first.json()).toMatchObject({
        firstIndex: 1,
        sheets: [{ subroom: 'abandoned-parent.1' }],
      });
      record.map.delete('meta:multi-reservation:abandoned-first');

      const second = await room.fetch(
        reserveRequest('abandoned-parent', 'abandoned-second', [{ title: 'Second' }]),
      );
      expect(second.status).toBe(201);
      expect(await second.json()).toMatchObject({
        firstIndex: 2,
        sheets: [{ subroom: 'abandoned-parent.2' }],
      });
      expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(3);
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('never lets a stale counter allocate behind an existing TOC child', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaNextChildIndex, 2]]),
    };
    const room = new RoomDO(makeState('reservation-stale-index', record), makeEnv());
    mockExportCSV.mockReturnValue('#url,#title\n/stale-parent.7,Existing\n');
    try {
      const response = await room.fetch(
        reserveRequest('stale-parent', 'stale-index', [{ title: 'Next' }]),
      );
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        firstIndex: 8,
        sheets: [{ subroom: 'stale-parent.8' }],
      });
      expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(9);
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('rejects invalid phases, missing reservations, and mismatched principals', async () => {
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('reservation-early-commit', { map: new Map() }),
      makeEnvWithParentAccess(
        () => Response.json({ created: false, parent: 'early-parent' }, { status: 201 }),
        requests,
      ),
    );
    const invalidPhase = await room.fetch(
      appendTocRequest('early-parent', {
        phase: 'other',
        requestId: 'invalid-phase',
      }),
    );
    expect(invalidPhase.status).toBe(400);
    expect(await invalidPhase.text()).toBe('invalid phase');

    const missing = await room.fetch(
      appendTocRequest('early-parent', {
        phase: 'commit',
        requestId: 'missing-id',
      }),
    );
    expect(missing.status).toBe(409);
    expect(await missing.text()).toBe('reservation not found');

    const reserved = await room.fetch(
      reserveRequest(
        'early-parent',
        'principal-id',
        [{ title: 'One' }],
        'uid-owner',
      ),
    );
    expect(reserved.status).toBe(201);
    const forbidden = await room.fetch(
      appendTocRequest('early-parent', {
        phase: 'commit',
        requestId: 'principal-id',
      }),
    );
    expect(forbidden.status).toBe(403);
    expect(requests).toHaveLength(0);
  });

  it('forwards a non-null principal to child verification', async () => {
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('reservation-principal', { map: new Map() }),
      makeEnvWithParentAccess((request) => {
        if (new URL(request.url).pathname === '/_do/child-snapshot') {
          return Response.json(
            { created: false, parent: 'principal-parent' },
            { status: 201 },
          );
        }
        return Response.json({
          isPrivate: true,
          canRead: true,
          canWrite: true,
        });
      }, requests),
    );
    const reserve = await room.fetch(
      reserveRequest(
        'principal-parent',
        'principal-verify',
        [{ title: 'One' }],
        'uid-owner',
      ),
    );
    expect(reserve.status).toBe(201);
    const commit = await room.fetch(
      appendTocRequest(
        'principal-parent',
        { phase: 'commit', requestId: 'principal-verify' },
        'uid-owner',
      ),
    );
    expect(commit.status).toBe(201);
    const verification = requests.find(
      (request) => new URL(request.url).pathname === '/_do/child-snapshot',
    );
    expect(verification?.headers.get('X-EC-Uid')).toBe('uid-owner');
    expect(verification?.headers.get('Content-Type')).toBe('application/json');
    expect(await verification?.json()).toEqual({
      parent: 'principal-parent',
      snapshot: '',
      mode: 'verify',
    });
  });

  it('does not send a synthetic uid when verifying an anonymous reservation', async () => {
    const requests: Request[] = [];
    const room = new RoomDO(
      makeState('reservation-anonymous', { map: new Map() }),
      makeEnvWithParentAccess((request) => {
        if (new URL(request.url).pathname === '/_do/child-snapshot') {
          return Response.json({ created: false, parent: 'anonymous-parent' }, { status: 201 });
        }
        return Response.json({
          isPrivate: false,
          canRead: true,
          canWrite: true,
        });
      }, requests),
    );
    const reserve = await room.fetch(
      reserveRequest('anonymous-parent', 'anonymous-verify', [{ title: 'One' }]),
    );
    expect(reserve.status).toBe(201);
    const commit = await room.fetch(
      appendTocRequest('anonymous-parent', { phase: 'commit', requestId: 'anonymous-verify' }),
    );
    expect(commit.status).toBe(201);
    const verification = requests.find(
      (request) => new URL(request.url).pathname === '/_do/child-snapshot',
    );
    expect(verification?.headers.get('X-EC-Uid')).toBeNull();
    expect(verification?.headers.get('Content-Type')).toBe('application/json');
    expect(await verification?.json()).toEqual({
      parent: 'anonymous-parent',
      snapshot: '',
      mode: 'verify',
    });
  });

  it('returns forbidden when reservation ownership changes during commit', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const state = makeState('reservation-owner-race', record);
    const room = new RoomDO(state, makeEnv());
    const reserve = await room.fetch(
      reserveRequest(
        'owner-race-parent',
        'owner-race-id',
        [{ title: 'One' }],
      ),
    );
    expect(reserve.status).toBe(201);
    const reservationKey = 'meta:multi-reservation:owner-race-id';
    const originalGet = state.storage.get.bind(state.storage);
    let reads = 0;
    state.storage.get = (async (key: string) => {
      const value = await originalGet(key);
      if (
        key === reservationKey &&
        ++reads === 2 &&
        value !== null &&
        typeof value === 'object'
      ) {
        return { ...value, uid: 'other-user' };
      }
      return value;
    }) as DurableObjectStorage['get'];

    const commit = await room.fetch(
      appendTocRequest('owner-race-parent', {
        phase: 'commit',
        requestId: 'owner-race-id',
      }),
    );
    expect(commit.status).toBe(403);
    expect(await commit.text()).toBe('Forbidden');
  });

  it('propagates the guarded snapshot replacement failure', async () => {
    const snapshot = 'socialcalc:version:1.5\nsheet:c:1:r:1:tvf:1\n';
    const oversized =
      'socialcalc:version:1.5\nsheet:c:702:r:1048576:tvf:1\n';
    const originalMatchAll = String.prototype.matchAll;
    let snapshotChecks = 0;
    const matchAll = vi
      .spyOn(String.prototype, 'matchAll')
      .mockImplementation(function (
        this: string,
        regexp: RegExp,
      ): ReturnType<String['matchAll']> {
        const value =
          String(this) === snapshot && ++snapshotChecks === 2
            ? oversized
            : String(this);
        return originalMatchAll.call(value, regexp);
      });
    const record: FakeStorageRecord = {
      map: new Map([
        [STORAGE_KEYS.metaParent, 'replace-parent'],
        [STORAGE_KEYS.snapshot, 'OLD'],
      ]),
    };
    const room = new RoomDO(
      makeState('reservation-replace-failure', record),
      makeEnvWithParentAccess(() =>
        Response.json({
          isPrivate: true,
          canRead: true,
          canWrite: true,
        })),
    );
    try {
      const response = await room.fetch(
        childSnapshotRequest('replace-parent.1', {
          parent: 'replace-parent',
          snapshot,
          mode: 'replace',
        }),
      );
      expect(response.status).toBe(413);
      expect(await response.text()).toBe('snapshot exceeds sheet limits');
      expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('OLD');
    } finally {
      matchAll.mockRestore();
    }
  });
});

/**
 * Phase 5.1 — D1 rooms-index mirror wiring. Each state-changing DO
 * endpoint (`PUT /_do/snapshot`, `POST /_do/commands`, `DELETE
 * /_do/all`) must upsert/delete a row when `env.DB` is bound AND the
 * caller passed `?name=<room>`. Both the binding and the name must be
 * present — either missing short-circuits to a no-op.
 */
describe('RoomDO — D1 rooms-index mirror (Phase 5.1)', () => {
  let record: FakeStorageRecord;
  let d1Calls: D1Call[];
  let room: RoomDO;

  beforeEach(() => {
    record = { map: new Map() };
    d1Calls = [];
    room = new RoomDO(makeState('abc123', record), makeEnvWithDb(d1Calls));
    mockExec.mockClear();
    mockSave.mockClear();
  });

  it('PUT /_do/snapshot upserts the room into D1 when name + DB both present', async () => {
    await room.fetch(
      new Request('https://do/_do/snapshot?name=alpha', {
        method: 'PUT',
        body: 'save',
      }),
    );
    expect(d1Calls).toHaveLength(1);
    expect(d1Calls[0]?.sql).toContain('INSERT INTO rooms');
    expect(d1Calls[0]?.params[0]).toBe('alpha');
    expect(typeof d1Calls[0]?.params[1]).toBe('number');
  });

  it('POST /_do/commands upserts the room into D1 after applying a command', async () => {
    await room.fetch(
      new Request('https://do/_do/commands?name=beta', {
        method: 'POST',
        body: 'set A1 value n 1',
      }),
    );
    const roomsCall = d1Calls.find((c) => c.sql.includes('INSERT INTO rooms'));
    expect(roomsCall).toBeDefined();
    expect(roomsCall?.params[0]).toBe('beta');
    // The command's audit entry is mirrored to the durable D1 audit_log.
    // Pin (room, …, body) so the SeqRow literal can't be blanked to {}.
    const auditCall = d1Calls.find((c) => c.sql.includes('INSERT INTO audit_log'));
    expect(auditCall).toBeDefined();
    expect(auditCall?.params[0]).toBe('beta');
    expect(auditCall?.params[3]).toBe('set A1 value n 1');
  });

  it('POST /_do/import-append-toc mirrors each TOC paste into durable D1 audit_log', async () => {
    mockExportCSV.mockReturnValue('#url,#title\n/import-audit.1,First\n');
    mockSave.mockReturnValueOnce('TOC1').mockReturnValueOnce('TOC2');
    mockExec.mockClear();
    try {
      const { commit } = await appendTocTwoPhase(room, 'import-audit', ['Alpha', 'Beta']);
      expect(commit?.status).toBe(201);

      const roomsCall = d1Calls.find((c) => c.sql.includes('INSERT INTO rooms'));
      expect(roomsCall).toBeDefined();
      expect(roomsCall?.params[0]).toBe('import-audit');
      expect(typeof roomsCall?.params[1]).toBe('number');

      const auditCall = d1Calls.find((c) => c.sql.includes('INSERT INTO audit_log'));
      expect(auditCall).toBeDefined();
      expect(auditCall?.params).toHaveLength(4);
      expect(auditCall?.params[0]).toBe('import-audit');
      expect(auditCall?.params[1]).toBe(0);
      expect(typeof auditCall?.params[2]).toBe('number');
      expect(String(auditCall?.params[3])).toContain('/import-audit.2');
      expect(String(auditCall?.params[3])).toContain('/import-audit.3');

      expect(roomsCall?.params[1]).toBe(auditCall?.params[2]);
    } finally {
      mockSave.mockReset();
      mockSave.mockImplementation(() => 'SNAP');
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('POST /_do/import-append-toc does NOT mirror audit without ?name even when DB is bound', async () => {
    mockExportCSV.mockReturnValueOnce('#url,#title\n');
    try {
      // No name → room-name required 400 before any mirror.
      const res = await room.fetch(
        new Request('https://do/_do/import-append-toc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ titles: ['X'] }),
        }),
      );
      expect(res.status).toBe(400);
      expect(d1Calls.some((c) => c.sql.includes('INSERT INTO audit_log'))).toBe(false);
      expect(d1Calls.some((c) => c.sql.includes('INSERT INTO rooms'))).toBe(false);
    } finally {
      mockExportCSV.mockReset();
      mockExportCSV.mockImplementation(() => 'a,b\n1,2\n');
    }
  });

  it('does NOT mirror audit when a command arrives without ?name (DB bound)', async () => {
    // DB present but no room name → the shared #d1 guard (`!db || !roomName`)
    // skips, so neither the rooms index nor audit_log is touched. Pins the
    // `!roomName` operand (and the `||`→`&&` mutation, which would INSERT
    // with a null room).
    await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'set A1 value n 1',
      }),
    );
    expect(d1Calls.some((c) => c.sql.includes('INSERT INTO audit_log'))).toBe(false);
    expect(d1Calls.some((c) => c.sql.includes('INSERT INTO rooms'))).toBe(false);
  });

  it('POST /_do/commands with empty body does NOT touch D1', async () => {
    await room.fetch(
      new Request('https://do/_do/commands?name=beta', {
        method: 'POST',
        body: '',
      }),
    );
    expect(d1Calls).toHaveLength(0);
  });

  it('DELETE /_do/all deletes the room row from D1', async () => {
    await room.fetch(
      new Request('https://do/_do/all?name=gone', { method: 'DELETE' }),
    );
    expect(d1Calls.find((c) => c.sql.includes('DELETE FROM rooms'))?.params).toEqual([
      'gone',
    ]);
    // The room's durable audit, chat, and cron trigger rows are dropped too.
    expect(d1Calls.some((c) => c.sql.includes('DELETE FROM audit_log'))).toBe(true);
    expect(d1Calls.some((c) => c.sql.includes('DELETE FROM chat_log'))).toBe(true);
    expect(d1Calls.some((c) => c.sql.includes('DELETE FROM cron_triggers'))).toBe(true);
  });

  it('DELETE /_do/all cascades to the submitform sibling DO (#442)', async () => {
    const siblingDeletes: string[] = [];
    const env: Env = {
      ...makeEnvWithDb(d1Calls),
      ROOM: {
        idFromName: (n: string) => ({ name: n } as unknown as DurableObjectId),
        get: (_id: DurableObjectId) => ({
          fetch: (url: string) => {
            siblingDeletes.push(url);
            return Promise.resolve(new Response('OK', { status: 201 }));
          },
        } as unknown as DurableObjectStub),
      } as unknown as DurableObjectNamespace,
    };
    const cascadeRoom = new RoomDO(makeState('cascade', record), env);
    await cascadeRoom.fetch(
      new Request('https://do/_do/all?name=mysheet', { method: 'DELETE' }),
    );
    expect(siblingDeletes).toHaveLength(1);
    expect(siblingDeletes[0]).toContain('/_do/all');
    expect(siblingDeletes[0]).toContain('name=mysheet_formdata');
  });

  it('DELETE cascade forwards the caller uid to the formdata sibling', async () => {
    const siblingInits: RequestInit[] = [];
    const env: Env = {
      ...makeEnvWithDb(d1Calls),
      ROOM: {
        idFromName: (n: string) => ({ name: n } as unknown as DurableObjectId),
        get: (_id: DurableObjectId) => ({
          fetch: (_url: string, init?: RequestInit) => {
            if (init) siblingInits.push(init);
            return Promise.resolve(new Response('OK', { status: 201 }));
          },
        } as unknown as DurableObjectStub),
      } as unknown as DurableObjectNamespace,
    };
    const cascadeRoom = new RoomDO(makeState('cascade-uid', record), env);
    await cascadeRoom.fetch(
      new Request('https://do/_do/all?name=mysheet', {
        method: 'DELETE',
        headers: { 'X-EC-Uid': 'uid-owner' },
      }),
    );
    expect(siblingInits).toHaveLength(1);
    expect(new Headers(siblingInits[0]?.headers).get('X-EC-Uid')).toBe(
      'uid-owner',
    );
  });

  it('DELETE on a _formdata room does NOT cascade further (#442)', async () => {
    const siblingDeletes: string[] = [];
    const env: Env = {
      ...makeEnvWithDb(d1Calls),
      ROOM: {
        idFromName: () => ({} as unknown as DurableObjectId),
        get: () => ({
          fetch: (url: string) => {
            siblingDeletes.push(url);
            return Promise.resolve(new Response('OK', { status: 201 }));
          },
        } as unknown as DurableObjectStub),
      } as unknown as DurableObjectNamespace,
    };
    const fdRoom = new RoomDO(makeState('fd', record), env);
    await fdRoom.fetch(
      new Request('https://do/_do/all?name=x_formdata', { method: 'DELETE' }),
    );
    expect(siblingDeletes).toHaveLength(0);
  });

  it('does NOT mirror when ?name is missing even if DB is bound', async () => {
    await room.fetch(
      new Request('https://do/_do/snapshot', { method: 'PUT', body: 'x' }),
    );
    expect(d1Calls).toHaveLength(0);
  });

  it('does NOT mirror when ?name is missing on DELETE /_do/all either', async () => {
    await room.fetch(
      new Request('https://do/_do/all', { method: 'DELETE' }),
    );
    expect(d1Calls).toHaveLength(0);
  });

  it('does NOT mirror on PUT /_do/snapshot when DB binding is unbound', async () => {
    // Fresh DO without the DB binding — reuses `makeEnv()` from the top-
    // level unit suite (exported from this file).
    const noDbRoom = new RoomDO(makeState('x', { map: new Map() }), makeEnv());
    // Also no entry in `d1Calls` because there's no shared DB — the
    // absence is the point.
    const res = await noDbRoom.fetch(
      new Request('https://do/_do/snapshot?name=nodb', {
        method: 'PUT',
        body: 'x',
      }),
    );
    expect(res.status).toBe(201);
    expect(d1Calls).toHaveLength(0);
  });

  it('does NOT mirror a private room into the rooms index', async () => {
    const record2: FakeStorageRecord = { map: new Map() };
    markPrivate(record2);
    const d1Calls2: D1Call[] = [];
    const privRoom = new RoomDO(
      makeState('priv', record2),
      makeEnvWithDb(d1Calls2),
    );
    const res = await privRoom.fetch(
      new Request('https://do/_do/commands?name=priv', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-writer' },
        body: 'set A1 value n 1',
      }),
    );
    expect(res.status).toBe(202);
    const roomsInsert = d1Calls2.find((c) =>
      c.sql.startsWith('INSERT INTO rooms'),
    );
    expect(roomsInsert).toBeUndefined();
    const auditInsert = d1Calls2.find((c) => c.sql.includes('audit_log'));
    expect(auditInsert).toBeDefined();
  });

  /**
   * WS-path parity. The browser client never issues `POST /_do/commands`;
   * it sends an `execute` frame over the WS, which lands in
   * `#applyCommandAndMirror` through `#buildWsContext`. Without this mirror
   * wire-up, `/_rooms` stayed empty even after active editing — the bug
   * that surfaced during the 2026-04-20 browser smoke test.
   */
  it('WS execute frame mirrors the room into D1', async () => {
    const record2: FakeStorageRecord = { map: new Map() };
    const d1Calls2: D1Call[] = [];
    const env = makeEnvWithDb(d1Calls2);
    const { state } = makeWsAwareState('x', record2, []);
    const wsRoom = new RoomDO(state, env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'gamma', auth: 'h' });
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'gamma',
        user: 'alice',
        auth: 'gamma',
        cmdstr: 'set A1 value n 1',
      }),
    );
    const roomsCall = d1Calls2.find((c) => c.sql.includes('INSERT INTO rooms'));
    expect(roomsCall).toBeDefined();
    expect(roomsCall?.params[0]).toBe('gamma');
    expect(typeof roomsCall?.params[1]).toBe('number');
  });

  it('drops a state-changing frame whose room differs from the attachment', async () => {
    const record3: FakeStorageRecord = { map: new Map() };
    const d1Calls3: D1Call[] = [];
    const env = makeEnvWithDb(d1Calls3);
    const { state } = makeWsAwareState('x', record3, []);
    const wsRoom = new RoomDO(state, env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'u', room: 'alpha', auth: 'h' });
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'beta',
        user: 'u',
        auth: 'beta',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(d1Calls3).toHaveLength(0);
    expect(record3.map.get(logKey(0))).toBeUndefined();
    expect(log.closed).not.toBe(true);
  });

  it('drops a broadcast frame whose room differs from the attachment', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const { state } = makeWsAwareState('x', { map: new Map() }, [peer]);
    const wsRoom = new RoomDO(state, makeEnv());
    const ws = makeFakeWs(
      { sent: [] },
      { user: 'u', room: 'alpha', auth: 'alpha' },
    );
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'ask.ecell',
        room: 'beta',
        user: 'u',
      }),
    );
    expect(peerLog.sent).toHaveLength(0);
  });

  it('drops state-changing frames when the attachment is missing', async () => {
    const record4: FakeStorageRecord = { map: new Map() };
    const d1Calls4: D1Call[] = [];
    const env = makeEnvWithDb(d1Calls4);
    const { state } = makeWsAwareState('x', record4, []);
    const wsRoom = new RoomDO(state, env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log);
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'fallback',
        user: '',
        auth: 'fallback',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(d1Calls4).toHaveLength(0);
    expect(record4.map.get(logKey(0))).toBeUndefined();
  });

  /**
   * WS `stopHuddle` must also drop the D1 row. Without this, `/_rooms`
   * continued listing rooms that had been huddle-wiped — surfaced during
   * the 2026-04-20 browser smoke test.
   */
  it('WS stopHuddle drops the room row from D1 (handshake-room path)', async () => {
    const record5: FakeStorageRecord = { map: new Map() };
    const d1Calls5: D1Call[] = [];
    const env: Env = { ...makeEnvWithDb(d1Calls5), ETHERCALC_KEY: 'test-key' };
    const { state } = makeWsAwareState('x', record5, []);
    const wsRoom = new RoomDO(state, env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'u', room: 'delta', auth: 'h' });
    const token = await computeAuth('test-key', 'delta');
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'stopHuddle',
        room: 'delta',
        auth: token,
      }),
    );
    expect(d1Calls5.find((c) => c.sql.includes('DELETE FROM rooms'))?.params).toEqual([
      'delta',
    ]);
    expect(d1Calls5.some((c) => c.sql.includes('DELETE FROM audit_log'))).toBe(true);
  });

  it('WS stopHuddle cleans up under the raw room name', async () => {
    const calls: D1Call[] = [];
    const siblingCalls: { id: string; method: string; url: string }[] = [];
    const env: Env = {
      ...makeEnvWithDb(calls),
      ETHERCALC_KEY: 'test-key',
      ROOM: makeRoomNamespace((request, id) => {
        siblingCalls.push({ id, method: request.method, url: request.url });
        return new Response('OK', { status: 201 });
      }),
    };
    const { state } = makeWsAwareState('x', { map: new Map() }, []);
    const wsRoom = new RoomDO(state, env);
    const token = await computeAuth('test-key', 'Q3%20budget');
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'Q3%20budget', auth: token });
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({ type: 'stopHuddle', room: 'Q3%20budget', auth: token }),
    );
    expect(siblingCalls).toEqual([
      {
        id: 'Q3%20budget_formdata',
        method: 'DELETE',
        url: 'https://do.local/_do/all?name=Q3%20budget_formdata',
      },
    ]);
    for (const table of ['rooms', 'audit_log', 'chat_log']) {
      expect(
        calls.find((c) => c.sql.includes(`DELETE FROM ${table}`))?.params,
        table,
      ).toEqual(['Q3 budget']);
    }
  });

  it('WS execute and chat frames mirror to D1 under the raw room name', async () => {
    const calls: D1Call[] = [];
    const { state } = makeWsAwareState('x', { map: new Map() }, []);
    const wsRoom = new RoomDO(state, makeEnvWithDb(calls));
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'Q3%20budget', auth: 'h' });
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'Q3%20budget',
        user: 'u',
        auth: 'Q3%20budget',
        cmdstr: 'set A1 value n 1',
      }),
    );
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({ type: 'chat', room: 'Q3%20budget', user: 'u', msg: 'hello' }),
    );
    for (const table of ['rooms', 'audit_log', 'chat_log']) {
      expect(
        calls.find((c) => c.sql.includes(`INSERT INTO ${table}`))?.params[0],
        table,
      ).toBe('Q3 budget');
    }
  });

  it('keeps public room data when no deletion capability is configured', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.snapshot, 'SAVE']]),
    };
    const calls: D1Call[] = [];
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnvWithDb(calls));
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: 'r' });
    await room.webSocketMessage(ws, JSON.stringify({ type: 'stopHuddle', room: 'r', auth: 'r' }));
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
    expect(calls).toHaveLength(0);
  });

  it('does not unindex a frame room when the attachment is missing', async () => {
    const record6: FakeStorageRecord = { map: new Map() };
    const d1Calls6: D1Call[] = [];
    const env = makeEnvWithDb(d1Calls6);
    const { state } = makeWsAwareState('x', record6, []);
    const wsRoom = new RoomDO(state, env);
    const ws = makeFakeWs({ sent: [] });
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'stopHuddle',
        room: 'fallback-delete',
        auth: 'fallback-delete',
      }),
    );
    expect(d1Calls6).toHaveLength(0);
  });

  it('WS stopHuddle is blocked for Sandstorm viewers without modify', async () => {
    const record7b: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.snapshot, 'v2:sheet']]),
    };
    const d1Calls7b: D1Call[] = [];
    const env: Env = {
      ...makeEnvWithDb(d1Calls7b),
      ETHERCALC_SANDSTORM: '1',
    };
    const { state } = makeWsAwareState('x', record7b, []);
    const wsRoom = new RoomDO(state, env);
    const ws = makeFakeWs({ sent: [] }, {
      user: 'u',
      room: 'r',
      auth: 'r',
      sandstormModify: false,
    });
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'stopHuddle',
        room: 'r',
        auth: 'r',
      }),
    );
    expect(record7b.map.has(STORAGE_KEYS.snapshot)).toBe(true);
    expect(d1Calls7b).toHaveLength(0);
  });

  it('WS execute is blocked for Sandstorm viewers without modify', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const env: Env = { ...makeEnv(), ETHERCALC_SANDSTORM: '1' };
    const { state } = makeWsAwareState('sandstorm-viewer', record, []);
    const room = new RoomDO(state, env);
    const ws = makeFakeWs(
      { sent: [] },
      { user: 'viewer', room: 'r', auth: 'r', sandstormModify: false },
    );

    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'viewer',
        auth: 'r',
        cmdstr: 'set A1 value n 1',
      }),
    );

    expect(record.map.has(logKey(0))).toBe(false);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
  });

  it('WS ask.ecell is relayed for Sandstorm editors but not for viewers', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const env: Env = { ...makeEnv(), ETHERCALC_SANDSTORM: '1' };
    const { state } = makeWsAwareState('sandstorm-poll', { map: new Map() }, [peer]);
    const room = new RoomDO(state, env);
    const poll = (user: string): string =>
      JSON.stringify({ type: 'ask.ecell', room: 'r', user });

    const viewer = makeFakeWs(
      { sent: [] },
      { user: 'viewer', room: 'r', auth: '', sandstormModify: false },
    );
    await room.webSocketMessage(viewer, poll('viewer'));
    expect(peerLog.sent).toHaveLength(0);

    const editor = makeFakeWs(
      { sent: [] },
      { user: 'editor', room: 'r', auth: '', sandstormModify: true },
    );
    await room.webSocketMessage(editor, poll('editor'));
    expect(peerLog.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: 'ask.ecell', room: 'r', user: 'editor' },
    ]);
  });

  it('WS ask.ecell on a keyed room is relayed only with the handshake token', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const env: Env = { ...makeEnv(), ETHERCALC_KEY: 'test-key' };
    const { state } = makeWsAwareState('keyed-poll', { map: new Map() }, [peer]);
    const room = new RoomDO(state, env);
    const token = await computeAuth('test-key', 'r');
    const poll = (user: string): string =>
      JSON.stringify({ type: 'ask.ecell', room: 'r', user });

    for (const auth of ['', '0']) {
      const visitor = makeFakeWs({ sent: [] }, { user: 'visitor', room: 'r', auth });
      await room.webSocketMessage(visitor, poll('visitor'));
    }
    expect(peerLog.sent).toHaveLength(0);

    const editor = makeFakeWs({ sent: [] }, { user: 'editor', room: 'r', auth: token });
    await room.webSocketMessage(editor, poll('editor'));
    expect(peerLog.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: 'ask.ecell', room: 'r', user: 'editor' },
    ]);
  });

  it('WS stopHuddle with failed auth does NOT touch D1', async () => {
    const record7: FakeStorageRecord = { map: new Map() };
    const d1Calls7: D1Call[] = [];
    const env: Env = {
      ...makeEnvWithDb(d1Calls7),
      ETHERCALC_KEY: 'secret', // KEY set → auth must match hmac(room)
    };
    const { state } = makeWsAwareState('x', record7, []);
    const wsRoom = new RoomDO(state, env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'u', room: 'r', auth: 'h' });
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'stopHuddle',
        room: 'r',
        auth: 'not-the-hmac',
      }),
    );
    expect(d1Calls7).toHaveLength(0);
  });

  it('WS chat frame mirrors the message to the durable D1 chat_log', async () => {
    // appendChat (via the WS chat path) mirrors to chat_log so the alarm's
    // chat-trim doesn't lose history. Pin (room, …, body) so the SeqRow
    // literal in appendChat can't be blanked to [] / {}.
    const rec: FakeStorageRecord = { map: new Map() };
    const calls: D1Call[] = [];
    const env = makeEnvWithDb(calls);
    const { state } = makeWsAwareState('x', rec, []);
    const wsRoom = new RoomDO(state, env);
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'epsilon', auth: 'h' });
    await wsRoom.webSocketMessage(
      ws,
      JSON.stringify({ type: 'chat', room: 'epsilon', user: 'u', msg: 'hello-d1' }),
    );
    const chatCall = calls.find((c) => c.sql.includes('INSERT INTO chat_log'));
    expect(chatCall).toBeDefined();
    expect(chatCall?.params[0]).toBe('epsilon');
    expect(chatCall?.params[3]).toBe('hello-d1');
  });
});

/**
 * Phase 6 — cross-DO rename primitives. The `#postRename` + `#postInstall`
 * handlers are pure HTTP endpoints on the DO; they do their own
 * `blockConcurrencyWhile` serialization and talk to sibling DOs only via a
 * stub supplied through `env.ROOM`. Easy to unit-test with a Map-backed
 * fake storage and a recording `ROOM` namespace.
 */
describe('RoomDO — cross-DO rename primitives (Phase 6)', () => {
  interface SiblingCall {
    idFromName: string;
    init: RequestInit | undefined;
  }
  function makeRenameEnv(
    siblingCalls: SiblingCall[],
    responseStatus = 201,
  ): Env {
    return {
      ROOM: {
        idFromName(name: string) {
          return { __name: name, toString: () => name } as unknown as DurableObjectId;
        },
        get(id: DurableObjectId): DurableObjectStub {
          const name = (id as unknown as { __name: string }).__name;
          return {
            async fetch(_path: string, init?: RequestInit): Promise<Response> {
              siblingCalls.push({ idFromName: name, init });
              return new Response('OK', { status: responseStatus });
            },
          } as unknown as DurableObjectStub;
        },
      } as unknown as DurableObjectNamespace,
    };
  }

  it('POST /_do/rename with missing body.to returns 400 with a descriptive body', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeRenameEnv([]));
    const res = await room.fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(400);
    // Pin the error body literal — a StringLiteral → "" mutation on
    // room.ts:425 would silently strip the message, leaving operators
    // to diagnose a bare 400 with no hint.
    expect(await res.text()).toMatch(/rename body must be \{to: string\}/);
  });

  it('POST /_do/rename with empty string body.to returns 400', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeRenameEnv([]));
    const res = await room.fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        body: JSON.stringify({ to: '' }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/rename body must be \{to: string\}/);
  });

  it('rejects an overlong rename target before deriving a DO id', async () => {
    const siblingCalls: SiblingCall[] = [];
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshot, 'snap');
    const room = new RoomDO(
      makeState('x', record),
      makeRenameEnv(siblingCalls),
    );
    const res = await room.fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        body: JSON.stringify({ to: 'x'.repeat(2049) }),
      }),
    );
    expect(res.status).toBe(400);
    expect(siblingCalls).toHaveLength(0);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('snap');
  });

  it('POST /_do/rename with no snapshot returns 204 no-op', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeRenameEnv([]));
    const res = await room.fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        body: JSON.stringify({ to: 'new' }),
      }),
    );
    expect(res.status).toBe(204);
  });

  it('POST /_do/rename with snapshot invokes target DO install and wipes local', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshot, 'socialcalc:v1');
    record.map.set(logKey(0), 'set A1 value n 1');
    record.map.set(auditKey(0), 'set A1 value n 1');
    const siblingCalls: SiblingCall[] = [];
    const room = new RoomDO(
      makeState('x', record),
      makeRenameEnv(siblingCalls),
    );
    const res = await room.fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        body: JSON.stringify({ to: 'alpha room' }),
      }),
    );
    expect(res.status).toBe(201);
    expect(siblingCalls).toHaveLength(1);
    expect(siblingCalls[0]?.idFromName).toBe('alpha%20room');
    const parsed = JSON.parse(siblingCalls[0]?.init?.body as string) as {
      snapshot: string;
      log: string[];
      audit: string[];
    };
    expect(parsed.snapshot).toBe('socialcalc:v1');
    expect(parsed.log).toEqual(['set A1 value n 1']);
    expect(parsed.audit).toEqual(['set A1 value n 1']);
    // Local storage wiped.
    expect(record.map.size).toBe(0);
  });

  it('POST /_do/rename rejects a private source instead of declassifying it', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-socialcalc:v1');
    const siblingCalls: SiblingCall[] = [];
    const room = new RoomDO(
      makeState('private-source', record),
      makeRenameEnv(siblingCalls),
    );

    const response = await room.fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ to: 'public-target' }),
      }),
    );

    expect(response.status).toBe(409);
    expect(siblingCalls).toHaveLength(0);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe(
      'private-socialcalc:v1',
    );
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
  });

  it('POST /_do/clone rejects a private source instead of declassifying it', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-socialcalc:v1');
    const siblingCalls: SiblingCall[] = [];
    const room = new RoomDO(
      makeState('private-clone-source', record),
      makeRenameEnv(siblingCalls),
    );

    const response = await room.fetch(
      new Request('https://do/_do/clone', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-writer' },
        body: JSON.stringify({ to: 'public-target' }),
      }),
    );

    expect(response.status).toBe(409);
    expect(siblingCalls).toHaveLength(0);
  });

  it('POST /_do/clone with missing body.to returns 400', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeRenameEnv([]));
    const res = await room.fetch(
      new Request('https://do/_do/clone', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/clone body must be \{to: string\}/);
  });

  it('POST /_do/clone PUTs empty body when source has no snapshot', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const siblingCalls: SiblingCall[] = [];
    const room = new RoomDO(makeState('x', record), makeRenameEnv(siblingCalls));
    const res = await room.fetch(
      new Request('https://do/_do/clone', {
        method: 'POST',
        body: JSON.stringify({ to: 'tpl_empty' }),
      }),
    );
    expect(res.status).toBe(201);
    expect(siblingCalls).toHaveLength(1);
    expect(String(siblingCalls[0]?.init?.body)).toBe('');
  });

  it('POST /_do/clone PUTs snapshot to target and preserves source', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshot, 'TPL-SNAP');
    record.map.set(logKey(0), 'set A1 value n 1');
    const siblingCalls: SiblingCall[] = [];
    const room = new RoomDO(makeState('x', record), makeRenameEnv(siblingCalls));
    const res = await room.fetch(
      new Request('https://do/_do/clone', {
        method: 'POST',
        body: JSON.stringify({ to: 'tpl_abc' }),
      }),
    );
    expect(res.status).toBe(201);
    expect(siblingCalls).toHaveLength(1);
    expect(siblingCalls[0]?.init?.method).toBe('PUT');
    expect(await new Response(siblingCalls[0]?.init?.body).text()).toBe('TPL-SNAP');
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('TPL-SNAP');
    expect(record.map.get(logKey(0))).toBe('set A1 value n 1');
  });

  it('POST /_do/clone streams a chunked snapshot to the target instead of collecting it', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 2 });
    record.map.set(snapshotChunkKey(0), 'TPL-');
    record.map.set(snapshotChunkKey(1), 'SNAP');
    const siblingCalls: SiblingCall[] = [];
    const room = new RoomDO(makeState('x', record), makeRenameEnv(siblingCalls));
    const res = await room.fetch(
      new Request('https://do/_do/clone', {
        method: 'POST',
        body: JSON.stringify({ to: 'tpl_chunked' }),
      }),
    );
    expect(res.status).toBe(201);
    const body = siblingCalls[0]?.init?.body;
    expect(body).toBeInstanceOf(ReadableStream);
    expect(await new Response(body).text()).toBe('TPL-SNAP');
  });

  it('POST /_do/clone returns 502 when target PUT fails', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshot, 'snap');
    const room = new RoomDO(makeState('x', record), makeRenameEnv([], 500));
    const res = await room.fetch(
      new Request('https://do/_do/clone', {
        method: 'POST',
        body: JSON.stringify({ to: 'tpl_x' }),
      }),
    );
    expect(res.status).toBe(502);
    expect(await res.text()).toMatch(/^clone failed: \d+/);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('snap');
  });

  it('POST /_do/rename returns 502 when sibling install fails', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshot, 'snap');
    const room = new RoomDO(
      makeState('x', record),
      makeRenameEnv([], 500),
    );
    const res = await room.fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        body: JSON.stringify({ to: 'alpha' }),
      }),
    );
    expect(res.status).toBe(502);
    // Pin the "install failed: <status>" body so StringLiteral mutations
    // on room.ts:443 — where the template literal lives — don't survive.
    expect(await res.text()).toMatch(/^install failed: \d+/);
    // Local storage preserved on failure (snapshot still there).
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('snap');
  });

  it('POST /_do/install with non-string snapshot returns 400 with a descriptive body', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/install', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(400);
    // Pin the error body literal so StringLiteral → "" mutations on
    // room.ts:630 (snapshot), :635 (log), :638 (audit) don't survive.
    expect(await res.text()).toMatch(/install body\.snapshot must be string/);
  });

  it('POST /_do/install with non-string-array log returns 400', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/install', {
        method: 'POST',
        body: JSON.stringify({ snapshot: 'x', log: [1, 2] }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/install body\.log must be string\[\]/);
  });

  it('POST /_do/install with non-string-array audit returns 400', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/install', {
        method: 'POST',
        body: JSON.stringify({ snapshot: 'x', audit: [1] }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/install body\.audit must be string\[\]/);
  });

  it('POST /_do/install folds base+log into the snapshot, keeps log tail + audit, returns 201', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set('stale', 'yes'); // should be wiped
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/install', {
        method: 'POST',
        body: JSON.stringify({
          snapshot: 'socialcalc:v1',
          log: ['cmd-1', 'cmd-2'],
          audit: ['cmd-1'],
        }),
      }),
    );
    expect(res.status).toBe(201);
    // Fold-on-ingest: the stored snapshot is the FOLDED save (the mocked
    // createSpreadsheetSave returns 'SNAP'), not the verbatim base — the
    // hydrate path no longer replays the log over a present snapshot, so
    // the log must already be baked into the snapshot here.
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SNAP');
    // Log tail kept for client catch-up; audit kept verbatim.
    expect(record.map.get(logKey(0))).toBe('cmd-1');
    expect(record.map.get(logKey(1))).toBe('cmd-2');
    expect(record.map.get(auditKey(0))).toBe('cmd-1');
    expect(record.map.has('stale')).toBe(false);
  });

  it('POST /_do/install defaults missing log/audit to empty arrays', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/install', {
        method: 'POST',
        body: JSON.stringify({ snapshot: 'SAVE' }),
      }),
    );
    expect(res.status).toBe(201);
    // Folded snapshot (mock returns 'SNAP'); no log/audit present.
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SNAP');
  });
});

/**
 * Phase 11b — migration seed endpoint. Verifies every storage write the
 * migrator depends on, the D1 mirror, the "log-only room" shape (no
 * snapshot), and the validation error path that short-circuits before
 * any storage write happens.
 */
describe('RoomDO — POST /_do/seed (Phase 11b migration)', () => {
  it('installs the full payload and mirrors D1 (via waitUntil) when ?name is set', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set('stale', 'yes'); // must be wiped before install
    const calls: D1Call[] = [];
    const env = makeEnvWithDb(calls);
    const state = makeState('x', record);
    const room = new RoomDO(state, env);
    const res = await room.fetch(
      new Request('https://do/_do/seed?name=gamma', {
        method: 'POST',
        body: JSON.stringify({
          snapshot: 'socialcalc:v1',
          log: ['cmd-1', 'cmd-2'],
          audit: ['cmd-1', 'cmd-2'],
          chat: ['hello', 'world'],
          ecell: { alice: 'A1', bob: 'B2' },
          updatedAt: 1700,
        }),
      }),
    );
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('OK');
    expect(record.map.has('stale')).toBe(false);
    // Fold-on-ingest: stored snapshot is the FOLDED save (mock → 'SNAP'),
    // with the log baked in. The log tail is retained for client catch-up.
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SNAP');
    expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toBe(1700);
    expect(record.map.get(logKey(0))).toBe('cmd-1');
    expect(record.map.get(logKey(1))).toBe('cmd-2');
    // Pins the off-by-one loop bound (`i < length` mutated to `i <= length`
    // would write an extra `logKey(2)`/`auditKey(2)`/`chatKey(2)` entry with
    // value `undefined`, which the fake storage's batched `put` would still
    // persist as a Map key).
    expect(record.map.has(logKey(2))).toBe(false);
    expect(record.map.get(auditKey(0))).toBe('cmd-1');
    expect(record.map.get(auditKey(1))).toBe('cmd-2');
    expect(record.map.has(auditKey(2))).toBe(false);
    expect(record.map.get(chatKey(0))).toBe('hello');
    expect(record.map.get(chatKey(1))).toBe('world');
    expect(record.map.has(chatKey(2))).toBe(false);
    expect(record.map.get(ecellKey('alice'))).toBe('A1');
    expect(record.map.get(ecellKey('bob'))).toBe('B2');
    // D1 mirror was scheduled via `state.waitUntil` — the behavior we
    // care about is "201 doesn't block on D1 commit". In production
    // the mirror drains on the DO's background execution context; the
    // fake D1 here resolves synchronously so the INSERT lands before
    // drainWaitUntil(), but we still assert that `waitUntil` was
    // actually called (and that draining is idempotent).
    // Three mirrors scheduled via waitUntil: rooms index + audit_log + chat_log.
    expect(state.__waitUntilPromises).toHaveLength(3);
    await drainWaitUntil(state);
    const insert = calls.find((c) => c.sql.startsWith('INSERT INTO rooms'));
    expect(insert).toBeDefined();
    expect(insert?.params).toEqual(['gamma', 1700]);
    // The seeded audit + chat are mirrored to their durable D1 stores so the
    // alarm's DO-tail trim can't lose a migrated room's history. Pin the
    // mapped row contents so the `(body, i) => ({seq, ts, body})` literals
    // can't be blanked to {}.
    const auditCall = calls.find((c) => c.sql.includes('INSERT INTO audit_log'));
    expect(auditCall?.params.slice(0, 4)).toEqual(['gamma', 0, 1700, 'cmd-1']);
    const chatCall = calls.find((c) => c.sql.includes('INSERT INTO chat_log'));
    expect(chatCall?.params.slice(0, 4)).toEqual(['gamma', 0, 1700, 'hello']);
  });

  it('atomically chunks seed state across the 128-key storage batch limit', async () => {
    const record: FakeStorageRecord = {
      map: new Map(Array.from({ length: 129 }, (_, i) => [`stale:${i}`, 'yes'])),
    };
    const state = makeState('x', record);
    const room = new RoomDO(state, makeEnv());
    const audit = Array.from({ length: 129 }, (_, i) => `audit-${i}`);
    const res = await room.fetch(
      new Request('https://do/_do/seed', {
        method: 'POST',
        body: JSON.stringify({ audit, updatedAt: 1700 }),
      }),
    );

    expect(res.status).toBe(201);
    expect([...record.map.keys()].some((key) => key.startsWith('stale:'))).toBe(false);
    expect(record.map.get(auditKey(0))).toBe('audit-0');
    expect(record.map.get(auditKey(128))).toBe('audit-128');
    await drainWaitUntil(state);
  });

  it('skipIndex:true suppresses the D1 mirror entirely', async () => {
    // The migrator sends skipIndex:true so it can batch index writes
    // via /_migrate/bulk-index. The DO must NOT schedule the mirror at
    // all — not even as a waitUntil task — or we'd double-write.
    const record: FakeStorageRecord = { map: new Map() };
    const calls: D1Call[] = [];
    const env = makeEnvWithDb(calls);
    const state = makeState('x', record);
    const room = new RoomDO(state, env);
    const res = await room.fetch(
      new Request('https://do/_do/seed?name=gamma', {
        method: 'POST',
        body: JSON.stringify({
          snapshot: 'S',
          updatedAt: 42,
          skipIndex: true,
        }),
      }),
    );
    expect(res.status).toBe(201);
    // Draining confirms there were no pending writes either.
    await drainWaitUntil(state);
    expect(calls.find((c) => c.sql.startsWith('INSERT INTO rooms'))).toBeUndefined();
  });

  it('log-only rooms (no base snapshot) fold the log into a snapshot on ingest', async () => {
    // Previously this asserted log-only rooms kept the "no snapshot"
    // shape, expecting the hydrate path to replay the log. That path no
    // longer replays over a present snapshot, so a log-only seed must
    // FOLD the log onto an empty sheet and store the result — otherwise
    // the room would read back empty. The mocked createSpreadsheetSave
    // returns 'SNAP'.
    const record: FakeStorageRecord = { map: new Map() };
    const state = makeState('x', record);
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/seed', {
        method: 'POST',
        body: JSON.stringify({
          log: ['cmd'],
          updatedAt: 500,
        }),
      }),
    );
    expect(res.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SNAP');
    expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toBe(500);
    expect(record.map.get(logKey(0))).toBe('cmd');
    await drainWaitUntil(state);
  });

  it('truly empty rooms (no snapshot, no log) keep the "no snapshot" shape', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const state = makeState('x', record);
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/seed', {
        method: 'POST',
        body: JSON.stringify({ updatedAt: 500 }),
      }),
    );
    expect(res.status).toBe(201);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toBe(500);
    await drainWaitUntil(state);
  });

  it('returns 400 with the handler error message on a bad payload', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/seed', {
        method: 'POST',
        body: JSON.stringify({ log: 'not-an-array' }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('log must be a string[]');
    expect(record.map.size).toBe(0); // no partial writes
  });

  it('returns 400 when the body is not valid JSON', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/seed', {
        method: 'POST',
        body: '{not json',
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('seed body must be valid JSON');
  });

  it('skips the D1 mirror when ?name is absent', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const calls: D1Call[] = [];
    const env = makeEnvWithDb(calls);
    const state = makeState('x', record);
    const room = new RoomDO(state, env);
    const res = await room.fetch(
      new Request('https://do/_do/seed', {
        method: 'POST',
        body: JSON.stringify({ snapshot: 's', updatedAt: 1 }),
      }),
    );
    expect(res.status).toBe(201);
    await drainWaitUntil(state);
    expect(calls.length).toBe(0);
  });

  it('defaults updatedAt to Date.now() when omitted', async () => {
    // Covers the inline `() => Date.now()` injected into parseSeedPayload;
    // every other test supplies an explicit updatedAt.
    const record: FakeStorageRecord = { map: new Map() };
    const state = makeState('x', record);
    const room = new RoomDO(state, makeEnv());
    const before = Date.now();
    const res = await room.fetch(
      new Request('https://do/_do/seed', {
        method: 'POST',
        body: JSON.stringify({ snapshot: 's' }),
      }),
    );
    const after = Date.now();
    expect(res.status).toBe(201);
    const stored = record.map.get(STORAGE_KEYS.metaUpdatedAt) as number;
    expect(stored).toBeGreaterThanOrEqual(before);
    expect(stored).toBeLessThanOrEqual(after);
    await drainWaitUntil(state);
  });
});

/**
 * Design "fold" — storage-growth bounds + the latent double-apply fix.
 * These exercise the ring-buffer log trim, the ecell LRU cap, the
 * housekeeping alarm (TTL expiry + chat trim + re-arm), and the inline
 * WS connection/frame caps. The end-to-end double-apply regression (real
 * SocialCalc, non-idempotent command) lives in `room.test.ts` because the
 * Node suite mocks SocialCalc.
 */
describe('RoomDO — fold: log ring buffer', () => {
  it('trims log:<seq - LOG_RING> as it appends past the ring window', async () => {
    // LOG_RING is 1024. Pre-seed the seq counters so the next append is
    // seq 1024 — that write must delete log:0000…0000 (seq 0).
    const record: FakeStorageRecord = { map: new Map() };
    // Seed exactly 1024 existing log+audit entries would be slow; instead
    // pre-populate the boundary entry plus enough counter state via two
    // sentinel keys so #ensureSeqs derives the right next-seq. We do it by
    // setting the lowest and a marker at seq 1023, then asserting on the
    // appended seq. Simpler: set log:0 and log:1023, drive seq via a full
    // count. We instead directly seed 1024 entries cheaply.
    for (let i = 0; i < 1024; i++) record.map.set(logKey(i), `c${i}`);
    for (let i = 0; i < 1024; i++) record.map.set(auditKey(i), `c${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: 'newcmd' }),
    );
    // Appended at seq 1024: both live tails evict their oldest entry.
    expect(record.map.get(logKey(1024))).toBe('newcmd');
    expect(record.map.has(logKey(0))).toBe(false);
    expect(record.map.has(auditKey(0))).toBe(false);
    expect(record.map.get(auditKey(1024))).toBe('newcmd');
  });

  it('does NOT trim before the ring window fills', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: 'first' }),
    );
    // seq 0 < LOG_RING → no delete. log:0 stays.
    expect(record.map.get(logKey(0))).toBe('first');
  });

  it('drops the cached spreadsheet when the storage transaction rolls back', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const state = makeState('x', record);
    Object.assign(state.storage, {
      async transaction() {
        throw new Error('storage transaction failed');
      },
    });
    const room = new RoomDO(state, makeEnv());

    await expect(
      room.fetch(
        new Request('https://do/_do/commands', {
          method: 'POST',
          body: 'set A1 value n 1',
        }),
      ),
    ).rejects.toThrow('storage transaction failed');

    // The command already mutated the in-memory sheet; a rolled-back write
    // must not leave that mutation visible to the next request.
    expect(record.map.has(logKey(0))).toBe(false);
    const cells = await room.fetch(new Request('https://do/_do/cells'));
    expect(cells.status).toBe(200);
  });
});

describe('RoomDO — fold: ecell LRU cap', () => {
  it('evicts the least-recently-written user once the cap is exceeded', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    // Write ECELL_CAP (256) distinct users, then one more — the first
    // (oldest) must be evicted.
    for (let i = 0; i < 256; i++) await room.putEcell(`u${i}`, `A${i}`);
    expect(record.map.has(ecellKey('u0'))).toBe(true);
    await room.putEcell('u256', 'Z1');
    expect(record.map.has(ecellKey('u0'))).toBe(false); // evicted
    expect(record.map.has(ecellKey('u256'))).toBe(true);
    // The set stays at the cap.
    const ecells = Array.from(record.map.keys()).filter((k) =>
      k.startsWith(STORAGE_KEYS.ecellPrefix),
    );
    expect(ecells.length).toBe(256);
  });

  it('re-writing an existing user refreshes recency without growing the set', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    for (let i = 0; i < 256; i++) await room.putEcell(`u${i}`, `A${i}`);
    // Touch u0 — it becomes most-recent, so the next overflow evicts u1.
    await room.putEcell('u0', 'A0-updated');
    await room.putEcell('u256', 'Z1');
    expect(record.map.get(ecellKey('u0'))).toBe('A0-updated'); // survived
    expect(record.map.has(ecellKey('u1'))).toBe(false); // evicted instead
  });

  it('seeds the LRU order from storage on first write (survives isolate restart)', async () => {
    // Pre-seed 256 ecells directly in storage (as a warm DO would have on
    // disk after a restart), then write one more via a fresh RoomDO whose
    // in-memory order starts null. The seed branch must read the existing
    // keys so the cap is honoured immediately.
    const record: FakeStorageRecord = { map: new Map() };
    for (let i = 0; i < 256; i++) record.map.set(ecellKey(`u${i}`), `A${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.putEcell('newcomer', 'Z9');
    // One of the pre-seeded users was evicted; total ecell keys == cap.
    const ecells = Array.from(record.map.keys()).filter((k) =>
      k.startsWith(STORAGE_KEYS.ecellPrefix),
    );
    expect(ecells.length).toBe(256);
    expect(record.map.has(ecellKey('newcomer'))).toBe(true);
  });

  it('routes WS my.ecell writes through the capped path', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs({ sent: [] }, { user: 'alice', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'my.ecell', room: 'r', user: 'alice', ecell: 'A1' }),
    );
    expect(record.map.get(ecellKey('alice'))).toBe('A1');
  });
});

describe('RoomDO — housekeeping queue', () => {
  const post = (room: RoomDO, path: string, body?: string) =>
    room.fetch(new Request(`https://do${path}`, { method: 'POST', body: body ?? null }));

  /** A room of a single-process server, plus what it sent and any abort. */
  function setup(
    id: string,
    record: FakeStorageRecord,
    answer: () => Response | Promise<Response> = () => new Response(null, { status: 204 }),
  ) {
    const sent: string[] = [];
    const ROOM = makeRoomNamespace(async (request, name) => {
      sent.push(`${name} ${new URL(request.url).pathname} ${await request.text()}`.trim());
      return answer();
    });
    const named = (name: string) => ({ roomName: name, toString: () => name });
    Object.assign(ROOM, { idFromName: named, idFromString: named });
    const env: Env = { ROOM, ETHERCALC_SINGLE_PROCESS: '1', ETHERCALC_EXPIRE: '60' };
    const abort = vi.fn();
    const sync = vi.fn(async () => {});
    const state = makePitrState(id, record, { abort });
    Object.assign(state.storage, { sync });
    return { env, state, sent, abort, sync, room: new RoomDO(state, env) };
  }

  const stale = (): FakeStorageRecord => ({
    map: new Map<string, unknown>([
      [STORAGE_KEYS.snapshot, 'SAVE'],
      [STORAGE_KEYS.metaUpdatedAt, 1],
    ]),
  });

  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  beforeEach(() => resetLiveRooms());

  it('asks the queue once instead of setting an alarm, and answers when it is queued', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const queued = Promise.withResolvers<Response>();
    const t = setup('x', record, () => queued.promise);
    let answered = false;
    const write = post(t.room, '/_do/commands', 'c1').finally(() => (answered = true));
    // Neither the lock nor a broadcast is held up by the queue.
    await t.room.appendChat('hi');
    await vi.waitFor(() => expect(record.map.has(logKey(0))).toBe(true));
    await tick();
    expect(answered).toBe(false);
    queued.resolve(new Response(null, { status: 204 }));
    expect((await write).status).toBe(202);
    expect(t.sent).toEqual(['housekeeping queue /_do/housekeeping-queue x']);
    expect(t.state.__waitUntilPromises).toHaveLength(1);
    expect(record.alarm).toBeNull();
  });

  it('asks again on the next write when the queue could not be reached', async () => {
    const t = setup('x', { map: new Map() }, () => Promise.reject(new Error('down')));
    expect((await post(t.room, '/_do/commands', 'c1')).status).toBe(202);
    expect((await post(t.room, '/_do/commands', 'c2')).status).toBe(202);
    expect(t.sent).toHaveLength(2);
  });

  it('expires a room woken for its visit, uncounted, and unloads it', async () => {
    const record = stale();
    markPrivate(record);
    lendRoom('x');
    const t = setup('x', record);
    expect((await t.room.fetch(new Request('https://do/_do/housekeep'))).status).toBe(501);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(true);
    await post(t.room, '/_do/housekeep');
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(t.sent).toEqual([]);
    expect(t.sync).toHaveBeenCalledOnce();
    expect(t.abort).not.toHaveBeenCalled();
    await tick();
    expect(t.abort).toHaveBeenCalledExactlyOnceWith('Housekeeping done');
    expect(isRoomOnLoan('x')).toBe(false);
    expect(liveRoomCount()).toBe(0);
  });

  it('has asked for its next visit before it unloads', async () => {
    const record = stale();
    record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now());
    lendRoom('x');
    const t = setup('x', record, async () => {
      await tick();
      expect(t.sync).not.toHaveBeenCalled();
      return new Response(null, { status: 204 });
    });
    await post(t.room, '/_do/housekeep');
    await tick();
    expect(t.sent).toEqual(['housekeeping queue /_do/housekeeping-queue x']);
    expect(t.abort).toHaveBeenCalledOnce();
  });

  it.each<[string, boolean, (t: ReturnType<typeof setup>) => unknown]>([
    ['was awake before the visit', false, () => lendRoom('x', Infinity)],
    ['was handed other work', true, (t) => admitRoom(t.env, 'x')],
    ['holds a socket', true, (t) => Object.assign(t.state, { getWebSockets: () => [{}] })],
    [
      'stayed after an earlier visit',
      true,
      async (t) => {
        admitRoom(t.env, 'x');
        await post(t.room, '/_do/housekeep');
        await tick();
        lendRoom('x', Infinity);
      },
    ],
  ])('expires but does not unload a room that %s', async (_label, lent, use) => {
    const record = stale();
    if (lent) lendRoom('x');
    const t = setup('x', record);
    await use(t);
    expect((await post(t.room, '/_do/housekeep')).status).toBe(204);
    await tick();
    expect(record.map.size).toBe(0);
    expect(t.abort).not.toHaveBeenCalled();
    expect(isRoomOnLoan('x')).toBe(false);
    expect(liveRoomCount()).toBe(1);
  });

  it("runs the queue, not a room's housekeeping, in the queue's object", async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const t = setup('housekeeping queue', record);
    const path = '/_do/housekeeping-queue';
    expect((await t.room.fetch(new Request(`https://do${path}`))).status).toBe(501);
    expect((await post(t.room, path, 'a')).status).toBe(204);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(record.alarm!);
    try {
      await t.room.alarm();
    } finally {
      clock.mockRestore();
    }
    expect(t.sent).toEqual(['a /_do/housekeep']);
    expect(record.map.size).toBe(0);
  });
});

describe('RoomDO — fold: housekeeping alarm', () => {
  it('arms the alarm on the first write and dedupes subsequent arms', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const before = Date.now();
    await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: 'c1' }),
    );
    const firstArm = record.alarm as number;
    expect(typeof firstArm).toBe('number');
    // Armed roughly one hour out (ALARM_INTERVAL_MS = 60*60*1000). Asserting
    // the magnitude pins the interval arithmetic — a 1000× error (e.g.
    // 60*60/1000 = 3.6 ms, or 60/60*1000 = 1000 ms) would land the alarm in
    // the immediate past/near-future and fail this bound.
    expect(firstArm).toBeGreaterThan(before + 30 * 60 * 1000);
    expect(firstArm).toBeLessThan(before + 90 * 60 * 1000);
    // A second write must NOT re-arm (cached #alarmArmed short-circuits).
    record.alarm = 999; // sentinel — if re-armed it'd be overwritten
    await room.fetch(
      new Request('https://do/_do/commands', { method: 'POST', body: 'c2' }),
    );
    expect(record.alarm).toBe(999);
  });

  it('recovers an already-armed alarm from storage across a restart (getAlarm != null)', async () => {
    // Fresh RoomDO (#alarmArmed false) but storage already has an alarm
    // pending — the arm path must observe it via getAlarm() and NOT push a
    // new time.
    const record: FakeStorageRecord = { map: new Map(), alarm: 12345 };
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.putEcell('alice', 'A1'); // triggers #armAlarm
    expect(record.alarm).toBe(12345); // unchanged — recovered, not re-set
  });

  it('alarm() trims chat to the most recent CHAT_KEEP entries and re-arms', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: 1 };
    // Non-chat keys present so that a mis-scoped list({}) (no prefix) would
    // mis-count and either delete the snapshot or under-trim chat —
    // pinning the `{prefix: chatPrefix}` filter.
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    record.map.set(ecellKey('alice'), 'A1');
    // 600 chat entries → trim down to the last 500.
    for (let i = 0; i < 600; i++) record.map.set(chatKey(i), `m${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    record.alarm = null; // simulate the alarm having fired (disarmed)
    await room.alarm();
    const chatKeys = Array.from(record.map.keys()).filter((k) =>
      k.startsWith(STORAGE_KEYS.chatPrefix),
    );
    expect(chatKeys.length).toBe(500);
    expect(record.map.has(chatKey(0))).toBe(false); // oldest dropped
    expect(record.map.has(chatKey(599))).toBe(true); // newest kept
    // Non-chat keys untouched by the chat-scoped trim.
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
    expect(record.map.get(ecellKey('alice'))).toBe('A1');
    // Re-armed for the next cycle.
    expect(typeof record.alarm).toBe('number');
  });

  it('alarm() leaves chat untouched at EXACTLY CHAT_KEEP (boundary)', async () => {
    // Exactly 500 entries → next seq 500, nothing lies below the keep
    // window, no trim. Pins the boundary of the early return.
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    for (let i = 0; i < 500; i++) record.map.set(chatKey(i), `m${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.alarm();
    const chatKeys = Array.from(record.map.keys()).filter((k) =>
      k.startsWith(STORAGE_KEYS.chatPrefix),
    );
    expect(chatKeys.length).toBe(500); // untouched
  });

  it('alarm() trims exactly one when CHAT_KEEP + 1 entries exist (boundary)', async () => {
    // 501 entries → trims the single oldest, leaving 500. Pins the
    // `nextSeq - CHAT_KEEP` window arithmetic and the `<=` boundary.
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    for (let i = 0; i < 501; i++) record.map.set(chatKey(i), `m${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.alarm();
    const chatKeys = Array.from(record.map.keys()).filter((k) =>
      k.startsWith(STORAGE_KEYS.chatPrefix),
    );
    expect(chatKeys.length).toBe(500);
    expect(record.map.has(chatKey(0))).toBe(false); // exactly the oldest gone
    expect(record.map.has(chatKey(1))).toBe(true);
  });

  it('alarm() wipes a stale room when ETHERCALC_EXPIRE is set and TTL exceeded', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    record.map.set(chatKey(0), 'm0');
    // updated_at far in the past → stale relative to a 60s TTL.
    record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now() - 120_000);
    const env: Env = {
      ROOM: {} as DurableObjectNamespace,
      ETHERCALC_EXPIRE: '60', // seconds
    };
    const room = new RoomDO(makeState('x', record), env);
    await room.alarm();
    // Whole room wiped — no snapshot, no chat — and NOT re-armed.
    expect(record.map.size).toBe(0);
    expect(record.alarm).toBeNull();
  });

  it('alarm() TTL expiry does NOT cascade to the formdata sibling', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now() - 120_000);
    const roomIds: string[] = [];
    const env: Env = {
      ROOM: makeRoomNamespace(() => new Response('OK', { status: 201 }), roomIds),
      ETHERCALC_EXPIRE: '60',
    };
    const room = new RoomDO(makeState('x', record), env);
    await room.fetch(new Request('https://do/_do/exists?name=form'));
    await room.alarm();
    expect(record.map.size).toBe(0);
    expect(roomIds).toEqual([]);
  });

  it('alarm() keeps a fresh room when ETHERCALC_EXPIRE is set but TTL not exceeded', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now()); // just touched
    const env: Env = {
      ROOM: {} as DurableObjectNamespace,
      ETHERCALC_EXPIRE: '3600',
    };
    const room = new RoomDO(makeState('x', record), env);
    await room.alarm();
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE'); // survived
    expect(typeof record.alarm).toBe('number'); // re-armed
  });

  it('alarm() treats a non-positive / non-numeric ETHERCALC_EXPIRE as no TTL', async () => {
    // parseExpireMs returns null for '0' (non-positive) and 'abc'
    // (non-finite) → no TTL expiry, room preserved.
    for (const bad of ['0', 'abc']) {
      const record: FakeStorageRecord = { map: new Map(), alarm: null };
      record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
      record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now() - 1_000_000);
      const env: Env = {
        ROOM: {} as DurableObjectNamespace,
        ETHERCALC_EXPIRE: bad,
      };
      const room = new RoomDO(makeState('x', record), env);
      await room.alarm();
      expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
    }
  });

  it('alarm() starts the TTL of an occupied room whose meta:updated_at is missing', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    const env: Env = {
      ROOM: {} as DurableObjectNamespace,
      ETHERCALC_EXPIRE: '60',
    };
    const room = new RoomDO(makeState('x', record), env);
    await room.appendChat('m0');
    await room.putEcell('u', 'A1');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      record.alarm = null;
      await room.alarm();
      expect(record.map.get(chatKey(0))).toBe('m0');
      expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toBe(now);
      expect(typeof record.alarm).toBe('number');
      clock.mockReturnValue(now + 59_999);
      await room.alarm();
      expect(record.map.get(chatKey(0))).toBe('m0');
      expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toBe(now);
      clock.mockReturnValue(now + 60_000);
      record.alarm = null;
      await room.alarm();
    } finally {
      clock.mockRestore();
    }
    expect(record.map.size).toBe(0);
    expect(record.alarm).toBeNull();
  });

  it('alarm() leaves an empty room empty when a TTL is configured', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    const env: Env = {
      ROOM: {} as DurableObjectNamespace,
      ETHERCALC_EXPIRE: '60',
    };
    await new RoomDO(makeState('x', record), env).alarm();
    expect(record.map.size).toBe(0);
    expect(record.alarm).toBeNull();
  });

  it('alarm() does not re-arm when idle: no sockets, no TTL, nothing trimmed', async () => {
    // Idle-empty room: no live WS, ETHERCALC_EXPIRE unset, chat/audit under
    // caps → gate must leave the alarm disarmed so the DO stays dormant.
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    for (let i = 0; i < 10; i++) record.map.set(chatKey(i), `m${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.alarm();
    expect(record.alarm).toBeNull();
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
  });

  it('alarm() re-arms when a WebSocket is still connected', async () => {
    // No TTL, nothing to trim — only the live socket keeps the cadence.
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    const peer = makeFakeWs({ sent: [] });
    const { state } = makeWsAwareState('x', record, [peer]);
    const room = new RoomDO(state, makeEnv());
    await room.alarm();
    expect(typeof record.alarm).toBe('number');
  });

  it('alarm() re-arms when a TTL is configured (and still deletes stale rooms)', async () => {
    // Fresh room + TTL configured → re-arm so expiry can fire later.
    {
      const record: FakeStorageRecord = { map: new Map(), alarm: null };
      record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
      record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now());
      const env: Env = {
        ROOM: {} as DurableObjectNamespace,
        ETHERCALC_EXPIRE: '3600',
      };
      const room = new RoomDO(makeState('x', record), env);
      await room.alarm();
      expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
      expect(typeof record.alarm).toBe('number');
    }
    // Stale room + TTL exceeded → wipe and do NOT re-arm (room is gone).
    {
      const record: FakeStorageRecord = { map: new Map(), alarm: null };
      record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
      record.map.set(STORAGE_KEYS.metaUpdatedAt, Date.now() - 120_000);
      const env: Env = {
        ROOM: {} as DurableObjectNamespace,
        ETHERCALC_EXPIRE: '60',
      };
      const room = new RoomDO(makeState('x', record), env);
      await room.alarm();
      expect(record.map.size).toBe(0);
      expect(record.alarm).toBeNull();
    }
  });

  it('alarm() re-arms when the trim actually removed rows', async () => {
    // No sockets, no TTL — only the fact that we dropped chat keys keeps
    // the hourly cadence (tails may still exceed caps next hour).
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    for (let i = 0; i < 600; i++) record.map.set(chatKey(i), `m${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.alarm();
    const chatKeys = Array.from(record.map.keys()).filter((k) =>
      k.startsWith(STORAGE_KEYS.chatPrefix),
    );
    expect(chatKeys.length).toBe(500);
    expect(typeof record.alarm).toBe('number');
  });
  it('alarm() TTL expiry preserves a private tombstone', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    record.map.set(STORAGE_KEYS.metaUpdatedAt, 1);
    const env: Env = {
      ROOM: {} as DurableObjectNamespace,
      ETHERCALC_EXPIRE: '60',
    };
    const room = new RoomDO(makeState('x', record), env);
    await room.alarm();
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
    expect(record.map.get(STORAGE_KEYS.metaGroup)).toBe('group-private');
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.alarm).toBeNull();
  });
});

describe('RoomDO — fold: seq counters survive a trim + isolate restart', () => {
  // Regression for the seq-collision bug: the log ring-trim and chat trim
  // delete entries from the FRONT, leaving a non-contiguous key window. A
  // count-based next-seq (`map.size`) would then land INSIDE that window on
  // the first write after a cold restart (#next*Seq === null), silently
  // overwriting a live entry and defeating the ring bound. Next-seq must be
  // derived from the MAX existing key index + 1.

  it('appendChat derives next-seq from the max key index, not the count', async () => {
    // Window left by a prior trim: chat:2..5 remain (0,1 trimmed). COUNT is
    // 4, but the next seq must be 6 (max 5 + 1) — writing chat:4 would
    // clobber a live entry. Fresh RoomDO so #nextChatSeq === null.
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    for (let i = 2; i <= 5; i++) record.map.set(chatKey(i), `old${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    const seq = await room.appendChat('NEW');
    expect(seq).toBe(6); // max(5)+1, NOT count(4)
    expect(record.map.get(chatKey(6))).toBe('NEW');
    expect(record.map.get(chatKey(4))).toBe('old4'); // live entry untouched
  });

  it('appendChat starts at seq 0 on an empty room (max=-1 → 0)', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const seq = await room.appendChat('first');
    expect(seq).toBe(0);
    expect(record.map.get(chatKey(0))).toBe('first');
  });

  it('appendChat evicts the oldest row as soon as the live tail fills', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    for (let i = 0; i < CHAT_HISTORY_KEEP; i++) {
      record.map.set(chatKey(i), `old${i}`);
    }
    const room = new RoomDO(makeState('x', record), makeEnv());
    const seq = await room.appendChat('NEW');
    expect(seq).toBe(CHAT_HISTORY_KEEP);
    expect(record.map.has(chatKey(0))).toBe(false);
    expect(record.map.get(chatKey(CHAT_HISTORY_KEEP))).toBe('NEW');
  });

  it('POST /_do/commands over a non-contiguous log window resumes from the max index', async () => {
    // Simulate the post-restart state of a long-lived room whose log was
    // ring-trimmed: only log:2000..2002 remain. The next command must land
    // at log:2003 (max 2002 + 1), NOT log:3 (count 3) which would corrupt
    // the live window. Exercises the log path through #ensureSeqs → #nextSeq.
    const record: FakeStorageRecord = { map: new Map() };
    for (let i = 2000; i <= 2002; i++) {
      record.map.set(logKey(i), `set A1 value n ${i}`);
    }
    const room = new RoomDO(makeState('x', record), makeEnv());
    await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'set A2 value n 42',
      }),
    );
    expect(record.map.get(logKey(2003))).toBe('set A2 value n 42');
    expect(record.map.get(logKey(2000))).toBe('set A1 value n 2000'); // untouched
  });
});

describe('RoomDO — retained history is not read to find or drop keys', () => {
  function trackListSizes(state: DurableObjectState): number[] {
    const sizes: number[] = [];
    const list = state.storage.list.bind(state.storage) as (
      opts?: unknown,
    ) => Promise<Map<string, unknown>>;
    Object.assign(state.storage, {
      async list(opts?: unknown) {
        const rows = await list(opts);
        sizes.push(rows.size);
        return rows;
      },
    });
    return sizes;
  }

  async function roomWithFullHistory(): Promise<FakeStorageRecord> {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    const seeded = new RoomDO(makeState('x', record), makeEnv());
    await seeded.fetch(
      new Request('https://do/_do/snapshot', {
        method: 'PUT',
        body: 'socialcalc:version:1.5\nsheet:c:1:r:1:tvf:1\ncell:A1:t:hi',
      }),
    );
    for (let i = 0; i < 1024; i++) {
      record.map.set(logKey(i), `set A1 text t ${i}`);
      record.map.set(auditKey(i), `set A1 text t ${i}`);
    }
    for (let i = 0; i < CHAT_HISTORY_KEEP; i++) record.map.set(chatKey(i), `m${i}`);
    record.alarm = null;
    return record;
  }

  it('the first command after a cold start reads one row per sequence prefix', async () => {
    const record = await roomWithFullHistory();
    const state = makeState('x', record);
    const sizes = trackListSizes(state);
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/commands', {
        method: 'POST',
        body: 'set A1 text t x',
      }),
    );
    expect(res.status).toBe(202);
    expect(record.map.get(logKey(1024))).toBe('set A1 text t x');
    expect(record.map.get(auditKey(1024))).toBe('set A1 text t x');
    expect(Math.max(...sizes)).toBe(1);
  });

  it('the first chat message after a cold start reads one row per sequence prefix', async () => {
    const record = await roomWithFullHistory();
    const state = makeState('x', record);
    const sizes = trackListSizes(state);
    const room = new RoomDO(state, makeEnv());
    expect(await room.appendChat('NEW')).toBe(CHAT_HISTORY_KEEP);
    expect(Math.max(...sizes)).toBe(1);
  });

  it('a snapshot PUT over full history lists one row at a time and removes every old key', async () => {
    const record = await roomWithFullHistory();
    for (let i = 0; i < 200; i++) record.map.set(snapshotChunkKey(i), 'chunk');
    // One log row beyond a gap, plus keys that look like sequence rows but
    // are not: a non-digit suffix twice, and a prefix outside the four.
    record.map.set(logKey(5000), 'set A1 text t 5000');
    record.map.set('log:0000000000000x01', 'x');
    record.map.set('log:x000000000000001', 'x');
    record.map.set('meta:multi-reservation:0000000000000001', {});
    record.map.set('meta:multi-reservation:0000000000000002', {});
    for (let i = 0; i < 200; i++) record.map.set(ecellKey(`u${i}`), 'A1');
    const state = makeState('x', record);
    const sizes = trackListSizes(state);
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/snapshot', { method: 'PUT', body: 'new' }),
    );
    expect(res.status).toBe(201);
    expect(Array.from(record.map.keys()).sort()).toEqual([
      STORAGE_KEYS.metaUpdatedAt,
      STORAGE_KEYS.snapshot,
    ]);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('new');
    // Single-row lists: 15 for audit, 10 for chat, 1 for the first cursor
    // (the rest are stepped over), 15 for the contiguous log, 7 for the
    // chunks, and 1 each for the five planted rows, the previous timestamp
    // and the previous snapshot. Then the empty list that ends the walk and
    // the final list, which holds nothing but the 200 cursors.
    expect(sizes).toEqual([...Array<number>(55).fill(1), 0, 200]);
  });

  it('a snapshot PUT over a sparse tail shrinks the delete batch back after a miss', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    for (let i = 0; i < 4; i++) record.map.set(auditKey(i * 1000), 'x');
    for (let i = 0; i < 300; i++) record.map.set(logKey(i), 'x');
    const state = makeState('x', record);
    const remove = vi.spyOn(state.storage, 'delete');
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/snapshot', { method: 'PUT', body: 'new' }),
    );
    expect(res.status).toBe(201);
    expect(record.map.size).toBe(2);
    expect(remove.mock.calls.map(([keys]) => keys.length)).toEqual([
      1, 2, 1, 2, 1, 2, 4, 8, 16, 32, 64, 128, 128,
    ]);
  });

  it('a snapshot PUT terminates when a cursor is listed under a name it is not stored under', async () => {
    const record = await roomWithFullHistory();
    // In workerd a key holding a lone surrogate is kept verbatim but comes
    // back from list() with U+FFFD in its place: deleting that name removes
    // nothing, and it sorts past the U+E000 neighbour planted below.
    const unnamed = ecellKey('bob\ud800');
    record.map.set(unnamed, 'A1');
    record.map.set(ecellKey('bob\ue000'), 'B2');
    const state = makeState('x', record);
    const list = state.storage.list.bind(state.storage) as (
      opts?: unknown,
    ) => Promise<Map<string, unknown>>;
    const sizes: number[] = [];
    Object.assign(state.storage, {
      async list(opts?: unknown) {
        if (sizes.length > 100) throw new Error('list() makes no progress');
        const rows = await list(opts);
        sizes.push(rows.size);
        return new Map(Array.from(rows, ([key, value]) => [key.replace('\ud800', '\ufffd'), value]));
      },
    });
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/snapshot', { method: 'PUT', body: 'new' }),
    );
    expect(res.status).toBe(201);
    expect(Array.from(record.map.keys()).sort()).toEqual([
      unnamed,
      STORAGE_KEYS.metaUpdatedAt,
      STORAGE_KEYS.snapshot,
    ]);
    expect(Math.max(...sizes)).toBe(2);
  });

  it('alarm() on full tails reads only the newest row of each', async () => {
    const record = await roomWithFullHistory();
    const state = makeState('x', record);
    const sizes = trackListSizes(state);
    const room = new RoomDO(state, makeEnv());
    await room.alarm();
    expect(record.map.has(chatKey(0))).toBe(true);
    expect(record.map.has(auditKey(0))).toBe(true);
    expect(sizes).toEqual([1, 1]);
    expect(record.alarm).toBeNull();
  });

  it('alarm() reads the overflow of a tail in batches, not the rows it keeps', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    for (let i = 0; i < CHAT_HISTORY_KEEP + 300; i++) record.map.set(chatKey(i), `m${i}`);
    const state = makeState('x', record);
    const sizes = trackListSizes(state);
    const room = new RoomDO(state, makeEnv());
    await room.alarm();
    const chatKeys = Array.from(record.map.keys()).filter((k) =>
      k.startsWith(STORAGE_KEYS.chatPrefix),
    );
    expect(chatKeys.length).toBe(CHAT_HISTORY_KEEP);
    expect(record.map.has(chatKey(299))).toBe(false);
    expect(record.map.has(chatKey(300))).toBe(true);
    expect(Math.max(...sizes)).toBe(128);
    expect(sizes.reduce((total, size) => total + size, 0)).toBe(301);
  });
});

describe('RoomDO — fold: inline WS caps', () => {
  it('rejects a WS upgrade with 503 once the connection cap is reached', async () => {
    const peers = Array.from({ length: 128 }, () =>
      makeFakeWs({ sent: [] }),
    );
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, peers);
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/ws', {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('Too many connections');
  });

  it('does not count view-only sockets against a handshake that can write', async () => {
    const token = await computeAuth('test-key', 'r');
    const sockets = (length: number, attachment: Record<string, unknown>): WebSocket[] =>
      Array.from({ length }, () =>
        makeFakeWs({ sent: [] }, { user: 'u', room: 'r', ...attachment }),
      );
    const upgrade = (peers: WebSocket[], path: string): Promise<Response> =>
      new RoomDO(makeWsAwareState('x', { map: new Map() }, peers).state, {
        ...makeEnv(),
        ETHERCALC_KEY: 'test-key',
      }).fetch(new Request(`https://do/_do/${path}`, { headers: { Upgrade: 'websocket' } }));
    const editor = `ws?room=r&auth=${token}`;
    const viewers = sockets(128, { auth: '0', viewOnly: true });
    // A full room of viewers still turns away one more, native or legacy.
    expect((await upgrade(viewers, 'ws?room=r&auth=0')).status).toBe(503);
    expect((await upgrade(viewers, 'legacy-ws')).status).toBe(503);
    // The token holder passes the cap and reaches the workerd-only upgrade
    // (which throws outside workerd) while fewer than 128 editors are open.
    const editors = sockets(127, { auth: token });
    await expect(upgrade([...viewers, ...editors], editor)).rejects.toThrow();
    expect(
      (await upgrade([...viewers, ...editors, ...sockets(1, { auth: token })], editor)).status,
    ).toBe(503);
    // An attachment that cannot be read keeps its slot until the re-check
    // at the cap closes the socket.
    const unreadableLog: FakeWsLog = { sent: [] };
    const unreadable = {
      ...makeFakeWs(unreadableLog),
      deserializeAttachment() {
        throw new Error('attachment unavailable');
      },
    } as unknown as WebSocket;
    await expect(upgrade([...editors, unreadable], editor)).rejects.toThrow();
    expect(unreadableLog.closeReason).toBe('Session invalid');
  });

  it('does not count sockets that lost access to a private child against the cap', async () => {
    const logs = Array.from({ length: 128 }, (): FakeWsLog => ({ sent: [] }));
    const strangers = logs.map((log) =>
      makeFakeWs(log, { user: 'stranger', room: 'parent.2', auth: '' }),
    );
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
    };
    const { state } = makeWsAwareState('private-child-cap', record, strangers);
    const parentLookups: Request[] = [];
    const room = new RoomDO(
      state,
      makeEnvWithParentAccess((request) => {
        const isOwner = request.headers.get('X-EC-Uid') === 'uid-owner';
        return Response.json({ isPrivate: true, canRead: isOwner, canWrite: isOwner });
      }, parentLookups),
    );
    const ownerUpgrade = (): Promise<Response> =>
      room.fetch(
        new Request('https://do/_do/ws?name=parent.2', {
          headers: { Upgrade: 'websocket', 'X-EC-Uid': 'uid-owner' },
        }),
      );
    await expect(ownerUpgrade()).rejects.toThrow();
    expect(logs.every((log) => log.closeCode === 1008)).toBe(true);
    expect(logs.every((log) => log.closeReason === 'Session invalid')).toBe(true);
    // Two lookups for the owner (read gate + WS write check) plus one coalesced
    // anonymous lookup shared across all 128 stranger sockets.
    expect(parentLookups).toHaveLength(3);
    expect(
      parentLookups.filter((request) => request.headers.get('X-EC-Uid') === null),
    ).toHaveLength(1);
    // The closed sockets are still listed, but are not looked up again.
    await expect(ownerUpgrade()).rejects.toThrow();
    expect(parentLookups).toHaveLength(5);
    expect(
      parentLookups.filter((request) => request.headers.get('X-EC-Uid') === null),
    ).toHaveLength(1);
  });

  it('keeps the cap for authorized sockets, including one accepted during the re-check', async () => {
    const strangerLog: FakeWsLog = { sent: [] };
    const memberLogs = Array.from({ length: 128 }, (): FakeWsLog => ({ sent: [] }));
    const members = memberLogs.map((log) =>
      makeFakeWs(log, {
        user: 'owner', room: 'parent.2', auth: '',
        uid: 'uid-owner', sessionExp: FUTURE_SESSION_EXP,
      }),
    );
    const peers = [
      makeFakeWs(strangerLog, { user: 'stranger', room: 'parent.2', auth: '' }),
      ...members.slice(0, 127),
    ];
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.metaParent, 'parent']]),
    };
    const { state } = makeWsAwareState('private-child-cap-race', record, peers);
    const room = new RoomDO(
      state,
      makeEnvWithParentAccess((request) => {
        const isOwner = request.headers.get('X-EC-Uid') === 'uid-owner';
        if (!isOwner && peers.length === 128) peers.push(members[127]!);
        return Response.json({ isPrivate: true, canRead: isOwner, canWrite: isOwner });
      }),
    );
    const res = await room.fetch(
      new Request('https://do/_do/ws?name=parent.2', {
        headers: { Upgrade: 'websocket', 'X-EC-Uid': 'uid-owner' },
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('Too many connections');
    expect(strangerLog.closeReason).toBe('Session invalid');
    expect(memberLogs.every((log) => log.closed === undefined)).toBe(true);
  });

  it.each(['ws', 'legacy-ws'])(
    'holds the cap across concurrent /_do/%s upgrades that free slots together',
    async (path) => {
      const peers = Array.from({ length: 128 }, (_unused, index) =>
        makeFakeWs({ sent: [] }, {
          user: 'owner', room: 'r', auth: 'r',
          uid: 'uid-owner', sessionExp: FUTURE_SESSION_EXP - (index < 2 ? 1 : 0),
        }),
      );
      const record: FakeStorageRecord = { map: new Map() };
      markPrivate(record);
      const { state } = makeWsAwareState('cap-concurrent', record, peers);
      state.acceptWebSocket = (ws) => {
        peers.push(ws);
      };
      const room = new RoomDO(
        state,
        withSessionAuth(
          { ROOM: {} as DurableObjectNamespace },
          new Set([sessionFor('uid-owner', FUTURE_SESSION_EXP - 1)]),
        ),
      );
      vi.stubGlobal(
        'WebSocketPair',
        class {
          readonly 0 = makeFakeWs({ sent: [] });
          readonly 1 = makeFakeWs({ sent: [] });
        },
      );
      try {
        // Node throws on the 101 response itself, so count accepted sockets.
        await Promise.allSettled(
          Array.from({ length: 5 }, () =>
            room.fetch(
              new Request(`https://do/_do/${path}`, {
                headers: { Upgrade: 'websocket', 'X-EC-Uid': 'uid-owner' },
              }),
            ),
          ),
        );
      } finally {
        vi.unstubAllGlobals();
      }
      // The two signed-out sockets freed two slots: exactly two upgrades fit.
      expect(peers).toHaveLength(130);
    },
  );

  it('still 426s a non-upgrade request before the connection-cap check', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(new Request('https://do/_do/ws'));
    expect(res.status).toBe(426);
  });

  it('passes the connection-cap check under the limit (reaches the workerd-only upgrade)', async () => {
    // Below MAX_CONN with a valid Upgrade header → the cap check's FALSE
    // branch executes and control reaches `upgradeWebSocket`, which is
    // workerd-only (needs `WebSocketPair`). In Node that throws — we only
    // assert the throw to prove the cap check was passed (covering the
    // `< MAX_CONN` branch); the real 101 path is exercised in the
    // workers-pool tests.
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []); // 0 peers < cap
    const room = new RoomDO(state, makeEnv());
    await expect(
      room.fetch(
        new Request('https://do/_do/ws', {
          headers: { Upgrade: 'websocket' },
        }),
      ),
    ).rejects.toThrow();
  });

  it('builds sandstorm upgrade options when enforcement is on', async () => {
    // Same workerd-throw contract as above; the point is the sandstorm
    // branch of the wsOpts spread executes with enforcement enabled.
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, {
      ROOM: {} as DurableObjectNamespace,
      ETHERCALC_SANDSTORM: '1',
    });
    await expect(
      room.fetch(
        new Request('https://do/_do/ws', {
          headers: { Upgrade: 'websocket', 'X-Sandstorm-Permissions': 'modify' },
        }),
      ),
    ).rejects.toThrow();
  });

  it('threads the trusted uid header into the upgrade options', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    await expect(
      room.fetch(
        new Request('https://do/_do/ws', {
          headers: { Upgrade: 'websocket', 'X-EC-Uid': 'uid-writer' },
        }),
      ),
    ).rejects.toThrow();
  });

  it('closes a socket that sends a frame beyond the one-MiB cap', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });
    const huge = 'x'.repeat(1024 * 1024 + 1);
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'chat', room: 'r', user: 'alice', msg: huge }),
    );
    expect(record.map.has(chatKey(0))).toBe(false);
    expect(log.sent).toHaveLength(0);
    expect(log.closeCode).toBe(1009);
  });

  it('closes a socket whose command exceeds declared sheet limits', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'r' });
    // Earlier describes in this file share `mockExec` without clearing it.
    mockExec.mockClear();
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'alice',
        auth: 'r',
        cmdstr: 'set sheet lastrow 200001',
      }),
    );
    expect(log.closeCode).toBe(1008);
    expect(log.closeReason).toBe('Command exceeds sheet limits');
    expect(mockExec).not.toHaveBeenCalled();
    expect(record.map.size).toBe(0);
  });

  it('closes a socket that exceeds the hibernation-safe frame rate', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });
    for (let index = 0; index <= 300; index++) {
      await room.webSocketMessage(ws, '{}');
    }
    expect(log.closeCode).toBe(1008);
    expect(log.closeReason).toBe('Message rate exceeded');
  });

  it('registers no WebSocket auto-response, so heartbeats reach the frame limits', async () => {
    vi.stubGlobal('WebSocketRequestResponsePair', class {});
    try {
      const setWebSocketAutoResponse = vi.fn();
      const record: FakeStorageRecord = { map: new Map() };
      const { state } = makeWsAwareState('x', record, []);
      const room = new RoomDO(Object.assign(state, { setWebSocketAutoResponse }), makeEnv());
      expect(setWebSocketAutoResponse).not.toHaveBeenCalled();
      const log: FakeWsLog = { sent: [] };
      const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });
      for (let index = 0; index <= 300; index++) {
        await room.webSocketMessage(ws, '2::');
      }
      expect(log.sent).toHaveLength(0);
      expect(log.closeCode).toBe(1008);
      expect(log.closeReason).toBe('Message rate exceeded');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('charges each broadcast to the receiving socket inside its rolling window, encoding once per framing', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const record: FakeStorageRecord = { map: new Map() };
      const senderLog: FakeWsLog = { sent: [] };
      const sender = makeFakeWs(senderLog, { user: 'alice', room: 'r', auth: '' });
      const logs: FakeWsLog[] = Array.from({ length: 5 }, () => ({ sent: [] }));
      const peers = [
        makeFakeWs(logs[0]!, { user: 'n1', room: 'r', auth: '' }),
        makeFakeWs(logs[1]!, { user: 'n2', room: 'r', auth: '', outWindowStartedAt: start, outWindowChars: 7 }),
        makeFakeWs(logs[2]!, { user: 'l1', room: 'r', auth: '', legacy: true }),
        makeFakeWs(logs[3]!, { user: 'l2', room: 'r', auth: '', legacy: true }),
        makeFakeWs(logs[4]!),
      ];
      const { state } = makeWsAwareState('x', record, [sender, ...peers]);
      const room = new RoomDO(state, makeEnv());
      const ask = JSON.stringify({ type: 'ask.ecell', room: 'r', user: 'alice' });
      const stringify = vi.spyOn(JSON, 'stringify');
      try {
        await room.webSocketMessage(sender, ask);
        expect(stringify).toHaveBeenCalledTimes(2);
      } finally {
        stringify.mockRestore();
      }

      const native = JSON.stringify({ type: 'ask.ecell', room: 'r', user: 'alice' });
      expect(senderLog.sent).toEqual([]);
      expect(senderLog.serializedAttachment).not.toHaveProperty('outWindowChars');
      expect(logs[0]!.sent).toEqual([native]);
      expect(logs[1]!.sent).toEqual([native]);
      expect(logs[2]!.sent).toEqual(logs[3]!.sent);
      expect(logs[2]!.sent[0]!.startsWith('5:::')).toBe(true);
      expect(logs[4]!.sent).toEqual([native]);
      expect(logs[0]!.serializedAttachment).toEqual({
        user: 'n1', room: 'r', auth: '', outWindowStartedAt: start, outWindowChars: native.length,
        unconfirmedBytes: new TextEncoder().encode(native).byteLength,
      });
      expect(logs[1]!.serializedAttachment).toMatchObject({
        outWindowStartedAt: start,
        outWindowChars: 7 + native.length,
      });
      expect(logs[2]!.serializedAttachment).toMatchObject({
        legacy: true,
        outWindowStartedAt: start,
        outWindowChars: logs[2]!.sent[0]!.length,
      });
      expect(logs[4]!.serializedAttachment).toEqual({
        user: '', room: '', auth: '', outWindowStartedAt: start, outWindowChars: native.length,
        unconfirmedBytes: new TextEncoder().encode(native).byteLength,
      });
      expect(logs.some((log) => log.closed)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('closes a socket whose outbound window is spent, resets after 60 s, and gates ask.log bursts', async () => {
    const budget = 2 * 1024 * 1024;
    const frame = JSON.stringify({ type: 'ask.ecell', room: 'r', user: 'alice' });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const record: FakeStorageRecord = { map: new Map() };
      const bigSnap = 'x'.repeat(budget + 100);
      const senderLog: FakeWsLog = { sent: [] };
      const sender = makeFakeWs(senderLog, { user: 'alice', room: 'r', auth: '' });
      const nearLog: FakeWsLog = { sent: [] };
      const lastLog: FakeWsLog = { sent: [] };
      const freshLog: FakeWsLog = { sent: [] };
      const { state, peers } = makeWsAwareState('x', record, [
        sender,
        makeFakeWs(nearLog, { user: 'near', room: 'r', auth: '', outWindowStartedAt: start, outWindowChars: budget - frame.length - 1 }),
        makeFakeWs(lastLog, { user: 'last', room: 'r', auth: '', outWindowStartedAt: start, outWindowChars: budget - frame.length }),
        makeFakeWs(freshLog, { user: 'fresh', room: 'r', auth: '' }),
      ]);
      const room = new RoomDO(state, makeEnv());
      const ask = JSON.stringify({ type: 'ask.ecell', room: 'r', user: 'alice' });

      await room.webSocketMessage(sender, ask);
      expect(nearLog.sent).toEqual([frame]);
      expect(nearLog.closed).toBeUndefined();
      expect(lastLog.sent).toEqual([frame]);
      expect(lastLog.serializedAttachment).toMatchObject({ outWindowChars: budget });
      expect(lastLog.closeCode).toBe(1008);
      expect(lastLog.closeReason).toBe('Broadcast budget exceeded');

      delete lastLog.closed;
      await room.webSocketMessage(sender, ask);
      await room.fetch(
        new Request('https://do/_do/commands?name=r', { method: 'POST', body: 'set A1 value n 1' }),
      );
      expect(lastLog.sent).toEqual([frame]);
      expect(lastLog.closed).toBeUndefined();
      expect(nearLog.sent).toHaveLength(2);
      expect(nearLog.closeReason).toBe('Broadcast budget exceeded');
      expect(freshLog.sent).toHaveLength(3);
      expect(freshLog.closed).toBeUndefined();

      // Direct large snapshot reply (#sendTo allowInitialBurst): first >2 MiB
      // ask.log on a fresh window accounts the entire bootstrap frame;
      // a second ask.log within 60 s closes 1008 before sending.
      record.map.set(STORAGE_KEYS.snapshot, bigSnap);
      const readerLog: FakeWsLog = { sent: [] };
      const reader = makeFakeWs(readerLog, { user: 'reader', room: 'r', auth: '' });
      const askLog = JSON.stringify({ type: 'ask.log', room: 'r', user: 'reader' });
      await room.webSocketMessage(reader, askLog);
      expect(readerLog.sent).toHaveLength(1);
      expect(readerLog.closed).toBeUndefined();
      expect(readerLog.serializedAttachment).toMatchObject({
        outWindowStartedAt: start,
        outWindowChars: 0,
        initialSnapshotBytes: new TextEncoder().encode(readerLog.sent[0]).length,
      });
      await room.webSocketMessage(reader, askLog);
      expect(readerLog.sent).toHaveLength(1);
      expect(readerLog.closeCode).toBe(1008);
      expect(readerLog.closeReason).toBe('Broadcast budget exceeded');

      const otherLog: FakeWsLog = { sent: [] };
      const other = makeFakeWs(otherLog, { user: 'reader', room: 'r', auth: '' });
      await room.webSocketMessage(other, askLog);
      clock.mockReturnValue(start + 61_000);
      await room.webSocketMessage(other, askLog);
      expect(otherLog.sent).toHaveLength(1);
      expect(otherLog.closeCode).toBe(1008);
      clock.mockReturnValue(start);

      // A socket whose window is full gets nothing until the 60 s are over.
      // After that a socket still open begins a new window; the ones the
      // room closed above remain closed.
      const spent = { user: 'spent', room: 'r', auth: '', outWindowStartedAt: start, outWindowChars: budget };
      const spentLog: FakeWsLog = { sent: [] };
      peers.push(makeFakeWs(spentLog, spent));
      await room.webSocketMessage(sender, ask);
      expect(spentLog.sent).toEqual([]);
      expect(spentLog.closeReason).toBe('Broadcast budget exceeded');
      const peerLog: FakeWsLog = { sent: [] };
      const askerLog: FakeWsLog = { sent: [] };
      peers.push(makeFakeWs(peerLog, spent));
      clock.mockReturnValue(start + 60_000);
      await room.webSocketMessage(sender, ask);
      expect(peerLog.sent).toEqual([frame]);
      expect(peerLog.closed).toBeUndefined();
      expect(lastLog.sent).toEqual([frame]);
      await room.webSocketMessage(makeFakeWs(askerLog, spent), askLog);
      expect(askerLog.sent).toHaveLength(1);
      expect(askerLog.closed).toBeUndefined();
      await room.webSocketMessage(reader, askLog);
      expect(readerLog.sent).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['missing window start', { outWindowStartedAt: undefined, outWindowChars: 999 }],
    ['NaN window start', { outWindowStartedAt: Number.NaN, outWindowChars: 999 }],
    ['future window start', { outWindowStartedAt: 9_999_999_999_999, outWindowChars: 999 }],
    ['non-numeric chars', { outWindowChars: 'lots' }],
    ['NaN chars', { outWindowChars: Number.NaN }],
    ['infinite chars', { outWindowChars: Number.POSITIVE_INFINITY }],
    ['negative chars', { outWindowChars: -1 }],
  ])('treats %s as an unspent outbound window', async (_label, extra) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const record: FakeStorageRecord = { map: new Map() };
      const sender = makeFakeWs({ sent: [] }, { user: 'alice', room: 'r', auth: '' });
      const log: FakeWsLog = { sent: [] };
      const peer = makeFakeWs(log, { user: 'bob', room: 'r', auth: '', outWindowStartedAt: now, ...extra });
      const { state } = makeWsAwareState('x', record, [sender, peer]);
      const room = new RoomDO(state, makeEnv());

      await room.webSocketMessage(sender, JSON.stringify({ type: 'ask.ecell', room: 'r', user: 'alice' }));

      expect(log.sent).toHaveLength(1);
      expect(log.serializedAttachment).toMatchObject({ outWindowStartedAt: now, outWindowChars: log.sent[0]!.length });
      expect(log.closed).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('does not queue a broadcast it cannot charge to the attachment', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const sender = makeFakeWs({ sent: [] }, { user: 'alice', room: 'r', auth: '' });
    const log: FakeWsLog = { sent: [] };
    const base = makeFakeWs(log, { user: 'bob', room: 'r', auth: '' });
    const unchargeable = {
      ...base,
      serializeAttachment() {
        throw new Error('attachment too large');
      },
    } as unknown as WebSocket;
    const nextLog: FakeWsLog = { sent: [] };
    const next = makeFakeWs(nextLog, { user: 'carol', room: 'r', auth: '' });
    const { state } = makeWsAwareState('x', record, [sender, unchargeable, next]);
    const room = new RoomDO(state, makeEnv());

    await room.webSocketMessage(sender, JSON.stringify({ type: 'ask.ecell', room: 'r', user: 'alice' }));

    expect(log.sent).toHaveLength(0);
    expect(log.closeCode).toBe(1011);
    expect(log.closeReason).toBe('Attachment state unavailable');
    expect(nextLog.sent).toHaveLength(1);
  });

  it('restores the aggregate room-rate window after hibernation', async () => {
    const now = Date.now();
    const peers = Array.from({ length: 5 }, (_, index) =>
      makeFakeWs(
        { sent: [] },
        {
          user: `user-${index}`,
          room: 'r',
          auth: 'h',
          rateWindowStartedAt: now,
          rateMessageCount: 300,
        },
      ),
    );
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, peers);
    const room = new RoomDO(state, makeEnv());
    const finalLog: FakeWsLog = { sent: [] };
    const finalSocket = makeFakeWs(finalLog, {
      user: 'final',
      room: 'r',
      auth: 'h',
    });

    await room.webSocketMessage(finalSocket, '{}');

    expect(finalLog.closeCode).toBe(1008);
    expect(finalLog.closeReason).toBe('Room message rate exceeded');
  });

  it('folds a rehydrated sender into the room window when it is not yet listed', async () => {
    // getWebSockets() can miss the socket delivering this very frame right
    // after an isolate restart; its own attachment still carries the window,
    // and dropping it would hand an attacker a free room-budget reset.
    // Four listed peers hold 1200 of the 1500 room budget; the sender's own
    // 300 is what pushes the room (not just the socket) over.
    const now = Date.now();
    const peers = Array.from({ length: 4 }, (_unused, index) =>
      makeFakeWs(
        { sent: [] },
        {
          user: `user-${index}`,
          room: 'r',
          auth: 'h',
          rateWindowStartedAt: now,
          rateMessageCount: 300,
        },
      ),
    );
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, peers);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, {
      user: 'alice',
      room: 'r',
      auth: 'h',
      rateWindowStartedAt: now,
      rateMessageCount: 300,
    });

    await room.webSocketMessage(ws, '{}');

    expect(log.closeCode).toBe(1008);
    // Room-wide, not the per-socket cap: without the fold the room counter
    // would sit at 1201 and the reason would be 'Message rate exceeded'.
    expect(log.closeReason).toBe('Room message rate exceeded');
  });

  it('starts a fresh room window once the previous one has elapsed', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const record: FakeStorageRecord = { map: new Map() };
      const { state } = makeWsAwareState('x', record, []);
      const room = new RoomDO(state, makeEnv());
      const log: FakeWsLog = { sent: [] };
      const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });
      for (let index = 0; index < 20; index++) {
        await room.webSocketMessage(ws, '{}');
      }
      // One tick past the 10s hibernation-safe window.
      clock.mockReturnValue(start + 10_001);
      await room.webSocketMessage(ws, '{}');
      expect(log.closed).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('ignores frames that arrive on a socket the room already closed', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const floodLog: FakeWsLog = { sent: [] };
    const open = makeFakeWs(floodLog, { user: 'mallory', room: 'r', auth: 'h' });
    let readyState = 1;
    const flooder = {
      ...open,
      get readyState() {
        return readyState;
      },
      close(code?: number, reason?: string) {
        readyState = 2;
        open.close(code, reason);
      },
    } as unknown as WebSocket;
    for (let index = 0; index < 1500; index++) {
      await room.webSocketMessage(flooder, 'x');
    }
    expect(floodLog.closeReason).toBe('Message rate exceeded');
    expect(floodLog.serializedAttachment).toMatchObject({ rateMessageCount: 301 });

    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'chat', room: 'r', user: 'alice', msg: 'hi' }),
    );
    expect(log.closed).toBeUndefined();
    expect(record.map.get(chatKey(0))).toBe('hi');
  });

  it('keeps a closed socket closed after hibernation reports it open again', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const record: FakeStorageRecord = { map: new Map() };
      const log: FakeWsLog = { sent: [] };
      const ws = Object.assign(
        makeFakeWs(log, { user: 'mallory', room: 'r', auth: 'h', uid: 'uid-m', sessionExp: start + 30_000 }),
        { readyState: 1 },
      );
      const close = vi.spyOn(ws, 'close');
      const editor = makeFakeWs({ sent: [] }, { user: 'alice', room: 'r', auth: 'h' });
      const { state } = makeWsAwareState('x', record, [ws, editor]);
      const room = new RoomDO(state, makeEnv());
      for (let index = 0; index < 301; index++) {
        await room.webSocketMessage(ws, 'x');
      }
      expect(log.closeReason).toBe('Message rate exceeded');
      expect(log.serializedAttachment).toMatchObject({ uid: 'uid-m', rateMessageCount: 301, closed: true });

      // The object is rebuilt and the rate window has rolled over: the socket's
      // frames are still not dispatched or answered, and it gets no broadcast.
      clock.mockReturnValue(start + 20_000);
      const woken = new RoomDO(state, makeEnv());
      const ask = JSON.stringify({ type: 'ask.ecell', room: 'r', user: 'alice' });
      await woken.webSocketMessage(ws, JSON.stringify({ type: 'chat', room: 'r', user: 'mallory', msg: 'hi' }));
      await woken.webSocketMessage(ws, JSON.stringify({ type: 'ask.ecells', room: 'r' }));
      await woken.webSocketMessage(editor, ask);
      expect(record.map.has(chatKey(0))).toBe(false);
      expect(log.serializedAttachment).toMatchObject({ rateMessageCount: 301 });
      expect(log.sent).toEqual([]);

      // Once its session has run out, the per-peer check of a fan-out would
      // close it again; the socket must see only the one Close.
      clock.mockReturnValue(start + 40_000);
      await woken.webSocketMessage(editor, ask);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('marks a socket closed even when its attachment cannot grow', async () => {
    const { state } = makeWsAwareState('x', { map: new Map() }, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const attachment = { user: 'u'.repeat(20), room: 'r'.repeat(20), auth: 'a'.repeat(20) };
    const base = makeFakeWs(log, attachment);
    const full = {
      ...base,
      serializeAttachment(value: unknown) {
        if (JSON.stringify(value).length > JSON.stringify(attachment).length) {
          throw new Error('attachment too large');
        }
        base.serializeAttachment(value);
      },
    } as unknown as WebSocket;

    await room.webSocketMessage(full, 'x');

    expect(log.closeCode).toBe(1011);
    expect(log.serializedAttachment).toEqual({ user: '', room: '', auth: '', closed: true });
  });

  it('ignores frames on a closing socket that has no closed mark', async () => {
    const { state } = makeWsAwareState('x', { map: new Map() }, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = Object.assign(makeFakeWs(log, { user: 'u', room: 'r', auth: 'h' }), { readyState: 2 });

    await room.webSocketMessage(ws, JSON.stringify({ type: 'ask.ecells', room: 'r' }));

    expect(log).toEqual({ sent: [] });
  });

  it.each([
    ['ask.log', false],
    ['ask.recalc', false],
    ['ask.log', true],
    ['ask.recalc', true],
  ] as const)('builds no %s reply past the close for frames a single verdict releases (legacy: %s)', async (type, legacy) => {
    const record: FakeStorageRecord = {
      map: new Map([
        [STORAGE_KEYS.metaParent, 'book'],
        [STORAGE_KEYS.snapshot, 'x'.repeat(2 * 1024 * 1024)],
      ]),
    };
    const { state } = makeWsAwareState('x', record, []);
    const reads = vi.spyOn(state.storage, 'get');
    let release = (): void => {};
    const verdict = new Promise<void>((resolve) => {
      release = resolve;
    });
    const room = new RoomDO(
      state,
      makeEnvWithParentAccess(async () => {
        await verdict;
        return Response.json({ isPrivate: false, canRead: true, canWrite: true });
      }),
    );
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'v', room: 'book.1', auth: '0', legacy });
    const ask = { type, room: 'book.1', user: 'v' };
    const frame = legacy ? `5:::${JSON.stringify({ name: 'data', args: [ask] })}` : JSON.stringify(ask);

    const pending = Array.from({ length: 20 }, () => room.webSocketMessage(ws, frame));
    release();
    await Promise.all(pending);

    expect(log.sent).toHaveLength(1);
    expect(log.closeReason).toBe('Broadcast budget exceeded');
    expect(reads.mock.calls.filter(([key]) => String(key) === STORAGE_KEYS.snapshot)).toHaveLength(2);
  });

  it('applies a pending edit but builds no pending reply after the room closed the socket', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const lists = vi.spyOn(state.storage, 'list');
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });

    const pending = ['ask.ecells', 'execute'].map((type) =>
      room.webSocketMessage(
        ws,
        JSON.stringify({ type, room: 'r', user: 'alice', auth: 'h', cmdstr: 'set A1 value n 1' }),
      ),
    );
    await room.webSocketMessage(ws, 'x'.repeat(MAX_WS_FRAME_CHARS + 1));
    expect(log.closeCode).toBe(1009);
    await Promise.all(pending);

    expect(lists).not.toHaveBeenCalledWith({ prefix: STORAGE_KEYS.ecellPrefix });
    expect(record.map.get(logKey(0))).toBe('set A1 value n 1');
  });

  it('still answers a pending request when the peer has closed its own side', async () => {
    const { state } = makeWsAwareState('x', { map: new Map() }, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = Object.assign(makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' }), { readyState: 1 });

    const pending = room.webSocketMessage(ws, JSON.stringify({ type: 'ask.recalc', room: 'r' }));
    Object.assign(ws, { readyState: 2 });
    await pending;

    expect(log.sent).toHaveLength(1);
  });

  it('answers the next request after one reply has failed', async () => {
    const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.snapshotMeta, 'corrupt']]) };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });

    const failed = room.webSocketMessage(ws, JSON.stringify({ type: 'ask.recalc', room: 'r' }));
    const next = room.webSocketMessage(ws, JSON.stringify({ type: 'ask.ecells', room: 'r' }));

    await expect(failed).rejects.toThrow('invalid snapshot chunk metadata');
    await next;
    expect(log.sent).toHaveLength(1);
  });

  it('charges view-only sockets to a room window of their own', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, { ...makeEnv(), ETHERCALC_KEY: 'test-key' });
    const viewerLogs = Array.from({ length: 5 }, (): FakeWsLog => ({ sent: [] }));
    for (const [index, viewerLog] of viewerLogs.entries()) {
      const viewer = makeFakeWs(viewerLog, {
        user: `viewer-${index}`,
        room: 'r',
        auth: '0',
        viewOnly: true,
      });
      for (let frame = 0; frame < 300; frame++) {
        await room.webSocketMessage(viewer, 'x');
      }
    }
    expect(viewerLogs.map((viewerLog) => viewerLog.closed)).toEqual(Array(5).fill(undefined));

    const token = await computeAuth('test-key', 'r');
    const editorLog: FakeWsLog = { sent: [] };
    const editor = makeFakeWs(editorLog, { user: 'alice', room: 'r', auth: token });
    await room.webSocketMessage(
      editor,
      JSON.stringify({ type: 'chat', room: 'r', user: 'alice', auth: token, msg: 'hi' }),
    );
    expect(editorLog.closed).toBeUndefined();
    expect(record.map.get(chatKey(0))).toBe('hi');

    const lateLog: FakeWsLog = { sent: [] };
    const late = makeFakeWs(lateLog, { user: 'late', room: 'r', auth: '0', viewOnly: true });
    await room.webSocketMessage(late, JSON.stringify({ type: 'ask.log', room: 'r', user: 'late' }));
    expect(lateLog.sent).toHaveLength(0);
    expect(lateLog.closeCode).toBe(1008);
    expect(lateLog.closeReason).toBe('Room message rate exceeded');
  });

  it.each([
    ['view-only peers do not fill the writer window', true],
    ['writer peers do not fill the view-only window', false],
  ])('restores each capability class separately after hibernation: %s', async (_label, peersViewOnly) => {
    const now = Date.now();
    const klass = (viewOnly: boolean) => (viewOnly ? { viewOnly: true } : {});
    const peers = Array.from({ length: 5 }, (_unused, index) =>
      makeFakeWs(
        { sent: [] },
        {
          user: `p${index}`,
          room: 'r',
          auth: 'h',
          rateWindowStartedAt: now,
          rateMessageCount: 300,
          ...klass(peersViewOnly),
        },
      ),
    );
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, peers);
    const room = new RoomDO(state, makeEnv());

    const otherLog: FakeWsLog = { sent: [] };
    const other = makeFakeWs(otherLog, { user: 'o', room: 'r', auth: 'h', ...klass(!peersViewOnly) });
    await room.webSocketMessage(other, '{}');
    expect(otherLog.closed).toBeUndefined();

    const sameLog: FakeWsLog = { sent: [] };
    const same = makeFakeWs(sameLog, { user: 's', room: 'r', auth: 'h', ...klass(peersViewOnly) });
    await room.webSocketMessage(same, '{}');
    expect(sameLog.closeReason).toBe('Room message rate exceeded');
  });

  it('marks a handshake without write capability as view-only', async () => {
    const originalPair = (globalThis as unknown as Record<string, unknown>)['WebSocketPair'];
    const attachments: unknown[] = [];
    class FakeWebSocketPair {
      readonly 0 = {} as WebSocket;
      readonly 1 = {
        serializeAttachment(value: unknown) {
          attachments.push(value);
        },
      } as unknown as WebSocket;
    }
    (globalThis as unknown as Record<string, unknown>)['WebSocketPair'] = FakeWebSocketPair;
    try {
      const keyed: Env = { ...makeEnv(), ETHERCALC_KEY: 'test-key' };
      const grain: Env = { ...makeEnv(), ETHERCALC_SANDSTORM: '1' };
      const token = await computeAuth('test-key', 'r');
      const cases: Array<{
        env: Env;
        auth: string;
        headers?: Record<string, string>;
        isPrivate?: boolean;
        expected: Record<string, unknown>;
      }> = [
        { env: makeEnv(), auth: '', expected: {} },
        { env: makeEnv(), auth: '0', expected: { viewOnly: true } },
        { env: keyed, auth: token, expected: {} },
        { env: keyed, auth: 'f'.repeat(64), expected: { viewOnly: true } },
        {
          env: grain,
          auth: '',
          headers: { 'X-Sandstorm-Permissions': 'modify' },
          expected: { sandstormModify: true },
        },
        {
          env: grain,
          auth: '',
          headers: { 'X-Sandstorm-Permissions': 'view' },
          expected: { sandstormModify: false, viewOnly: true },
        },
        {
          env: makeEnv(),
          auth: '',
          headers: { 'X-EC-Uid': 'uid-owner' },
          isPrivate: true,
          expected: { uid: 'uid-owner' },
        },
        {
          env: makeEnv(),
          auth: '',
          headers: { 'X-EC-Uid': 'uid-reader' },
          isPrivate: true,
          expected: { uid: 'uid-reader', viewOnly: true },
        },
      ];
      for (const { env, auth, headers, isPrivate, expected } of cases) {
        const record: FakeStorageRecord = { map: new Map() };
        if (isPrivate) markPrivate(record);
        const { state, accepted } = makeWsAwareState('x', record);
        const room = new RoomDO(state, env);
        await room
          .fetch(
            new Request(`https://do/_do/ws?user=u&auth=${auth}&room=r`, {
              headers: { Upgrade: 'websocket', ...headers },
            }),
          )
          .catch(() => undefined);
        expect(accepted).toHaveLength(1);
        expect(attachments.at(-1)).toEqual({ user: 'u', room: 'r', auth, ...expected });
      }
    } finally {
      if (originalPair === undefined) {
        delete (globalThis as unknown as Record<string, unknown>)['WebSocketPair'];
      } else {
        (globalThis as unknown as Record<string, unknown>)['WebSocketPair'] = originalPair;
      }
    }
  });

  it('rejects a legacy-ws upgrade with 426 without Upgrade header', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(new Request('https://do/_do/legacy-ws'));
    expect(res.status).toBe(426);
  });

  it('rejects a legacy-ws upgrade with 503 once the connection cap is reached', async () => {
    const peers = Array.from({ length: 128 }, () => makeFakeWs({ sent: [] }));
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, peers);
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/legacy-ws', {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(res.status).toBe(503);
  });

  it('legacy-ws does not count a socket whose session expired against the cap', async () => {
    const expiredLog: FakeWsLog = { sent: [] };
    const peers = [
      makeFakeWs(expiredLog, {
        user: '', room: '', auth: '', legacy: true,
        uid: 'uid-reader', sessionExp: Date.now() - 1,
      }),
      ...Array.from({ length: 127 }, () => makeFakeWs({ sent: [] })),
    ];
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, peers);
    const room = new RoomDO(state, makeEnv());
    await expect(
      room.fetch(
        new Request('https://do/_do/legacy-ws', {
          headers: { Upgrade: 'websocket' },
        }),
      ),
    ).rejects.toThrow();
    expect(expiredLog.closeReason).toBe('Session expired');
  });

  it('legacy session-host execute falls back to the handshake auth token', async () => {
    const fetches: Array<{ url: string; body: string; uid: string | null }> = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
              fetches.push({
                url: typeof input === 'string' ? input : String(input),
                body: typeof init?.body === 'string' ? init.body : '',
                uid: new Headers(init?.headers).get('X-EC-Uid'),
              });
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
      ETHERCALC_KEY: 'legacy-secret',
    };
    const room = new RoomDO(makeState('x', { map: new Map() }), withSessionAuth(env));
    const ws = makeFakeWs(
      { sent: [] },
      {
        user: '',
        room: '',
        auth: await computeAuth('legacy-secret', 'sheet1'),
        legacy: true,
        uid: 'verified-user',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    // No `auth` on the frame — the handshake token is the only credential.
    const payload = {
      type: 'execute',
      room: 'sheet1',
      user: 'u',
      cmdstr: 'set A1 text t hi',
    };
    await room.webSocketMessage(
      ws,
      `5:::${JSON.stringify({ name: 'data', args: [payload] })}`,
    );
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.body).toBe('set A1 text t hi');
    expect(fetches[0]!.uid).toBe('verified-user');
    // The HMAC signs the encoded name that keys the target DO: the token
    // of "Q3 budget" signs "Q3%20budget" and must not open the distinct
    // room whose literal name is "Q3%20budget" (DO key "Q3%2520budget").
    const q3Auth = await computeAuth('legacy-secret', 'Q3%20budget');
    const q3Ws = makeFakeWs({ sent: [] }, { user: '', room: '', auth: '', legacy: true });
    await room.webSocketMessage(
      q3Ws,
      `5:::${JSON.stringify({ name: 'data', args: [{ ...payload, room: 'Q3%20budget', auth: q3Auth }] })}`,
    );
    expect(fetches).toHaveLength(1);
    await room.webSocketMessage(
      q3Ws,
      `5:::${JSON.stringify({ name: 'data', args: [{ ...payload, room: 'Q3 budget', auth: q3Auth }] })}`,
    );
    expect(fetches).toHaveLength(2);
    expect(fetches[1]!.url).toContain('name=Q3%20budget');
    await room.webSocketMessage(
      q3Ws,
      `5:::${JSON.stringify({ name: 'data', args: [{ ...payload, room: 'bad\u0000name', auth: q3Auth }] })}`,
    );
    expect(fetches).toHaveLength(2);
  });

  it('binds a legacy session-host socket to the first room it names', async () => {
    const names: string[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: (id: DurableObjectId) => {
          names.push(id.toString());
          return { fetch: async () => new Response('', { status: 202 }) };
        },
      } as unknown as DurableObjectNamespace,
    };
    const frame = (room: string) => `5:::${JSON.stringify({
      name: 'data',
      args: [{ type: 'execute', room, user: 'u', cmdstr: 'set A1 value n 1' }],
    })}`;
    const host = () => new RoomDO(makeState('sio:sid', { map: new Map() }), env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
    // A burst interleaves: every frame is under way before the first binds.
    const awake = host();
    await Promise.all(['a', 'b', 'c', 'a'].map((room) => awake.webSocketMessage(ws, frame(room))));
    expect(names).toEqual(['a', 'a']);
    expect(log.serializedAttachment).toMatchObject({ legacy: true, rateMessageCount: 4 });
    // A reconstructed host still finds the binding on the socket.
    const woken = host();
    await woken.webSocketMessage(ws, frame('b'));
    await woken.webSocketMessage(ws, frame('a'));
    expect(names).toEqual(['a', 'a', 'a']);
    expect(log.closed).toBeUndefined();
    // The binding is per socket: a second one reaches a second room.
    await woken.webSocketMessage(
      makeFakeWs({ sent: [] }, { user: '', room: '', auth: '', legacy: true }),
      frame('b'),
    );
    expect(names).toEqual(['a', 'a', 'a', 'b']);
  });

  it('drops legacy writes when the grain role cannot modify', async () => {
    const fetches: string[] = [];
    const env: Env = {
      ROOM: makeRoomNamespace(async (input) => {
        fetches.push(String(input));
        return new Response('', { status: 202 });
      }),
      ETHERCALC_SANDSTORM: '1',
    };
    const room = new RoomDO(makeState('sid', { map: new Map() }), env);
    const ws = makeFakeWs({ sent: [] }, {
      user: '', room: '', auth: 'sheet1', legacy: true, sandstormModify: false,
    });
    await room.webSocketMessage(ws, `5:::${JSON.stringify({
      name: 'data', args: [{
        type: 'execute', room: 'sheet1', user: 'viewer', auth: 'sheet1', cmdstr: 'set A1 value n 1',
      }],
    })}`);
    expect(fetches).toHaveLength(0);
  });

  it('closes a legacy socket whose session has been revoked', async () => {
    const fetches: string[] = [];
    const token = await computeAuth('test-key', 'sheet1');
    const session = sessionFor('verified-user', FUTURE_SESSION_EXP);
    const env = withSessionAuth({
      ROOM: makeRoomNamespace(async (input) => {
        fetches.push(String(input));
        return new Response('', { status: 202 });
      }),
      ETHERCALC_KEY: 'test-key',
    }, new Set([session]));
    const room = new RoomDO(makeState('sid', { map: new Map() }), env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, {
      user: '', room: '', auth: token, legacy: true,
      uid: 'verified-user', sessionExp: FUTURE_SESSION_EXP, session,
    });
    await room.webSocketMessage(ws, `5:::${JSON.stringify({
      name: 'data', args: [{
        type: 'execute', room: 'sheet1', user: 'verified-user', auth: token,
        cmdstr: 'set A1 value n 1',
      }],
    })}`);
    expect(log.closeCode).toBe(1008);
    expect(fetches).toHaveLength(0);
  });

  it('closes a legacy session-host socket when its claimed identity differs from the session', async () => {
    const token = await computeAuth('test-key', 'sheet1');
    const session = sessionFor('verified-user', FUTURE_SESSION_EXP);
    for (const claimed of [
      { uid: 'other-user', sessionExp: FUTURE_SESSION_EXP },
      { uid: 'verified-user', sessionExp: FUTURE_SESSION_EXP - 1 },
    ]) {
      const fetches: string[] = [];
      const env = withSessionAuth({
        ROOM: makeRoomNamespace(async (input) => {
          fetches.push(String(input));
          return new Response('', { status: 202 });
        }),
        ETHERCALC_KEY: 'test-key',
      });
      const room = new RoomDO(makeState('sid', { map: new Map() }), env);
      const log: FakeWsLog = { sent: [] };
      const ws = makeFakeWs(log, {
        user: '', room: '', auth: token, legacy: true,
        ...claimed, session,
      });
      await room.webSocketMessage(ws, `5:::${JSON.stringify({
        name: 'data', args: [{
          type: 'execute', room: 'sheet1', user: 'verified-user', auth: token,
          cmdstr: 'set A1 value n 1',
        }],
      })}`);
      expect(log.closeCode, JSON.stringify(claimed)).toBe(1008);
      expect(log.closeReason).toBe('Session invalid');
      expect(fetches).toHaveLength(0);
    }
  });

  it('omits the user header when a legacy session-host socket has no user identity', async () => {
    const requests: RequestInit[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: () => ({
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            requests.push(init ?? {});
            return new Response('', { status: 202 });
          },
        }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
      ETHERCALC_KEY: 'test-key',
    };
    const room = new RoomDO(makeState('sid', { map: new Map() }), env);
    const token = await computeAuth('test-key', 'sheet1');
    const ws = makeFakeWs({ sent: [] }, {
      user: '', room: '', auth: token, legacy: true,
    });
    await room.webSocketMessage(ws, `5:::${JSON.stringify({
      name: 'data', args: [{
        type: 'execute', room: 'sheet1', user: '', auth: token,
        cmdstr: 'set A1 value n 1',
      }],
    })}`);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('POST');
    expect(new Headers(requests[0]?.headers).has('X-EC-Uid')).toBe(false);
  });

  it('charges a forwarded legacy execute frame to the room it edits', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const target = new RoomDO(makeState('sheet1', record), makeEnv());
    const env: Env = {
      ROOM: makeRoomNamespace((request) => target.fetch(request)),
    };
    const frame = `5:::${JSON.stringify({
      name: 'data',
      args: [{ type: 'execute', room: 'sheet1', user: 'u', cmdstr: 'set A1 value n 1' }],
    })}`;
    const closed: Array<string | undefined> = [];
    for (let host = 0; host < 6; host += 1) {
      const sessionHost = new RoomDO(makeState(`sio:${host}`, { map: new Map() }), env);
      const log: FakeWsLog = { sent: [] };
      const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
      for (let sent = 0; sent < 300; sent += 1) await sessionHost.webSocketMessage(ws, frame);
      closed.push(log.closeCode === undefined ? undefined : `${log.closeCode} ${log.closeReason}`);
    }
    expect(closed).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '1008 Room message rate exceeded',
    ]);
    expect(record.map.get(logKey(1499))).toBe('set A1 value n 1');
    expect(record.map.has(logKey(1500))).toBe(false);
  });

  it('counts a forwarded legacy execute frame in the window restored after hibernation', async () => {
    const now = Date.now();
    const peers = Array.from({ length: 5 }, (_unused, index) =>
      makeFakeWs(
        { sent: [] },
        {
          user: `user-${index}`,
          room: 'r',
          auth: 'h',
          rateWindowStartedAt: now,
          rateMessageCount: 300,
        },
      ),
    );
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, peers);
    const room = new RoomDO(state, makeEnv());

    const res = await room.fetch(
      new Request('https://do/_do/commands?name=r', {
        method: 'POST',
        body: 'set A1 value n 1',
        headers: { 'X-EC-Legacy-Frame': '1' },
      }),
    );

    expect(res.status).toBe(429);
    expect(await res.text()).toBe('Room message rate exceeded');
    expect(record.map.has(logKey(0))).toBe(false);
  });

  it('legacy room frames without a user field still dispatch', async () => {
    // `stopHuddle` carries no `user`, so the identity rebind is skipped —
    // the frame must still reach its handler.
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshot, 'huddle-save');
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, { ...makeEnv(), ETHERCALC_KEY: 'test-key' });
    const token = await computeAuth('test-key', 'r');
    const ws = makeFakeWs(
      { sent: [] },
      { user: 'alice', room: 'r', auth: token, legacy: true },
    );
    await room.webSocketMessage(
      ws,
      `5:::${JSON.stringify({ name: 'data', args: [{ type: 'stopHuddle', room: 'r' }] })}`,
    );
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
  });

  it('closes a socket whose attachment becomes unreadable before the reply', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    let reads = 0;
    const attachment = { user: 'alice', room: 'r', auth: 'h' };
    const ws = {
      send(data: string) {
        log.sent.push(data);
      },
      serializeAttachment() {},
      deserializeAttachment() {
        reads += 1;
        // First read feeds dispatch; the reply path re-reads and fails.
        if (reads > 1) throw new Error('attachment corrupt');
        return attachment;
      },
      close(code?: number, reason?: string) {
        log.closed = true;
        if (code !== undefined) log.closeCode = code;
        if (reason !== undefined) log.closeReason = reason;
      },
    } as unknown as WebSocket;

    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'ask.log', room: 'r', user: 'alice' }),
    );

    expect(log.sent).toEqual([]);
    expect(log.closeCode).toBe(1008);
    expect(log.closeReason).toBe('Session expired');
  });

  it('drops reply and fan-out safely when attachment becomes unreadable right before charging', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    let peerReads = 0;
    const peerLog: FakeWsLog = { sent: [] };
    const peer = {
      send(data: string) {
        peerLog.sent.push(data);
      },
      serializeAttachment() {},
      deserializeAttachment() {
        peerReads += 1;
        if (peerReads > 2) throw new Error('peer attachment unreadable');
        return { user: 'bob', room: 'r', auth: 'h' };
      },
      close(code?: number, reason?: string) {
        peerLog.closed = true;
        if (code !== undefined) peerLog.closeCode = code;
        if (reason !== undefined) peerLog.closeReason = reason;
      },
    } as unknown as WebSocket;

    let senderReads = 0;
    const senderLog: FakeWsLog = { sent: [] };
    const sender = {
      send(data: string) {
        senderLog.sent.push(data);
      },
      serializeAttachment() {},
      deserializeAttachment() {
        senderReads += 1;
        if (senderReads > 3) throw new Error('sender attachment unreadable');
        return { user: 'alice', room: 'r', auth: 'h' };
      },
      close(code?: number, reason?: string) {
        senderLog.closed = true;
        if (code !== undefined) senderLog.closeCode = code;
        if (reason !== undefined) senderLog.closeReason = reason;
      },
    } as unknown as WebSocket;

    const { state } = makeWsAwareState('x', record, [peer]);
    const room = new RoomDO(state, makeEnv());

    await room.webSocketMessage(
      sender,
      JSON.stringify({ type: 'ask.log', room: 'r', user: 'alice' }),
    );
    expect(senderLog.sent).toEqual([]);
    expect(senderLog.closed).toBeUndefined();

    senderReads = 0;
    await room.webSocketMessage(
      sender,
      JSON.stringify({ type: 'ask.ecell', room: 'r', user: 'alice' }),
    );
    expect(peerLog.sent).toEqual([]);
    expect(peerLog.closed).toBeUndefined();

    let nullReads = 0;
    const vanishLog: FakeWsLog = { sent: [] };
    const vanish = {
      send(data: string) {
        vanishLog.sent.push(data);
      },
      serializeAttachment() {},
      deserializeAttachment() {
        nullReads += 1;
        return nullReads > 2 ? null : { user: 'alice', room: 'r', auth: 'h' };
      },
      close() {},
    } as unknown as WebSocket;
    await room.webSocketMessage(
      vanish,
      JSON.stringify({ type: 'ask.log', room: 'r', user: 'alice' }),
    );
    expect(vanishLog.sent).toHaveLength(1);
  });

  it('legacy session-host execute requires the configured room HMAC', async () => {
    const fetches: Array<{ url: string; body: string }> = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
              const url =
                typeof input === 'string'
                  ? input
                  : input instanceof URL
                    ? input.href
                    : input.url;
              fetches.push({
                url,
                body: typeof init?.body === 'string' ? init.body : '',
              });
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
      ETHERCALC_KEY: 'legacy-secret',
    };
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), env);
    const log: FakeWsLog = { sent: [] };
    // Session-host shape: legacy:true, empty room (sid-keyed DO).
    const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
    const payload = {
      type: 'execute',
      room: 'sheet1',
      user: 'u',
      auth: 'invalid',
      cmdstr: 'set A1 text t hi',
    };
    const invalidFrame = `5:::${JSON.stringify({ name: 'data', args: [payload] })}`;
    await room.webSocketMessage(ws, invalidFrame);
    expect(fetches).toHaveLength(0);
    payload.auth = await computeAuth('legacy-secret', payload.room);
    const validFrame = `5:::${JSON.stringify({ name: 'data', args: [payload] })}`;
    await room.webSocketMessage(ws, validFrame);
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.url).toContain('/_do/commands');
    expect(fetches[0]!.url).toContain('name=sheet1');
    expect(fetches[0]!.body).toBe('set A1 text t hi');
  });

  it('legacy frame ignores heartbeat and non-event packets', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
    await room.webSocketMessage(ws, '2::');
    await room.webSocketMessage(ws, '1::');
    await room.webSocketMessage(ws, 'not-a-frame');
    expect(log.sent).toHaveLength(0);
  });

  it('legacy frame with room attachment dispatches chat via socket.io framing', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const senderLog: FakeWsLog = { sent: [] };
    const peerLog: FakeWsLog = { sent: [] };
    const attachment = {
      user: 'alice',
      room: 'r',
      auth: 'h',
      legacy: true as const,
    };
    const sender = makeFakeWs(senderLog, attachment);
    const peer = makeFakeWs(peerLog, attachment);
    const { state } = makeWsAwareState('x', record, [sender, peer]);
    const room = new RoomDO(state, makeEnv());
    const payload = {
      type: 'chat',
      room: 'r',
      user: 'forged-user',
      msg: 'hello-legacy',
    };
    const frame = `5:::${JSON.stringify({ name: 'data', args: [payload] })}`;
    await room.webSocketMessage(sender, frame);
    expect(record.map.get(chatKey(0))).toBe('hello-legacy');
    // Broadcast excludes sender; peer receives a socket.io event frame.
    expect(peerLog.sent.length).toBe(1);
    expect(peerLog.sent[0]!).toMatch(/^5:::/);
    expect(peerLog.sent[0]!).toContain('hello-legacy');
    expect(peerLog.sent[0]!).toContain('"user":"alice"');
    expect(peerLog.sent[0]!).not.toContain('forged-user');
    expect(senderLog.sent).toHaveLength(0);
  });

  it('legacy room-scoped frames cannot broadcast under another room label', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const attachment = {
      user: 'alice',
      room: 'r',
      auth: 'r',
      legacy: true as const,
    };
    const sender = makeFakeWs({ sent: [] }, attachment);
    const peer = makeFakeWs(peerLog, attachment);
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, [sender, peer]);
    const room = new RoomDO(state, makeEnv());
    const payload = {
      type: 'chat',
      room: 'other',
      user: 'alice',
      msg: 'blocked',
    };
    await room.webSocketMessage(
      sender,
      `5:::${JSON.stringify({ name: 'data', args: [payload] })}`,
    );
    expect(record.map.has(chatKey(0))).toBe(false);
    expect(peerLog.sent).toHaveLength(0);
  });

  it('lets a legacy recalc request use its referenced room label', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.snapshot, 'SAVE']]),
    };
    const { state } = makeWsAwareState('legacy-recalc', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, {
      user: 'alice', room: 'r', auth: 'r', legacy: true,
    });
    await room.webSocketMessage(
      ws,
      `5:::${JSON.stringify({
        name: 'data', args: [{ type: 'ask.recalc', room: 'other' }],
      })}`,
    );
    expect(log.sent).toHaveLength(1);
    expect(log.sent[0]).toContain('"type":"recalc"');
    expect(log.sent[0]).toContain('"room":"other"');
    expect(log.sent[0]).toContain('"snapshot":"SAVE"');
  });

  it('legacy room-scoped execute uses per-message auth on the wire frame', async () => {
    // Covers the `'auth' in parsed` true branch of #handleLegacyFrame's
    // room-scoped path (chat frames have no auth field).
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshot, 'socialcalc:1.0\n');
    const log: FakeWsLog = { sent: [] };
    const attachment = {
      user: 'alice',
      room: 'r',
      auth: 'h',
      legacy: true as const,
    };
    const ws = makeFakeWs(log, attachment);
    const { state } = makeWsAwareState('x', record, [ws]);
    const room = new RoomDO(state, makeEnv());
    const payload = {
      type: 'execute',
      room: 'r',
      user: 'alice',
      auth: 'token',
      cmdstr: 'set A1 text t via-legacy',
    };
    await room.webSocketMessage(
      ws,
      `5:::${JSON.stringify({ name: 'data', args: [payload] })}`,
    );
    // With KEY unset, verifyAuth accepts any non-'0' auth → command lands.
    expect(record.map.get(logKey(0))).toBe('set A1 text t via-legacy');
  });

  it('legacy disconnect packet closes the socket', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    let closed: { code: number | undefined; reason: string | undefined } | null = null;
    const log: FakeWsLog = { sent: [] };
    const ws = {
      ...makeFakeWs(log, { user: '', room: '', auth: '', legacy: true }),
      close(code?: number, reason?: string) {
        closed = { code, reason };
      },
    } as unknown as WebSocket;
    await room.webSocketMessage(ws, '0::');
    expect(closed).toEqual({ code: 1000, reason: 'client disconnected' });
  });

  it('legacy event with malformed payload is dropped', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
    // Type 5 event but body is not a valid data event → socketIoEventToNative null.
    await room.webSocketMessage(ws, '5:::{"name":"other","args":[]}');
    expect(log.sent).toHaveLength(0);
  });

  it('legacy session host drops non-execute client messages', async () => {
    const fetches: string[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            fetch: async (input: RequestInfo | URL) => {
              fetches.push(String(input));
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
    const chat = {
      type: 'chat',
      room: 'sheet1',
      user: 'u',
      msg: 'nope',
    };
    await room.webSocketMessage(
      ws,
      `5:::${JSON.stringify({ name: 'data', args: [chat] })}`,
    );
    expect(fetches).toHaveLength(0);
  });

  it.each([
    ['non-numeric window start', { rateWindowStartedAt: 'soon', rateMessageCount: 300 }],
    ['NaN window start', { rateWindowStartedAt: Number.NaN, rateMessageCount: 300 }],
    ['future window start', { rateWindowStartedAt: Date.now() + 60_000, rateMessageCount: 300 }],
    ['stale window start', { rateWindowStartedAt: Date.now() - 60_000, rateMessageCount: 300 }],
    ['non-numeric count', { rateWindowStartedAt: Date.now(), rateMessageCount: '300' }],
    ['NaN count', { rateWindowStartedAt: Date.now(), rateMessageCount: Number.NaN }],
    ['negative count', { rateWindowStartedAt: Date.now(), rateMessageCount: -300 }],
  ])(
    'ignores peer rate state that is not a live window: %s',
    async (_label, rate) => {
      // Five peers would restore the whole 1500-message room budget if their
      // attachments counted. Malformed or out-of-window state must be
      // discarded instead of trusted — otherwise a crafted attachment could
      // either forge a lockout or (inverted) hand out free budget.
      const peers = Array.from({ length: 5 }, (_unused, index) =>
        makeFakeWs({ sent: [] }, { user: `p${index}`, room: 'r', auth: 'h', ...rate }),
      );
      const record: FakeStorageRecord = { map: new Map() };
      const { state } = makeWsAwareState('x', record, peers);
      const room = new RoomDO(state, makeEnv());
      const log: FakeWsLog = { sent: [] };
      const sender = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });

      await room.webSocketMessage(sender, '{}');

      expect(log.closed).toBeUndefined();
    },
  );

  it('caps each peer contribution at the per-socket ceiling', async () => {
    // One peer claiming a wildly inflated count can add at most its own
    // per-socket allowance (300) to the room window, so five such peers sit
    // exactly at the 1500 room budget and the next frame trips it.
    const now = Date.now();
    const peers = Array.from({ length: 5 }, (_unused, index) =>
      makeFakeWs(
        { sent: [] },
        {
          user: `p${index}`,
          room: 'r',
          auth: 'h',
          rateWindowStartedAt: now,
          rateMessageCount: 1_000_000,
        },
      ),
    );
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, peers);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const sender = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });

    await room.webSocketMessage(sender, '{}');

    expect(log.closeReason).toBe('Room message rate exceeded');
  });

  it('skips a peer whose attachment cannot be read during window restore', async () => {
    const now = Date.now();
    const opaque = {
      send() {},
      serializeAttachment() {},
      deserializeAttachment() {
        throw new Error('attachment corrupt');
      },
      close() {},
    } as unknown as WebSocket;
    const healthy = makeFakeWs(
      { sent: [] },
      {
        user: 'p',
        room: 'r',
        auth: 'h',
        rateWindowStartedAt: now,
        rateMessageCount: 300,
      },
    );
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, [opaque, healthy]);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const sender = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });

    await room.webSocketMessage(sender, '{}');

    // 300 restored (not 1500), so the frame is served.
    expect(log.closed).toBeUndefined();
  });

  it('legacy session host drops the filtered text-wiki execute command', async () => {
    const fetches: string[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            fetch: async (input: RequestInfo | URL) => {
              fetches.push(String(input));
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
    const payload = {
      type: 'execute',
      room: 'sheet1',
      user: 'u',
      auth: 'a',
      cmdstr: 'set sheet defaulttextvalueformat text-wiki',
    };
    await room.webSocketMessage(
      ws,
      `5:::${JSON.stringify({ name: 'data', args: [payload] })}`,
    );
    expect(fetches).toHaveLength(0);
  });

  it('legacy session host drops execute with empty room', async () => {
    const fetches: string[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            fetch: async (input: RequestInfo | URL) => {
              fetches.push(String(input));
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
    const payload = {
      type: 'execute',
      room: '',
      user: 'u',
      auth: 'a',
      cmdstr: 'set A1 text t x',
    };
    await room.webSocketMessage(
      ws,
      `5:::${JSON.stringify({ name: 'data', args: [payload] })}`,
    );
    expect(fetches).toHaveLength(0);
  });

  it('legacy session host swallows room-DO fetch failures', async () => {
    const env: Env = {
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            fetch: async () => {
              throw new Error('do gone');
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: '', room: '', auth: '', legacy: true });
    const payload = {
      type: 'execute',
      room: 'sheet1',
      user: 'u',
      auth: 'a',
      cmdstr: 'set A1 text t x',
    };
    await expect(
      room.webSocketMessage(
        ws,
        `5:::${JSON.stringify({ name: 'data', args: [payload] })}`,
      ),
    ).resolves.toBeUndefined();
  });

  it('legacy disconnect tolerates a close() that throws', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = {
      ...makeFakeWs(log, { user: '', room: '', auth: '', legacy: true }),
      close() {
        throw new Error('already closed');
      },
    } as unknown as WebSocket;
    await expect(room.webSocketMessage(ws, '0::')).resolves.toBeUndefined();
  });

  it('legacy-ws under the connection cap reaches the workerd-only upgrade', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    await expect(
      room.fetch(
        new Request('https://do/_do/legacy-ws', {
          headers: { Upgrade: 'websocket' },
        }),
      ),
    ).rejects.toThrow();
  });

  it('binds trusted legacy upgrade headers and grain permissions to the socket', async () => {
    const originalPair = (globalThis as unknown as Record<string, unknown>)['WebSocketPair'];
    const accepted: Array<{ attachment?: unknown; sent: string[] }> = [];
    class FakeWebSocketPair {
      readonly 0 = {} as WebSocket;
      readonly 1: WebSocket;

      constructor() {
        const socket = { sent: [] as string[], attachment: undefined as unknown };
        accepted.push(socket);
        this[1] = {
          serializeAttachment(value: unknown) {
            socket.attachment = value;
          },
          send(value: string) {
            socket.sent.push(value);
          },
        } as unknown as WebSocket;
      }
    }
    (globalThis as unknown as Record<string, unknown>)['WebSocketPair'] = FakeWebSocketPair;
    try {
      const cases: Array<{ env: Env; headers: Record<string, string>; expected: Record<string, unknown> }> = [
        {
          env: makeEnv(),
          headers: {},
          expected: {},
        },
        {
          env: { ...makeEnv(), ETHERCALC_SANDSTORM: '1' },
          headers: {
            'X-Sandstorm-Permissions': 'read, modify',
            'X-EC-Uid': 'uid-editor',
            'X-EC-Session-Exp': '12345',
            'X-EC-Session': 'signed-session',
          },
          expected: {
            sandstormModify: true,
            uid: 'uid-editor',
            sessionExp: 12345,
            session: 'signed-session',
          },
        },
        {
          env: { ...makeEnv(), ETHERCALC_SANDSTORM: '1' },
          headers: { 'X-EC-Session-Exp': 'invalid' },
          expected: { sandstormModify: false },
        },
      ];
      for (const { env, headers, expected } of cases) {
        const { state, accepted: upgraded } = makeWsAwareState('legacy-upgrade', { map: new Map() });
        const room = new RoomDO(state, env);
        await expect(
          room.fetch(new Request('https://do/_do/legacy-ws', {
            headers: { Upgrade: 'websocket', ...headers },
          })),
        ).rejects.toThrow();
        expect(upgraded).toHaveLength(1);
        expect(accepted.at(-1)?.sent).toEqual(['1::']);
        expect(accepted.at(-1)?.attachment).toEqual({
          user: '', room: '', auth: '', legacy: true, viewOnly: true, ...expected,
        });
      }
    } finally {
      if (originalPair === undefined) {
        delete (globalThis as unknown as Record<string, unknown>)['WebSocketPair'];
      } else {
        (globalThis as unknown as Record<string, unknown>)['WebSocketPair'] = originalPair;
      }
    }
  });
});

describe('RoomDO — POST /_do/snapshot-chunk (Phase 11b chunked upload)', () => {
  it('non-final chunk stores the chunk and does not touch meta or D1', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const calls: D1Call[] = [];
    const env = makeEnvWithDb(calls);
    const room = new RoomDO(makeState('x', record), env);
    const res = await room.fetch(
      new Request('https://do/_do/snapshot-chunk?seq=0&chunks=3&name=gamma', {
        method: 'POST',
        body: 'aaaa',
      }),
    );
    expect(res.status).toBe(201);
    expect(record.map.get(snapshotChunkKey(0))).toBe('aaaa');
    // Intermediate chunk must not flip meta or the updated_at timestamp —
    // readers should still see whatever snapshot was there before the
    // upload started (or no snapshot).
    expect(record.map.has(STORAGE_KEYS.snapshotMeta)).toBe(false);
    expect(record.map.has(STORAGE_KEYS.metaUpdatedAt)).toBe(false);
    expect(calls.length).toBe(0);
  });

  it('final chunk writes meta + updated_at and mirrors D1', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const calls: D1Call[] = [];
    const env = makeEnvWithDb(calls);
    const room = new RoomDO(makeState('x', record), env);

    for (const [i, body] of [
      [0, 'aaaa'],
      [1, 'bbbb'],
    ] as const) {
      const res = await room.fetch(
        new Request(`https://do/_do/snapshot-chunk?seq=${i}&chunks=3&name=gamma`, {
          method: 'POST',
          body,
        }),
      );
      expect(res.status).toBe(201);
    }
    const before = Date.now();
    const res = await room.fetch(
      new Request('https://do/_do/snapshot-chunk?seq=2&chunks=3&name=gamma', {
        method: 'POST',
        body: 'cccc',
      }),
    );
    const after = Date.now();
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('OK');
    expect(record.map.get(snapshotChunkKey(0))).toBe('aaaa');
    expect(record.map.get(snapshotChunkKey(1))).toBe('bbbb');
    expect(record.map.get(snapshotChunkKey(2))).toBe('cccc');
    expect(record.map.get(STORAGE_KEYS.snapshotMeta)).toEqual({ chunks: 3 });
    const stored = record.map.get(STORAGE_KEYS.metaUpdatedAt) as number;
    expect(stored).toBeGreaterThanOrEqual(before);
    expect(stored).toBeLessThanOrEqual(after);
    // D1 mirror runs synchronously in the final-chunk path (not via
    // waitUntil like /_do/seed) because snapshot-chunk is inherently
    // the tail of a multi-request upload — the migrator's next step
    // depends on knowing the mirror landed.
    const insert = calls.find((c) => c.sql.startsWith('INSERT INTO rooms'));
    expect(insert).toBeDefined();
    expect(insert?.params).toEqual(['gamma', stored]);
  });

  it('final chunk deletes any legacy single-key snapshot from a prior seed', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    // Simulate a prior seed that left a small single-key snapshot.
    record.map.set(STORAGE_KEYS.snapshot, 'OLD-SMALL-SAVE');
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/snapshot-chunk?seq=0&chunks=1', {
        method: 'POST',
        body: 'NEW-CHUNKED',
      }),
    );
    expect(res.status).toBe(201);
    // The legacy single-key must be gone — otherwise readSnapshot's
    // fast path would return the stale OLD-SMALL-SAVE.
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.map.get(snapshotChunkKey(0))).toBe('NEW-CHUNKED');
    expect(record.map.get(STORAGE_KEYS.snapshotMeta)).toEqual({ chunks: 1 });
  });

  it('final chunk deletes stale higher-seq chunks from a prior larger chunked save', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    // Simulate a prior 5-chunk save that we're about to overwrite
    // with a new 3-chunk save.
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 5 });
    for (let i = 0; i < 5; i++) record.map.set(snapshotChunkKey(i), `old-${i}`);
    const room = new RoomDO(makeState('x', record), makeEnv());
    // Write new chunks 0..2.
    for (const [i, body] of [
      [0, 'new-0'],
      [1, 'new-1'],
      [2, 'new-2'],
    ] as const) {
      const res = await room.fetch(
        new Request(`https://do/_do/snapshot-chunk?seq=${i}&chunks=3`, {
          method: 'POST',
          body,
        }),
      );
      expect(res.status).toBe(201);
    }
    // Chunks 3 and 4 from the prior save must be cleaned up so a
    // reader following the new meta doesn't stop at 3 while the
    // orphans silently waste storage.
    expect(record.map.has(snapshotChunkKey(3))).toBe(false);
    expect(record.map.has(snapshotChunkKey(4))).toBe(false);
    expect(record.map.get(STORAGE_KEYS.snapshotMeta)).toEqual({ chunks: 3 });
  });

  it('re-chunking at the same chunk count leaves nothing stale to clean', async () => {
    // Covers the `priorMeta !== null` branch where the new chunk count
    // matches the prior chunk count exactly — the stale loop has no
    // iterations but the legacy single-key cleanup still fires.
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 2 });
    record.map.set(snapshotChunkKey(0), 'old-0');
    record.map.set(snapshotChunkKey(1), 'old-1');
    const room = new RoomDO(makeState('x', record), makeEnv());
    for (const [i, body] of [
      [0, 'new-0'],
      [1, 'new-1'],
    ] as const) {
      const res = await room.fetch(
        new Request(`https://do/_do/snapshot-chunk?seq=${i}&chunks=2`, {
          method: 'POST',
          body,
        }),
      );
      expect(res.status).toBe(201);
    }
    expect(record.map.get(snapshotChunkKey(0))).toBe('new-0');
    expect(record.map.get(snapshotChunkKey(1))).toBe('new-1');
    expect(record.map.get(STORAGE_KEYS.snapshotMeta)).toEqual({ chunks: 2 });
  });

  it('final chunk without ?name skips the D1 mirror', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const calls: D1Call[] = [];
    const env = makeEnvWithDb(calls);
    const room = new RoomDO(makeState('x', record), env);
    const res = await room.fetch(
      new Request('https://do/_do/snapshot-chunk?seq=0&chunks=1', {
        method: 'POST',
        body: 'only-chunk',
      }),
    );
    expect(res.status).toBe(201);
    expect(calls.length).toBe(0);
    expect(record.map.get(STORAGE_KEYS.snapshotMeta)).toEqual({ chunks: 1 });
  });

  it.each([
    ['missing seq', 'chunks=2'],
    ['missing chunks', 'seq=0'],
    ['non-integer seq', 'seq=1.5&chunks=2'],
    ['negative seq', 'seq=-1&chunks=2'],
    ['chunks=0', 'seq=0&chunks=0'],
    ['seq >= chunks', 'seq=2&chunks=2'],
    ['too many chunks', 'seq=2048&chunks=2049'],
  ])('%s → 400', async (_label, qs) => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request(`https://do/_do/snapshot-chunk?${qs}`, {
        method: 'POST',
        body: 'x',
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(
      'seq/chunks must be integers with 0 ≤ seq < chunks',
    );
    // Nothing written on the bad-params path.
    expect(record.map.size).toBe(0);
  });

  it('rejects a chunk above the per-value storage ceiling', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('x', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/snapshot-chunk?seq=0&chunks=1', {
        method: 'POST',
        body: 'x'.repeat(SNAPSHOT_CHUNK_BYTES + 1),
      }),
    );

    expect(res.status).toBe(413);
    expect(await res.text()).toBe('snapshot chunk exceeds 100 KiB');
    expect(record.map.size).toBe(0);
  });
});

/**
 * Phase 7 — WebSocket upgrade + hibernation-API glue. `#acceptWebSocket`
 * needs a `WebSocketPair` global; the Node test harness provides a stub
 * before each test. `webSocketMessage` takes an already-accepted socket,
 * so we supply a minimal send/serialize/deserialize trio.
 */
describe('RoomDO — WebSocket acceptance (Phase 7)', () => {
  let record: FakeStorageRecord;

  beforeEach(() => {
    record = { map: new Map() };
  });

  it('GET /_do/ws without Upgrade header returns 426', async () => {
    const { state } = makeWsAwareState('x', record);
    const room = new RoomDO(state, makeEnv());
    const res = await room.fetch(new Request('https://do/_do/ws'));
    expect(res.status).toBe(426);
    expect(await res.text()).toBe('Expected Upgrade: websocket');
  });

  it('webSocketClose only answers the close (legacy cursor preservation)', async () => {
    const { state } = makeWsAwareState('x', record);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      await room.webSocketClose(makeFakeWs(log));
      // No budget here, hence no timer that would keep the object awake.
      expect(timer).not.toHaveBeenCalled();
    } finally {
      timer.mockRestore();
    }
    expect(log.closeCode).toBe(1000);
    expect(record.map.size).toBe(0);
  });

  describe('sockets in the live-room budget', () => {
    // A budget of seven descriptors: room `x` with four sockets, or two
    // rooms with one.
    const env = { ...makeEnv(), ETHERCALC_LIVE_ROOM_LIMIT: '2' };
    const socketFits = () => admitSocket(env, 'x');
    const ping = (room: RoomDO) => room.fetch(new Request('https://do/_do/ping'));
    const upgrade = (room: RoomDO, path: string) =>
      room.fetch(new Request(`https://do${path}`, { headers: { Upgrade: 'websocket' } }));
    const sockets = (count: number) => Array.from({ length: count }, () => makeFakeWs({ sent: [] }));
    let server: WebSocket;
    let unreferenced: Set<object>;
    let released: Set<WebSocket>;
    let gc: () => void;

    function makeState(peers: WebSocket[]): DurableObjectState {
      const { state } = makeWsAwareState('x', record, peers);
      state.waitUntil = vi.fn();
      state.acceptWebSocket = (ws) => void peers.push(ws);
      state.getTags = (ws) => {
        if (released.has(ws)) throw new Error('released');
        return [];
      };
      return state;
    }

    beforeEach(() => {
      resetLiveRooms();
      vi.useFakeTimers();
      server = makeFakeWs({ sent: [] });
      unreferenced = new Set();
      released = new Set();
      let collected = new Set<object>();
      gc = vi.fn(() => {
        collected = new Set(unreferenced);
      });
      vi.stubGlobal('gc', gc);
      vi.stubGlobal('WeakRef', class {
        constructor(readonly target: object) {}
        deref() {
          return collected.has(this.target) ? undefined : this.target;
        }
      });
      vi.stubGlobal('WebSocketPair', class {
        readonly 0 = {} as WebSocket;
        readonly 1 = server;
      });
      // Node does not construct a Response with status 101.
      vi.stubGlobal('Response', class extends Response {
        constructor(body: BodyInit | null, init?: ResponseInit) {
          super(body, init?.status === 101 ? { status: 200 } : init);
        }
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      resetLiveRooms();
    });

    it.each(['/_do/ws?room=r', '/_do/legacy-ws'])(
      'gives the last place to one of the upgrades racing on %s',
      async (path) => {
        const peers = sockets(3);
        const room = new RoomDO(makeState(peers), env);
        const responses = await Promise.all([upgrade(room, path), upgrade(room, path)]);
        expect(responses.map((res) => res.status)).toEqual([200, 503]);
        expect(peers).toHaveLength(4);
      },
    );

    it('lets a socket join a room that is awake while the table is full', async () => {
      const room = new RoomDO(makeState([]), env);
      expect(admitRoom(env, 'other')).toBe(true);
      expect(admitRoom(env, 'third')).toBe(false);
      expect((await upgrade(room, '/_do/ws?room=r')).status).toBe(200);
    });

    it.each(['/_do/ws?room=r', '/_do/legacy-ws'])(
      'counts on %s whether or not the upgrade succeeds',
      async (path) => {
        const peers = sockets(3);
        const state = makeState(peers);
        const room = new RoomDO(state, env);
        const { serializeAttachment } = server;
        server.serializeAttachment = () => {
          throw new Error('attachment too large');
        };
        await expect(upgrade(room, path)).rejects.toThrow('attachment too large');
        expect(peers).toHaveLength(3);
        server.serializeAttachment = serializeAttachment;
        state.acceptWebSocket = (ws) => {
          peers.push(ws);
          throw new Error('after accepting');
        };
        await expect(upgrade(room, path)).rejects.toThrow('after accepting');
        expect(socketFits()).toBe(false);
      },
    );

    it('takes the count on waking as final until something other than a ping runs', async () => {
      const state = makeState(sockets(1));
      const due = () => roomsToRecount(Date.now() + LIVE_ROOM_MS);
      const room = new RoomDO(state, env);
      await ping(room);
      expect(due()).toEqual([]);
      await room.fetch(new Request('https://do/_do/exists'));
      expect(due()).toEqual(['x']);
      await new RoomDO(state, env).alarm();
      expect(due()).toEqual(['x']);
      await new RoomDO(state, env).webSocketError(server);
      expect(due()).toEqual(['x']);
    });

    it('frees the place of a released socket without a collection or a ping', async () => {
      const peers = sockets(4);
      const room = new RoomDO(makeState(peers), env);
      for (const ws of peers.splice(0)) {
        await room.webSocketClose(ws);
        released.add(ws);
      }
      expect(socketFits()).toBe(false);
      vi.advanceTimersByTime(249);
      expect(admitRoom(env, 'other')).toBe(false);
      vi.advanceTimersByTime(1);
      expect(admitRoom(env, 'other')).toBe(true);
      expect(gc).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(roomsToRecount(Date.now() + LIVE_ROOM_MS)).toEqual([]);
    });

    it('charges an ended socket until it is collected, released or the room has slept', async () => {
      const peers = sockets(4);
      const [unread, errored, reset] = peers as [WebSocket, WebSocket, WebSocket];
      const state = makeState(peers);
      const room = new RoomDO(state, env);
      reset.close = () => {
        throw new Error('gone');
      };
      await ping(room);
      // The hooks run while the sockets are still listed; each counts once.
      await room.webSocketClose(unread);
      await room.webSocketError(errored);
      await room.webSocketClose(reset);
      unreferenced.add(reset);
      peers.splice(0, 3);
      // The ping forced a collection; the next has to wait out the interval.
      vi.advanceTimersByTime(999);
      expect(socketFits()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(socketFits()).toBe(true);
      expect(gc).toHaveBeenCalledTimes(2);
      // Two sockets survived the collection; the pings see to them from here.
      vi.advanceTimersByTime(250);
      expect(vi.getTimerCount()).toBe(0);
      await upgrade(room, '/_do/legacy-ws');
      expect(socketFits()).toBe(false);
      released.add(unread);
      await ping(room);
      expect(socketFits()).toBe(true);
      expect(gc).toHaveBeenCalledTimes(2);
      peers.pop();
      await ping(room);
      expect(admitRoom(env, 'other')).toBe(false);
      await ping(new RoomDO(state, env));
      expect(admitRoom(env, 'other')).toBe(true);
      vi.advanceTimersByTime(LIVE_ROOM_MS);
      await ping(room);
      expect(gc).toHaveBeenCalledTimes(3);
    });
  });

  /** A state that keeps each of `sockets` under its hibernation tags. */
  function makeTaggedState(sockets: Map<WebSocket, string[]>): DurableObjectState {
    return {
      ...makeState('x', record),
      acceptWebSocket: (ws: WebSocket, tags: string[]) => void sockets.set(ws, tags),
      getTags: (ws: WebSocket) => sockets.get(ws),
      getWebSockets: (tag?: string) =>
        [...sockets].filter(([, tags]) => !tag || tags.includes(tag)).map(([ws]) => ws),
    } as unknown as DurableObjectState;
  }

  /** A room with two client sockets, `a` and `b`, and a lifeline for each. */
  function makeLifelineRoom(env = makeEnv()) {
    const logs: Record<'a' | 'aLine' | 'b' | 'bLine', FakeWsLog> = {
      a: { sent: [] },
      aLine: { sent: [] },
      b: { sent: [] },
      bLine: { sent: [] },
    };
    const a = makeFakeWs(logs.a, { user: 'alice', room: 'r', auth: '' });
    const aLine = makeFakeWs(logs.aLine);
    const sockets = new Map([
      [a, [PEER_TAG, 'a']],
      [aLine, [lifelineTag('a')]],
      [makeFakeWs(logs.b, { user: 'bob', room: 'r', auth: '' }), [PEER_TAG, 'b']],
      [makeFakeWs(logs.bLine), [lifelineTag('b')]],
    ]);
    return { room: new RoomDO(makeTaggedState(sockets), env), sockets, logs, a, aLine };
  }

  it('webSocketClose closes its end, releases the lifeline and keeps the cursor', async () => {
    const { room, logs, a } = makeLifelineRoom();
    record.map.set(ecellKey('alice'), 'B2');
    await room.webSocketClose(a);
    expect(logs.a.closeCode).toBe(1000);
    expect(logs.aLine.closeCode).toBe(1000);
    expect(logs.b.closed).toBeUndefined();
    expect(logs.bLine.closed).toBeUndefined();
    expect(record.map.get(ecellKey('alice'))).toBe('B2');
  });

  it('webSocketClose releases the lifeline of a socket that is already closed', async () => {
    const { room, logs, a } = makeLifelineRoom();
    a.close = () => {
      throw new Error('already closed');
    };
    await room.webSocketClose(a);
    expect(logs.aLine.closeCode).toBe(1000);
  });

  it('webSocketError releases the lifeline of that socket only', async () => {
    const { room, logs, a } = makeLifelineRoom();
    await room.webSocketError(a);
    expect(logs.aLine.closeCode).toBe(1008);
    expect(logs.b.closed).toBeUndefined();
    expect(logs.bLine.closed).toBeUndefined();
  });

  it('only ends the associated line after the closing allowance', async () => {
    const { room, logs, a } = makeLifelineRoom();
    Object.defineProperty(a, 'readyState', { value: 2 });
    for (let n = 0; n < 300; ++n) await room.webSocketMessage(a, '');
    expect(logs.aLine.closed).toBeUndefined();
    await room.webSocketMessage(a, '');
    expect(logs.aLine.closeCode).toBe(1008);
    expect(logs.bLine.closed).toBeUndefined();
  });

  it('a lifeline that ends leaves its client socket open', async () => {
    const { room, logs, aLine } = makeLifelineRoom();
    await room.webSocketClose(aLine);
    expect(logs.aLine.closeCode).toBe(1000);
    expect(logs.a.closed).toBeUndefined();
  });

  it('broadcasts reach client sockets and no lifeline', async () => {
    const { room, logs, a } = makeLifelineRoom();
    await room.webSocketMessage(a, JSON.stringify({ type: 'chat', room: 'r', user: 'alice', msg: 'hi' }));
    expect(logs.b.sent).toHaveLength(1);
    expect(logs.aLine.sent).toHaveLength(0);
    expect(logs.bLine.sent).toHaveLength(0);
  });

  it('lifelines do not count against the connection cap', async () => {
    const sockets = new Map<WebSocket, string[]>();
    for (let i = 0; i < 127; i += 1) {
      sockets.set(makeFakeWs({ sent: [] }), [PEER_TAG, `${i}`]);
      sockets.set(makeFakeWs({ sent: [] }), [lifelineTag(`${i}`)]);
    }
    const room = new RoomDO(makeTaggedState(sockets), makeEnv());
    // Under the cap, so the fetch goes on to the upgrade only workerd can do.
    await expect(
      room.fetch(new Request('https://do/_do/ws', { headers: { Upgrade: 'websocket' } })),
    ).rejects.toThrow();
  });

  it('a socket the cap stops counting for lost access has its lifeline released', async () => {
    const expiredLine: FakeWsLog = { sent: [] };
    const otherLines: FakeWsLog = { sent: [] };
    const expired = { user: '', room: 'r', auth: '', uid: 'uid-reader', sessionExp: Date.now() - 1 };
    const sockets = new Map([
      [makeFakeWs({ sent: [] }, expired), [PEER_TAG, 'expired']],
      [makeFakeWs(expiredLine), [lifelineTag('expired')]],
    ]);
    for (let i = 0; i < 127; i += 1) {
      sockets.set(makeFakeWs({ sent: [] }), [PEER_TAG, `${i}`]);
      sockets.set(makeFakeWs(otherLines), [lifelineTag(`${i}`)]);
    }
    const room = new RoomDO(makeTaggedState(sockets), makeEnv());
    await expect(
      room.fetch(new Request('https://do/_do/ws', { headers: { Upgrade: 'websocket' } })),
    ).rejects.toThrow();
    expect(expiredLine.closeCode).toBe(1000);
    expect(otherLines.closed).toBeUndefined();
  });

  it('tolerates a socket the runtime no longer has tags for', async () => {
    const { room } = makeLifelineRoom();
    await expect(room.webSocketError(makeFakeWs({ sent: [] }))).resolves.toBeUndefined();
  });

  it('counts the room as awake when a socket ends', async () => {
    const { room, a } = makeLifelineRoom({ ...makeEnv(), ETHERCALC_LIVE_ROOM_LIMIT: null });
    resetLiveRooms();
    await room.webSocketClose(a);
    expect(liveRoomCount()).toBe(1);
    resetLiveRooms();
  });

  it('refuses a lifeline that names no socket', async () => {
    const { room } = makeLifelineRoom();
    const res = await room.fetch(new Request('https://do/_do/ws-lifeline'));
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('Bad Request');
  });

  it.each([
    ['/_do/ws', 'c', [PEER_TAG, 'c']],
    ['/_do/legacy-ws', 'c', ['legacy', PEER_TAG, 'c']],
    ['/_do/ws-lifeline', 'c', [lifelineTag('c')]],
  ])('%s tags the socket it accepts', async (path, socketId, tags) => {
    const { room, sockets } = makeLifelineRoom();
    const server = makeFakeWs({ sent: [] });
    vi.stubGlobal('WebSocketPair', class {
      readonly 0 = {};
      readonly 1 = server;
    });
    try {
      // The socket is accepted first; the 101 `Response` after it is one Node refuses.
      await room
        .fetch(new Request(`https://do${path}`, {
          headers: { Upgrade: 'websocket', [SOCKET_ID_HEADER]: socketId },
        }))
        .catch(() => undefined);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sockets.get(server)).toEqual(tags);
  });

  it('webSocketMessage ignores non-string messages', async () => {
    const { state } = makeWsAwareState('x', record);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log);
    await room.webSocketMessage(ws, new ArrayBuffer(4));
    expect(log.sent).toHaveLength(0);
  });

  it('webSocketMessage ignores unparseable frames', async () => {
    const { state } = makeWsAwareState('x', record);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log);
    await room.webSocketMessage(ws, 'not-json');
    expect(log.sent).toHaveLength(0);
  });

  it('webSocketMessage dispatches ask.log and replies on the socket', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    record.map.set(logKey(0), 'cmd-1');
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'ask.log', room: 'r', user: 'alice' }),
    );
    expect(log.sent).toHaveLength(1);
    const reply = JSON.parse(log.sent[0]!) as {
      type: string;
      snapshot: string;
      log: string[];
    };
    expect(reply.type).toBe('log');
    expect(reply.snapshot).toBe('SAVE');
    // Snapshot is authoritative — the log is sent empty so the client
    // doesn't double-apply commands the snapshot already contains.
    expect(reply.log).toEqual([]);
  });

  it('drops a frame when its hibernation attachment is missing', async () => {
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log);
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'ask.log', room: 'r', user: 'u' }),
    );
    expect(log.sent).toHaveLength(0);
  });

  it('webSocketMessage dispatches my.ecell, persists and broadcasts to peers', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const { state } = makeWsAwareState('x', record, [peer]);
    const room = new RoomDO(state, makeEnv());
    const senderLog: FakeWsLog = { sent: [] };
    const sender = makeFakeWs(senderLog, { user: 'alice', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      sender,
      JSON.stringify({
        type: 'my.ecell',
        room: 'r',
        user: 'mallory',
        ecell: 'A1',
      }),
    );
    // Peer receives broadcast, sender does not (broadcast excludes sender).
    expect(peerLog.sent).toHaveLength(1);
    expect(senderLog.sent).toHaveLength(0);
    expect(record.map.get(ecellKey('alice'))).toBe('A1');
    expect(record.map.get(ecellKey('mallory'))).toBeUndefined();
  });

  it('webSocketMessage dispatches chat, persists chat entry, broadcasts', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const { state } = makeWsAwareState('x', record, [peer]);
    const room = new RoomDO(state, makeEnv());
    const senderLog: FakeWsLog = { sent: [] };
    const sender = makeFakeWs(senderLog, { user: 'alice', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      sender,
      JSON.stringify({
        type: 'chat',
        room: 'r',
        user: 'mallory',
        msg: 'hi',
      }),
    );
    expect(peerLog.sent).toHaveLength(1);
    expect(record.map.get(chatKey(0))).toBe('hi');
    const broadcast = JSON.parse(peerLog.sent[0]!) as { user?: unknown };
    expect(broadcast.user).toBe('alice');
  });

  it('blocks chat for an explicit view-only attachment', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs({ sent: [] }, {
      user: 'viewer',
      room: 'r',
      auth: '0',
    });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'chat',
        room: 'r',
        user: 'viewer',
        msg: 'forbidden',
      }),
    );
    expect(record.map.get(chatKey(0))).toBeUndefined();
  });

  it('webSocketMessage executes a command (auth OK via identity HMAC) and applies it', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const { state } = makeWsAwareState('x', record, [peer]);
    // No ETHERCALC_KEY set → identity HMAC, so auth === room passes.
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'alice',
        auth: 'r',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(record.map.get(logKey(0))).toBe('set A1 value n 1');
    expect(mockExec).toHaveBeenCalledWith('set A1 value n 1');
    expect(peerLog.sent).toHaveLength(1);
  });

  it('webSocketMessage execute under keyed mode uses the message auth, not a constant', async () => {
    // Pins the perMessageAuth selector at room.ts:753
    //   ('auth' in parsed && typeof parsed.auth === 'string') ? parsed.auth : ''
    //
    // With ETHERCALC_KEY set, verifyAuth requires the supplied auth to
    // match `computeAuth(key, room)` exactly. Any mutation that turns
    // the selector into a constant (`''`, `"Stryker was here!"`, swaps
    // `&&` ↔ `||`, flips the typeof check, etc.) produces a perMessageAuth
    // that doesn't match — verifyAuth rejects → command dropped →
    // test fails.
    const { state } = makeWsAwareState('k', record, []);
    const env: Env = {
      ROOM: {} as DurableObjectNamespace,
      ETHERCALC_KEY: 'shared-secret',
    };
    const room = new RoomDO(state, env);
    // Compute the real HMAC the message must carry.
    const hmac = await computeAuth('shared-secret', 'r');
    const ws = makeFakeWs({ sent: [] }, { user: 'alice', room: 'r', auth: hmac });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'alice',
        auth: hmac,
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(record.map.get(logKey(0))).toBe('set A1 value n 1');
    expect(mockExec).toHaveBeenCalledWith('set A1 value n 1');
  });

  it('webSocketMessage drops an execute when auth field missing (view-only)', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const { state } = makeWsAwareState('x', record, [peer]);
    const room = new RoomDO(
      state,
      { ROOM: {} as DurableObjectNamespace, ETHERCALC_KEY: 'secret' },
    );
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'alice', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'alice',
        cmdstr: 'set A1 value n 1',
      }),
    );
    // No command applied.
    expect(record.map.get(logKey(0))).toBeUndefined();
    expect(peerLog.sent).toHaveLength(0);
  });

  it('webSocketMessage forwards submitform to sibling DO without source-room broadcast', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const senderLog: FakeWsLog = { sent: [] };
    const sender = makeFakeWs(senderLog, {
      user: 'u',
      room: 'mysheet',
      auth: 'h',
    });
    // `broadcastAll` iterates `state.getWebSockets()`, which in prod
    // includes the sender because the DO accepted it during handshake.
    const { state } = makeWsAwareState('x', record, [peer, sender]);
    const siblingFetches: Array<{ name: string; body: string }> = [];
    const env: Env = {
      ROOM: {
        idFromName(name: string) {
          return { __name: name, toString: () => name } as unknown as DurableObjectId;
        },
        get(id: DurableObjectId): DurableObjectStub {
          const name = (id as unknown as { __name: string }).__name;
          return {
            async fetch(_path: string, init?: RequestInit): Promise<Response> {
              siblingFetches.push({ name, body: init?.body as string });
              return new Response('ok', { status: 202 });
            },
          } as unknown as DurableObjectStub;
        },
      } as unknown as DurableObjectNamespace,
    };
    const room = new RoomDO(state, env);
    await room.webSocketMessage(
      sender,
      JSON.stringify({
        type: 'execute',
        room: 'mysheet',
        user: 'u',
        auth: 'mysheet',
        cmdstr: 'submitform\rset B1 value n 7',
      }),
    );
    expect(siblingFetches).toHaveLength(1);
    expect(siblingFetches[0]?.name).toBe('mysheet_formdata');
    expect(siblingFetches[0]?.body).toBe('set B1 value n 7');
    expect(peerLog.sent).toHaveLength(0);
    expect(senderLog.sent).toHaveLength(0);
  });

  it('webSocketMessage dispatches stopHuddle which wipes storage and broadcasts', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    record.map.set(logKey(0), 'cmd');
    record.map.set(chatKey(0), 'hi');
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const { state } = makeWsAwareState('x', record, [peer]);
    const room = new RoomDO(state, { ...makeEnv(), ETHERCALC_KEY: 'test-key' });
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: 'h' });
    const token = await computeAuth('test-key', 'r');
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'stopHuddle', room: 'r', auth: token }),
    );
    expect(record.map.size).toBe(0);
    expect(peerLog.sent).toHaveLength(1);
  });

  it('webSocketMessage stopHuddle cascades to the formdata sibling (#442)', async () => {
    const fdRecord: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.snapshot, 'SAVE']]) };
    const { state } = makeWsAwareState('x', fdRecord, []);
    const siblingDeletes: string[] = [];
    const env: Env = {
      ...makeEnv(),
      ETHERCALC_KEY: 'test-key',
      ROOM: makeRoomNamespace((request, roomName) => {
        if (request.method === 'DELETE') siblingDeletes.push(roomName);
        return new Response('OK', { status: 201 });
      }),
    };
    const room = new RoomDO(state, env);
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: 'h' });
    const token = await computeAuth('test-key', 'r');
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'stopHuddle', room: 'r', auth: token }),
    );
    expect(fdRecord.map.size).toBe(0);
    expect(siblingDeletes).toEqual(['r_formdata']);
  });

  it('webSocketMessage dispatches ecell (broadcast-only, no persistence)', async () => {
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const { state } = makeWsAwareState('x', record, [peer]);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'ecell',
        room: 'r',
        user: 'u',
        ecell: 'A1',
        auth: 'r',
      }),
    );
    expect(peerLog.sent).toHaveLength(1);
    // ecell does NOT touch storage.
    expect(record.map.size).toBe(0);
  });

  it('webSocketMessage dispatches ask.ecells (reply with map)', async () => {
    record.map.set(ecellKey('alice'), 'A1');
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'u', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'ask.ecells', room: 'r' }),
    );
    expect(log.sent).toHaveLength(1);
    const reply = JSON.parse(log.sent[0]!) as { ecells: Record<string, string> };
    expect(reply.ecells).toEqual({ alice: 'A1' });
  });

  it('treats ask.recalc room as decorative while replying with this DO snapshot', async () => {
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    record.map.set(logKey(0), 'cmd');
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'u', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'ask.recalc', room: 'referenced-sheet' }),
    );
    expect(log.sent).toHaveLength(1);
    const reply = JSON.parse(log.sent[0]!) as {
      room: string;
      snapshot: string;
      log: string[];
    };
    expect(reply.room).toBe('referenced-sheet');
    expect(reply.snapshot).toBe('SAVE');
    // Authoritative snapshot → empty log (no client-side double-apply).
    expect(reply.log).toEqual([]);
  });

  it('webSocketMessage dispatches ask.recalc with empty storage (empty snapshot branch)', async () => {
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: 'u', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'ask.recalc', room: 'r' }),
    );
    const reply = JSON.parse(log.sent[0]!) as { snapshot: string };
    expect(reply.snapshot).toBe('');
  });

  it('WsContext.spreadsheet.executeCommand no-ops when #ss is unhydrated', async () => {
    // Expose the context-assembly surface through a write that triggers
    // `#buildWsContext` with no prior #getSpreadsheet call. The chat path
    // exercises storage.appendLog without touching #ss.
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'chat', room: 'r', user: 'u', msg: 'no-ss' }),
    );
    expect(record.map.get(chatKey(0))).toBe('no-ss');
  });

  it('does not persist chat when the attachment room is missing', async () => {
    const fresh: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', fresh, []);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs({ sent: [] });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'chat', room: 'fallback-room', user: 'u', msg: 'm' }),
    );
    expect(fresh.map.get(chatKey(0))).toBeUndefined();
  });

  it('broadcast (exclude-self) skips sender when sender is in the peer list', async () => {
    // `state.getWebSockets()` in prod returns every accepted socket, so
    // the sender is normally included. The `#broadcast` helper must skip
    // the sender; this test drives that branch by placing the sender in
    // `peers`.
    const senderLog: FakeWsLog = { sent: [] };
    const sender = makeFakeWs(senderLog, { user: 'u', room: 'r', auth: 'h' });
    const peerLog: FakeWsLog = { sent: [] };
    const peer = makeFakeWs(peerLog);
    const { state } = makeWsAwareState('x', record, [sender, peer]);
    const room = new RoomDO(state, makeEnv());
    await room.webSocketMessage(
      sender,
      JSON.stringify({ type: 'chat', room: 'r', user: 'u', msg: 'hi' }),
    );
    // Sender did NOT receive its own broadcast (exclude-self branch).
    expect(senderLog.sent).toHaveLength(0);
    // Peer did.
    expect(peerLog.sent).toHaveLength(1);
  });

  it('peer-broadcast catch swallows a send failure on one peer', async () => {
    // A peer whose send() throws must not stop the broadcast loop.
    const flakey = {
      send() {
        throw new Error('peer dead');
      },
      serializeAttachment() {},
      deserializeAttachment() {
        return null;
      },
      close() {},
    } as unknown as WebSocket;
    const healthyLog: FakeWsLog = { sent: [] };
    const healthy = makeFakeWs(healthyLog);
    const { state } = makeWsAwareState('x', record, [flakey, healthy]);
    const room = new RoomDO(state, makeEnv());
    const sender = makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      sender,
      JSON.stringify({ type: 'chat', room: 'r', user: 'u', msg: 'broadcast-test' }),
    );
    // The healthy peer still got the frame despite the flakey one throwing.
    expect(healthyLog.sent).toHaveLength(1);
  });

  it('#sendTo swallows a send failure on the reply socket', async () => {
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const flakey = {
      send() {
        throw new Error('closed');
      },
      deserializeAttachment() {
        return { user: 'u', room: 'r', auth: 'h' };
      },
    } as unknown as WebSocket;
    // Must not throw.
    await room.webSocketMessage(
      flakey,
      JSON.stringify({ type: 'ask.log', room: 'r', user: 'u' }),
    );
  });

  it('submitform leaves disconnected source peers alone', async () => {
    const flakey = {
      send() {
        throw new Error('gone');
      },
      serializeAttachment() {},
      deserializeAttachment() {
        return null;
      },
      close() {},
    } as unknown as WebSocket;
    const healthyLog: FakeWsLog = { sent: [] };
    const healthy = makeFakeWs(healthyLog);
    const { state } = makeWsAwareState('x', record, [flakey, healthy]);
    // siblingDo is unused here — submitform without payload skips fetch.
    const room = new RoomDO(state, makeEnv());
    const sender = makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      sender,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'u',
        auth: 'r',
        cmdstr: 'submitform',
      }),
    );
    expect(healthyLog.sent).toHaveLength(0);
  });
});

/**
 * Direct coverage for the #buildWsContext adapter's ctx.storage.appendLog
 * routing. The log/audit prefixes go through `#appendLogEntry` →
 * blockConcurrencyWhile; chat goes through the public `appendChat` method.
 * An audit-prefix path isn't reachable via any existing WS message type
 * but remains as a future-proofing branch, so we exercise it via the
 * chat/log fan-out the same way execute does.
 */
describe('RoomDO — WsContext storage plumbing', () => {
  it('execute routes command through applyCommand → log/audit + snapshot', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('x', record, []);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: 'h' });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'u',
        auth: 'r',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(record.map.get(logKey(0))).toBe('set A1 value n 1');
    expect(record.map.get(auditKey(0))).toBe('set A1 value n 1');
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SNAP');
  });
});

describe('RoomDO — /_do/fire-trigger (Phase 9)', () => {
  let record: FakeStorageRecord;
  let room: RoomDO;

  beforeEach(() => {
    record = { map: new Map() };
    room = new RoomDO(makeState('r', record), makeEnv());
    mockExportCell.mockClear();
  });

  it('returns 200 and no-ops when cell query param is empty', async () => {
    const res = await room.fetch(
      new Request('https://do/_do/fire-trigger', { method: 'POST' }),
    );
    expect(res.status).toBe(200);
    // Pin the empty response body — every fire-trigger exit path
    // returns `plainResponse('', 200)` (room.ts:690/695/707/711),
    // and StringLiteral → "Stryker was here!" mutations on the
    // empty-string body would leak garbage to the cron runner.
    expect(await res.text()).toBe('');
    expect(mockExportCell).not.toHaveBeenCalled();
  });

  it('returns 200 and no-ops when the cell record is null', async () => {
    mockExportCell.mockReturnValueOnce(null);
    const res = await room.fetch(
      new Request('https://do/_do/fire-trigger?cell=Z9', { method: 'POST' }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    expect(mockExportCell).toHaveBeenCalledWith('Z9');
  });

  it('returns 200 when the cell is present but not a valid sendemail payload', async () => {
    mockExportCell.mockReturnValueOnce({ datavalue: 'hello' });
    const res = await room.fetch(
      new Request('https://do/_do/fire-trigger?cell=A1', { method: 'POST' }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('dispatches sendemail via stub and returns 200 (formula path)', async () => {
    mockExportCell.mockReturnValueOnce({
      formula: 'sendemail alice@example.test hello world',
      datavalue: 'ignored',
    });
    const res = await room.fetch(
      new Request('https://do/_do/fire-trigger?cell=A1', { method: 'POST' }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('dispatches sendemail via stub and returns 200 (datavalue fallback)', async () => {
    mockExportCell.mockReturnValueOnce({
      formula: '',
      datavalue: 'sendemail bob@example.test subj body',
    });
    const res = await room.fetch(
      new Request('https://do/_do/fire-trigger?cell=B2', { method: 'POST' }),
    );
    expect(res.status).toBe(200);
  });

  it('dispatches with non-string formula/datavalue → no-op', async () => {
    mockExportCell.mockReturnValueOnce({
      formula: 42 as unknown as string,
      datavalue: 99 as unknown as string,
    });
    const res = await room.fetch(
      new Request('https://do/_do/fire-trigger?cell=C3', { method: 'POST' }),
    );
    expect(res.status).toBe(200);
  });

  // The tests above assert status 200 but don't pin WHICH field
  // (formula vs datavalue) was used to build the sendemail payload.
  // The next block observes the `confirmemailsent` broadcast + its
  // message content so the boundary/equality/logic mutants on lines
  // 702-705 of room.ts (the `formula.length > 0 ? formula : ''` /
  // `|| datavalue` selector) are no longer semantically equivalent
  // to the originals.

  describe('fire-trigger: selector between formula and datavalue', () => {
    async function callWithPeer(
      cellRecord: { formula?: unknown; datavalue?: unknown },
    ): Promise<string[]> {
      const peerLog: FakeWsLog = { sent: [] };
      const peerWs = makeFakeWs(peerLog);
      // A state whose getWebSockets returns a live peer so we can
      // observe #broadcastAll's output.
      const stateWithPeer = {
        ...makeState('fire-peer', { map: new Map() }),
        getWebSockets(): WebSocket[] {
          return [peerWs];
        },
      } as unknown as DurableObjectState;
      const r = new RoomDO(stateWithPeer, makeEnv());
      mockExportCell.mockReturnValueOnce(cellRecord);
      await r.fetch(
        new Request('https://do/_do/fire-trigger?cell=A1', { method: 'POST' }),
      );
      return peerLog.sent;
    }

    it('uses formula when it is a non-empty string (both fields set)', async () => {
      const sent = await callWithPeer({
        formula: 'sendemail to@example.test form-subject form-body',
        datavalue: 'sendemail wrong@example.test other other',
      });
      // A confirmemailsent frame must fire; the STUB returns
      // " [E-mail Sent]" as the message. Parse+verify the payload.
      expect(sent).toHaveLength(1);
      const msg = JSON.parse(sent[0]!) as { type: string; message?: string };
      expect(msg.type).toBe('confirmemailsent');
    });

    it('falls back to datavalue when formula is the empty string', async () => {
      const sent = await callWithPeer({
        formula: '',
        datavalue: 'sendemail dv@example.test dv-subj dv-body',
      });
      expect(sent).toHaveLength(1);
      const msg = JSON.parse(sent[0]!) as { type: string };
      expect(msg.type).toBe('confirmemailsent');
    });

    it('falls back to datavalue when formula is non-string', async () => {
      // A number formula triggers the `typeof === 'string'` guard on
      // line 702 — the original drops into `''` and then the `||`
      // selects datavalue. A mutation replacing the typeof check with
      // `true` would take the formula branch and feed `Number` through
      // parseSendemail, which returns null → no broadcast.
      const sent = await callWithPeer({
        formula: 42 as unknown as string,
        datavalue: 'sendemail dv2@example.test s2 b2',
      });
      expect(sent).toHaveLength(1);
    });

    it('no broadcast when neither field carries a valid sendemail', async () => {
      // Formula is present but not a sendemail; datavalue is present
      // but also not a sendemail. parseSendemail returns null → no
      // broadcast. Pins the `parseSendemail` return-check on line 707.
      const sent = await callWithPeer({
        formula: 'not a sendemail',
        datavalue: 'also not a sendemail',
      });
      expect(sent).toEqual([]);
    });

    it('no broadcast when only a non-string formula AND non-string datavalue', async () => {
      const sent = await callWithPeer({
        formula: 1 as unknown as string,
        datavalue: 2 as unknown as string,
      });
      expect(sent).toEqual([]);
    });
  });
});

describe('RoomDO — private WS gating (Phase A)', () => {

  it('closes an expired private session before it can read a snapshot', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-save');
    const { state } = makeWsAwareState('ws-expired-session', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const expiredWriter = makeFakeWs(log, {
      user: 'w',
      room: 'r',
      auth: 'r',
      uid: 'uid-writer',
      sessionExp: Date.now() - 1,
    });
    await room.webSocketMessage(
      expiredWriter,
      JSON.stringify({ type: 'ask.log', room: 'r' }),
    );
    expect(log.closed).toBe(true);
    expect(log.sent).toEqual([]);
  });

  it('closes a revoked private session before it can read a snapshot', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-save');
    const token = sessionFor('uid-reader');
    const env = withSessionAuth(
      { ROOM: {} as DurableObjectNamespace },
      new Set([token]),
    );
    const { state } = makeWsAwareState('ws-revoked-session', record, []);
    const log: FakeWsLog = { sent: [] };
    const socket = makeFakeWs(log, {
      user: 'reader',
      room: 'r',
      auth: 'r',
      uid: 'uid-reader',
      sessionExp: FUTURE_SESSION_EXP,
      session: token,
    });
    await new RoomDO(state, env).webSocketMessage(
      socket,
      JSON.stringify({ type: 'ask.log', room: 'r' }),
    );
    expect(log.closed).toBe(true);
    expect(log.sent).toEqual([]);
  });
  it('applies execute frames from ACL writers', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const { state } = makeWsAwareState('ws-priv-1', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const writer = makeFakeWs(
      log,
      {
        user: 'w',
        room: 'r',
        auth: 'r',
        uid: 'uid-writer',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await room.webSocketMessage(
      writer,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'w',
        auth: 'r',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(record.map.get(logKey(0))).toBe('set A1 value n 1');
    expect(log.closed).toBeUndefined();
  });

  it('drops any write frame carrying the view-only auth sentinel', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('ws-sentinel', record, []);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs(
      { sent: [] },
      { user: 'viewer', room: 'r', auth: '0' },
    );
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'viewer',
        auth: '0',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(record.map.has(logKey(0))).toBe(false);
  });

  it('drops execute frames from readers and legacy token holders', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const { state } = makeWsAwareState('ws-priv-2', record, []);
    const room = new RoomDO(state, makeEnv());
    const attachments = [
      {
        user: 'reader',
        room: 'r',
        auth: 'r',
        uid: 'uid-reader',
        sessionExp: FUTURE_SESSION_EXP,
      },
      { user: 'legacy', room: 'r', auth: 'r' },
    ];
    for (const attachment of attachments) {
      const ws = makeFakeWs({ sent: [] }, attachment);
      await room.webSocketMessage(
        ws,
        JSON.stringify({
          type: 'execute',
          room: 'r',
          user: attachment.user,
          auth: 'r',
          cmdstr: 'set A1 value n 1',
        }),
      );
    }
    expect(record.map.has(logKey(0))).toBe(false);
  });

  it('keeps a private room unchanged when a writer sends a view-only execute frame', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const { state } = makeWsAwareState('private-view-execute', record, []);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs({ sent: [] }, {
      user: 'writer', room: 'r', auth: 'r',
      uid: 'uid-writer', sessionExp: FUTURE_SESSION_EXP,
    });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'execute', room: 'r', user: 'writer', auth: '0',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(record.map.has(logKey(0))).toBe(false);
  });

  it('lets a private ACL writer chat without a public room token', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const { state } = makeWsAwareState('private-keyed-chat', record, []);
    const room = new RoomDO(state, { ...makeEnv(), ETHERCALC_KEY: 'test-key' });
    const ws = makeFakeWs({ sent: [] }, {
      user: 'writer', room: 'r', auth: 'not-the-room-token',
      uid: 'uid-writer', sessionExp: FUTURE_SESSION_EXP,
    });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: 'chat', room: 'r', user: 'writer', msg: 'hello',
      }),
    );
    expect(record.map.get(chatKey(0))).toBe('hello');
  });

  it('drops stopHuddle from readers and preserves access metadata for writers', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    const { state } = makeWsAwareState('ws-priv-3', record, []);
    const room = new RoomDO(state, makeEnv());

    const reader = makeFakeWs(
      { sent: [] },
      {
        user: 'r',
        room: 'r',
        auth: 'r',
        uid: 'uid-reader',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await room.webSocketMessage(
      reader,
      JSON.stringify({ type: 'stopHuddle', room: 'r', auth: 'r' }),
    );
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');

    const writer = makeFakeWs(
      { sent: [] },
      {
        user: 'w',
        room: 'r',
        auth: 'r',
        uid: 'uid-writer',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await room.webSocketMessage(
      writer,
      JSON.stringify({ type: 'stopHuddle', room: 'r', auth: 'r' }),
    );
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
  });

  it('keeps a private room when its writer sends the view-only token', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    const { state } = makeWsAwareState('private-view-token', record, []);
    const room = new RoomDO(state, makeEnv());
    const ws = makeFakeWs({ sent: [] }, {
      user: 'writer', room: 'r', auth: 'r',
      uid: 'uid-writer', sessionExp: FUTURE_SESSION_EXP,
    });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'stopHuddle', room: 'r', auth: '0' }),
    );
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
  });

  it('requires the room token for a public room even when the socket has a user identity', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.snapshot, 'SAVE']]),
    };
    const { state } = makeWsAwareState('public-user-delete', record, []);
    const room = new RoomDO(state, { ...makeEnv(), ETHERCALC_KEY: 'test-key' });
    const ws = makeFakeWs({ sent: [] }, {
      user: 'user', room: 'r', auth: 'wrong-token',
      uid: 'uid-writer', sessionExp: FUTURE_SESSION_EXP,
    });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'stopHuddle', room: 'r', auth: 'wrong-token' }),
    );
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
  });

  it('keeps a keyed Sandstorm room when the socket lacks modify permission', async () => {
    const record: FakeStorageRecord = {
      map: new Map([[STORAGE_KEYS.snapshot, 'SAVE']]),
    };
    const { state } = makeWsAwareState('sandstorm-viewer-delete', record, []);
    const room = new RoomDO(state, {
      ...makeEnv(), ETHERCALC_KEY: 'test-key', ETHERCALC_SANDSTORM: '1',
    });
    const token = await computeAuth('test-key', 'r');
    const ws = makeFakeWs({ sent: [] }, {
      user: 'viewer', room: 'r', auth: token, sandstormModify: false,
    });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'stopHuddle', room: 'r', auth: token }),
    );
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
  });

  it('forwards the sender uid to a public submitform formdata sibling', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const siblingInits: RequestInit[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) =>
          ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            async fetch(_url: string, init?: RequestInit) {
              if (init) siblingInits.push(init);
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const { state } = makeWsAwareState('ws-priv-4', record, []);
    const room = new RoomDO(state, env);
    const writer = makeFakeWs(
      { sent: [] },
      {
        user: 'w',
        room: 'mysheet',
        auth: 'mysheet',
        uid: 'uid-writer',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await room.webSocketMessage(
      writer,
      JSON.stringify({
        type: 'execute',
        room: 'mysheet',
        user: 'w',
        auth: 'mysheet',
        cmdstr: 'submitform\rset B1 value n 7',
      }),
    );
    expect(siblingInits).toHaveLength(1);
    expect(new Headers(siblingInits[0]?.headers).get('X-EC-Uid')).toBe(
      'uid-writer',
    );
  });
  it('swallows a sibling fetch error during submitform', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const env: Env = {
      ROOM: {
        idFromName: (name: string) =>
          ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            async fetch() {
              throw new Error('sibling DO down');
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const { state } = makeWsAwareState('ws-submitform-err', record, []);
    const room = new RoomDO(state, env);
    const writer = makeFakeWs(
      { sent: [] },
      {
        user: 'w',
        room: 'mysheet',
        auth: 'mysheet',
        uid: 'uid-writer',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await expect(
      room.webSocketMessage(
        writer,
        JSON.stringify({
          type: 'execute',
          room: 'mysheet',
          user: 'w',
          auth: 'mysheet',
          cmdstr: 'submitform\rset B1 value n 7',
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it('drops submitform frames from private rooms before sibling write', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const siblingInits: RequestInit[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) =>
          ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            async fetch(_url: string, init?: RequestInit) {
              if (init) siblingInits.push(init);
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const { state } = makeWsAwareState('ws-priv-5', record, []);
    const room = new RoomDO(state, env);
    const writer = makeFakeWs(
      { sent: [] },
      {
        user: 'w',
        room: 'mysheet',
        auth: 'mysheet',
        uid: 'uid-writer',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await room.webSocketMessage(
      writer,
      JSON.stringify({
        type: 'execute',
        room: 'mysheet',
        user: 'w',
        auth: 'mysheet',
        cmdstr: 'submitform\rset B1 value n 7',
      }),
    );
    expect(siblingInits).toHaveLength(0);
  });

  it('drops submitform frames from public viewers before sibling write', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const siblingInits: RequestInit[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) =>
          ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            async fetch(_url: string, init?: RequestInit) {
              if (init) siblingInits.push(init);
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const { state } = makeWsAwareState('ws-pub-viewer-submitform', record, []);
    const room = new RoomDO(state, env);
    const viewer = makeFakeWs(
      { sent: [] },
      { user: 'viewer', room: 'mysheet', auth: '0' },
    );
    await room.webSocketMessage(
      viewer,
      JSON.stringify({
        type: 'execute',
        room: 'mysheet',
        user: 'viewer',
        auth: '0',
        cmdstr: 'submitform\rset B1 value n 7',
      }),
    );
    expect(siblingInits).toHaveLength(0);
  });

  it('drops submitform frames when access metadata is malformed', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.metaAccess, 'reserved');
    const siblingInits: RequestInit[] = [];
    const env: Env = {
      ROOM: {
        idFromName: (name: string) =>
          ({ toString: () => name }) as DurableObjectId,
        get: () =>
          ({
            async fetch(_url: string, init?: RequestInit) {
              if (init) siblingInits.push(init);
              return new Response('', { status: 202 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const { state } = makeWsAwareState('ws-malformed-access', record, []);
    const room = new RoomDO(state, env);
    const writer = makeFakeWs(
      { sent: [] },
      { user: 'w', room: 'mysheet', auth: 'mysheet' },
    );
    await room.webSocketMessage(
      writer,
      JSON.stringify({
        type: 'execute',
        room: 'mysheet',
        user: 'w',
        auth: 'mysheet',
        cmdstr: 'submitform\rset B1 value n 7',
      }),
    );
    expect(siblingInits).toHaveLength(0);
  });

  it('closes an expired peer instead of broadcasting private data', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const expiredLog: FakeWsLog = { sent: [] };
    const expiredPeer = makeFakeWs(expiredLog, {
      user: 'w',
      room: 'r',
      auth: 'r',
      uid: 'uid-writer',
      sessionExp: Date.now() - 1,
    });
    const { state } = makeWsAwareState('ws-expired-peer', record, [expiredPeer]);
    const room = new RoomDO(state, makeEnv());
    const sender = makeFakeWs(
      { sent: [] },
      {
        user: 'owner',
        room: 'r',
        auth: 'r',
        uid: 'uid-owner',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await room.webSocketMessage(
      sender,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'owner',
        auth: 'r',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(expiredLog.closed).toBe(true);
    expect(expiredLog.sent).toEqual([]);
  });

  it('closes a revoked idle peer instead of broadcasting private data', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const token = sessionFor('uid-reader');
    const revokedLog: FakeWsLog = { sent: [] };
    const revokedPeer = makeFakeWs(revokedLog, {
      user: 'reader',
      room: 'r',
      auth: 'r',
      uid: 'uid-reader',
      sessionExp: FUTURE_SESSION_EXP,
      session: token,
    });
    const { state } = makeWsAwareState('ws-revoked-peer', record, [
      revokedPeer,
    ]);
    const env = withSessionAuth(
      { ROOM: {} as DurableObjectNamespace },
      new Set([token]),
    );
    const sender = makeFakeWs(
      { sent: [] },
      {
        user: 'owner',
        room: 'r',
        auth: 'r',
        uid: 'uid-owner',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await new RoomDO(state, env).webSocketMessage(
      sender,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'owner',
        auth: 'r',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(revokedLog.closed).toBe(true);
    expect(revokedLog.sent).toEqual([]);
  });

  /**
   * `AuthDO` is a deployment-wide singleton (`idFromName('auth')`), so a
   * private room that re-verified every peer on every frame would turn one
   * chatty room into a global login outage: `1 + peers` subrequests per
   * frame, at the room's message-rate ceiling. The isolate-local memo
   * collapses that to one verification per distinct token per TTL.
   */
  it('verifies each peer session once per TTL, not once per peer per frame', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const verifications: string[] = [];
    const readerToken = sessionFor('uid-reader');
    // A second owner device: distinct token, same read-capable identity.
    const deviceToken = sessionFor('uid-owner', FUTURE_SESSION_EXP - 1);
    const ownerToken = sessionFor('uid-owner');
    const readerLog: FakeWsLog = { sent: [] };
    const deviceLog: FakeWsLog = { sent: [] };
    const peers = [
      makeFakeWs(readerLog, {
        user: 'reader',
        room: 'r',
        auth: 'r',
        uid: 'uid-reader',
        sessionExp: FUTURE_SESSION_EXP,
        session: readerToken,
      }),
      makeFakeWs(deviceLog, {
        user: 'owner-phone',
        room: 'r',
        auth: 'r',
        uid: 'uid-owner',
        sessionExp: FUTURE_SESSION_EXP - 1,
        session: deviceToken,
      }),
    ];
    const { state } = makeWsAwareState('ws-verify-memo', record, peers);
    const env = withSessionAuth(
      { ROOM: {} as DurableObjectNamespace },
      new Set(),
      verifications,
    );
    const room = new RoomDO(state, env);
    const sender = makeFakeWs(
      { sent: [] },
      {
        user: 'owner',
        room: 'r',
        auth: 'r',
        uid: 'uid-owner',
        sessionExp: FUTURE_SESSION_EXP,
        session: ownerToken,
      },
    );
    for (const value of ['1', '2', '3']) {
      await room.webSocketMessage(
        sender,
        JSON.stringify({
          type: 'execute',
          room: 'r',
          user: 'owner',
          auth: 'r',
          cmdstr: `set A1 value n ${value}`,
        }),
      );
    }
    // Three frames x (sender + two peers) would be nine round trips.
    expect([...verifications].sort()).toEqual(
      [ownerToken, readerToken, deviceToken].sort(),
    );
    // Memoized authorization still delivers to both authorized peers.
    expect(readerLog.sent).toHaveLength(3);
    expect(deviceLog.sent).toHaveLength(3);
    expect(readerLog.closed).toBeUndefined();
  });

  it('re-verifies a session once the memo entry ages past its TTL', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const verifications: string[] = [];
    const token = sessionFor('uid-reader');
    const { state } = makeWsAwareState('ws-verify-ttl', record, []);
    const env = withSessionAuth(
      { ROOM: {} as DurableObjectNamespace },
      new Set(),
      verifications,
    );
    const room = new RoomDO(state, env);
    const reader = makeFakeWs(
      { sent: [] },
      {
        user: 'reader',
        room: 'r',
        auth: 'r',
        uid: 'uid-reader',
        sessionExp: FUTURE_SESSION_EXP,
        session: token,
      },
    );
    const frame = JSON.stringify({ type: 'ask.log', room: 'r' });
    const realNow = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    try {
      await room.webSocketMessage(reader, frame);
      await room.webSocketMessage(reader, frame);
      expect(verifications).toEqual([token]);
      // 3s TTL bounds how long a revocation can go unnoticed by a room.
      now.mockReturnValue(realNow + 3_000);
      await room.webSocketMessage(reader, frame);
      expect(verifications).toEqual([token, token]);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the oldest memo entry once the retention cap is exceeded', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const verifications: string[] = [];
    const { state } = makeWsAwareState('ws-verify-cap', record, []);
    const env = withSessionAuth(
      { ROOM: {} as DurableObjectNamespace },
      new Set(),
      verifications,
    );
    const room = new RoomDO(state, env);
    const frame = JSON.stringify({ type: 'ask.log', room: 'r' });
    // One socket per distinct token; `sessionExp` must match the token so
    // the attachment agrees with the verified principal.
    const sockets = Array.from({ length: 257 }, (_unused, index) => {
      const exp = FUTURE_SESSION_EXP - index;
      return makeFakeWs(
        { sent: [] },
        {
          user: `reader-${index}`,
          room: 'r',
          auth: 'r',
          uid: 'uid-reader',
          sessionExp: exp,
          session: sessionFor('uid-reader', exp),
        },
      );
    });
    for (const socket of sockets) await room.webSocketMessage(socket, frame);
    expect(verifications).toHaveLength(257);
    // The 257th token evicted the first; the newest is still memoized.
    await room.webSocketMessage(sockets[0]!, frame);
    await room.webSocketMessage(sockets[256]!, frame);
    expect(verifications).toHaveLength(258);
    expect(verifications[257]).toBe(sessionFor('uid-reader', FUTURE_SESSION_EXP));
  });

  /** A private room, one socket per token age; `wake()` builds a fresh instance. */
  function makePrivateRoomWithPeers(count: number, env: Env) {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const socket = (log: FakeWsLog, sessionExp: number): WebSocket =>
      makeFakeWs(log, { user: 'u', room: 'r', auth: 'r', uid: 'uid-owner', sessionExp });
    const logs = Array.from({ length: count }, (): FakeWsLog => ({ sent: [] }));
    const peers = logs.map((log, index) => socket(log, FUTURE_SESSION_EXP - 1 - index));
    const { state } = makeWsAwareState('ws-peer-rounds', record, peers);
    const sender = socket({ sent: [] }, FUTURE_SESSION_EXP);
    return {
      state,
      logs,
      peers,
      wake: () => new RoomDO(state, env),
      relay: (room: RoomDO) =>
        room.webSocketMessage(
          sender,
          JSON.stringify({ type: 'ecell', room: 'r', user: 'u', ecell: 'A1' }),
        ),
    };
  }

  it('verifies a signed-out peer once, across a burst and a hibernation', async () => {
    const tokens = Array.from({ length: 300 }, (_unused, index) =>
      sessionFor('uid-owner', FUTURE_SESSION_EXP - 1 - index),
    );
    const verifications: string[] = [];
    const { logs, peers, wake, relay } = makePrivateRoomWithPeers(
      tokens.length,
      withSessionAuth({ ROOM: {} as DurableObjectNamespace }, new Set(tokens), verifications),
    );
    peers[0]!.serializeAttachment({
      ...(peers[0]!.deserializeAttachment() as object),
      rateMessageCount: 7,
    });
    const room = wake();
    await Promise.all([relay(room), relay(room), relay(room)]);
    await relay(room);
    expect(verifications.filter((token) => token !== sessionFor('uid-owner'))).toEqual(tokens);
    expect(logs.every((log) => log.closeReason === 'Session invalid')).toBe(true);
    expect(logs[0]!.serializedAttachment).toMatchObject({ sessionExp: 0, rateMessageCount: 7 });

    verifications.length = 0;
    await relay(wake());
    expect(verifications).toEqual([sessionFor('uid-owner')]);
    expect(logs.every((log) => log.sent.length === 0)).toBe(true);
  });

  it('closes a signed-out peer whose attachment cannot be rewritten', async () => {
    const { logs, peers, wake, relay } = makePrivateRoomWithPeers(
      1,
      withSessionAuth(
        { ROOM: {} as DurableObjectNamespace },
        new Set([sessionFor('uid-owner', FUTURE_SESSION_EXP - 1)]),
      ),
    );
    peers[0]!.serializeAttachment = () => {
      throw new Error('attachment unavailable');
    };
    await relay(wake());
    expect(logs[0]).toMatchObject({ sent: [], closeReason: 'Session invalid' });
  });

  it('keeps relaying after a peer re-check failed', async () => {
    const { state, logs, wake, relay } = makePrivateRoomWithPeers(1, makeEnv());
    const room = wake();
    const get = vi.spyOn(state.storage, 'get').mockImplementation((async (key: unknown) => {
      if (Array.isArray(key)) throw new Error('storage unavailable');
      return undefined;
    }) as typeof state.storage.get);
    mockExportCell.mockReturnValueOnce({ formula: 'sendemail a@example.test s b' });
    await expect(
      room.fetch(new Request('https://do/_do/fire-trigger?cell=A1', { method: 'POST' })),
    ).rejects.toThrow('storage unavailable');
    get.mockRestore();
    await relay(room);
    expect(logs[0]!.sent).toHaveLength(1);
  });

  it('keeps relaying after a peer verification that is never answered', async () => {
    const env = makeEnv();
    const auth = env.AUTH!.get({} as DurableObjectId);
    let calls = 0;
    const { logs, wake, relay } = makePrivateRoomWithPeers(1, {
      ...env,
      AUTH: {
        idFromName: () => ({}),
        get: () => ({
          // AuthDO hears about the sender first and the peer second.
          fetch: (input: string, init: RequestInit) =>
            (calls += 1) === 2 ? new Promise(() => {}) : auth.fetch(input, init),
        }),
      } as unknown as DurableObjectNamespace,
    });
    const room = wake();
    vi.useFakeTimers();
    try {
      void relay(room);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
      const next = relay(room);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(calls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await next;
      expect(logs[0]!.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed when a private peer attachment cannot deserialize', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const peerLog: FakeWsLog = { sent: [] };
    const opaquePeer = {
      send(data: string) {
        peerLog.sent.push(data);
      },
      close() {
        peerLog.closed = true;
      },
      deserializeAttachment() {
        throw new Error('attachment corrupt');
      },
    } as unknown as WebSocket;
    const { state } = makeWsAwareState('ws-corrupt-peer', record, [opaquePeer]);
    const room = new RoomDO(state, makeEnv());
    const sender = makeFakeWs(
      { sent: [] },
      {
        user: 'owner',
        room: 'r',
        auth: 'r',
        uid: 'uid-owner',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await room.webSocketMessage(
      sender,
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'owner',
        auth: 'r',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(peerLog.closed).toBe(true);
    expect(peerLog.sent).toEqual([]);
  });

  it('closes a session that expires between dispatch and direct reply', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshot, 'private-save');
    const { state } = makeWsAwareState('ws-expire-mid-frame', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, {
      user: 'w',
      room: 'r',
      auth: 'r',
      uid: 'uid-writer',
      sessionExp: 1,
    });
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValue(1);
    try {
      await room.webSocketMessage(
        ws,
        JSON.stringify({ type: 'ask.log', room: 'r', user: 'w' }),
      );
    } finally {
      now.mockRestore();
    }
    expect(log.closed).toBe(true);
    expect(log.sent).toEqual([]);
  });

  it('closes an expired peer before broadcasting a sheet command', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const peerLog: FakeWsLog = { sent: [] };
    const expiredPeer = makeFakeWs(peerLog, {
      user: 'w',
      room: 'r',
      auth: 'r',
      uid: 'uid-writer',
      sessionExp: Date.now() - 1,
    });
    const { state } = makeWsAwareState('ws-expired-submitform-peer', record, [
      expiredPeer,
    ]);
    const room = new RoomDO(state, makeEnv());
    const sender = makeFakeWs(
      { sent: [] },
      {
        user: 'owner',
        room: 'r',
        auth: 'r',
        uid: 'uid-owner',
        sessionExp: FUTURE_SESSION_EXP,
      },
    );
    await room.webSocketMessage(
      sender,
      JSON.stringify({ type: 'execute', room: 'r', user: 'owner', auth: 'r', cmdstr: 'set A1 value n 1' }),
    );
    expect(peerLog.closed).toBe(true);
    expect(peerLog.sent).toEqual([]);
  });
});

describe('RoomDO — POST /_do/init-private (Phase A)', () => {

  it('initializes an empty DO atomically with the private access trio', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-1', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({
          snapshot: 'SAVE',
          acl: PRIVATE_ACL,
          group: 'group-1',
        }),
      }),
    );
    expect(res.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
    expect(record.map.get(STORAGE_KEYS.metaGroup)).toBe('group-1');
    expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toEqual(
      expect.any(Number),
    );
  });

  it('rejects oversized private-room snapshots before creating ACL state', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-oversized', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({
          snapshot:
            'socialcalc:version:1.5\nsheet:c:702:r:1048576:tvf:1\n',
          acl: PRIVATE_ACL,
        }),
      }),
    );
    expect(res.status).toBe(413);
    expect(record.map.size).toBe(0);
  });

  it.each([
    ['reader is not a string', { ...PRIVATE_ACL, readers: ['uid-reader', 7] }],
    ['reader is empty', { ...PRIVATE_ACL, readers: [''] }],
    ['writer is not a string', { ...PRIVATE_ACL, writers: [{ uid: 'x' }] }],
    ['writer is empty', { ...PRIVATE_ACL, writers: ['uid-writer', ''] }],
    ['readers is not an array', { ...PRIVATE_ACL, readers: 'uid-reader' }],
    ['writers is missing', { owner: 'uid-owner', readers: [] }],
    ['owner is empty', { ...PRIVATE_ACL, owner: '' }],
    ['owner is not a string', { ...PRIVATE_ACL, owner: 42 }],
  ])('rejects a malformed private ACL: %s', async (_label, acl) => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-bad-acl', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ snapshot: 'SAVE', acl }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('init-private body.acl is malformed');
    expect(record.map.size).toBe(0);
  });

  it('accepts empty reader and writer lists (owner-only room)', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-owner-only', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({
          snapshot: 'SAVE',
          acl: { owner: 'uid-owner', readers: [], writers: [] },
        }),
      }),
    );
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('OK');
  });

  it('pins the remaining init-private rejection bodies', async () => {
    const post = async (
      body: string,
      headers: Record<string, string> = { 'X-EC-Uid': 'uid-owner' },
    ): Promise<Response> =>
      new RoomDO(
        makeState(`init-body-${Math.random()}`, { map: new Map() }),
        makeEnv(),
      ).fetch(
        new Request('https://do/_do/init-private', {
          method: 'POST',
          headers,
          body,
        }),
      );

    const anonymous = await post(JSON.stringify({ snapshot: '', acl: PRIVATE_ACL }), {});
    expect(anonymous.status).toBe(403);
    expect(await anonymous.text()).toBe('Forbidden');

    const malformedJson = await post('{');
    expect(malformedJson.status).toBe(400);
    expect(await malformedJson.text()).toBe('init-private body must be valid JSON');

    const notObject = await post('"nope"');
    expect(notObject.status).toBe(400);
    expect(await notObject.text()).toBe('init-private body must be an object');

    const badSnapshot = await post(JSON.stringify({ snapshot: 5, acl: PRIVATE_ACL }));
    expect(badSnapshot.status).toBe(400);
    expect(await badSnapshot.text()).toBe(
      'init-private body.snapshot must be string',
    );

    const tooMuchFormula = await post(
      JSON.stringify({ snapshot: 'cell:A1:vtf:n:15:1+2+3+4+5', acl: PRIVATE_ACL }),
    );
    expect(tooMuchFormula.status).toBe(413);
    expect(await tooMuchFormula.text()).toBe('init-private snapshot exceeds sheet limits');

    const badGroup = await post(
      JSON.stringify({ snapshot: 'SAVE', acl: PRIVATE_ACL, group: 9 }),
    );
    expect(badGroup.status).toBe(400);
    expect(await badGroup.text()).toBe('init-private body.group must be string');

    const notOwner = await post(
      JSON.stringify({
        snapshot: 'SAVE',
        acl: { owner: 'uid-someone-else', readers: [], writers: [] },
      }),
    );
    expect(notOwner.status).toBe(403);
    expect(await notOwner.text()).toBe('Forbidden');
  });

  it('stores a chunked private snapshot with its access metadata', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-large', record), makeEnv());
    const snapshot = 'x'.repeat(SNAPSHOT_CHUNK_BYTES + 1);
    const created = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ snapshot, acl: PRIVATE_ACL }),
      }),
    );
    expect(created.status).toBe(201);

    expect(record.map.get(STORAGE_KEYS.snapshotMeta)).toEqual({ chunks: 2, bytes: SNAPSHOT_CHUNK_BYTES + 1 });
    expect(record.map.get(snapshotChunkKey(0))).toBe('x'.repeat(SNAPSHOT_CHUNK_BYTES));
    expect(record.map.get(snapshotChunkKey(1))).toBe('x');
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
  });

  it('invalidates warm public access metadata after private initialization', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-warm-cache', record), makeEnv());

    // This seeds #accessMeta with an empty/public storage read in the same
    // DO instance that will perform the legitimate metadata mutation below.
    expect(
      (await room.fetch(new Request('https://do/_do/access'))).status,
    ).toBe(200);
    const init = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ snapshot: 'SAVE', acl: PRIVATE_ACL }),
      }),
    );
    expect(init.status).toBe(201);

    const anonRead = await room.fetch(new Request('https://do/_do/snapshot'));
    const ownerRead = await room.fetch(
      new Request('https://do/_do/snapshot', {
        headers: { 'X-EC-Uid': 'uid-owner' },
      }),
    );
    expect(anonRead.status).toBe(403);
    expect(ownerRead.status).toBe(200);
  });

  it('immediately authorizes the owner and denies strangers', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-2', record), makeEnv());
    await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ snapshot: 'SAVE', acl: PRIVATE_ACL }),
      }),
    );
    const ownerRead = await room.fetch(
      new Request('https://do/_do/snapshot', {
        headers: { 'X-EC-Uid': 'uid-owner' },
      }),
    );
    const anonRead = await room.fetch(new Request('https://do/_do/snapshot'));
    expect(ownerRead.status).toBe(200);
    expect(anonRead.status).toBe(403);
  });

  it('returns 409 when any storage key exists and writes nothing', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(chatKey(0), 'existing');
    const room = new RoomDO(makeState('init-3', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ snapshot: 'SAVE', acl: PRIVATE_ACL }),
      }),
    );
    expect(res.status).toBe(409);
    expect(record.map.size).toBe(1);
    expect(record.map.has(STORAGE_KEYS.metaAccess)).toBe(false);
  });

  it('requires a trusted uid that owns the supplied acl', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-4', record), makeEnv());
    const noUid = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        body: JSON.stringify({ snapshot: '', acl: PRIVATE_ACL }),
      }),
    );
    const wrongOwner = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-intruder' },
        body: JSON.stringify({ snapshot: '', acl: PRIVATE_ACL }),
      }),
    );
    expect(noUid.status).toBe(403);
    expect(wrongOwner.status).toBe(403);
    expect(record.map.size).toBe(0);
  });

  it('rejects malformed bodies and malformed ACLs', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-5', record), makeEnv());
    const bodies = [
      '{',
      JSON.stringify({ snapshot: 7, acl: PRIVATE_ACL }),
      JSON.stringify({
        snapshot: '',
        acl: { owner: 'uid-owner', readers: 'x', writers: [] },
      }),
      JSON.stringify({ snapshot: '', acl: PRIVATE_ACL, group: 7 }),
      '7',
      JSON.stringify({ snapshot: '' }),
    ];
    for (const body of bodies) {
      const res = await room.fetch(
        new Request('https://do/_do/init-private', {
          method: 'POST',
          headers: { 'X-EC-Uid': 'uid-owner' },
          body,
        }),
      );
      expect(res.status).toBe(400);
    }
    expect(record.map.size).toBe(0);
  });

  it('keeps a tombstoned private room non-reinitializable', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const room = new RoomDO(makeState('init-6', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ snapshot: 'SAVE', acl: PRIVATE_ACL }),
      }),
    );
    expect(res.status).toBe(409);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
  });
});

describe('RoomDO — response contracts', () => {
  function makeRoom(record: FakeStorageRecord = { map: new Map() }): {
    room: RoomDO;
    record: FakeStorageRecord;
  } {
    return {
      room: new RoomDO(makeState(`contract-${Math.random()}`, record), makeEnv()),
      record,
    };
  }

  it('pins the private-gate and malformed-request bodies', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const { room } = makeRoom(record);
    const denied = await room.fetch(new Request('https://do/_do/snapshot'));
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe('Forbidden');

    const { room: publicRoom } = makeRoom();
    // `%` alone is an invalid percent escape, so decodeURIComponent throws.
    const badCell = await publicRoom.fetch(
      new Request('https://do/_do/cells/%'),
    );
    expect(badCell.status).toBe(400);
    expect(await badCell.text()).toBe('Bad Request');
  });

  it('pins the rename and clone refusal bodies on private rooms', async () => {
    const renameRecord: FakeStorageRecord = { map: new Map() };
    markPrivate(renameRecord);
    renameRecord.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    const rename = await new RoomDO(
      makeState('contract-rename', renameRecord),
      makeEnv(),
    ).fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ to: 'target' }),
      }),
    );
    expect(rename.status).toBe(409);
    expect(await rename.text()).toBe('Private room rename is not supported');

    const cloneRecord: FakeStorageRecord = { map: new Map() };
    markPrivate(cloneRecord);
    cloneRecord.map.set(STORAGE_KEYS.snapshot, 'SAVE');
    const clone = await new RoomDO(
      makeState('contract-clone', cloneRecord),
      makeEnv(),
    ).fetch(
      new Request('https://do/_do/clone', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ to: 'target' }),
      }),
    );
    expect(clone.status).toBe(409);
    expect(await clone.text()).toBe('Private room clone is not supported');
  });

  it('pins the rename/clone validation bodies', async () => {
    const { room } = makeRoom();
    const rename = await room.fetch(
      new Request('https://do/_do/rename', {
        method: 'POST',
        body: JSON.stringify({ to: '' }),
      }),
    );
    expect(rename.status).toBe(400);
    expect(await rename.text()).toBe('rename body must be {to: string}');

    const { room: cloneRoom } = makeRoom();
    const clone = await cloneRoom.fetch(
      new Request('https://do/_do/clone', {
        method: 'POST',
        body: JSON.stringify({ to: 5 }),
      }),
    );
    expect(clone.status).toBe(400);
    expect(await clone.text()).toBe('clone body must be {to: string}');
  });

  it('pins the legacy websocket upgrade refusals', async () => {
    const { room } = makeRoom();
    const noUpgrade = await room.fetch(
      new Request('https://do/_do/legacy-ws'),
    );
    expect(noUpgrade.status).toBe(426);
    expect(await noUpgrade.text()).toBe('Expected Upgrade: websocket');

    const peers = Array.from({ length: 128 }, () => makeFakeWs({ sent: [] }));
    const { state } = makeWsAwareState('contract-cap', { map: new Map() }, peers);
    const capped = await new RoomDO(state, makeEnv()).fetch(
      new Request('https://do/_do/legacy-ws', {
        headers: { Upgrade: 'websocket' },
      }),
    );
    expect(capped.status).toBe(503);
    expect(await capped.text()).toBe('Too many connections');
  });

  it('pins the init-private conflict body on an occupied room', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.snapshot, 'existing');
    const room = new RoomDO(makeState('contract-occupied', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': 'uid-owner' },
        body: JSON.stringify({ snapshot: 'SAVE', acl: PRIVATE_ACL }),
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('Room already exists');
  });
});

describe('RoomDO — attachment-derived decisions', () => {
  const KEY = 'ws-secret';

  async function keyedRoom(): Promise<{
    room: RoomDO;
    record: FakeStorageRecord;
    auth: string;
  }> {
    const record: FakeStorageRecord = { map: new Map() };
    const { state } = makeWsAwareState('keyed', record, []);
    const env: Env = { ...makeEnv(), ETHERCALC_KEY: KEY };
    return { room: new RoomDO(state, env), record, auth: await computeAuth(KEY, 'r') };
  }

  it('falls back to the handshake auth when a frame omits or malforms its own', async () => {
    const omitted = await keyedRoom();
    await omitted.room.webSocketMessage(
      makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: omitted.auth }),
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'u',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(omitted.record.map.get(logKey(0))).toBe('set A1 value n 1');

    // A frame carrying its OWN (wrong) auth must not borrow the handshake's.
    const wrong = await keyedRoom();
    await wrong.room.webSocketMessage(
      makeFakeWs({ sent: [] }, { user: 'u', room: 'r', auth: wrong.auth }),
      JSON.stringify({
        type: 'execute',
        room: 'r',
        user: 'u',
        auth: 'not-the-hmac',
        cmdstr: 'set A1 value n 1',
      }),
    );
    expect(wrong.record.map.has(logKey(0))).toBe(false);
  });

  it('applies the same auth fallback to legacy socket.io frames', async () => {
    const omitted = await keyedRoom();
    const payload = {
      type: 'execute',
      room: 'r',
      user: 'u',
      cmdstr: 'set A1 value n 1',
    };
    await omitted.room.webSocketMessage(
      makeFakeWs(
        { sent: [] },
        { user: 'u', room: 'r', auth: omitted.auth, legacy: true },
      ),
      `5:::${JSON.stringify({ name: 'data', args: [payload] })}`,
    );
    expect(omitted.record.map.get(logKey(0))).toBe('set A1 value n 1');

    const wrong = await keyedRoom();
    await wrong.room.webSocketMessage(
      makeFakeWs(
        { sent: [] },
        { user: 'u', room: 'r', auth: wrong.auth, legacy: true },
      ),
      `5:::${JSON.stringify({
        name: 'data',
        args: [{ ...payload, auth: 'not-the-hmac' }],
      })}`,
    );
    expect(wrong.record.map.has(logKey(0))).toBe(false);
  });

  it('starts a fresh per-socket window when the attachment rate state is unusable', async () => {
    // A crafted attachment must never grant a bigger allowance than a
    // fresh socket: whatever we claim, the 301st frame still closes us.
    for (const rate of [
      { rateWindowStartedAt: 'soon', rateMessageCount: -1_000_000 },
      { rateWindowStartedAt: Number.NaN, rateMessageCount: Number.NaN },
      { rateWindowStartedAt: Date.now() + 60_000, rateMessageCount: -5 },
    ]) {
      const record: FakeStorageRecord = { map: new Map() };
      const { state } = makeWsAwareState('rate-reset', record, []);
      const room = new RoomDO(state, makeEnv());
      const log: FakeWsLog = { sent: [] };
      const ws = makeFakeWs(log, { user: 'a', room: 'r', auth: 'h', ...rate });
      for (let index = 0; index <= 300; index++) {
        await room.webSocketMessage(ws, '{}');
      }
      expect(log.closeReason, JSON.stringify(rate)).toBe('Message rate exceeded');
    }
  });

  it('treats a window that has exactly elapsed as a new one', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const record: FakeStorageRecord = { map: new Map() };
      const { state } = makeWsAwareState('rate-edge', record, []);
      const room = new RoomDO(state, makeEnv());
      const log: FakeWsLog = { sent: [] };
      const ws = makeFakeWs(log, {
        user: 'a',
        room: 'r',
        auth: 'h',
        // 300 frames already used, window opened exactly 10s ago.
        rateWindowStartedAt: start - 10_000,
        rateMessageCount: 300,
      });
      await room.webSocketMessage(ws, '{}');
      expect(log.closed).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it('closes a private socket that carries a uid but no session token', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const { state } = makeWsAwareState('private-no-session', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    const ws = {
      send(data: string) {
        log.sent.push(data);
      },
      serializeAttachment() {},
      deserializeAttachment() {
        return {
          user: 'owner',
          room: 'r',
          auth: 'r',
          uid: 'uid-owner',
          sessionExp: FUTURE_SESSION_EXP,
        };
      },
      close(code?: number, reason?: string) {
        log.closed = true;
        if (code !== undefined) log.closeCode = code;
        if (reason !== undefined) log.closeReason = reason;
      },
    } as unknown as WebSocket;

    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'ask.log', room: 'r', user: 'owner' }),
    );

    expect(log.sent).toEqual([]);
    expect(log.closeReason).toBe('Session invalid');
  });

  it('closes a private socket whose verified principal does not match its attachment', async () => {
    for (const mismatch of [
      { uid: 'uid-someone-else', sessionExp: FUTURE_SESSION_EXP },
      { uid: 'uid-reader', sessionExp: FUTURE_SESSION_EXP - 1 },
    ]) {
      const record: FakeStorageRecord = { map: new Map() };
      markPrivate(record);
      const { state } = makeWsAwareState('private-mismatch', record, []);
      const room = new RoomDO(state, makeEnv());
      const log: FakeWsLog = { sent: [] };
      // The token encodes uid-reader with the canonical expiry; the
      // attachment claims something else.
      const ws = makeFakeWs(log, {
        user: 'reader',
        room: 'r',
        auth: 'r',
        session: sessionFor('uid-reader'),
        ...mismatch,
      });
      await room.webSocketMessage(
        ws,
        JSON.stringify({ type: 'ask.log', room: 'r', user: 'reader' }),
      );
      expect(log.sent, JSON.stringify(mismatch)).toEqual([]);
      expect(log.closeReason).toBe('Session invalid');
    }
  });

  it('lets an ACL writer send frames a reader may also send', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    markPrivate(record);
    const { state } = makeWsAwareState('private-writer', record, []);
    const room = new RoomDO(state, makeEnv());
    const log: FakeWsLog = { sent: [] };
    // `uid-writer` is in `writers` only — the read-or-write purpose is what
    // keeps its socket open.
    const ws = makeFakeWs(log, {
      user: 'writer',
      room: 'r',
      auth: 'r',
      uid: 'uid-writer',
      sessionExp: FUTURE_SESSION_EXP,
      session: sessionFor('uid-writer'),
    });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: 'ask.log', room: 'r', user: 'writer' }),
    );
    expect(log.closed).toBeUndefined();
    expect(log.sent).toHaveLength(1);
  });

  it('rejects init-private with a present-but-empty uid header', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('init-empty-uid', record), makeEnv());
    const res = await room.fetch(
      new Request('https://do/_do/init-private', {
        method: 'POST',
        headers: { 'X-EC-Uid': '' },
        body: JSON.stringify({ snapshot: 'SAVE', acl: PRIVATE_ACL }),
      }),
    );
    expect(res.status).toBe(403);
    expect(record.map.size).toBe(0);
  });
});

describe('RoomDO — save bodies in flight across the isolate', () => {
  // A full-size hold is 32 MiB. The test that stores one then walks every
  // code unit of that save, which exceeds Stryker's instrumented dry-run
  // timeout. The ceiling is the same comparison either way.
  const BUDGET = 8;

  beforeEach(() => {
    setSnapshotBytesInFlightLimit(BUDGET);
  });

  afterEach(() => {
    setSnapshotBytesInFlightLimit(MAX_SNAPSHOT_BYTES_IN_FLIGHT);
  });

  async function fillSnapshotBudget(): Promise<() => Promise<void>> {
    let finish!: () => void;
    const storing = new Promise<Response>((resolve) => {
      finish = () => resolve(new Response('OK', { status: 201 }));
    });
    let held!: () => void;
    const reached = new Promise<void>((resolve) => {
      held = resolve;
    });
    const other = withSnapshotBody(
      new Request('https://do/_do/snapshot', {
        method: 'PUT',
        body: new Uint8Array(BUDGET),
      }),
      () => {
        held();
        return storing;
      },
    );
    await reached;
    return async () => {
      finish();
      await other;
    };
  }

  async function expectBusy(res: Response): Promise<void> {
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('5');
    expect(await res.text()).toBe('Server is busy storing other saves');
  }

  it('PUT /_do/snapshot answers 503 instead of holding a save past the budget', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('budget-put', record), makeEnv());
    const put = () =>
      room.fetch(
        new Request('https://do/_do/snapshot', {
          method: 'PUT',
          body: 'socialcalc:version:1.5\nsheet:c:1:r:1:tvf:1\ncell:A1:t:hi',
        }),
      );
    const release = await fillSnapshotBudget();
    try {
      await expectBusy(await put());
      expect(record.map.size).toBe(0);
    } finally {
      await release();
    }
    expect((await put()).status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toContain('cell:A1:t:hi');
  });

  it('POST /_do/init-private draws on the same budget', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState('budget-init-private', record), makeEnv());
    const init = () =>
      room.fetch(
        new Request('https://do/_do/init-private', {
          method: 'POST',
          headers: { 'X-EC-Uid': 'uid-owner' },
          body: JSON.stringify({ snapshot: 'SAVE', acl: PRIVATE_ACL }),
        }),
      );
    const release = await fillSnapshotBudget();
    try {
      await expectBusy(await init());
      expect(record.map.size).toBe(0);
    } finally {
      await release();
    }
    expect((await init()).status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE');
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
  });

  it('keeps holding a save until it is stored', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const state = makeState('budget-held-while-storing', record);
    let stored!: () => void;
    const storing = new Promise<void>((resolve) => {
      stored = resolve;
    });
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blockConcurrencyWhile = state.blockConcurrencyWhile.bind(state);
    state.blockConcurrencyWhile = async <T>(cb: () => Promise<T>): Promise<T> => {
      entered();
      await storing;
      return blockConcurrencyWhile(cb);
    };
    const room = new RoomDO(state, makeEnv());
    const first = room.fetch(
      new Request('https://do/_do/snapshot', {
        method: 'PUT',
        body: ' '.repeat(BUDGET),
      }),
    );
    await reached;
    const otherRecord: FakeStorageRecord = { map: new Map() };
    const other = new RoomDO(makeState('budget-other-room', otherRecord), makeEnv());
    const put = () =>
      other.fetch(new Request('https://do/_do/snapshot', { method: 'PUT', body: 'NEW' }));
    await expectBusy(await put());
    expect(otherRecord.map.size).toBe(0);
    stored();
    expect((await first).status).toBe(201);
    expect((await put()).status).toBe(201);
    expect(otherRecord.map.get(STORAGE_KEYS.snapshot)).toBe('NEW');
  });

  it('replaces a managed child from the body it already parsed', async () => {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(
      makeState('budget-managed-child', record),
      makeEnvWithParentAccess(() =>
        Response.json({ isPrivate: true, canRead: true, canWrite: true })),
    );
    const write = (snapshot: string, mode: 'create' | 'replace') =>
      room.fetch(childSnapshotRequest('parent.1', { parent: 'parent', snapshot, mode }));
    expect((await write('SAVE-1', 'create')).status).toBe(201);
    const release = await fillSnapshotBudget();
    try {
      expect((await write('SAVE-2', 'replace')).status).toBe(201);
    } finally {
      await release();
    }
    expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('SAVE-2');
    expect(record.map.get(STORAGE_KEYS.metaParent)).toBe('parent');
  });
});

describe('RoomDO — crash-safe protected tombstone wipe (ANT-2026-VPNE3KL1)', () => {
  it('never calls deleteAll() during private TTL expiry and survives a mid-wipe crash', async () => {
    const record: FakeStorageRecord = { map: new Map(), alarm: null };
    markPrivate(record);
    record.map.set(STORAGE_KEYS.metaNextChildIndex, 3);
    record.map.set(STORAGE_KEYS.snapshot, 'PRIVATE-TOC');
    record.map.set(STORAGE_KEYS.metaUpdatedAt, 1);
    for (let i = 0; i < 40; i++) {
      record.map.set(logKey(i), `set A${i + 1} text t leaked-${i}`);
      record.map.set(auditKey(i), `audit-${i}`);
    }
    const state = makeState('crash-private', record);
    const deleteAllSpy = vi.spyOn(state.storage, 'deleteAll');
    const listSizes: number[] = [];
    const realList = state.storage.list.bind(state.storage) as (
      opts?: unknown,
    ) => Promise<Map<string, unknown>>;
    Object.assign(state.storage, {
      async list(opts?: unknown) {
        const res = await realList(opts);
        listSizes.push(res.size);
        return res;
      },
    });
    const realDelete = state.storage.delete.bind(state.storage) as (
      key: string | string[],
    ) => Promise<boolean | number>;
    let snapshotDropped = false;
    let deletesAfterSnapshot = 0;
    Object.assign(state.storage, {
      async delete(key: string | string[]) {
        if (snapshotDropped) {
          deletesAfterSnapshot += 1;
          // Simulate an OOM crash mid-wipe right after snapshot headers and
          // the first remaining page are dropped.
          if (deletesAfterSnapshot === 2) {
            throw new Error('simulated mid-wipe crash');
          }
        }
        const res = await realDelete(key);
        if (Array.isArray(key) && key.includes(STORAGE_KEYS.snapshot)) {
          snapshotDropped = true;
        }
        return res;
      },
    });

    const env: Env = {
      ROOM: {} as DurableObjectNamespace,
      ETHERCALC_EXPIRE: '60',
    };
    const room = new RoomDO(state, env);
    await expect(room.alarm()).rejects.toThrow('simulated mid-wipe crash');

    // Crash invariant: deleteAll() was NEVER invoked, every tombstone key
    // stayed on disk throughout, snapshot is already gone, and meta:updated_at
    // stayed stale so a retried alarm finishes cleanup.
    expect(deleteAllSpy).not.toHaveBeenCalled();
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
    expect(record.map.get(STORAGE_KEYS.metaGroup)).toBe('group-private');
    expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(3);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toBe(1);

    // Every log:* entry must already have been removed BEFORE snapshot headers
    // were dropped so #loadSpreadsheet() cannot resurrect deleted edits.
    expect(Array.from(record.map.keys()).some((k) => k.startsWith(STORAGE_KEYS.logPrefix))).toBe(false);

    // Anonymous /_do/access MUST still deny after the crash (simulating
    // a workbook child P.1 querying P after restart), and an owner CSV read
    // must observe an empty sheet rather than replayed log entries.
    const recovered = new RoomDO(makeState('crash-private', record), env);
    const anonAccess = await recovered.fetch(new Request('https://do/_do/access'));
    expect(await anonAccess.json()).toMatchObject({
      isPrivate: true,
      canRead: false,
      canWrite: false,
    });
    mockCreate.mockClear();
    const ownerCsv = await recovered.fetch(
      new Request('https://do/_do/csv', { headers: { 'X-EC-Uid': PRIVATE_ACL.owner } }),
    );
    expect(ownerCsv.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith({ log: [] });

    // Retried alarm completes cleanup with bounded page sizes (<= 16) and
    // refreshes meta:updated_at only after all data keys are gone.
    await recovered.alarm();
    expect(Math.max(...listSizes)).toBeLessThanOrEqual(16);
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual(PRIVATE_ACL);
    expect(record.map.get(STORAGE_KEYS.metaGroup)).toBe('group-private');
    expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(3);
    expect(record.map.get(STORAGE_KEYS.metaUpdatedAt)).toBeGreaterThan(1);
    for (const key of record.map.keys()) {
      expect(
        key === STORAGE_KEYS.metaAccess ||
          key === STORAGE_KEYS.metaAcl ||
          key === STORAGE_KEYS.metaGroup ||
          key === STORAGE_KEYS.metaNextChildIndex ||
          key === STORAGE_KEYS.metaUpdatedAt,
      ).toBe(true);
    }
  });

  it('never calls deleteAll() for parented, malformed-access, or ACL-only rooms', async () => {
    const cases: Array<[string, Array<[string, unknown]>]> = [
      ['parented child', [[STORAGE_KEYS.metaParent, 'parent-book']]],
      ['malformed access', [[STORAGE_KEYS.metaAccess, 'restricted']]],
      ['acl-only', [[STORAGE_KEYS.metaAcl, PRIVATE_ACL]]],
    ];
    for (const [label, entries] of cases) {
      const record: FakeStorageRecord = { map: new Map(), alarm: null };
      for (const [k, v] of entries) record.map.set(k, v);
      record.map.set(STORAGE_KEYS.snapshot, 'SAVE');
      record.map.set(STORAGE_KEYS.metaUpdatedAt, 1);
      const state = makeState(`protected-${label}`, record);
      const deleteAllSpy = vi.spyOn(state.storage, 'deleteAll');
      const room = new RoomDO(state, {
        ROOM: {} as DurableObjectNamespace,
        ETHERCALC_EXPIRE: '60',
      });
      await room.alarm();
      expect(deleteAllSpy, label).not.toHaveBeenCalled();
      expect(record.map.has(STORAGE_KEYS.snapshot), label).toBe(false);
      for (const [k, v] of entries) {
        expect(record.map.get(k), `${label}:${k}`).toEqual(v);
      }
    }
  });

  it('still calls deleteAll() for unparented public rooms (absent or explicit public access)', async () => {
    for (const explicitPublic of [false, true]) {
      const record: FakeStorageRecord = { map: new Map(), alarm: null };
      if (explicitPublic) record.map.set(STORAGE_KEYS.metaAccess, 'public');
      record.map.set(STORAGE_KEYS.snapshot, 'PUBLIC-SAVE');
      record.map.set(STORAGE_KEYS.metaUpdatedAt, 1);
      const state = makeState(`public-${explicitPublic}`, record);
      const deleteAllSpy = vi.spyOn(state.storage, 'deleteAll');
      const room = new RoomDO(state, {
        ROOM: {} as DurableObjectNamespace,
        ETHERCALC_EXPIRE: '60',
      });
      await room.alarm();
      expect(deleteAllSpy).toHaveBeenCalledOnce();
      expect(record.map.size).toBe(0);
    }
  });
});

it('retains the highest child allocation through a shorter workbook replacement', async () => {
  const record: FakeStorageRecord = {map:new Map()};
  const room = new RoomDO(makeState('book', record), makeEnv());
  for (const next of ['4','2','4.5','8']) {
    const result = await room.fetch(new Request('https://do/_do/snapshot?name=book', {
      method:'PUT', body:'snap', headers:{'X-EC-Next-Child':next},
    }));
    expect(result.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(next === '8' ? 8 : 4);
  }
});

it('uses a fresh second parent read for all checks arriving during the first read', async () => {
  const record: FakeStorageRecord = {map: new Map([[STORAGE_KEYS.metaParent,'book']])};
  let resolve!: (reply:Response) => void;
  const first = new Promise<Response>(r => {resolve = r;});
  let calls = 0;
  const room = new RoomDO(makeState('book.1',record), makeEnvWithParentAccess(() => {
    if (++calls === 1) return first;
    return Response.json({isPrivate:true,canRead:false,canWrite:false});
  }));
  const check = () => room.fetch(new Request('https://do/_do/access?name=book.1'));
  const before = check();
  await new Promise(r => setImmediate(r));
  const after = [check(),check(),check()];
  await new Promise(r => setImmediate(r));
  expect(calls).toBe(1);
  resolve(Response.json({isPrivate:false,canRead:true,canWrite:false}));
  expect(await (await before).json()).toMatchObject({canRead:true});
  for (const response of await Promise.all(after)) expect(await response.json()).toMatchObject({canRead:false});
  expect(calls).toBe(2);
  await check();
  expect(calls).toBe(3);
});

it('does not cache an incomplete read or persist a command during a temporary sibling outage', async () => {
  const record: FakeStorageRecord = {map:new Map()};
  let status = 503;
  const env = makeEnvWithParentAccess(() => new Response(status === 200 ? 'version:1.5\ncell:A1:v:42\n' : '', {status}));
  const room = new RoomDO(makeState('sheet',record),env);
  mockFindRefs.mockImplementation(() => ['rates','other']);
  try {
    const read = () => room.fetch(new Request('https://do/_do/csv?name=sheet'));
    const edit = () => room.fetch(new Request('https://do/_do/commands?name=sheet',{method:'POST',body:'set A1 value n 3'}));
    expect((await read()).status).toBe(503);
    status = 429;
    expect((await edit()).status).toBe(503);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    status = 200;
    expect((await read()).status).toBe(200);
    expect((await edit()).status).toBe(202);
  } finally { mockFindRefs.mockImplementation(() => []); }
});
it("does not cache a private sibling decision across a temporary parent outage", async () => {
  const record: FakeStorageRecord = { map: new Map() };
  markPrivate(record);
  record.map.set('meta:linked-public-sources',['local']);
  let ready = false;
  const requests: Request[] = [];
  const env = makeEnvWithParentAccess((req) => {
    if (req.url.includes("/access"))
      return ready
        ? Response.json({ isPrivate: true, canRead: false, canWrite: false })
        : new Response(null, { status: 503 });
    return new Response("version:1.5\ncell:A1:v:1\n");
  }, requests);
  const room = new RoomDO(makeState("sheet", record), env);
  mockFindRefs.mockImplementation(() => ["Rates.1", "local"]);
  try {
    const read = () =>
      room.fetch(
        new Request("https://do/_do/csv?name=sheet", { headers: { "X-EC-Uid": "uid-owner" } }),
      );
    expect((await read()).status).toBe(503);
    ready = true;
    expect((await read()).status).toBe(200);
    expect(requests.some((req) => req.url.includes("snapshot?name=Rates"))).toBe(false);
    expect(requests.some((req) => req.url.includes("snapshot?name=local"))).toBe(true);
  } finally {
    mockFindRefs.mockImplementation(() => []);
  }
});

it("gives waiting readers a fresh turn after a different reader exhausts its share", async () => {
  const { currentErrand } = await import("../src/lib/live-rooms.ts");
  let first = true;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const room = new RoomDO(
    makeState("sheet", { map: new Map() }),
    makeEnvWithParentAccess(async () => {
      if (first) {
        first = false;
        await gate;
        currentErrand()!.refused = true;
      }
      return new Response("version:1.5\ncell:A1:v:1\n");
    }),
  );
  mockFindRefs.mockImplementation(() => ["rates"]);
  try {
    const read = (client: string) =>
      room.fetch(
        new Request("https://do/_do/csv?name=sheet", {
          headers: { "X-EC-Errand": "read " + client },
        }),
      );
    const a = read("one");
    await new Promise((r) => setImmediate(r));
    const b = read("two");
    await new Promise((r) => setImmediate(r));
    release();
    expect((await a).status).toBe(503);
    expect((await b).status).toBe(200);
  } finally {
    release();
    mockFindRefs.mockImplementation(() => []);
  }
});

it("propagates admission failures to posted commands and frames without saving", async () => {
  const { InputQueue } = await import("../src/lib/input-queue.ts");
  const record: FakeStorageRecord = { map: new Map() };
  const room = new RoomDO(makeState("r", record), makeEnv());
  const admission = vi.spyOn(InputQueue.prototype, "admit").mockReturnValue(null);
  const log: FakeWsLog = { sent: [] };
  const ws = makeFakeWs(log, { user: "writer", room: "r", auth: "", client: "one" });
  try {
    await room.webSocketMessage(ws, "{}");
    expect(log.closeCode).toBe(1008);
    const r = await room.fetch(
      new Request("https://do/_do/commands?name=r", {
        method: "POST",
        headers: { "X-EC-Errand": "write one" },
        body: "set A1 value n 8",
      }),
    );
    expect(r.status).toBe(429);
    expect(await r.text()).toBe("Too many pending commands");
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
  } finally {
    admission.mockRestore();
  }
});
it("rotates the viewer rate window and rejects only an over-budget frame", async () => {
  vi.useFakeTimers();
  try {
    const peers = Array.from({ length: 5 }, (_, i) =>
      makeFakeWs(
        { sent: [] },
        {
          user: String(i),
          room: "r",
          viewOnly: true,
          auth: "0",
          rateWindowStartedAt: Date.now(),
          rateMessageCount: 300,
        },
      ),
    );
    const { state } = makeWsAwareState("r", { map: new Map() }, peers);
    const room = new RoomDO(state, makeEnv());
    const send = async () => {
      const log: FakeWsLog = { sent: [] };
      await room.webSocketMessage(
        makeFakeWs(log, { user: "viewer", room: "r", viewOnly: true, auth: "0" }),
        "{}",
      );
      return log;
    };
    expect((await send()).closeCode).toBe(1008);
    vi.advanceTimersByTime(11000);
    expect((await send()).closed).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
it("does not reuse a failed parent verdict for a waiting round or another reader", async () => {
  const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.metaParent, "book"]]) };
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let calls = 0;
  const room = new RoomDO(
    makeState("book.1", record),
    makeEnvWithParentAccess(async (req) => {
      if (++calls === 1) {
        await gate;
        return new Response(null, { status: 503 });
      }
      return Response.json({
        isPrivate: true,
        canRead: req.headers.get("X-EC-Uid") === "first",
        canWrite: false,
      });
    }),
  );
  const read = (uid: string) =>
    room.fetch(new Request("https://do/_do/access?name=book.1", { headers: { "X-EC-Uid": uid } }));
  const first = read("first");
  await new Promise((r) => setImmediate(r));
  const waiting = [read("first"), read("first")];
  const other = await read("other");
  expect(await other.json()).toMatchObject({ canRead: false });
  release();
  expect(await (await first).json()).toMatchObject({ canRead: false });
  for (const r of await Promise.all(waiting))
    expect(await r.json()).toMatchObject({ canRead: true });
  expect(calls).toBe(3);
});
it("closes on an unavailable sibling and does not commit the edit", async () => {
  const { SiblingBusyError } = await import("../src/lib/snapshot-budget.ts");
  const { InputQueue } = await import("../src/lib/input-queue.ts");
  const record: FakeStorageRecord = { map: new Map() };
  const room = new RoomDO(makeState("r", record), makeEnv());
  const log: FakeWsLog = { sent: [] };
  const queue = vi.spyOn(InputQueue.prototype, "admit").mockImplementationOnce(async () => {
    throw new SiblingBusyError();
  });
  try {
    await room.webSocketMessage(makeFakeWs(log, { user: "u", room: "r", auth: "" }), "{}");
    expect(log.closeCode).toBe(1013);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
  } finally {
    queue.mockRestore();
  }
});
it("closes legacy and form senders on a busy target", async () => {
  for (const legacy of [true, false]) {
    const room = new RoomDO(
      makeState("r", { map: new Map() }),
      makeEnvWithParentAccess(() => new Response(null, { status: 503 })),
    );
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { room: legacy ? "" : "r", user: "u", auth: "", legacy });
    const frame = legacy
      ? "5:::" +
        JSON.stringify({
          name: "data",
          args: [{ type: "execute", room: "r", user: "u", cmdstr: "set A1 value n 1" }],
        })
      : JSON.stringify({
          type: "execute",
          room: "r",
          user: "u",
          auth: "r",
          cmdstr: "submitform\rset B1 value n 7",
        });
    await room.webSocketMessage(ws, frame);
    expect(log.closeCode, String(legacy)).toBe(1013);
  }
});
it("does not allow two simultaneous frames to spend the last room slot twice", async () => {
  const peers = Array.from({ length: 5 }, (_, i) =>
    makeFakeWs(
      { sent: [] },
      {
        user: String(i),
        room: "r",
        auth: "",
        rateWindowStartedAt: Date.now(),
        rateMessageCount: i ? 300 : 299,
      },
    ),
  );
  const room = new RoomDO(makeWsAwareState("r", { map: new Map() }, peers).state, makeEnv());
  const logs: FakeWsLog[] = [{ sent: [] }, { sent: [] }];
  await Promise.all(
    logs.map((log) =>
      room.webSocketMessage(makeFakeWs(log, { room: "r", user: "new", auth: "" }), "{}"),
    ),
  );
  expect(logs.filter((l) => l.closeCode === 1008)).toHaveLength(1);
});
it("reports a failed index cleanup and permits a safe retry", async () => {
  const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.snapshot, "SAVE"]]) };
  const env = makeEnvWithDb([]);
  const original = env.DB!.prepare.bind(env.DB!);
  let down = true;
  vi.spyOn(env.DB!, "prepare").mockImplementation((sql) => {
    if (down && sql.includes("DELETE FROM rooms")) throw new Error("unavailable");
    return original(sql);
  });
  const room = new RoomDO(makeState("r", record), env);
  const remove = () =>
    room.fetch(
      new Request("https://do/_do/all?name=r", {
        method: "DELETE",
        headers: { "X-EC-Errand": "write one" },
      }),
    );
  await expect(remove()).rejects.toThrow("index not updated");
  expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
  down = false;
  expect((await remove()).status).toBe(201);
});
it("expires a legacy room by the runtime name if no stored name exists", async () => {
  const record: FakeStorageRecord = {
    map: new Map<string, unknown>([
      [STORAGE_KEYS.snapshot, "SAVE"],
      [STORAGE_KEYS.metaUpdatedAt, 1],
    ]),
  };
  const state = makeState("r", record);
  Object.assign(state.id, { name: "legacy" });
  const calls: D1Call[] = [];
  const room = new RoomDO(state, { ...makeEnvWithDb(calls), ETHERCALC_EXPIRE: "3600" });
  await room.alarm();
  expect(calls.find((c) => c.sql.includes("DELETE FROM rooms"))?.params).toEqual(["legacy"]);
});
it("rejects UTF-8 HTML above its byte limit and reuses a loaded sheet for trigger reads", async () => {
  const room = new RoomDO(makeState("r", { map: new Map() }), makeEnv());
  mockCreateSheetHTML.mockReturnValueOnce("測".repeat(Math.ceil((64 * 1024 * 1024) / 3)));
  const res = await room.fetch(new Request("https://do/_do/html"));
  expect(res.status).toBe(413);
  expect(res.headers.get("X-EC-HTML-Limit")).toBe("1");
  mockExportCell.mockReturnValueOnce(null);
  const trigger = await room.fetch(
    new Request("https://do/_do/fire-trigger?cell=A1", { method: "POST" }),
  );
  expect(trigger.status).toBe(200);
});
it("defers an upgrade with queued edits when the write check is unavailable", async () => {
  const record: FakeStorageRecord = { map: new Map() };
  const env = makeEnvWithParentAccess(() => new Response(null, { status: 503 }));
  const req = (edits: string) =>
    new Request("https://do/_do/ws?room=book.1" + edits, {
      headers: { Upgrade: "websocket", "X-EC-Errand": "upgrade one" },
    });
  const room = new RoomDO(makeWsAwareState("x", record).state, env);
  const r = await room.fetch(req("&edits=1"));
  expect(r.status).toBe(503);
  expect(await r.text()).toBe("Service temporarily unavailable");
});
it("reads saved dimensions on structural edits and allows an append to a fresh room", async () => {
  mockExec.mockReturnValueOnce(true).mockReturnValueOnce(true);
  const room = new RoomDO(makeState("r", { map: new Map() }), makeEnv());
  const post = (path: string, body: string) =>
    room.fetch(new Request("https://do/_do/" + path + "?name=r", { method: "POST", body }));
  expect((await post("append-rows", 'loadclipboard [["2"]]')).status).toBe(202);
  mockSaveDimensions.mockClear();
  expect((await post("commands", "insertrow A1")).status).toBe(202);
  expect(mockSaveDimensions).toHaveBeenCalled();
});
it("refuses an uncommitted read when its parent round spends the last share", async () => {
  const { currentErrand } = await import("../src/lib/live-rooms.ts");
  const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.metaParent, "book"]]) };
  const room = new RoomDO(
    makeState("book.1", record),
    makeEnvWithParentAccess(() => {
      currentErrand()!.refused = true;
      return Response.json({ isPrivate: false, canRead: true, canWrite: true });
    }),
  );
  const res = await room.fetch(
    new Request("https://do/_do/access?name=book.1", { headers: { "X-EC-Errand": "read first" } }),
  );
  expect(res.status).toBe(503);
});
it("does not cache a busy share during a command, and succeeds on retry", async () => {
  const { currentErrand } = await import("../src/lib/live-rooms.ts");
  const record: FakeStorageRecord = { map: new Map() };
  let busy = true;
  const room = new RoomDO(
    makeState("r", record),
    makeEnvWithParentAccess(() => {
      if (busy) currentErrand()!.refused = true;
      return new Response("version:1.5\ncell:A1:v:5\n");
    }),
  );
  mockFindRefs.mockImplementation(() => ["prices"]);
  try {
    const post = () =>
      room.fetch(
        new Request("https://do/_do/commands?name=r", {
          method: "POST",
          headers: { "X-EC-Errand": "write reader" },
          body: "set B1 value n 5",
        }),
      );
    expect((await post()).status).toBe(503);
    expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
    busy = false;
    expect((await post()).status).toBe(202);
  } finally {
    mockFindRefs.mockImplementation(() => []);
  }
});
it.each(["set A1 value n 1", "submitform\rset A1 value n 1"])(
  "closes editing sockets when write access cannot be determined: %s",
  async (cmdstr) => {
    const env = makeEnvWithParentAccess(() => new Response(null, { status: 503 }));
    const room = new RoomDO(makeState("book.1", { map: new Map() }), env);
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { user: "u", room: "book.1", auth: "book.1" });
    await room.webSocketMessage(
      ws,
      JSON.stringify({ type: "execute", room: "book.1", user: "u", auth: "book.1", cmdstr }),
    );
    expect(log.closeCode).toBe(1013);
  },
);
it("falls back to a read-only connection when the parent cannot answer and edits are absent", async () => {
  const peers = Array.from({ length: 128 }, () =>
    makeFakeWs({ sent: [] }, { room: "book.1", user: "u", auth: "0" }),
  );
  const state = makeWsAwareState("book.1", { map: new Map() }, peers).state;
  const room = new RoomDO(
    state,
    makeEnvWithParentAccess(() => new Response(null, { status: 503 })),
  );
  const r = await room.fetch(
    new Request("https://do/_do/ws?room=book.1", { headers: { Upgrade: "websocket" } }),
  );
  expect(r.status).toBe(503);
  expect(await r.text()).toBe("Too many connections");
});
it("propagates a shared load failure to all waiters rather than retrying a broken reader", async () => {
  const room = new RoomDO(
    makeState("r", { map: new Map() }),
    makeEnvWithParentAccess(() => new Response(null, { status: 503 })),
  );
  mockFindRefs.mockImplementation(() => ["prices"]);
  try {
    const read = () => room.fetch(new Request("https://do/_do/csv?name=r"));
    expect((await Promise.all([read(), read()])).map((r) => r.status)).toEqual([503, 503]);
  } finally {
    mockFindRefs.mockImplementation(() => []);
  }
});
it("keeps a partly spent ordinary output window distinct from an initial snapshot", async () => {
  const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.snapshot, "data".repeat(64)]]) };
  const room = new RoomDO(makeState("r", record), makeEnv());
  const log: FakeWsLog = { sent: [] };
  const ws = makeFakeWs(log, {
    user: "u",
    room: "r",
    auth: "",
    outWindowStartedAt: Date.now(),
    outWindowChars: 2 * 1024 * 1024 - 5,
  });
  await room.webSocketMessage(ws, JSON.stringify({ type: "ask.log", room: "r", user: "u" }));
  expect(log.closeCode).toBe(1008);
  expect(log.sent).toHaveLength(0);
});
it("skips detached sockets and counts unreadable attachments as writers", async () => {
  const peers = Array.from({ length: 129 }, () =>
    makeFakeWs({ sent: [] }, { room: "r", user: "u", auth: "r" }),
  );
  const { state } = makeWsAwareState("r", { map: new Map() }, peers);
  Object.assign(state, {
    getTags: (ws: WebSocket) => {
      if (ws === peers[0]) throw Error("gone");
      return [];
    },
  });
  const read = peers[1]!.deserializeAttachment.bind(peers[1]);
  let reads = 0;
  Object.assign(peers[1]!, {
    deserializeAttachment() {
      if (++reads > 1) throw Error("unreadable");
      return read();
    },
  });
  const res = await new RoomDO(state, makeEnv()).fetch(
    new Request("https://do/_do/ws?room=r&auth=r", { headers: { Upgrade: "websocket" } }),
  );
  expect(await res.text()).toBe("Too many connections");
});
it("temporarily closes a stop request if the parent is unavailable", async () => {
  const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.metaParent, "book"]]) };
  const log: FakeWsLog = { sent: [] };
  const ws = makeFakeWs(log, { user: "u", room: "book.1", auth: "book.1" });
  let checks = 0;
  const room = new RoomDO(
    makeState("book.1", record),
    makeEnvWithParentAccess(() =>
      ++checks === 1
        ? Response.json({ canRead: true, isPrivate: false, canWrite: true })
        : new Response(null, { status: 503 }),
    ),
  );
  await room.webSocketMessage(
    ws,
    JSON.stringify({ type: "stopHuddle", room: "book.1", auth: "book.1" }),
  );
  expect(log.closeCode).toBe(1013);
  expect(record.map.get(STORAGE_KEYS.metaParent)).toBe("book");
});
it("rechecks the parent while loading a referenced sheet", async () => {
  const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.metaParent, "book"]]) };
  let parents = 0;
  const room = new RoomDO(
    makeState("book.1", record),
    makeEnvWithParentAccess(() =>
      ++parents === 1
        ? Response.json({ isPrivate: false, canRead: true, canWrite: true })
        : new Response(null, { status: 503 }),
    ),
  );
  mockFindRefs.mockImplementation(() => ["external"]);
  try {
    const res = await room.fetch(new Request("https://do/_do/csv?name=book.1"));
    expect(res.status).toBe(503);
    expect(parents).toBeGreaterThan(1);
  } finally {
    mockFindRefs.mockImplementation(() => []);
  }
});
it("evicts a frame calculation after its last sibling share is refused", async () => {
  const { currentErrand } = await import("../src/lib/live-rooms.ts");
  const record: FakeStorageRecord = { map: new Map() };
  let busy = true;
  const room = new RoomDO(
    makeState("r", record),
    makeEnvWithParentAccess(() => {
      if (busy) currentErrand()!.refused = true;
      return new Response("version:1.5\ncell:A1:v:5\n");
    }),
  );
  mockFindRefs.mockImplementation(() => ["prices"]);
  try {
    const ws = makeFakeWs({ sent: [] }, { user: "u", room: "r", auth: "r", client: "editor" });
    await room.webSocketMessage(
      ws,
      JSON.stringify({
        type: "execute",
        room: "r",
        auth: "r",
        user: "u",
        cmdstr: "set A1 value n 5",
      }),
    );
    busy = false;
    mockCreate.mockClear();
    expect((await room.fetch(new Request("https://do/_do/csv?name=r"))).status).toBe(200);
    expect(mockCreate).toHaveBeenCalled();
  } finally {
    mockFindRefs.mockImplementation(() => []);
  }
});

it('yields a standalone backlog outside the sheet lock and in command order', async () => {
  const { resetLiveRooms } = await import('../src/lib/live-rooms.ts');
  const state = makeState('fair', { map: new Map() });
  const room = new RoomDO(state, { ...makeEnv(), ETHERCALC_SINGLE_PROCESS: '1' });
  const post = (n: number) => room.fetch(new Request('https://do/_do/commands?name=fair', {
    method: 'POST', body: `set A1 value n ${n}`,
  }));
  const events: string[] = [];
  let locked = false;
  const block = state.blockConcurrencyWhile;
  state.blockConcurrencyWhile = async <T>(cb: () => Promise<T>) => block.call(state, async () => {
    locked = true;
    try { return await cb(); } finally { locked = false; }
  }) as Promise<T>;
  mockExec.mockImplementationOnce(cmd => {
    events.push(cmd);
    setTimeout(() => events.push(locked ? 'locked' : 'free'), 0);
    return true;
  }).mockImplementationOnce(cmd => { events.push(cmd); return true; })
    .mockImplementationOnce(cmd => { events.push(cmd); return true; });
  try {
    const replies = await Promise.all([post(1), post(2), post(3)]);
    expect(replies.map(r => r.status)).toEqual([202, 202, 202]);
    expect(events).toEqual(['set A1 value n 1', 'free', 'set A1 value n 2', 'set A1 value n 3']);
  } finally { resetLiveRooms(); }
});
it("keeps the tail when a reader acknowledges an earlier snapshot and caps later unread data", async () => {
  const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.snapshot, "x".repeat(300000)]]) };
  const room = new RoomDO(makeState("r", record), makeEnv());
  const log: FakeWsLog = { sent: [] };
  const ws = makeFakeWs(log, { user: "u", room: "r", auth: "r" });
  const ask = () =>
    room.webSocketMessage(
      ws,
      JSON.stringify({ type: "ask.log", room: "r", user: "u", receipts: true }),
    );
  await ask();
  const { checkpoint } = JSON.parse(log.sent[1]!);
  expect(checkpoint).toHaveLength(36);
  record.map.set(STORAGE_KEYS.snapshot, "x");
  await ask();
  const bytes = log.sent[2]!.length;
  const confirm = () =>
    room.webSocketMessage(
      ws,
      JSON.stringify({ type: "ask.ecell", user: "u", room: "r", received: checkpoint }),
    );
  await confirm();
  expect(log.serializedAttachment).toMatchObject({ flow: { pending: bytes, tail: 0 } });
  await confirm();
  await ask();
  expect(log.serializedAttachment).toMatchObject({ flow: { pending: bytes * 2 } });
  const unread: FakeWsLog = { sent: [] };
  const slow = makeFakeWs(unread, {
    room: "r",
    user: "u",
    auth: "r",
    flow: { pending: 3e6, tail: 2 * 1024 * 1024, marker: checkpoint },
    outWindowStartedAt: 1,
  });
  await room.webSocketMessage(slow, JSON.stringify({ type: "ask.log", user: "u", room: "r" }));
  expect(unread.closeReason).toBe("Receive window exceeded");
  expect(unread.sent).toHaveLength(0);
});

it("bounds distinct parent lookups together and restores availability after settlement", async () => {
  const gate = Promise.withResolvers<void>();
  let count = 0;
  const room = new RoomDO(
    makeState("book.1", { map: new Map([[STORAGE_KEYS.metaParent, "book"]]) }),
    makeEnvWithParentAccess(async () => {
      count++;
      await gate.promise;
      return Response.json({ isPrivate: false, canRead: true, canWrite: false });
    }),
  );
  const read = (uid: string) =>
    room.fetch(new Request("https://do/_do/access?name=book.1", { headers: { "X-EC-Uid": uid } }));
  const pending = Array.from({ length: 32 }, (_, i) => read(`reader-${i}`));
  await new Promise((r) => setImmediate(r));
  try {
    expect(count).toBe(32);
    expect(await (await read("late")).json()).toMatchObject({ canRead: false });
  } finally {
    gate.resolve();
    await Promise.all(pending);
  }
  expect(await (await read("late")).json()).toMatchObject({ canRead: true });
  expect(count).toBe(33);
});

import { APPROVALS, proposedMail, mailEntries } from "../src/lib/mail-approval.ts";
it("approves only explicit, successful, unlocked literal assignments with scheduled minutes", () => {
  const text = "sendemail to@example.test subject text";
  const write = `set A1 text t ${text}`;
  const trigger = "settimetrigger A1 11,12";
  const body = write + "\n" + trigger;
  const proposed = proposedMail(body, {});
  expect(proposed).toEqual([{ cell: "A1", text, times: [11, 12] }]);
  expect(proposedMail(body, { A1: { readonly: true } })).toEqual([]);
  for (const bad of [
    trigger,
    write + "\nsettimetrigger A1 clear",
    "set A1 text t sendemail x",
    write + "\n" + body,
    "recalc\n" + body,
  ])
    expect(proposedMail(bad, {})).toEqual([]);
  expect(
    mailEntries(undefined, proposed, body, { A1: { datatype: "f", datavalue: text } }),
  ).toEqual({ [APPROVALS]: [] });
  const cells = { A1: { datatype: "t", datavalue: text } };
  expect(mailEntries(proposed, [], "set B1 text t test", cells)).toEqual({ [APPROVALS]: proposed });
  expect(mailEntries(proposed, [], trigger, cells)).toEqual({ [APPROVALS]: [] });
  expect(mailEntries(proposed, [], "erase A1", {})).toEqual({ [APPROVALS]: [] });
  const big = "🙂".repeat(25000);
  expect(() =>
    mailEntries(undefined, [{ cell: "A1", text: big, times: [1] }], "", {
      A1: { datatype: "t", datavalue: big },
    }),
  ).toThrow(/metadata limit/);
});
it("stores operator approval with the snapshot and consumes it before delivery across restarts", async () => {
  const record: FakeStorageRecord = { map: new Map() };
  const send = vi.fn(async () => {});
  const env = {
    ...makeEnv(),
    EMAIL: { send },
    ETHERCALC_KEY: "test",
    ETHERCALC_EMAIL_ALLOWED_RECIPIENTS: "to@example.test",
  } as unknown as Env;
  const room = () => new RoomDO(makeState("mail9", record), env);
  const text = "sendemail to@example.test Hello message";
  const cell = { datatype: "t", datavalue: text };
  const fire = async (minute: string, first: unknown = cell) => {
    mockExportCell.mockReturnValueOnce(first);
    return (
      await room().fetch(
        new Request("https://do/_do/fire-trigger?cell=A1" + minute, { method: "POST" }),
      )
    ).status;
  };
  expect(await fire("&minute=11")).toBe(409);
  mockExportCells.mockReturnValue({ A1: cell });
  try {
    const result = await room().fetch(
      new Request("https://do/_do/commands?name=mail9", {
        method: "POST",
        headers: { "X-EC-Schedule": "operator" },
        body: `set A1 text t ${text}\nsettimetrigger A1 11,12`,
      }),
    );
    expect(result.status).toBe(202);
    expect(record.map.get(APPROVALS)).toEqual([{ cell: "A1", text, times: [11, 12] }]);
    expect(await fire("")).toBe(409);
    expect(await fire("&minute=10")).toBe(409);
    expect(await fire("&minute=11", { datatype: "t", datavalue: text + "2" })).toBe(409);
    for (const live of [null, { datatype: "t", datavalue: "different" }, cell]) {
      mockExportCell.mockReturnValueOnce(cell).mockReturnValueOnce(live);
      const res = await room().fetch(
        new Request("https://do/_do/fire-trigger?cell=A1&minute=11", { method: "POST" }),
      );
      expect(res.status).toBe(live === cell ? 200 : 409);
    }
    expect(await fire("&minute=11")).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
    expect(record.map.get(APPROVALS)).toEqual([{ cell: "A1", text, times: [12] }]);
  } finally {
    mockExportCells.mockReturnValue({ A1: 1 });
  }
});
it("uses saved formula references only on negotiated sockets and enforces direct reader access", async () => {
  const name = "workbook.2";
  const publicSave = "version:1.5\ncell:A1:v:42\n";
  const requests: Request[] = [];
  const room = new RoomDO(
    makeState("workbook", { map: new Map() }),
    makeEnvWithParentAccess((req) => {
      if (req.url.includes("Public")) return new Response(publicSave);
      if (req.headers.get("X-EC-Uid") === "alice") return new Response(publicSave);
      return new Response(null, { status: 403 });
    }, requests),
  );
  const read = async (ref: string, uid?: string) => {
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, {
      room: "workbook",
      user: "u",
      auth: "workbook",
      uid,
      sessionExp: FUTURE_SESSION_EXP,
      flow: { pending: 0, tail: 0 },
    });
    mockFindRefs.mockReturnValueOnce(["workbook", name, "Public"]);
    await room.webSocketMessage(ws, JSON.stringify({ type: "ask.recalc", room: ref }));
    return JSON.parse(log.sent[0]!);
  };
  expect((await read("other")).snapshot).toBe("");
  expect((await read("workbook")).snapshot).toBe("");
  expect(requests).toHaveLength(0);
  expect((await read(name)).snapshot).toBe("");
  expect((await read(name, "alice")).snapshot).toBe(publicSave);
  expect(await read("public")).toMatchObject({ savedCopy: true, snapshot: publicSave });
});
it("does not reply to a referencing socket that has expired during its sibling read", async () => {
  const log: FakeWsLog = { sent: [] };
  const ws = makeFakeWs(log, {
    room: "book",
    user: "u",
    auth: "book",
    uid: "alice",
    sessionExp: FUTURE_SESSION_EXP,
    flow: { pending: 0, tail: 0 },
  });
  const room = new RoomDO(
    makeState("book", { map: new Map() }),
    makeEnvWithParentAccess(() => {
      ws.serializeAttachment({ ...ws.deserializeAttachment(), sessionExp: 1 });
      return new Response("version:1.5\n");
    }),
  );
  mockFindRefs.mockReturnValueOnce(["book.2"]);
  await room.webSocketMessage(ws, JSON.stringify({ type: "ask.recalc", room: "book.2" }));
  expect(log.closeReason).toBe("Session expired");
  expect(log.sent).toHaveLength(0);
});

it("matches allocation ownership for a child retry, including a restart and verification", async () => {
  const record: FakeStorageRecord = { map: new Map() };
  const env = makeEnvWithParentAccess(() =>
    Response.json({ isPrivate: false, canWrite: true, canRead: true }),
  );
  const write = (id: string, mode: string, uid = "u") => {
    const req = childSnapshotRequest(
      "allocation.1",
      { parent: "allocation", snapshot: "", mode },
      uid,
    );
    req.headers.set("X-EC-Allocation", id);
    return new RoomDO(makeState("allocation.1", record), env).fetch(req);
  };
  expect(await (await write("one", "create")).json()).toMatchObject({ created: true });
  expect(await (await write("one", "create")).json()).toMatchObject({ created: false });
  expect((await write("one", "verify")).status).toBe(201);
  expect((await write("other", "create")).status).toBe(409);
  expect((await write("one", "verify", "other")).status).toBe(409);
});
it("retires an expired lease even for the same request and fences reallocation during commit", async () => {
  const record: FakeStorageRecord = { map: new Map() };
  const key = "meta:multi-reservation:repeat";
  const room = new RoomDO(
    makeState("book", record),
    makeEnvWithParentAccess(() => {
      const v = record.map.get(key) as { firstIndex: number; createdAt: number };
      record.map.set(key, { ...v, ...change(v) });
      return Response.json({ created: false, parent: "book" }, { status: 201 });
    }),
  );
  const reserve = () =>
    room.fetch(
      appendTocRequest("book", {
        phase: "reserve",
        requestId: "repeat",
        sheets: [{ title: "Test" }],
      }),
    );
  const commit = () =>
    room.fetch(appendTocRequest("book", { phase: "commit", requestId: "repeat" }));
  const expire = () => ({ createdAt: Date.now() - 600001 });
  let change: (v: { firstIndex: number; createdAt: number }) => object = expire;
  expect((await reserve()).status).toBe(201);
  record.map.set(key, { ...(record.map.get(key) as object), ...expire() });
  expect((await commit()).status).toBe(409);
  expect(await (await reserve()).json()).toMatchObject({ firstIndex: 2 });
  expect((await commit()).status).toBe(409);
  await reserve();
  change = (v) => ({ firstIndex: v.firstIndex + 1 });
  expect((await commit()).status).toBe(409);
  change = (v) => ({ createdAt: v.createdAt + 1 });
  expect((await commit()).status).toBe(409);
});

it("requires confirmed receipt and a fresh window before another bootstrap; legacy peers have finite credit", async () => {
  const room = new RoomDO(
    makeState("r", { map: new Map([[STORAGE_KEYS.snapshot, "x".repeat(2 * 1024 * 1024)]]) }),
    makeEnv(),
  );
  const ask = JSON.stringify({ type: "ask.log", user: "u", room: "r", receipts: true });
  const a = {
    user: "u",
    room: "r",
    auth: "r",
    outWindowStartedAt: 1,
    initialSnapshotBytes: 3_000_000,
  };
  for (const marker of [undefined, "outstanding"]) {
    const log: FakeWsLog = { sent: [] };
    const ws = makeFakeWs(log, { ...a, flow: { pending: 0, tail: 0, marker } });
    await room.webSocketMessage(ws, ask);
    if (marker) expect(log.closeCode).toBe(1008);
    else expect(log.sent).toHaveLength(2);
  }
  const legacy: FakeWsLog = { sent: [] };
  const slow = makeFakeWs(legacy, { ...a, unconfirmedBytes: 8 * 1024 * 1024 });
  await room.webSocketMessage(slow, JSON.stringify({ type: "ask.ecells", room: "r" }));
  expect(legacy.closeReason).toBe("Unconfirmed traffic limit");
  expect(legacy.sent).toEqual([]);
});

it('recovers only a committed first sheet after TOC expiry, without rewinding the counter', async () => {
  const record: FakeStorageRecord = {map:new Map()};
  const env = {...makeEnvWithParentAccess(() => new Response('ok',{status:201})), ETHERCALC_EXPIRE:'60'};
  const open = () => new RoomDO(makeState('oldbook',record),env);
  const reserve = (room:RoomDO, requestId:string, seed:boolean) => room.fetch(appendTocRequest('oldbook',{
    phase:'reserve',requestId,seed,sheets:[{title:'Sheet1'}],
  }));
  const commit = (room:RoomDO, requestId:string) => room.fetch(appendTocRequest('oldbook',{phase:'commit',requestId}));
  const first=open();
  expect((await reserve(first,'initial',true)).status).toBe(201);
  expect((await commit(first,'initial')).status).toBe(201);
  record.map.set(STORAGE_KEYS.metaNextChildIndex,8);
  record.map.set(STORAGE_KEYS.metaUpdatedAt,1);
  await first.alarm();
  expect(record.map.has(STORAGE_KEYS.snapshot)).toBe(false);
  const reopened=open();
  expect(await (await reserve(reopened,'newseed',true)).json()).toMatchObject({firstIndex:1,recover:true});
  expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(8);
  expect((await reserve(reopened,'newseed',false)).status).toBe(409);
  expect((await commit(reopened,'newseed')).status).toBe(201);
  expect(await (await reserve(reopened,'next',false)).json()).toMatchObject({firstIndex:8});
});

it('passes large raw child saves through the bounded receiver for both create and replace',async()=>{
  const {childUpload}=await import('../src/routes/multi-import.ts');
  const record:FakeStorageRecord={map:new Map()};
  const env=makeEnvWithParentAccess(()=>Response.json({isPrivate:false,canRead:true,canWrite:true}));
  const room=new RoomDO(makeState('工作.1',record),env);
  for(const id of ['reserve',undefined]) {
    const text='version:1.5\ncell:A1:t:'+'a'.repeat(65537)+'🌏\ud800'+String(id)+'\nsheet:c:1:r:1\n';
    const req = new Request('https://do/_do/child-snapshot?name=工作.1',childUpload('工作',text,id));
    expect(req.headers.get('Content-Type')).toBe('application/x-ethercalc-sheet');
    expect((await room.fetch(req)).status).toBe(201);
    const res=await room.fetch(new Request('https://do/_do/snapshot?name=工作.1'));
    expect(await res.text()).toBe(text.replace('\ud800','\uFFFD'));
  }
  expect((await room.fetch(new Request('https://do/_do/child-snapshot?name=工作.1',{method:'POST',headers:{'Content-Type':'application/x-ethercalc-sheet'}}))).status).toBe(400);
});

it('fences standalone snapshot reads behind admitted edits without blocking sibling dependencies', async()=>{
  const {resetLiveRooms}=await import('../src/lib/live-rooms.ts');
  const record:FakeStorageRecord={map:new Map([[STORAGE_KEYS.snapshot,'old']])};
  const state=makeState('fence',record);
  const room=new RoomDO(state,{...makeEnv(),ETHERCALC_SINGLE_PROCESS:'1'});
  const {promise:began,resolve:start}=Promise.withResolvers<void>();
  const {promise:gate,resolve:finish}=Promise.withResolvers<void>();
  const block=state.blockConcurrencyWhile;
  state.blockConcurrencyWhile=async <T>(cb:()=>Promise<T>)=>{start();await gate;return block.call(state,cb) as Promise<T>};
  const get=(suffix='')=>room.fetch(new Request('https://do/_do/snapshot?name=fence'+suffix));
  try {
    const write=room.fetch(new Request('https://do/_do/commands?name=fence',{method:'POST',body:'set A1 value n 7'}));
    await began;
    const reads=Array.from({length:16},()=>get());
    expect((await get()).status).toBe(503);
    expect(await (await get('&sibling=1')).text()).toBe('old');
    finish();expect((await write).status).toBe(202);
    for(const r of await Promise.all(reads))expect(await r.text()).toBe('SNAP');
  } finally {finish();resetLiveRooms()}
});

it('releases the reader barrier after an unsuccessful standalone write', async () => {
  const {resetLiveRooms}=await import('../src/lib/live-rooms.ts');
  const state=makeState('failedwrite',{map:new Map([[STORAGE_KEYS.snapshot,'original']])});
  const room=new RoomDO(state,{...makeEnv(),ETHERCALC_SINGLE_PROCESS:'1'});
  const {promise:began,resolve:start}=Promise.withResolvers<void>();
  const {promise:gate,resolve:finish}=Promise.withResolvers<void>();
  const block=state.blockConcurrencyWhile;
  state.blockConcurrencyWhile=async <T>(cb:()=>Promise<T>)=>{start();await gate;return block.call(state,cb) as Promise<T>};
  try {
    mockExec.mockImplementationOnce(()=>{throw new Error('calculation interrupted')});
    const write=room.fetch(new Request('https://do/_do/commands?name=failedwrite',{method:'POST',body:'set A1 value n 7'}));
    const rejected=expect(write).rejects.toThrow('calculation interrupted');
    await began;
    const read=room.fetch(new Request('https://do/_do/snapshot?name=failedwrite'));
    finish();await rejected;
    expect(await (await read).text()).toBe('original');
  } finally {finish();resetLiveRooms()}
});

it('retains a managed replacement seed only through expiry, not explicit removal',async()=>{
  const record:FakeStorageRecord={map:new Map()};
  const room=new RoomDO(makeState('seedbook',record),makeEnv());
  const url='https://do/_do/snapshot?name=seedbook';
  expect((await room.fetch(new Request(url,{method:'PUT',body:'data',headers:{'X-EC-First-Child':'1','X-EC-Next-Child':'5'}}))).status).toBe(201);
  expect(record.map.get('meta:committed-first-child')).toBe(true);
  await room.fetch(new Request('https://do/_do/all?name=seedbook',{method:'DELETE'}));
  expect(record.map.has('meta:committed-first-child')).toBe(false);
  expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(5);
});

it('links only owner-approved public inputs, refreshes values and stops on revocation', async()=>{
 const record:FakeStorageRecord={map:new Map()};markPrivate(record);
 const requests:Request[]=[];
 let price=40;
 const room=new RoomDO(makeState('book',record),makeEnvWithParentAccess(()=>new Response(`version:1.5\ncell:A1:vtf:n:${price}:B1+1\ncell:B1:v:39:cf:1\nname:x:1\n`),requests));
 const send=(path:string,method='GET',uid='uid-owner')=>room.fetch(new Request(`https://do/_do/${path}`,{method,headers:{'X-EC-Uid':uid}}));
 const link='source?name=book&source=rates';
 expect((await send('source','POST')).status).toBe(400);
 expect((await send(link)).status).toBe(404);
 expect((await send(link,'POST','uid-writer')).status).toBe(403);
 const read=async()=>{ mockFindRefs.mockReturnValueOnce(['rates']);mockAddSibling.mockClear();expect((await send('csv?name=book')).status).toBe(200); };
 await read();expect(requests).toHaveLength(0);
 expect((await send(link,'POST')).status).toBe(200);
 await read();expect(mockAddSibling).toHaveBeenCalledWith('rates','version:1.5\ncell:A1:vt:n:40\ncell:B1:v:39\n');
 price=42;await read();expect(mockAddSibling).toHaveBeenCalledWith('rates',expect.stringContaining('vt:n:42'));
 const check=()=>room.fetch(new Request('https://do/_do/'+link,{headers:{'X-EC-Link-Check':'book'}}));
 expect((await check()).status).toBe(200);
 expect((await send(link,'DELETE')).status).toBe(200);
 expect((await check()).status).toBe(403);
 await read();expect(requests).toHaveLength(2);expect(mockAddSibling).not.toHaveBeenCalled();
 record.map.set('meta:linked-public-sources',Array.from({length:32},(_,i)=>String(i)));
 expect((await send(link,'POST')).status).toBe(409);
});
it('requires the actual private workbook parent for local sheets and checks grants for external sheets',async()=>{
 const publicRoom=new RoomDO(makeState('pub',{map:new Map()}),makeEnv());
 expect((await publicRoom.fetch(new Request('https://do/_do/source?source=rates',{method:'POST'}))).status).toBe(403);
 for(const headers of [{'X-EC-Expected-Parent':'book'},{'X-EC-Require-Parent':'1'}]) expect((await publicRoom.fetch(new Request('https://do/_do/snapshot',{headers:new Headers(headers as Record<string,string>)}))).ok).toBe(false);
 for(const status of [200,503]){
 const room=new RoomDO(makeState('book.1',{map:new Map([[STORAGE_KEYS.metaParent,'book']])}),makeEnvWithParentAccess(req=>{
 if(req.url.includes('/access')) return Response.json({isPrivate:true,canRead:true,canWrite:true});
 if(req.url.includes('/source'))return new Response('',{status});
 return new Response('version:1.5\ncell:B1:t:hello\n');}));
 mockFindRefs.mockReturnValueOnce(['rates']);
 expect((await room.fetch(new Request('https://do/_do/csv?name=book.1',{headers:{'X-EC-Uid':'uid-owner'}}))).status).toBe(status);
 }
});

describe("room transport and workbook contracts", () => {
  function fixture(name = "book", env = makeEnv()) {
    const record: FakeStorageRecord = { map: new Map() };
    const room = new RoomDO(makeState(name, record), env);
    const call = (path: string, method = "GET", headers: Record<string, string> = {}) =>
      room.fetch(new Request(`https://do/_do/${path}`, { method, headers }));
    return { record, room, call };
  }
  async function plain(pending: Promise<Response>, status: number, text: string) {
    const response = await pending;
    expect([response.status, await response.text()]).toEqual([status, text]);
  }

  it("keeps method-specific handlers off unimplemented methods", async () => {
    const { call, record } = fixture();
    for (const path of [
      "access",
      "pitr-restore",
      "pitr-touch",
      "append-rows",
      "child-snapshot",
      "set-parent",
      "backfill-children",
      "import-append-toc",
      "workbook-kind",
      "sheet-data",
      "rename",
      "install",
      "clone",
      "seed",
      "snapshot-chunk",
      "init-private",
      "ws",
      "legacy-ws",
      "ws-lifeline",
      "fire-trigger",
      "housekeeping-queue",
      "cells/",
      "unknown/cells/A1",
    ]) {
      await plain(call(`${path}?name=book`, "PATCH"), 501, "Not implemented");
    }
    expect(record.map.size).toBe(0);
  });

  it("keeps source selection and source membership separate across the 32nd link", async () => {
    const { record, call } = fixture();
    const owner = { "X-EC-Uid": "uid-owner" };
    const check = { "X-EC-Link-Check": "book" };
    const uri = (name: string) => `source?name=book&source=${name}`;
    await plain(fixture().call(uri("data"), "POST", owner), 403, "Private workbook required");
    markPrivate(record);
    await plain(call(uri("data"), "GET", check), 403, "");
    await plain(call(uri("data"), "POST", { "X-EC-Uid": "uid-writer" }), 403, "Owner required");
    await plain(call(uri("x".repeat(257)), "POST", owner), 400, "Invalid source");
    const names = Array.from({ length: 31 }, (_, i) => `data${i}`);
    record.map.set("meta:linked-public-sources", names);
    const last = "x".repeat(256);
    await plain(call(uri(last), "POST", owner), 200, "OK");
    await plain(call(uri(last), "POST", owner), 200, "OK");
    await plain(call(uri("other"), "POST", owner), 409, "Too many linked sources");
    await plain(call(uri(last), "GET", check), 200, "");
    await plain(call(uri("other"), "GET", check), 403, "");
    await plain(call("source", "GET", check), 403, "");
    await plain(call(uri(last), "DELETE", owner), 200, "OK");
    expect(record.map.get("meta:linked-public-sources")).toEqual(names);
    await plain(call(uri(last), "GET", check), 403, "");
  });

  it("validates the reservation envelope before making any changes", async () => {
    const { record, room } = fixture();
    const send = (body: unknown) => room.fetch(appendTocRequest("book", body));
    const base = { requestId: "Req_2-Z", phase: "reserve" };
    await plain(room.fetch(appendTocRequest(null, base)), 400, "room name required");
    await plain(send("{"), 400, "invalid JSON body");
    for (const body of [null, 0, {}, []]) await plain(send(body), 400, "phase required");
    for (const requestId of [undefined, "", 2, "z".repeat(129), "!", "x!", "!x"]) {
      await plain(send({ ...base, requestId }), 400, "valid requestId required");
    }
    for (const sheets of [null, {}, [], [null], [42], [{}], [{ title: 0 }]]) {
      await plain(send({ ...base, sheets }), 400, "sheets array required");
    }
    await plain(
      send({ ...base, sheets: Array(257).fill({ title: "X" }) }),
      413,
      "workbook exceeds 256 sheets (257)",
    );
    await plain(send({ ...base, phase: "other" }), 400, "invalid phase");
    await plain(send({ ...base, phase: "commit" }), 409, "reservation not found");
    expect(record.map.size).toBe(0);
  });

  it("holds up to sixteen reservations until exactly ten minutes and does not recycle ids", async () => {
    const { room, record } = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const reserve = (requestId: string, title = "News", uid = "author") =>
      room.fetch(
        appendTocRequest("book", { requestId, phase: "reserve", sheets: [{ title }] }, uid),
      );
    const first = "Z".repeat(128);
    const initial = await reserve(first);
    expect(initial.status).toBe(201);
    const stored = await initial.json();
    expect(stored).toEqual({
      requestId: first,
      firstIndex: 1,
      sheets: [{ subroom: "book.1", link: "/book.1", title: "News" }],
    });
    for (let i = 1; i < 16; i++) expect((await reserve(`r${i}`)).status).toBe(201);
    await plain(reserve(first, "Changed"), 409, "requestId already reserved");
    await plain(reserve(first, "News", "another"), 409, "requestId already reserved");
    clock.mockReturnValue(1700000599999);
    expect(await (await reserve(first)).json()).toEqual(stored);
    await plain(reserve("last"), 429, "too many pending sheet operations");
    clock.mockReturnValue(1700000600000);
    expect(await (await reserve("last", "a".repeat(257))).json()).toEqual({
      requestId: "last",
      firstIndex: 17,
      sheets: [{ subroom: "book.17", link: "/book.17", title: "a".repeat(256) }],
    });
    expect(record.map.has(`meta:multi-reservation:${first}`)).toBe(false);
  });

  it("forwards a matching verification request and preserves retry details", async () => {
    const requests: Request[] = [];
    let reply = new Response("retry", { status: 400 });
    const { room } = fixture(
      "book",
      makeEnvWithParentAccess(() => reply, requests),
    );
    const send = (phase: string, uid = "writer") =>
      room.fetch(
        appendTocRequest(
          "book",
          {
            phase,
            requestId: "op",
            sheets: [{ title: "Q1" }],
          },
          uid,
        ),
      );
    expect((await send("reserve")).status).toBe(201);
    await plain(send("commit", "other"), 403, "Forbidden");
    expect(requests).toHaveLength(0);
    await plain(send("commit"), 400, "retry");
    const req = requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("https://do.local/_do/child-snapshot?name=book.1");
    expect(req.headers.get("X-EC-Allocation")).toBe("op");
    expect(req.headers.get("X-EC-Uid")).toBe("writer");
    expect(req.headers.get("Content-Type")).toBe("application/json");
    expect(await req.json()).toEqual({ mode: "verify", parent: "book", snapshot: "" });
    reply = new Response(null, { status: 200 });
    await plain(send("commit"), 500, "child verification failed");
    reply = new Response(null, { status: 501 });
    await plain(send("commit"), 501, "Not implemented");
    reply = new Response("discarded", { status: 409 });
    await reply.text();
    await plain(send("commit"), 409, "child verification failed");
  });
});

it("never reattaches a committed first child during an ordinary or overlapping import", async () => {
  for (const [seed, titles, existing, pending, proof, expected] of [
    [true, ["Sheet1"], false, false, true, 1],
    [false, ["Sheet1"], false, false, true, 30],
    ["true", ["Sheet1"], false, false, true, 30],
    [true, ["Sheet1", "Sheet2"], false, false, true, 30],
    [true, ["Data"], false, false, true, 30],
    [true, ["Sheet1"], true, false, true, 30],
    [true, ["Sheet1"], false, true, true, 31],
    [true, ["Sheet1"], false, false, false, 30],
    [true, ["Sheet1"], false, false, "true", 30],
  ] as const) {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set("meta:committed-first-child", proof);
    record.map.set(STORAGE_KEYS.metaNextChildIndex, 30);
    if (existing) record.map.set(STORAGE_KEYS.snapshot, "version:1.5\n");
    const room = new RoomDO(makeState("book", record), makeEnv());
    const reserve = (requestId: string, seedFlag: unknown) =>
      room.fetch(
        appendTocRequest("book", {
          phase: "reserve",
          requestId,
          seed: seedFlag,
          sheets: titles.map((title) => ({ title })),
        }),
      );
    if (pending) expect((await reserve("first", false)).status).toBe(201);
    expect(await (await reserve("second", seed)).json()).toMatchObject({ firstIndex: expected });
    expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(
      Math.max(30, expected + titles.length),
    );
  }
});

it("publishes explicit origin visibility and content type for direct snapshots", async () => {
  for (const isPrivate of [false, true]) {
    const record: FakeStorageRecord = { map: new Map([[STORAGE_KEYS.snapshot, "version:1.5\n"]]) };
    if (isPrivate) markPrivate(record);
    const room = new RoomDO(makeState("data", record), makeEnv());
    const response = await room.fetch(
      new Request("https://do/_do/snapshot?name=data", { headers: { "X-EC-Uid": "uid-owner" } }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("X-EC-Source-Private")).toBe(isPrivate ? "1" : "0");
    expect(await response.text()).toBe("version:1.5\n");
  }
});

it("returns actionable metadata errors without changing the child or parent", async () => {
  const env = { ...makeEnv(), ETHERCALC_MIGRATE_TOKEN: "migrate-token" };
  for (const parent of [true, false]) {
    const record: FakeStorageRecord = { map: new Map() };
    if (parent) markPrivate(record);
    const before = new Map(record.map);
    const endpoint = parent ? "/_do/backfill-children" : "/_do/set-parent";
    const name = parent ? "book" : "book.19";
    const room = new RoomDO(makeState(name, record), env);
    const send = async (
      body: unknown,
      status: number,
      message: string,
      roomName: string | null = name,
      uid: string | null = "uid-owner",
    ) => {
      const res = await room.fetch(operatorRequest(endpoint, roomName, body, uid));
      expect([res.status, await res.text()]).toEqual([status, message]);
    };
    const label = parent ? "backfill" : "set-parent";
    const data = parent ? { children: ["book.19"] } : { parent: "book" };
    await send({}, 400, "room name required", null);
    await send("{", 400, `${label} body must be valid JSON`);
    for (const value of [null, 3]) await send(value, 400, `${label} body must be an object`);
    for (const body of [
      {},
      data,
      { ...data, approved: 1 },
      { ...data, approved: true, dryRun: "false" },
    ]) {
      await send(
        body,
        400,
        `${label} body must be ${parent ? "{children,approved:true,dryRun?:boolean}" : "{parent,approved:true,dryRun?:boolean}"}`,
      );
    }
    const valid = { ...data, approved: true };
    await send(valid, 403, "Forbidden", name, null);
    if (!parent)
      for (const suffix of ["", "0", "01", "-1", "1a", "a1", "1.2"]) {
        await send(valid, 400, "child room is outside parent namespace", `book.${suffix}`);
      }
    expect(record.map).toEqual(before);
  }
});

it("restores the earliest live writer window at eviction and expires it exactly at ten seconds", async () => {
  const now = 1712345678900;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const attach = (startedAt: unknown, count: unknown) => ({
    room: "r",
    auth: "r",
    user: "u",
    rateWindowStartedAt: startedAt,
    rateMessageCount: count,
  });
  const frame = JSON.stringify({ type: "ask.ecell", user: "u", room: "r" });
  for (const [start, count, expected] of [
    [now + 1, 123, 1],
    [now - 10000, 2, 1],
    [now - 9999, 3, 4],
    [now, "10", 1],
    [String(now), 5, 1],
    [now, -2, 1],
    [now, Infinity, 1],
    [now, 0, 1],
  ] as const) {
    const log: FakeWsLog = { sent: [] };
    const sender = makeFakeWs(log, attach(start, count));
    const room = new RoomDO(makeState("r", { map: new Map() }), makeEnv());
    await room.webSocketMessage(sender, frame);
    expect(log.serializedAttachment).toMatchObject({
      rateMessageCount: expected,
      rateWindowStartedAt: expected === 1 ? now : start,
    });
  }
  const peer = (at: unknown, n: unknown) => makeFakeWs({ sent: [] }, attach(at, n));
  const peers = [
    peer(now - 9999, 300),
    peer(now, 300),
    peer(now, 300),
    peer(now, 300),
    peer(now, 299),
    peer(now - 10000, 1),
    peer(now + 1, 1),
    peer(now, "1"),
    peer(String(now), 1),
  ];
  const room = new RoomDO(makeWsAwareState("r", { map: new Map() }, peers).state, makeEnv());
  const send = async () => {
    const log: FakeWsLog = { sent: [] };
    await room.webSocketMessage(makeFakeWs(log, attach(now, 0)), frame);
    return log;
  };
  expect((await send()).closed).not.toBe(true);
  expect(await send()).toMatchObject({
    closeCode: 1008,
    closeReason: "Room message rate exceeded",
  });
  clock.mockReturnValue(now + 1);
  expect((await send()).closed).not.toBe(true);
});

it("keeps the next child watermark monotone on replacement, independent of the first-child flag", async () => {
  for (const [prior, next, flag, expected] of [
    [3, 4, "1", 4],
    [7, 2, "1", 7],
    [3, 3, "0", 3],
    [3, 1, "1", 3],
    ["7", 4, "1", 4],
    [4.5, 2, "1", 2],
    [3, 8.1, "1", 3],
    [3, 10, "0", 10],
  ] as const) {
    const record: FakeStorageRecord = { map: new Map() };
    record.map.set(STORAGE_KEYS.metaNextChildIndex, prior);
    const room = new RoomDO(makeState("book", record), makeEnv());
    const res = await room.fetch(
      new Request("https://do/_do/snapshot?name=book", {
        method: "PUT",
        headers: { "X-EC-First-Child": flag, "X-EC-Next-Child": String(next) },
        body: "version:1.5\n",
      }),
    );
    expect(res.status).toBe(201);
    expect(record.map.get(STORAGE_KEYS.metaNextChildIndex)).toBe(expected);
    expect(record.map.has("meta:committed-first-child")).toBe(
      flag === "1" && next > 1 && Number.isInteger(next),
    );
  }
});

it("reports exact octets and source visibility on a multi-chunk save", async () => {
  for (const privateSheet of [true, false]) {
    const record: FakeStorageRecord = { map: new Map() };
    if (privateSheet) markPrivate(record);
    record.map.set(STORAGE_KEYS.snapshotMeta, { chunks: 2, bytes: 8 });
    record.map.set(snapshotChunkKey(0), "表");
    record.map.set(snapshotChunkKey(1), "💡!");
    const room = new RoomDO(makeState("book", record), makeEnv());
    const res = await room.fetch(
      new Request("https://do/_do/snapshot?name=book", { headers: { "X-EC-Uid": "uid-owner" } }),
    );
    expect(res.headers.get("Content-Length")).toBe("8");
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("X-EC-Source-Private")).toBe(privateSheet ? "1" : "0");
    expect(await res.text()).toBe("表💡!");
  }
});
