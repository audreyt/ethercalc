// not Bend: Vitest adapter test exercising storage-batch.ts pagination over a mock DurableObjectStorage.
import { describe, expect, it } from 'vite-plus/test';

import {
  DO_STORAGE_WIPE_LIST_BATCH,
  deleteStorageKeysMatching,
} from '../src/lib/storage-batch.ts';

function makeBatchStorage(initial: ReadonlyArray<[string, unknown]>) {
  const map = new Map<string, unknown>(initial);
  const listCalls: Array<{ limit?: number; startAfter?: string; prefix?: string }> = [];
  const deleteCalls: string[][] = [];
  const storage = {
    async list(opts?: { limit?: number; startAfter?: string; prefix?: string }) {
      listCalls.push({ ...(opts ?? {}) });
      let keys = Array.from(map.keys()).sort();
      if (opts?.prefix !== undefined) {
        keys = keys.filter((k) => k.startsWith(opts.prefix!));
      }
      if (opts?.startAfter !== undefined) {
        keys = keys.filter((k) => k > opts.startAfter!);
      }
      if (opts?.limit !== undefined) {
        keys = keys.slice(0, opts.limit);
      }
      return new Map(keys.map((k) => [k, map.get(k)]));
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      deleteCalls.push(list);
      let count = 0;
      for (const k of list) {
        if (map.delete(k)) count += 1;
      }
      return count;
    },
  };
  return {
    map,
    listCalls,
    deleteCalls,
    storage: storage as unknown as Pick<DurableObjectStorage, 'list' | 'delete'>,
  };
}

describe('deleteStorageKeysMatching', () => {
  it('handles empty storage in a single list call with no deletes', async () => {
    const { storage, listCalls, deleteCalls } = makeBatchStorage([]);
    await deleteStorageKeysMatching(storage, () => true);
    expect(listCalls).toEqual([{ limit: DO_STORAGE_WIPE_LIST_BATCH }]);
    expect('startAfter' in listCalls[0]!).toBe(false);
    expect(deleteCalls).toEqual([]);
  });

  it('paginates with startAfter and stops immediately on a partial final page', async () => {
    const { map, storage, listCalls, deleteCalls } = makeBatchStorage([
      ['a', 1],
      ['b', 2],
      ['keep:1', 3],
      ['keep:2', 4],
      ['z', 5],
    ]);
    await deleteStorageKeysMatching(storage, (k) => !k.startsWith('keep:'), 2);
    expect(Array.from(map.keys())).toEqual(['keep:1', 'keep:2']);
    expect(listCalls).toEqual([
      { limit: 2 },
      { limit: 2, startAfter: 'b' },
      { limit: 2, startAfter: 'keep:2' },
    ]);
    // Page 2 held only preserved keys, so delete() was skipped for that page.
    expect(deleteCalls).toEqual([['a', 'b'], ['z']]);
  });

  it('terminates cleanly when total keys are an exact multiple of pageSize', async () => {
    const { map, storage, listCalls, deleteCalls } = makeBatchStorage([
      ['a', 1],
      ['b', 2],
      ['c', 3],
      ['keep:1', 4],
    ]);
    await deleteStorageKeysMatching(storage, (k) => !k.startsWith('keep:'), 2);
    expect(Array.from(map.keys())).toEqual(['keep:1']);
    expect(listCalls).toEqual([
      { limit: 2 },
      { limit: 2, startAfter: 'b' },
      { limit: 2, startAfter: 'keep:1' },
    ]);
    expect(deleteCalls).toEqual([['a', 'b'], ['c']]);
  });

  it('scopes pagination to prefix when provided', async () => {
    const { map, storage, listCalls, deleteCalls } = makeBatchStorage([
      ['audit:0', 1],
      ['log:0', 2],
      ['log:1', 3],
      ['log:2', 4],
      ['snapshot', 5],
    ]);
    await deleteStorageKeysMatching(storage, () => true, 2, 'log:');
    expect(Array.from(map.keys())).toEqual(['audit:0', 'snapshot']);
    expect(listCalls).toEqual([
      { limit: 2, prefix: 'log:' },
      { limit: 2, prefix: 'log:', startAfter: 'log:1' },
    ]);
    expect(deleteCalls).toEqual([['log:0', 'log:1'], ['log:2']]);
  });
});
