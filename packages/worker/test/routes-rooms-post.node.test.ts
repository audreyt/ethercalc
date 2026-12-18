import { describe, expect, it } from 'vite-plus/test';
import * as XLSX from '@e965/xlsx';
import type { Env } from '../src/env.ts';
import { buildApp } from '../src/index.ts';
import { computeAuth } from '../src/lib/auth.ts';
import {
  MAX_CRON_ROWS_GLOBAL,
  MAX_CRON_ROWS_PER_ROOM,
} from '../src/lib/cron.ts';

/**
 * Node-env tests for POST /_/:room (command execution). The Hono
 * route glue itself is ignored-file'd out of coverage (see sec 5.2),
 * but we assert the route's dispatch shape against a spy DO namespace.
 *
 * Pure-logic helpers (isLoadClipboard, isMultiCascade, ...) are
 * covered independently in lib-loadclipboard.node.test.ts and
 * post-command.node.test.ts.
 *
 * Note: Phase 5.1 landed a `?name=<room>` query param on every DO
 * fetch via do-dispatch.ts. Tests use `.includes(path)` instead of
 * `.endsWith(path)` to stay robust to that.
 */

interface Call {
  url: string;
  method: string;
  bodyText?: string;
  /** `X-EC-Uid` header the route layer attached to the DO fetch (null = none). */
  uid: string | null;
}

interface FakeStub {
  fetch(
    input: Request | string,
    init?: RequestInit,
  ): Promise<Response>;
}

function makeFakeRoomNamespace(responder: (call: Call) => Response): {
  env: Env;
  calls: Call[];
} {
  const calls: Call[] = [];
  const stub: FakeStub = {
    async fetch(input, init) {
      const url = typeof input === 'string' ? input : input.url;
      let bodyText: string | undefined;
      if (init?.body !== undefined) {
        bodyText =
          typeof init.body === 'string'
            ? init.body
            : await new Response(init.body as BodyInit).text();
      } else if (typeof input !== 'string' && input.method !== 'GET') {
        bodyText = await input.text();
      }
      const method =
        init?.method ?? (typeof input === 'string' ? 'GET' : input.method);
      const headers = new Headers(
        init?.headers ?? (typeof input === 'string' ? undefined : input.headers),
      );
      const call: Call = {
        url,
        method,
        uid: headers.get('X-EC-Uid'),
        ...(bodyText !== undefined ? { bodyText } : {}),
      };
      calls.push(call);
      return responder(call);
    },
  };
  const env: Env = {
    ROOM: {
      idFromName: (n: string) => ({ n }) as unknown as DurableObjectId,
      get: () => stub as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  };
  return { env, calls };
}

const AUTH_UID = 'uid-passkey-1';
const AUTH_EXP = Number.MAX_SAFE_INTEGER;
const AUTH_COOKIE = '__Host-ec_sess=tok-valid';

/**
 * Layer a fake AUTH namespace over `env` so `getSessionPrincipal` resolves
 * `AUTH_UID` plus its future expiration for any `__Host-ec_sess` cookie.
 */
function withAuth(env: Env, uid: string = AUTH_UID): Env {
  return {
    ...env,
    ETHERCALC_AUTH: '1',
    AUTH: {
      idFromName: () => ({}) as DurableObjectId,
      get: () =>
        ({
          fetch: async () => Response.json({ uid, exp: AUTH_EXP }),
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  };
}

/**
 * D1 stub that records effect ordering into the shared `events` list.
 * Shape-compatible with `upsertCronTriggers` (prepare/bind/run/batch)
 * plus the `withCronSchema` retry wrapper (exec).
 */
function makeRecordingDb(events: string[]): D1Database {
  const stmt = {
    bind: (..._args: unknown[]) => stmt,
    run: async () => {
      events.push('d1:run');
      return {} as never;
    },
  };
  return {
    prepare: () => stmt,
    batch: async (_stmts: unknown[]) => {
      events.push('d1:batch');
      return [] as never;
    },
    exec: async () => ({}) as never,
  } as unknown as D1Database;
}

/**
 * D1 stub where ANY access throws — proves a code path never touches
 * the database (the route would surface a 500 instead of the verdict).
 */
function makePoisonedDb(): D1Database {
  const poison = () => {
    throw new Error('D1 must not be touched when the DO denies the write');
  };
  return {
    prepare: poison,
    batch: poison,
    exec: poison,
  } as unknown as D1Database;
}

describe('POST /_/:room — command execution', () => {
  it('returns 400 for an empty body', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => new Response('OK'));
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', { method: 'POST' }),
      env as never,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Please send command');
    expect(calls).toHaveLength(0);
  });

  it('rejects an oversized text command before RoomDO dispatch', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => new Response('OK'));
    const response = await buildApp().fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          'Content-Length': String(1024 * 1024 + 1),
        },
        body: 'set A1 value n 1',
      }),
      env as never,
    );
    expect(response.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('decodes an xlsx body into a loadclipboard+paste dispatch (202)', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response(null, { status: 202 }),
    );
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const XLSX = await import('@e965/xlsx');
    const ws = { '!ref': 'A1:A1', A1: { t: 's', v: 'hi' } };
    const book = (XLSX as any).utils.book_new();
    (XLSX as any).utils.book_append_sheet(book, ws, 'Sheet1');
    const bytes = new Uint8Array(
      (XLSX as any).write(book, { bookType: 'xlsx', type: 'array' }) as ArrayBufferLike,
    );
    /* eslint-enable @typescript-eslint/no-explicit-any */
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: {
          'content-type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        body: bytes as unknown as BodyInit,
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = (await res.json()) as { command: string[] };
    expect(body.command[0]).toMatch(/^loadclipboard /);
    expect(body.command[body.command.length - 1]).toBe('paste A1 all');
    // The decoded command pair is dispatched to the DO as a newline batch.
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch).toBeDefined();
    expect(dispatch!.method).toBe('POST');
    expect(dispatch!.bodyText).toBe(body.command.join('\n'));
  });

  it('an empty/cell-less xlsx body is a no-op 202 that skips the DO', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw new Error('should not reach DO');
    });
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const XLSX = await import('@e965/xlsx');
    const ws = { '!ref': 'A1:A1' };
    const book = (XLSX as any).utils.book_new();
    (XLSX as any).utils.book_append_sheet(book, ws, 'Sheet1');
    const bytes = new Uint8Array(
      (XLSX as any).write(book, { bookType: 'xlsx', type: 'array' }) as ArrayBufferLike,
    );
    /* eslint-enable @typescript-eslint/no-explicit-any */
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: {
          'content-type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        body: bytes as unknown as BodyInit,
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as { command: string[] };
    expect(body.command).toEqual([]);
    // No commands → no DO dispatch.
    expect(calls.find((c) => c.url.includes('/_do/commands'))).toBeUndefined();
  });

  it('filters the banned text-wiki format command (echoed but not executed)', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response(null, { status: 202 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          command: 'set sheet defaulttextvalueformat text-wiki',
        }),
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = (await res.json()) as { command: string };
    expect(body.command).toBe('set sheet defaulttextvalueformat text-wiki');
    expect(calls).toHaveLength(0);
  });

  it('forwards a JSON string command to /_do/commands as-is', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response(null, { status: 202 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'set A1 value n 1' }),
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as { command: string };
    expect(body.command).toBe('set A1 value n 1');
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch).toBeDefined();
    expect(dispatch!.method).toBe('POST');
    expect(dispatch!.bodyText).toBe('set A1 value n 1');
  });

  it('forwards a JSON array command as a newline-joined batch', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response(null, { status: 202 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          command: ['set A1 value n 1', 'set A2 value n 2'],
        }),
      }),
      env as never,
    );
    const body = (await res.json()) as { command: string[] };
    expect(body.command).toEqual(['set A1 value n 1', 'set A2 value n 2']);
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch!.bodyText).toBe('set A1 value n 1\nset A2 value n 2');
  });

  it('forwards a text/x-socialcalc command body to /_do/commands', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) {
        return new Response('', { status: 404 });
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'set A1 value n 42',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch!.bodyText).toBe('set A1 value n 42');
    // No loadclipboard snapshot read -- non-LC bodies skip the branch.
    const snapshotCalls = calls.filter((c) => c.url.includes('/_do/snapshot'));
    expect(snapshotCalls).toHaveLength(0);
  });

  it('auto-enriches loadclipboard with paste A2 all when snapshot is empty', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) return new Response('', { status: 404 });
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'loadclipboard cell:A1:t:hi\\ncopiedfrom:A1:A1\\n',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as { command: string[] };
    expect(body.command).toEqual([
      'loadclipboard cell:A1:t:hi\\ncopiedfrom:A1:A1\\n',
      'paste A2 all',
    ]);
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch!.bodyText).toBe(
      'loadclipboard cell:A1:t:hi\\ncopiedfrom:A1:A1\\n\npaste A2 all',
    );
  });

  it('auto-enriches loadclipboard with paste A(lastrow+1) when snapshot has sheet dim', async () => {
    const { env } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) {
        return new Response('version:1.5\nsheet:c:3:r:5:tvf:g\n');
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'loadclipboard foo',
      }),
      env as never,
    );
    const body = (await res.json()) as { command: string[] };
    expect(body.command).toEqual(['loadclipboard foo', 'paste A6 all']);
  });

  it('loadclipboard with ?row=N prepends insertrow + paste at that row', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) {
        return new Response('version:1.5\nsheet:c:3:r:5:tvf:g\n');
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r?row=7', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'loadclipboard foo',
      }),
      env as never,
    );
    const body = (await res.json()) as { command: string[] };
    expect(body.command).toEqual([
      'loadclipboard foo',
      'insertrow A7',
      'paste A7 all',
    ]);
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch!.bodyText).toBe(
      'loadclipboard foo\ninsertrow A7\npaste A7 all',
    );
  });

  it('multi-cascade clears the table row without moving another room', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot') && call.method === 'GET') {
        return new Response(
          'version:1.5\n' +
            'sheet:c:2:r:5:tvf:g\n' +
            'cell:A5:t:/r.1\n',
          { status: 200 },
        );
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'set A5:B3 empty multi-cascade',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    const renameCall = calls.find((c) => c.url.includes('/_do/rename'));
    expect(renameCall).toBeUndefined();
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch!.bodyText).toBe('set A5:B3 empty multi-cascade');
  });

  it('multi-cascade: does NOT rename a foreign room (H-4 cross-tenant guard)', async () => {
    // SECURITY: the target room name is read from attacker-controllable
    // cell text. A name outside this room's `<room>.` namespace must be
    // ignored so a POST can't move/destroy an unrelated tenant's room.
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot') && call.method === 'GET') {
        return new Response(
          'version:1.5\n' +
            'sheet:c:2:r:5:tvf:g\n' +
            'cell:A5:t:/victim-room\n',
          { status: 200 },
        );
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'set A5:B3 empty multi-cascade',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    // No rename fired — the foreign room is untouched.
    expect(calls.find((c) => c.url.includes('/_do/rename'))).toBeUndefined();
    // The command itself still executes (legacy "proceed regardless").
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch!.bodyText).toBe('set A5:B3 empty multi-cascade');
  });

  it('multi-cascade: does NOT rename a prefix-sibling that is not a sub-room', async () => {
    // `r-evil` shares the literal prefix `r` but is NOT `r.<...>`; the
    // dot-boundary check must reject it.
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot') && call.method === 'GET') {
        return new Response(
          'version:1.5\nsheet:c:2:r:5:tvf:g\ncell:A5:t:/r-evil\n',
          { status: 200 },
        );
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'set A5:B3 empty multi-cascade',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    expect(calls.find((c) => c.url.includes('/_do/rename'))).toBeUndefined();
  });

  it('multi-cascade: proceeds without rename when snapshot has no matching cell', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot') && call.method === 'GET') {
        return new Response('version:1.5\n');
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'set A1:B2 empty multi-cascade',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    expect(calls.find((c) => c.url.includes('/_do/rename'))).toBeUndefined();
  });

  it('multi-cascade: proceeds without rename when snapshot is absent', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot') && call.method === 'GET') {
        return new Response('', { status: 404 });
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'set A1:B2 empty multi-cascade',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    expect(calls.find((c) => c.url.includes('/_do/rename'))).toBeUndefined();
  });

  it('empty JSON command body returns 400', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => new Response('OK'));
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: '' }),
      }),
      env as never,
    );
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('?row=abc (non-numeric) falls back to snapshot-derived row', async () => {
    const { env } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) {
        return new Response('', { status: 404 });
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r?row=notanumber', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'loadclipboard foo',
      }),
      env as never,
    );
    const body = (await res.json()) as { command: string[] };
    expect(body.command).toEqual(['loadclipboard foo', 'paste A2 all']);
  });

  it('returns 413 when the xlsx zip contains oversized XML files', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw new Error('should not reach DO');
    });
    // Construct a fake zip that will trigger ImportArchiveTooLargeError
    const bytes = makeFakeZipCentralDirectory([
      { name: 'xl/worksheets/sheet2.xml', compressedSize: 10, uncompressedSize: 26 * 1024 * 1024 },
    ]);
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: {
          'content-type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        body: bytes as unknown as BodyInit,
      }),
      env as never,
    );
    expect(res.status).toBe(413);
    const body = await res.text();
    expect(body).toContain('xlsx/ods import expands to');
    expect(calls.find((c) => c.url.includes('/_do/commands'))).toBeUndefined();
  });

  it('returns 400 when xlsx cells exceed SocialCalc ZZ column', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw new Error('should not reach DO');
    });
    const XLSX = await import('@e965/xlsx');
    const ws = {
      '!ref': 'A1:AAA1',
      A1: { t: 'n', v: 1 },
      AAA1: { t: 'n', v: 703 },
    };
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, ws, 'Sheet1');
    const bytes = new Uint8Array(
      XLSX.write(book, { bookType: 'xlsx', type: 'array' }) as ArrayBufferLike,
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: {
          'content-type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        body: bytes as unknown as BodyInit,
      }),
      env as never,
    );
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toMatch(/ZZ/);
    expect(body).toContain('AAA1');
    expect(calls.find((c) => c.url.includes('/_do/commands'))).toBeUndefined();
  });

  it('returns 413 for a sparse workbook with oversized declared area', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw new Error('should not reach DO');
    });
    const ws = {
      '!ref': 'A1:A200001',
      A200001: { t: 'n', v: 1 },
    };
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, ws, 'Sheet1');
    const bytes = new Uint8Array(
      XLSX.write(book, { bookType: 'xlsx', type: 'array' }) as ArrayBufferLike,
    );
    const res = await buildApp().fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: {
          'content-type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        body: bytes as unknown as BodyInit,
      }),
      env as never,
    );
    expect(res.status).toBe(413);
    expect(await res.text()).toMatch(/dimensions/i);
    expect(calls).toHaveLength(0);
  });

  it('returns 400 when text/csv cells exceed SocialCalc ZZ column', async () => {
    // Pins rooms.ts csv-deferred ImportColumnOutOfRangeError → 400 mapping.
    // SheetJS reads a 703-column CSV as A1:AAA1; enforceSocialCalcColumnLimit
    // rejects before loadclipboard dispatch.
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw new Error('should not reach DO');
    });
    const cells = Array(703).fill('');
    cells[0] = '1';
    cells[702] = '703';
    const csv = `${cells.join(',')}\n`;
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: csv,
      }),
      env as never,
    );
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toMatch(/ZZ/);
    expect(body).toMatch(/column/i);
    expect(body).toContain('AAA1');
    expect(calls.find((c) => c.url.includes('/_do/commands'))).toBeUndefined();
    expect(calls.find((c) => c.url.includes('/_do/snapshot'))).toBeUndefined();
  });

  it('rejects a large CSV before dispatching a command', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw new Error('should not reach DO');
    });
    const response = await buildApp().fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: 'x'.repeat(1024 * 1024 + 1),
      }),
      env as never,
    );
    expect(response.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('POST text/csv converts to loadclipboard+paste and dispatches enriched array (202)', async () => {
    // Snapshot ends at row 5 → paste at A6.
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) {
        return new Response('version:1.5\nsheet:c:3:r:5:tvf:g\n');
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const csv = '"#url","#title"\n"/r.1","Sheet1"\n';
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: csv,
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = (await res.json()) as { command: string[] };
    expect(body.command).toHaveLength(2);
    expect(body.command[0]).toMatch(/^loadclipboard /);
    expect(body.command[1]).toBe('paste A6 all');
    // Exactly one DO commands dispatch, body is the array joined by \n.
    const dispatches = calls.filter((c) => c.url.includes('/_do/commands'));
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.bodyText).toBe(body.command.join('\n'));
    // Raw CSV must NOT be sent to the DO.
    expect(dispatches[0]!.bodyText).not.toContain('"#url"');
  });

  it('POST text/csv imports a SYLK-looking body as CSV text, not via SheetJS sniffing', async () => {
    // `ID` at offset 0 selects SheetJS's SYLK reader, where `C;Y<row>`
    // allocates every row up to <row> (Y999999999 exhausts the heap). The
    // CSV route must treat the body as three one-column rows of text. Keep
    // the row small here so a regression fails the assertions, not the run.
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) return new Response('');
      return new Response(null, { status: 202 });
    });
    const res = await buildApp().fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: 'ID;PWXL;N;E\nC;Y5;X1;K1\nE\n',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as { command: string[] };
    expect(body.command).toHaveLength(2);
    expect(body.command[0]).toContain('cell\\cA1\\ct\\cID;PWXL;N;E');
    expect(body.command[0]).toContain('cell\\cA2\\ct\\cC;Y5;X1;K1');
    expect(body.command[0]).toContain('copiedfrom\\cA1\\cA3');
    expect(body.command[0]).not.toContain('cell\\cA5');
    const dispatches = calls.filter((c) => c.url.includes('/_do/commands'));
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.bodyText).toBe(body.command.join('\n'));
  });

  it('POST text/csv decodes the body as UTF-8', async () => {
    const { env } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) return new Response('');
      return new Response(null, { status: 202 });
    });
    const res = await buildApp().fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: 'caf\u00e9,\u9810\u7b97\n',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as { command: string[] };
    expect(body.command[0]).toContain('cell\\cA1\\ct\\ccaf\u00e9');
    expect(body.command[0]).toContain('cell\\cB1\\ct\\c\u9810\u7b97');
  });

  it('POST text/csv with no cells is a no-op 202', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw new Error('should not reach DO');
    });
    const res = await buildApp().fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: '\n',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ command: [] });
    expect(calls).toHaveLength(0);
  });

  // The generated `loadclipboard <save>` is as large as the import budget
  // however small the (compressed) upload, and JSON escaping grows it again:
  // echoing it would hold that much per reply a client leaves unread.
  it.each([
    [
      'xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'paste A1 all',
      (): Uint8Array => {
        const text = 'x'.repeat(32_767);
        const ws: XLSX.WorkSheet = { '!ref': 'A1:A40' };
        for (let row = 1; row <= 40; row++) ws[`A${row}`] = { t: 's', v: text };
        const book = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(book, ws, 'Sheet1');
        return new Uint8Array(
          XLSX.write(book, { bookType: 'xlsx', type: 'array', compression: true }) as ArrayBufferLike,
        );
      },
    ],
    [
      'csv',
      'text/csv',
      'paste A2 all',
      (): Uint8Array => new TextEncoder().encode(`${'x'.repeat(32_767)}\n`.repeat(40)),
    ],
  ])('runs a %s import larger than a posted command in full but does not echo it back', async (_name, contentType, paste, body) => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot')) return new Response('', { status: 404 });
      return new Response(null, { status: 202 });
    });
    const response = await buildApp().fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: body() as unknown as BodyInit,
      }),
      env as never,
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ command: ['loadclipboard', paste] });
    const dispatches = calls.filter((c) => c.url.includes('/_do/commands'));
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]!.bodyText!.startsWith('loadclipboard version\\c1.5\\n')).toBe(true);
    expect(dispatches[0]!.bodyText!.endsWith(`\n${paste}`)).toBe(true);
    expect(dispatches[0]!.bodyText!.length).toBeGreaterThan(40 * 32_767);
  });
});

function makeFakeZipCentralDirectory(
  entries: Array<{ name: string; compressedSize: number; uncompressedSize: number }>
): Uint8Array {
  const localHeader = new Uint8Array(30);
  localHeader.set([0x50, 0x4b, 0x03, 0x04]);
  const cdHeaders: Uint8Array[] = [];
  let cdSize = 0;
  for (const entry of entries) {
    const nameBytes = new TextEncoder().encode(entry.name);
    const header = new Uint8Array(46 + nameBytes.length);
    header[0] = 0x50;
    header[1] = 0x4b;
    header[2] = 0x01;
    header[3] = 0x02;
    header[20] = entry.compressedSize & 0xff;
    header[21] = (entry.compressedSize >> 8) & 0xff;
    header[22] = (entry.compressedSize >> 16) & 0xff;
    header[23] = (entry.compressedSize >> 24) & 0xff;
    header[24] = entry.uncompressedSize & 0xff;
    header[25] = (entry.uncompressedSize >> 8) & 0xff;
    header[26] = (entry.uncompressedSize >> 16) & 0xff;
    header[27] = (entry.uncompressedSize >> 24) & 0xff;
    header[28] = nameBytes.length & 0xff;
    header[29] = (nameBytes.length >> 8) & 0xff;
    header.set(nameBytes, 46);
    cdHeaders.push(header);
    cdSize += header.length;
  }
  const eocd = new Uint8Array(22);
  eocd[0] = 0x50;
  eocd[1] = 0x4b;
  eocd[2] = 0x05;
  eocd[3] = 0x06;
  eocd[8] = entries.length & 0xff;
  eocd[9] = (entries.length >> 8) & 0xff;
  eocd[10] = entries.length & 0xff;
  eocd[11] = (entries.length >> 8) & 0xff;
  eocd[12] = cdSize & 0xff;
  eocd[13] = (cdSize >> 8) & 0xff;
  eocd[14] = (cdSize >> 16) & 0xff;
  eocd[15] = (cdSize >> 24) & 0xff;
  eocd[16] = localHeader.length;
  eocd[17] = 0;
  eocd[18] = 0;
  eocd[19] = 0;
  const result = new Uint8Array(localHeader.length + cdSize + eocd.length);
  result.set(localHeader);
  let pos = localHeader.length;
  for (const header of cdHeaders) {
    result.set(header, pos);
    pos += header.length;
  }
  result.set(eocd, pos);
  return result;
}

function makeOneCellXlsx(): Uint8Array {
  const ws: XLSX.WorkSheet = { '!ref': 'A1:A1', A1: { t: 's', v: 'hi' } };
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, ws, 'Sheet1');
  return new Uint8Array(
    XLSX.write(book, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer,
  );
}

describe('POST /_/:room — DO write verdict gating (Phase A)', () => {
  it('propagates a DO 403 on the commands write verbatim', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/locked', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'set A1 value n 1' }),
      }),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Forbidden');
  });

  it('propagates a DO 401 on the commands write verbatim', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Unauthorized', { status: 401 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/locked', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'set A1 value n 1' }),
      }),
      env as never,
    );
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('Unauthorized');
  });

  it('propagates a DO 403 on the xlsx-decoded commands dispatch', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/locked', {
        method: 'POST',
        headers: {
          'content-type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        body: makeOneCellXlsx() as unknown as BodyInit,
      }),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
  });

  it('threads the verified principal to the commands dispatch', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response(null, { status: 202 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Cookie: AUTH_COOKIE,
          'X-EC-Uid': 'uid-forged',
        },
        body: JSON.stringify({ command: 'set A1 value n 1' }),
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(202);
    const dispatch = calls.find((c) => c.url.includes('/_do/commands'));
    expect(dispatch!.uid).toBe(AUTH_UID);
  });

  it('a DO 403 write verdict yields ZERO D1 writes for settimetrigger', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request(`https://t.test/_/locked?auth=${await computeAuth('operator-key', 'locked')}`, {
        method: 'POST',
        headers: {
          'content-type': 'text/x-socialcalc',
          Authorization: 'Bearer operator-token',
        },
        body: 'settimetrigger A1 100,200',
      }),
      {
        ...env,
        ETHERCALC_KEY: 'operator-key',
        ETHERCALC_MIGRATE_TOKEN: 'operator-token',
        DB: makePoisonedDb(),
      } as never,
    );
    // A poisoned D1 stub throws on ANY access — reaching it would
    // surface a 500 instead of the propagated verdict below.
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
  });

  it('settimetrigger D1 upsert lands only after the DO write succeeds', async () => {
    const events: string[] = [];
    const { env } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/commands')) events.push('do:commands');
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request(`https://t.test/_/r?auth=${await computeAuth('operator-key', 'r')}`, {
        method: 'POST',
        headers: {
          'content-type': 'text/x-socialcalc',
          Authorization: 'Bearer operator-token',
        },
        body: 'settimetrigger A1 100,200',
      }),
      {
        ...env,
        ETHERCALC_KEY: 'operator-key',
        ETHERCALC_MIGRATE_TOKEN: 'operator-token',
        DB: makeRecordingDb(events),
      } as never,
    );
    expect(res.status).toBe(202);
    expect(events).toEqual(['do:commands', 'd1:batch']);
  });

  it('stores a cell that many settimetrigger lines name with one D1 transaction', async () => {
    const events: string[] = [];
    const { env } = makeFakeRoomNamespace(() => new Response(null, { status: 202 }));
    const res = await buildApp().fetch(
      new Request(`https://t.test/_/r?auth=${await computeAuth('operator-key', 'r')}`, {
        method: 'POST',
        headers: {
          'content-type': 'text/x-socialcalc',
          Authorization: 'Bearer operator-token',
        },
        body: Array.from({ length: 1000 }, (_, i) => `settimetrigger A1 ${i}`).join('\n'),
      }),
      {
        ...env,
        ETHERCALC_KEY: 'operator-key',
        ETHERCALC_MIGRATE_TOKEN: 'operator-token',
        DB: makeRecordingDb(events),
      } as never,
    );
    expect(res.status).toBe(202);
    expect(events).toEqual(['d1:batch']);
  });

  it('refuses settimetrigger for more cells than a room may hold rows', async () => {
    const post = async (cells: readonly string[], DB: D1Database) => {
      const { env, calls } = makeFakeRoomNamespace(() => new Response(null, { status: 202 }));
      const res = await buildApp().fetch(
        new Request(`https://t.test/_/r?auth=${await computeAuth('operator-key', 'r')}`, {
          method: 'POST',
          headers: {
            'content-type': 'text/x-socialcalc',
            Authorization: 'Bearer operator-token',
          },
          body: cells.map((cell) => `settimetrigger ${cell} 100`).join('\n'),
        }),
        {
          ...env,
          ETHERCALC_KEY: 'operator-key',
          ETHERCALC_MIGRATE_TOKEN: 'operator-token',
          DB,
        } as never,
      );
      return { res, calls };
    };
    const cells = Array.from({ length: MAX_CRON_ROWS_PER_ROOM + 1 }, (_, i) => `A${i + 1}`);
    // One cell over: nothing reaches the DO or D1.
    const over = await post(cells, makePoisonedDb());
    expect(over.res.status).toBe(413);
    expect(await over.res.text()).toBe('Too many settimetrigger cells');
    expect(over.calls).toHaveLength(0);
    // At the limit the command is still accepted, one D1 batch per cell.
    const events: string[] = [];
    const atLimit = await post(cells.slice(1), makeRecordingDb(events));
    expect(atLimit.res.status).toBe(202);
    expect(events).toHaveLength(MAX_CRON_ROWS_PER_ROOM);
  });

  it('replays only the last settimetrigger line of a cell against D1', async () => {
    const bound: unknown[][] = [];
    const stmt = {
      bind: (...args: unknown[]) => {
        bound.push(args);
        return stmt;
      },
    };
    const DB = {
      prepare: () => stmt,
      batch: async () => [],
    } as unknown as D1Database;
    const { env } = makeFakeRoomNamespace(() => new Response(null, { status: 202 }));
    // More lines than the room quota, but they name two cells only.
    const lines = [
      ...Array.from({ length: MAX_CRON_ROWS_PER_ROOM }, () => 'settimetrigger A1 100'),
      'settimetrigger B2 200',
      'settimetrigger A1 300',
    ];
    const res = await buildApp().fetch(
      new Request(`https://t.test/_/r?auth=${await computeAuth('operator-key', 'r')}`, {
        method: 'POST',
        headers: {
          'content-type': 'text/x-socialcalc',
          Authorization: 'Bearer operator-token',
        },
        body: lines.join('\n'),
      }),
      {
        ...env,
        ETHERCALC_KEY: 'operator-key',
        ETHERCALC_MIGRATE_TOKEN: 'operator-token',
        DB,
      } as never,
    );
    expect(res.status).toBe(202);
    // Per cell: the DELETE bind, then one INSERT bind for the last line.
    expect(bound).toEqual([
      ['r', 'A1'],
      ['r', 'A1', 300, MAX_CRON_ROWS_PER_ROOM, MAX_CRON_ROWS_GLOBAL],
      ['r', 'B2'],
      ['r', 'B2', 200, MAX_CRON_ROWS_PER_ROOM, MAX_CRON_ROWS_GLOBAL],
    ]);
  });

  it('checks the scheduling credential against the encoded room name', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) =>
      call.url.includes('/_do/access')
        ? Response.json({ isPrivate: true, canWrite: true })
        : new Response(null, { status: 202 }),
    );
    const app = buildApp();
    const token = await computeAuth('operator-key', 'Q3%20budget');
    const post = (path: string, base: Env): Response | Promise<Response> =>
      app.fetch(
        new Request(`https://t.test/_/${path}?auth=${token}`, {
          method: 'POST',
          headers: {
            'content-type': 'text/x-socialcalc',
            Cookie: AUTH_COOKIE,
            Authorization: 'Bearer operator-token',
          },
          body: 'settimetrigger A1 100,200',
        }),
        {
          ...base,
          ETHERCALC_KEY: 'operator-key',
          ETHERCALC_MIGRATE_TOKEN: 'operator-token',
        } as never,
      );
    // The token of "Q3 budget" signs "Q3%20budget" ...
    expect((await post('Q3%20budget', env)).status).toBe(202);
    // ... and is not the credential of the room literally named "Q3%20budget",
    // even for a signed-in writer of that room.
    calls.length = 0;
    expect((await post('Q3%2520budget', withAuth(env))).status).toBe(403);
    expect(calls.some((call) => call.url.includes('/_do/access'))).toBe(true);
    expect(calls.some((call) => call.url.includes('/_do/commands'))).toBe(false);
  });

  it('does not schedule for a room token without the operator bearer', async () => {
    // `GET /_new` hands every visitor the token of a fresh room.
    const auth = await computeAuth('operator-key', 'r');
    for (const [token, headers] of [
      ['operator-token', {}],
      ['operator-token', { Authorization: 'Bearer wrong-token' }],
      [undefined, { Authorization: 'Bearer ' }],
    ] as const) {
      const { env, calls } = makeFakeRoomNamespace(
        () => new Response(null, { status: 202 }),
      );
      const res = await buildApp().fetch(
        new Request(`https://t.test/_/r?auth=${auth}`, {
          method: 'POST',
          headers: { 'content-type': 'text/x-socialcalc', ...headers },
          body: 'settimetrigger A1 100,200',
        }),
        {
          ...env,
          ETHERCALC_KEY: 'operator-key',
          ETHERCALC_MIGRATE_TOKEN: token,
          DB: makePoisonedDb(),
        } as never,
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toBe('Forbidden');
      expect(calls).toHaveLength(0);
    }
  });

  it('does not schedule for the operator bearer without the room token', async () => {
    // Both requests pass the edit gate (keyless identity path; workbook-parent
    // token on a TOC room) and stop at the scheduling gate.
    for (const [key, query] of [
      [undefined, ''],
      ['operator-key', `?auth=${await computeAuth('operator-key', '=r')}`],
    ] as const) {
      const { env, calls } = makeFakeRoomNamespace(
        () => new Response(JSON.stringify({ kind: 'multi' }), { status: 200 }),
      );
      const res = await buildApp().fetch(
        new Request(`https://t.test/_/r${query}`, {
          method: 'POST',
          headers: {
            'content-type': 'text/x-socialcalc',
            Authorization: 'Bearer operator-token',
          },
          body: 'settimetrigger A1 100,200',
        }),
        {
          ...env,
          ETHERCALC_KEY: key,
          ETHERCALC_MIGRATE_TOKEN: 'operator-token',
          DB: makePoisonedDb(),
        } as never,
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toBe('Forbidden');
      expect(calls.filter((call) => call.url.includes('/_do/commands'))).toHaveLength(0);
    }
  });

  it('does not schedule commands without the operator credential', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response(null, { status: 202 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'settimetrigger A1 100,200',
      }),
      { ...env, DB: makePoisonedDb() } as never,
    );
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('a DO 403 write verdict fires ZERO sibling renames for multi-cascade', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot') && call.method === 'GET') {
        // The cascade target IS resolvable (world-readable room) —
        // only the write verdict may gate the sibling rename.
        return new Response(
          'version:1.5\nsheet:c:2:r:5:tvf:g\ncell:A5:t:/r.1\n',
        );
      }
      if (call.url.includes('/_do/commands')) {
        return new Response('Forbidden', { status: 403 });
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'set A5:B3 empty multi-cascade',
      }),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
    expect(calls.find((c) => c.url.includes('/_do/rename'))).toBeUndefined();
  });

  it('multi-cascade leaves sibling rooms untouched after the commands write', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/snapshot') && call.method === 'GET') {
        return new Response(
          'version:1.5\nsheet:c:2:r:5:tvf:g\ncell:A5:t:/r.1\n',
        );
      }
      return new Response(null, { status: 202 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'set A5:B3 empty multi-cascade',
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    const commandsIdx = calls.findIndex((c) => c.url.includes('/_do/commands'));
    const renameIdx = calls.findIndex((c) => c.url.includes('/_do/rename'));
    expect(commandsIdx).toBeGreaterThanOrEqual(0);
    expect(renameIdx).toBe(-1);
  });
});
