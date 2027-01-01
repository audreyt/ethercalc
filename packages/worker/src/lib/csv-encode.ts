/**
 * Tiny CSV encoder — the inverse of `csv-parse.ts`. Turns the grid that
 * `exportGrid()` returns into the `.csv` download.
 *
 * Why a purpose-built encoder rather than importing a library:
 *   1. We only need the strict RFC 4180 subset that the sibling parser
 *      already accepts (LF terminators, double-quote escape for `"`, quote
 *      fields containing `,`/`"`/CR/LF).
 *   2. Staying free of side effects keeps the 100% Node coverage gate trivial.
 *
 * Round-trip invariant (enforced in the .node.test.ts): rows without
 * anything to defang come back from `parseCSV` as they went in.
 */
import { ExportWriter } from './export-writer.ts';

// A field is treated as a potential spreadsheet formula if it begins with one
// of these characters (OWASP CSV-injection guidance). Tab/CR are included
// because Excel/Sheets trim leading whitespace before evaluating the cell.
const CSV_INJECTION_LEAD = /^["\uFEFF]*[=+\-@\t\r]/;
// Non-comma consumers (`;`, `|`, tab, CR/LF) split inside quoted fields once
// quotes are no longer field-leading; guard any trigger preceded by those
// separators + optional quotes (including leading U+FEFF BOMs). The pattern
// also finds all remaining runs of quotes, so one pass can double them.
const CSV_INJECTION_INNER_OR_QUOTES =
  /[;|\t\r\n]("*)(?=\uFEFF*([=+\-@][^;|\t\r\n]*))|"+/g;
// Excel and SheetJS consume a first line `sep=<char>` as a delimiter directive.
const CSV_SEP_DIRECTIVE = /^[\s\ufeff]*sep=/i;
// Genuinely numeric values (incl. signed and scientific) are NOT formulas —
// neutralizing `-5` or `+3.14` would corrupt ordinary data, so they're exempt.
const CSV_NUMERIC = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// Readers strip a leading U+FEFF as a byte-order mark.
const CSV_LEADING_BOM = /^\uFEFF+/;

/** A matched run of quotes twice over, plus the single quote ahead of a trigger. */
function escapeMatch([match, quotes, rest]: RegExpExecArray): string {
  if (rest === undefined) return match + match;
  return match + quotes + (CSV_NUMERIC.test(rest) ? '' : "'");
}
// A saved download has no charset label: the reader chooses the decoding, and
// the quotes we emit protect a field only while they are read as ASCII. An
// escape sequence, a control code or one of HZ's `~` escapes can move a
// stateful reader (ISO-2022, HZ) off ASCII for the rest of the file; such a
// sequence also decodes to no text, so it masks the true start of a field.
// eslint-disable-next-line no-control-regex
const CSV_SHIFT = /\x1B[$-+\-./]*[@-Z]|[\x00-\x08\x0E-\x1F]|~(?:[{}]|\r?\n)/g;
const CSV_INJECTION_SHIFTED = new RegExp(`(?:${CSV_SHIFT.source})["\\t]*(?=[=+\\-@])`, 'g');
// UTF-8 misread as an 8-bit multibyte code page (932/936/949/950, EUC,
// GB18030) can end on a dangling lead byte that eats up to three bytes after
// it: a `"`, or the `,`/LF in front of a `"` that then opens a field. U+00A1-BF
// and U+00E1-FF encode as two bytes in A1-BF/C2-C3 and decode as one pair or
// two singles; they never start a misalignment, they can only prolong one.
const CSV_MISALIGNING = /[\x80-\xA0\xC0-\xE0\u0100-\uFFFF]/;
// eslint-disable-next-line no-control-regex
const CSV_SWALLOWED_QUOTE = /[^\x00-\x7F][^]{0,3}"/;
// Once a quote is lost, every comma or line break may begin a field that lasts
// until the next one. A signed number there is left alone, also when closers
// no formula can go on from, and further numbers, trail it (`[1,-2]`, `1,-2;3`).
const CSV_INJECTION_UNQUOTED =
  /[,\r\n]["\t]*(?=[=+\-@])(?![+-](?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?[ \t"]*(?:[\])};|][\])}";| \t\d.eE+-]*)?(?:[,\r\n]|$))/g;
/** First offset in `encoded` at which a reader may have lost track of the quotes. */
function quotesTrustedUntil(encoded: string): number {
  const shifted = encoded.search(CSV_SHIFT);
  const trusted = shifted === -1 ? encoded.length : shifted;
  const misaligned = encoded.search(CSV_MISALIGNING);
  if (misaligned === -1) return trusted;
  const swallowed = encoded.slice(misaligned).search(CSV_SWALLOWED_QUOTE);
  return swallowed === -1 ? trusted : Math.min(trusted, misaligned + swallowed);
}

/** Defang the triggers that stay mid-field only thanks to the field's CSV quotes. */
function neutralizeUnquoted(field: string): string {
  return field.replace(CSV_INJECTION_UNQUOTED, "$&'").replace(CSV_INJECTION_SHIFTED, "$&'");
}

/**
 * Write a single field, defanged against formula/DDE injection and quoted
 * per RFC 4180 if any of `,`, `"`, `\r`, or `\n` appear. When a field starts
 * with a formula-trigger character (looking past leading U+FEFF BOMs) and is
 * not a plain number, or is the first of the document and reads as a `sep=`
 * directive, prefix it with a single quote so spreadsheet apps render it as
 * literal text instead of evaluating formulas on download. Also quotes
 * triggers following `;`, `|`, tab, or line breaks.
 */
function writeField(out: ExportWriter, field: string, first: boolean, untrusted: boolean): void {
  const quote = /[",\r\n]/.test(field) ? '"' : '';
  if (untrusted) field = neutralizeUnquoted(field);
  const visible = field.replace(CSV_LEADING_BOM, '');
  const defang =
    (CSV_INJECTION_LEAD.test(visible) && !CSV_NUMERIC.test(visible)) ||
    (first && CSV_SEP_DIRECTIVE.test(field.replace(CSV_SHIFT, '')));
  out.write(defang ? `${quote}'` : quote);
  out.replace(field, CSV_INJECTION_INNER_OR_QUOTES, escapeMatch);
  out.write(quote);
}

/**
 * Encode a 2D grid of strings as a CSV document in UTF-8, each field
 * defanged, terminated by a trailing LF (matches what SocialCalc emits). An
 * empty grid yields an empty document.
 */
export function encodeSafeCSV(
  rows: readonly (readonly string[])[],
  out = new ExportWriter(),
): Uint8Array[] {
  let untrusted = false;
  let misaligned = false;
  let tail = '';
  rows.forEach((row, r) => {
    row.forEach((field, c) => {
      if (c) out.write(',');
      field = field.replace(/\0[\s\S]{0,4095}/g, slice => slice.split('\0').join(''));
      if (!untrusted) {
        const quote = /[",\r\n]/.test(field) ? '"' : '';
        const probe = tail + quote + field + quote + (c + 1 < row.length ? ',' : '\n');
        untrusted = quotesTrustedUntil(probe) < probe.length || (misaligned && CSV_SWALLOWED_QUOTE.test(probe));
        misaligned ||= CSV_MISALIGNING.test(probe);
        tail = probe.slice(-4);
      }
      writeField(out, field, r === 0 && c === 0, untrusted);
    });
    out.write('\n');
  });
  return out.chunks();
}

// Internal TSV conversion only: this must not alter formulas.
export function encodeCSVField(field: string): string {
  if (/[",\r\n]/.test(field)) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

export function encodeCSV(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return '';
  return rows.map((row) => row.map(encodeCSVField).join(',')).join('\n') + '\n';
}
