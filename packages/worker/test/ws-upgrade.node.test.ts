// not Bend: model the host WebSocketPair and 101 response only.
import { afterEach, expect, it, vi } from "vite-plus/test";
import { upgradeLegacySocketIo, upgradeLifeline, upgradeWebSocket } from "../src/lib/ws-upgrade.ts";

afterEach(() => vi.unstubAllGlobals());

it("keeps the two socket ends distinct and serializes only supplied attachment fields", () => {
  const acceptWebSocket = vi.fn();
  const state = { acceptWebSocket } as unknown as DurableObjectState;
  const client = {};
  const server = { serializeAttachment: vi.fn(), send: vi.fn() };
  vi.stubGlobal(
    "WebSocketPair",
    class {
      0 = client;
      1 = server;
    },
  );
  vi.stubGlobal(
    "Response",
    class {
      constructor(body: unknown, opts: object) {
        expect(body).toBeNull();
        Object.assign(this, opts);
      }
    },
  );
  const check = (response: Response, tags: string[]) => {
    expect(response.status).toBe(101);
    expect(response.webSocket).toBe(client);
    expect(acceptWebSocket).toHaveBeenLastCalledWith(server, tags);
  };
  const blank = { user: "", auth: "", room: "" };
  const opts = {
    uid: "reader",
    session: "fixture",
    sessionExp: 456,
    sandstormModify: false,
    viewOnly: true,
    client: "demo",
  };
  check(upgradeWebSocket(state, new Request("https://example.test/")), ["peer"]);
  expect(server.serializeAttachment.mock.lastCall).toStrictEqual([blank]);
  check(
    upgradeWebSocket(
      state,
      new Request("https://example.test/?user=Jo&room=Budget&auth=0", {
        headers: { "X-EC-Socket": "a" },
      }),
      opts,
    ),
    ["peer", "a"],
  );
  expect(server.serializeAttachment.mock.lastCall).toStrictEqual([
    { user: "Jo", room: "Budget", auth: "0", ...opts },
  ]);
  check(upgradeLegacySocketIo(state), ["legacy", "peer"]);
  expect(server.serializeAttachment.mock.lastCall).toStrictEqual([{ ...blank, legacy: true }]);
  check(upgradeLegacySocketIo(state, { ...opts, socketId: "b" }), ["legacy", "peer", "b"]);
  expect(server.serializeAttachment.mock.lastCall).toStrictEqual([
    { ...blank, legacy: true, ...opts },
  ]);
  expect(server.send.mock.calls).toStrictEqual([["1::"], ["1::"]]);
  check(upgradeLifeline(state, "b"), ["lifeline:b"]);
  expect(server.serializeAttachment).toHaveBeenCalledTimes(4);
});
