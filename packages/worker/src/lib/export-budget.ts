/**
 * One budget, shared by the whole isolate, for export data that has been
 * rendered but not yet answered with.
 *
 * Every export limit elsewhere applies to a single request, and a single
 * request may hold tens of megabytes on behalf of a GET a few dozen bytes
 * long. That data sits across awaits: a rendered body until the Worker reads
 * it, an HTML document until the sanitizer is through, the sheets of a
 * workbook until the last sheet has come back. During each of those waits
 * further exports begin, a handler keeps going after its client has gone
 * away, and in a standalone deployment the Worker and all RoomDOs allocate
 * from the same heap.
 *
 * The size of a body is first known inside RoomDO, before any copy of it is
 * made. So a route opens a hold and passes its name in `EXPORT_HOLD_HEADER`,
 * and RoomDO charges the body it rendered against that hold. On Cloudflare a
 * RoomDO runs in a different isolate, has never heard of the hold, and
 * therefore charges nothing.
 */
import type { Context } from 'hono';

import type { EtherCalcHonoEnv } from '../env.ts';
import { clientIpFromHeaders, rateLimitKey } from './rate-limit.ts';

export const EXPORT_HOLD_HEADER = 'X-EC-Export-Hold';

/**
 * Share of a single client address, in characters: room for one HTML export
 * at its cap (64 Mi) next to that client's everyday exports. On the heap a
 * character takes two to three bytes.
 */
export const MAX_EXPORT_CHARS_PER_CLIENT = 160 * 1024 * 1024;

/** Total in flight: a full client share plus 64 Mi no single client can use. */
export const MAX_EXPORT_CHARS_IN_FLIGHT = 224 * 1024 * 1024;

/**
 * What a request is charged just for being in flight, roughly its own cost
 * in characters, so that a pile-up of small exports is bounded too.
 */
export const EXPORT_REQUEST_CHARS = 128 * 1024;

interface Hold {
  readonly id: string;
  readonly client: string;
  chars: number;
}

/**
 * Held weakly instead of on a timer. An export must count for exactly as
 * long as its data is alive, however slow a loaded isolate makes it, and an
 * export the runtime abandons without reaching its `finally` drops out when
 * the collector gets to it.
 */
const holds = new Map<string, Pick<WeakRef<Hold>, 'deref'>>();

export function exportBusyResponse(): Response {
  return new Response('Server is busy with other exports', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' },
  });
}

/**
 * A newcomer has to leave free as much as it takes itself; otherwise big
 * exports would fill the budget completely and shut small ones out. With
 * nothing else in flight anything fits, because the budget limits what is
 * held at the same time and not the size of one export.
 */
function fits(others: number, own: number, limit: number): boolean {
  return others === 0 || others + 2 * own <= limit;
}

/**
 * Add `chars` to what the hold `id` is charged. Returns false, leaving the
 * hold as it was, when there is no room; the caller then lets go of the data
 * and answers with {@link exportBusyResponse}.
 */
export function chargeExport(id: string | null, chars: number): boolean {
  const own = holds.get(id ?? '')?.deref();
  if (own === undefined) return true;
  let others = 0;
  let sameClient = 0;
  for (const [key, ref] of holds) {
    const hold = ref.deref();
    if (hold === undefined) {
      holds.delete(key);
    } else if (hold !== own) {
      others += hold.chars;
      if (hold.client === own.client) sameClient += hold.chars;
    }
  }
  const total = own.chars + chars;
  if (
    !fits(others, total, MAX_EXPORT_CHARS_IN_FLIGHT) ||
    !fits(sameClient, total, MAX_EXPORT_CHARS_PER_CLIENT)
  ) {
    return false;
  }
  own.chars = total;
  return true;
}

/** Give an export its own hold for as long as `run` takes to settle. */
export function withExportHold<T>(
  c: Context<EtherCalcHonoEnv>,
  run: (id: string) => Promise<T>,
): Promise<T | Response> {
  const hold: Hold = {
    id: crypto.randomUUID(),
    client: rateLimitKey(clientIpFromHeaders(c.req.raw.headers, c.env ?? {})),
    chars: 0,
  };
  // `WeakRef` only exists in workerd from compatibility date 2025-05-05 on,
  // and the workers-pool tests run at an older one (`vitest.config.ts`).
  holds.set(hold.id, typeof WeakRef === 'function' ? new WeakRef(hold) : { deref: () => hold });
  const admitted = chargeExport(hold.id, EXPORT_REQUEST_CHARS);
  // This `finally` callback is what keeps `hold` strongly reachable meanwhile.
  const done = (admitted ? run(hold.id) : Promise.resolve(exportBusyResponse())).finally(() =>
    holds.delete(hold.id),
  );
  try {
    // When the connection is reset the handler is cancelled and `finally`
    // never runs, and an idle isolate can take long to collect what is left.
    // Keep the export going to its end instead.
    c.executionCtx.waitUntil(done.catch(() => undefined));
  } catch {
    // Called as `app.fetch(request, env)` in unit tests: no execution context.
  }
  return done;
}
