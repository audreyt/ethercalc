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

/**
 * True unless a URL uses http(s), mailto, tel, ftp, or a relative/reference
 * form. C0 controls are removed before classification to catch obfuscated
 * schemes such as `java\tscript:`.
 */
export function isUnsafeUrlValue(value: string): boolean {
  // `+` vs a single-char class is a wash under the `g` flag (every occurrence
  // is replaced either way) — the quantifier is kept for intent.
  // eslint-disable-next-line no-control-regex
  // Stryker disable next-line Regex
  const collapsed = decodeHTMLAttribute(value).replace(/[\x00-\x20]+/g, '');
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
  const collapsed = decodeHTMLAttribute(value).replace(/[\x00-\x20]+/g, '');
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
  const decoded = decodeHTMLAttribute(value);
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
  const rejected = new Set<string>();
  for (const [name, value] of attrs) {
    if (attributeAction(name, value) === 'remove') {
      rejected.add(name.toLowerCase());
    }
  }
  return attrs
    .map(([name]) => name)
    .filter((name) => rejected.has(name.toLowerCase()));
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

/**
 * Most elements one HTML export may hand to the sanitizer.
 */
export const MAX_HTML_EXPORT_ELEMENTS = 500_000;

/**
 * True when a document has more start tags than `MAX_HTML_EXPORT_ELEMENTS`.
 */
export function exceedsHtmlExportElementLimit(html: string): boolean {
  const startTag = /<[a-z]/gi;
  let elements = 0;
  while (startTag.exec(html) !== null) {
    elements += 1;
    if (elements > MAX_HTML_EXPORT_ELEMENTS) return true;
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
  return (cell) => confineCellHtml(cell, budget);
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
