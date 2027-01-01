/* istanbul ignore file */
/**
 * Workers-only WebSocket upgrade helper. Isolated in its own file (with
 * `istanbul ignore file` at the top) because the hibernation-API path
 * requires `WebSocketPair`, `state.acceptWebSocket`, and a `Response`
 * that allows `status: 101` + `webSocket: client` — none of which exist
 * in the Node runtime where istanbul coverage runs. End-to-end coverage
 * for this code lives in the workers-pool integration tests
 * (`test/ws.test.ts`, `test/legacy-socketio.test.ts`, `test/room.test
 * .ts`).
 *
 * This is one of the narrow island of truly-untestable-in-Node glue per
 * Phase 7.1's `istanbul-ignore` budget (AGENTS.md §5.2).
 */

import { lifelineTag, PEER_TAG, SOCKET_ID_HEADER } from './ws-lifeline.ts';

/** Attachment payload stored on each accepted WebSocket. */
export interface WsAttachment {
  /** Hibernation-safe receive credit, independent of the rolling rate window. */
  readonly flow?: { readonly pending: number; readonly marker?: string; readonly tail: number };
  readonly user: string;
  readonly room: string;
  /** Pre-supplied hmac (or '0' for view-only) as provided at handshake. */
  readonly auth: string;
  /** Sandstorm SH-6: whether `modify` was granted at handshake. */
  readonly sandstormModify?: boolean;
  /**
   * True for sockets accepted via the legacy socket.io v0.9 path. Message
   * frames are colon-delimited socket.io packets (`5:::{…}`) rather than
   * raw JSON, and outbound replies must be re-wrapped with
   * `nativeToSocketIoEvent`. Heartbeats (`2::`) from the client count
   * against the DO's frame limits and are otherwise ignored.
   */
  readonly legacy?: boolean;
  /**
   * Id of the single RoomDO a legacy session-host socket forwards to. Set
   * by the first `execute` that clears the host's own session and token
   * checks; absent until then. The id rather than the name, because a room
   * name can outgrow the attachment size limit.
   */
  readonly legacyTarget?: string;
  /** Verified session uid minted by the Worker (X-EC-Uid), if any. */
  readonly uid?: string;
  /** Verified session expiry paired with `uid`, if any. */
  readonly sessionExp?: number;
  /** Opaque session token, forwarded only by the verified Worker upgrade. */
  readonly session?: string;
  /** Start of the current per-socket rate window (Unix milliseconds). */
  readonly rateWindowStartedAt?: number;
  /** Frames consumed in the current rate window. */
  readonly rateMessageCount?: number;
  /**
   * Set when the handshake carried no write capability. Such a socket is
   * charged to the view-only room rate window, never to the writers', and
   * is not counted towards the connection cap of a handshake that can write.
   */
  readonly viewOnly?: boolean;
  /** Set when the socket is closed for lost access; later frames are dropped. */
  readonly revoked?: boolean;
  /** The client whose live-room share pays for this socket and for what its frames wake. */
  readonly client?: string;
  /** Start of the current per-socket outbound byte/char rolling window (Unix ms). */
  readonly outWindowStartedAt?: number;
  /** UTF-8 bytes queued for this socket in the current outbound window. */
  readonly outWindowChars?: number;
  /** One cold-open snapshot per socket, independent of rolling traffic. */
  readonly initialSnapshotBytes?: number;
  /** Without checkpoints a finite amount of data may ever be outstanding. */
  readonly unconfirmedBytes?: number;
  /** True once the room has closed this socket; unlike `readyState`, it survives hibernation. */
  readonly closed?: boolean;
}

/** Tags of a client socket; its lifeline, if any, is looked up by `socketId`. */
function peerTags(socketId: string | null | undefined): string[] {
  return socketId ? [PEER_TAG, socketId] : [PEER_TAG];
}

/**
 * Upgrade a `Request` to a hibernatable WebSocket owned by the supplied
 * `DurableObjectState`. Returns the 101 response carrying the client
 * socket the outer handler should send back.
 */
export function upgradeWebSocket(
  state: DurableObjectState,
  request: Request,
  opts?: {
    readonly sandstormModify?: boolean;
    readonly uid?: string;
    readonly sessionExp?: number;
    readonly session?: string;
    readonly viewOnly?: boolean;
    readonly client?: string | undefined;
  },
): Response {
  const url = new URL(request.url);
  const user = url.searchParams.get('user') ?? '';
  const auth = url.searchParams.get('auth') ?? '';
  const room = url.searchParams.get('room') ?? '';
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  const attachment: WsAttachment = {
    user,
    room,
    auth,
    ...(opts?.sandstormModify !== undefined
      ? { sandstormModify: opts.sandstormModify }
      : {}),
    ...(opts?.uid !== undefined ? { uid: opts.uid } : {}),
    ...(opts?.sessionExp !== undefined ? { sessionExp: opts.sessionExp } : {}),
    ...(opts?.session !== undefined ? { session: opts.session } : {}),
    ...(opts?.viewOnly ? { viewOnly: true } : {}),
    ...(opts?.client !== undefined ? { client: opts.client } : {}),
  };
  // The attachment goes on before the accept. `serializeAttachment` throws
  // above 16 KiB, and the percent-encoded `room` of a valid name can be larger
  // than that. Were the socket accepted first, the throw would leave it in
  // `getWebSockets()` although its client end was never handed out in a 101:
  // it would occupy a connection slot and collect every broadcast unread.
  server.serializeAttachment(attachment);
  state.acceptWebSocket(server, peerTags(request.headers.get(SOCKET_ID_HEADER)));
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Accept a legacy socket.io v0.9 WebSocket onto the DO via the hibernation
 * API. Tags the socket `legacy` and marks the attachment so
 * `webSocketMessage` / send paths use socket.io framing. Emits the v0.9
 * connect ack (`1::`) immediately; subsequent heartbeats (`2::`) from the
 * client count against the DO's frame limits and are otherwise ignored.
 */
export function upgradeLegacySocketIo(
  state: DurableObjectState,
  opts?: {
    readonly sandstormModify?: boolean;
    readonly uid?: string;
    readonly sessionExp?: number;
    readonly session?: string;
    readonly viewOnly?: boolean;
    readonly client?: string | undefined;
    readonly socketId?: string | null;
  },
): Response {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  const attachment: WsAttachment = {
    user: '',
    room: '',
    auth: '',
    legacy: true,
    ...(opts?.sandstormModify !== undefined ? { sandstormModify: opts.sandstormModify } : {}),
    ...(opts?.uid !== undefined ? { uid: opts.uid } : {}),
    ...(opts?.sessionExp !== undefined ? { sessionExp: opts.sessionExp } : {}),
    ...(opts?.session !== undefined ? { session: opts.session } : {}),
    ...(opts?.viewOnly ? { viewOnly: true } : {}),
    ...(opts?.client !== undefined ? { client: opts.client } : {}),
  };
  // Same order as in `upgradeWebSocket`: attach first, accept second.
  server.serializeAttachment(attachment);
  state.acceptWebSocket(server, ['legacy', ...peerTags(opts?.socketId)]);
  // v0.9 clients wait for the connect packet before emitting. Safe to send
  // while still inside the upgrade request — the socket is accepted.
  try {
    server.send('1::');
  } catch {
    // Peer already gone; hibernation will surface the close.
  }
  return new Response(null, { status: 101, webSocket: client });
}

/** Accept the lifeline for the client socket named `socketId` (see `ws-lifeline.ts`). */
export function upgradeLifeline(state: DurableObjectState, socketId: string): Response {
  const pair = new WebSocketPair();
  state.acceptWebSocket(pair[1], [lifelineTag(socketId)]);
  return new Response(null, { status: 101, webSocket: pair[0] });
}
