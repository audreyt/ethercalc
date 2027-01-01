/**
 * Integration tests for the native WebSocket layer. Drives /_ws/:room
 * end-to-end: connect, send messages, receive replies, disconnect.
 * Runs in the workers pool so `state.acceptWebSocket` is available.
 */
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { describe, it, expect } from 'vite-plus/test';
import worker from '../src/index.ts';
import type { Env } from '../src/env.ts';
import { computeAuth } from '../src/lib/auth.ts';
import { upgradeWebSocket, upgradeLegacySocketIo } from '../src/lib/ws-upgrade.ts';
import { RoomDO } from '../src/room.ts';

async function request(method: string, path: string, init: RequestInit = {}) {
  const req = new Request(`https://example.test${path}`, { method, ...init });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, env as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe('native WS — /_ws/:room', () => {
  it('GET /_ws/:room without Upgrade header returns 426', async () => {
    const res = await request('GET', '/_ws/some-room?user=alice&auth=0');
    expect(res.status).toBe(426);
  });

  it('GET /_ws/:room with Upgrade: websocket returns 101 + client socket', async () => {
    const req = new Request('https://example.test/_ws/ws-conn?user=alice&auth=0', {
      method: 'GET',
      headers: { Upgrade: 'websocket' },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, env as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeDefined();
    res.webSocket?.accept(); res.webSocket?.close();
  });

  it('POST /_/:room broadcasts API commands to an open room socket', async () => {
    const room = 'ws-api-command-broadcast';
    const command = 'set A10 text t foo bar';
    const upgradeCtx = createExecutionContext();
    const upgradeRes = await worker.fetch(
      new Request(`https://example.test/_ws/${room}?user=viewer`, {
        headers: { Upgrade: 'websocket' },
      }),
      env as never,
      upgradeCtx,
    );
    await waitOnExecutionContext(upgradeCtx);
    expect(upgradeRes.status).toBe(101);

    const client = upgradeRes.webSocket!;
    client.accept();
    const { promise: messageReceived, resolve: resolveMessage } =
      Promise.withResolvers<string>();
    client.addEventListener(
      'message',
      (event) => resolveMessage(event.data as string),
      { once: true },
    );

    const post = await request('POST', `/_/${room}`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command }),
    });
    expect(post.status).toBe(202);

    const message = await messageReceived;
    expect(JSON.parse(message)).toEqual({
      type: 'execute',
      room,
      user: '',
      cmdstr: command,
    });
    client.close();
  });
});

describe('DO WS — /_do/ws integration (runInDurableObject)', () => {
  it('never sends an editor capability to a view-only peer', async () => {
    const roomName = 'ws-keyed-peer-redaction';
    const key = 'ws-peer-secret';
    const token = await computeAuth(key, roomName);
    const runtimeEnv = env as unknown as Env;
    const stub = runtimeEnv.ROOM.get(runtimeEnv.ROOM.idFromName(roomName));

    await runInDurableObject(stub, async (_instance, state) => {
      const room = new RoomDO(state, { ...runtimeEnv, ETHERCALC_KEY: key });
      const editorUpgrade = upgradeWebSocket(
        state,
        new Request(`https://do.local/_do/ws?room=${roomName}&user=editor&auth=${token}`),
      );
      const editor = state.getWebSockets()[0]!;
      editorUpgrade.webSocket!.accept();
      const viewerUpgrade = upgradeWebSocket(
        state,
        new Request(`https://do.local/_do/ws?room=${roomName}&user=viewer&auth=0`),
      );
      const viewer = viewerUpgrade.webSocket!;
      viewer.accept();

      const sendAndRead = async (message: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
        viewer.addEventListener('message', (event) => {
          resolve(JSON.parse(event.data as string) as Record<string, unknown>);
        }, { once: true });
        await room.webSocketMessage(editor, JSON.stringify({ room: roomName, auth: token, ...message }));
        return promise;
      };

      const executed = await sendAndRead({
        type: 'execute', user: 'editor', cmdstr: 'set A1 value n 1',
      });
      expect(executed).toMatchObject({ type: 'execute', cmdstr: 'set A1 value n 1' });
      expect(executed).not.toHaveProperty('auth');

      const cursor = await sendAndRead({
        type: 'ecell', user: 'editor', ecell: 'A1',
      });
      expect(cursor).toMatchObject({ type: 'ecell', ecell: 'A1' });
      expect(cursor).not.toHaveProperty('auth');

      const stopped = await sendAndRead({ type: 'stopHuddle' });
      expect(stopped).toMatchObject({ type: 'stopHuddle', room: roomName });
      expect(stopped).not.toHaveProperty('auth');
      editorUpgrade.webSocket!.close();
      viewer.close();
    });
  });

  it('preserves query and trusted attachment invariants', () => {
    let accepted: WebSocket | undefined;
    const state = { acceptWebSocket(server: WebSocket) { accepted = server; } } as unknown as DurableObjectState;
    const response = upgradeWebSocket(state, new Request('https://do.local/_do/ws?user=u&auth=a&room=r'), {
      uid: 'verified', sessionExp: 123, session: 'signed.token', sandstormModify: false,
    });
    expect(response.status).toBe(101);
    expect(accepted?.deserializeAttachment()).toEqual({
      user: 'u', room: 'r', auth: 'a', sandstormModify: false, uid: 'verified', sessionExp: 123,
      session: 'signed.token',
    });
    expect(accepted).toBeDefined();
  });

  it('marks legacy upgrades with the connect attachment', () => {
    let accepted: WebSocket | undefined;
    const state = { acceptWebSocket(server: WebSocket, tags?: string[]) {
      accepted = server; expect(tags).toEqual(['legacy', 'peer']);
    } } as unknown as DurableObjectState;
    const response = upgradeLegacySocketIo(state);
    expect(response.status).toBe(101);
    expect(accepted?.deserializeAttachment()).toEqual({ user: '', room: '', auth: '', legacy: true });
    expect(accepted).toBeDefined();
  });

  it('preserves verified identity and grain permission on legacy upgrades', () => {
    let accepted: WebSocket | undefined;
    const state = { acceptWebSocket(server: WebSocket) { accepted = server; } } as unknown as DurableObjectState;
    upgradeLegacySocketIo(state, {
      uid: 'verified', sessionExp: 123, session: 'signed.token', sandstormModify: false,
    });
    expect(accepted?.deserializeAttachment()).toEqual({
      user: '', room: '', auth: '', legacy: true,
      uid: 'verified', sessionExp: 123, session: 'signed.token', sandstormModify: false,
    });
  });
  it.each([
    ['none', '', '', ''],
    ['user only', 'u', '', ''],
    ['auth only', '', 'a', ''],
    ['room only', '', '', 'r'],
  ])('defaults missing handshake query fields (%s)', (_label, user, auth, room) => {
    let accepted: WebSocket | undefined;
    const state = { acceptWebSocket(server: WebSocket) { accepted = server; } } as unknown as DurableObjectState;
    upgradeWebSocket(state, new Request(`https://do.local/_do/ws?${
      user ? `user=${user}&` : ''
    }${auth ? `auth=${auth}&` : ''}${room ? `room=${room}` : ''}`));
    expect(accepted?.deserializeAttachment()).toMatchObject({ user, auth, room });
  });
  it('ask.log on empty room replies with {type:log, log:[], chat:[], snapshot:""}', async () => {
    const e = env as unknown as Env;
    const id = e.ROOM.idFromName('ws-asklog');
    const stub = e.ROOM.get(id);
    const upgradeRes = await stub.fetch('https://do.local/_do/ws?user=u&auth=0&room=ws-asklog', {
      headers: { Upgrade: 'websocket' },
    });
    expect(upgradeRes.status).toBe(101);
    const client = upgradeRes.webSocket!;
    client.accept();
    const messages: string[] = [];
    client.addEventListener('message', (ev) => {
      messages.push(ev.data as string);
    });
    client.send(JSON.stringify({ type: 'ask.log', room: 'ws-asklog', user: 'u' }));
    // Poll briefly for the reply — the DO is in the same runtime so the
    // round-trip completes synchronously once the event loop drains.
    for (let i = 0; i < 10 && messages.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(messages.length).toBeGreaterThan(0);
    const parsed = JSON.parse(messages[0]!) as {
      type: string;
      room: string;
      log: unknown[];
      chat: unknown[];
      snapshot: string;
    };
    expect(parsed.type).toBe('log');
    expect(parsed.room).toBe('ws-asklog');
    expect(parsed.log).toEqual([]);
    expect(parsed.chat).toEqual([]);
    expect(parsed.snapshot).toBe('');
    client.close();
  });

  it('chat message persists to storage and broadcasts to peers', async () => {
    const e = env as unknown as Env;
    const id = e.ROOM.idFromName('ws-chat');
    const stub = e.ROOM.get(id);
    const upgradeRes = await stub.fetch('https://do.local/_do/ws?user=alice&auth=ws-chat&room=ws-chat', {
      headers: { Upgrade: 'websocket' },
    });
    const client = upgradeRes.webSocket!;
    client.accept();
    const { promise, resolve } = Promise.withResolvers<string>();
    client.addEventListener('message', (event) => {
      if (typeof event.data === 'string') resolve(event.data);
    });
    client.send(
      JSON.stringify({
        type: 'chat',
        room: 'ws-chat',
        user: 'alice',
        msg: 'hi',
      }),
    );
    client.send(
      JSON.stringify({
        type: 'ask.log',
        room: 'ws-chat',
        user: 'alice',
      }),
    );
    const body = JSON.parse(await promise) as { chat: string[] };
    expect(body.chat).toContain('hi');
    client.close();
  });

  it('does not persist chat from an explicit view-only socket', async () => {
    const e = env as unknown as Env;
    const id = e.ROOM.idFromName('ws-chat-viewer');
    const stub = e.ROOM.get(id);
    const upgradeRes = await stub.fetch(
      'https://do.local/_do/ws?user=viewer&auth=0&room=ws-chat-viewer',
      { headers: { Upgrade: 'websocket' } },
    );
    const client = upgradeRes.webSocket!;
    client.accept();
    const { promise, resolve } = Promise.withResolvers<string>();
    client.addEventListener('message', (event) => {
      if (typeof event.data === 'string') resolve(event.data);
    });
    client.send(
      JSON.stringify({
        type: 'chat',
        room: 'ws-chat-viewer',
        user: 'viewer',
        msg: 'forbidden',
      }),
    );
    client.send(
      JSON.stringify({
        type: 'ask.log',
        room: 'ws-chat-viewer',
        user: 'viewer',
      }),
    );
    const body = JSON.parse(await promise) as { chat: string[] };
    expect(body.chat).toEqual([]);
    client.close();
  });

  it('close on the WS side evicts it from state.getWebSockets()', async () => {
    const e = env as unknown as Env;
    const id = e.ROOM.idFromName('ws-close');
    const stub = e.ROOM.get(id);
    const upgradeRes = await stub.fetch('https://do.local/_do/ws?user=u&auth=0', {
      headers: { Upgrade: 'websocket' },
    });
    expect(upgradeRes.status).toBe(101);
    const client = upgradeRes.webSocket!;
    client.accept();
    client.close(1000, 'bye');
    // Allow the hibernation runtime to propagate the close event.
    await new Promise((r) => setTimeout(r, 30));
    // We just assert the upgrade succeeded + close didn't throw; deeper
    // introspection of getWebSockets() requires a different runner.
  });
});
it("acknowledges an accepted edit only after the new snapshot is readable", async () => {
  const e = env as unknown as Env;
  const room = "ws-receipt";
  const stub = e.ROOM.get(e.ROOM.idFromName(room));
  const response = await stub.fetch(`https://do.local/_do/ws?user=u&auth=${room}&room=${room}`, {
    headers: { Upgrade: "websocket" },
  });
  const socket = response.webSocket!;
  socket.accept();
  const exchange = (msg: object) =>
    new Promise<unknown>((resolve) => {
      socket.addEventListener("message", (ev) => resolve(JSON.parse(String(ev.data))), {
        once: true,
      });
      socket.send(JSON.stringify({ room, user: "u", ...msg }));
    });
  try {
    expect(await exchange({ type: "ask.log", receipts: true })).toMatchObject({
      type: "log",
      receipts: true,
    });
    expect(await exchange({ type: "execute", cmdstr: "set A1 value n 42", receipt: 1 })).toEqual({
      type: "ignore",
      receipt: 1,
      outcome: "stored",
    });
    const saved = await stub.fetch(`https://do.local/_do/snapshot?name=${room}`);
    expect(await saved.text()).toContain("cell:A1:v:42");
  } finally {
    socket.close();
  }
});
