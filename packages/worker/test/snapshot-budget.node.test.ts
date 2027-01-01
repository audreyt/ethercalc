import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import {
  MAX_SNAPSHOT_BODY_BYTES,
  MAX_SNAPSHOT_BYTES_IN_FLIGHT,
  setSnapshotBytesInFlightLimit,
  SNAPSHOT_HOLD_MS,
  withSnapshotBody,
} from '../src/lib/snapshot-budget.ts';

/**
 * Unit tests for src/lib/snapshot-budget.ts. The budget is module state
 * shared by every RoomDO of an isolate, so each test releases what it
 * holds before it ends.
 */

/**
 * Stand-in for the 32 MiB production ceiling. The boundary arithmetic is the
 * same one the mebibyte bodies used to exercise (20 + 13 crosses, 20 + 12
 * fits); the instrumented reader and the per-code-unit chunker cannot spend
 * the dry-run timeout on tens of mebibytes.
 */
const BUDGET = 32;

/** A request whose body arrives one part per read. */
function requestOf(...parts: Uint8Array[]): {
  request: Request;
  state: { reads: number; cancelled: boolean };
} {
  const state = { reads: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const part = parts[state.reads];
        if (part === undefined) {
          controller.close();
          return;
        }
        state.reads += 1;
        controller.enqueue(part);
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request('https://do/_do/snapshot', {
    method: 'PUT',
    body,
    duplex: 'half',
  } as RequestInit);
  return { request, state };
}

/** `count` one-byte parts, all the same buffer. */
function bytes(count: number): Uint8Array[] {
  return new Array<Uint8Array>(count).fill(Uint8Array.of(0x61));
}

const ok = async (): Promise<Response> => new Response('OK', { status: 201 });

/**
 * Occupy `bytes` of the budget the way a RoomDO does while it stores a
 * save; `release` lets that store finish.
 */
async function holdBytes(parts: Uint8Array[]): Promise<{
  response: Promise<Response>;
  release: () => void;
}> {
  let release!: () => void;
  const stored = new Promise<Response>((resolve) => {
    release = () => resolve(new Response('OK', { status: 201 }));
  });
  let storing!: () => void;
  const reached = new Promise<void>((resolve) => {
    storing = resolve;
  });
  const response = withSnapshotBody(requestOf(...parts).request, () => {
    storing();
    return stored;
  });
  await reached;
  return { response, release };
}

beforeEach(() => {
  setSnapshotBytesInFlightLimit(BUDGET);
});

afterEach(() => {
  vi.useRealTimers();
  setSnapshotBytesInFlightLimit(MAX_SNAPSHOT_BYTES_IN_FLIGHT);
});

describe('withSnapshotBody', () => {
  it('publishes the production ceiling and honors a narrower one', () => {
    expect(MAX_SNAPSHOT_BYTES_IN_FLIGHT).toBe(32 * 1024 * 1024);
    // beforeEach already narrowed the live ceiling. Restoring returns that
    // stand-in, and putting the stand-in back returns the production value.
    expect(setSnapshotBytesInFlightLimit(MAX_SNAPSHOT_BYTES_IN_FLIGHT)).toBe(BUDGET);
    expect(setSnapshotBytesInFlightLimit(BUDGET)).toBe(MAX_SNAPSHOT_BYTES_IN_FLIGHT);
  });

  it('passes the body to the store as Request.text() would decode it', async () => {
    const text = '\uFEFFsheet:c:1:r:1\ncell:A1:t:héllo \u{1F600}\n';
    const bytes = new TextEncoder().encode(text);
    // One byte per read after the byte order mark: every other multi-byte
    // character is split across reads.
    const { request } = requestOf(
      bytes.subarray(0, 3),
      ...[...bytes.subarray(3)].map((byte) => Uint8Array.of(byte)),
    );
    const expected = await new Request('https://do/', { method: 'PUT', body: bytes }).text();
    const store = vi.fn(async (body: string) => new Response(body, { status: 201 }));
    const res = await withSnapshotBody(request, store);
    expect(res.status).toBe(201);
    expect(store).toHaveBeenCalledExactlyOnceWith(expected);
    expect(expected).toBe(text.slice(1));
  });

  it('replaces a truncated final character like Request.text()', async () => {
    const store = vi.fn(ok);
    await withSnapshotBody(requestOf(Uint8Array.of(0x61, 0xc3)).request, store);
    expect(store).toHaveBeenCalledExactlyOnceWith('a\uFFFD');
  });

  it('stores the empty string for a request without a body', async () => {
    const store = vi.fn(ok);
    const res = await withSnapshotBody(
      new Request('https://do/_do/snapshot', { method: 'PUT' }),
      store,
    );
    expect(res.status).toBe(201);
    expect(store).toHaveBeenCalledExactlyOnceWith('');
  });

  it('refuses the body that would take the bytes in flight past the budget', async () => {
    const first = await holdBytes(bytes(20));
    const second = requestOf(...bytes(20));
    const store = vi.fn(ok);
    const refused = await withSnapshotBody(second.request, store);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('Retry-After')).toBe('5');
    expect(refused.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await refused.text()).toBe('Server is busy storing other saves');
    expect(store).not.toHaveBeenCalled();
    // Refused at the read that crossed the budget; the rest is never read.
    expect(second.state).toEqual({ reads: 13, cancelled: true });

    // The refused body no longer counts: 12 bytes more still fit beside the first.
    const beside = await withSnapshotBody(requestOf(...bytes(12)).request, ok);
    expect(beside.status).toBe(201);

    first.release();
    expect((await first.response).status).toBe(201);
    const retried = await withSnapshotBody(requestOf(...bytes(20)).request, ok);
    expect(retried.status).toBe(201);
  });

  it('admits bodies up to the budget exactly', async () => {
    const first = await holdBytes([new Uint8Array(BUDGET - 2)]);
    const second = await holdBytes([Uint8Array.of(0x61, 0x62)]);
    const third = await withSnapshotBody(requestOf(Uint8Array.of(0x63)).request, ok);
    expect(third.status).toBe(503);
    second.release();
    await second.response;
    const fourth = await withSnapshotBody(requestOf(Uint8Array.of(0x63, 0x64)).request, ok);
    expect(fourth.status).toBe(201);
    first.release();
    await first.response;
  });

  it('lets the only body in flight pass the budget', async () => {
    const store = vi.fn(async (body: string) => new Response(String(body.length), { status: 201 }));
    const res = await withSnapshotBody(
      requestOf(...bytes(BUDGET + 1)).request,
      store,
    );
    expect(res.status).toBe(201);
    expect(await res.text()).toBe(String(BUDGET + 1));
  });

  it('refuses the only body in flight once it passes the body limit', async () => {
    expect(MAX_SNAPSHOT_BODY_BYTES).toBe(150 * 1024 * 1024 + 1024);
    const store = vi.fn(ok);
    // One read delivers the whole limit, so the reader never steps through it in pieces.
    const { request, state } = requestOf(new Uint8Array(MAX_SNAPSHOT_BODY_BYTES), ...bytes(20));
    const refused = await withSnapshotBody(request, store);
    expect(refused.status).toBe(413);
    expect(refused.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await refused.text()).toBe('snapshot exceeds sheet limits');
    expect(store).not.toHaveBeenCalled();
    // A body of exactly the limit is taken; the byte after it is refused and the rest unread.
    expect(state).toEqual({ reads: 2, cancelled: true });
  });

  it('releases its bytes when the store fails', async () => {
    await expect(
      withSnapshotBody(requestOf(...bytes(20)).request, async () => {
        throw new Error('storage failed');
      }),
    ).rejects.toThrow('storage failed');
    const first = await holdBytes(bytes(20));
    first.release();
    expect((await first.response).status).toBe(201);
    const res = await withSnapshotBody(requestOf(...bytes(20)).request, ok);
    expect(res.status).toBe(201);
  });

  it('releases its bytes when the body cannot be read', async () => {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads += 1;
          if (reads > 20) controller.error(new Error('sender went away'));
          else controller.enqueue(Uint8Array.of(0x61));
        },
      },
      { highWaterMark: 0 },
    );
    const store = vi.fn(ok);
    await expect(
      withSnapshotBody(
        new Request('https://do/_do/snapshot', { method: 'PUT', body, duplex: 'half' } as RequestInit),
        store,
      ),
    ).rejects.toThrow('sender went away');
    expect(store).not.toHaveBeenCalled();
    // Nothing is left held: a second body would otherwise be refused below.
    const first = await holdBytes(bytes(20));
    const beside = await withSnapshotBody(requestOf(...bytes(12)).request, ok);
    expect(beside.status).toBe(201);
    first.release();
    await first.response;
  });

  it('stops counting a body whose request never returned to release it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    // A reset object drops its requests mid-await: this store never settles.
    await holdBytes(bytes(20));

    vi.setSystemTime(1_000_000 + SNAPSHOT_HOLD_MS - 1);
    const held = await withSnapshotBody(requestOf(...bytes(20)).request, ok);
    expect(held.status).toBe(503);

    vi.setSystemTime(1_000_000 + SNAPSHOT_HOLD_MS);
    const later = await holdBytes(bytes(20));
    // The stale hold is gone for good, not merely skipped once.
    const beside = await withSnapshotBody(requestOf(...bytes(12)).request, ok);
    expect(beside.status).toBe(201);
    const refused = await withSnapshotBody(requestOf(...bytes(20)).request, ok);
    expect(refused.status).toBe(503);
    later.release();
    await later.response;
  });
});

it('copies fragmented input before a producer reuses its buffer', async () => {
  const chunk = new Uint8Array(1024);
  let n = 0;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (n === 16) return controller.close();
      controller.enqueue(chunk.fill(65 + n++));
    },
  }, { highWaterMark: 0 });
  const result = await withSnapshotBody({ body }, async text => new Response(text));
  expect(await result.text()).toBe(Array.from('ABCDEFGHIJKLMNOP', c => c.repeat(1024)).join(''));
});
