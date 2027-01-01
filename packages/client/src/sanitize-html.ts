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
  addHook?: (entryPoint: 'uponSanitizeElement', hook: ElementHook) => void;
  removeHook?: (entryPoint: 'uponSanitizeElement', hook: ElementHook) => unknown;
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
type ElementHook = (
  node: Node,
  data: { tagName: string; allowedTags: Record<string, boolean> },
) => void;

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
 * trusted editor UI without JavaScript. `target` and `rel` are left out as
 * well, so every cell link obeys the page's `<base target="_blank">` and opens
 * a new tab without an opener: a `_self` link inside a framed sheet (workbook
 * tab, appeditor) would otherwise swap in another room under this room's
 * address. `ALLOWED_URI_REGEXP` constrains `href`/`src` to safe schemes.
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
/** Maximum nodes one cell may parse into, and maximum DOMPurify may copy while unwrapping. */
export const MAX_PARSED_NODES =
  MAX_TEXT_HTML_NODES + MAX_UNLISTED_UNWRAP_WORK + MAX_FORMATTING_REOPEN_WORK;
/** Maximum serialised length of the parsed tree; entity escaping alone can grow text sixfold. */
export const MAX_PARSED_LENGTH = 8 * MAX_TEXT_HTML_LENGTH;
/** Most reopening the parser could do, at worst, between two measurements of its tree. */
export const MAX_UNMEASURED_REOPEN_WORK = 16 * MAX_TEXT_HTML_NODES;
/** Maximum spent on measuring one string: characters read and written, plus node depths. */
export const MAX_MEASURING_WORK = 64 * MAX_TEXT_HTML_LENGTH;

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
 * It believes every close tag, which the parser does not, so it is no more than
 * a cheap first filter; `assertParseFits` and `sanitizeWithinBudget` do the bounding.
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
    const hasAttributes = /[^\t\n\f\r /]/.test(raw.slice(attrStart, i));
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
    } else if (FORMATTING_TAGS.has(tag) && hasAttributes) {
      attrFormattingStack.push(tag);
    }
  }
  return false;
}

const FORMATTING_START = new RegExp(
  `<(${[...FORMATTING_TAGS].join('|')})(?=[\\t\\n\\f\\r />])`,
  'iy',
);
/** A single attribute, with the delimiters the HTML tokenizer itself uses. */
const ATTRIBUTE =
  /[\t\n\f\r /]*[^\t\n\f\r />][^\t\n\f\r />=]*(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"?|'[^']*'?|[^\t\n\f\r >]*))?/y;

function spend(total: number, limit: number): number {
  if (total > limit) throw new RangeError('text-html cell over budget');
  return total;
}

/**
 * Count the nodes below `root`, text apart, and sum their depths: the parser
 * scans its stack of open elements once per tag, so depth is a cost as well.
 * A TreeWalker is used because no named element can stand in for one.
 */
function weighTree(
  inert: Document,
  root: Node,
  total: { nodes: number; depths: number },
  depth = 0,
): void {
  const walker = inert.createTreeWalker(root, ~4 /* NodeFilter.SHOW_TEXT */);
  for (;;) {
    if (walker.firstChild()) {
      depth += 1;
    } else {
      for (; !walker.nextSibling(); depth -= 1) if (!walker.parentNode()) return;
    }
    total.nodes = spend(total.nodes + 1, MAX_PARSED_NODES);
    total.depths += depth;
    const node = walker.currentNode;
    if (node.nodeName === 'TEMPLATE') {
      weighTree(inert, (node as HTMLTemplateElement).content, total, depth);
    }
  }
}

/**
 * Throw when `html` would parse into too large a tree, building little of it.
 *
 * Whether a close tag removes an element from the parser's list of active
 * formatting elements is decided by the parser's entire state, which a scan
 * cannot follow. So the scan keeps an upper bound instead: whatever looks like
 * a formatting start tag is taken to stay on the list, and to be reopened
 * after every later tag. The bound refuses nothing by itself; before it grows
 * past `MAX_UNMEASURED_REOPEN_WORK`, the real parser is run on what was read so
 * far and the tree it builds is what gets judged.
 */
function assertParseFits(inert: Document, html: string): void {
  let spent = spend(html.length, MAX_PARSED_LENGTH);
  const measure = (prefix: string): void => {
    const doc = inert.implementation.createHTMLDocument('');
    const { close } = doc; // taken now: <img name=close> would shadow it once written
    doc.open();
    doc.write(prefix);
    close.call(doc);
    const tree = { nodes: 0, depths: 0 };
    weighTree(inert, doc, tree);
    const root = inert.createTreeWalker(doc, 1 /* NodeFilter.SHOW_ELEMENT */).nextNode() as Element;
    const size = spend(root.outerHTML.length, MAX_PARSED_LENGTH);
    spent = spend(spent + prefix.length + size + tree.depths, MAX_MEASURING_WORK);
  };

  const alike = new Map<string, number>();
  let active = 0;
  let unmeasured = 0;
  for (let lt = html.indexOf('<'); lt !== -1; lt = html.indexOf('<', lt + 1)) {
    unmeasured += active;
    if (unmeasured > MAX_UNMEASURED_REOPEN_WORK) {
      measure(html.slice(0, lt));
      unmeasured = active;
    }

    FORMATTING_START.lastIndex = lt;
    const name = FORMATTING_START.exec(html)?.[1];
    if (!name) continue;
    let end = FORMATTING_START.lastIndex;
    let attributes = 0;
    for (ATTRIBUTE.lastIndex = end; ATTRIBUTE.test(html); end = ATTRIBUTE.lastIndex) attributes += 1;
    const next = html.indexOf('<', end);
    // Charge what was just read, or start tags nested in start tags make the scan quadratic.
    spent = spend(spent + (next === -1 ? html.length : next) - lt, MAX_MEASURING_WORK);
    // Nothing but text before its own end tag: the element is the current node, and closes.
    if (html.startsWith(`</${name}>`, next)) continue;
    // Of identical elements, attributes and all, the parser keeps no more than three.
    const tag = html.slice(lt, end);
    const seen = alike.get(tag) ?? 0;
    alike.set(tag, seen + 1);
    if (seen < 3) active += Math.max(1, attributes) + (tag.length >> 6);
  }
  if (unmeasured > MAX_TEXT_HTML_NODES) measure(html);
}

/**
 * `purify.sanitize` that throws instead of going over budget. Three costs are
 * bounded: the parse DOMPurify does, the deep copy it makes of the content of
 * each element it unwraps (starting with `<body>`), and the parse the page
 * then does of the result. That last tree can differ from the first: a `<p>`
 * lifted out of an unwrapped element into another `<p>` closes it.
 */
function sanitizeWithinBudget(purify: PurifyLike, inert: Document, raw: string): string {
  assertParseFits(inert, raw);
  const copies = { nodes: 0, depths: 0 };
  const hook: ElementHook = (node, { tagName, allowedTags }) => {
    if (!allowedTags[tagName]) weighTree(inert, node, copies);
  };
  purify.addHook?.('uponSanitizeElement', hook);
  try {
    const clean = purify.sanitize(raw, TEXT_HTML_SANITIZE_CONFIG);
    assertParseFits(inert, `<!doctype html><body>${clean}`);
    return clean;
  } finally {
    purify.removeHook?.('uponSanitizeElement', hook);
  }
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

  // A document with nothing in it, from the window DOMPurify parses in: scripts
  // cannot run there and nothing is fetched. A purifier without hooks has no DOM
  // to offer, and a value that needs measuring is then shown as source.
  const inert = (purify.addHook &&
    (purify.sanitize('', { RETURN_DOM: true }) as unknown as Node).ownerDocument) as Document;

  // HTML that would cost more than a cell may is shown as its source text.
  const sanitizer = (raw: string): string => {
    if (typeof raw !== 'string') return purify.sanitize(raw, TEXT_HTML_SANITIZE_CONFIG);
    if (exceedsHtmlSanitizeCost(raw)) return escapeHtml(raw);
    try {
      return sanitizeWithinBudget(purify, inert, raw);
    } catch {
      return escapeHtml(raw);
    }
  };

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
