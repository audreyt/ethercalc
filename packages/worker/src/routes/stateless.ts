/**
 * Stateless Hono route registration — pure logic lives in
 * `../handlers/**` and `../lib/**`, this module is the glue that
 * adapts those pure builders to Hono's Context API.
 *
 * Excluded from the coverage gate per AGENTS.md §5.2: workerd's bundler
 * doesn't trace Hono-invoked paths through istanbul. Every branch here
 * is exercised via integration tests in `test/stateless.test.ts` + the
 * oracle replay.
 */
/* istanbul ignore file */
import type { Context, Hono } from 'hono';

import { buildBlockedPathResponse } from '../handlers/blocked-paths.ts';
import { buildNewRoomRedirect } from '../handlers/new-room.ts';
import { buildRoomRedirect, type RoomMode } from '../handlers/room-redirects.ts';
import { computeAuth, verifyAuth } from '../lib/auth.ts';
import { doFetch } from '../lib/do-dispatch.ts';
import { claimedWorkbook, endRoomLoan, isViewerRequest } from '../lib/live-rooms.ts';
import { encodeRoom, encodeRoomPath } from '../lib/room-name.ts';
import { getSessionPrincipal } from '../lib/session-middleware.ts';
import type { EtherCalcHonoEnv } from '../env.ts';

type AppContext = Context<EtherCalcHonoEnv>;

/**
 * Express's `res.redirect()` emits a plaintext body of the form
 * `Found. Redirecting to <url>` plus `Content-Type: text/plain; charset=UTF-8`
 * (uppercase UTF-8 is Express convention). Hono's `c.redirect` omits
 * both the body and the content-type. To stay oracle-byte-compatible
 * we reproduce Express's shape here; the body is informational (user
 * agents follow the Location header regardless), but having it match
 * lets `bodyMatcher: "ignore"` scenarios keep their pass-through and
 * any future `bodyMatcher: "exact"` scenarios still line up.
 */
function expressRedirect(location: string): Response {
  const body = `Found. Redirecting to ${location}`;
  return new Response(body, {
    status: 302,
    headers: {
      Location: location,
      'Content-Type': 'text/plain; charset=UTF-8',
      'Content-Length': String(body.length),
      Vary: 'Accept',
    },
  });
}

/**
 * Register every stateless route (non-room-backed, non-WS). Ordering
 * matters: the specific `/:room/edit` etc come before any catch-all
 * registration in the caller, so Hono's trie routes them correctly.
 */
export function registerStateless(app: Hono<EtherCalcHonoEnv>): void {
  // Blocked paths — legacy reserves `/etc/*` and `/var/*` explicitly so
  // a stray probe from `/etc/passwd` doesn't fall through to `/:room`.
  app.get('/etc/*', (c: AppContext) => sendBlocked(c));
  app.get('/var/*', (c: AppContext) => sendBlocked(c));

  // `/_new` and `/=_new` — auto-generate a room id and 302 there.
  app.get('/_new', async (c) => {
    const info = await buildNewRoomRedirect({
      basepath: c.env.BASEPATH ?? '',
      key: c.env.ETHERCALC_KEY,
      multi: false,
    });
    return expressRedirect(info.headers.Location);
  });
  app.get('/=_new', async (c) => {
    const info = await buildNewRoomRedirect({
      basepath: c.env.BASEPATH ?? '',
      key: c.env.ETHERCALC_KEY,
      multi: true,
    });
    return expressRedirect(info.headers.Location);
  });

  // Room redirects — /:room/edit|view|app. The `:room` path param is
  // URL-decoded by Hono; our `buildRoomRedirect` re-encodes via encodeURI.
  const handleRoomRedirect = (mode: RoomMode) => async (c: AppContext): Promise<Response> => {
    const room = c.req.param('room') ?? '';
    // `/_from/<mode>` belongs to the template-copy route. Only a path with a
    // malformed escape (`/%%35Ffrom/edit`) gets here under that name, and it
    // must not be redirected onto the copy route.
    if (room === '_from') return c.text('Not Found', 404);
    const key = c.env.ETHERCALC_KEY;
    let authorizedAuth: string | undefined;
    if (mode === 'edit') {
      const principal = await getSessionPrincipal(c);
      // The workbook page `/=book` keeps its data in the TOC room `book`; ask that room.
      const accessRes = await doFetch(
        c.env,
        room.replace(/^=/, ''),
        '/_do/access',
        {},
        principal,
        await isViewerRequest(c.env, c.req.raw, principal, room),
        await claimedWorkbook(c.env, c.req.raw, room),
      );
      const access: unknown = accessRes.ok
        ? await accessRes.json().catch(() => null)
        : null;
      const canWrite =
        access !== null &&
        typeof access === 'object' &&
        'canRead' in access &&
        'canWrite' in access &&
        access.canRead === true && access.canWrite === true;
      if (!canWrite) {
        return expressRedirect(
          `${c.env.BASEPATH ?? ''}/${encodeRoomPath(room)}/view`,
        );
      }
      if (key) {
        const supplied = c.req.query('auth') ?? '';
        if (await verifyAuth(key, encodeRoom(room), supplied)) {
          authorizedAuth = supplied;
        } else if (
          access !== null &&
          typeof access === 'object' &&
          'parent' in access &&
          typeof access.parent === 'string' &&
          room.startsWith(`${access.parent}.`) &&
          /^[1-9]\d*$/.test(room.slice(access.parent.length + 1)) &&
          await verifyAuth(key, encodeRoom(`=${access.parent}`), supplied)
        ) {
          endRoomLoan(c.env.ROOM.idFromName(encodeRoom(room)));
          authorizedAuth = await computeAuth(key, encodeRoom(room));
        } else if (
          principal &&
          access !== null &&
          typeof access === 'object' &&
          'isPrivate' in access &&
          access.isPrivate === true
        ) {
          authorizedAuth = '1';
        } else {
          return expressRedirect(`${c.env.BASEPATH ?? ''}/${encodeRoomPath(room)}/view`);
        }
      }
    }
    if (mode === 'app' && key) {
      const supplied = c.req.query('auth') ?? '';
      if (await verifyAuth(key, encodeRoom(room), supplied)) authorizedAuth = supplied;
    }
    // `exactOptionalPropertyTypes` forces us to omit `key` when it's
    // undefined (empty string is fine — computeAuth treats it as unset).
    const redirect = await buildRoomRedirect(
      key === undefined
        ? { basepath: c.env.BASEPATH ?? '', room, mode, authorizedAuth }
        : { basepath: c.env.BASEPATH ?? '', room, mode, key, authorizedAuth },
    );
    // `edit`/`view`/`app` always produce a redirect (never null).
    return expressRedirect(redirect!.headers.Location);
  };
  app.get('/:room/edit', handleRoomRedirect('edit'));
  app.get('/:room/view', handleRoomRedirect('view'));
  app.get('/:room/app', handleRoomRedirect('app'));
}

function sendBlocked(_c: AppContext): Response {
  const r = buildBlockedPathResponse();
  // Content-Length: 0 — matches oracle recording. Hono's Response
  // constructor doesn't auto-set this for an empty body, so we set it.
  return new Response(r.body, {
    status: r.status,
    headers: { ...r.headers, 'Content-Length': '0' },
  });
}
