/**
 * CSV helpers for the Room HTTP layer.
 *
 * - `csvToSocialCalc` converts a CSV string to a SocialCalc save string by
 *   delegating to the `csvToSave` wrapper in `@ethercalc/socialcalc-headless`,
 *   which calls `SocialCalc.ConvertOtherFormatToSave(csv, 'csv')`. This is
 *   the same entry point the legacy `src/main.ls` used via the `J` library
 *   (J.utils.to_socialcalc produces an object keyed by sheet name — we only
 *   consume the primary sheet here, matching the legacy `for k, save of …`
 *   first-iteration behavior).
 *
 * - `tsvToSocialCalc` is the tab-separated counterpart of `csvToSocialCalc`.
 *
 * - `decodeDoubleEncoded` reproduces the `text/x-ethercalc-csv-double-encoded`
 *   round-trip (§7 item 4 in AGENTS.md): UTF-8 decode → Latin-1 encode →
 *   UTF-8 decode. Legacy did this via `iconv-lite` (Node-only); we use the
 *   platform `TextDecoder('latin1')` / `TextEncoder` which is available in
 *   both workerd and Node 20+.
 */
import {
  csvToSave,
  FormulaTextLimitError,
  MAX_SHEET_FORMULA_CHARS,
} from '@ethercalc/socialcalc-headless';
import { dropSheetReferences, ImportArchiveTooLargeError } from './xlsx-import.ts';
import { encodeCSV } from './csv-encode.ts';
import { parseCSV } from './csv-parse.ts';

/**
 * Convert a CSV string to a SocialCalc save string.
 *
 * SocialCalc's CSV parser ends a record only at LF or CRLF and keeps a lone
 * CR as field data, whereas `enforceTextImportLimits` also ends one at a
 * lone CR. Normalize line endings first so the engine builds the sheet the
 * size preflight measured; otherwise CR-separated records are counted as
 * many narrow rows but parsed as a single wide one. The other converter,
 * `csvToLoadClipboardCommand` (`POST /_/:room`), has to do the same.
 */
export function csvToSocialCalc(csv: string, isPrivate = false): string {
  try {
    return csvToSave(
      csv.replace(/\r\n?/g, '\n'),
      isPrivate ? (save) => dropSheetReferences(save) : undefined,
    );
  } catch (err) {
    if (err instanceof FormulaTextLimitError) {
      throw new ImportArchiveTooLargeError(csv.length, MAX_SHEET_FORMULA_CHARS);
    }
    throw err;
  }
}

/**
 * Convert a TSV string to a SocialCalc save string.
 *
 * In TSV only a tab separates fields and a `"` is quoting only when it is the
 * first character of a field, so writers emit commas and later quotes bare.
 * SocialCalc's CSV parser treats both as syntax wherever they appear, which
 * would let the middle of a field begin a new cell (and a cell beginning with
 * `=` is stored as a formula). Split on tabs here and hand SocialCalc a CSV
 * in which each TSV field is exactly one field, quoted where CSV needs it.
 * Line endings are normalized first, for the reason given on
 * `csvToSocialCalc`.
 */
export function tsvToSocialCalc(tsv: string, isPrivate = false): string {
  return csvToSocialCalc(encodeCSV(parseCSV(tsv.replace(/\r\n?/g, '\n'), '\t')), isPrivate);
}

/**
 * Re-encode a UTF-8 → Latin-1 → UTF-8 double-encoded body. Equivalent to
 * the legacy `iconv-lite` triple-step.
 */
export function decodeDoubleEncoded(bytes: Uint8Array): string {
  const first = new TextDecoder('utf-8').decode(bytes);
  const latin1Bytes = new Uint8Array(first.length);
  for (let i = 0; i < first.length; i++) {
    // Latin-1 is a strict subset of Unicode up to U+00FF; code points above
    // that never survived the original round-trip either (legacy would have
    // produced the same replacement character). Mask to 8 bits.
    latin1Bytes[i] = first.charCodeAt(i) & 0xff;
  }
  return new TextDecoder('utf-8').decode(latin1Bytes);
}
