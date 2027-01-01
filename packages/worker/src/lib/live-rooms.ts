/**
 * Bound on how many rooms are awake at once under standalone workerd.
 *
 * `workerd/config.capnp` stores every RoomDO in its own SQLite database
 * (`durableObjectStorage = (localDisk = …)`), so an awake room costs the
 * server process three open files (`.sqlite`, `-wal`, `-shm`) until it has
 * been idle for ten seconds. That holds for a room nobody ever created,
 * too: "no such room" is an answer only the woken object can give. The
 * process has a fixed number of descriptors and exits when `accept()` finds
 * none left, so the rooms woken within that window need a bound
 * (`ETHERCALC_LIVE_ROOM_LIMIT`).
 *
 * Under workerd the Worker and every RoomDO run in one isolate, so this
 * module-level table sees each wake: stubs are handed out through
 * `roomStubForId` (`lib/do-dispatch.ts`), and a RoomDO that the runtime
 * wakes by itself (socket frame, alarm) reports in through `noteRoomAwake`.
 * A room lent to the housekeeping queue (`lib/housekeeping.ts`) is left
 * out. On Cloudflare the variable is not bound and no room is counted.
 * On Cloudflare the variable is not bound and nothing is counted.
 *
 * WebSockets are part of the budget as well. An open socket costs one
 * descriptor even while its room is asleep, and a frame or a hang-up on it
 * wakes that room without anyone being able to refuse. So a room keeps its
 * place for as long as it holds a socket (`noteRoomSockets`), and the number
 * of sockets is bounded in its own right (`admitSocket`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { MAX_MULTI_SHEETS } from '@ethercalc/shared';
import { MAX_CROSS_SHEET_REFS } from '@ethercalc/shared/messages';

import { verifyMigrateToken } from './migrate-auth.ts';
import { clientIpFromHeaders, rateLimitKey } from './rate-limit.ts';
import { verifyAuth } from './auth.ts';
import { encodeRoom, isValidRoomName } from './room-name.ts';
import {
  isSandstormEnforced,
  sandstormCanModify,
  type SandstormEnv,
} from './sandstorm-access.ts';
import type { SessionPrincipal } from './session.ts';

export interface LiveRoomEnv {
  readonly ETHERCALC_LIVE_ROOM_LIMIT?: string | null;
  readonly ETHERCALC_TRUST_CF_CONNECTING_IP?: string | null;
  readonly ETHERCALC_SINGLE_PROCESS?: string;
  readonly ETHERCALC_MIGRATE_TOKEN?: string;
}

type RoomTokenEnv = SandstormEnv & { readonly ETHERCALC_KEY?: string };

async function hasRoomToken(
  env: RoomTokenEnv,
  request: Request,
  room: string,
): Promise<boolean> {
  const key = env.ETHERCALC_KEY;
  const auth = new URL(request.url).searchParams.get('auth');
  if (!key || auth === null || !isValidRoomName(room)) return false;
  return verifyAuth(key, encodeRoom(room), auth);
}

/**
 * True when an incoming request carries no edit capability under the
 * active deployment auth model, so waking new rooms stays capped at
 * {@link viewerRoomLimit}. Under Sandstorm that is a caller without
 * `modify`. Elsewhere it is a caller with no session whose `?auth=` is
 * neither the `ETHERCALC_KEY` token of `room` nor that of `=room`, the
 * workbook that keeps its table of contents in `room`. `room` names the
 * room this request is about to wake; pass null where a token must not
 * count for it.
 */
export async function isViewerRequest(
  env: RoomTokenEnv,
  request: Request,
  principal: SessionPrincipal | null,
  room: string | null,
): Promise<boolean> {
  if (isSandstormEnforced(env)) return !sandstormCanModify(request.headers);
  if (principal !== null) return false;
  if (room === null) return true;
  return !(
    (await hasRoomToken(env, request, room)) ||
    (await hasRoomToken(env, request, `=${room}`))
  );
}

/**
 * The workbook `book` a request lays claim to for `room`: `room` has the
 * shape of a sheet name (`book.N`) and `?auth=` is the token of `=book`.
 * Whether that token really edits `room` is up to its RoomDO, which has to
 * be woken to say that `book` is its parent; until then the claim only
 * feeds the `workbook` argument of {@link admitRoom}.
 */
export async function claimedWorkbook(
  env: RoomTokenEnv,
  request: Request,
  room: string,
): Promise<string | undefined> {
  const workbook = room.replace(/\.[1-9]\d*$/, '');
  return !isSandstormEnforced(env) &&
    (await hasRoomToken(env, request, `=${workbook}`))
    ? workbook
    : undefined;
}

/**
 * Budget when `config.capnp` binds the variable but the process environment
 * does not set it (`workerd serve config.capnp` by hand): the number the
 * launchers work out for the usual soft limit of 1024. A full workbook
 * (`MAX_MULTI_SHEETS` sheets and their table of contents) fits in it.
 */
export const DEFAULT_LIVE_ROOM_LIMIT = 282;

/** Descriptors held by one awake room; a socket holds a single one. */
const FILES_PER_ROOM = 3;

/**
 * How long a room counts as awake after it was last handed work: workerd's
 * ten idle seconds, plus room for the request that was running meanwhile.
 */
export const LIVE_ROOM_MS = 20_000;

/** Object id → time until which it counts as awake; oldest entry first. */
const awakeUntil = new Map<string, number>();
/** Object id → the client that currently pays for its entry, when one does. */
const holders = new Map<string, string>();
/** Client → number of entries it pays for. */
const held = new Map<string, number>();
/** Client → the objects it keeps a socket open on; and object → those clients. */
const reserved = new Map<string, Set<string>>();
const reservedBy = new Map<string, Set<string>>();
/** Client ('' when there is none) → first time still free for an alarm it arms. */
const nextAlarm = new Map<string, number>();

/** A request or a socket frame, together with the RoomDO requests it causes. */
export interface Errand {
  readonly client: string;
  readonly kind: 'read' | 'write' | 'upgrade' | 'frame';
  /** True from the moment the client's share refused it a room. */
  refused?: boolean;
  /** Looks the request's session up again, for work resumed after a wait. */
  readonly principal?: () => Promise<SessionPrincipal | null>;
}

const serving = new AsyncLocalStorage<Errand | undefined>();

/** Run `work` on behalf of `errand`; `undefined` means no client pays for it. */
export function asErrand<T>(errand: Errand | undefined, work: () => T): T {
  return serving.run(errand, work);
}

export function currentErrand(): Errand | undefined {
  return serving.getStore();
}

/** Ids being visited for housekeeping that no other work has claimed yet. */
const onLoan = new Set<string>();
/** Object id → sockets it holds. Such a room is never in `awakeUntil`. */
const roomSockets = new Map<string, number>();
let socketCount = 0;

/**
 * Object id → time from which its socket count should be taken again;
 * oldest entry first. An object that is running can lose sockets without
 * any hook being called (it is reset, or ended sockets are freed), so a
 * count can only be relied on when it was taken on waking and nothing has
 * run in the object since.
 */
const recountAt = new Map<string, number>();

/** Most rooms a single request sends off to recount; each may have to wake. */
export const RECOUNT_BATCH = 32;

/** Least time between two collections that `collectSockets` forces. */
export const COLLECT_INTERVAL_MS = 1_000;
let collectedAt = -Infinity;

/**
 * Object id → the loan it is awake on (see {@link admitRoom}): which
 * workbook borrowed the slot, and whether the RoomDO woken for it is still
 * to announce itself.
 */
const loans = new Map<string, { workbook: string; waking: boolean }>();

/** Ceiling on one workbook's loans; a small reserve lowers it further. */
const MAX_WORKBOOK_LOANS = 4;

/**
 * The budget, or null where rooms are not counted. `undefined` means the
 * binding does not exist (Cloudflare, unit tests); under workerd an unset
 * variable arrives as `null` (see `env.ts`) and takes the default, as does
 * any value that is not a positive integer. Under `bin/ethercalc`, a single
 * process as well but without a budget, rooms are counted and none refused.
 */
export function liveRoomLimit(env: LiveRoomEnv): number | null {
  const raw = env.ETHERCALC_LIVE_ROOM_LIMIT;
  if (raw === undefined) return env.ETHERCALC_SINGLE_PROCESS ? Infinity : null;
  const limit = Number(raw);
  return Number.isSafeInteger(limit) && limit > 0
    ? limit
    : DEFAULT_LIVE_ROOM_LIMIT;
}

/**
 * Sub-budget available for anonymous read requests (`GET` / `HEAD`):
 * `floor(limit * 31 / 32)` (273 at `DEFAULT_LIVE_ROOM_LIMIT = 282`),
 * reserving headroom for editors, writes, and authenticated requests while
 * still fitting a full 256-sheet workbook, TOC, and 16 cross-sheet targets
 * (273 rooms) under the default limit.
 */
export function viewerRoomLimit(limit: number): number {
  return Math.max(1, Math.floor((limit * 31) / 32));
}

/**
 * Descriptors set aside for sockets, in addition to those of the rooms and
 * out of reach of room wakes: with the table full, people can still join a
 * room that is awake. 105 at the default limit, which is more than
 * `deploy/nginx` allows a single address. Sockets past this number are paid
 * for with the places of rooms.
 */
export function socketShare(limit: number): number {
  return Math.max(1, Math.floor((limit * 3) / 8));
}

/** Descriptors held by the rooms that count as awake at `now`. */
function roomFiles(now: number): number {
  for (const [oldest, until] of awakeUntil) {
    if (until > now) break;
    awakeUntil.delete(oldest);
    loans.delete(oldest);
    charge(oldest, undefined);
  }
  return liveRoomCount() * FILES_PER_ROOM;
}

const PRIVATE_ADDRESS =
  /^(?:::ffff:)?(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.|^(?:::1$|f[cd])/i;

/**
 * Which client an incoming request belongs to: one per subscriber. There is
 * none for the operator (a migration has to wake every room) and none where
 * rooms are not counted. When no address is known (no proxy, Sandstorm), or
 * the one known is a hop ahead of a generic proxy, visitors look alike;
 * sharing one allowance would refuse each for what the rest hold, so every
 * such request counts as a client by itself.
 */
export function requestClient(
  env: LiveRoomEnv,
  headers: Headers,
): string | undefined {
  if (liveRoomLimit(env) === null) return undefined;
  const bearer = headers.get('Authorization');
  if (verifyMigrateToken(env.ETHERCALC_MIGRATE_TOKEN, bearer).kind === 'ok') {
    return undefined;
  }
  const ip = clientIpFromHeaders(headers, env);
  if (ip === 'unknown') return crypto.randomUUID();
  if (headers.has('CF-Connecting-IP')) return rateLimitKey(ip);
  // A namespace of its own: if a proxy passes the other header through, a
  // visitor still cannot name somebody else's address and use up their share.
  return PRIVATE_ADDRESS.test(ip) ? crypto.randomUUID() : `xff:${rateLimitKey(ip)}`;
}

/** Ceiling on entries one client pays for; memory runs out before a big table. */
export const MAX_CLIENT_ROOMS = 1024;

const WORKBOOK_ROOMS = MAX_MULTI_SHEETS + 1;

/**
 * Has the client of `errand` used up what it may hold, not counting `key`?
 * On its own it may take two thirds of the viewer budget, or a whole
 * workbook if that is larger (scaled down under the default limit). The
 * share follows the free part of the budget down, so the largest holder
 * yields first, as far as a workbook or what a lone client would leave over.
 * Reads are able to wait (`doFetch`), so they stop slightly sooner and the
 * same client's edits can still get to their sheets.
 */
function overShare(limit: number, { client, kind }: Errand, key: string): boolean {
  const sockets = reserved.get(client) ?? new Set<string>();
  if (sockets.has(key)) return false;
  const budget = viewerRoomLimit(limit);
  const scale = budget / viewerRoomLimit(DEFAULT_LIVE_ROOM_LIMIT);
  const alone = Math.max((budget * 2) / 3, WORKBOOK_ROOMS * Math.min(1, scale));
  const left = budget - alone;
  const spare = kind === 'read' ? 0 : Math.min(2 * MAX_CROSS_SHEET_REFS, left / 4);
  const charged = (held.get(client) ?? 0) - (holders.get(key) === client ? 1 : 0) - spare;
  if (charged >= MAX_CLIENT_ROOMS) return true;
  const holds = charged + sockets.size;
  if (holds < Math.min(WORKBOOK_ROOMS, limit - alone)) return false;
  let free = budget + spare - awakeUntil.size + (awakeUntil.has(key) ? 1 : 0);
  for (const room of sockets) if (!awakeUntil.has(room)) free -= 1;
  return holds * left >= alone * free;
}

/** The member of `clients` with the fewest rooms to its name. */
export function lightestClient(
  clients: readonly (string | undefined)[],
): string | undefined {
  const load = (client = ''): number =>
    (held.get(client) ?? 0) + (reserved.get(client)?.size ?? 0);
  return clients.reduce((a, b) => (load(b) < load(a) ? b : a), clients[0]);
}

function charge(key: string, client: string | undefined): void {
  const holder = holders.get(key);
  if (holder !== undefined) {
    const left = held.get(holder)! - 1;
    if (left > 0) held.set(holder, left);
    else held.delete(holder);
    holders.delete(key);
  }
  if (client === undefined || reservedBy.get(key)?.has(client)) return;
  holders.set(key, client);
  held.set(client, (held.get(client) ?? 0) + 1);
}

function touch(key: string, now: number): void {
  onLoan.delete(key);
  if (roomSockets.has(key)) {
    // Only when none is pending: keeping a room busy must not put its
    // recount off.
    if (!recountAt.has(key)) recountAt.set(key, now + LIVE_ROOM_MS);
    return;
  }
  // Re-inserted, so the map stays ordered by expiry.
  awakeUntil.delete(key);
  awakeUntil.set(key, now + LIVE_ROOM_MS);
  const errand = currentErrand();
  if (errand) charge(key, errand.client);
}

/**
 * May the object `id` be handed work now? True when it already counts as
 * awake or the budget has room for one more; either way it then counts as
 * awake for another `LIVE_ROOM_MS`. When `viewer` is true, waking a room
 * stops at {@link viewerRoomLimit} so anonymous reads leave headroom for
 * editors.
 *
 * A viewer presenting the token of `workbook` ({@link claimedWorkbook}) is
 * let into that headroom on loan. The loan lasts until the room turns out
 * to be a sheet of that workbook ({@link endRoomLoan}) or an editor asks
 * for it. Workbook tokens are free to obtain and match as many names as one
 * cares to try, so each workbook gets only a handful of loans, and to every
 * other viewer a lent room looks asleep: a plain read cannot keep a loan
 * alive, nor take over its slot.
 */
export function admitRoom(
  env: LiveRoomEnv,
  id: { toString(): string },
  now: number = Date.now(),
  viewer = false,
  workbook?: string,
): boolean {
  const limit = liveRoomLimit(env);
  if (limit === null) return true;
  const cap = viewer ? viewerRoomLimit(limit) : limit;
  const key = id.toString();
  for (const [oldest, until] of awakeUntil) {
    if (until > now) break;
    awakeUntil.delete(oldest);
    loans.delete(oldest);
    charge(oldest, undefined);
  }
  const existing = awakeUntil.get(key);
  const errand = currentErrand();
  if (errand && overShare(limit, errand, key)) {
    const fresh = existing !== undefined && existing - now > LIVE_ROOM_MS / 2;
    if (fresh && errand.kind !== 'upgrade') return true;
    errand.refused = true;
    return false;
  }
  if ((!roomSockets.has(key) && existing === undefined) || (viewer && loans.has(key))) {
    const beyondShare = Math.max(0, socketCount - socketShare(limit));
    const used = roomFiles(now) + beyondShare;
    if (used > (cap - 1) * FILES_PER_ROOM) {
      if (!loans.has(key) && used > (limit - 1) * FILES_PER_ROOM) return false;
      if (workbook === undefined || !mayLend(key, workbook, limit)) return false;
      loans.set(key, { workbook, waking: true });
      touch(key, now);
      return true;
    }
  }
  loans.delete(key);
  touch(key, now);
  return true;
}

function mayLend(key: string, workbook: string, limit: number): boolean {
  if (loans.has(key)) return true;
  // admitRoom already checked the full room + socket budget for new loans.
  let lent = 0;
  for (const loan of loans.values()) {
    if (loan.workbook === workbook) lent += 1;
  }
  const reserve = limit - viewerRoomLimit(limit);
  return lent < Math.min(MAX_WORKBOOK_LOANS, reserve / 4);
}

/**
 * Settle the loan on `id`: its RoomDO reported the workbook as its parent,
 * so the workbook token is an edit capability for it after all.
 */
export function endRoomLoan(id: { toString(): string }): void {
  loans.delete(id.toString());
}

/**
 * May the running RoomDO `id` take one more socket? Nothing is set aside by
 * asking: the caller accepts the socket and reports the new count
 * (`noteRoomSockets`) before its next `await`.
 */
export function admitSocket(
  env: LiveRoomEnv,
  id: { toString(): string },
  now: number = Date.now(),
): boolean {
  const limit = liveRoomLimit(env);
  if (limit === null) return true;
  touch(id.toString(), now);
  return roomFiles(now) + socketCount < limit * FILES_PER_ROOM + socketShare(limit);
}

/**
 * Count `id` as awake without asking: for a RoomDO that is already running
 * because the runtime woke it, which no budget can refuse any more.
 */
export function noteRoomAwake(
  env: LiveRoomEnv,
  id: { toString(): string },
  now: number = Date.now(),
): void {
  if (liveRoomLimit(env) === null) return;
  const key = id.toString();
  const loan = loans.get(key);
  // A lent wake announces itself once, and that report leaves the loan be.
  // Any report after it means the room stays up for its own sockets or
  // alarm, which the workbook should not be charged for.
  if (loan?.waking) loan.waking = false;
  else loans.delete(key);
  touch(key, now);
}

/**
 * Lend `id` to the housekeeping queue for one visit, unless it already
 * counts as awake. Admitting or noting the room for other work ends the loan.
 */
export function lendRoom(id: { toString(): string }, now: number = Date.now()): void {
  const key = id.toString();
  if (!roomSockets.has(key) && (awakeUntil.get(key) ?? now) <= now) onLoan.add(key);
}

export function isRoomOnLoan(id: { toString(): string }): boolean {
  return onLoan.has(id.toString());
}

/** End the loan of `id`; false when other work has ended it already. */
export function endHousekeepingLoan(id: { toString(): string }): boolean {
  return onLoan.delete(id.toString());
}

/**
 * {@link noteRoomAwake}, together with the number of sockets whose
 * descriptors the RoomDO holds. `waking` is passed by the constructor: a
 * count taken there does not have to be checked again.
 */
export function noteRoomSockets(
  env: LiveRoomEnv,
  id: { toString(): string },
  sockets: number,
  waking = false,
  now: number = Date.now(),
): void {
  if (liveRoomLimit(env) === null) return;
  const key = id.toString();
  const before = roomSockets.get(key) ?? 0;
  socketCount += sockets - before;
  awakeUntil.delete(key);
  if (sockets > 0) roomSockets.set(key, sockets);
  else roomSockets.delete(key);
  if (sockets === 0 || waking) recountAt.delete(key);
  if (sockets === 0 || (before === 0 && !waking)) touch(key, now);
}

/**
 * The rooms whose socket count is due to be taken again, the longest
 * overdue first. Each is put down for another check `LIVE_ROOM_MS` from now
 * (see `recountRoomSockets`).
 */
export function roomsToRecount(now: number = Date.now()): string[] {
  const due: string[] = [];
  for (const [oldest, at] of recountAt) {
    if (at > now || due.length === RECOUNT_BATCH) break;
    due.push(oldest);
    recountAt.delete(oldest);
    touch(oldest, now);
  }
  return due;
}

/**
 * Ask V8 to collect the sockets workerd has no more use for, unless a
 * collection has run since `since`: for some sockets that is the only way
 * to learn whether their connection is still open. False when the last
 * collection is too recent for another one now. No collection is forced
 * while the sockets are too few to crowd anything out, nor where there is
 * no `gc` (`--expose-gc` in `config.capnp`); those sockets stay charged
 * until V8 collects them by itself or their room goes to sleep.
 */
export function collectSockets(
  env: LiveRoomEnv,
  since: number,
  now: number = Date.now(),
): boolean {
  const limit = liveRoomLimit(env);
  if (limit === null || socketCount * 16 < socketShare(limit)) return true;
  if (collectedAt > since) return true;
  if (now - collectedAt < COLLECT_INTERVAL_MS) return false;
  collectedAt = now;
  (globalThis as { gc?: () => void }).gc?.();
  return true;
}

/**
 * Set which clients have a socket open on `id`. A frame on any of them wakes
 * the room, so it is part of their shares even asleep, and is not charged on
 * top of that.
 */
export function noteRoomClients(
  id: { toString(): string },
  clients: readonly (string | undefined)[],
): void {
  const key = id.toString();
  for (const client of reservedBy.get(key) ?? []) {
    const rooms = reserved.get(client)!;
    rooms.delete(key);
    if (rooms.size === 0) reserved.delete(client);
  }
  const present = new Set(clients.filter((client) => client !== undefined));
  for (const client of present) {
    reserved.set(client, (reserved.get(client) ?? new Set()).add(key));
  }
  if (present.size > 0) reservedBy.set(key, present);
  else reservedBy.delete(key);
  charge(key, holders.get(key));
}

/**
 * The time at which an alarm due at `earliest` should fire. Alarms armed by
 * one client are kept apart, and so are those that alarms re-arm, far enough
 * that either group has at most 1/64 of the budget (never over 256 rooms)
 * awake from firing.
 */
export function alarmSlot(env: LiveRoomEnv, earliest: number): number {
  const limit = liveRoomLimit(env);
  if (limit === null) return earliest;
  for (const [client, next] of nextAlarm) {
    if (next <= earliest) nextAlarm.delete(client);
  }
  const client = currentErrand()?.client ?? '';
  const slot = nextAlarm.get(client) ?? earliest;
  const perLease = Math.min(256, Math.max(1, Math.floor(limit / 64)));
  nextAlarm.set(client, slot + Math.ceil(LIVE_ROOM_MS / perLease));
  return slot;
}

/** Rooms currently counted, expired ones included until the next admission. */
export function liveRoomCount(): number {
  return awakeUntil.size + roomSockets.size;
}

/** Forget every room. For tests: the table outlives a single test case. */
export function resetLiveRooms(): void {
  awakeUntil.clear();
  onLoan.clear();
  roomSockets.clear();
  recountAt.clear();
  socketCount = 0;
  collectedAt = -Infinity;
  for (const table of [awakeUntil, holders, held, reserved, reservedBy, nextAlarm]) {
    table.clear();
  }
  loans.clear();
}
