/**
 * WebSocket adapter — replaces the legacy socket.io client.
 *
 * This is the transport half of AGENTS.md §8 Phase 10: every `broadcast()`
 * call becomes one JSON frame over a native WS.  `onMessage` delivers the
 * decoded `ServerMessage`s (frames that fail `parseServerMessage` are
 * dropped — matches the legacy behavior of ignoring unknown events).
 *
 * Reconnect policy (ported from `src/player.ls:46`):
 *   - delay between attempts: 500 ms
 *   - max attempts: 1800 (≈15 min of retrying, matches legacy socket.io config)
 *
 * Frames published while the socket is not in `OPEN` are queued and flushed
 * on the next `open`. Frames submitted while permanently closed are dropped
 * (matches `return unless SocialCalc.isConnected` in the legacy callback).
 * A frame longer than `MAX_WS_FRAME_CHARS` is neither sent nor queued; if it
 * was a sheet edit, `onStatus` gets `edit_too_large`.
 *
 * `hold()` drops the socket and keeps queueing without reconnecting, so the
 * session guard can stop frames from reaching a server that would discard
 * them; `reconnectNow()` ends the hold (or a give-up) with a fresh socket.
 *
 * A close with code 1013 means the server had no way to authorize a frame
 * and threw it away. If the socket had carried edits, the adapter reports
 * `edit_refused`. After that, and any time edits wait in the queue, it
 * connects with `edits=1`; the server turns such a handshake down for as
 * long as it cannot accept writes, which keeps the queue from being flushed
 * straight into another refusal.
 */
import { anonymousWhenFramed } from '@ethercalc/shared';
import {
  type ClientMessage,
  encodeMessage,
  MAX_WS_FRAME_CHARS,
  parseServerMessage,
  type ServerMessage,
} from '@ethercalc/shared/messages';

// ─── WebSocket surface we rely on ─────────────────────────────────────────

/** Minimal WS shape we depend on. Both `ws` in Node and browser WS satisfy this. */
export interface WsLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: 'open' | 'close' | 'error' | 'message',
    listener: (ev: { data?: string | undefined; code?: number | undefined; reason?: string | undefined }) => void,
  ): void;
  removeEventListener?: (
    type: 'open' | 'close' | 'error' | 'message',
    listener: (ev: { data?: string | undefined; code?: number | undefined; reason?: string | undefined }) => void,
  ) => void;
}

export type WsFactory = (url: string) => WsLike;

// ─── Public options / return shape ────────────────────────────────────────

export interface CreateWsAdapterOptions {
  /** Negotiate per-edit receipts on the initial log exchange. */
  receipts?: boolean;
  /**
   * Spreadsheet id in the page's spelling: the room's segment of the page
   * URL (`SocialCalc._room`), percent-escapes included.
   */
  room: string;
  /** Presence identifier (randomly generated per tab in the legacy client). */
  user: string;
  /** Optional HMAC auth token. */
  auth?: string | undefined;
  /** Full WS URL or HTTP(S) endpoint — we flip the scheme automatically. */
  url: string;
  /** Milliseconds between reconnect attempts. Legacy default: 500. */
  reconnectDelayMs?: number | undefined;
  /** Max reconnect attempts before we give up. Legacy default: 1800. */
  maxReconnectAttempts?: number | undefined;
  /**
   * Overridable socket constructor — lets tests inject a mock.  When omitted
   * we use `globalThis.WebSocket` (present in browsers + modern Node).
   */
  wsFactory?: WsFactory | undefined;
  /**
   * Overridable timer for reconnect backoff.  Defaults to `setTimeout` on the
   * global.  Tests pass a fake timer so we can assert timing without sleeping.
   */
  setTimeoutFn?: ((fn: () => void, ms: number) => number) | undefined;
  /** Matching `clearTimeout`. */
  clearTimeoutFn?: ((id: number) => void) | undefined;
  /** Hook fired on open/close/error/reconnect and when an edit is refused.  Tests observe this. */
  onStatus?: ((status: WsStatus) => void) | undefined;
}

export type WsStatus =
  | { type: 'open' }
  | { type: 'close'; code?: number | undefined; reason?: string | undefined }
  | { type: 'edit_refused' }
  | { type: 'error' }
  | { type: 'reconnecting'; attempt: number }
  | { type: 'reconnect_failed' }
  | { type: 'edit_too_large' };

export interface WsAdapter {
  /**
   * Public surface that `SocialCalc.Callbacks.broadcast` delegates to.
   * Signature intentionally mirrors the legacy one: `(type, data={})`.
   */
  broadcast(type: string, data?: Record<string, unknown>): void;
  /** Subscribe to decoded server messages. Returns an unsubscribe fn. */
  onMessage(cb: (msg: ServerMessage) => void): () => void;
  /** Stop reconnecting and close the socket for good. */
  close(): void;
  /** Drop the socket and queue every frame, without reconnecting, until `reconnectNow()`. */
  hold(): void;
  /** Replace the socket with a fresh connection now, ending any hold or give-up. */
  reconnectNow(): void;
  /** For diagnostics/tests. */
  readonly queueLength: number;
  /** Sheet edits and chat messages in the queue, not yet received by the server. */
  readonly queuedEditCount: number;
  readonly connected: boolean;
  readonly reconnectAttempts: number;
}

// ─── Implementation ───────────────────────────────────────────────────────

const WS_OPEN = 1;
const CLOSE_TRY_AGAIN_LATER = 1013;

/**
 * Whether a frame is one the page displays as applied the moment it is sent.
 * The text-wiki default is left out: `boot.ts` issues it on every page load
 * and the server drops it unread.
 */
function isEdit(type: string, data: Record<string, unknown>): boolean {
  return (
    type === 'chat' ||
    (type === 'execute' && data.cmdstr !== 'set sheet defaulttextvalueformat text-wiki')
  );
}

/**
 * Fallbacks for when the caller doesn't pass factories.
 *
 * Kept as getters so the module can be imported in Node test environments
 * that don't have `WebSocket` on the global — it's only required at call
 * time, after the test has injected its own factory.
 */
function defaultWsFactory(url: string): WsLike {
  // Chrome 124 and other older browsers reject relative WebSocket URLs;
  // resolve against the page first, then translate the HTTP(S) scheme.
  const browserHref = typeof globalThis.location === 'undefined' ? undefined : globalThis.location.href;
  const absoluteUrl =
    browserHref === undefined
      ? url
      : toWsUrl(new URL(anonymousWhenFramed(url, globalThis), browserHref).href);
  const ctor = globalThis.WebSocket;
  if (!ctor) {
    throw new Error('ws-adapter: no global WebSocket; pass wsFactory explicitly');
  }
  return new ctor(absoluteUrl);
}

function defaultSetTimeout(fn: () => void, ms: number): number {
  return globalThis.setTimeout(fn, ms) as unknown as number;
}

function defaultClearTimeout(id: number): void {
  globalThis.clearTimeout(id);
}

/**
 * Turn an `http(s)://…` URL into `ws(s)://…`. Anything else (including a
 * URL that's already ws/wss) is passed through untouched.
 */
export function toWsUrl(raw: string): string {
  if (raw.startsWith('http://')) return 'ws://' + raw.slice(7);
  if (raw.startsWith('https://')) return 'wss://' + raw.slice(8);
  return raw;
}

/**
 * The room as it goes into the socket URL. `room` is the page's own URL
 * segment, and the server decodes `/_ws/:room` exactly as it decoded that
 * segment for the page, so its percent-escapes are passed through as they
 * stand: escaping them again names another room (`%2561bc` is the room
 * literally called `%61bc`, not `abc`). Only characters a browser never
 * leaves bare in a path segment are escaped.
 */
export function roomSegment(room: string): string {
  return room.replace(/[^\w.~!$&'()*+,;=:@%|[\]^-]+/g, encodeURIComponent);
}

/**
 * The room's label inside frames: `encodeURI` of the decoded name. The
 * server binds that form to the socket (`encodeRoom`) and drops every frame
 * labelled otherwise, whatever spelling the page URL used.
 */
function wireRoomLabel(room: string): string {
  // The server decodes one run of escapes at a time, and whatever fails to
  // decode (the stray `%` of `/50%`, invalid UTF-8) stays as it was written.
  const name = room.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
  return encodeURI(name);
}

/**
 * Build `wss://<base>/_ws/:room?user=…&auth=…` from the options.
 * Exported so the main entry can display it for debugging.
 */
export function buildWsEndpoint(opts: {
  url: string;
  room: string;
  user: string;
  auth?: string | undefined;
}): string {
  const base = toWsUrl(opts.url.replace(/\/+$/, ''));
  const params = new URLSearchParams();
  params.set('user', opts.user);
  if (opts.auth !== undefined) params.set('auth', opts.auth);
  return `${base}/_ws/${roomSegment(opts.room)}?${params.toString()}`;
}

/**
 * Envelope that the adapter injects before shipping a frame.  Mirrors the
 * legacy `data.user`/`data.room`/`data.auth` fill-in at `src/player.ls:74`.
 */
function envelope(
  type: string,
  data: Record<string, unknown>,
  opts: Pick<CreateWsAdapterOptions, 'room' | 'user' | 'auth'>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  out.type = type;
  out.user = opts.user;
  if (out.room === undefined) out.room = opts.room;
  if (opts.auth !== undefined) out.auth = opts.auth;
  return out;
}

export function createWsAdapter(opts: CreateWsAdapterOptions): WsAdapter {
  const delay = opts.reconnectDelayMs ?? 500;
  const maxAttempts = opts.maxReconnectAttempts ?? 1800;
  const wsFactory = opts.wsFactory ?? defaultWsFactory;
  const setTimeoutFn = opts.setTimeoutFn ?? defaultSetTimeout;
  const clearTimeoutFn = opts.clearTimeoutFn ?? defaultClearTimeout;
  const endpoint = buildWsEndpoint(opts);
  // Frames carry the server's label for the room; the page keeps its own
  // spelling (`SocialCalc._room`), so the two are translated here.
  const wireRoom = wireRoomLabel(opts.room);
  const wireOpts = { room: wireRoom, user: opts.user, auth: opts.auth };

  const subscribers = new Set<(msg: ServerMessage) => void>();
  type Item = { frame: string; edit: boolean; receipt?: number; retried?: boolean };
  const queue: Item[] = [];
  let negotiated = false;
  let supportsReceipts = false;
  let editWindowStarted = 0;
  let editWindowCount = 0;
  let sequence = 0;
  let pending: Item | null = null;
  let receiptTimer: number | null = null;
  let drainTimer: number | null = null;
  let queuedEdits = 0;
  // Each of these covers the time since the most recent `open`.
  let sentEdit = false;
  let editRefused = false;
  let socket: WsLike | null = null;
  let closed = false;
  let held = false;
  let reconnectAttempts = 0;
  let pendingTimer: number | null = null;

  function notifyStatus(status: WsStatus): void {
    opts.onStatus?.(status);
  }

  function connect(): void {
    let s: WsLike;
    try {
      s = wsFactory(editRefused || queuedEdits > 0 ? `${endpoint}&edits=1` : endpoint);
    } catch {
      // Factory threw (network offline, test dummy) — schedule a retry just
      // like the socket.io client used to.
      scheduleReconnect();
      return;
    }
    socket = s;
    s.addEventListener('open', onOpen);
    // A socket released by `hold()`/`reconnectNow()` must not null out or
    // reconnect over its replacement when its own close event lands.
    s.addEventListener('close', (ev) => {
      if (socket === s) onClose(ev);
    });
    s.addEventListener('error', onError);
    s.addEventListener('message', ev => { if (socket === s) onMessageFrame(ev); });
  }

  function onOpen(): void {
    reconnectAttempts = 0;
    editRefused = false;
    sentEdit = queuedEdits > 0;
    notifyStatus({ type: 'open' });
    flushQueue();
  }

  function onClose(ev: { code?: number | undefined; reason?: string | undefined }): void {
    abandonReceipt();
    notifyStatus({ type: 'close', code: ev.code, reason: ev.reason });
    cancelDrain();
    if (!editRefused && sentEdit && (ev.code === CLOSE_TRY_AGAIN_LATER ||
        (ev.code === 1008 && ev.reason === 'Command exceeds sheet limits'))) {
      editRefused = true;
      notifyStatus({ type: 'edit_refused' });
    }
    socket = null;
    scheduleReconnect();
  }

  function onError(): void {
    notifyStatus({ type: 'error' });
    // `error` is normally followed by `close`; let `close` drive reconnect.
  }

  function onMessageFrame(ev: { data?: string | undefined }): void {
    if (typeof ev.data !== 'string') return;
    const parsed = parseServerMessage(ev.data);
    if (!parsed) return;
    if (parsed.type === 'log' && opts.receipts) {
      negotiated = supportsReceipts = parsed.receipts === true;
    }
    if (parsed.type === 'ignore' && negotiated && typeof parsed.checkpoint === 'string' && parsed.checkpoint.length === 36) {
      // Receipt frames must not wait behind an edit awaiting its own reply.
      socket!.send(encodeMessage({ type: 'ask.ecell', room: wireRoom, user: opts.user, received: parsed.checkpoint }));
      return;
    }
    if (parsed.type === 'ignore' && pending && parsed.receipt === pending.receipt) {
      const item = pending;
      clearTimeoutFn(receiptTimer!);
      receiptTimer = null;
      pending = null;
      if (parsed.outcome === 'busy' && !item.retried) {
        item.retried = true;
        queue.unshift(item);
        queuedEdits++;
        drainTimer = setTimeoutFn(() => { drainTimer = null; flushQueue(); }, 1_000);
        return;
      }
      if (parsed.outcome !== 'stored') notifyStatus({ type: 'edit_refused' });
      sentEdit = false;
      flushQueue();
      return;
    }
    // `recalc` is exempt: its room names a cross-sheet reference.
    if (parsed.type !== 'recalc' && 'room' in parsed && parsed.room === wireRoom) {
      parsed.room = opts.room;
    }
    for (const cb of subscribers) cb(parsed);
  }

  function scheduleReconnect(): void {
    if (closed || held) return;
    if (reconnectAttempts >= maxAttempts) {
      notifyStatus({ type: 'reconnect_failed' });
      return;
    }
    reconnectAttempts++;
    notifyStatus({ type: 'reconnecting', attempt: reconnectAttempts });
    pendingTimer = setTimeoutFn(() => {
      pendingTimer = null;
      connect();
    }, delay);
  }

  function abandonReceipt(): void {
    negotiated = false;
    if (!pending) return;
    clearTimeoutFn(receiptTimer!);
    receiptTimer = null;
    pending = null;
    editRefused = true;
    notifyStatus({ type: 'edit_refused' });
  }

  // A quick succession of acknowledgements must not turn a backlog into
  // an unpaced burst. Reserve most of the room window for other frames.
  function throttle(item: Item): boolean {
    if (!item.receipt) return false;
    const now = Date.now();
    if (!editWindowCount || now - editWindowStarted >= 10_100) {
      editWindowStarted = now;
      editWindowCount = 0;
    }
    if (editWindowCount < 100) return false;
    drainTimer = setTimeoutFn(() => {
      drainTimer = null;
      editWindowCount = 0;
      flushQueue();
    }, Math.min(10_100, 10_100 - (now - editWindowStarted)));
    return true;
  }

  function send(item: Item): void {
    socket!.send(item.frame);
    if (item.receipt) {
      editWindowCount++;
      pending = item;
      receiptTimer = setTimeoutFn(() => {
        abandonReceipt();
        socket!.close(4000, 'Edit confirmation timed out');
      }, 30_000);
    }
  }

  function cancelDrain(): void {
    if (drainTimer === null) return;
    clearTimeoutFn(drainTimer);
    drainTimer = null;
  }

  // Leave room in the socket's ten-second allowance for interactive work.
  // Never replay a frame whose commit is uncertain. Only an explicit
  // precommit busy receipt permits a single retry of the same item.
  function flushQueue(): void {
    if (pending || drainTimer !== null || socket?.readyState !== WS_OPEN) return;
    const batch = Math.min(queue.length, 100);
    let sent = 0;
    try {
      for (; sent < batch && !pending; sent++) {
        const item = queue[sent]!;
        if (throttle(item)) break;
        send(item);
        if (item.edit) queuedEdits--;
      }
    } finally {
      queue.splice(0, sent);
    }
    if (queue.length && !pending && drainTimer === null) {
      drainTimer = setTimeoutFn(() => {
        drainTimer = null;
        if (socket?.readyState === WS_OPEN) flushQueue();
      }, 10_100);
    }
  }

  function broadcast(type: string, data: Record<string, unknown> = {}): void {
    if (closed) return;
    const enveloped = envelope(type, data, wireOpts);
    if (opts.receipts && type === 'ask.log') enveloped.receipts = true;
    const edit = isEdit(type, data);
    const item: Item = { frame: '', edit };
    if (supportsReceipts && edit && type === 'execute' && !/^\s*submitform(?:\s|$)/.test(String(data.cmdstr))) {
      enveloped.receipt = item.receipt = ++sequence;
    }
    // Cast is safe — we accept arbitrary `type` strings at the broadcast
    // surface for parity (`ask.ecell` is emitted internally and isn't in the
    // `ClientMessage` union), but the JSON shape is a superset.
    const frame = encodeMessage(enveloped as unknown as ClientMessage);
    // Past this length the server answers with a 1009 close and throws away
    // whatever edits follow on the socket. Sheet content can decide how big a
    // frame is (an undo serialises computed values), and SocialCalc applies
    // the edit to the grid regardless, so a refused edit must be reported.
    if (frame.length > MAX_WS_FRAME_CHARS) {
      if (type === 'execute') notifyStatus({ type: 'edit_too_large' });
      return;
    }
    item.frame = frame;
    if (socket && socket.readyState === WS_OPEN && !queue.length && !pending && !throttle(item)) {
      send(item);
      sentEdit ||= edit;
    } else {
      queue.push(item);
      if (edit) queuedEdits += 1;
    }
  }

  function onMessage(cb: (msg: ServerMessage) => void): () => void {
    subscribers.add(cb);
    return () => {
      subscribers.delete(cb);
    };
  }

  function release(): void {
    abandonReceipt();
    cancelDrain();
    if (pendingTimer !== null) {
      clearTimeoutFn(pendingTimer);
      pendingTimer = null;
    }
    const s = socket;
    socket = null;
    if (!s) return;
    try {
      s.close();
    } catch {
      // Some mock sockets throw on double-close — ignore.
    }
  }

  function hold(): void {
    if (closed) return;
    held = true;
    release();
  }

  function reconnectNow(): void {
    if (closed) return;
    held = false;
    release();
    reconnectAttempts = 0;
    connect();
  }

  function close(): void {
    abandonReceipt();
    cancelDrain();
    closed = true;
    if (pendingTimer !== null) {
      clearTimeoutFn(pendingTimer);
      pendingTimer = null;
    }
    if (socket) {
      try {
        socket.close();
      } catch {
        // Some mock sockets throw on double-close — ignore.
      }
      socket = null;
    }
    subscribers.clear();
    queue.length = 0;
    queuedEdits = 0;
  }

  // Kick off the first connection synchronously so tests that await a
  // microtask can observe the socket creation.
  connect();

  const adapter: WsAdapter = {
    broadcast,
    onMessage,
    close,
    hold,
    reconnectNow,
    get queueLength() {
      return queue.length;
    },
    get queuedEditCount() {
      return queuedEdits + Number(pending !== null);
    },
    get connected() {
      return socket !== null && socket.readyState === WS_OPEN;
    },
    get reconnectAttempts() {
      return reconnectAttempts;
    },
  };
  return adapter;
}
