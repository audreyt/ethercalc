// not Bend: asynchronous admission around Hono request streams and conversion.
// Charge before bodyLimit (which may buffer the entire stream). A small ZIP
// can expand to a full workbook, so compressed size is not a suitable weight.
import { AsyncLocalStorage } from 'node:async_hooks';

// The native workerd config has one main Worker for the process. Every Hono
// app in it shares this pool; Cloudflare isolates do not share a JS heap.
const converting = new AsyncLocalStorage<{cost:number}>();
const active = new Set<{ deref(): { cost: number } | undefined }>();

// An isolate can run three CSV appends, two workbook appends, or one
// replacement. Mixed traffic draws from the same six units. Never queue
// stale replacements after the client has gone away.
const costOf = { csv: 2, append: 3, replace: 6 } as const;
export async function withImportCapacity(
  next: () => Promise<void>,
  operation: keyof typeof costOf = "replace",
  signal?: AbortSignal,
): Promise<Response | void> {
  // Check cancellation only before admission. Started writes retain their slot until settled.
  if (signal?.aborted) return new Response(null, { status: 499 });
  const cost = costOf[operation];
  let available = 6;
  for (const ref of active) {
    const held = ref.deref();
    if (!held) {
      active.delete(ref);
      continue;
    }
    available -= held.cost;
    if (available < cost) {
      return new Response("Import capacity busy", { status: 503, headers: { "Retry-After": "5" } });
    }
  }
  // A cancelled workerd context may never unwind its finally block. Do not
  // retain the request or a permanent reservation in that case.
  const ticket = { cost };
  const ref = typeof WeakRef === "function" ? new WeakRef(ticket) : { deref: () => ticket };
  active.add(ref);
  try {
    await converting.run(ticket, next);
  } finally {
    if (ref.deref() === ticket) active.delete(ref);
  }
}


// The initial hold already pays for input buffering. Upgrade in place after
// authorization, before parsing. Never trust Content-Length for the bill or
// queue a partially read replacement. The outer hold survives every DO call.
export function reserveConversion(bytes: number): Response | undefined {
  const ticket = converting.getStore();
  if (!ticket || bytes <= 4 * 1024 * 1024) return;
  const cost = bytes > 12 * 1024 * 1024 ? 6 : 4;
  if (ticket.cost >= cost) return;
  let used = cost;
  for (const ref of active) {
    const other = ref.deref();
    if (other && other !== ticket) used += other.cost;
  }
  if (used > 6) return new Response('Import capacity busy', {
    status: 503, headers: { 'Retry-After': '5' },
  });
  ticket.cost = cost;
}
