/**
 * Limit on the input (socket frames and posted commands) that RoomDOs have
 * taken in and are still working on.
 *
 * A socket's next frame is handed over as soon as the object's input gate
 * is open; the runtime does not wait for the previous handler to settle.
 * The gate is open for as long as a handler awaits a different object (a
 * sibling sheet, the parent's access verdict, the room a frame is forwarded
 * to). When input comes in faster than that object replies, it accumulates
 * on the heap, and a standalone deployment has one heap for all its RoomDOs.
 * The rate windows measure how much arrives, not how much is unfinished.
 *
 * Unfinished input holds memory in two ways, each limited across the
 * isolate: the text itself until its handler is done, and the state of a
 * running handler (subrequests, a fan-out), which is unrelated to the size
 * of the text.
 */

/**
 * Characters of unfinished input. Each one is worth several bytes of heap:
 * the text is kept next to its parsed, forwarded and relayed copies, and a
 * string outside Latin-1 takes two bytes per character.
 */
export const MAX_PENDING_INPUT_CHARS = 64 * 1024 * 1024;

/** Charged on top of every length: a queued entry is never free to keep. */
export const INPUT_OVERHEAD_CHARS = 2 * 1024;

/**
 * Ceiling on the charge of a single entry. An import is delivered as one
 * command, so the budget limits how many such commands are pending rather
 * than how big one of them may be.
 */
export const MAX_INPUT_CHARGE_CHARS = 8 * 1024 * 1024;

/** Always available to a queue, no matter how much of the budget is used. */
export const INPUT_QUEUE_ALLOWANCE_CHARS = 64 * 1024;

/**
 * A queue beyond its allowance has to leave this multiple of its own size
 * unused. One backlog therefore stops well short of the whole budget, and
 * rooms holding less than it can still get in.
 */
export const INPUT_QUEUE_HEADROOM = 4;

/**
 * Handlers running at the same time. Entries beyond that wait for a turn;
 * a queue with none running may still start one.
 */
export const MAX_RUNNING_INPUTS = 128;

/**
 * How long a queue stays counted once it stops showing signs of life. The
 * handlers of an object the runtime has reset never complete (see
 * `SNAPSHOT_HOLD_MS`); a live object keeps renewing for as long as its
 * entries wait.
 */
export const INPUT_QUEUE_LEASE_MS = 60_000;

/** The queues past their allowance, or with more than one handler running. */
const counted = new Set<InputQueue>();

export class InputQueue {
  #chars = 0;
  #running = 0;
  readonly #waiting: Array<() => void> = [];
  #expires = 0;
  #renewal: ReturnType<typeof setInterval> | undefined;
  #sweep: ReturnType<typeof setTimeout> | undefined;

  /**
   * Call `handle` for `size` characters of input after every entry queued
   * ahead of it has been started. Returns null if there is no room for it.
   */
  admit<T>(size: number, handle: () => Promise<T>): Promise<T> | null {
    const charge = Math.min(size + INPUT_OVERHEAD_CHARS, MAX_INPUT_CHARGE_CHARS);
    const chars = this.#chars + charge;
    if (chars > INPUT_QUEUE_ALLOWANCE_CHARS) {
      let free = MAX_PENDING_INPUT_CHARS - chars;
      for (const queue of counted) if (queue !== this) free -= queue.#chars;
      if (chars * INPUT_QUEUE_HEADROOM > free) {
        this.#forgetExpired();
        return null;
      }
    }
    this.#chars = chars;
    return new Promise((resolve) => {
      this.#waiting.push(() =>
        resolve(
          handle().finally(() => {
            this.#chars -= charge;
            this.#running -= 1;
            this.#startWaiting();
          }),
        ),
      );
      this.#startWaiting();
    });
  }

  /** Extend the lease by hand: no timer fires while the input gate is closed. */
  renew(): void {
    this.#expires = Date.now() + INPUT_QUEUE_LEASE_MS;
    if (this.#renewal !== undefined) counted.add(this);
  }

  /** Take this queue out of the count; its object is going to be reset. */
  abandon(): void {
    counted.delete(this);
  }

  #startWaiting(): void {
    while (this.#waiting.length > 0 && this.#mayStart()) {
      this.#running += 1;
      this.#waiting.shift()!();
    }
    if (this.#chars > INPUT_QUEUE_ALLOWANCE_CHARS || this.#running > 1) {
      // A timer goes away together with the object that set it.
      this.#renewal ??= setInterval(() => this.renew(), INPUT_QUEUE_LEASE_MS / 3);
      this.renew();
    } else {
      clearInterval(this.#renewal);
      this.#renewal = undefined;
      counted.delete(this);
    }
  }

  #mayStart(): boolean {
    if (this.#running === 0) return true;
    let running = this.#running;
    for (const queue of counted) if (queue !== this) running += queue.#running;
    if (running < MAX_RUNNING_INPUTS) return true;
    this.#forgetExpired();
    return false;
  }

  /**
   * Drop the queues whose lease is over from the count. While workerd has
   * work ready it fires no timers but keeps reading sockets, so a renewal
   * that is late does not prove a reset; a timer set at this point runs
   * only after that renewal has.
   */
  #forgetExpired(): void {
    const now = Date.now();
    this.#sweep ??= setTimeout(() => {
      this.#sweep = undefined;
      for (const queue of counted) if (queue.#expires <= now) counted.delete(queue);
    }, 0);
  }
}
