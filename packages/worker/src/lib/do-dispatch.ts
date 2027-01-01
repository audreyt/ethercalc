/**
 * Helpers to dispatch a Worker-level HTTP request to the room's Durable
 * Object. Keeps the route layer free of `env.ROOM.get(idFromName(…))`
 * boilerplate and makes it trivial to stub `ROOM` in route tests.
 */
import {
  admitRoom, roomsToRecount,
  asErrand,
  currentErrand,
  type Errand,
  LIVE_ROOM_MS,
} from "./live-rooms.ts";
import { encodeRoom, isValidRoomName } from "./room-name.ts";
import type { SessionPrincipal } from "./session.ts";
import type { Env } from "../env.ts";

/** The retryable 503 every route sends when a room cannot be reached. */
export function unavailableResponse(): Response {
  return new Response("Service temporarily unavailable", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "1" },
  });
}

/** Stands in for a room that may not be woken now: every fetch is a 503. */
const BUSY_STUB = {
  fetch: async (): Promise<Response> => unavailableResponse(),
} as unknown as DurableObjectStub;

/** A local admission refusal, before any call to the target was attempted. */
export function isBusyStub(stub: DurableObjectStub): boolean {
  return stub === BUSY_STUB;
}

/** Names the errand a RoomDO request belongs to, as `<kind> <client>`. */
const ERRAND_HEADER = "X-EC-Errand";
/** Set on a RoomDO's 503 when the cause is the client's spent share. */
const REFUSED_HEADER = "X-EC-Share-Refused";

/** The errand that `roomStubForId` put on a RoomDO request, when it did. */
export function errandOf(request: Request): Errand | undefined {
  const [kind, client] = request.headers.get(ERRAND_HEADER)?.split(" ") ?? [];
  return client === undefined ? undefined : { client, kind: kind as Errand["kind"] };
}

/** RoomDO's answer when a room it needed was refused to its errand. */
export function shareRefusedResponse(): Response {
  const response = unavailableResponse();
  response.headers.set(REFUSED_HEADER, "1");
  return response;
}

/**
 * The same answer with its body already read to the end, for callers that
 * go by the status and may never touch the body. A Durable Object's request
 * counts as in flight, and keeps the object awake, for as long as its answer
 * is unconsumed; an upload the object left unread holds the sender (a Worker
 * request or another RoomDO) the same way. Standalone workerd puts no
 * timeout on either. Meant for short answers only, since the whole body is
 * kept in memory. If the body breaks while being read, the status and
 * headers are kept and the failure is left for whoever reads the body.
 */
export async function bufferedResponse(response: Response): Promise<Response> {
  if (!response.body) return response;
  try {
    return new Response(await response.arrayBuffer(), response);
  } catch (error) {
    const failed = new ReadableStream({ start: (controller) => controller.error(error) });
    return new Response(failed, response);
  }
}

/**
 * The stub for a RoomDO id. Every stub in the `ROOM` namespace is obtained
 * here, so that the rooms awake at once stay within the live-room budget
 * (`lib/live-rooms.ts`): a room beyond it is not woken, and its stand-in
 * answers 503 to whatever is sent to it. When `viewer` is true, waking a
 * new room stops at the viewer sub-budget so anonymous read floods cannot
 * lock editors out.
 *
 * Room content only ever travels in a 200 to a GET. That answer is handed
 * on as a stream, and the caller has to read it or cancel it. Any other
 * answer is buffered before the caller sees it.
 */
export function roomStubForId(
  env: Env,
  id: DurableObjectId,
  viewer = false,
  workbook?: string,
): DurableObjectStub {
  if (!admitRoom(env, id, Date.now(), viewer, workbook)) return BUSY_STUB;
  const stub = env.ROOM.get(id);
  const errand = currentErrand();
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (errand) headers.set(ERRAND_HEADER, `${errand.kind} ${errand.client}`);
      const response = await stub.fetch(input, errand ? { ...init, headers } : init);
      if (errand && response.headers.has(REFUSED_HEADER)) errand.refused = true;
      return method.toUpperCase() === "GET" && response.status === 200
        ? response
        : bufferedResponse(response);
    },
  } as unknown as DurableObjectStub;
}

function roomStubForValidName(
  env: Env,
  room: string,
  viewer: boolean,
  workbook?: string,
): DurableObjectStub {
  return roomStubForId(env, env.ROOM.idFromName(encodeRoom(room)), viewer, workbook);
}

/** Return the DO stub for `room`, keyed by its legacy-encoded form. */
export function roomStub(
  env: Env,
  room: string,
  viewer = false,
): DurableObjectStub {
  if (!isValidRoomName(room)) throw new RangeError("Invalid room name");
  return roomStubForValidName(env, room, viewer);
}

/**
 * Ping every room whose socket count is due to be taken again, which makes
 * it report a fresh one. These rooms already have their place in the
 * budget, so the ping wakes nothing that was not paid for.
 */
export function recountRoomSockets(env: Env): Promise<unknown>[] {
  return roomsToRecount().map((key) =>
    roomStubForId(env, env.ROOM.idFromString(key))
      .fetch("https://do.local/_do/ping")
      .then((response) => response.text())
      .catch(() => undefined),
  );
}

export const PARENT_READ_HEADER = "X-EC-Parent-Read";

/** How many rooms all workbook loops, taken together, visit per event-loop turn. */
export const ROOM_VISITS_PER_TURN = 64;

let turn = 0;
let visitsThisTurn = 0;

/**
 * To be awaited ahead of every room that a loop over a workbook's sheets
 * visits. Standalone workerd runs each RoomDO on the thread of its caller:
 * an awaited stub comes back without the socket poll ever being reached,
 * so the rest of the server stands still for as long as the loop runs.
 * When the visits of the current turn are used up, the caller sleeps until
 * the next one. All loops draw on the same allowance, so running several
 * at once does not multiply it. The allowance is more than one visit since
 * a turn serves everything else that is queued as well, and a loaded
 * server makes every such wait last that long.
 */
export async function paceRoomVisit(): Promise<void> {
  if (visitsThisTurn >= ROOM_VISITS_PER_TURN) {
    const spent = turn;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
    // The new turn is opened once, by whichever loop wakes first.
    if (turn === spent) {
      turn += 1;
      visitsThisTurn = 0;
    }
  }
  visitsThisTurn += 1;
}

/**
 * Response header a RoomDO adds when it denies only because the parent room
 * holding the verdict could not be asked. The denial's status and body are
 * left as they are on purpose: a caller on a version that has never heard
 * of this header keeps refusing.
 */
export const ACCESS_UNAVAILABLE_HEADER = "X-EC-Access-Unavailable";
/** On a `/_do/sheet-data` answer: milliseconds of work the room spent loading the sheet. */
export const LOAD_MS_HEADER = "X-EC-Load-Ms";

/**
 * The RoomDO could not be reached (e.g. `Network connection lost.` while
 * the runtime moves or restarts the object during a version split). Still
 * an `Error`, so callers that already catch `doFetch` failures keep their
 * handling; an uncaught one becomes a 503 via `doUnavailableResponse`.
 */
export class DoUnavailableError extends Error {
  constructor(cause: unknown) {
    super("Durable Object unavailable", { cause });
    this.name = "DoUnavailableError";
  }
}

/**
 * The live-room budget (`lib/live-rooms.ts`) did not let the room wake, or
 * the room was unable to consult its parent (RoomDO logs that on its own).
 * Answered like any `DoUnavailableError`, but it is load shedding rather
 * than a fault, so `index.ts` does not log one stack trace per request.
 */
export class RoomBusyError extends DoUnavailableError {
  constructor() {
    super("Too many rooms awake");
    this.name = "RoomBusyError";
  }
}

/** Flags the Workers runtime sets on errors thrown by `stub.fetch`. */
interface DoErrorFlags {
  readonly remote?: unknown;
  readonly retryable?: unknown;
  readonly overloaded?: unknown;
}

function errorFlags(error: unknown): DoErrorFlags {
  return typeof error === "object" && error !== null ? (error as DoErrorFlags) : {};
}

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD"]);

/** How long to wait before retrying a request whose client is over its share. */
export const SHARE_RETRY_MS = LIVE_ROOM_MS / 5;

/** 503 for an uncaught `DoUnavailableError`; null for any other error. */
export function doUnavailableResponse(error: unknown): Response | null {
  if (!(error instanceof DoUnavailableError)) return null;
  return unavailableResponse();
}

/**
 * Fetch against the DO using the `/_do/*` protocol. Callers pass the path
 * (starting with `/_do/…`) and optional method/body; a fake host
 * (`https://do.local`) is supplied so the DO's URL constructor works.
 *
 * The caller's `room` is always appended as `?name=<encoded>` so the DO
 * can self-identify for the D1 rooms-index mirror (Phase 5.1). DOs are
 * addressed by an opaque id hashed from `encodeRoom(room)`; the DO has
 * no other way to learn its own room name. We append rather than
 * replace any existing query because `path` may already carry one
 * (e.g. `/_do/ping?name=foo` used by unit tests).
 *
 * Identity hardening (Phase A): trusted identity/capability headers reach
 * RoomDO only from verified Worker or RoomDO code. Any `X-EC-Uid`,
 * `X-EC-Parent-Read` or `X-EC-Errand` value already present on
 * `init.headers` is stripped before dispatch.
 *
 * Failures: an exception raised by RoomDO code itself (`remote`) is
 * rethrown untouched. An infrastructure failure on a GET/HEAD that the
 * runtime marks `retryable` (and not `overloaded`) is retried once on a
 * fresh stub; writes are never retried because the DO may have applied
 * them. Any remaining infrastructure failure throws `DoUnavailableError`.
 * A room that the live-room budget does not let wake throws `RoomBusyError`.
 * When the refusal is on the client's share, the request is retried first,
 * until the rooms that client woke earlier are idle: a request that needs
 * more rooms than the share is slower rather than failed. A write is retried
 * only as long as it has not been sent.
 */
export async function doFetch(
  env: Env,
  room: string,
  path: string,
  init: RequestInit = {},
  principal: SessionPrincipal | null = null,
  viewer?: boolean,
  workbook?: string,
): Promise<Response> {
  if (!isValidRoomName(room)) {
    return new Response("Invalid room name", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  const sep = path.includes("?") ? "&" : "?";
  const url = `https://do.local${path}${sep}name=${encodeURIComponent(room)}`;
  const headers = new Headers(init.headers);
  headers.delete("X-EC-Uid");
  headers.delete(PARENT_READ_HEADER);
  headers.delete(ERRAND_HEADER);
  if (principal) headers.set("X-EC-Uid", principal.uid);
  const method = (init.method ?? "GET").toUpperCase();
  const isViewer =
    viewer ?? (IDEMPOTENT_METHODS.has(method) && principal === null);
  // A fresh stub per attempt: a stub can stay broken after some failures.
  const send = async (): Promise<Response> => {
    const giveUp = Date.now() + LIVE_ROOM_MS;
    for (;;) {
      const current = currentErrand();
      const errand = current && { ...current, refused: false };
      const stub = asErrand(errand, () => roomStubForValidName(env, room, isViewer, workbook));
      if (stub !== BUSY_STUB) {
        const response = await stub.fetch(url, { ...init, headers });
        if (response.headers.has(ACCESS_UNAVAILABLE_HEADER)) {
          await response.text();
          throw new RoomBusyError();
        }
        if (!errand?.refused) return response;
        await response.body?.cancel();
        if (!IDEMPOTENT_METHODS.has(method)) throw new RoomBusyError();
      }
      if (!errand?.refused || Date.now() >= giveUp) throw new RoomBusyError();
      await new Promise((resolve) => setTimeout(resolve, SHARE_RETRY_MS));
      // Whoever signed out while waiting must not have the unsent work done.
      if (principal && (await errand.principal?.())?.uid !== principal.uid) {
        throw new RoomBusyError();
      }
    }
  };
  try {
    return await send();
  } catch (first) {
    if (first instanceof RoomBusyError) {
      // Release a body streamed out of another room, or that room stays awake.
      if (init.body instanceof ReadableStream) await init.body.cancel().catch(() => undefined);
      throw first;
    }
    const flags = errorFlags(first);
    if (flags.remote === true) throw first;
    if (
      !IDEMPOTENT_METHODS.has(method) ||
      flags.retryable !== true ||
      flags.overloaded === true
    ) {
      throw new DoUnavailableError(first);
    }
    try {
      return await send();
    } catch (second) {
      if (errorFlags(second).remote === true) throw second;
      throw new DoUnavailableError(second);
    }
  }
}
