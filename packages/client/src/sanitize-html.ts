/**
 * Client-side HTML sanitiser for `valueformat===text-html` cells.
 *
 * SocialCalc 3.1.0 ships its own opt-in rendering security model. When
 * `SocialCalc.Callbacks.untrustedContent` is `true`, the runtime routes
 * `text-html` cell values through `SocialCalc.EscapeUntrustedHtml`, which
 * calls `securityPolicy.sanitizeHtml(html)` when that callback is a
 * function. We wire DOMPurify as that callback at boot, neutralising
 * stored XSS (`<script>`, `on*` handlers, `javascript:` URLs,
 * `<iframe>`/`<object>`/`<embed>`) while keeping the safe formatting
 * tags intact.
 *
 * The `SocialCalc.sanitizeHTML` property is also installed for backward
 * compatibility with any cached `static/socialcalc.js` assets that still
 * carry the pre-3.1.0 regex-injected hook.
 */

/**
 * The DOMPurify surface we depend on. Carved out so Node tests can inject a
 * stub (or a happy-dom-backed real DOMPurify) without dragging the browser
 * global into the unit suite.
 */
export interface PurifyLike {
  sanitize: (dirty: string, config?: Record<string, unknown>) => string;
}

/** DOMPurify when asked for the cleaned `<body>` of its inert document. */
export interface PurifyToDomLike {
  sanitize: (dirty: string, config: Record<string, unknown> & { RETURN_DOM: true }) => Node;
}

/** What a SocialCalc sheet records about the origin of a cell's text. */
export interface CellSourceSheet {
  cells: Record<string, { datatype?: string | null; textvalueformat?: number } | undefined>;
  attribs: { defaulttextvalueformat?: number };
  valueformats: Array<string | undefined>;
}

/** Just the slice of `window.SocialCalc` this module touches. */
export interface SecurityPolicyHost {
  sanitizeHTML?: (raw: string) => string;
  FormatValueForDisplay?: (
    sheet: CellSourceSheet,
    value: unknown,
    coord: string,
    linkstyle?: unknown,
  ) => string;
  Callbacks?: {
    untrustedContent?: boolean;
    securityPolicy?: {
      sanitizeHtml?: (html: string) => string;
      allowedUrlSchemes?: string[];
      allowedDataMimeTypes?: string[];
    };
  };
}

/**
 * DOMPurify allowlist for `text-html` cells.
 *
 * `ALLOWED_TAGS` covers formatting + media tags real spreadsheets use.
 * Executable/embedded elements are absent. Inline `style` and `class` are
 * also excluded: DOMPurify does not sanitize CSS declarations, and a
 * `position:fixed` fragment or host-CSS gadget could otherwise overlay the
 * trusted editor UI without JavaScript. `ALLOWED_URI_REGEXP` constrains
 * `href`/`src` to safe schemes.
 */
export const TEXT_HTML_SANITIZE_CONFIG: Readonly<Record<string, unknown>> = {
  ALLOWED_TAGS: [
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
  ],
  ALLOWED_ATTR: [
    'href',
    'src',
    'alt',
    'title',
    'target',
    'rel',
    'colspan',
    'rowspan',
    'align',
    'valign',
    'width',
    'height',
    'color',
    'face',
    'size',
  ],
  // Safe schemes only — anything else (notably `javascript:` and `data:`)
  // is stripped from the attribute. Matches DOMPurify's documented pattern
  // minus `data:` so inline data-URI payloads cannot ride through.
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|ftp):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
  // We only ever feed DOMPurify a cell's value, never a full document, so
  // returning a string (not a Node) is what the render sink expects.
  RETURN_DOM: false,
  RETURN_DOM_FRAGMENT: false,
};

/** Maximum cell HTML length handed to DOMPurify. */
export const MAX_TEXT_HTML_LENGTH = 32_768;
/** Maximum total HTML tags allowed per cell. */
export const MAX_TEXT_HTML_NODES = 8_192;
/** Maximum cumulative DOMPurify KEEP_CONTENT unwrap copies across unlisted ancestors. */
export const MAX_UNLISTED_UNWRAP_WORK = 512;
/** Maximum cumulative parser formatting-element reconstructions across blocks. */
export const MAX_FORMATTING_REOPEN_WORK = 512;

const ALLOWED_TAGS: ReadonlySet<string> = new Set(
  TEXT_HTML_SANITIZE_CONFIG.ALLOWED_TAGS as readonly string[],
);

const VOID_TAGS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'basefont',
  'bgsound',
  'br',
  'col',
  'embed',
  'frame',
  'hr',
  'img',
  'input',
  'keygen',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const FORMATTING_TAGS: ReadonlySet<string> = new Set(
  'a b big code em font i nobr s small strike strong tt u'.split(' '),
);

const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'p',
  'div',
  'li',
  'tr',
  'td',
  'th',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'table',
  'ul',
  'ol',
  'pre',
  'hr',
]);

function popMatchingTag(stack: string[], tag: string): void {
  const idx = stack.lastIndexOf(tag);
  if (idx !== -1) stack.length = idx;
}

/**
 * Linear stack-based guard bounding the work one `text-html` cell can impose
 * on the HTML parser (attribute-bearing formatting element reconstruction) and
 * DOMPurify's KEEP_CONTENT unwrapping (deep-cloning descendants under unlisted
 * ancestors) without rejecting benign tables, link lists, or allowed formatting.
 */
export function exceedsHtmlSanitizeCost(raw: string): boolean {
  if (raw.length > MAX_TEXT_HTML_LENGTH) return true;
  const unlistedStack: string[] = [];
  const attrFormattingStack: string[] = [];
  let totalTags = 0;
  let unlistedWork = 0;
  let formattingWork = 0;

  let pos = 0;
  while (pos < raw.length) {
    const lt = raw.indexOf('<', pos);
    if (lt === -1) break;
    totalTags += 1;
    if (totalTags > MAX_TEXT_HTML_NODES) return true;

    if (raw.startsWith('!--', lt + 1)) {
      const commentEnd = raw.indexOf('-->', lt + 4);
      pos = commentEnd === -1 ? raw.length : commentEnd + 3;
      continue;
    }

    const isClose = raw[lt + 1] === '/';
    const nameStart = isClose ? lt + 2 : lt + 1;
    const first = raw[nameStart];
    if (!first || !/[A-Za-z]/.test(first)) {
      pos = lt + 1;
      continue;
    }

    let i = nameStart;
    while (i < raw.length && !/[\t\n\f\r />]/.test(raw[i]!)) i += 1;
    const tag = raw.slice(nameStart, i).toLowerCase();

    const attrStart = i;
    let quote = '';
    while (i < raw.length) {
      const ch = raw[i]!;
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      i += 1;
    }
    const attrSlice = raw.slice(attrStart, i).replace(/\/+$/, '').trim();
    pos = i < raw.length ? i + 1 : raw.length;

    if (isClose) {
      popMatchingTag(unlistedStack, tag);
      popMatchingTag(attrFormattingStack, tag);
      continue;
    }

    if (unlistedStack.length > 0) {
      unlistedWork += unlistedStack.length;
      if (unlistedWork > MAX_UNLISTED_UNWRAP_WORK) return true;
    }
    if (!ALLOWED_TAGS.has(tag) && !VOID_TAGS.has(tag)) {
      unlistedStack.push(tag);
    }
    if (BLOCK_TAGS.has(tag)) {
      formattingWork += attrFormattingStack.length;
      if (formattingWork > MAX_FORMATTING_REOPEN_WORK) return true;
    } else if (FORMATTING_TAGS.has(tag) && attrSlice.length > 0) {
      attrFormattingStack.push(tag);
    }
  }
  return false;
}

/** `SocialCalc.special_chars`: what SocialCalc shows when it has no sanitiser. */
function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Install SocialCalc 3.1.0's security policy on the host global.
 *
 * Enables `untrustedContent` and wires DOMPurify as the
 * `securityPolicy.sanitizeHtml` callback. Also installs
 * `SocialCalc.sanitizeHTML` for backward compatibility with cached
 * pre-3.1.0 `static/socialcalc.js` assets that still carry the
 * regex-injected hook.
 *
 * Idempotent: if `untrustedContent` is already `true` we leave the policy
 * in place (a host page may have installed a stricter policy of its own).
 * Returns `true` when we installed, `false` when we skipped.
 */
export function installSecurityPolicy(host: SecurityPolicyHost, purify: PurifyLike): boolean {
  const callbacks = host.Callbacks ?? (host.Callbacks = {});
  if (callbacks.untrustedContent) return false;

  // HTML that would cost more than a cell may is shown as its source text.
  const sanitizer = (raw: string): string =>
    typeof raw === 'string' && exceedsHtmlSanitizeCost(raw)
      ? escapeHtml(raw)
      : purify.sanitize(raw, TEXT_HTML_SANITIZE_CONFIG);

  callbacks.untrustedContent = true;
  callbacks.securityPolicy = callbacks.securityPolicy ?? {};
  callbacks.securityPolicy.sanitizeHtml = sanitizer;

  // Backward compat: cached pre-3.1.0 assets may call SocialCalc.sanitizeHTML.
  if (!host.sanitizeHTML) {
    host.sanitizeHTML = sanitizer;
  }

  return true;
}

/** True for a formula's result and for a value a `text-custom:` template wraps. */
function isComputedText(sheet: CellSourceSheet, coord: string): boolean {
  const cell = sheet.cells[coord];
  if (cell?.datatype === 'f') return true;
  const format =
    sheet.valueformats[Number(cell?.textvalueformat)] ||
    sheet.valueformats[Number(sheet.attribs.defaulttextvalueformat)];
  return format?.startsWith('text-custom:') === true;
}

/**
 * Stop computed cells from fetching images.
 *
 * Formulas and formats are written by a sheet's author, yet they are
 * evaluated on values that only the viewer is allowed to read. Were the
 * browser to request the images they produce, which addresses it asked for
 * and how often would tell those values to anyone able to watch the server:
 * a room that got loaded, a rate-limit bucket, plain load. A computed image
 * is therefore drawn without a request — a `data:` source is kept, one of
 * our icons is taken from `artwork` (`images/<file>` → `data:` URL) — and
 * every other one is replaced by its text. Images typed straight into a
 * cell still load; the Worker answers those from static artwork only.
 */
export function installComputedImagePolicy(
  host: SecurityPolicyHost,
  purify: PurifyToDomLike,
  artwork: ReadonlyMap<string, string>,
): void {
  const format = host.FormatValueForDisplay;
  if (!format) return;
  host.FormatValueForDisplay = (sheet, value, coord, linkstyle) => {
    const html = format(sheet, value, coord, linkstyle);
    if (!/<img/i.test(html) || !isComputedText(sheet, coord)) return html;
    const body = purify.sanitize(html, { ...TEXT_HTML_SANITIZE_CONFIG, RETURN_DOM: true }) as Element;
    for (const image of body.querySelectorAll<HTMLImageElement>('img[src]:not([src^="data:"])')) {
      const src = image.getAttribute('src')!;
      const inline = artwork.get(/(?:images|static)\/[^/?#]+(?=[?#]|$)/.exec(src)?.[0] ?? '');
      if (inline) image.setAttribute('src', inline);
      else image.replaceWith(image.alt || image.title || src);
    }
    return body.innerHTML;
  };
}
