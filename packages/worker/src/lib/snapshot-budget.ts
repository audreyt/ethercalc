/**
 * Isolate-wide bound on the save bodies RoomDOs hold between receiving
 * and storing them.
 *
 * A RoomDO needs a save whole before it can validate and store it. For an
 * upload the client pays for every byte, but a template copy
 * (`GET /_from/:template`, `POST /_from/:template/private`,
 * `/_do/clone`) has the server send a complete save for a request of a
 * few dozen bytes. Each copy lands in its own object, so no input gate
 * orders them, and every RoomDO of a standalone deployment shares one
 * heap: without a bound, parallel copies of one large room hold as many
 * saves as there are requests.
 */

import { Utf8Blocks } from './utf8-blocks.ts';
import { MAX_SNAPSHOT_BYTES } from './snapshot-storage.ts';

/**
 * UTF-8 bytes a single save body may reach, whether or not it is the only
 * one held. The request-body cap covers uploads only: a template the server
 * sends itself can be larger, and `/_do/init-private` gets it as a JSON
 * string, in which one control character becomes six bytes. A save within
 * {@link MAX_SNAPSHOT_BYTES} fits in that form, 1 KiB of JSON fields included.
 */
export const MAX_SNAPSHOT_BODY_BYTES = 6 * MAX_SNAPSHOT_BYTES + 1024;

/**
 * UTF-8 bytes of save bodies held at once: one upload of the maximum size
 * (25 MiB) with room for ordinary saves beside it. A held byte costs the
 * process several while the save is validated, chunked and written.
 */
export const MAX_SNAPSHOT_BYTES_IN_FLIGHT = 32 * 1024 * 1024;

/**
 * Live ceiling. Production keeps this at {@link MAX_SNAPSHOT_BYTES_IN_FLIGHT}.
 * Tests narrow it so a budget can be filled, and a held save stored, without
 * a 32 MiB body: storing walks every code unit, and that walk of a full-size
 * save exceeds Stryker's instrumented dry-run timeout.
 */
let snapshotBytesInFlightLimit = MAX_SNAPSHOT_BYTES_IN_FLIGHT;

/** Narrow or restore the isolate ceiling. Returns the previous value. */
export function setSnapshotBytesInFlightLimit(limit: number): number {
  const previous = snapshotBytesInFlightLimit;
  snapshotBytesInFlightLimit = limit;
  return previous;
}

/**
 * How long a body goes on counting against the budget once its request has
 * stopped reading: the time runs from the latest read, not from the start.
 * When the runtime resets an object (a `blockConcurrencyWhile` callback
 * threw, say), its pending requests are dropped without running their
 * `finally` blocks, while this module lives on with the isolate: a hold
 * released only in `finally` would then shrink the budget for good.
 */
export const SNAPSHOT_HOLD_MS = 60_000;

interface Hold {
  bytes: number;
  expires: number;
}

const holds = new Set<Hold>();

/** Bytes held for requests other than `own`; forgets expired holds. */
function otherBytesInFlight(own: Hold, now: number): number {
  let bytes = 0;
  for (const hold of holds) {
    if (hold.expires <= now) holds.delete(hold);
    else if (hold !== own) bytes += hold.bytes;
  }
  return bytes;
}

function busyResponse(): Response {
  return new Response('Server is busy storing other saves', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' },
  });
}

/**
 * Read `source`'s body as text (decoded as `Request.text()` does) and
 * pass it to `store`, counting its bytes against the live ceiling until
 * `store` settles. A body that would take the total past that ceiling is refused
 * with a retryable 503 and its stream cancelled. The only body in flight
 * is let past that ceiling, yet no body gets past
 * {@link MAX_SNAPSHOT_BODY_BYTES}: beyond it the answer is a 413.
 */
export async function withSnapshotBody(
  source: Pick<Request, 'body'>,
  store: (body: string) => Promise<Response>,
): Promise<Response> {
  const hold: Hold = { bytes: 0, expires: 0 };
  try {
    const parts = new Utf8Blocks();
    const reader = source.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        // Returning from a read shows the request is still running, which a
        // dropped one never does again. So the hold time restarts here, and
        // the hold is put back in case another request forgot it while a
        // busy isolate kept this one waiting. The last read does the same,
        // so that the body stays counted while it is stored.
        hold.expires = Date.now() + SNAPSHOT_HOLD_MS;
        holds.add(hold);
        if (done) break;
        hold.bytes += value.byteLength;
        if (hold.bytes > MAX_SNAPSHOT_BODY_BYTES) {
          await reader.cancel();
          return new Response('snapshot exceeds sheet limits', {
            status: 413,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
        const others = otherBytesInFlight(hold, Date.now());
        if (others > 0 && others + hold.bytes > snapshotBytesInFlightLimit) {
          await reader.cancel();
          return busyResponse();
        }
        parts.push(value);
      }
    }
    return await store(parts.finish());
  } finally {
    holds.delete(hold);
  }
}

/** Rooms allowed to have sibling saves in hand together (`MAX_CROSS_SHEET_TOTAL_CHARS` apiece). */
// Four savesets at four million UTF-16 units each: at most 32 MiB of
// retained source text. This does not include temporary parsed objects.
export const MAX_SIBLING_TURNS = 4;
export const MAX_SIBLING_WAITERS = 32;
export class SiblingBusyError extends Error {}

export const SIBLING_TURN_POLL_MS = 10;

/**
 * A turn not heard of for this many polls is taken to belong to a room that
 * was reset, and is handed on (compare {@link SNAPSHOT_HOLD_MS}). It is a
 * count and not a duration on purpose: no poll runs while the isolate works
 * through other rooms' commands, and that silence says nothing about the
 * holders.
 */
export const SIBLING_TURN_LAPSE_POLLS = 1000;

let polls = 0;
let polledAt = 0;

/** Turns in order of arrival, holders first, each with `polls` at its last sign of life. */
const siblingTurns = new Map<SiblingTurn, number>();

/**
 * A room's place in the line of rooms that fetch the sheets their formulas
 * name. Rooms wait for it instead of being turned away, since a sibling that
 * was not fetched would be saved as `#NAME?`. Waiting rooms retain no list of names.
 * Decline new work before the waiting list can grow without bound.
 */
export class SiblingTurn {
  #granted = false;

  /**
   * Join the line, or confirm the place already held. Returns true as soon
   * as fewer than {@link MAX_SIBLING_TURNS} turns stand in front, and from
   * then on until `release()`.
   */
  take(): boolean {
    if (siblingTurns.size >= MAX_SIBLING_TURNS + MAX_SIBLING_WAITERS && !siblingTurns.has(this)) {
      throw new SiblingBusyError();
    }
    siblingTurns.set(this, polls);
    if (this.#granted) return true;
    let ahead = 0;
    for (const [turn, heard] of siblingTurns) {
      if (turn === this) break;
      if (polls - heard >= SIBLING_TURN_LAPSE_POLLS) siblingTurns.delete(turn);
      else if (++ahead === MAX_SIBLING_TURNS) return false;
    }
    return (this.#granted = true);
  }

  /** Resolve once `take()` returns true. Like the fetch it precedes, it opens the input gate. */
  async wait(): Promise<void> {
    while (!this.take()) {
      await new Promise((resolve) => setTimeout(resolve, SIBLING_TURN_POLL_MS));
      // Count an interval once, no matter how many rooms woke up in it.
      const now = Date.now();
      if (Math.abs(now - polledAt) >= SIBLING_TURN_POLL_MS) {
        polledAt = now;
        polls += 1;
      }
    }
  }

  /** To be called when the caller has let go of the saves it fetched. */
  release(): void {
    siblingTurns.delete(this);
    this.#granted = false;
  }
}
