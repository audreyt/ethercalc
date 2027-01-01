import { HtmlSizeError } from '@ethercalc/socialcalc-headless';
import { decodeHTMLAttribute } from 'entities';

/**
 * HTML-export sanitisation policy (defence-in-depth for `/:room.html`).
 *
 * SocialCalc emits `valueformat===text-html` cells verbatim into the export
 * `<table>` (the same render sink the live editor uses). The export response
 * already carries a strict `Content-Security-Policy` (see
 * `routes/exports.ts`), but the CSP only protects user agents that honour it
 * and only when the document is loaded top-level — a downloaded `.html`
 * opened from disk, or an embed in a context that strips response headers,
 * sees no CSP. So we ALSO strip the dangerous markup from the bytes before
 * they leave the worker, using Cloudflare's native `HTMLRewriter` in the
 * route layer. The CSP stays as the outer layer.
 *
 * This module is the PURE policy — the element/attribute decision rules —
 * so it is fully Node-testable and coverage-gated. The `HTMLRewriter`
 * wiring that consumes it lives in `routes/exports.ts` (workerd-only,
 * istanbul-ignored). Keeping the predicates here means the security-relevant
 * decisions are unit-tested rather than hidden inside an uncovered route.
 *
 * Why strip rather than escape: `text-html` is a legitimate feature. The
 * policy mirrors the client DOMPurify allowlist: safe formatting survives,
 * unknown tags are unwrapped, and active/raw-text elements are removed.
 */

/**
 * Elements removed with their contents. This includes executable/embedded
 * content plus parser-state and document-control elements that are unsafe
 * when a downloaded export is opened without response CSP headers.
 */
export const DANGEROUS_ELEMENTS: readonly string[] = [
  'applet',
  'base',
  'embed',
  'frame',
  'frameset',
  'iframe',
  'link',
  'math',
  'meta',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'plaintext',
  'script',
  'style',
  'svg',
  'template',
  'textarea',
  'title',
  'xmp',
];

/** Formatting elements permitted by the live client sanitizer. */
export const ALLOWED_ELEMENTS: readonly string[] = [
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'caption',
  'code',
  'col',
  'colgroup',
  'div',
  'em',
  'font',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'li',
  'ol',
  'p',
  'pre',
  's',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
];

/** Safe presentation/link attributes retained on allowed elements. */
export const ALLOWED_ATTRIBUTES: readonly string[] = [
  'align',
  'alt',
  'border',
  'cellpadding',
  'cellspacing',
  'class',
  'color',
  'colspan',
  'face',
  'height',
  'href',
  'rel',
  'rowspan',
  'size',
  'src',
  'style',
  'target',
  'title',
  'valign',
  'width',
];

/**
 * Most attributes an allowed element may carry and still be sanitised in
 * place. `HTMLRewriter`'s `removeAttribute` is linear in the element's
 * attribute count, so stripping n disallowed attributes one call at a time is
 * O(n²) synchronous work — a single start tag with a few hundred thousand
 * attributes fits in one cell and would pin the isolate for minutes. The
 * allowlist above has 20 names and HTML ignores repeats, so no legitimate
 * element comes close; one past the cap is unwrapped like an unknown tag
 * (its text survives, its attributes do not).
 */
export const MAX_ELEMENT_ATTRIBUTES = 64;

/**
 * Longest single attribute value the export keeps, in UTF-16 code units of
 * the raw markup. The `href`/`src`/`style` checks entity-decode the entire
 * value and the decoder allocates once per `&`; the export-wide limits let
 * one value fill almost the whole document, and tens of millions of `&` in
 * it run the isolate out of heap — a fatal abort that no `catch` can map to
 * a 413. Real links and cell styles are orders of magnitude shorter, so
 * anything longer is dropped without being read.
 */
export const MAX_ATTRIBUTE_VALUE_CHARS = 64 * 1024;

/**
 * True for an `on*` inline event-handler attribute (`onerror`, `onclick`,
 * `onload`, …). Case-insensitive — HTML attribute names are ASCII
 * case-insensitive and an attacker may use mixed case to dodge a naive
 * filter. We treat the bare two-character name `on` as not a handler (it
 * carries no event), matching how browsers ignore it.
 */
export function isEventHandlerAttribute(name: string): boolean {
  return /^on[a-z]/i.test(name);
}

/**
 * URL-bearing attributes retained by the allowlist and scheme-checked.
 */
export const URL_ATTRIBUTES: readonly string[] = ['href', 'src'];

/** Numeric character references plus each HTML name that expands to ASCII. */
const ASCII_REFERENCE =
  /&(?:#(?:[0-9]+|[xX][0-9a-fA-F]+);?|(?:AMP|DiacriticalGrave|GT|Hat|LT|NewLine|QUOT|Tab|UnderBar|VerticalLine|amp|apos|ast|bsol|colon|comma|commat|dollar|equals|excl|fjlig|grave|gt|lbrace|lbrack|lcub|lowbar|lpar|lsqb|lt|midast|num|percnt|period|plus|quest|quot|rbrace|rbrack|rcub|rpar|rsqb|semi|sol|verbar|vert);)/g;

/**
 * Decode a raw attribute value down to the ASCII a browser would see in it;
 * the predicates below judge nothing else. `HTMLRewriter` writes a kept value
 * out raw, so the text we classify must be the text the browser decodes: each
 * genuine reference is handed to `entities` by itself, because given a whole
 * value it also expands names HTML does not define (`&vcy5mOWum;` turns into
 * `#`).
 */
export function decodeAsciiReferences(value: string): string {
  return value.replace(ASCII_REFERENCE, (reference) => decodeHTMLAttribute(reference));
}

/**
 * True unless a URL uses http(s), mailto, tel, ftp, or a relative/reference
 * form. C0 controls are removed before classification to catch obfuscated
 * schemes such as `java\tscript:`.
 *
 * An export saved to disk is opened with a `file:` base, where a scheme-less
 * value can smuggle in a host of its own: `//host/share` and `\\host\share`
 * become `file://host/share`, while `/.//host/share` or `/%5C%5Chost` aim at
 * the UNC spelling `file:////host/share`. All of them rely on two slashes side
 * by side in the path, so that is what gets refused.
 */
export function isUnsafeUrlValue(value: string): boolean {
  const decoded = decodeAsciiReferences(value);
  // `+` vs a single-char class is a wash under the `g` flag (every occurrence
  // is replaced either way) — the quantifier is kept for intent.
  // eslint-disable-next-line no-control-regex
  // Stryker disable next-line Regex
  const collapsed = decoded.replace(/[\x00-\x20]+/g, '');
  // Scheme detection must not use `collapsed`: a browser drops only tab and
  // newlines inside a scheme and sees a raw NUL as U+FFFD, which makes
  // `http ://..//host` a relative path.
  // eslint-disable-next-line no-control-regex
  const absolute = /^[\x01-\x20]*[a-z][a-z0-9+.\t\n\r-]*:/i.test(decoded);
  if (!absolute && /^[^?#]*(?:[\\/]|%2f|%5c){2}/i.test(collapsed)) return true;
  return !/^(?:(?:https?|mailto|tel|ftp):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i.test(
    collapsed,
  );
}

/**
 * Image sources in exported user content must stay local. Served exports
 * already have CSP, but downloaded HTML loses response headers; allowing an
 * absolute or protocol-relative source there would turn a sheet into a
 * viewer-tracking beacon.
 */
export function isExternalImageSource(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  // Stryker disable next-line Regex
  const collapsed = decodeAsciiReferences(value).replace(/[\x00-\x20]+/g, '');
  return /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(collapsed);
}

/**
 * Inline styles preserve spreadsheet formatting, but CSS can also issue
 * network requests. Strip the whole attribute when it contains a fetch-capable
 * construct (including common escaped/comment-obfuscated spellings) so a
 * downloaded HTML export cannot become a tracking beacon after response CSP
 * headers are gone.
 */
export function isUnsafeInlineStyle(value: string): boolean {
  const decoded = decodeAsciiReferences(value);
  // Backslash escapes and comments can splice attacker-controlled CSS tokens.
  if (decoded.includes('\\') || decoded.includes('/*') || decoded.includes('@')) {
    return true;
  }
  // eslint-disable-next-line no-control-regex
  // Stryker disable next-line Regex
  const compact = decoded.toLowerCase().replace(/[\x00-\x20]+/g, '');
  return (
    /(?:url|image(?:-set)?|cross-fade|element|paint|expression|behavior|-moz-binding)\s*\(/.test(
      compact,
    ) ||
    /(?:https?|ftp|file|data|blob):|[\\/]{2}/.test(compact)
  );
}

/**
 * Decide what to do with a single attribute during sanitisation.
 * Returns `'remove'` when the attribute must be dropped, `'keep'` otherwise.
 *
 * Factored out so the route's `HTMLRewriter` element handler is a thin
 * adapter and every branch is exercised by the Node unit suite.
 */
export function attributeAction(name: string, value: string): 'keep' | 'remove' {
  // Defence in depth: no allowlisted attribute name starts with `on`, so the
  // allowlist check below already rejects handlers. This keeps the intent
  // explicit if the allowlist ever grows.
  // Stryker disable next-line ConditionalExpression
  if (isEventHandlerAttribute(name)) return 'remove';
  const normalized = name.toLowerCase();
  if (!ALLOWED_ATTRIBUTES.includes(normalized)) return 'remove';
  if (value.length > MAX_ATTRIBUTE_VALUE_CHARS) return 'remove';
  if (URL_ATTRIBUTES.includes(normalized) && isUnsafeUrlValue(value)) {
    return 'remove';
  }
  if (normalized === 'src' && isExternalImageSource(value)) return 'remove';
  if (normalized === 'style' && isUnsafeInlineStyle(value)) return 'remove';
  return 'keep';
}

/**
 * Names to hand to `removeAttribute` for one element, given its attributes
 * in source order as `[name, value]` pairs — one entry per occurrence.
 *
 * The tokenizer keeps duplicate attributes (`href="x" href="javascript:…"`)
 * and `HTMLRewriter`'s `removeAttribute(name)` drops only the first of that
 * name. Removing once per rejected *value* would therefore strip the harmless
 * first value and promote the rejected one to the element's only attribute,
 * so a rejected value takes every attribute of its name with it.
 */
export function attributesToRemove(
  attrs: ReadonlyArray<readonly [name: string, value: string]>,
): string[] {
  // An array rather than a `Set`: V8 interns every string a `Set` is asked
  // for, in a single table per isolate, and whoever wrote the markup can pick
  // attribute names that collide there.
  const rejected: string[] = [];
  for (const [name, value] of attrs) {
    if (attributeAction(name, value) === 'remove') {
      rejected.push(name.toLowerCase());
    }
  }
  return attrs
    .map(([name]) => name)
    .filter((name) => rejected.includes(name.toLowerCase()));
}

/**
 * Escape every `<` in a run of text that `HTMLRewriter` copies to the output.
 *
 * The element rules above only see what `HTMLRewriter` tokenizes as a tag, so
 * whatever it treats as text must not be able to open one in a browser.
 */
export function escapeTextMarkup(text: string): string {
  return text.replaceAll('<', '&lt;');
}

const UTF8_BOM = [0xef, 0xbb, 0xbf];

/**
 * Tie the sanitised export to UTF-8, the encoding the rules above saw it in.
 *
 * Once the file is saved the `Content-Type` is gone and the reader chooses an
 * encoding from the bytes alone: a `<meta charset>` prescan, which does not
 * tokenize the way `HTMLRewriter` does, or content detection. A leading BOM
 * wins over both. Every ESC is turned into `?` as well, so that a copy whose
 * BOM was stripped holds no ISO-2022-JP shift sequence that could swallow a
 * `<!--` or join the halves of a URL scheme. This works on bytes: a string
 * replace takes seconds on an export that is mostly ESC.
 */
export function pinExportEncoding(utf8: Uint8Array): Uint8Array<ArrayBuffer> {
  const pinned = new Uint8Array(UTF8_BOM.length + utf8.length);
  pinned.set(UTF8_BOM);
  pinned.set(utf8, UTF8_BOM.length);
  for (let i = 0; i < pinned.length; i++) {
    if (pinned[i] === 0x1b) pinned[i] = 0x3f;
  }
  return pinned;
}

/**
 * Ceiling on one HTML export, in UTF-8 bytes of markup. SocialCalc stores a
 * style string once but writes it into every exported cell, blank ones
 * included, so the size of an export is not bounded by the size of the sheet
 * and a few kilobytes of save could exhaust the isolate's heap. A blank cell
 * costs about 150 bytes; a full `MAX_SHEET_CELLS` sheet may use twice that
 * before the export is refused with 413.
 */
export const MAX_HTML_EXPORT_BYTES = 64 * 1024 * 1024;

/**
 * Most elements one HTML export may hand to the sanitizer.
 */
export const MAX_HTML_EXPORT_ELEMENTS = 500_000;

/**
 * Most elements one HTML export may keep open at the same time. To place an
 * end tag, `HTMLRewriter` compares its name against every open element, so
 * each unmatched end tag under deep nesting costs depth × name length.
 * Browsers cap the nesting of parsed markup at this depth too.
 */
export const MAX_HTML_EXPORT_DEPTH = 512;

/**
 * True when a document has more markup than `MAX_HTML_EXPORT_ELEMENTS` allows.
 *
 * The sanitizer's text handler runs once per chunk, and `HTMLRewriter` starts
 * a new chunk at every `<` (tag or not) and at every `]` inside CDATA, so each
 * of those is counted. End tags are counted apart from the rest, which lets
 * an element have both of its tags.
 */
export function exceedsHtmlExportElementLimit(html: string): boolean {
  let endTags = 0;
  let others = 0;
  for (let at = html.indexOf('<'); at !== -1; at = html.indexOf('<', at + 1)) {
    if (html[at + 1] === '/') endTags += 1;
    else others += 1;
    if (Math.max(endTags, others) > MAX_HTML_EXPORT_ELEMENTS) return true;
  }
  const cdata = html.indexOf('<![CDATA[');
  if (cdata === -1) return false;
  for (let at = html.indexOf(']', cdata); at !== -1; at = html.indexOf(']', at + 1)) {
    others += 1;
    if (others > MAX_HTML_EXPORT_ELEMENTS) return true;
  }
  return false;
}

/**
 * Build the shared tag budget for one HTML export: every allowed element may
 * bring both a start tag and an end tag.
 */
export function htmlExportTagBudget(
  maxElements = MAX_HTML_EXPORT_ELEMENTS,
): { tags: number } {
  return { tags: 2 * maxElements };
}

/**
 * Return a cell-confinement callback bound to one export's shared tag budget.
 */
export function createCellHtmlConfine(
  budget: { tags: number } = htmlExportTagBudget(),
): (cell: string) => string {
  // A bare angle bracket is escaped during confinement, before the final
  // document counter sees it. Reserve a chunk for the surrounding table.
  let chunks = MAX_HTML_EXPORT_ELEMENTS - 1;
  return (cell) => {
    for (let pos = cell.indexOf("<"); pos !== -1; pos = cell.indexOf("<", pos + 1)) {
      if (cell[pos + 1] !== "/" && --chunks < 0) throw new HtmlSizeError();
    }
    return confineCellHtml(cell, budget);
  };
}

/**
 * Rewrite the markup of a single cell so that it cannot reach past the cell.
 *
 * To `HTMLRewriter` the export is one document: a `</td><td>` written by a
 * cell looks like the sheet's own, and removing an element that a cell never
 * closed removes the rows after it as well. So the element policy is applied
 * here first, while the cell's markup is still a separate string:
 *
 *   - Only allowed elements that respect the attribute cap are emitted. The
 *     tokenizer therefore never leaves its data state, and all that remains
 *     for the rewriter is attributes. Comments are dropped, and so is a tag
 *     that the cell leaves unfinished.
 *   - Table tags are emitted only within a table opened by this cell, and
 *     each such table gets its end tag. For every other allowed tag the
 *     enclosing `td` is the limit of its scope.
 *
 * `budget` is shared by all cells of one export and pays for each `<` that
 * is read. This pass runs before `exceedsHtmlExportElementLimit`, so it has
 * to bound its own work.
 */
export function confineCellHtml(html: string, budget: { tags: number }): string {
  // Members of `DANGEROUS_ELEMENTS` that are void: no contents, no end tag.
  const voidDangerous: readonly string[] = ['base', 'embed', 'frame', 'link', 'meta'];
  // Elements a browser puts into, or closes within, the nearest open `table`.
  const tableParts: readonly string[] = [
    'caption',
    'col',
    'colgroup',
    'tbody',
    'td',
    'tfoot',
    'th',
    'thead',
    'tr',
  ];
  // A tag as far as the end of its name, an entire (bogus) comment, or a bare `<`.
  const markup = /<(?:(\/?)([a-z][^\t\n\f\r />]*)|!--(?:-?>|[^]*?(?:--!?>|$))|[!?/][^>]*>?|)/gi;
  const attribute =
    /[\t\n\f\r /]*[^\t\n\f\r />][^\t\n\f\r />=]*(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"?|'[^']*'?|[^\t\n\f\r >]*))?/y;
  let out = '';
  let pos = 0;
  let tables = 0;
  // False in places where a browser may read `<table>` as closing the open table.
  let nestable = true;
  for (let match; (match = markup.exec(html)) !== null; markup.lastIndex = pos) {
    if (--budget.tags < 0) throw new HtmlSizeError();
    out += html.slice(pos, match.index);
    pos = markup.lastIndex;
    if (match[2] === undefined) {
      if (match[0] === '<') out += '&lt;';
      continue;
    }
    const isEnd = match[1] === '/';
    const tag = match[2].toLowerCase();
    let attributes = 0;
    for (attribute.lastIndex = pos; attribute.test(html); pos = attribute.lastIndex) attributes += 1;
    // Up to the `>`, if the cell has one, only whitespace and `/` remain.
    const close = html.indexOf('>', pos);
    const selfClosing = close > pos && html[close - 1] === '/';
    pos = close === -1 ? html.length : close + 1;
    if (close === -1) break;

    if (!ALLOWED_ELEMENTS.includes(tag)) {
      if (isEnd || !DANGEROUS_ELEMENTS.includes(tag) || voidDangerous.includes(tag)) continue;
      if (selfClosing && (tag === 'svg' || tag === 'math')) continue;
      // Pass over the contents: to the element's end tag, failing that to the cell's end.
      const endTag = new RegExp(`</${tag}[\\t\\n\\f\\r />]`, 'gi');
      endTag.lastIndex = pos;
      pos = endTag.exec(html)?.index ?? html.length;
      continue;
    }
    if (!isEnd && attributes > MAX_ELEMENT_ATTRIBUTES) continue;
    if (tag === 'table' && !isEnd) {
      if (nestable) tables += 1;
      else out += '</table>';
      nestable = false;
    } else if (tag === 'table' || tableParts.includes(tag)) {
      if (tables === 0) continue;
      if (tag === 'table') tables -= 1;
      nestable = isEnd ? tag === 'table' : tag === 'td' || tag === 'th' || tag === 'caption';
    }
    out += isEnd ? `</${tag}>` : html.slice(match.index, pos);
  }
  return out + html.slice(pos) + '</table>'.repeat(tables);
}
