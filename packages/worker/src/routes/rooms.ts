/**
 * Room-level HTTP routes that dispatch through the `ROOM` Durable Object
 * namespace. Covers the Phase 5 surface from §8 (AGENTS.md):
 *
 *   POST   /_                 create room
 *   PUT    /_/:room           replace snapshot
 *   GET    /_/:room           fetch SocialCalc save
 *   DELETE /_/:room           delete room
 *   GET    /_exists/:room     bare JSON boolean
 *   GET    /_rooms            JSON array   (D1 mirror — Phase 5.1)
 *   GET    /_roomlinks        HTML <a> list (diverges from legacy bug, see
 *                             tests/oracle/FINDINGS.md and §6.1 §13 Q1)
 *   GET    /_roomtimes        JSON hash    (D1 mirror — Phase 5.1)
 *   GET    /_from/:template   302 → new room id (copies template snapshot)
 *
 * Excluded from coverage for the same reason as `src/index.ts` — workerd
 * istanbul can't reach hits here. Pure logic lives in
 * `src/handlers/rooms.ts` (request body classification),
 * `src/lib/{csv,do-dispatch,room-name,rooms-index}.ts`.
 */
/* istanbul ignore file */
import { reserveConversion } from '../lib/import-capacity.ts';
import type { Context, Hono } from 'hono';
import type { EtherCalcHonoEnv } from '../env.ts';
import { upsertCronTriggers } from '../handlers/cron.ts';
import {
  classifyCommandBody,
  echoCommand,
  joinCommands,
} from '../handlers/post-command.ts';
import { classifyRequestBody, requestedRoom } from '../handlers/rooms.ts';
import { MAX_SOCIALCALC_COL } from '../lib/command-limits.ts';
import { allowsCloneNavigation } from '../lib/clone-navigation.ts';
import { enforceTextImportLimits } from '../lib/multi-sheet-import.ts';
import { computeAuth, verifyAuth } from '../lib/auth.ts';
import { MAX_CRON_ROWS_PER_ROOM, parseSettimetrigger } from '../lib/cron.ts';
import { doFetch } from '../lib/do-dispatch.ts';
import { EXPORT_HOLD_HEADER, withExportHold } from '../lib/export-budget.ts';
import { enrichLoadClipboard, isBannedWikiFormat, isLoadClipboard } from '../lib/loadclipboard.ts';
import { isViewerRequest } from '../lib/live-rooms.ts';
import { verifyMigrateToken } from '../lib/migrate-auth.ts';
import { core as sheetCore } from '../lib/sheet-core.ts';
import { flattenUntrustedTemplateLine } from '../lib/template-sanitize.ts';
import { parsePitrRequest } from '../lib/pitr.ts';
import { shouldDisableRoomIndex } from '../lib/room-index-access.ts';
import { encodeRoom, encodeRoomPath, generateRoomId, isValidRoomName } from '../lib/room-name.ts';
import {
  joinPages,
  listRooms,
  listRoomTimes,
  renderRoomLinks,
} from '../lib/rooms-index.ts';
import { getFreshSessionPrincipal, getSessionPrincipal } from '../lib/session-middleware.ts';
import type { SessionPrincipal } from '../lib/session.ts';
import {
  assertWorkbookFormat,
  csvToLoadClipboardCommand,
  ImportArchiveTooLargeError,
  ImportOdfUnsupportedFeatureError,
  ImportDimensionsTooLargeError,
  ImportColumnOutOfRangeError,
  ImportRowOutOfRangeError,
  ImportTooLargeError,
  xlsxToLoadClipboardCommands,
  xlsxToSave,
} from '../lib/xlsx-import.ts';

const TEXT_CT = 'text/plain; charset=utf-8';
const HTML_CT = 'text/html; charset=utf-8';
const JSON_CT = 'application/json; charset=utf-8';
const PITR_POLL_ATTEMPTS = 20;
const PITR_POLL_INTERVAL_MS = 100;
const APPEND_DO_SKEW_MESSAGE =
  'Appending rows is unavailable for a moment while the server finishes an update. Please try again shortly.';

function workbookFormatFromContentType(contentType: string): 'xlsx' | 'ods-or-fods' {
  return contentType.split(';')[0]!.trim().toLowerCase() ===
    'application/vnd.oasis.opendocument.spreadsheet' ? 'ods-or-fods' : 'xlsx';
}

/**
 * Mirror a DO 401/403 auth verdict to the client verbatim (status +
 * text/plain body). Returns null for any other status so callers fall
 * through to their normal handling. The RoomDO is the sole authz
 * boundary (Phase A) — the route layer never rewrites its denials.
 */
async function authVerdict(res: Response): Promise<Response | null> {
  if (res.status !== 401 && res.status !== 403) return null;
  return sizedResponse(await res.text(), res.status, TEXT_CT);
}

/**
 * Public writes follow `verifyAuth`. An unset key is the anonymous
 * identity path for non-destructive writes (`auth=0` stays a veto).
 * DELETE still needs a configured room HMAC or a private-room writer:
 * wiping a public room is not anonymous. The RoomDO denies private
 * and parented rooms either way.
 */
async function checkHttpMutation(
  c: Context<EtherCalcHonoEnv>,
  room: string,
  principal: SessionPrincipal | null,
  destructive = false,
): Promise<{ allowed: boolean; confirmedPrivate: boolean }> {
  if (!isValidRoomName(room)) return { allowed: false, confirmedPrivate: false };
  const supplied = c.req.query('auth') ?? '';
  if (supplied === '0') return { allowed: false, confirmedPrivate: false };
  const key = c.env.ETHERCALC_KEY;
  if (key && await verifyAuth(key, encodeRoom(room), supplied)) {
    return { allowed: true, confirmedPrivate: false };
  }
  if (!destructive && !key) return { allowed: true, confirmedPrivate: false };
  if (!principal) return { allowed: false, confirmedPrivate: false };
  const res = await doFetch(
    c.env,
    room,
    '/_do/access',
    {},
    principal,
    false,
  );
  const access: unknown = res.ok ? await res.json().catch(() => null) : null;
  const ok =
    access !== null &&
    typeof access === 'object' &&
    'isPrivate' in access &&
    'canWrite' in access &&
    access.isPrivate === true &&
    access.canWrite === true;
  return { allowed: ok, confirmedPrivate: ok };
}

async function allowsHttpMutation(
  c: Context<EtherCalcHonoEnv>,
  room: string,
  principal: SessionPrincipal | null,
  destructive = false,
): Promise<boolean> {
  return (await checkHttpMutation(c, room, principal, destructive)).allowed;
}

async function allowsWorkbookParentMutation(
  c: Context<EtherCalcHonoEnv>,
  room: string,
  principal: SessionPrincipal | null,
): Promise<boolean> {
  const key = c.env.ETHERCALC_KEY;
  const supplied = c.req.query('auth') ?? '';
  if (!key || !isValidRoomName(room) ||
    !(await verifyAuth(key, encodeRoom(`=${room}`), supplied))) return false;
  const response = await doFetch(
    c.env,
    room,
    '/_do/workbook-kind',
    {},
    principal,
    false,
  );
  const result: unknown = response.ok ? await response.json().catch(() => null) : null;
  return result !== null && typeof result === 'object' &&
    'kind' in result && result.kind === 'multi';
}

/**
 * Whether an upload must be sanitized as for a private room. Only the
 * RoomDO's explicit word that `room` is public turns this off; any other
 * answer counts as private. Anonymous requests do not ask because RoomDO
 * refuses anonymous writes to private rooms anyway.
 */
async function isPrivateUpload(
  c: Context<EtherCalcHonoEnv>,
  room: string,
  principal: SessionPrincipal | null,
): Promise<boolean> {
  if (!principal) return false;
  const res = await doFetch(c.env, room, '/_do/access', {}, principal, false);
  const access: unknown = res.ok ? await res.json().catch(() => null) : null;
  return (
    access === null ||
    typeof access !== 'object' ||
    !('isPrivate' in access) ||
    access.isPrivate !== false
  );
}

async function redirectToPublicCopy(
  c: Context<EtherCalcHonoEnv>,
  room: string,
): Promise<Response> {
  const key = c.env.ETHERCALC_KEY;
  const auth = key ? `?auth=${await computeAuth(key, encodeRoom(room))}` : '';
  return c.redirect(`${c.env.BASEPATH ?? ''}/${encodeRoomPath(room)}${auth}`, 302);
}

/**
 * Response with `Content-Length` set from the body. Workers auto-emits it
 * for buffered bodies, but the oracle recordings pin the value so we set
 * it explicitly to avoid mismatches if a future workerd update flips the
 * default.
 */
function sizedResponse(
  body: string,
  status: number,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(body, {
    status,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(bytes.byteLength),
      ...extraHeaders,
    },
  });
}

/**
 * 200 response for a body built by `joinPages`. A string is sent with its
 * length; a stream's length is not known in advance, so none is announced.
 */
function indexResponse(
  body: string | ReadableStream<Uint8Array>,
  contentType: string,
): Response {
  if (typeof body === 'string') return sizedResponse(body, 200, contentType);
  return new Response(body, { headers: { 'Content-Type': contentType } });
}

/** The inside of a JSON array or object: what `joinPages` puts between brackets. */
function jsonMembers(page: object): string {
  return JSON.stringify(page).slice(1, -1);
}

async function readBodyBytes(request: Request): Promise<Uint8Array> {
  return new Uint8Array(await request.arrayBuffer());
}

/**
 * `/_do/init-private` body `{"snapshot":…,"acl":…}` with the template's
 * save piped into the `snapshot` string rather than collected here first
 * (see the public copy route). Decodes the save as `Response.text()` does.
 */
function privateInitBody(
  snapshot: ReadableStream<Uint8Array> | null,
  acl: { readonly owner: string; readonly readers: readonly string[]; readonly writers: readonly string[] },
  sanitizeUntrusted = false,
): string | ReadableStream<Uint8Array> {
  if (!snapshot) return JSON.stringify({ snapshot: '', acl });
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const escaped = (text: string): string => JSON.stringify(text).slice(1, -1);
  if (!sanitizeUntrusted) {
    return snapshot.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"snapshot":"'));
        },
        transform(chunk, controller) {
          controller.enqueue(
            encoder.encode(escaped(decoder.decode(chunk, { stream: true }))),
          );
        },
        flush(controller) {
          controller.enqueue(
            encoder.encode(
              `${escaped(decoder.decode())}","acl":${JSON.stringify(acl)}}`,
            ),
          );
        },
      }),
    );
  }
  let pending = '';
  let emittedAny = false;
  const emitLine = (
    controller: TransformStreamDefaultController<Uint8Array>,
    line: string,
  ): void => {
    const clean = flattenUntrustedTemplateLine(line);
    if (clean === null) return;
    const prefix = emittedAny ? '\\n' : '';
    emittedAny = true;
    controller.enqueue(encoder.encode(`${prefix}${escaped(clean)}`));
  };
  return snapshot.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"snapshot":"'));
      },
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        let nl = pending.indexOf('\n');
        while (nl !== -1) {
          emitLine(controller, pending.slice(0, nl));
          pending = pending.slice(nl + 1);
          nl = pending.indexOf('\n');
        }
      },
      flush(controller) {
        pending += decoder.decode();
        let nl = pending.indexOf('\n');
        while (nl !== -1) {
          emitLine(controller, pending.slice(0, nl));
          pending = pending.slice(nl + 1);
          nl = pending.indexOf('\n');
        }
        if (pending.length > 0 || emittedAny) {
          emitLine(controller, pending);
        }
        controller.enqueue(encoder.encode(`","acl":${JSON.stringify(acl)}}`));
      },
    }),
  );
}

/**
 * Register all Phase 5 room routes on the provided Hono app. Ordering
 * matters — Hono dispatches literal prefixes before params, so `/_rooms`,
 * `/_roomlinks`, `/_roomtimes`, `/_from/:template`, `/_exists/:room`,
 * `/_new`, `/_start`, `/_health` all have to come before `/_/:room` (the
 * `_` vs `_…` split in Hono's trie is exact-match-first).
 */
export function registerRoomRoutes(app: Hono<EtherCalcHonoEnv>): void {
  // ─── Cross-room index endpoints (Phase 5.1 — backed by D1) ─────────
  //
  // The D1 `rooms` table (migrations/0001_rooms.sql) is maintained by
  // the DO — every snapshot write upserts a row, every DELETE /_do/all
  // removes one. These handlers read from that table. When `env.DB` is
  // unbound (Node unit tests without Miniflare, or a deployment that
  // opts out of the index) we short-circuit to the empty-state body
  // shapes the oracle recorded.
  app.get('/_rooms', async (c) => {
    if (shouldDisableRoomIndex(c.env)) {
      return sizedResponse('_rooms not available with CORS', 403, TEXT_CT);
    }
    if (!c.env.DB) return sizedResponse('[]', 200, JSON_CT);
    const body = await joinPages(listRooms(c.env.DB), jsonMembers, ['[', ',', ']']);
    return indexResponse(body, JSON_CT);
  });
  app.get('/_roomlinks', async (c) => {
    if (shouldDisableRoomIndex(c.env)) {
      return sizedResponse('_roomlinks not available with CORS', 403, TEXT_CT);
    }
    // Sensible-fix (§13 Q1): oracle emitted JSON in a text/html
    // response — we render an actual <a> list. Empty-state body is
    // still `[]` to keep the oracle's byte recording passing.
    if (!c.env.DB) return sizedResponse('[]', 200, HTML_CT);
    const render = (rooms: string[]) => renderRoomLinks(rooms, c.env.BASEPATH ?? '');
    const body = await joinPages(listRooms(c.env.DB), render, ['', '', '']);
    return indexResponse(body || render([]), HTML_CT);
  });
  app.get('/_roomtimes', async (c) => {
    if (shouldDisableRoomIndex(c.env)) {
      return sizedResponse('_roomtimes not available with CORS', 403, TEXT_CT);
    }
    if (!c.env.DB) return sizedResponse('{}', 200, JSON_CT);
    const body = await joinPages(listRoomTimes(c.env.DB), jsonMembers, ['{', ',', '}']);
    return indexResponse(body, JSON_CT);
  });

  // ─── Template copy ─────────────────────────────────────────────────
  app.get('/_from/:template', async (c) => {
    const template = c.req.param('template') ?? '';
    if (
      !allowsCloneNavigation(
        c.req.header('sec-fetch-site'),
        c.req.header('sec-fetch-mode'),
        c.req.header('sec-purpose') ?? c.req.header('purpose'),
        c.req.header('origin'),
      )
    ) {
      // `no-store`: the browser must not serve this refusal of a prefetch
      // to the real navigation that may follow it.
      return sizedResponse('Forbidden', 403, TEXT_CT, { 'Cache-Control': 'no-store' });
    }
    const principal = await getSessionPrincipal(c);
    const viewer = await isViewerRequest(c.env, c.req.raw, principal, template);
    const accessRes = await doFetch(c.env, template, '/_do/access', {}, null, viewer);
    if (!accessRes.ok) {
      return sizedResponse(await accessRes.text(), accessRes.status, TEXT_CT);
    }
    const access: unknown = await accessRes.json().catch(() => null);
    if (
      access === null ||
      typeof access !== 'object' ||
      !('isPrivate' in access) ||
      typeof access.isPrivate !== 'boolean' ||
      !('parented' in access) ||
      typeof access.parented !== 'boolean' ||
      !('canRead' in access) ||
      typeof access.canRead !== 'boolean'
    ) {
      return sizedResponse('Template access unavailable', 502, TEXT_CT);
    }
    if (access.isPrivate || access.parented || !access.canRead) {
      return sizedResponse('Protected room copy is not supported', 409, TEXT_CT);
    }
    const snapshotRes = await doFetch(
      c.env,
      template,
      '/_do/snapshot',
      {},
      null,
      viewer,
    );
    const denied = await authVerdict(snapshotRes);
    if (denied) return denied;
    if (snapshotRes.status === 404) {
      // Template doesn't exist — legacy still redirects into a blank room.
      // Preserve that but note it in FINDINGS for a potential fix later.
      const newRoom = generateRoomId();
      return redirectToPublicCopy(c, newRoom);
    }
    // Pipe the template straight into the new room instead of collecting
    // it here first: the target RoomDO has to hold the save anyway, and it
    // bounds what is held across the isolate (lib/snapshot-budget.ts).
    const newRoom = generateRoomId();
    const putRes = await doFetch(
      c.env,
      newRoom,
      '/_do/snapshot',
      { method: 'PUT', body: snapshotRes.body },
      principal,
    );
    const putDenied = await authVerdict(putRes);
    if (putDenied) return putDenied;
    if (!putRes.ok) {
      return sizedResponse(await putRes.text(), putRes.status, TEXT_CT);
    }
    return redirectToPublicCopy(c, newRoom);
  });

  // ─── Private template copy (P7) ────────────────────────────────────
  //
  // Copies `:template` into a fresh private room owned by the verified
  // session principal. The template read carries the principal so
  // readable private templates copy too; the DO's atomic
  // `/_do/init-private` enforces the owner/uid match and 409s on any
  // occupied id. Ownership exists ONLY at creation (claim-jacking a
  // public room is impossible by design), which is why this is a
  // separate route rather than a flag on the public copy above.
  app.post('/_from/:template/private', async (c) => {
    const template = c.req.param('template') ?? '';
    const principal = await getSessionPrincipal(c);
    if (!principal) {
      return sizedResponse('Unauthorized', 401, TEXT_CT);
    }
    const snapshotRes = await doFetch(
      c.env,
      template,
      '/_do/snapshot',
      {},
      principal,
      await isViewerRequest(c.env, c.req.raw, principal, template),
    );
    const denied = await authVerdict(snapshotRes);
    if (denied) return denied;
    // A missing template still yields a private room, matching the
    // blank-room fallback of the public copy route above.
    const snapshot = snapshotRes.status === 404 ? null : snapshotRes.body;
    const sourceIsPrivate = snapshotRes.headers.get('X-EC-Source-Private') === '1';
    const sanitizeUntrusted = sheetCore.privateCopySanitizeMode(sourceIsPrivate, true);
    const newRoom = generateRoomId();
    const initRes = await doFetch(
      c.env,
      newRoom,
      '/_do/init-private',
      {
        method: 'POST',
        body: privateInitBody(
          snapshot,
          {
            owner: principal.uid,
            readers: [],
            writers: [],
          },
          sanitizeUntrusted,
        ),
        headers: { 'Content-Type': 'application/json' },
      },
      principal,
    );
    if (initRes.status !== 201) {
      // 409 occupied / 403 uid mismatch / 400 malformed — verbatim.
      return sizedResponse(await initRes.text(), initRes.status, TEXT_CT);
    }
    return c.redirect(`${c.env.BASEPATH ?? ''}/${newRoom}/edit`, 302);
  });

  // ─── _exists ────────────────────────────────────────────────────────
  app.get('/_exists/:room', async (c) => {
    // Gate the per-name existence oracle behind the same switch as the
    // batch-enumeration endpoints above (M-1). Without this, even a
    // deploy that disables `/_rooms` still leaks "does room X exist" to
    // anyone, one cheap probe at a time. Hosted still uses the legacy
    // `ETHERCALC_CORS=1` fallback; self-hosts should prefer the explicit
    // `ETHERCALC_DISABLE_ROOM_INDEX=1`.
    if (shouldDisableRoomIndex(c.env)) {
      return sizedResponse('_exists not available with CORS', 403, TEXT_CT);
    }
    const room = c.req.param('room') ?? '';
    const principal = await getSessionPrincipal(c);
    const res = await doFetch(
      c.env,
      room,
      '/_do/exists',
      {},
      principal,
      await isViewerRequest(c.env, c.req.raw, principal, room),
    );
    // A denial must propagate as a denial — folding it into the boolean
    // would leak (or fabricate) existence for rooms the caller may not
    // probe.
    const denied = await authVerdict(res);
    if (denied) return denied;
    const { exists } = (await res.json()) as { exists: 0 | 1 };
    // Oracle emits a bare JSON boolean with `application/json; charset=utf-8`
    // (see tests/oracle/FINDINGS F-05 + the recorded fixture). Matches the
    // legacy `@response.json (exists === 1)` in src/main.ls:275.
    return sizedResponse(exists === 1 ? 'true' : 'false', 200, JSON_CT);
  });

  // ─── POST /_ (create) ──────────────────────────────────────────────
  app.post('/_', async (c) => {
    const bytes = await readBodyBytes(c.req.raw);
    const busy = reserveConversion(bytes.byteLength);
    if (busy) return busy;
    const ct = c.req.header('content-type') ?? '';
    // For POST `/_`, a JSON body can carry `{room?, snapshot}` — pull the
    // room out before the generic body classifier consumes it. The
    // classifier also handles the snapshot part. Keep no parsed value in
    // this scope: an async handler holds its locals until the DO answers.
    const userRoom = requestedRoom(ct, bytes);
    const room = userRoom ?? generateRoomId();
    const principal = await getSessionPrincipal(c);
    let confirmedPrivate = false;
    if (userRoom) {
      const mutation = await checkHttpMutation(c, room, principal);
      if (!mutation.allowed) return sizedResponse('Forbidden', 403, TEXT_CT);
      confirmedPrivate = mutation.confirmedPrivate;
    }
    const isPrivate =
      userRoom !== undefined && (confirmedPrivate || (await isPrivateUpload(c, room, principal)));
    let decoded: ReturnType<typeof classifyRequestBody>;
    try {
      decoded = classifyRequestBody(ct, bytes, isPrivate, room);
    } catch (err) {
      if (err instanceof ImportArchiveTooLargeError || err instanceof ImportDimensionsTooLargeError) {
        return sizedResponse(err.message, 413, TEXT_CT);
      }
      throw err;
    }
    let snapshot: string;
    if (decoded.kind === 'xlsx-deferred') {
      try {
        assertWorkbookFormat(bytes, workbookFormatFromContentType(ct));
        snapshot = xlsxToSave(bytes);
      } catch (err) {
        if (err instanceof ImportOdfUnsupportedFeatureError) {
          return sizedResponse(err.message, 400, TEXT_CT);
        }
        if (
          err instanceof ImportTooLargeError ||
          err instanceof ImportArchiveTooLargeError ||
          err instanceof ImportDimensionsTooLargeError
        ) {
          return sizedResponse(err.message, 413, TEXT_CT);
        }
        if (
          err instanceof ImportColumnOutOfRangeError ||
          err instanceof ImportRowOutOfRangeError
        ) {
          return sizedResponse(err.message, 400, TEXT_CT);
        }
        return sizedResponse('invalid workbook', 400, TEXT_CT);
      }
    } else {
      snapshot = decoded.kind === 'save' ? decoded.snapshot : '';
    }
    // Re-confirm the session right before writing if earlier DO/decode work waited.
    const freshPrincipal = await getFreshSessionPrincipal(c);
    const putRes = await doFetch(
      c.env,
      room,
      '/_do/snapshot',
      { method: 'PUT', body: snapshot },
      freshPrincipal,
    );
    const denied = await authVerdict(putRes);
    if (denied) return denied;
    if (!putRes.ok) {
      return sizedResponse(await putRes.text(), putRes.status, TEXT_CT);
    }
    return sizedResponse(`/${room}`, 201, TEXT_CT, {
      Location: `/_/${encodeRoomPath(room)}`,
    });
  });

  // ─── PUT /_/:room (overwrite snapshot) ─────────────────────────────
  app.put('/_/:room', async (c) => {
    const room = c.req.param('room') ?? '';
    const principal = await getSessionPrincipal(c);
    const mutation = await checkHttpMutation(c, room, principal);
    if (!mutation.allowed) {
      return sizedResponse('Forbidden', 403, TEXT_CT);
    }
    const bytes = await readBodyBytes(c.req.raw);
    const busy = reserveConversion(bytes.byteLength);
    if (busy) return busy;
    const ct = c.req.header('content-type') ?? '';
    const isPrivate = mutation.confirmedPrivate || (await isPrivateUpload(c, room, principal));
    let decoded: ReturnType<typeof classifyRequestBody>;
    try {
      decoded = classifyRequestBody(ct, bytes, isPrivate, room);
    } catch (err) {
      if (err instanceof ImportArchiveTooLargeError || err instanceof ImportDimensionsTooLargeError) {
        return sizedResponse(err.message, 413, TEXT_CT);
      }
      throw err;
    }
    let snapshot: string;
    if (decoded.kind === 'xlsx-deferred') {
      try {
        assertWorkbookFormat(bytes, workbookFormatFromContentType(ct));
        snapshot = xlsxToSave(bytes);
      } catch (err) {
        if (err instanceof ImportOdfUnsupportedFeatureError) {
          return sizedResponse(err.message, 400, TEXT_CT);
        }
        if (
          err instanceof ImportTooLargeError ||
          err instanceof ImportArchiveTooLargeError ||
          err instanceof ImportDimensionsTooLargeError
        ) {
          return sizedResponse(err.message, 413, TEXT_CT);
        }
        if (
          err instanceof ImportColumnOutOfRangeError ||
          err instanceof ImportRowOutOfRangeError
        ) {
          return sizedResponse(err.message, 400, TEXT_CT);
        }
        return sizedResponse('invalid workbook', 400, TEXT_CT);
      }
    } else {
      snapshot = decoded.kind === 'save' ? decoded.snapshot : '';
    }
    // Reading/decoding a slow PUT body can outlast a sign-out or short session
    // TTL: confirm the session again before forwarding the DO snapshot write.
    const freshPrincipal = await getFreshSessionPrincipal(c);
    const putRes = await doFetch(
      c.env,
      room,
      '/_do/snapshot',
      { method: 'PUT', body: snapshot },
      freshPrincipal,
    );
    const denied = await authVerdict(putRes);
    if (denied) return denied;
    if (!putRes.ok) {
      return sizedResponse(await putRes.text(), putRes.status, TEXT_CT);
    }
    // Legacy responds with exactly `201 OK` text/plain (src/main.ls:404).
    return sizedResponse('OK', 201, TEXT_CT);
  });

  // ─── GET /_/:room/access (browser display capability) ──────────────
  //
  // The client uses this same-origin relay to render its public/private
  // chrome. The RoomDO remains the sole authorization boundary: it owns
  // the metadata and resolves this verdict against the verified session
  // principal threaded by doFetch.
  app.on(['POST', 'DELETE'], '/_/:room/source/:source', async c => {
    const principal = await getSessionPrincipal(c);
    if (!principal) return c.text('Sign in required', 403);
    const room = c.req.param('room');
    const source = c.req.param('source');
    return doFetch(c.env, room, `/_do/source?source=${encodeURIComponent(source)}`,
      {method:c.req.method}, principal, await isViewerRequest(c.env,c.req.raw,principal,room));
  });

  app.get('/_/:room/access', async (c) => {
    const room = c.req.param('room') ?? '';
    const principal = await getSessionPrincipal(c);
    const res = await doFetch(
      c.env,
      room,
      '/_do/access',
      {},
      principal,
      await isViewerRequest(c.env, c.req.raw, principal, room),
    );
    if (res.status !== 200) return res;
    const verdict: unknown = await res.json().catch(() => null);
    if (
      verdict === null ||
      typeof verdict !== 'object' ||
      !('isPrivate' in verdict) ||
      typeof verdict.isPrivate !== 'boolean' ||
      !('canRead' in verdict) ||
      typeof verdict.canRead !== 'boolean' ||
      !('canWrite' in verdict) ||
      typeof verdict.canWrite !== 'boolean'
    ) {
      return sizedResponse('Access unavailable', 502, TEXT_CT);
    }
    return sizedResponse(JSON.stringify({
      isPrivate: verdict.isPrivate,
      canRead: verdict.canRead,
      canWrite: verdict.canWrite,
    }), 200, JSON_CT);
  });

  // ─── GET /_/:room (raw save) ───────────────────────────────────────
  app.get('/_/:room', async (c) => {
    const room = c.req.param('room') ?? '';
    const principal = await getSessionPrincipal(c);
    const res = await doFetch(
      c.env,
      room,
      '/_do/snapshot',
      {},
      principal,
      await isViewerRequest(c.env, c.req.raw, principal, room),
    );
    const denied = await authVerdict(res);
    if (denied) return denied;
    if (res.status === 404) {
      return sizedResponse('', 404, TEXT_CT);
    }
    // Pass the body through as a stream. Materializing via `res.text()`
    // would load the entire save into worker memory and re-set a
    // Content-Length header — fine for the common small-snapshot case,
    // but breaks for chunked snapshots over workerd's ~96 MB
    // DO-response ceiling (the DO delivers those as a streamed body;
    // collapsing back to text would defeat the point). Preserve any
    // DO-declared Content-Length so incomplete streamed snapshots fail
    // framing rather than looking complete to callers.
    const headers: Record<string, string> = { 'Content-Type': TEXT_CT };
    const contentLength = res.headers.get('Content-Length');
    if (contentLength !== null) {
      headers['Content-Length'] = contentLength;
    }
    return new Response(res.body, {
      status: 200,
      headers,
    });
  });

  // ─── GET /_/:room/cells (full cell map JSON) ───────────────────────
  //
  // Legacy `src/main.ls` mapped this to `JSON.stringify(ss.sheet.cells)`.
  // The DO exposes the same via `/_do/cells`. Must register BEFORE the
  // `/_/:room/cells/:cell` route so Hono picks the trailing-slashless
  // literal before the param form.
  app.get('/_/:room/cells', (c) => withExportHold(c, async (hold) => {
    const room = c.req.param('room') ?? '';
    const principal = await getSessionPrincipal(c);
    const res = await doFetch(
      c.env,
      room,
      '/_do/cells',
      { headers: { [EXPORT_HOLD_HEADER]: hold } },
      principal,
      await isViewerRequest(c.env, c.req.raw, principal, room),
    );
    const denied = await authVerdict(res);
    if (denied) return denied;
    if (res.status !== 200) return res;
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }));

  // ─── GET /_/:room/cells/:cell (single cell JSON) ───────────────────
  app.get('/_/:room/cells/:cell', (c) => withExportHold(c, async (hold) => {
    const room = c.req.param('room') ?? '';
    const cell = c.req.param('cell') ?? '';
    const principal = await getSessionPrincipal(c);
    const res = await doFetch(
      c.env,
      room,
      `/_do/cells/${encodeURIComponent(cell)}`,
      { headers: { [EXPORT_HOLD_HEADER]: hold } },
      principal,
      await isViewerRequest(c.env, c.req.raw, principal, room),
    );
    const denied = await authVerdict(res);
    if (denied) return denied;
    if (res.status !== 200) return res;
    const body = await res.text();
    return new Response(body, {
      status: res.status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }));

  // ─── POST /_/:room/pitr-restore (hosted SQLite DO recovery) ────────
  app.post('/_/:room/pitr-restore', async (c) => {
    const room = c.req.param('room') ?? '';
    // PITR can resurrect deleted data, so it uses the deployment's operator
    // bearer token rather than the legacy room gate (which is permissive
    // when ETHERCALC_KEY is unset). Authenticate before parsing.
    const auth = verifyMigrateToken(
      c.env.ETHERCALC_MIGRATE_TOKEN,
      c.req.header('Authorization') ?? null,
    );
    if (auth.kind === 'disabled') {
      return sizedResponse('Not Found', 404, TEXT_CT);
    }
    if (auth.kind !== 'ok') {
      return sizedResponse('Unauthorized', 401, TEXT_CT);
    }

    let requestBody: unknown;
    try {
      requestBody = await c.req.raw.json();
    } catch {
      return sizedResponse('body must be valid JSON', 400, TEXT_CT);
    }
    const parsed = parsePitrRequest(requestBody);
    if (!parsed.ok) return sizedResponse(parsed.error, 400, TEXT_CT);

    let restoreResponse: Response;
    try {
      restoreResponse = await doFetch(c.env, room, '/_do/pitr-restore', {
        method: 'POST',
        headers: { 'Content-Type': JSON_CT },
        body: JSON.stringify(parsed.value),
      });
    } catch {
      return sizedResponse('PITR restore dispatch failed', 502, TEXT_CT);
    }
    if (!restoreResponse.ok) {
      return new Response(restoreResponse.body, {
        status: restoreResponse.status,
        headers: {
          'Content-Type': restoreResponse.headers.get('content-type') ?? TEXT_CT,
        },
      });
    }

    let restoreBody: unknown;
    try {
      restoreBody = await restoreResponse.json();
    } catch {
      return sizedResponse('Invalid PITR response', 502, TEXT_CT);
    }
    if (restoreBody === null || typeof restoreBody !== 'object') {
      return sizedResponse('Invalid PITR response', 502, TEXT_CT);
    }
    const restoreRecord = restoreBody as Record<string, unknown>;

    if (parsed.value.dryRun) {
      if (
        restoreRecord.dryRun !== true ||
        typeof restoreRecord.bookmark !== 'string'
      ) {
        return sizedResponse('Invalid PITR response', 502, TEXT_CT);
      }
      return sizedResponse(
        JSON.stringify({
          dryRun: true,
          bookmark: restoreRecord.bookmark,
        }),
        200,
        JSON_CT,
      );
    }

    if (
      typeof restoreRecord.bookmark !== 'string' ||
      typeof restoreRecord.undoBookmark !== 'string' ||
      typeof restoreRecord.nonce !== 'string'
    ) {
      return sizedResponse('Invalid PITR response', 502, TEXT_CT);
    }
    const acceptedBookmark = restoreRecord.bookmark;
    const undoBookmark = restoreRecord.undoBookmark;
    const acceptingNonce = restoreRecord.nonce;
    // From here the DO has already scheduled the rewind and armed its
    // restart, so a failure response must never strand the operator
    // without the reverse handle: every post-acceptance error carries
    // `accepted: true` plus both bookmarks as JSON.
    const acceptedFailure = (error: string, status: 500 | 502): Response =>
      sizedResponse(
        JSON.stringify({
          accepted: true,
          bookmark: acceptedBookmark,
          undoBookmark,
          error,
        }),
        status,
        JSON_CT,
      );

    let restarted = false;
    for (let attempt = 0; attempt < PITR_POLL_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, PITR_POLL_INTERVAL_MS);
        await promise;
      }
      try {
        const pingResponse = await doFetch(c.env, room, '/_do/ping', {}, null, false);
        if (!pingResponse.ok) continue;
        const pingBody = (await pingResponse.json()) as { nonce?: unknown };
        if (
          typeof pingBody.nonce === 'string' &&
          pingBody.nonce !== acceptingNonce
        ) {
          restarted = true;
          break;
        }
      } catch {
        // Expected while state.abort() replaces the accepting instance.
      }
    }
    if (!restarted) {
      return acceptedFailure('PITR restore did not restart the room', 500);
    }

    let touchResponse: Response;
    try {
      touchResponse = await doFetch(
        c.env,
        room,
        '/_do/pitr-touch',
        { method: 'POST' },
        null,
        false,
      );
    } catch {
      return acceptedFailure('PITR restore finalization failed', 502);
    }
    if (!touchResponse.ok) {
      return acceptedFailure('PITR restore finalization failed', 502);
    }

    let touchBody: unknown;
    try {
      touchBody = await touchResponse.json();
    } catch {
      return acceptedFailure('PITR restore finalization failed', 502);
    }
    if (touchBody === null || typeof touchBody !== 'object') {
      return acceptedFailure('PITR restore finalization failed', 502);
    }
    const touchRecord = touchBody as Record<string, unknown>;
    if (touchRecord.exists === false) {
      return sizedResponse(
        JSON.stringify({
          restored: true,
          bookmark: acceptedBookmark,
          undoBookmark,
          exists: false,
        }),
        200,
        JSON_CT,
      );
    }
    if (
      touchRecord.exists !== true ||
      typeof touchRecord.updatedAt !== 'number' ||
      !Number.isFinite(touchRecord.updatedAt)
    ) {
      return acceptedFailure('PITR restore finalization failed', 502);
    }
    return sizedResponse(
      JSON.stringify({
        restored: true,
        bookmark: acceptedBookmark,
        undoBookmark,
        exists: true,
        updatedAt: touchRecord.updatedAt,
      }),
      200,
      JSON_CT,
    );
  });

  // ─── DELETE /_/:room ───────────────────────────────────────────────
  app.delete('/_/:room', async (c) => {
    const room = c.req.param('room') ?? '';
    const principal = await getSessionPrincipal(c);
    if (!(await allowsHttpMutation(c, room, principal, true))) {
      return sizedResponse('Forbidden', 403, TEXT_CT);
    }
    // The access check may have waited on the room: confirm the session
    // again right before the wipe goes out.
    const freshPrincipal = await getFreshSessionPrincipal(c);
    const res = await doFetch(
      c.env,
      room,
      '/_do/all',
      { method: 'DELETE' },
      freshPrincipal,
    );
    const denied = await authVerdict(res);
    if (denied) return denied;
    return sizedResponse('OK', 201, TEXT_CT);
  });

  // ─── POST /_/private (P7 — create owned private room) ──────────────
  //
  // MUST register before `POST /_/:room` so the static `private`
  // segment wins against the `:room` param. A verified session is
  // REQUIRED: private rooms have an owner or they don't exist. The DO
  // enforces atomic init + uid match; the route only shapes the
  // request/response.
  app.post('/_/private', async (c) => {
    const principal = await getSessionPrincipal(c);
    if (!principal) {
      return sizedResponse('Unauthorized', 401, TEXT_CT);
    }
    const room = generateRoomId();
    const initRes = await doFetch(
      c.env,
      room,
      '/_do/init-private',
      {
        method: 'POST',
        body: JSON.stringify({
          snapshot: '',
          acl: { owner: principal.uid, readers: [], writers: [] },
        }),
        headers: { 'Content-Type': 'application/json' },
      },
      principal,
    );
    if (initRes.status !== 201) {
      // 409 occupied / 403 uid mismatch / 400 malformed — verbatim.
      return sizedResponse(await initRes.text(), initRes.status, TEXT_CT);
    }
    return sizedResponse(JSON.stringify({ room }), 201, JSON_CT, {
      Location: `/_/${room}`,
    });
  });

  // ─── POST /_/:room (execute commands) ───────────────────────────────
  //
  // Phase 6 implementation. Direct port of src/main.ls:406-446:
  //
  //   1. classify body (JSON {command} / text / xlsx)
  //   2. empty body -> 400 'Please send command'
  //   3. xlsx/ods -> decode the workbook into a `loadclipboard <save>` +
  //      `paste A1 all` command pair and run it through this same POST
  //      path (matches the legacy J-library decode that replied 202
  //      {command}). The cells paste INTO the room, preserving any
  //      existing content -- unlike PUT, which replaces the snapshot.
  //   4. apply text-wiki filter -- the banned command is silently
  //      dropped at the top (sec 7 item 12); we return 202 with the
  //      original command echoed so clients don't re-issue it.
  //   5. if the command is loadclipboard AND it arrived as plain text,
  //      auto-enrich per legacy:
  //        row = ?row query if present and truthy, else the room DO
  //        takes it from the stored snapshot's sheet dimension line
  //        -> [cmd, insertrow A<row>, paste A<row> all] if ?row given
  //        -> [cmd, paste A<row> all] otherwise
  //   6. join the (possibly-array) command with newlines and
  //      dispatch to POST /_do/commands on the room DO; an append
  //      with no usable ?row is sent to POST /_do/append-rows.
  //   7. reply 202 application/json with body {command} -- command
  //      may be a string or an array of strings.
  //
  // The WS broadcast (`{type: execute, cmdstr, room}`) is Phase 7's
  // responsibility; this handler trusts the DO has already surfaced
  // the change via its own WS fan-out when that layer lands.
  app.post('/_/:room', async (c) => {
    const room = c.req.param('room') ?? '';
    const principal = await getSessionPrincipal(c);
    if (!(await allowsHttpMutation(c, room, principal)) &&
      !(await allowsWorkbookParentMutation(c, room, principal))) {
      return sizedResponse('Forbidden', 403, TEXT_CT);
    }
    const bytes = await readBodyBytes(c.req.raw);
    const busy = reserveConversion(bytes.byteLength);
    if (busy) return busy;
    const ct = c.req.header('content-type') ?? '';
    const classified = classifyCommandBody(ct, bytes);

    // xlsx/ods body: decode the workbook into a `loadclipboard <save>` +
    // `paste A1 all` command pair and dispatch it through the shared tail
    // below (same as a JSON-array command). The paste lands the imported
    // cells INTO the room without clobbering existing content. An empty
    // body classifies as `empty` (-> 400); an empty/cell-less workbook
    // yields no commands, which we treat as a no-op 202 echo.
    if (classified.kind === 'xlsx-deferred') {
      let commands: string[];
      try {
        assertWorkbookFormat(bytes, workbookFormatFromContentType(ct));
        commands = xlsxToLoadClipboardCommands(bytes);
      } catch (err) {
        if (err instanceof ImportOdfUnsupportedFeatureError) {
          return sizedResponse(err.message, 400, TEXT_CT);
        }
        if (
          err instanceof ImportTooLargeError ||
          err instanceof ImportArchiveTooLargeError ||
          err instanceof ImportDimensionsTooLargeError
        ) {
          return sizedResponse(err.message, 413, TEXT_CT);
        }
        if (
          err instanceof ImportColumnOutOfRangeError ||
          err instanceof ImportRowOutOfRangeError
        ) {
          return sizedResponse(err.message, 400, TEXT_CT);
        }
        return sizedResponse('Could not import workbook', 400, TEXT_CT);
      }
      if (commands.length > 0) {
        const cmdstr = commands.join('\n');
        const freshPrincipal = await getFreshSessionPrincipal(c);
        const writeRes = await doFetch(
          c.env,
          room,
          '/_do/commands',
          { method: 'POST', body: cmdstr },
          freshPrincipal,
        );
        const denied = await authVerdict(writeRes);
        if (denied) return denied;
        if (!writeRes.ok) {
          return sizedResponse(await writeRes.text(), writeRes.status, TEXT_CT);
        }
      }
      return new Response(JSON.stringify({ command: echoCommand(commands) }), {
        status: 202,
        headers: { 'Content-Type': JSON_CT },
      });
    }
    if (classified.kind === 'empty') {
      return sizedResponse('Please send command', 400, TEXT_CT);
    }

    // CSV body: convert to a loadclipboard command via SocialCalc's CSV
    // converter (the parser `enforceTextImportLimits` preflights, same as
    // PUT), then feed it through the existing text-command enrichment
    // path — the loadclipboard enricher adds `paste A<N> all` (A2 for cold
    // rooms, A<lastrow+1> for existing sheets). The body is never handed
    // to SheetJS, whose format sniffing would read it as SYLK/DIF/XLS/...
    let commandKind: 'json-command' | 'text-command';
    let command: string | readonly string[];

    if (classified.kind === 'csv-deferred') {
      const isPrivate = await isPrivateUpload(c, room, principal);
      let csvCommand: string | null;
      try {
        enforceTextImportLimits(bytes, 'csv');
        csvCommand = csvToLoadClipboardCommand(
          new TextDecoder('utf-8').decode(bytes),
          undefined,
          isPrivate,
        );
      } catch (err) {
        if (err instanceof ImportDimensionsTooLargeError && err.columns > MAX_SOCIALCALC_COL) {
          return sizedResponse(new ImportColumnOutOfRangeError('AAA1', err.columns).message, 400, TEXT_CT);
        }
        if (
          err instanceof ImportTooLargeError ||
          err instanceof ImportArchiveTooLargeError ||
          err instanceof ImportDimensionsTooLargeError
        ) {
          return sizedResponse(err.message, 413, TEXT_CT);
        }
        if (
          err instanceof ImportColumnOutOfRangeError ||
          err instanceof ImportRowOutOfRangeError
        ) {
          return sizedResponse(err.message, 400, TEXT_CT);
        }
        return sizedResponse('Could not import CSV', 400, TEXT_CT);
      }
      if (csvCommand === null) {
        return new Response(JSON.stringify({ command: [] }), {
          status: 202,
          headers: { 'Content-Type': JSON_CT },
        });
      }
      commandKind = 'text-command';
      command = csvCommand;
    } else {
      commandKind = classified.kind;
      command = classified.command;
    }

    // Apply text-wiki filter first (at the top per legacy sec 7 item 12).
    // Single-string only -- the banned command is never an array member
    // in practice; if a client ever nests it, the DO's own executor
    // would still process it (we match legacy's surface-only filter).
    if (
      typeof command === 'string' &&
      isBannedWikiFormat(command)
    ) {
      return new Response(
        JSON.stringify({ command }),
        { status: 202, headers: { 'Content-Type': JSON_CT } },
      );
    }

    // For plain-text bodies the legacy auto-enriches loadclipboard. This branch doesn't apply when
    // the command arrived as JSON -- the client has already composed
    // the array shape it wants.
    let commandOut: string | readonly string[] = command;
    let append = false;

    if (commandKind === 'text-command') {
      const textCmd = command as string;

      // Loadclipboard auto-enrichment (src/main.ls:414-424).
      if (isLoadClipboard(textCmd)) {
        const rowQueryParam = Number(c.req.query('row'));
        if (Number.isFinite(rowQueryParam) && rowQueryParam !== 0) {
          commandOut = enrichLoadClipboard(textCmd, { rowQueryParam, snapshot: '' });
        } else {
          // Only the room's own lock keeps the last row still: the DO picks it.
          append = true;
        }
      }
    }

    // Dispatch the joined commands to the DO. Array commands become a
    // single newline-separated batch (matches legacy
    // `cmdstr = command * '\n'`).
    const cmdstr = joinCommands(commandOut);
    // `settimetrigger` replaces a cell's whole list, so of several lines
    // naming one cell only the last one takes effect: keep that one.
    const scheduled = new Map<string, readonly number[]>();
    for (const line of cmdstr.split('\n')) {
      const parsed = parseSettimetrigger(line);
      if (parsed) scheduled.set(parsed.cell, parsed.times);
    }
    if (scheduled.size > 0) {
      // Scheduled mail spends the operator's sender address, quota and
      // recipients, so scheduling needs the operator bearer token, like the
      // `/_timetrigger` route that fires it. The room HMAC alone only proves
      // edit rights, and `/_new` and the template copies hand every visitor
      // one for a fresh room.
      const operator = verifyMigrateToken(
        c.env.ETHERCALC_MIGRATE_TOKEN,
        c.req.header('Authorization') ?? null,
      );
      const key = c.env.ETHERCALC_KEY;
      // The room HMAC signs the encoded name, which also keys the target DO.
      if (
        operator.kind !== 'ok' ||
        !key ||
        !(await verifyAuth(key, encodeRoom(room), c.req.query('auth') ?? ''))
      ) {
        return sizedResponse('Forbidden', 403, TEXT_CT);
      }
      // Every cell is its own D1 batch below, and a room cannot hold more
      // rows than this, so a longer list is refused before anything is
      // written rather than replayed against D1 cell by cell.
      if (scheduled.size > MAX_CRON_ROWS_PER_ROOM) {
        return sizedResponse('Too many settimetrigger cells', 413, TEXT_CT);
      }
    }

    // The authorizing DO write runs FIRST — every side effect below
    // is gated on its verdict. On a
    // 401/403 the verdict propagates verbatim with ZERO side effects.
    // Re-confirm the session right before writing if the access check or
    // the body read waited long enough for logout or session expiry.
    const freshPrincipal = await getFreshSessionPrincipal(c);
    const writeRes = await doFetch(
      c.env,
      room,
      append ? '/_do/append-rows' : '/_do/commands',
      { method: 'POST', body: cmdstr, headers: scheduled.size ? { 'X-EC-Schedule': 'operator' } : {} },
      freshPrincipal,
    );
    const denied = await authVerdict(writeRes);
    if (denied) return denied;
    if (append && writeRes.status === 501) {
      // Just after a deploy the RoomDO may still run the version before this.
      return sizedResponse(APPEND_DO_SKEW_MESSAGE, 503, TEXT_CT, { 'Retry-After': '5' });
    }
    if (!writeRes.ok) {
      return sizedResponse(await writeRes.text(), writeRes.status, TEXT_CT);
    }
    if (append) commandOut = [cmdstr, await writeRes.text()];

    // Phase 9 — settimetrigger side-effect. The legacy flow posted the
    // command to a worker-thread which then emitted a `setcrontrigger`
    // message (src/sc.ls:220); we short-circuit by detecting the verb
    // here and writing to D1 once the DO has accepted the command. The
    // DO also records a log entry; the actual scheduling lives in
    // `cron_triggers`.
    //
    // Multi-line dispatches (array command or newline-joined text
    // block) can carry several settimetrigger lines; we parse each.
    if (c.env.DB) {
      for (const [cell, times] of scheduled) {
        await upsertCronTriggers(c.env.DB, room, cell, times);
      }
    }
    // Legacy replies `@response.json 202 {command}` -- `command` is the
    // post-enrichment value (string or array), not the raw body text.
    return new Response(JSON.stringify({ command: echoCommand(commandOut) }), {
      status: 202,
      headers: { 'Content-Type': JSON_CT },
    });
  });
}
