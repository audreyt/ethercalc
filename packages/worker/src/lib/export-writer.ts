/**
 * Collects the body of a text export (`csv`, `csv.json`, `md`) as chunks of
 * UTF-8.
 *
 * Two things make a plain string pipeline unsafe here. A global
 * `String.prototype.replace` remembers all of its matches until it is done,
 * and a document put together with `join` sits on the V8 heap in several
 * copies. When either runs out of room the process dies; nothing is thrown.
 * So cell text is escaped one match at a time, and what has been written
 * moves off the heap one chunk at a time.
 */
import { ExportSizeError } from '@ethercalc/socialcalc-headless';

/**
 * How many characters escaping may add to a single export. Markdown can turn
 * one cell character into seven, JSON into six, CSV into two. The cell text
 * itself costs nothing, so big rooms of ordinary text keep exporting.
 */
export const MAX_EXPORT_ESCAPE_CHARS = 64 * 1024 * 1024;

const CHUNK_CHARS = 64 * 1024;

export class ExportWriter {
  readonly #chunks: Uint8Array[] = [];
  #pending = '';
  #escapeBudget: number;

  constructor(escapeBudget = MAX_EXPORT_ESCAPE_CHARS) {
    this.#escapeBudget = escapeBudget;
  }

  /** Append `text` unchanged. It may not stop halfway through a surrogate pair. */
  write(text: string): void {
    this.#pending += text;
    if (this.#pending.length >= CHUNK_CHARS) this.#flush();
  }

  /**
   * Append `text`, putting what `replacer` returns in place of each match of
   * the global `pattern`. Throws `ExportSizeError` when the replacements have
   * added more than the budget allows.
   */
  replace(text: string, pattern: RegExp, replacer: (match: RegExpExecArray) => string): void {
    let at = 0;
    for (const match of text.matchAll(pattern)) {
      const replacement = replacer(match);
      this.#escapeBudget -= replacement.length - match[0].length;
      if (this.#escapeBudget < 0) throw new ExportSizeError();
      this.write(text.slice(at, match.index) + replacement);
      at = match.index + match[0].length;
    }
    this.write(text.slice(at));
  }

  /** All that has been written up to now. */
  chunks(): Uint8Array[] {
    if (this.#pending) this.#flush();
    return this.#chunks;
  }

  #flush(): void {
    this.#chunks.push(new TextEncoder().encode(this.#pending));
    this.#pending = '';
  }
}

// The characters `JSON.stringify` writes as an escape: the quote, the
// backslash, control characters, and a surrogate that has no partner.
const JSON_ESCAPED =
  // eslint-disable-next-line no-control-regex
  /["\\\x00-\x1f]{1,1024}|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** The UTF-8 bytes of `JSON.stringify(grid)`. */
export function encodeGridJSON(
  grid: readonly (readonly string[])[],
  out = new ExportWriter(),
): Uint8Array[] {
  out.write('[');
  grid.forEach((row, r) => {
    out.write(r ? ',[' : '[');
    row.forEach((cell, c) => {
      out.write(c ? ',"' : '"');
      out.replace(cell, JSON_ESCAPED, ([run]) => JSON.stringify(run).slice(1, -1));
      out.write('"');
    });
    out.write(']');
  });
  out.write(']');
  return out.chunks();
}
