/**
 * Socket.io v0.9 ↔ native WS adapter factory.
 *
 * The adapter is the top-level surface the worker wires into its router.
 * It is stateful only for the duration of a given socket.io session: a
 * per-sid heartbeat timer and a reference to the client's WebSocket so
 * we can push server messages back.
 *
 * The adapter is **stateless across the 8 reconnection events** in §7.23
 * (reconnect, connect_error, connect_timeout, reconnect_error,
 * connect_failed, plus offline events). Translation is direction-free:
 * what the client sends gets converted to a native ClientMessage and
 * handed to the worker; what the worker emits gets wrapped back into a
 * socket.io event frame. The worker's native WS layer owns reconnection
 * semantics — the adapter just routes the next frame however it arrives.
 *
 * Threading model:
 *   - One adapter per worker isolate (singleton).
 *   - One session (sid → WS + timer) tracked on the adapter.
 *   - The adapter doesn't own the native WS that the worker opens on
 *     behalf of the client; `getNativeWebSocket(sid)` returns it on demand.
 */
import {
  MAX_WS_FRAME_CHARS,
  type ClientMessage,
  type ServerMessage,
} from '@ethercalc/shared/messages';
import { decodeFrame, encodeFrame, PacketType } from './framing.ts';
import {
  buildHandshakeResponse,
  DEFAULT_TRANSPORTS,
  parseHandshakePath,
} from './handshake.ts';
import { generateSid, validateSid } from './sid.ts';
import { nativeToSocketIoEvent, socketIoEventToNative } from './translate.ts';

export const MAX_SOCKET_IO_SESSIONS = 1_024;
export const MAX_XHR_POLL_BYTES = MAX_WS_FRAME_CHARS;
export const MAX_XHR_POLL_FRAMES = 64;
export const MAX_XHR_POLL_QUEUE = 128;

/**
 * The minimal WebSocket surface the adapter touches. Matches the intersection
 * of the browser `WebSocket`, Cloudflare's `WebSocket`, and `ws`'s Node
 * WebSocket class. Keeps the adapter runtime-agnostic — wired to either
 * workerd's hibernatable WS or a Node test stub.
 */
export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(
    type: 'message' | 'close' | 'error',
    listener: (ev: { data?: unknown; code?: number; reason?: string }) => void,
  ): void;
}

export interface SocketIoShimOptions {
  /**
   * Called when a client frame translates to a native ClientMessage. The
   * worker is responsible for applying it to the room and (if needed)
   * broadcasting back via `getNativeWebSocket`.
   */
  onClientMessage: (msg: ClientMessage, sid: string) => void;

  /**
   * Called by the adapter when it needs to push a ServerMessage back out.
   * Returns the per-room native WS for `sid` — or `null` if the session
   * has torn down and the push should be dropped.
   */
  getNativeWebSocket: (sid: string) => WebSocketLike | null;

  /** Heartbeat timeout in seconds (server sends `2::` every hb/2). */
  hbTimeoutSec?: number;

  /** Close timeout in seconds — advertised in the handshake. */
  closeTimeoutSec?: number;

  /**
   * Timer scheduler. Defaults to `setInterval`+`clearInterval` from
   * globalThis. Tests substitute a controllable fake.
   */
  setTimer?: (cb: () => void, ms: number) => Timer;

  /** Paired clear for `setTimer`. */
  clearTimer?: (t: Timer) => void;

  /**
   * Whether an xhr-polling GET with an empty queue waits for the next push
   * (the default). Set it to `false` on Workers: the runtime cancels a
   * request that awaits nothing but a promise without running any JS, and
   * the resolver left in the session table then pins that dead request.
   */
  holdPolls?: boolean;

  /** Clock seam used for idle-session expiry tests. */
  now?: () => number;
}

/** Opaque timer handle — whatever `setTimer` returned. */
export type Timer = unknown;

export interface SocketIoShim {
  /** Handle the initial `/socket.io/1/` handshake HTTP GET. */
  handleHandshake(request: Request): Response;

  /**
   * Handle the `/socket.io/1/websocket/<sid>` upgrade. Returns an object
   * with `accept(ws)` — the worker calls it once it has accepted the WS
   * on its side. From then on, inbound frames are translated via
   * `onClientMessage` and outbound frames via `sendToClient` below.
   */
  handleWebSocketUpgrade(
    request: Request,
    sid: string,
  ): { accept: (ws: WebSocketLike) => void } | null;

  /** Handle an xhr-polling `GET` or `POST` request. */
  handleXhrPoll(request: Request, sid: string): Promise<Response>;

  /**
   * Push a native ServerMessage to the socket.io client identified by sid.
   * No-op if the session is gone.
   */
  sendToClient(sid: string, msg: ServerMessage): void;

  /** Terminate a session. Idempotent. */
  closeSession(sid: string, reason?: string): void;

  /** Drop an unused handshake breadcrumb after a hibernated WS upgrade. */
  releaseHandshake(sid: string): void;

  /** Count of live sessions — exposed for tests. */
  readonly sessionCount: number;
}

interface Session {
  /** Session identifier used when queue overflow must fail closed. */
  sid: string;
  /** The WebSocket we've accepted for this session, if any. */
  ws: WebSocketLike | null;
  /** Heartbeat timer handle. */
  hbTimer: Timer | null;
  /** Pending xhr-poll messages queued while no GET is outstanding. */
  pollQueue: string[];
  /** Resolver for the currently outstanding xhr-poll GET, if any. */
  pollResolver: ((body: string) => void) | null;
  /** Set to true once we've emitted the initial `1::` connect ack. */
  connected: boolean;
  /** Last request, frame, send, or heartbeat time. */
  lastSeenAt: number;
}

/**
 * Build the adapter. The returned shim is safe to treat as a singleton per
 * worker isolate — each session is tracked in a Map keyed by sid.
 */
export function createSocketIoShim(opts: SocketIoShimOptions): SocketIoShim {
  const hbTimeoutSec = opts.hbTimeoutSec ?? 60;
  const closeTimeoutSec = opts.closeTimeoutSec ?? 60;
  const setTimer =
    opts.setTimer ??
    ((cb, ms) => globalThis.setInterval(cb, ms) as unknown as Timer);
  const clearTimer =
    opts.clearTimer ??
    ((t) => globalThis.clearInterval(t as Parameters<typeof globalThis.clearInterval>[0]));
  const now = opts.now ?? Date.now;

  const sessions = new Map<string, Session>();

  /** Record liveness; keeps `sessions` ordered least-recently-seen first. */
  function touch(session: Session): void {
    session.lastSeenAt = now();
    sessions.delete(session.sid);
    sessions.set(session.sid, session);
  }

  function ensureSession(sid: string): Session {
    pruneExpiredSessions();
    let session = sessions.get(sid);
    if (!session) {
      // Any unauthenticated request can create a session, so a full table
      // must not lock newcomers out: recycle the least recently seen entry
      // (the head of the map) instead of refusing. The cap still holds.
      if (sessions.size >= MAX_SOCKET_IO_SESSIONS) {
        closeSession(sessions.keys().next().value!, 'session recycled');
      }
      session = {
        sid,
        ws: null,
        hbTimer: null,
        pollQueue: [],
        pollResolver: null,
        connected: false,
        lastSeenAt: now(),
      };
      sessions.set(sid, session);
    } else {
      touch(session);
    }
    return session;
  }

  function pruneExpiredSessions(): void {
    const cutoff = now() - closeTimeoutSec * 1000;
    for (const [sid, session] of sessions) {
      if (session.lastSeenAt <= cutoff) closeSession(sid, 'session expired');
    }
  }

  function startHeartbeat(sid: string, session: Session): void {
    // Precondition: session.hbTimer is always null when called — each of
    // our call sites (WS accept, first xhr-poll GET) runs exactly once
    // per session, and close/error handlers clear the timer before a
    // reconnect calls this again.
    // v0.9 heartbeats are sent at hb/2 so the *client* sees one well
    // before its own timeout fires.
    const intervalMs = (hbTimeoutSec * 1000) / 2;
    session.hbTimer = setTimer(() => {
      // Re-read via the map: the session may have been torn down between
      // ticks. Dropping the frame in that case is correct.
      const live = sessions.get(sid);
      if (!live) return;
      if (live.lastSeenAt <= now() - closeTimeoutSec * 1000) {
        closeSession(sid, 'session expired');
        return;
      }
      deliverFrame(live, encodeFrame({ type: PacketType.Heartbeat }));
    }, intervalMs);
  }

  function deliverFrame(session: Session, frame: string): void {
    if (session.ws) {
      session.ws.send(frame);
      return;
    }
    if (session.pollResolver) {
      const resolve = session.pollResolver;
      session.pollResolver = null;
      resolve(frame);
      return;
    }
    if (session.pollQueue.length >= MAX_XHR_POLL_QUEUE) {
      closeSession(session.sid, 'poll queue overflow');
      return;
    }
    session.pollQueue.push(frame);
  }

  function processInboundFrame(sid: string, raw: string): void {
    const session = sessions.get(sid);
    // A frame can still land after `closeSession` deleted the session (the
    // socket close is asynchronous). Without a live session there is no
    // liveness to record and no client to answer, so drop it.
    if (!session) return;
    touch(session);
    const packet = decodeFrame(raw);
    if (!packet) return;
    switch (packet.type) {
      case PacketType.Disconnect:
        closeSession(sid, 'client disconnected');
        return;
      case PacketType.Heartbeat:
        // Clients echo the heartbeat; nothing to do — the fact that we
        // received any frame already proves liveness.
        return;
      case PacketType.Event: {
        const msg = socketIoEventToNative(packet);
        if (msg) opts.onClientMessage(msg, sid);
        return;
      }
      // Connect/Json/Message/Ack/Error/Noop: ignored. We only care about
      // Event frames for the EtherCalc protocol.
      default:
        return;
    }
  }

  function closeSession(sid: string, reason = 'closed'): void {
    const session = sessions.get(sid);
    if (!session) return;
    if (session.hbTimer !== null) {
      clearTimer(session.hbTimer);
      session.hbTimer = null;
    }
    if (session.ws) {
      try {
        session.ws.close(1000, reason);
      } catch {
        // Close may throw if already closed; that's fine.
      }
      session.ws = null;
    }
    if (session.pollResolver) {
      const resolve = session.pollResolver;
      session.pollResolver = null;
      // Emit a disconnect frame so the polling client tears down.
      resolve(encodeFrame({ type: PacketType.Disconnect }));
    }
    sessions.delete(sid);
  }

  async function readBoundedBody(request: Request): Promise<string | null> {
    const declared = request.headers.get('content-length');
    if (
      declared !== null &&
      Number.isFinite(Number(declared)) &&
      Number(declared) > MAX_XHR_POLL_BYTES
    ) {
      return null;
    }
    if (!request.body) return '';
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let received = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      received += part.value.byteLength;
      if (received > MAX_XHR_POLL_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(decoder.decode(part.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  }

  return {
    handleHandshake(request: Request): Response {
      // Validate the path so we don't return a sid for nonsense URLs.
      const match = parseHandshakePath(new URL(request.url).pathname);
      if (match === null || match.transport !== undefined) {
        return new Response('Not Found', { status: 404 });
      }
      pruneExpiredSessions();
      let sid = generateSid();
      // Two clients must never share a session; retry on the (crypto-RNG
      // improbable) collision rather than aliasing an existing sid.
      /* istanbul ignore next -- @preserve: needs a randomUUID collision */
      while (sessions.has(sid)) sid = generateSid();
      ensureSession(sid);
      const body = buildHandshakeResponse({
        sid,
        hbTimeoutSec,
        closeTimeoutSec,
        transports: DEFAULT_TRANSPORTS,
      });
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    },

    handleWebSocketUpgrade(_request: Request, sid: string) {
      if (!validateSid(sid)) return null;

      const session = ensureSession(sid);
      // Per §7.23: fresh connect-ack on both first accept and reconnects.
      // Legacy clients rely on the `.on('connect')` handler re-firing so
      // we always emit a `1::` frame, whether or not we've seen this sid
      // before. The `connected` flag is kept as a breadcrumb in case a
      // future revision wants to differentiate.
      const onClose = (): void => {
        if (session.hbTimer !== null) {
          clearTimer(session.hbTimer);
          session.hbTimer = null;
        }
        session.ws = null;
      };

      return {
        accept(ws: WebSocketLike) {
          session.ws = ws;
          session.connected = true;
          ws.send(encodeFrame({ type: PacketType.Connect }));
          startHeartbeat(sid, session);
          ws.addEventListener?.('message', (ev) => {
            const data = ev.data;
            if (typeof data === 'string') processInboundFrame(sid, data);
          });
          ws.addEventListener?.('close', onClose);
          ws.addEventListener?.('error', onClose);
        },
      };
    },

    async handleXhrPoll(request: Request, sid: string): Promise<Response> {
      if (!validateSid(sid)) {
        return new Response('Bad Request', { status: 400 });
      }
      const session = ensureSession(sid);

      if (request.method === 'POST') {
        const body = await readBoundedBody(request);
        if (body === null) {
          return new Response('Payload Too Large', { status: 413 });
        }
        const frames = body.split('\ufffd').filter((frame) => frame.length > 0);
        if (frames.length > MAX_XHR_POLL_FRAMES) {
          return new Response('Too Many Frames', { status: 413 });
        }
        for (const frame of frames) processInboundFrame(sid, frame);
        return new Response('1', {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }

      // GET: drain the queue, or hold open until the next push.
      if (!session.connected) {
        session.connected = true;
        session.pollQueue.unshift(encodeFrame({ type: PacketType.Connect }));
        startHeartbeat(sid, session);
      }

      if (session.pollQueue.length > 0) {
        const body = session.pollQueue.shift()!;
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      if (opts.holdPolls === false) {
        // Fail with an HTTP error so v0.9 clients re-handshake; a `0::`
        // frame would stop them reconnecting. The session is kept, so a
        // retry on this sid is refused again rather than sent a new `1::`.
        return new Response('Long polling unavailable', { status: 503 });
      }
      if (session.pollResolver) {
        return new Response('Poll already pending', { status: 409 });
      }

      // Otherwise, park a resolver. The next deliverFrame() satisfies it.
      const body = await new Promise<string>((resolve) => {
        session.pollResolver = resolve;
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    },

    releaseHandshake(sid: string): void {
      const session = sessions.get(sid);
      if (
        session &&
        !session.connected &&
        session.ws === null &&
        session.pollResolver === null
      ) {
        sessions.delete(sid);
      }
    },
    sendToClient(sid: string, msg: ServerMessage): void {
      pruneExpiredSessions();
      const session = sessions.get(sid);
      if (!session) return;
      // Route via the native WS if available; otherwise our own queue/ws.
      const native = opts.getNativeWebSocket(sid);
      // `native` is informational only — we don't *use* the native WS to
      // reach the socket.io client (they're separate sockets); the worker
      // calls sendToClient for the legacy side. We still read it so
      // downstream consumers get the freshness guarantee.
      void native;
      const frame = nativeToSocketIoEvent(msg);
      deliverFrame(session, frame);
    },

    closeSession,

    get sessionCount(): number {
      return sessions.size;
    },
  };
}
