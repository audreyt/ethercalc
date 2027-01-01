/**
 * Gives RoomDO a way to end a client connection it no longer counts.
 *
 * A standalone workerd keeps the file descriptor of an upgraded connection
 * until both directions are finished. RoomDO can call `close()` on its end,
 * but that does not always finish it: once the runtime has rejected a frame
 * the call has no effect, and a peer that is not reading never lets the
 * Close frame be written. The one thing that ends the connection whatever
 * its state is the `AbortSignal` passed to the Worker's upgrade fetch, and
 * that signal can only be fired from the request that made the fetch.
 *
 * That request therefore outlives the upgrade and waits on a second socket
 * to the same room which carries no data: the lifeline. RoomDO accepts its
 * end through the hibernation API, so the room can still go to sleep, and
 * closes it at the moment the client's socket drops out of the connection
 * cap. If the object is reset, both sockets go at once. Client frames are
 * never routed through here, which leaves the runtime's back-pressure on
 * them as it was.
 *
 * Cloudflare has no per-process descriptor table to run out of and cuts
 * `waitUntil` short, so when `ETHERCALC_SELF_HOSTED` is not bound the
 * upgrade is forwarded exactly as before.
 */

/** Carries the id of the client socket on both upgrades; only the Worker sets it. */
export const SOCKET_ID_HEADER = 'X-EC-Socket';

/** Hibernation tag every client socket has and no lifeline has. */
export const PEER_TAG = 'peer';

/** Hibernation tag under which the lifeline of `socketId` is filed. */
export function lifelineTag(socketId: string): string {
  return `lifeline:${socketId}`;
}

/** Longest time an ended socket is given to flush what was queued for it. */
export const DROP_CONNECTION = 1008;
export const LINGER_MS = 10_000;
export const LINGER_STEP_MS = 100;
/**
 * Lingering connections are outside every cap. To keep their number bounded
 * one is cut ahead of time as soon as this many later ones, from whichever
 * room, have ended too.
 */
export const MAX_LINGERING = 32;

/** Running count of client sockets that have ended in this process. */
let endedSockets = 0;

export interface UpgradeContext {
  readonly env: { readonly ETHERCALC_SELF_HOSTED?: string };
  readonly executionCtx: { waitUntil(promise: Promise<unknown>): void };
}

/** Forward a WebSocket upgrade to `stub`; resolves to what the room answered. */
export async function forwardUpgrade(
  c: UpgradeContext,
  stub: DurableObjectStub,
  request: Request,
): Promise<Response> {
  if (!c.env.ETHERCALC_SELF_HOSTED) return stub.fetch(request);
  request.headers.set(SOCKET_ID_HEADER, crypto.randomUUID());
  // Open the lifeline before the client socket, so that no client socket is
  // ever without one. If nobody accepts it, it goes away with this request.
  const line = await stub.fetch('https://do.local/_do/ws-lifeline', {
    headers: request.headers,
  });
  if (!line.webSocket) return line;
  const connection = new AbortController();
  const response = await stub.fetch(request, { signal: connection.signal });
  if (response.webSocket) {
    c.executionCtx.waitUntil(holdLifeline(line.webSocket, response.webSocket, connection));
  }
  return response;
}

async function holdLifeline(
  lifeline: WebSocket,
  socket: WebSocket,
  connection: AbortController,
): Promise<void> {
  await sleep(0);
  if (wasSent(socket)) {
    const immediate = await new Promise<boolean>((resolve) => {
      lifeline.addEventListener('close', event => resolve(event.code === DROP_CONNECTION));
      lifeline.addEventListener('error', () => resolve(true));
      lifeline.accept();
    });
    if (immediate) { connection.abort(); return; }
    const position = ++endedSockets;
    for (
      let waited = 0;
      waited < LINGER_MS && endedSockets - position < MAX_LINGERING;
      waited += LINGER_STEP_MS
    ) {
      await sleep(LINGER_STEP_MS);
    }
  }
  // A no-op when the closing handshake has already completed.
  connection.abort();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Has the 101 that carries `socket` been sent? Once the route returns, the
 * runtime either sends it or turns the handshake down (wrong method or
 * version, missing key). A socket that was turned down is still this
 * request's, and would hold a slot in the room for as long as the request
 * kept waiting.
 */
function wasSent(socket: WebSocket): boolean {
  try {
    socket.accept();
    return false;
  } catch {
    // A socket handed out in a response cannot be accepted any more.
    return true;
  }
}
