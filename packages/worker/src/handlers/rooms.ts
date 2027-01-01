/**
 * Phase 5 room HTTP handlers (body classification + decode logic). The Hono
 * glue in `src/routes/rooms.ts` wraps these with DO dispatch and response
 * shaping; the pure functions here are 100% coverage-gated.
 *
 * Body content types accepted by PUT `/_/:room` and POST `/_` (per §6.1):
 *   - `application/json`                           → JSON `{snapshot: string}`
 *   - `text/x-socialcalc`                          → raw SocialCalc save text
 *   - `text/plain`                                 → treat like `text/x-socialcalc`
 *                                                   (legacy fallback when no
 *                                                   content-type matches — see
 *                                                   src/main.ls:329-330)
 *   - `text/csv`                                   → CSV converted via csvToSave
 *   - `text/x-ethercalc-csv-double-encoded`        → same, after UTF-8→Latin-1→UTF-8
 *   - `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`
 *   - `application/vnd.oasis.opendocument.spreadsheet`
 *                                                   → deferred to Phase 8
 *                                                   (501 `xlsx import lands
 *                                                   in Phase 8`)
 */
import { csvToSocialCalc, decodeDoubleEncoded } from '../lib/csv.ts';
import { enforceTextImportLimits } from '../lib/multi-sheet-import.ts';
import { dropSheetReferences } from '../lib/xlsx-import.ts';

/** The two types of payload this layer understands. */
export type DecodedBody =
  | { readonly kind: 'save'; readonly snapshot: string }
  // Retained for POST `/_/:room` — bulk xlsx on POST is deferred; PUT
  // handles it directly below via `xlsxToSave`.
  | { readonly kind: 'xlsx-deferred' }
  | { readonly kind: 'empty' };

/**
 * Classify a raw request body into a DecodedBody. `contentType` should be
 * the raw header value (or empty string); `bytes` is the read body. JSON
 * bodies are parsed here and asserted to contain a `snapshot` string — a
 * malformed payload produces `{kind: 'empty'}`, matching the legacy
 * `cb snapshot if snapshot` guard in src/main.ls:348-349.
 */
export function classifyRequestBody(
  contentType: string,
  bytes: Uint8Array,
  isPrivate = false,
  ownRoom?: string,
): DecodedBody {
  const xlsxMimes: readonly string[] = [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.oasis.opendocument.spreadsheet',
  ];
  const ct = contentType.split(';')[0]!.trim().toLowerCase();
  if (xlsxMimes.includes(ct)) {
    if (bytes.byteLength === 0) return { kind: 'empty' };
    return { kind: 'xlsx-deferred' };
  }
  if (ct === 'application/json') {
    try {
      const text = new TextDecoder('utf-8').decode(bytes);
      const parsed = JSON.parse(text) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        'snapshot' in (parsed as Record<string, unknown>) &&
        typeof (parsed as Record<string, unknown>).snapshot === 'string'
      ) {
        const rawSnapshot = (parsed as { snapshot: string }).snapshot;
        return {
          kind: 'save',
          snapshot: isPrivate ? dropSheetReferences(rawSnapshot, ownRoom) : rawSnapshot,
        };
      }
    } catch {
      /* fall through to empty */
    }
    return { kind: 'empty' };
  }
  if (ct === 'text/x-ethercalc-csv-double-encoded') {
    const csv = decodeDoubleEncoded(bytes);
    enforceTextImportLimits(new TextEncoder().encode(csv), 'csv');
    return { kind: 'save', snapshot: csvToSocialCalc(csv, isPrivate) };
  }
  if (ct === 'text/csv') {
    enforceTextImportLimits(bytes, 'csv');
    const csv = new TextDecoder('utf-8').decode(bytes);
    return { kind: 'save', snapshot: csvToSocialCalc(csv, isPrivate) };
  }
  // `text/x-socialcalc`, `text/plain`, and anything else — treat as raw
  // SocialCalc save text. The legacy server also falls back to
  // `ConvertOtherFormatToSave(csv, 'csv')` for unknown bodies via `J`'s
  // to_socialcalc path, but for Phase 5 we mirror only the well-known
  // content-types. Future phases can add more fallback paths.
  if (bytes.byteLength === 0) return { kind: 'empty' };
  const rawSave = new TextDecoder('utf-8').decode(bytes);
  return {
    kind: 'save',
    snapshot: isPrivate ? dropSheetReferences(rawSave, ownRoom) : rawSave,
  };
}

/**
 * The room a JSON `POST /_` body names, if any. Synchronous on purpose: the
 * parsed body is attacker-shaped and can take 25 times its size in memory, so
 * only the name may outlive this call. A caller that parsed inline would keep
 * the whole tree reachable across its `await`s, once per request in flight.
 */
export function requestedRoom(
  contentType: string,
  bytes: Uint8Array,
): string | undefined {
  if (contentType.split(';')[0]!.trim().toLowerCase() !== 'application/json') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes)) as {
      room?: unknown;
    };
    return typeof parsed.room === 'string' && parsed.room.length > 0
      ? parsed.room
      : undefined;
  } catch {
    // `classifyRequestBody` handles bad JSON.
    return undefined;
  }
}
