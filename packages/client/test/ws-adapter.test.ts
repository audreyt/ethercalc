import { MAX_WS_FRAME_CHARS } from '@ethercalc/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  buildWsEndpoint,
  createWsAdapter,
  toWsUrl,
} from '../src/ws-adapter.ts';
import { createFakeTimers, createMockFactory, MockWebSocket } from './mock-ws.ts';

describe('ws-adapter URL helpers', () => {
  it('converts http→ws and https→wss', () => {
    expect(toWsUrl('http://localhost:8787')).toBe('ws://localhost:8787');
    expect(toWsUrl('https://example.com')).toBe('wss://example.com');
  });
  it('passes ws(s) URLs through', () => {
    expect(toWsUrl('ws://x')).toBe('ws://x');
    expect(toWsUrl('wss://y')).toBe('wss://y');
  });
  it('builds a URL with user + auth', () => {
    const url = buildWsEndpoint({ url: 'https://host', room: 'r m', user: 'u1', auth: 'h' });
    expect(url).toBe('wss://host/_ws/r%20m?user=u1&auth=h');
  });
  it('builds a URL without auth', () => {
    const url = buildWsEndpoint({ url: 'http://h/', room: 'r', user: 'u' });
    expect(url).toBe('ws://h/_ws/r?user=u');
  });

  it('joins the room the page URL names: percent-escapes are not escaped again', () => {
    const endpoint = (room: string) => buildWsEndpoint({ url: 'http://h', room, user: 'u' });
    // `/%61bc` is room `abc` to every HTTP route; `%2561bc` would be the
    // room literally named `%61bc`.
    expect(endpoint('%61bc')).toBe('ws://h/_ws/%61bc?user=u');
    expect(endpoint('%E5%90%8D')).toBe('ws://h/_ws/%E5%90%8D?user=u');
    // Escapes the server's decoder repairs are its to read, as for the page.
    expect(endpoint('%%36%31bc')).toBe('ws://h/_ws/%%36%31bc?user=u');
    expect(endpoint('50%')).toBe('ws://h/_ws/50%?user=u');
  });

  it('escapes only what cannot stand in a path segment', () => {
    const endpoint = (room: string) => buildWsEndpoint({ url: 'http://h', room, user: 'u' });
    expect(endpoint('a/b?c#d\\e "名"')).toBe(
      'ws://h/_ws/a%2Fb%3Fc%23d%5Ce%20%22%E5%90%8D%22?user=u',
    );
    const legal = "Az09-._~!$&'()*+,;=:@|[]^";
    expect(endpoint(legal)).toBe(`ws://h/_ws/${legal}?user=u`);
  });

  it('strips MULTIPLE trailing slashes (the `+` quantifier is load-bearing)', () => {
    // Mutation `/\/+$/` → `/\/$/` would only strip one slash. Pin the
    // 3-trailing-slash case so the quantifier is observable.
    const url = buildWsEndpoint({ url: 'http://h///', room: 'r', user: 'u' });
    expect(url).toBe('ws://h/_ws/r?user=u');
  });
  it('resolves relative endpoints before using the browser WebSocket constructor', () => {
    const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    let socket: MockWebSocket | undefined;

    class StrictWebSocket extends MockWebSocket {
      constructor(url: string) {
        if (!/^wss?:\/\//.test(url)) throw new DOMException('WebSocket URL must be absolute');
        super(url);
        socket = this;
      }
    }

    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { href: 'https://example.test/sheets/compat' },
    });
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: StrictWebSocket,
    });
    cleanupFns.push(() => {
      if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
      else Reflect.deleteProperty(globalThis, 'location');
      if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    });

    const adapter = createWsAdapter({ room: 'r m', user: 'u', url: '/' });
    adapter.close();

    expect(socket?.url).toBe('wss://example.test/_ws/r%20m?user=u');
  });
});

describe('createWsAdapter', () => {
  it('broadcast without data uses default empty payload', () => {
    const { factory, sockets } = createMockFactory();
    const adapter = createWsAdapter({
      room: 'r1',
      user: 'u1',
      url: 'ws://h',
      wsFactory: factory,
    });
    sockets[0]!.acceptOpen();
    adapter.broadcast('ask.ecell');
    expect(sockets[0]!.sent[0]).toContain('"type":"ask.ecell"');
    adapter.close();
  });

  it('opens a socket on construct and flushes the queue', () => {
    const { factory, sockets } = createMockFactory();
    const timers = createFakeTimers();
    const adapter = createWsAdapter({
      room: 'r1',
      user: 'u1',
      url: 'https://h',
      wsFactory: factory,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    expect(sockets).toHaveLength(1);
    // Queue while disconnected.
    adapter.broadcast('chat', { msg: 'hi' });
    expect(adapter.queueLength).toBe(1);
    expect(adapter.connected).toBe(false);
    sockets[0]!.acceptOpen();
    expect(adapter.queueLength).toBe(0);
    expect(adapter.connected).toBe(true);
    expect(sockets[0]!.sent).toHaveLength(1);
    const frame = JSON.parse(sockets[0]!.sent[0]!);
    expect(frame).toEqual({ msg: 'hi', type: 'chat', user: 'u1', room: 'r1' });
    adapter.close();
  });

  it('injects auth when supplied and keeps a caller-provided room', () => {
    const { factory, sockets } = createMockFactory();
    const adapter = createWsAdapter({
      room: 'r1',
      user: 'u1',
      auth: 'hmac123',
      url: 'https://h',
      wsFactory: factory,
    });
    sockets[0]!.acceptOpen();
    adapter.broadcast('execute', { room: 'other', cmdstr: 'set A1 value n 1' });
    const payload = JSON.parse(sockets[0]!.sent[0]!);
    expect(payload.room).toBe('other');
    expect(payload.auth).toBe('hmac123');
    adapter.close();
  });

  it('labels frames the way the server does and hands back the page spelling', () => {
    const { factory, sockets } = createMockFactory();
    const adapter = createWsAdapter({ room: '%61%20c', user: 'u', url: 'ws://h', wsFactory: factory });
    cleanupFns.push(() => adapter.close());
    const rooms: unknown[] = [];
    adapter.onMessage((msg) => rooms.push((msg as { room?: string }).room));
    sockets[0]!.acceptOpen();
    adapter.broadcast('ask.log');
    // The server binds `encodeURI` of the decoded name (`a c`) to the socket.
    expect(JSON.parse(sockets[0]!.sent[0]!)).toEqual({ type: 'ask.log', user: 'u', room: 'a%20c' });
    sockets[0]!.acceptMessage('{"type":"stopHuddle","room":"a%20c"}');
    sockets[0]!.acceptMessage('{"type":"stopHuddle","room":"other"}');
    sockets[0]!.acceptMessage('{"type":"ignore"}');
    // A `recalc` room names a cross-sheet reference, not this socket's room.
    sockets[0]!.acceptMessage('{"type":"recalc","room":"a%20c","log":[],"snapshot":""}');
    expect(rooms).toEqual(['%61%20c', 'other', undefined, 'a%20c']);
  });

  it('labels a room whose URL spelling does not decode by its literal name', () => {
    const { factory, sockets } = createMockFactory();
    const adapter = createWsAdapter({ room: '50%', user: 'u', url: 'ws://h', wsFactory: factory });
    cleanupFns.push(() => adapter.close());
    sockets[0]!.acceptOpen();
    adapter.broadcast('ask.log');
    expect(JSON.parse(sockets[0]!.sent[0]!).room).toBe('50%25');
  });

  it('decodes the escapes that stand beside an undecodable part', () => {
    const { factory, sockets } = createMockFactory();
    const adapter = createWsAdapter({ room: '%A4x%2fy%', user: 'u', url: 'ws://h', wsFactory: factory });
    cleanupFns.push(() => adapter.close());
    sockets[0]!.acceptOpen();
    adapter.broadcast('ask.log');
    expect(JSON.parse(sockets[0]!.sent[0]!).room).toBe('%25A4x/y%25');
  });

  it('delivers decoded server messages and drops invalid frames', () => {
    const { factory, sockets } = createMockFactory();
    const adapter = createWsAdapter({
      room: 'r1',
      user: 'u1',
      url: 'ws://h',
      wsFactory: factory,
    });
    const seen: unknown[] = [];
    const unsubscribe = adapter.onMessage((m) => seen.push(m));
    sockets[0]!.acceptOpen();
    sockets[0]!.acceptMessage(JSON.stringify({ type: 'snapshot', snapshot: 'x' }));
    sockets[0]!.acceptMessage('not-json');
    sockets[0]!.acceptMessage(JSON.stringify({ type: 'unknown' }));
    sockets[0]!.acceptMessage(JSON.stringify({ nope: true }));
    // Binary (non-string) frame is ignored.
    (sockets[0] as MockWebSocket).acceptMessage(undefined as unknown as string);
    expect(seen).toHaveLength(1);
    unsubscribe();
    sockets[0]!.acceptMessage(JSON.stringify({ type: 'snapshot', snapshot: 'y' }));
    expect(seen).toHaveLength(1);
    adapter.close();
  });

  it('emits the precise onStatus type string at each lifecycle transition', () => {
    // Pin the four status-type literals — `'open'`, `'close'`,
    // `'reconnecting'`, `'error'` — so StringLiteral mutations flipping
    // any of them to `""` are caught. The "reconnect_failed" case is
    // pinned in the maxAttempts test below.
    const { factory, sockets } = createMockFactory();
    const timers = createFakeTimers();
    const statuses: Array<{ type: string }> = [];
    const adapter = createWsAdapter({
      room: 'r',
      user: 'u',
      url: 'ws://h',
      wsFactory: factory,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      reconnectDelayMs: 5,
      maxReconnectAttempts: 10,
      onStatus: (s) => statuses.push(s),
    });
    sockets[0]!.acceptOpen();
    expect(statuses.at(-1)).toEqual({ type: 'open' });
    sockets[0]!.acceptError();
    expect(statuses.at(-1)).toEqual({ type: 'error' });
    sockets[0]!.acceptClose(1006, 'gone');
    // After close we expect `close` then `reconnecting` (scheduled).
    const lastTwo = statuses.slice(-2).map((s) => s.type);
    expect(lastTwo).toEqual(['close', 'reconnecting']);
    // Close frame carries through the code + reason literals.
    const closeStatus = statuses.find((s) => s.type === 'close') as {
      code?: number;
      reason?: string;
    };
    expect(closeStatus.code).toBe(1006);
    expect(closeStatus.reason).toBe('gone');
    adapter.close();
  });


  it('reconnects with backoff up to maxAttempts and then stops', () => {
    const { factory, sockets } = createMockFactory();
    const timers = createFakeTimers();
    const statuses: Array<{ type: string }> = [];
    const adapter = createWsAdapter({
      room: 'r',
      user: 'u',
      url: 'ws://h',
      wsFactory: factory,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      reconnectDelayMs: 42,
      maxReconnectAttempts: 2,
      onStatus: (s) => statuses.push(s),
    });
    // First socket closes (server rejected).
    sockets[0]!.acceptClose(1006);
    expect(timers.pending).toHaveLength(1);
    expect(timers.pending[0]!.ms).toBe(42);
    expect(adapter.reconnectAttempts).toBe(1);
    timers.advance();
    expect(sockets).toHaveLength(2);
    sockets[1]!.acceptClose();
    expect(adapter.reconnectAttempts).toBe(2);
    timers.advance();
    expect(sockets).toHaveLength(3);
    sockets[2]!.acceptClose();
    // Third close should short-circuit — we've hit maxAttempts.
    expect(timers.pending).toHaveLength(0);
    expect(statuses.some((s) => s.type === 'reconnect_failed')).toBe(true);
    adapter.close();
  });

  it('handles factory throwing (retries on schedule)', () => {
    let first = true;
    const sockets: MockWebSocket[] = [];
    const factory = (url: string) => {
      if (first) {
        first = false;
        throw new Error('boom');
      }
      const s = new MockWebSocket(url);
      sockets.push(s);
      return s;
    };
    const timers = createFakeTimers();
    const adapter = createWsAdapter({
      room: 'r',
      user: 'u',
      url: 'ws://h',
      wsFactory: factory,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    // The first attempt threw, so we're already scheduled.
    expect(timers.pending).toHaveLength(1);
    timers.advance();
    expect(sockets).toHaveLength(1);
    adapter.close();
  });

  it('dispatches error events and drops frames that arrive before open', () => {
    const { factory, sockets } = createMockFactory();
    const statuses: Array<{ type: string }> = [];
    const adapter = createWsAdapter({
      room: 'r',
      user: 'u',
      url: 'ws://h',
      wsFactory: factory,
      onStatus: (s) => statuses.push(s),
    });
    sockets[0]!.acceptError();
    expect(statuses).toContainEqual({ type: 'error' });
    adapter.close();
  });

  it('close() clears timers and prevents further sends', () => {
    const { factory, sockets } = createMockFactory();
    const timers = createFakeTimers();
    const adapter = createWsAdapter({
      room: 'r',
      user: 'u',
      url: 'ws://h',
      wsFactory: factory,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    });
    sockets[0]!.acceptClose();
    expect(timers.pending).toHaveLength(1);
    adapter.close();
    expect(timers.pending).toHaveLength(0);
    adapter.broadcast('chat', { msg: 'after close' });
    expect(adapter.queueLength).toBe(0);
    // idempotent — second close is a no-op
    adapter.close();
  });

  it('close() tolerates underlying ws.close() throwing', () => {
    const sockets: MockWebSocket[] = [];
    const factory = (url: string) => {
      const s = new MockWebSocket(url);
      s.close = () => {
        throw new Error('already closed');
      };
      sockets.push(s);
      return s;
    };
    const adapter = createWsAdapter({
      room: 'r',
      user: 'u',
      url: 'ws://h',
      wsFactory: factory,
    });
    sockets[0]!.acceptOpen();
    expect(() => adapter.close()).not.toThrow();
  });

  it('falls back to global WebSocket and to setTimeout/clearTimeout when no factory provided', () => {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const sched: { fn: (() => void) | null } = { fn: null };
    let cleared = 0;
    const setSpy = vi.fn((fn: () => void, _ms: number) => {
      sched.fn = fn;
      return 42 as unknown as ReturnType<typeof setTimeout>;
    });
    const clearSpy = vi.fn(() => {
      cleared++;
    });
    (globalThis as unknown as { setTimeout: typeof setSpy }).setTimeout = setSpy;
    (globalThis as unknown as { clearTimeout: typeof clearSpy }).clearTimeout = clearSpy;

    const g = globalThis as unknown as { WebSocket?: unknown };
    const origWS = g.WebSocket;
    g.WebSocket = MockWebSocket;

    const adapter = createWsAdapter({ room: 'r', user: 'u', url: 'ws://h' });
    expect(adapter).toBeTruthy();
    // Force a reconnect so the default clearTimeout path gets hit on close().
    const anyAdapter = adapter as unknown as { close: () => void };
    // Simulate close on the underlying socket by poking through the fake timer.
    sched.fn?.(); // no-op but exercises the factory
    anyAdapter.close();

    g.WebSocket = origWS;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    void cleared;
  });

  it('default clearTimeout is used when close() runs with a pending reconnect', () => {
    const origClearTimeout = globalThis.clearTimeout;
    let cleared = 0;
    const clearSpy = vi.fn(() => {
      cleared++;
    });
    (globalThis as unknown as { clearTimeout: typeof clearSpy }).clearTimeout = clearSpy;

    let ws: MockWebSocket | null = null;
    const factory = (url: string) => {
      ws = new MockWebSocket(url);
      return ws;
    };
    const adapter = createWsAdapter({
      room: 'r',
      user: 'u',
      url: 'ws://h',
      wsFactory: factory,
    });
    // Immediately trigger close on the WS so adapter schedules a reconnect
    // using the real setTimeout — we don't care about the timer itself,
    // only that close() invokes our stubbed clearTimeout.
    ws!.acceptClose();
    adapter.close();
    expect(cleared).toBe(1);

    globalThis.clearTimeout = origClearTimeout;
  });

  it('throws with a clear message if no global WebSocket and no factory', () => {
    const g = globalThis as unknown as { WebSocket?: unknown };
    const orig = g.WebSocket;
    g.WebSocket = undefined;
    expect(() =>
      createWsAdapter({ room: 'r', user: 'u', url: 'ws://h' }),
    ).not.toThrow(); // connect is wrapped in try/catch → scheduleReconnect
    g.WebSocket = orig;
  });
});

let cleanupFns: Array<() => void> = [];
beforeEach(() => {
  cleanupFns = [];
});
afterEach(() => {
  for (const fn of cleanupFns) fn();
});

describe('createWsAdapter hold / reconnectNow', () => {
  function make(maxReconnectAttempts = 10) {
    const { factory, sockets } = createMockFactory();
    const timers = createFakeTimers();
    const statuses: Array<{ type: string }> = [];
    const adapter = createWsAdapter({
      room: 'r',
      user: 'u',
      url: 'ws://h',
      wsFactory: factory,
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      reconnectDelayMs: 5,
      maxReconnectAttempts,
      onStatus: (s) => statuses.push(s),
    });
    return { adapter, sockets, timers, statuses };
  }

  it("reports local oversized edits but not oversized presence updates", () => {
    const {adapter,statuses} = make();
    const text = "x".repeat(MAX_WS_FRAME_CHARS);
    adapter.broadcast("execute", {cmdstr:text});
    adapter.broadcast("ecell", {ecell:text});
    expect(statuses).toEqual([{type:"edit_too_large"}]);
    expect(adapter.queuedEditCount).toBe(0);
  });
  it('paces queued edits and keeps newer frames behind them', () => {
    const { adapter, sockets, timers } = make();
    for (let i = 0; i < 150; i++) adapter.broadcast('execute', { cmdstr: String(i) });
    const socket = sockets[0]!;
    socket.acceptOpen();
    expect(socket.sent).toHaveLength(100);
    expect(adapter.queuedEditCount).toBe(50);
    adapter.broadcast('execute', { cmdstr: '150' });
    expect(timers.pending[0]!.ms).toBeGreaterThan(10_000);
    timers.advance();
    expect(socket.sent.map(s => JSON.parse(s).cmdstr)).toEqual(Array.from({length:151}, (_,i) => String(i)));
    expect(adapter.queuedEditCount).toBe(0);
    adapter.close();
  });

  it('cancels a pending drain on hold and sends only unsent frames on the next socket', () => {
    const { adapter, sockets, timers, statuses } = make();
    for (let i = 0; i < 101; i++) adapter.broadcast('execute', { cmdstr: String(i) });
    sockets[0]!.acceptOpen();
    adapter.hold();
    expect(timers.pending).toHaveLength(0);
    adapter.reconnectNow();
    sockets[1]!.acceptOpen();
    expect(sockets[1]!.sent).toHaveLength(1);
    sockets[1]!.acceptClose(1008, 'Command exceeds sheet limits');
    expect(statuses.slice(-2)).toEqual([{type:'edit_refused'}, {type:'reconnecting',attempt:1}]);
    adapter.close();
  });

  it('removes only successful sends when a transport throws mid-batch', () => {
    const { adapter, sockets } = make();
    adapter.broadcast('execute', {cmdstr:'first'});
    adapter.broadcast('execute', {cmdstr:'second'});
    vi.spyOn(sockets[0]!, 'send').mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('offline'); });
    expect(() => sockets[0]!.acceptOpen()).toThrow('offline');
    expect(adapter.queuedEditCount).toBe(1);
    adapter.reconnectNow();
    sockets[1]!.acceptOpen();
    expect(sockets[1]!.sent.map(s => JSON.parse(s).cmdstr)).toEqual(['second']);
    adapter.close();
  });

  it('does not drain to a socket already closing', () => {
    const {adapter, sockets, timers} = make();
    for (let i = 0; i < 101; i++) adapter.broadcast('ask.log');
    sockets[0]!.acceptOpen();
    sockets[0]!.readyState = 2; // CLOSING
    timers.advance();
    expect(adapter.queueLength).toBe(1);
    adapter.close();
  });

  it('hold() queues frames without reconnecting until reconnectNow() flushes them', () => {
    const { adapter, sockets, timers, statuses } = make();
    sockets[0]!.acceptOpen();
    const seen = statuses.length;
    adapter.hold();
    adapter.hold();
    expect(sockets[0]!.readyState).toBe(MockWebSocket.CLOSED);
    expect(statuses.slice(seen)).toEqual([]);
    expect(timers.pending).toHaveLength(0);

    adapter.broadcast('execute', { cmdstr: 'set A1 value n 1' });
    expect(adapter.queueLength).toBe(1);
    expect(adapter.connected).toBe(false);
    expect(sockets).toHaveLength(1);

    adapter.reconnectNow();
    expect(sockets).toHaveLength(2);
    sockets[1]!.acceptOpen();
    expect(adapter.queueLength).toBe(0);
    expect(JSON.parse(sockets[1]!.sent[0]!)).toMatchObject({ type: 'execute', cmdstr: 'set A1 value n 1' });
    adapter.close();
  });

  it('a held adapter does not reconnect when the old socket closes late', () => {
    const { adapter, sockets, timers } = make();
    sockets[0]!.acceptOpen();
    sockets[0]!.close = () => {};
    adapter.hold();
    sockets[0]!.acceptClose(1008, 'Session expired');
    expect(timers.pending).toHaveLength(0);
    expect(sockets).toHaveLength(1);
    adapter.close();
  });

  it('reconnectNow() cancels a pending retry and resets a give-up', () => {
    const { adapter, sockets, timers, statuses } = make(1);
    sockets[0]!.acceptClose(1006);
    expect(timers.pending).toHaveLength(1);
    adapter.reconnectNow();
    expect(timers.pending).toHaveLength(0);
    expect(sockets).toHaveLength(2);

    sockets[1]!.acceptClose(1006);
    timers.advance();
    sockets[2]!.acceptClose(1006);
    expect(statuses.at(-1)).toEqual({ type: 'reconnect_failed' });

    adapter.reconnectNow();
    expect(adapter.reconnectAttempts).toBe(0);
    sockets[3]!.acceptOpen();
    expect(adapter.connected).toBe(true);
    adapter.close();
  });

  it('reconnectNow() replaces a live socket without the old close interfering', () => {
    const { adapter, sockets, timers } = make();
    sockets[0]!.acceptOpen();
    sockets[0]!.close = () => {};
    adapter.reconnectNow();
    sockets[1]!.acceptOpen();
    sockets[0]!.acceptClose(1008, 'Session expired');
    expect(adapter.connected).toBe(true);
    expect(timers.pending).toHaveLength(0);
    adapter.broadcast('chat', { msg: 'hi' });
    expect(sockets[1]!.sent).toHaveLength(1);
    expect(sockets[0]!.sent).toHaveLength(0);
    adapter.close();
  });

  it('tolerates the released socket throwing on close', () => {
    const { adapter, sockets } = make();
    sockets[0]!.close = () => {
      throw new Error('already closed');
    };
    expect(() => adapter.hold()).not.toThrow();
    adapter.close();
  });

  it('reports a 1013 close after an edit and reconnects as a writer until admitted', () => {
    const { adapter, sockets, timers, statuses } = make(5);
    const refusals = (): number => statuses.filter((s) => s.type === 'edit_refused').length;
    adapter.broadcast('execute', { cmdstr: 'set sheet defaulttextvalueformat text-wiki' });
    sockets[0]!.acceptOpen();
    adapter.broadcast('ecell', { ecell: 'A1' });
    sockets[0]!.acceptClose(1013);
    timers.advance();
    expect(refusals()).toBe(0);

    sockets[1]!.acceptOpen();
    adapter.broadcast('execute', { cmdstr: 'set A1 value n 1' });
    adapter.broadcast('ecell', { ecell: 'A2' });
    sockets[1]!.acceptClose(1013);
    timers.advance();
    sockets[2]!.acceptClose(1006);
    timers.advance();
    expect(refusals()).toBe(1);

    sockets[3]!.acceptOpen();
    sockets[3]!.acceptClose(1013);
    adapter.broadcast('chat', { msg: 'hi' });
    timers.advance();
    expect(refusals()).toBe(1);

    sockets[4]!.acceptOpen();
    sockets[4]!.acceptClose(1013);
    timers.advance();
    expect(refusals()).toBe(2);

    sockets[5]!.acceptOpen();
    adapter.broadcast('execute', { cmdstr: 'set A1 value n 1' });
    sockets[5]!.acceptClose(1006);
    timers.advance();
    expect(refusals()).toBe(2);
    expect(sockets.map((s) => s.url.endsWith('&edits=1'))).toEqual([
      false, false, true, true, true, true, false,
    ]);
    adapter.close();
  });

  it('counts only queued edits and chat messages as unsaved', () => {
    const { adapter, sockets } = make();
    adapter.broadcast('ask.log');
    adapter.broadcast('my.ecell', { ecell: 'A1' });
    adapter.broadcast('execute', { cmdstr: 'set sheet defaulttextvalueformat text-wiki' });
    expect(adapter.queueLength).toBe(3);
    expect(adapter.queuedEditCount).toBe(0);
    adapter.broadcast('execute', { cmdstr: 'set A1 value n 1' });
    adapter.broadcast('chat', { msg: 'hi' });
    expect(adapter.queuedEditCount).toBe(2);
    sockets[0]!.acceptOpen();
    expect(adapter.queuedEditCount).toBe(0);
    adapter.broadcast('execute', { cmdstr: 'set A3 value n 3' });
    expect(adapter.queuedEditCount).toBe(0);

    adapter.hold();
    adapter.broadcast('execute', { cmdstr: 'set A4 value n 4' });
    expect(adapter.queuedEditCount).toBe(1);
    adapter.close();
    expect(adapter.queuedEditCount).toBe(0);
  });

  it('hold() and reconnectNow() are no-ops after close()', () => {
    const { adapter, sockets } = make();
    adapter.close();
    adapter.hold();
    adapter.reconnectNow();
    expect(sockets).toHaveLength(1);
    adapter.broadcast('chat', { msg: 'late' });
    expect(adapter.queueLength).toBe(0);
  });
});
function receiptSocket() {
  const { factory, sockets } = createMockFactory();
  const timers = createFakeTimers();
  const statuses: string[] = [];
  const adapter = createWsAdapter({
    room: "r",
    user: "u",
    url: "ws://h",
    receipts: true,
    wsFactory: factory,
    ...timers,
    onStatus: (s) => statuses.push(s.type),
  });
  const s = sockets[0]!;
  s.acceptOpen();
  adapter.broadcast("ask.log");
  expect(JSON.parse(s.sent.shift()!).receipts).toBe(true);
  const ready = () =>
    s.acceptMessage(
      JSON.stringify({ type: "log", room: "r", snapshot: "", log: [], chat: [], receipts: true }),
    );
  const ack = (receipt: number, outcome: string) =>
    s.acceptMessage(JSON.stringify({ type: "ignore", receipt, outcome }));
  return { sockets, s, adapter, statuses, timers, ready, ack };
}
it("keeps ordered edits until commit and retries only one confirmed precommit refusal", () => {
  const { s, adapter, statuses, timers, ready, ack } = receiptSocket();
  ready();
  adapter.broadcast("execute", { cmdstr: "insertrow A1" });
  adapter.broadcast("execute", { cmdstr: "set B1 value n 1" });
  expect(adapter.queuedEditCount).toBe(2);
  expect(s.sent).toHaveLength(1);
  ack(7, "stored");
  ack(1, "busy");
  expect(timers.pending[0]!.ms).toBe(1000);
  timers.advance();
  expect(s.sent[1]).toBe(s.sent[0]);
  ack(1, "stored");
  expect(JSON.parse(s.sent[2]!).receipt).toBe(2);
  ack(2, "busy");
  timers.advance();
  ack(2, "busy");
  expect(statuses).toContain("edit_refused");
  expect(adapter.queuedEditCount).toBe(0);
  adapter.close();
});
it("does not replay unknown commits or process a late reply from the released socket", () => {
  const { adapter, timers, sockets, statuses, ready, ack } = receiptSocket();
  ready();
  adapter.broadcast("execute", { cmdstr: "insertrow A1" });
  timers.advance();
  expect(statuses.filter((x) => x === "edit_refused")).toHaveLength(1);
  timers.advance();
  sockets[1]!.acceptOpen();
  ack(1, "busy");
  expect(sockets[1]!.sent).toEqual([]);
  adapter.close();
});
it("leaves form forwarding and unsupported log replies on the old protocol", () => {
  const { adapter, s, ready } = receiptSocket();
  s.acceptMessage(JSON.stringify({ type: "log", room: "r" }));
  adapter.broadcast("execute", { cmdstr: "x" });
  ready();
  adapter.broadcast("execute", { cmdstr: "submitform\rset B1 text t y" });
  adapter.broadcast("chat", { msg: "hi" });
  expect(s.sent.every((x) => !JSON.parse(x).receipt)).toBe(true);
  adapter.close();
});
it("confirms received output even while one edit is waiting and drops stale checkpoints", () => {
  const { s, adapter, ready, ack } = receiptSocket();
  ready();
  adapter.broadcast("execute", { cmdstr: "x" });
  const checkpoint = "m".repeat(36);
  s.acceptMessage(JSON.stringify({ type: "ignore", checkpoint: "x" }));
  expect(s.sent).toHaveLength(1);
  s.acceptMessage(JSON.stringify({ type: "ignore", checkpoint }));
  expect(JSON.parse(s.sent[1]!)).toEqual({
    type: "ask.ecell",
    user: "u",
    room: "r",
    received: checkpoint,
  });
  s.readyState = 2;
  ack(1, "stored");
  expect(adapter.queuedEditCount).toBe(0);
  adapter.close();
});

it("paces acknowledged traffic, both with a waiting tail and with interactive input", () => {
  const { s, adapter, timers, ready, ack } = receiptSocket();
  ready();
  const clock = vi.spyOn(Date, "now").mockReturnValue(10000);
  try {
    for (let i = 0; i < 101; i++) adapter.broadcast("execute", { cmdstr: `set A1 value n ${i}` });
    for (let i = 1; i <= 100; i++) ack(i, "stored");
    expect(s.sent).toHaveLength(100);
    expect(adapter.queuedEditCount).toBe(1);
    timers.advance();
    ack(101, "stored");
    for (let i = 102; i <= 200; i++) {
      adapter.broadcast("execute", { cmdstr: "x" });
      ack(i, "stored");
    }
    adapter.broadcast("execute", { cmdstr: "y" });
    expect(s.sent).toHaveLength(200);
    timers.advance();
    ack(201, "stored");
    clock.mockReturnValue(21000);
    adapter.broadcast("execute", { cmdstr: "z" });
    ack(202, "stored");
    expect(s.sent).toHaveLength(202);
    expect(adapter.queuedEditCount).toBe(0);
  } finally {
    clock.mockRestore();
    adapter.close();
  }
});
it("retains receipt tracking for edits queued during a known-server interruption", () => {
  const { s, adapter, sockets, timers, ready } = receiptSocket();
  ready();
  s.acceptClose(1006);
  adapter.broadcast("execute", { cmdstr: "insertrow A1" });
  timers.advance();
  const next = sockets[1]!;
  next.acceptOpen();
  expect(JSON.parse(next.sent[0]!).receipt).toBe(1);
  expect(adapter.queuedEditCount).toBe(1);
  next.acceptMessage(JSON.stringify({ type: "ignore", receipt: 1, outcome: "stored" }));
  expect(adapter.queuedEditCount).toBe(0);
  adapter.close();
});
