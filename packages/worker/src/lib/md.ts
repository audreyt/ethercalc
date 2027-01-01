/**
 * Markdown renderer for `/_/:room/md` exports.
 *
 * Decision (see FINDINGS in agent report): we produce a simple GFM table
 * rather than porting the legacy `j` library's `to_md`. Reasons:
 *
 *  1. `j` relies on Node `Buffer` + sync fs IO (§7 item 3 in AGENTS.md) —
 *     bringing it into the Worker bundle would pull several deprecated
 *     dependencies and the nodejs_compat shims are subtly lossy for its
 *     ODS import path.
 *  2. GFM tables are the de-facto markdown spreadsheet format (Matter, Pandoc,
 *     Obsidian, GitHub all render them). The legacy `j` output was an
 *     idiosyncratic pipe-separated grid without the GFM separator row, which
 *     most readers actually render worse.
 *  3. Keeping it pure means we can hit 100% coverage and never need a fake
 *     DOM / Node runtime in tests.
 *
 * This is a §13 Q1 "sensible fix" — the output format changed but the
 * `Content-Type: text/x-markdown` is preserved and the data content is
 * unchanged (every cell value shows up in the same grid position).
 *
 * The grid passed in is what `exportGrid()` returns. Each row is rendered
 * as `| a | b | c |`, with a GFM separator after the first row.
 */

import { ExportWriter } from './export-writer.ts';

/**
 * Everything a GFM table cell needs escaped to stay inert text. In addition to
 * structural table escapes, HTML delimiters, link brackets, emphasis marks and
 * braces are encoded so attacker-controlled cells cannot become active HTML,
 * links, remote images, formatting, or MDX/template expressions when the
 * downloaded Markdown is rendered by a permissive consumer.
 *
 * `$` starts a math span, whose body goes to TeX unescaped, and TeX reads
 * `^^5c` as a backslash, so both are escaped. `^` is needed even so: the
 * `\[`…`\]` and `\\(`…`\\)` emitted here are math delimiters in some readers.
 *
 * GFM also links bare `scheme://`, `www.` and `user@host` text (autolink
 * literals). Neither a backslash nor an entity prevents that in every reader
 * (remark-gfm looks for them again after decoding both), so the sequence is
 * split with an invisible `<wbr/>` instead; it is self-closing so MDX accepts
 * it too.
 *
 * Terminal viewers send control characters on as commands: OSC 8 makes a link,
 * OSC 52 writes the clipboard. They also decode numeric entities, so each C0,
 * DEL and C1 control other than tab is swapped for U+FFFD, not encoded.
 */
const CELL_SPECIAL =
  /[&<>{}\\|`[\]*_~$^\n]|\r\n?|\/(?<=:\/)(?=\/)|\.(?<=www\.)|@(?<=\S@)|(?!\t)\p{Cc}/giu;

/** The matches that get more than a backslash put in front of them. */
const CELL_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '{': '&#123;',
  '}': '&#125;',
  '/': '<wbr/>/',
  '.': '<wbr/>.',
  '@': '<wbr/>@',
  '\r\n': '<br>',
  '\n': '<br>',
  '\r': '<br>',
};

/**
 * Render a 2D grid as a GFM table, encoded as UTF-8. Empty grids produce an
 * empty body (matches the legacy contract for empty rooms).
 *
 * Rows shorter than the first row are padded with empty cells; longer rows
 * are truncated. This is the same normalization CSV parsers do and keeps
 * the table valid (a mis-aligned row renders as plain text, which would be
 * confusing).
 */
export function renderMarkdownTable(
  grid: readonly (readonly string[])[],
  out = new ExportWriter(),
): Uint8Array[] {
  const width = grid.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) return out.chunks();

  grid.forEach((row, r) => {
    out.write(r ? '\n|' : '|');
    for (let i = 0; i < width; i++) {
      out.write(' ');
      out.replace(row[i] ?? '', CELL_SPECIAL, ([special]) => CELL_ESCAPES[special] ?? (/\p{Cc}/u.test(special) ? '\uFFFD' : `\\${special}`));
      out.write(' |');
    }
    if (r === 0) out.write(`\n|${' --- |'.repeat(width)}`);
  });
  return out.chunks();
}
