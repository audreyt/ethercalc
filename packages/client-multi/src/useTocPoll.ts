/**
 * Poll `GET /_/:room/csv.json?toc=1` while a multi-sheet room is open so peer tab
 * add/rename/delete updates appear without a full reload.
 *
 * Chose polling over native WS: the multi-sheet shell does not own a socket
 * (each iframe runs its own single-sheet client). Polling the existing export
 * endpoint is minimal, stateless, and matches the legacy multi behavior.
 */

import { useEffect } from 'react';
import type { HackFoldr } from './Foldr.ts';

/** Default interval between TOC polls (ms). */
export const DEFAULT_TOC_POLL_MS = 3000;

/**
 * A poll together with the rest that follows it spans this multiple of the
 * poll's duration, so one tab cannot saturate the server even when `csv.json`
 * exports are expensive. The rest starts when the poll settles and is at most
 * `MAX_TOC_POLL_REST_MS` for a single hung request; the cap doubles each time
 * a poll runs into it. A prompt answer restores it, since after one the
 * server exports again only once the room is written (`HackFoldr.refreshToc`).
 */
export const TOC_POLL_REST_FACTOR = 20;
export const MAX_TOC_POLL_REST_MS = 60_000;

export type IntervalHandle = ReturnType<typeof setInterval> | number;

export interface TocPollOptions {
  readonly intervalMs?: number;
  /** Test seam — defaults to global `setInterval`. */
  readonly setIntervalFn?: (handler: () => void, timeout?: number) => IntervalHandle;
  readonly clearIntervalFn?: (id: IntervalHandle) => void;
  /** Monotonic clock in ms — defaults to `performance.now()`. */
  readonly nowFn?: () => number;
}

/**
 * Periodically calls `foldr.refreshToc()` and invokes `onChange` when the
 * server TOC differs from the in-memory copy. At most one poll is open at a
 * time, and slow polls are spaced out by `TOC_POLL_REST_FACTOR` using a
 * monotonic clock.
 */
export function useTocPoll(
  foldr: HackFoldr,
  onChange: () => void,
  options: TocPollOptions = {},
): void {
  const intervalMs = options.intervalMs ?? DEFAULT_TOC_POLL_MS;
  const setIntervalFn = options.setIntervalFn ?? setInterval;
  const clearIntervalFn = options.clearIntervalFn ?? clearInterval;
  const nowFn = options.nowFn;

  useEffect(() => {
    let cancelled = false;
    let polling = false;
    let nextAllowedAt = Number.NEGATIVE_INFINITY;
    let restCap = MAX_TOC_POLL_REST_MS;
    // When a gateway times out, the request is over but the server keeps
    // working on it: a poll that fails slowly is counted as running until the
    // room answers a ping promptly.
    let unanswered = false;
    let polledAt = 0;
    const now = nowFn ?? (() => performance.now());

    // `setInterval` does not wait for the poll it starts: skip ticks while one
    // is unanswered, and while resting after a slow one.
    const tick = async (): Promise<void> => {
      const startedAt = now();
      if (cancelled || polling || startedAt < nextAllowedAt) return;
      polling = true;
      let changed: boolean | null = null;
      let responded = true;
      try {
        if (unanswered) {
          responded = await foldr.ping();
        } else {
          polledAt = startedAt;
          changed = await foldr.refreshToc();
        }
      } finally {
        polling = false;
        const settledAt = Math.max(startedAt, now());
        unanswered = changed === null && !(responded && settledAt - startedAt <= intervalMs);
        if (!unanswered) {
          const rest = (settledAt - polledAt) * (TOC_POLL_REST_FACTOR - 1);
          nextAllowedAt = settledAt + Math.min(rest, restCap);
          if (rest > restCap) restCap *= 2;
          else if (changed !== null && rest <= MAX_TOC_POLL_REST_MS) restCap = MAX_TOC_POLL_REST_MS;
        }
      }
      if (changed && !cancelled) onChange();
    };

    const handle = setIntervalFn(() => void tick(), intervalMs);
    return () => {
      cancelled = true;
      clearIntervalFn(handle);
    };
  }, [foldr, onChange, intervalMs, setIntervalFn, clearIntervalFn, nowFn]);
}