/**
 * Chunked snapshot storage for RoomDO.
 *
 * Cloudflare Durable Object storage rejects any single `put()` value
 * over 128 KiB. Most EtherCalc rooms have snapshots well under that
 * ceiling, but the legacy dump contains ~17 k rooms whose SocialCalc
 * save is 150 KiB–2 MB — large enough that the naive
 * `storage.put("snapshot", <str>)` path would fail with the opaque
 * `500 Internal Server Error` we hit during the 2026-04-21 production
 * migration (see AGENTS.md §14).
 *
 * Two layouts on disk:
 *
 *   - Legacy / small: one key `snapshot` → save string.
 *   - Chunked / large: one key `snapshot:meta` → `{chunks: N}` plus
 *     N keys `snapshot:chunk:<padSeq(i)>` → split UTF-8 pieces.
 *
 * Readers call {@link readSnapshot}, which tries the fast single-key
 * path first and falls back to reassembly. Writers call
 * {@link snapshotEntries} to get a plain-object shard of keys to merge
 * into whatever batched `storage.put(entries)` they're building.
 *
 * Chunk size is 100 KiB — leaves 28 KiB of headroom under 128 KiB for
 * JSON framing / encoding overhead when the same batch also carries
 * other large values (the margin is conservative; D1's limit-walking
 * behavior is documented sparsely).
 */

import {
  padSeq,
  STORAGE_KEYS,
  snapshotChunkKey,
} from '@ethercalc/shared/storage-keys';
import { getStorageValuesBatched } from './storage-batch.ts';
import { core } from './sheet-core.ts';

/** Max bytes per chunk — well under the 128 KiB DO-storage ceiling. */
export const SNAPSHOT_CHUNK_BYTES = 100 * 1024;
/** Defense-in-depth cap for chunk-upload metadata (about 200 MiB). */
export const MAX_SNAPSHOT_CHUNKS = 2_048;
/**
 * UTF-8 ceiling for any snapshot a client gets stored, as a whole save or as
 * the result of a command batch. It equals the 25 MiB request-body cap, but
 * that cap says nothing about the save a request ends up storing: a range
 * fill or a run of edits multiplies its payload, an import expands shared
 * strings and computed values, invalid UTF-8 grows when decoded, and a
 * template copy carries no request body at all.
 */
export const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024;

/**
 * Key prefix for the `exportUnsaved()` text, stored in pieces by the command
 * that stores the snapshot. With both, a room can rebuild a sheet that it
 * could not keep in memory.
 */
export const UNSAVED_PREFIX = 'unsaved:';
/** Enough for the largest sheet with every cell blank and locked. */
export const MAX_UNSAVED_CHARS = 4 * 1024 * 1024;

/** Shape of the `snapshot:meta` value when chunking is in use. */
export interface SnapshotMeta {
  /** Number of `snapshot:chunk:<i>` entries, 1-based count. */
  readonly chunks: number;
  /** Exact UTF-8 byte length of the assembled snapshot, when recorded. */
  readonly bytes?: number;
}

function isValidSnapshotMeta(value: unknown): value is SnapshotMeta {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('chunks' in value) ||
    !Number.isSafeInteger(value.chunks) ||
    (value.chunks as number) < 1 ||
    (value.chunks as number) > MAX_SNAPSHOT_CHUNKS
  ) {
    return false;
  }
  if (
    'bytes' in value &&
    value.bytes !== undefined &&
    (!Number.isSafeInteger(value.bytes) || (value.bytes as number) < 0)
  ) {
    return false;
  }
  return true;
}

/**
 * Check whether the room has any snapshot at all, under either
 * layout, without paying to reassemble the chunked form. Used by
 * `/_exists/:room` where the answer is just a boolean.
 */
export async function hasSnapshot(
  storage: DurableObjectStorage,
): Promise<boolean> {
  const keys = [STORAGE_KEYS.snapshot, STORAGE_KEYS.snapshotMeta];
  const got = await storage.get<unknown>(keys);
  return (
    typeof got.get(STORAGE_KEYS.snapshot) === 'string' ||
    got.get(STORAGE_KEYS.snapshotMeta) !== undefined
  );
}

/**
 * Read the room's snapshot, reassembling from chunks when present.
 * Returns `null` when no snapshot exists under either layout — the
 * caller distinguishes "empty room" from "never seeded".
 */
export async function readSnapshot(
  storage: DurableObjectStorage,
): Promise<string | null> {
  // Fast path: single-key snapshot (small room or legacy DO).
  const single = await storage.get<string>(STORAGE_KEYS.snapshot);
  if (typeof single === 'string') return single;
  // Chunked path: meta tells us how many pieces to fetch.
  const meta = await storage.get<unknown>(STORAGE_KEYS.snapshotMeta);
  if (meta === undefined || meta === null) return null;
  if (!isValidSnapshotMeta(meta)) {
    throw new Error('invalid snapshot chunk metadata');
  }
  const keys: string[] = [];
  for (let i = 0; i < meta.chunks; i++) keys.push(snapshotChunkKey(i));
  const got = await getStorageValuesBatched<string>(storage, keys);
  const parts: string[] = [];
  for (let i = 0; i < meta.chunks; i++) {
    const k = snapshotChunkKey(i);
    const part = got.get(k);
    // A missing chunk would silently corrupt the save — fail loud.
    if (typeof part !== 'string') {
      throw new Error(`snapshot chunk ${i} missing under key ${k}`);
    }
    parts.push(part);
  }
  return parts.join('');
}

/**
 * One formula cell in a save, split into the text up to its cached result,
 * that result (type and value), the formula with its read-only marker, and
 * the error text of the result.
 */
const FORMULA_CELL =
  /(\ncell:[A-Z]+\d+:vtf:)([^:\n]*:[^:\n]*)(:[^:\n]*(?::ro:yes)?)(:e:[^:\n]*)?/g;
/** How the engine saves a formula whose text went over its budget. */
const LIMIT_RESULT = 'e#VALUE!:0';
const LIMIT_RESULT_ERROR = ':e:Formula exceeds resource limits';

interface FormulaResult {
  readonly offset: number;
  readonly bytes: number;
  readonly isError: boolean;
}

function formulaResults(save: string): FormulaResult[] {
  return Array.from(save.matchAll(FORMULA_CELL), (cell) => ({
    offset: cell.index,
    bytes: utf8Bytes(cell[2]! + (cell[4] ?? '')),
    isError: cell[2]!.startsWith('e'),
  }));
}

function totalBytes(results: readonly FormulaResult[]): number {
  return results.reduce((total, result) => total + result.bytes, 0);
}

/**
 * What a command batch may store in place of the `stored` snapshot: `next`,
 * a trimmed copy of it, or `null` when it is too large. Rooms already over
 * {@link MAX_SNAPSHOT_BYTES} (chunked migrations, edits that predate the
 * ceiling) stay editable, but can no longer grow.
 *
 * On a `linked` sheet the formula results repeat what other rooms contain,
 * and whoever writes those rooms needs no access to this one. Such a batch is
 * therefore refused over the remainder of the save alone. To make the save
 * fit, every long error and then the longest values, one by one, are stored
 * as the limit error. A result that is no longer than that error stays, as it
 * does in a recalculation, so the save may end up over the ceiling by up to
 * that much per formula; the sheet's own content can never grow into the
 * excess.
 */
export function fitSnapshotToSizeLimit(
  next: string,
  stored: string | null,
  linked: boolean,
): string | null {
  const bytes = utf8Bytes(next);
  if (bytes <= MAX_SNAPSHOT_BYTES) return next;
  const storedBytes = utf8Bytes(stored ?? '');
  const results = formulaResults(next);
  const ownBytes = bytes - totalBytes(results);
  if (
    ownBytes > MAX_SNAPSHOT_BYTES &&
    ownBytes > storedBytes - totalBytes(formulaResults(stored ?? ''))
  ) {
    return null;
  }
  let excess = bytes - Math.max(MAX_SNAPSHOT_BYTES, storedBytes);
  if (excess <= 0) return next;
  if (!linked) return null;

  const limitBytes = LIMIT_RESULT.length + LIMIT_RESULT_ERROR.length;
  const longest = results
    .filter((result) => result.bytes > limitBytes)
    .sort((a, b) => Number(b.isError) - Number(a.isError) || b.bytes - a.bytes);
  const replaced = new Set<number>();
  for (const result of longest) {
    if (!result.isError && excess <= 0) break;
    replaced.add(result.offset);
    excess -= result.bytes - limitBytes;
  }
  return next.replace(
    FORMULA_CELL,
    (cell: string, head: string, _result, formula: string, _error, offset: number) =>
      replaced.has(offset) ? head + LIMIT_RESULT + formula + LIMIT_RESULT_ERROR : cell,
  );
}

export function isSnapshotWithinSizeLimit(next: string, stored: string | null): boolean {
  if (next.length > snapshotSizeLimit(stored)) return false;
  const bytes = utf8Bytes(next);
  // Only encode the previous snapshot if the normal ceiling was crossed.
  const previous = bytes > MAX_SNAPSHOT_BYTES && stored !== null ? utf8Bytes(stored) : 0;
  return core.fits(previous, bytes, MAX_SNAPSHOT_BYTES);
}

/** Bound code units before encoding, independently of the UTF-8 ceiling. */
export function snapshotSizeLimit(stored: string | null): number {
  return Math.max(MAX_SNAPSHOT_BYTES, stored?.length ?? 0);
}

/** Cell properties whose text goes into a save every time they are set. */
const CELL_TEXT_KEYS = ['datavalue', 'valuetype', 'errors', 'comment', 'cssc', 'csss', 'mod'];

/**
 * Whether the text held by `cells` could still fit a save under that ceiling.
 * Cells filled from a single value all point at one string, and the serializer
 * writes it out again for each of them, so ask this before creating the save.
 */
export function isCellTextWithinSizeLimit(
  cells: Readonly<Record<string, unknown>>,
  stored: string | null,
): boolean {
  let chars = 0;
  const count = (text: unknown): void => {
    if (typeof text === 'string') chars += text.length;
  };
  for (const cell of Object.values(cells) as Record<string, unknown>[]) {
    for (const key of CELL_TEXT_KEYS) count(cell[key]);
    // A formula left behind on a cell that now holds a plain value is not saved.
    if (cell['datatype'] === 'f' || cell['datatype'] === 'c') count(cell['formula']);
  }
  if (chars <= MAX_SNAPSHOT_BYTES) return true;
  return chars <= snapshotSizeLimit(stored);
}

/**
 * Produce snapshot-related key-value entries for callers to store with the
 * platform-sized batch helpers. This function does not perform I/O.
 *
 * For snapshots ≤ {@link SNAPSHOT_CHUNK_BYTES}, returns `{snapshot: …}`.
 * For larger, returns `{snapshot:meta: {chunks, bytes}, snapshot:chunk:<i>: …}`.
 *
 * Empty-snapshot contract: the caller decides whether to call this at
 * all. Passing `""` produces an entries map with the single-key form
 * (storing an empty string), which mirrors the behavior of the
 * pre-chunking code path.
 */
export function snapshotEntries(snapshot: string): Record<string, unknown> {
  const bytes = utf8Bytes(snapshot);
  if (bytes <= SNAPSHOT_CHUNK_BYTES) {
    return { [STORAGE_KEYS.snapshot]: snapshot };
  }
  const chunks = chunkString(snapshot, SNAPSHOT_CHUNK_BYTES);
  // Defense in depth only: `#postSnapshotChunk` already refuses uploads
  // declaring more than MAX_SNAPSHOT_CHUNKS chunks, and RoomDO holds the
  // saves a client causes (command batches, uploads, imports, copies) to
  // `isSnapshotWithinSizeLimit`, so no client input reaches 200 MiB; operator
  // seeds are not held to that limit. The chunker is O(n) over code units;
  // this guard is a hard ceiling, not a performance hot path.
  /* istanbul ignore next -- @preserve: unreachable below the upload caps */
  if (chunks.length > MAX_SNAPSHOT_CHUNKS) {
    throw new RangeError('snapshot exceeds chunk limit');
  }
  const out: Record<string, unknown> = {
    [STORAGE_KEYS.snapshotMeta]: {
      chunks: chunks.length,
      bytes,
    } satisfies SnapshotMeta,
  };
  for (let i = 0; i < chunks.length; i++) {
    out[snapshotChunkKey(i)] = chunks[i];
  }
  return out;
}

/**
 * Storage entries holding `unsaved` in pieces (no entries when it is null),
 * plus the keys left over from a longer earlier text that the new pieces do
 * not replace and that the caller therefore has to delete.
 */
export async function unsavedEntries(
  storage: DurableObjectStorage,
  unsaved: string | null,
): Promise<{ entries: Record<string, string>; stale: string[] }> {
  const chunks = unsaved === null ? [] : chunkString(unsaved, SNAPSHOT_CHUNK_BYTES);
  const key = (i: number): string => UNSAVED_PREFIX + padSeq(i);
  const leftover = await storage.list({ prefix: UNSAVED_PREFIX, start: key(chunks.length) });
  return {
    entries: Object.fromEntries(chunks.map((chunk, i) => [key(i), chunk])),
    stale: [...leftover.keys()],
  };
}

/**
 * Return the full list of storage keys that belong to a snapshot
 * under EITHER layout, so callers that don't do a full `deleteAll()`
 * can selectively remove the old shape before writing a new one.
 * Accepts the prior meta object (from `readMeta`) so the chunk count
 * is known without another round-trip.
 */
export async function readSnapshotMeta(
  storage: DurableObjectStorage,
): Promise<SnapshotMeta | null> {
  const meta = await storage.get<unknown>(STORAGE_KEYS.snapshotMeta);
  if (meta === undefined || meta === null) return null;
  if (!isValidSnapshotMeta(meta)) {
    throw new Error('invalid snapshot chunk metadata');
  }
  return meta;
}

/**
 * Split a string into UTF-8 byte-bounded chunks without splitting
 * multi-byte code points. `String.prototype.slice` can leave a high
 * surrogate at the end of one chunk and its pair at the start of the
 * next — that's the behavior we want for JS strings (which are UTF-16)
 * because concat reassembles byte-for-byte. To bound UTF-8 bytes without
 * allocating one `TextEncoder` result per scalar, scan code units, account for
 * each scalar's encoded width, and slice only at chunk boundaries.
 */
function chunkString(s: string, maxBytes: number): string[] {
  const out: string[] = [];
  let start = 0;
  let index = 0;
  let currentBytes = 0;

  while (index < s.length) {
    const code = s.charCodeAt(index);
    let scalarBytes: number;
    let codeUnits = 1;
    if (code <= 0x7f) {
      scalarBytes = 1;
    } else if (code <= 0x7ff) {
      scalarBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < s.length) {
      const next = s.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        scalarBytes = 4;
        codeUnits = 2;
      } else {
        // TextEncoder replaces an unpaired surrogate with U+FFFD (3 bytes).
        scalarBytes = 3;
      }
    } else {
      // Three-byte BMP scalar or an unpaired low/final high surrogate.
      scalarBytes = 3;
    }

    if (currentBytes + scalarBytes > maxBytes && index > start) {
      out.push(s.slice(start, index));
      start = index;
      currentBytes = 0;
    }
    currentBytes += scalarBytes;
    index += codeUnits;
  }

  // Empty input yields one empty chunk (`slice(0)` of `''`). Non-empty input
  // always leaves `start` on the final incomplete chunk, including when the
  // whole string fits in one piece (`start === 0`).
  out.push(s.slice(start));
  return out;
}

/**
 * UTF-8 byte length of a string. Uses `TextEncoder` (available in
 * workerd, Bun, and Node ≥ 16) rather than `Buffer.byteLength` so the
 * same code path runs inside the DO, where `Buffer` is only available
 * via the `nodejs_compat` flag.
 */
export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).byteLength;
}
