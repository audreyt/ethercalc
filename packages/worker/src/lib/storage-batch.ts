import {
  padSeq,
  SEQ_PAD_WIDTH,
  STORAGE_KEYS,
} from '@ethercalc/shared/storage-keys';

/** Cloudflare's asynchronous Durable Object storage multi-key ceiling. */
export const DO_STORAGE_BATCH_KEYS = 128;

/**
 * Small page size for protected-room wipes that cannot use `deleteAll()`.
 * `list()` returns values alongside keys and each value can be up to 128 KiB,
 * so 16 keys bounds buffered values to ~2 MiB per page.
 */
export const DO_STORAGE_WIPE_LIST_BATCH = 16;

type BatchReader = Pick<DurableObjectStorage, 'get'>;
type BatchPutter = Pick<DurableObjectTransaction, 'put'>;
type BatchDeleter = Pick<DurableObjectTransaction, 'delete'>;
type BatchWipeStorage = Pick<DurableObjectStorage, 'list' | 'delete'>;

// AuthDO uses this for challenges and revocations too. Keep progress and
// the maximum write size independent of the spreadsheet execution engine.
function* batches<T>(items: readonly T[]): Generator<T[]> {
  for (let start = 0; start < items.length; start += DO_STORAGE_BATCH_KEYS) {
    yield items.slice(start, start + DO_STORAGE_BATCH_KEYS);
  }
}

/** Fetch any number of keys without crossing the platform's 128-key limit. */
export async function getStorageValuesBatched<T>(
  storage: BatchReader,
  keys: readonly string[],
): Promise<Map<string, T>> {
  const values = new Map<string, T>();
  for (const slice of batches(keys)) {
    const batch = await storage.get<T>(slice);
    for (const [key, value] of batch) values.set(key, value);
  }
  return values;
}

/** Store any number of entries in platform-sized batches. */
export async function putStorageEntriesBatched(
  storage: BatchPutter,
  entries: Readonly<Record<string, unknown>>,
): Promise<void> {
  for (const slice of batches(Object.entries(entries))) {
    await storage.put(Object.fromEntries(slice));
  }
}

/** Delete any number of keys in platform-sized batches. */
export async function deleteStorageKeysBatched(
  storage: BatchDeleter,
  keys: readonly string[],
): Promise<void> {
  for (const slice of batches(keys)) {
    await storage.delete(slice);
  }
}

/** Key families named `<prefix><padSeq(n)>`; they hold a room's large rows. */
const SEQUENCE_PREFIXES: readonly string[] = [
  STORAGE_KEYS.logPrefix,
  STORAGE_KEYS.auditPrefix,
  STORAGE_KEYS.chatPrefix,
  STORAGE_KEYS.snapshotChunkPrefix,
];

/** Sorts just after all `ecell:<user>` keys: `;` is the byte after `:`. */
const AFTER_ECELL_KEYS = `${STORAGE_KEYS.ecellPrefix.slice(0, -1)};`;

/** `size` names: `key`, then its successors when `key` is a sequence row. */
function keyBatchFrom(key: string, size: number): string[] {
  const prefix = key.slice(0, -SEQ_PAD_WIDTH);
  const seq = key.slice(-SEQ_PAD_WIDTH);
  if (!SEQUENCE_PREFIXES.includes(prefix) || !/^\d+$/.test(seq)) return [key];
  const keys = [key];
  while (keys.length < size) {
    keys.push(prefix + padSeq(Number(seq) + keys.length));
  }
  return keys;
}

/**
 * Atomically replace a Durable Object's complete key-value state.
 *
 * `deleteAll()` followed by batched writes can expose data loss if a later
 * batch fails. Listing and deleting inside one explicit transaction keeps the
 * old room intact unless every replacement batch commits.
 *
 * Only the old key names are needed, but `list()` cannot return names alone:
 * each key comes with its value, so one unbounded call would pull the room's
 * entire retained history into memory. The keys are therefore visited one row
 * per `list()`, and the sequence rows after a visited row are deleted by name
 * without being read. Deleting a name that is absent is harmless yet still a
 * lookup, so the batch grows (doubling, up to the platform ceiling) only while
 * every name in it existed and drops back to one otherwise; a sparse tail
 * then costs about as many lookups as it has rows.
 *
 * `ecell:` rows are jumped over in a single step and removed by the final
 * `list()`. Their values are short cell coordinates, so reading them together
 * is cheap, and their names are chosen by clients and may not come back from
 * storage as written (a lone surrogate is listed as U+FFFD), which makes a
 * listed `ecell:` name unusable as a cursor position.
 */
export async function replaceStorageEntriesBatched(
  storage: DurableObjectStorage,
  entries: Readonly<Record<string, unknown>>,
): Promise<void> {
  await storage.transaction(async (txn) => {
    let startAfter = '';
    let size = 1;
    for (;;) {
      const [first] = (await txn.list({ startAfter, limit: 1 })).keys();
      if (first === undefined) break;
      if (first.startsWith(STORAGE_KEYS.ecellPrefix)) {
        startAfter = AFTER_ECELL_KEYS;
      } else {
        const deleted = await txn.delete(keyBatchFrom(first, size));
        size = deleted === size ? Math.min(size * 2, DO_STORAGE_BATCH_KEYS) : 1;
        startAfter = first;
      }
    }
    const oldKeys = [...(await txn.list()).keys()];
    await deleteStorageKeysBatched(txn, oldKeys);
    await putStorageEntriesBatched(txn, entries);
  });
}

/**
 * Delete every key for which `shouldDelete(key)` returns true using bounded
 * paginated `list()` scans, without ever calling `deleteAll()`.
 *
 * Preserved keys remain durably stored across every batch so a crash at any
 * point cannot expose a window where they are absent.
 */
export async function deleteStorageKeysMatching(
  storage: BatchWipeStorage,
  shouldDelete: (key: string) => boolean,
  pageSize: number = DO_STORAGE_WIPE_LIST_BATCH,
  prefix?: string,
): Promise<void> {
  let startAfter: string | undefined;
  for (;;) {
    const opts: DurableObjectListOptions =
      prefix === undefined ? { limit: pageSize } : { limit: pageSize, prefix };
    if (startAfter !== undefined) opts.startAfter = startAfter;
    const page = await storage.list(opts);
    const keys = Array.from(page.keys());
    await deleteStorageKeysBatched(storage, keys.filter(shouldDelete));
    if (keys.length < pageSize) break;
    startAfter = keys[keys.length - 1];
  }
}
