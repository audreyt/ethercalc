/**
 * Size-bounded JSON for SocialCalc's live cell objects, as served by
 * `/_do/cells`, `/_do/cells/:coord` and `/_do/sheet-data`.
 *
 * The command, sheet and snapshot limits only measure the save. The sheet in
 * memory carries more than the save does — blank cells with their comments
 * and attributes, the old `formula` of a cell that was set back to a value —
 * and a ranged command gives the same string to every cell of its range, so
 * a few kilobytes of commands can turn into hundreds of megabytes of JSON.
 */

import { MAX_SHEET_CELLS } from './command-limits.ts';

/** Hard ceiling of a reply, in UTF-8 bytes; the HTML export ends at the same size. */
export const MAX_CELLS_JSON_BYTES = 64 * 1024 * 1024;

/**
 * UTF-8 bytes a reply may take when the room's save has `saveBytes`. The
 * first term pays the keys and punctuation of a full sheet (roughly 110
 * bytes per cell, blank cells included); the second pays for what the save
 * holds, which JSON can spell out longer: a style index in up to 3.3 times
 * its saved size, a quote or a tab in twice.
 */
export function cellsJsonLimit(saveBytes: number): number {
  return Math.min(MAX_CELLS_JSON_BYTES, MAX_SHEET_CELLS * 128 + saveBytes * 4);
}

/**
 * The caches the engine hangs on each cell. Recalculation stores a formula's
 * tokens in `parseinfo`: one `{text,type,opcode}` object (~34 bytes of JSON)
 * per token, where a token may be one character. An HTML export, including
 * one that is refused, stores each cell's formatted text in `displaystring`,
 * repeating per cell a value format the save holds once. Neither is cell
 * data: they are never saved, do not exist until this instance recalculates
 * or renders, and are rebuilt whenever needed.
 */
function isCacheKey(key: string): boolean {
  return key === 'parseinfo' || key === 'displaystring';
}

/** UTF-8 length `JSON.stringify(text)` would have, without building it. */
function quotedBytes(text: string): number {
  let bytes = 2;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i)!;
    if (code < 0x20) {
      // Only `\b`, `\t`, `\n`, `\f` and `\r` have a short escape; the rest is `\u00XX`.
      bytes += code >= 0x08 && code <= 0x0d && code !== 0x0b ? 2 : 6;
    } else if (code < 0x80) {
      bytes += code === 0x22 || code === 0x5c ? 2 : 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code <= 0xffff) {
      // A surrogate without its partner is written as `\uDXXX`.
      bytes += code >= 0xd800 && code <= 0xdfff ? 6 : 3;
    } else {
      bytes += 4;
      i++;
    }
  }
  return bytes;
}

/**
 * Takes the JSON size of `value` off `budget` and returns the rest; a
 * negative result means it does not fit. Each non-empty object or array is
 * charged one byte too many, never one too few.
 */
function charge(value: unknown, budget: number): number {
  if (typeof value === 'string') return value.length > budget ? -1 : budget - quotedBytes(value);
  if (typeof value === 'boolean' || Number.isFinite(value)) return budget - String(value).length;
  if (value === null || typeof value !== 'object') return budget - 'null'.length;
  let left = budget - 2;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && left >= 0; i++) left = charge(value[i], left - 1);
    return left;
  }
  for (const key in value) {
    if (left < 0) break;
    const member = (value as Record<string, unknown>)[key];
    if (member === undefined || isCacheKey(key) || (key === 'unlocked' && member === false)) continue;
    left = charge(member, left - quotedBytes(key) - 2);
  }
  return left;
}

/**
 * The JSON of `body` with the cell caches left out, or null when it would be
 * longer than `limit` UTF-8 bytes. Counting comes first and allocates
 * nothing, so a refusal never builds any part of the reply.
 */
export function cellsJson(body: unknown, limit: number): string | null {
  if (charge(body, limit) < 0) return null;
  return JSON.stringify(body, (key, value: unknown) => (isCacheKey(key) || (key === 'unlocked' && value === false) ? undefined : value));
}
