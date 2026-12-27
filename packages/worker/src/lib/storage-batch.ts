/** Cloudflare's asynchronous Durable Object storage multi-key ceiling. */
export const DO_STORAGE_BATCH_KEYS = 128;

type BatchReader = Pick<DurableObjectStorage, 'get'>;
type BatchWriter = Pick<DurableObjectTransaction, 'put' | 'delete'>;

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
  storage: BatchWriter,
  entries: Readonly<Record<string, unknown>>,
): Promise<void> {
  for (const slice of batches(Object.entries(entries))) {
    await storage.put(Object.fromEntries(slice));
  }
}

/** Delete any number of keys in platform-sized batches. */
export async function deleteStorageKeysBatched(
  storage: BatchWriter,
  keys: readonly string[],
): Promise<void> {
  for (const slice of batches(keys)) {
    await storage.delete(slice);
  }
}

/**
 * Atomically replace a Durable Object's complete key-value state.
 *
 * `deleteAll()` followed by batched writes can expose data loss if a later
 * batch fails. Listing and deleting inside one explicit transaction keeps the
 * old room intact unless every replacement batch commits.
 */
export async function replaceStorageEntriesBatched(
  storage: DurableObjectStorage,
  entries: Readonly<Record<string, unknown>>,
): Promise<void> {
  await storage.transaction(async (txn) => {
    const oldKeys = [...(await txn.list()).keys()];
    await deleteStorageKeysBatched(txn, oldKeys);
    await putStorageEntriesBatched(txn, entries);
  });
}
