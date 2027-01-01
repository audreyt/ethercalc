import { STORAGE_KEYS } from '@ethercalc/shared/storage-keys';
import { csvToSave } from '@ethercalc/socialcalc-headless';
import { describe, expect, it, vi } from 'vite-plus/test';

/**
 * Node-env tests for the route glue at src/routes/rooms.ts.
 *
 * The glue layer itself is excluded from the coverage gate (it lives in
 * /* istanbul ignore file *\/), but we still want route-shape regression
 * coverage — what `env.ROOM.fetch` call patterns does the Hono app emit?
 *
 * These tests stub the ROOM namespace with a spy that records every fetch
 * invocation, plumb that through a freshly-constructed Hono app, and
 * assert the shape of the forwarded request.
 */

import type { Env } from '../src/env.ts';
import { buildApp } from '../src/index.ts';
import { computeAuth } from '../src/lib/auth.ts';
import { MAX_SOCIALCALC_COL } from '../src/lib/command-limits.ts';
import { resetLiveRooms } from '../src/lib/live-rooms.ts';
import { RoomDO } from '../src/room.ts';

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
      const method = init?.method ?? (typeof input === 'string' ? 'GET' : input.method);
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
 * ROOM namespace whose stub is a real RoomDO with private storage already
 * seeded (`meta:access='private'` + ACL + snapshot). Used to prove the
 * ETHERCALC_AUTH kill switch never declassifies an existing private room.
 */
function makePrivateRoomDoNamespace(snapshot = 'PRIVATE-SECRET'): {
  env: Env;
  calls: Call[];
  record: { map: Map<string, unknown> };
} {
  const calls: Call[] = [];
  const record = { map: new Map<string, unknown>() };
  record.map.set(STORAGE_KEYS.metaAccess, 'private');
  record.map.set(STORAGE_KEYS.metaAcl, {
    owner: AUTH_UID,
    readers: [] as string[],
    writers: [] as string[],
  });
  record.map.set(STORAGE_KEYS.snapshot, snapshot);

  // Minimal Map-backed DurableObjectStorage (same shape room.node.test uses).
  const storage = {
    async get(key: unknown): Promise<unknown> {
      if (typeof key === 'string') return record.map.get(key);
      if (Array.isArray(key)) {
        const out = new Map<string, unknown>();
        for (const k of key) {
          if (typeof k === 'string' && record.map.has(k)) {
            out.set(k, record.map.get(k));
          }
        }
        return out;
      }
      throw new Error('unexpected get argument shape');
    },
    async put(key: unknown, value?: unknown): Promise<void> {
      if (typeof key === 'string') {
        record.map.set(key, value);
        return;
      }
      if (key !== null && typeof key === 'object') {
        for (const [k, v] of Object.entries(key)) record.map.set(k, v);
        return;
      }
      throw new Error('unexpected put argument shape');
    },
    async delete(key: unknown): Promise<boolean | number> {
      if (typeof key === 'string') return record.map.delete(key);
      if (Array.isArray(key)) {
        let n = 0;
        for (const k of key) {
          if (typeof k === 'string' && record.map.delete(k)) n += 1;
        }
        return n;
      }
      throw new Error('unexpected delete argument shape');
    },
    async deleteAll(): Promise<void> {
      record.map.clear();
    },
    async list(opts?: {
      prefix?: string;
      startAfter?: string;
      end?: string;
      reverse?: boolean;
      limit?: number;
    }): Promise<Map<string, unknown>> {
      const out = new Map<string, unknown>();
      const prefix = opts?.prefix ?? '';
      const startAfter = opts?.startAfter;
      const end = opts?.end;
      let keys = Array.from(record.map.keys())
        .filter((key) => key.startsWith(prefix) && (end === undefined || key < end))
        .filter((key) => startAfter === undefined || key > startAfter)
        .sort();
      if (opts?.reverse) keys.reverse();
      if (opts?.limit !== undefined) keys = keys.slice(0, opts.limit);
      for (const k of keys) out.set(k, record.map.get(k)!);
      return out;
    },
    async getAlarm(): Promise<number | null> {
      return null;
    },
    async setAlarm(): Promise<void> {},
    async deleteAlarm(): Promise<void> {},
    async transaction<T>(
      cb: (txn: DurableObjectTransaction) => Promise<T>,
    ): Promise<T> {
      return cb(storage as unknown as DurableObjectTransaction);
    },
  } as unknown as DurableObjectStorage;

  const state = {
    id: { toString: () => 'existing-private' } as DurableObjectId,
    storage,
    async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
      return cb();
    },
    getWebSockets(): WebSocket[] {
      return [];
    },
    waitUntil(): void {},
  } as unknown as DurableObjectState;

  const roomEnv: Env = { ROOM: {} as DurableObjectNamespace };
  const room = new RoomDO(state, roomEnv);

  const stub: FakeStub = {
    async fetch(input, init) {
      const url = typeof input === 'string' ? input : input.url;
      const method =
        init?.method ?? (typeof input === 'string' ? 'GET' : input.method);
      const headers = new Headers(
        init?.headers ??
          (typeof input === 'string' ? undefined : input.headers),
      );
      let bodyText: string | undefined;
      if (init?.body !== undefined) {
        bodyText =
          typeof init.body === 'string'
            ? init.body
            : await new Response(init.body as BodyInit).text();
      }
      calls.push({
        url,
        method,
        uid: headers.get('X-EC-Uid'),
        ...(bodyText !== undefined ? { bodyText } : {}),
      });
      // Forward the exact Worker→DO request into a real RoomDO instance
      // whose storage already holds meta:access=private + meta:acl.
      const forwarded = new Request(url, {
        method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });
      return room.fetch(forwarded);
    },
  };

  const env: Env = {
    ROOM: {
      idFromName: (n: string) => ({ n }) as unknown as DurableObjectId,
      get: () => stub as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace,
  };
  return { env, calls, record };
}

describe('route glue — env.ROOM dispatch shapes', () => {
  it('redirects only the configured origin www alias', async () => {
    const app = buildApp();
    const res = await app.fetch(
      new Request('http://www.ethercalc.net:8080/_exists/foo'),
      { ETHERCALC_ORIGIN: 'https://ethercalc.net' } as never,
    );
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe(
      'https://ethercalc.net/_exists/foo',
    );
  });

  it.each(['https://ethercalc.net', 'not a URL'])(
    'never redirects an untrusted Host under origin config %s',
    async (origin) => {
      const response = await buildApp().fetch(
        new Request('https://www.evil.test/_health'),
        { ETHERCALC_ORIGIN: origin } as never,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('Location')).toBeNull();
    },
  );

  it('GET /_exists/:room calls /_do/exists and returns bare boolean', async () => {
    const { env, calls } = makeFakeRoomNamespace(() =>
      new Response(JSON.stringify({ exists: 0 }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_exists/foo'),
      env as never,
    );
    expect(calls).toHaveLength(1);
    // `doFetch` threads `?name=<room>` so the DO can self-identify for
    // the Phase 5.1 D1 rooms-index mirror.
    expect(calls[0]!.url).toBe('https://do.local/_do/exists?name=foo');
    expect(calls[0]!.method).toBe('GET');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('false');
  });

  it('GET /_exists/:room returns "true" when DO says exists:1', async () => {
    const { env } = makeFakeRoomNamespace(() =>
      new Response(JSON.stringify({ exists: 1 }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_exists/foo'),
      env as never,
    );
    expect(await res.text()).toBe('true');
  });

  it('GET /_exists/:room returns 403 when room index is disabled', async () => {
    const { env, calls } = makeFakeRoomNamespace(() =>
      new Response(JSON.stringify({ exists: 1 }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_exists/foo'),
      {
        ...env,
        ETHERCALC_DISABLE_ROOM_INDEX: '1',
      } as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('_exists not available with CORS');
    expect(calls).toHaveLength(0);
  });

  it('GET /_exists/:room honours explicit room-index opt-out over legacy CORS', async () => {
    const { env } = makeFakeRoomNamespace(() =>
      new Response(JSON.stringify({ exists: 1 }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_exists/foo'),
      {
        ...env,
        ETHERCALC_DISABLE_ROOM_INDEX: '0',
        ETHERCALC_CORS: '1',
      } as never,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('true');
  });

  it('GET /_/:room reads /_do/snapshot via DO', async () => {
    const { env, calls } = makeFakeRoomNamespace(() =>
      new Response('SC-SAVE', {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/room42'),
      env as never,
    );
    expect(calls[0]!.url).toBe('https://do.local/_do/snapshot?name=room42');
    expect(calls[0]!.method).toBe('GET');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('SC-SAVE');
  });

  it('GET /_/:room forwards 404 from DO', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('', { status: 404 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/missing'),
      env as never,
    );
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  });

  it('GET /_/:room/access relays the anonymous capability verdict from RoomDO', async () => {
    const verdict = { isPrivate: false, canRead: true, canWrite: true };
    const { env, calls } = makeFakeRoomNamespace(() => Response.json(verdict));
    const app = buildApp();

    const res = await app.fetch(
      new Request('https://t.test/_/public-room/access'),
      env as never,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'https://do.local/_do/access?name=public-room',
      uid: null,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(verdict);
  });

  it('GET /_/:room/access preserves the public response contract', async () => {
    const { env } = makeFakeRoomNamespace(() => Response.json({
      isPrivate: true,
      canRead: false,
      canWrite: false,
      parented: true,
    }));
    const res = await buildApp().fetch(
      new Request('https://t.test/_/child/access'),
      env as never,
    );
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(Number(res.headers.get('content-length'))).toBe(new TextEncoder().encode(body).length);
    expect(JSON.parse(body)).toEqual({ isPrivate: true, canRead: false, canWrite: false });
  });

  it('GET /_/:room/access preserves a non-success verdict', async () => {
    const { env } = makeFakeRoomNamespace(() => new Response('Forbidden', {
      status: 403,
      headers: { 'X-Access-Reason': 'denied' },
    }));
    const res = await buildApp().fetch(
      new Request('https://t.test/_/child/access'),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('X-Access-Reason')).toBe('denied');
    expect(await res.text()).toBe('Forbidden');
  });

  it('GET /_/:room/access forwards only the verified session principal to RoomDO', async () => {
    const verdict = { isPrivate: true, canRead: true, canWrite: false };
    const { env, calls } = makeFakeRoomNamespace(() => Response.json(verdict));
    const app = buildApp();

    const res = await app.fetch(
      new Request('https://t.test/_/private-reader/access', {
        headers: { Cookie: AUTH_COOKIE, 'X-EC-Uid': 'forged-uid' },
      }),
      withAuth(env) as never,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'https://do.local/_do/access?name=private-reader',
      uid: AUTH_UID,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(verdict);
  });

  it('PUT /_/:room with text/x-socialcalc PUTs /_do/snapshot', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'PUT',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'my-snapshot',
      }),
      env as never,
    );
    expect(calls[0]!.method).toBe('PUT');
    expect(calls[0]!.url).toBe('https://do.local/_do/snapshot?name=r');
    expect(calls[0]!.bodyText).toBe('my-snapshot');
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('OK');
  });

  it('DELETE /_/:room rejects a public room when no key is configured', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const res = await buildApp().fetch(
      new Request('https://t.test/_/r', { method: 'DELETE' }),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('DELETE /_/:room rejects a public room when a key is set and auth is missing', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const res = await buildApp().fetch(
      new Request('https://t.test/_/r', { method: 'DELETE' }),
      { ...env, ETHERCALC_KEY: 'test-key' } as never,
    );
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('DELETE /_/:room calls DELETE /_do/all', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const app = buildApp();
    const token = await computeAuth('test-key', 'r');
    const res = await app.fetch(
      new Request(`https://t.test/_/r?auth=${token}`, { method: 'DELETE' }),
      { ...env, ETHERCALC_KEY: 'test-key' } as never,
    );
    expect(calls[0]!.method).toBe('DELETE');
    expect(calls[0]!.url).toBe('https://do.local/_do/all?name=r');
    expect(res.status).toBe(201);
  });

  it('DELETE /_/:room lets a verified private owner bypass legacy HMAC', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/access')) {
        return Response.json({ isPrivate: true, canRead: true, canWrite: true });
      }
      return new Response('OK', { status: 201 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/private-owner', {
        method: 'DELETE',
        headers: { Cookie: AUTH_COOKIE },
      }),
      {
        ...withAuth(env),
        ETHERCALC_KEY: 'test-key',
      } as never,
    );
    expect(res.status).toBe(201);
    expect(calls).toHaveLength(2);
    expect(calls[0]!).toMatchObject({
      method: 'GET',
      url: 'https://do.local/_do/access?name=private-owner',
      uid: AUTH_UID,
    });
    expect(calls[1]!).toMatchObject({
      method: 'DELETE',
      url: 'https://do.local/_do/all?name=private-owner',
      uid: AUTH_UID,
    });
  });

  it('DELETE /_/:room rejects auth=0 even for a verified private owner', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('unexpected', { status: 500 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/private-owner?auth=0', {
        method: 'DELETE',
        headers: { Cookie: AUTH_COOKIE },
      }),
      {
        ...withAuth(env),
        ETHERCALC_KEY: 'test-key',
      } as never,
    );
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['PUT', '/_/protected', 'snapshot'],
    ['POST', '/_/protected', 'set A1 value n 1'],
    ['POST', '/_', JSON.stringify({ room: 'protected', snapshot: 'data' })],
  ] as const)('requires a room capability for %s %s', async (method, path, body) => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const app = buildApp();
    const keyedEnv = { ...env, ETHERCALC_KEY: 'test-key' } as never;
    for (const token of ['', 'wrong', '0']) {
      const suffix = path.includes('?') ? '&' : '?';
      const res = await app.fetch(
        new Request(`https://t.test${path}${suffix}auth=${token}`, {
          method,
          headers: { 'Content-Type': path === '/_' ? 'application/json' : 'text/plain' },
          body,
        }),
        keyedEnv,
      );
      expect(res.status).toBe(403);
    }
    expect(calls.some((call) => call.method !== 'GET')).toBe(false);
    const token = await computeAuth('test-key', 'protected');
    const allowed = await app.fetch(
      new Request(`https://t.test${path}?auth=${token}`, {
        method,
        headers: { 'Content-Type': path === '/_' ? 'application/json' : 'text/plain' },
        body,
      }),
      keyedEnv,
    );
    expect(allowed.status).toBe(method === 'POST' && path !== '/_' ? 202 : 201);
    expect(calls.some((call) => call.method !== 'GET')).toBe(true);
  });

  it('allows fresh generated rooms without a pre-existing capability', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_', { method: 'POST', body: 'new save' }),
      { ...env, ETHERCALC_KEY: 'test-key' } as never,
    );
    expect(res.status).toBe(201);
    expect(calls).toHaveLength(1);
  });

  it('POST /_ with text/x-socialcalc generates a room and returns Location', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_', {
        method: 'POST',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'save',
      }),
      env as never,
    );
    expect(res.status).toBe(201);
    expect(calls[0]!.method).toBe('PUT');
    // Generated 12-char id, followed by ?name=<same-id>.
    expect(calls[0]!.url).toMatch(/^https:\/\/do\.local\/_do\/snapshot\?name=[a-z0-9]{12}$/);
    const body = await res.text();
    expect(body).toMatch(/^\/[a-z0-9]{12}$/);
    expect(res.headers.get('location')).toBe(`/_${body}`);
  });

  it('POST /_ with JSON + explicit room uses the supplied id', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: 'chosen', snapshot: 'x' }),
      }),
      env as never,
    );
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('/chosen');
    expect(calls[0]!.bodyText).toBe('x');
  });

  it('POST /_ with an invalid workbook does not create a room', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      // Body-preserving PUT — accept and echo.
      if (call.url.includes('/_do/snapshot')) {
        return new Response('', { status: 201 });
      }
      return new Response('', { status: 200 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_', {
        method: 'POST',
        headers: {
          'content-type':
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        body: 'PKZIP',
      }),
      env as never,
    );
    expect(res.status).toBe(400);
    expect(calls.some((c) => c.url.includes('/_do/snapshot'))).toBe(false);
  });

  it('rejects oversized CSV on create and replace before writing a snapshot', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('', { status: 201 }),
    );
    const body = `${'x,'.repeat(MAX_SOCIALCALC_COL)}x`;
    const app = buildApp();
    for (const [url, method] of [
      ['https://t.test/_', 'POST'],
      ['https://t.test/_/existing', 'PUT'],
    ] as const) {
      const response = await app.fetch(new Request(url, {
        method,
        headers: { 'content-type': 'text/csv' },
        body,
      }), env as never);
      expect(response.status).toBe(413);
    }
    expect(calls.some((call) => call.url.includes('/_do/snapshot'))).toBe(false);
  });

  it('PUT /_/:room with an invalid workbook leaves the room untouched', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('', { status: 201 }),
    );
    const res = await buildApp().fetch(
      new Request('https://t.test/_/existing', {
        method: 'PUT',
        headers: {
          'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
        body: 'PKZIP',
      }),
      env as never,
    );
    expect(res.status).toBe(400);
    expect(calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it.each(['same-origin', 'none'])('GET /_from/:template copies from %s navigation', async (site) => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/access')) {
        return Response.json({ isPrivate: false, parented: false, canRead: true });
      }
      // Path is `/_do/snapshot?name=<room>` — match the path prefix.
      if (call.url.startsWith('https://do.local/_do/snapshot') && call.method === 'GET') {
        return new Response('TPL-SNAP');
      }
      return new Response('OK', { status: 201 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/some-template', {
        headers: { 'Sec-Fetch-Site': site }, redirect: 'manual',
      }),
      env as never,
    );
    expect(res.status).toBe(302);
    const loc = res.headers.get('location') ?? '';
    expect(loc).toMatch(/^\/[a-z0-9]{12}$/);
    // Access, snapshot, then the new public room.
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url).toBe('https://do.local/_do/access?name=some-template');
    expect(calls[1]!.url).toBe('https://do.local/_do/snapshot?name=some-template');
    expect(calls[2]!.method).toBe('PUT');
    expect(calls[2]!.url).toMatch(/^https:\/\/do\.local\/_do\/snapshot\?name=[a-z0-9]{12}$/);
    expect(calls[2]!.bodyText).toBe('TPL-SNAP');
  });

  it('GET /_from/:template copies when the client sends no Fetch Metadata', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/access')) {
        return Response.json({ isPrivate: false, parented: false, canRead: true });
      }
      if (call.url.startsWith('https://do.local/_do/snapshot') && call.method === 'GET') {
        return new Response('TPL-SNAP');
      }
      return new Response('OK', { status: 201 });
    });
    const res = await buildApp().fetch(
      new Request('https://t.test/_from/some-template', { redirect: 'manual' }),
      env as never,
    );
    expect(res.status).toBe(302);
    expect(calls[0]!.url).toBe('https://do.local/_do/access?name=some-template');
    expect(calls.some((call) => call.method === 'PUT')).toBe(true);
  });

  it('GET /_from/:template pipes the template into the new room and relays a busy target', async () => {
    // The route must hand the template's body stream over unread: a copy
    // collected here would be a whole save per request that nothing bounds.
    const template = new Response('TPL-SNAP');
    let forwarded: unknown;
    const env = {
      ROOM: {
        idFromName: (n: string) => ({ n }) as unknown as DurableObjectId,
        get: () =>
          ({
            async fetch(url: string, init?: RequestInit): Promise<Response> {
              if (url.includes('/_do/access')) {
                return Response.json({ isPrivate: false, parented: false, canRead: true });
              }
              if (init?.method !== 'PUT') return template;
              forwarded = init.body;
              return new Response('Server is busy storing other saves', { status: 503 });
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    } as Env;
    const res = await buildApp().fetch(
      new Request('https://t.test/_from/some-template', { redirect: 'manual' }),
      env as never,
    );
    expect(forwarded).toBeInstanceOf(ReadableStream);
    expect(forwarded).toBe(template.body);
    expect(template.bodyUsed).toBe(false);
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).toBe('Server is busy storing other saves');
  });

  it('GET /_from/:template when template does not exist redirects to a blank room', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) =>
      call.url.includes('/_do/access')
        ? Response.json({ isPrivate: false, parented: false, canRead: true })
        : new Response('', { status: 404 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/nonexistent', {
        headers: { 'Sec-Fetch-Site': 'same-origin' }, redirect: 'manual',
      }),
      env as never,
    );
    expect(res.status).toBe(302);
    // No PUT when the template is absent.
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  it.each([true, false])('passes the editor capability for a new public copy (template exists: %s)', async (templateExists) => {
    const key = 'copy-route-key';
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/access')) {
        return Response.json({ isPrivate: false, parented: false, canRead: true, canWrite: true });
      }
      if (call.method === 'GET') {
        return templateExists ? new Response('TPL-SNAP') : new Response('', { status: 404 });
      }
      return new Response('OK', { status: 201 });
    });
    const app = buildApp();
    const keyedEnv = { ...env, ETHERCALC_KEY: key };
    const response = await app.fetch(
      new Request('https://t.test/_from/some-template', {
        headers: { 'Sec-Fetch-Site': 'same-origin' }, redirect: 'manual',
      }),
      keyedEnv as never,
    );
    expect(response.status).toBe(302);
    const location = response.headers.get('location') ?? '';
    const match = /^\/([a-z0-9]{12})\?auth=([0-9a-f]{64})$/.exec(location);
    expect(match).not.toBeNull();
    const room = match![1]!;
    const auth = match![2]!;
    expect(auth).toBe(await computeAuth(key, room));
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(templateExists ? 1 : 0);

    const editor = await app.fetch(
      new Request(`https://t.test/${room}/edit?auth=${auth}`, { redirect: 'manual' }),
      keyedEnv as never,
    );
    expect(editor.status).toBe(302);
    expect(editor.headers.get('location')).toBe(location);
  });

  it('keeps a private template private when using the public copy route', async () => {
    const { env, calls } = makePrivateRoomDoNamespace('PRIVATE-CONTENT');
    const response = await buildApp().fetch(
      new Request('https://t.test/_from/existing-private', {
        headers: { Cookie: AUTH_COOKIE, 'Sec-Fetch-Site': 'same-origin' },
        redirect: 'manual',
      }),
      withAuth(env) as never,
    );
    expect(response.status).toBe(409);
    expect(calls[0]?.uid).toBeNull();
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
  });

  // A cell `<img>` (or a script fetch) on one of our own sheets.
  it.each([
    ['no-cors', 'image'],
    ['cors', 'empty'],
  ])(
    'ignores a same-origin %s load of the copy route as %s',
    async (mode, dest) => {
      const { env, calls } = makeFakeRoomNamespace(() => new Response('TPL-SNAP'));
      const headers = new Headers({
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': mode,
        'Sec-Fetch-Dest': dest,
      });
      const response = await buildApp().fetch(
        new Request('https://t.test/_from/template', {
          headers,
          redirect: 'manual',
        }),
        env as never,
      );
      expect(response.status).toBe(403);
      expect(calls).toHaveLength(0);
    },
  );

  it('copies on a same-origin navigation to the copy route', async () => {
    const { env } = makeFakeRoomNamespace((call) => {
      if (call.url.includes('/_do/access')) {
        return Response.json({ isPrivate: false, parented: false, canRead: true });
      }
      if (call.url.startsWith('https://do.local/_do/snapshot') && call.method === 'GET') {
        return new Response('TPL-SNAP');
      }
      return new Response('OK', { status: 201 });
    });
    const response = await buildApp().fetch(
      new Request('https://t.test/_from/template', {
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document',
        },
        redirect: 'manual',
      }),
      env as never,
    );
    expect(response.status).toBe(302);
  });

  it('does not publish a parented template', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) =>
      call.url.includes('/_do/access')
        ? Response.json({ isPrivate: false, parented: true, canRead: true })
        : new Response('CHILD-SAVE'),
    );
    const response = await buildApp().fetch(
      new Request('https://t.test/_from/parent.1', {
        headers: { 'Sec-Fetch-Site': 'same-origin' }, redirect: 'manual',
      }),
      env as never,
    );
    expect(response.status).toBe(409);
    expect(calls).toHaveLength(1);
  });

  it.each(['cross-site', 'same-site', 'unexpected'])(
    'ignores a %s navigation to the copy route',
    async (site) => {
      const { env, calls } = makeFakeRoomNamespace(() => new Response('TPL-SNAP'));
      const headers = new Headers({ 'Sec-Fetch-Site': site });
      const response = await buildApp().fetch(
        new Request('https://t.test/_from/template', {
          headers,
          redirect: 'manual',
        }),
        env as never,
      );
      expect(response.status).toBe(403);
      expect(calls).toHaveLength(0);
    },
  );

  it('GET /_rooms returns [] with JSON content-type', async () => {
    const { env } = makeFakeRoomNamespace(() => new Response());
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_rooms'),
      env as never,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe('[]');
  });

  it('GET /_rooms returns 403 when room index is disabled', async () => {
    const { env } = makeFakeRoomNamespace(() => new Response());
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_rooms'),
      {
        ...env,
        ETHERCALC_DISABLE_ROOM_INDEX: '1',
      } as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('_rooms not available with CORS');
  });

  it('GET /_rooms keeps the legacy ETHERCALC_CORS fallback', async () => {
    const { env } = makeFakeRoomNamespace(() => new Response());
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_rooms'),
      {
        ...env,
        ETHERCALC_CORS: '1',
      } as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('_rooms not available with CORS');
  });

  it('GET /_roomlinks returns [] with HTML content-type', async () => {
    const { env } = makeFakeRoomNamespace(() => new Response());
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_roomlinks'),
      env as never,
    );
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await res.text()).toBe('[]');
  });

  it('GET /_roomtimes returns {} with JSON content-type', async () => {
    const { env } = makeFakeRoomNamespace(() => new Response());
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_roomtimes'),
      env as never,
    );
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe('{}');
  });

  it('GET /_roomlinks returns 403 when room index is disabled', async () => {
    const { env } = makeFakeRoomNamespace(() => new Response());
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_roomlinks'),
      {
        ...env,
        ETHERCALC_DISABLE_ROOM_INDEX: '1',
      } as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('_roomlinks not available with CORS');
  });

  it('GET /_roomtimes returns 403 when room index is disabled', async () => {
    const { env } = makeFakeRoomNamespace(() => new Response());
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_roomtimes'),
      {
        ...env,
        ETHERCALC_DISABLE_ROOM_INDEX: '1',
      } as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('_roomtimes not available with CORS');
  });
});

describe('route glue — verified identity threading (Phase A)', () => {
  it('never forwards a forged inbound X-EC-Uid header to the DO', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => new Response('SNAP'));
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        headers: { 'X-EC-Uid': 'uid-forged' },
      }),
      env as never,
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.uid).toBeNull();
  });

  it('threads the cookie-verified principal as exactly one X-EC-Uid', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => new Response('SNAP'));
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        headers: {
          Cookie: AUTH_COOKIE,
          'X-EC-Uid': 'uid-forged',
        },
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    // Exactly the verified uid — the forged inbound header neither wins
    // nor stacks a second value (Headers joins duplicates with ', ').
    expect(calls[0]!.uid).toBe(AUTH_UID);
  });

  it('threads the principal on PUT /_/:room writes', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/r', {
        method: 'PUT',
        headers: { 'content-type': 'text/x-socialcalc', Cookie: AUTH_COOKIE },
        body: 'snap',
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(201);
    expect(calls[0]!.uid).toBe(AUTH_UID);
  });
});

describe('route glue — DO auth verdict propagation (Phase A)', () => {
  it('GET /_/:room propagates a DO 403 verdict verbatim', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/locked'),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Forbidden');
  });

  it('GET /_/:room propagates a DO 401 verdict verbatim', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Unauthorized', { status: 401 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/locked'),
      env as never,
    );
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('Unauthorized');
  });

  it('PUT /_/:room propagates a DO 403 write verdict', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/locked', {
        method: 'PUT',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'snap',
      }),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Forbidden');
  });

  it('snapshot mutations propagate a DO 413 sheet-limit verdict', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('snapshot exceeds sheet limits', { status: 413 }),
    );
    const app = buildApp();
    const put = await app.fetch(
      new Request('https://t.test/_/oversized', {
        method: 'PUT',
        headers: { 'content-type': 'text/x-socialcalc' },
        body: 'oversized',
      }),
      env as never,
    );
    const create = await app.fetch(
      new Request('https://t.test/_', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: 'oversized', snapshot: 'oversized' }),
      }),
      env as never,
    );
    expect(put.status).toBe(413);
    expect(create.status).toBe(413);
    expect(await put.text()).toBe('snapshot exceeds sheet limits');
    expect(await create.text()).toBe('snapshot exceeds sheet limits');
  });

  it('POST /_/:room command mutations propagate a DO 413 sheet-limit verdict', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('command exceeds sheet limits', { status: 413 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/oversized', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'set Z10000 value n 1' }),
      }),
      env as never,
    );
    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('command exceeds sheet limits');
  });

  it('POST /_/:room returns 202 command echo on successful DO dispatch', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('OK', { status: 200 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/happy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'set A1 text t hello' }),
      }),
      env as never,
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await res.json()).toEqual({ command: 'set A1 text t hello' });
  });

  it('POST /_ with an explicit room propagates a DO 403 (occupied private id)', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: 'locked', snapshot: 'x' }),
      }),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
  });

  it('DELETE /_/:room propagates a DO 403 verdict', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const token = await computeAuth('test-key', 'locked');
    const res = await app.fetch(
      new Request(`https://t.test/_/locked?auth=${token}`, { method: 'DELETE' }),
      { ...env, ETHERCALC_KEY: 'test-key' } as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
  });

  it('GET /_/:room/cells propagates a DO 403 as text/plain', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/locked/cells'),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Forbidden');
  });

  it('GET /_exists/:room returns 403 when the DO denies (existence not leaked)', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_exists/locked'),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Forbidden');
  });

  it('GET /_from/:template propagates a 403 template read and copies nothing', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('Forbidden', { status: 403 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/locked', {
        headers: { 'Sec-Fetch-Site': 'same-origin' }, redirect: 'manual',
      }),
      env as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });
});

describe('private create/copy routes (P7)', () => {
  it('POST /_/private rejects anonymous callers with 401 and no DO dispatch', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/private', { method: 'POST' }),
      env as never,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('Unauthorized');
    expect(calls).toHaveLength(0);
  });

  it('POST /_/private rejects when ETHERCALC_AUTH is off even with a session cookie', async () => {
    // Kill-switch proof: withAuth wires a verifying AUTH binding and a cookie,
    // but ETHERCALC_AUTH "0"/null makes getSessionPrincipal null → 401 and no
    // DO dispatch. Covers the wrangler [vars] kill switch and workerd null.
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('', { status: 201 }),
    );
    const app = buildApp();
    for (const flag of ['0', null] as const) {
      calls.length = 0;
      const res = await app.fetch(
        new Request('https://t.test/_/private', {
          method: 'POST',
          headers: { Cookie: AUTH_COOKIE },
        }),
        { ...withAuth(env), ETHERCALC_AUTH: flag } as never,
      );
      expect(res.status, `flag=${String(flag)}`).toBe(401);
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await res.text()).toBe('Unauthorized');
      expect(calls).toHaveLength(0);
    }
  });

  it('keeps an existing private room locked when ETHERCALC_AUTH is off', async () => {
    // Kill-switch lockout against a REAL RoomDO whose storage already has
    // meta:access='private' and meta:acl — not a manufactured 403 responder.
    // Flag off → getSessionPrincipal null → doFetch stamps no X-EC-Uid →
    // RoomDO pre-dispatch gate denies → route propagates 403 Forbidden.
    // Positive control: same cookie+AUTH with flag on yields the snapshot.
    const { env, calls, record } = makePrivateRoomDoNamespace('PRIVATE-SECRET');
    expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
    expect(record.map.get(STORAGE_KEYS.metaAcl)).toEqual({
      owner: AUTH_UID,
      readers: [],
      writers: [],
    });

    const app = buildApp();

    const unlocked = await app.fetch(
      new Request('https://t.test/_/existing-private', {
        headers: { Cookie: AUTH_COOKIE },
      }),
      withAuth(env) as never,
    );
    expect(unlocked.status).toBe(200);
    expect(await unlocked.text()).toBe('PRIVATE-SECRET');
    expect(calls[0]!.uid).toBe(AUTH_UID);

    for (const flag of ['0', null] as const) {
      calls.length = 0;
      const locked = await app.fetch(
        new Request('https://t.test/_/existing-private', {
          headers: { Cookie: AUTH_COOKIE },
        }),
        { ...withAuth(env), ETHERCALC_AUTH: flag } as never,
      );
      expect(locked.status, `flag=${String(flag)}`).toBe(403);
      expect(locked.headers.get('content-type')).toBe(
        'text/plain; charset=utf-8',
      );
      expect(await locked.text()).toBe('Forbidden');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.uid).toBeNull();
      expect(calls[0]!.url).toBe(
        'https://do.local/_do/snapshot?name=existing-private',
      );
      // Storage is unchanged — kill switch is a lockout, not a wipe/declassify.
      expect(record.map.get(STORAGE_KEYS.metaAccess)).toBe('private');
      expect(record.map.get(STORAGE_KEYS.snapshot)).toBe('PRIVATE-SECRET');
    }
  });

  it('POST /_/private creates an owned private room for a verified principal', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const body = (await res.json()) as { room: string };
    expect(body.room).toMatch(/^[a-z0-9]{12}$/);
    expect(res.headers.get('location')).toBe(`/_/${body.room}`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(
      `https://do.local/_do/init-private?name=${body.room}`,
    );
    expect(calls[0]!.uid).toBe(AUTH_UID);
    expect(JSON.parse(calls[0]!.bodyText!)).toEqual({
      snapshot: '',
      acl: { owner: AUTH_UID, readers: [], writers: [] },
    });
  });

  it('POST /_/private propagates a 409 when the generated id is occupied', async () => {
    const { env } = makeFakeRoomNamespace(
      () => new Response('Conflict', { status: 409 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('Conflict');
  });

  it('POST /_from/:template/private rejects anonymous callers with 401 and no DO dispatch', async () => {
    const { env, calls } = makeFakeRoomNamespace(
      () => new Response('', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/tpl/private', { method: 'POST' }),
      env as never,
    );
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('Unauthorized');
    expect(calls).toHaveLength(0);
  });

  it('POST /_from/:template/private copies the template into a private room (302 → /:room/edit)', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) => {
      if (
        call.method === 'GET' &&
        call.url.startsWith('https://do.local/_do/snapshot')
      ) {
        return new Response('TPL-SNAP');
      }
      return new Response('', { status: 201 });
    });
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/tpl/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
        redirect: 'manual',
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(302);
    const loc = res.headers.get('location') ?? '';
    expect(loc).toMatch(/^\/[a-z0-9]{12}\/edit$/);
    // The template read carries the verified principal so private
    // templates the caller can read remain copyable.
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url).toBe('https://do.local/_do/snapshot?name=tpl');
    expect(calls[0]!.uid).toBe(AUTH_UID);
    // The copy lands via atomic init-private with the template snapshot.
    expect(calls[1]!.method).toBe('POST');
    expect(calls[1]!.url).toMatch(
      /^https:\/\/do\.local\/_do\/init-private\?name=[a-z0-9]{12}$/,
    );
    expect(calls[1]!.uid).toBe(AUTH_UID);
    expect(JSON.parse(calls[1]!.bodyText!)).toEqual({
      snapshot: 'TPL-SNAP',
      acl: { owner: AUTH_UID, readers: [], writers: [] },
    });
  });

  it('POST /_from/:template/private pipes the template into the init body without collecting it', async () => {
    // Quotes, escapes, control characters and multi-byte characters, the
    // last of them cut by every read (one byte each after the byte order
    // mark): the piped body must still be the JSON the route used to build
    // from the collected text.
    const save = '\uFEFFcell:A1:t:say "hi"\\n\n\ttab \u0001 h\u00e9llo \u{1F600} \u4e16\u754c';
    const bytes = new TextEncoder().encode(save);
    let sent = 0;
    const template = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const end = sent + (sent === 0 ? 3 : 1);
          if (sent === bytes.length) controller.close();
          else controller.enqueue(bytes.subarray(sent, end));
          sent = end;
        },
      },
      { highWaterMark: 0 },
    );
    let initBody: unknown;
    const { env, calls } = makeFakeRoomNamespace((call) =>
      call.method === 'GET' ? new Response(template) : new Response('', { status: 201 }),
    );
    // Same fake, but noting what the route hands over before it is read.
    const stub = env.ROOM.get({} as DurableObjectId);
    const recordingEnv = {
      ...env,
      ROOM: {
        ...env.ROOM,
        get: () =>
          ({
            fetch(input: string, init?: RequestInit) {
              if (init?.method === 'POST') initBody = init.body;
              return stub.fetch(input, init);
            },
          }) as unknown as DurableObjectStub,
      } as unknown as DurableObjectNamespace,
    };
    const res = await buildApp().fetch(
      new Request('https://t.test/_from/tpl/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
        redirect: 'manual',
      }),
      withAuth(recordingEnv) as never,
    );
    expect(res.status).toBe(302);
    expect(initBody).toBeInstanceOf(ReadableStream);
    expect(calls[1]!.bodyText).toBe(
      JSON.stringify({
        // `Response.text()` drops the byte order mark, and so does the pipe.
        snapshot: save.slice(1),
        acl: { owner: AUTH_UID, readers: [], writers: [] },
      }),
    );
  });

  it('POST /_from/:template/private flattens formulas/constants from public templates but preserves private templates (ANT-2026-YTCUADOW)', async () => {
    const templateSave = [
      'socialcalc:version:1.5',
      'cell:A1:t:Salary',
      'cell:Z1:vtf:n:0:LEN(PROPER(REPT("a ",B1)))',
      'cell:Z2:vtc:n:5:2+3',
      'name:ORACLE::=REPT("a",B1)',
      'condfmt:A1:gt:0:1',
    ].join('\n');

    // Public template -> formulas/constants flattened, names/condfmt dropped
    const pub = makeFakeRoomNamespace((call) =>
      call.method === 'GET'
        ? new Response(templateSave, { headers: { 'X-EC-Source-Private': '0' } })
        : new Response('', { status: 201 }),
    );
    const pubRes = await buildApp().fetch(
      new Request('https://t.test/_from/pub-tpl/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
        redirect: 'manual',
      }),
      withAuth(pub.env) as never,
    );
    expect(pubRes.status).toBe(302);
    expect(JSON.parse(pub.calls[1]!.bodyText!).snapshot).toBe(
      [
        'socialcalc:version:1.5',
        'cell:A1:t:Salary',
        'cell:Z1:vt:n:0',
        'cell:Z2:vt:n:5',
      ].join('\n'),
    );

    // Private template -> trusted formulas preserved verbatim
    const priv = makeFakeRoomNamespace((call) =>
      call.method === 'GET'
        ? new Response(templateSave, { headers: { 'X-EC-Source-Private': '1' } })
        : new Response('', { status: 201 }),
    );
    const privRes = await buildApp().fetch(
      new Request('https://t.test/_from/priv-tpl/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
        redirect: 'manual',
      }),
      withAuth(priv.env) as never,
    );
    expect(privRes.status).toBe(302);
    expect(JSON.parse(priv.calls[1]!.bodyText!).snapshot).toBe(templateSave);
  });

  it('POST /_from/:template/private honours BASEPATH in the redirect', async () => {
    const { env } = makeFakeRoomNamespace((call) =>
      call.method === 'GET'
        ? new Response('TPL-SNAP')
        : new Response('', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/tpl/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
        redirect: 'manual',
      }),
      { ...withAuth(env), BASEPATH: '/calc' } as never,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(
      /^\/calc\/[a-z0-9]{12}\/edit$/,
    );
  });

  it('POST /_from/:template/private propagates a 403 template read without creating a room', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) =>
      call.method === 'GET'
        ? new Response('Forbidden', { status: 403 })
        : new Response('', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/tpl/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
        redirect: 'manual',
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
    expect(
      calls.filter((c) => c.url.includes('/_do/init-private')),
    ).toHaveLength(0);
  });

  it('POST /_from/:template/private treats a 404 template as an empty snapshot', async () => {
    const { env, calls } = makeFakeRoomNamespace((call) =>
      call.method === 'GET'
        ? new Response('', { status: 404 })
        : new Response('', { status: 201 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/gone/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
        redirect: 'manual',
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(302);
    const init = calls.find((c) => c.url.includes('/_do/init-private'));
    expect(init).toBeDefined();
    expect(JSON.parse(init!.bodyText!)).toEqual({
      snapshot: '',
      acl: { owner: AUTH_UID, readers: [], writers: [] },
    });
  });

  it('POST /_from/:template/private propagates a 409 init conflict', async () => {
    const { env } = makeFakeRoomNamespace((call) =>
      call.method === 'GET'
        ? new Response('TPL-SNAP')
        : new Response('Conflict', { status: 409 }),
    );
    const app = buildApp();
    const res = await app.fetch(
      new Request('https://t.test/_from/tpl/private', {
        method: 'POST',
        headers: { Cookie: AUTH_COOKIE },
        redirect: 'manual',
      }),
      withAuth(env) as never,
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toBe('Conflict');
  });
});

describe('unreachable RoomDO maps to a retryable 503 (#862)', () => {
  const lost = () =>
    Object.assign(new Error('Network connection lost.'), { retryable: true });

  it('a GET that fails once is retried and succeeds', async () => {
    let n = 0;
    const { env, calls } = makeFakeRoomNamespace(() => {
      n += 1;
      if (n === 1) throw lost();
      return new Response('a,b\n', { headers: { 'Content-Type': 'text/csv' } });
    });
    const res = await buildApp().request('/_/r/csv', {}, env);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('a GET that keeps failing returns 503 with Retry-After instead of 500', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw lost();
    });
    const res = await buildApp().request('/_/r/csv.json', {}, env);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('1');
    expect(calls).toHaveLength(2);
  });

  it('an exception from RoomDO code itself still surfaces as 500', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => {
      throw Object.assign(new Error('bug'), { remote: true });
    });
    const res = await buildApp().request('/_/r/csv.json', {}, env);
    expect(res.status).toBe(500);
    expect(calls).toHaveLength(1);
  });
});

describe('live-room budget (ETHERCALC_LIVE_ROOM_LIMIT)', () => {
  it('answers 503 for a room beyond the viewer budget without waking it or logging, while reserving headroom for writers', async () => {
    resetLiveRooms();
    const woken: string[] = [];
    const env: Env = {
      ETHERCALC_LIVE_ROOM_LIMIT: '3',
      ROOM: {
        idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
        get: (id: DurableObjectId) => ({
          fetch: async () => {
            woken.push(id.toString());
            return new Response('', { status: 404 });
          },
        }),
      } as unknown as DurableObjectNamespace,
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const app = buildApp();
      expect((await app.request('/_/nosuchsheet0', {}, env)).status).toBe(404);
      expect((await app.request('/_/nosuchsheet1', {}, env)).status).toBe(404);
      for (const path of ['/_/nosuchsheet2', '/nosuchsheet3.csv', '/_exists/nosuchsheet4']) {
        const res = await app.request(path, {}, env);
        expect(res.status).toBe(503);
        expect(res.headers.get('Retry-After')).toBe('1');
      }
      // A room that is already awake keeps answering.
      expect((await app.request('/_/nosuchsheet0', {}, env)).status).toBe(404);
      // A write or Sandstorm-modify request still uses the slot reserved beyond viewerRoomLimit (2 of 3).
      const sandstormEnv: Env = { ...env, ETHERCALC_SANDSTORM: '1' };
      expect((await app.request('/_/nosuchsheet-sv', {}, sandstormEnv)).status).toBe(503);
      expect(
        (
          await app.request(
            '/_/nosuchsheet2',
            { headers: { 'X-Sandstorm-Permissions': 'modify' } },
            sandstormEnv,
          )
        ).status,
      ).toBe(404);
      expect(woken).toEqual(['nosuchsheet0', 'nosuchsheet1', 'nosuchsheet0', 'nosuchsheet2']);
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
      resetLiveRooms();
    }
  });
});

describe('GET /_/:room forwards Content-Length', () => {
  it('preserves DO Content-Length on streamed snapshot responses', async () => {
    const { env } = makeFakeRoomNamespace((call) =>
      call.url.includes('/_do/snapshot')
        ? new Response('SNAP', {
            status: 200,
            headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': '4' },
          })
        : new Response('OK', { status: 200 }),
    );
    const res = await buildApp().request('/_/r', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Length')).toBe('4');
    expect(await res.text()).toBe('SNAP');
  });
});

describe('POST /_/:room append rows', () => {
  it('stores every row of overlapping appends', async () => {
    const { env } = makePrivateRoomDoNamespace(csvToSave('order,amount\n'));
    const app = buildApp();
    const rows = ['order-1,10', 'order-2,20', 'order-3,30'];
    const pastes = await Promise.all(
      rows.map(async (row) => {
        const res = await app.request(
          '/_/existing-private',
          {
            method: 'POST',
            headers: { Cookie: AUTH_COOKIE, 'Content-Type': 'text/csv' },
            body: `${row}\n`,
          },
          withAuth(env),
        );
        expect(res.status).toBe(202);
        return ((await res.json()) as { command: string[] }).command[1];
      }),
    );
    expect(pastes.sort()).toEqual(['paste A2 all', 'paste A3 all', 'paste A4 all']);
    const csv = await app.request(
      '/_/existing-private/csv',
      { headers: { Cookie: AUTH_COOKIE } },
      withAuth(env),
    );
    expect((await csv.text()).trim().split('\n').sort()).toEqual(['order,amount', ...rows]);
  });
});

describe('single-sheet formats on a multi-sheet workbook (#861)', () => {
  const keys = ['csv', 'csv.json', 'html', 'md'];

  it('returns 400 text/plain without touching any DO, on both URL forms', async () => {
    for (const key of keys) {
      for (const path of [`/=r.${key}`, `/_/=r/${key}`]) {
        const { env, calls } = makeFakeRoomNamespace(() => new Response('x'));
        const res = await buildApp().request(path, {}, env);
        expect(res.status, path).toBe(400);
        expect(res.headers.get('Content-Type'), path).toBe('text/plain; charset=utf-8');
        expect(calls, path).toHaveLength(0);
      }
    }
  });

  it('the per-sheet route named in the 400 dispatches to the child room', async () => {
    const { env, calls } = makeFakeRoomNamespace(() => new Response('a\n'));
    const res = await buildApp().request('/r.1.csv', {}, env);
    expect(res.status).toBe(200);
    expect(calls[0]?.url).toContain('/_do/csv?name=r.1');
  });
});
it('forwards public source decisions with the verified destination principal',async()=>{
 const {env,calls}=makeFakeRoomNamespace(()=>new Response('OK'));const app=buildApp();
 for(const method of ['POST','DELETE']){
 const url='https://t.test/_/book/source/rates';
 expect((await app.fetch(new Request(url,{method}),withAuth(env) as never)).status).toBe(403);
 expect((await app.fetch(new Request(url,{method,headers:{Cookie:AUTH_COOKIE}}),withAuth(env) as never)).status).toBe(200);
 expect(calls.at(-1)).toMatchObject({method,uid:AUTH_UID,url:'https://do.local/_do/source?source=rates&name=book'});
 }
});
