/**
 * Minimal DOM shim for running SocialCalc headless.
 *
 * Legacy EtherCalc (`src/sc.ls`) provided this inline as a LiveScript class so
 * `SocialCalc.document.createElement` could build element trees for HTML
 * export without a real DOM. We keep the exact same contract here: property
 * getters/setters for the half-dozen attribute names SocialCalc actually
 * sets, plus `innerHTML`/`outerHTML` serialization.
 *
 * `attrs` is the single source of truth for every named attribute — the
 * typed property accessors below (id/className/colSpan/…) and
 * `setAttribute`/`getAttribute`/`removeAttribute` all read and write the
 * same `attrs` map, so `el.setAttribute('class', 'x')` and `el.className`
 * always agree. Attribute values are HTML-escaped on serialization
 * (`outerHTML`); `innerHTML`/`raw` content is not, matching the legacy
 * contract where callers set already-escaped markup or plain text.
 */
function escapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeText(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * How long `escapeAttr(v)` would be, or `escapeText(v)` when `quotes` is
 * off, counted in place so that the escaped copy never has to exist.
 */
export function escapedLength(v: string, quotes = true): number {
  let length = v.length;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '&') length += 4;
    else if (c === '<' || c === '>') length += 3;
    else if (c === '"' && quotes) length += 5;
  }
  return length;
}

/**
 * `classList.add` facade backing `RenderCell`'s `result.classList.add(cell.cssc)`
 * call. Tokens live in `node.attrs.class` (same single source of truth as
 * `className`/`setAttribute('class', …)`) — this wrapper never stores its
 * own copy, it just dedupes against whatever is current on every call.
 */
class ShimClassList {
  constructor(private readonly node: ShimNode) {}

  add(...tokens: string[]): void {
    // An array rather than a `Set`: V8 interns every string a `Set` is asked
    // for, in a single table per isolate, and a cell's `cssc` can be picked
    // to collide there.
    const current: string[] = [];
    for (const t of [...(this.node.attrs.class ?? '').split(/\s+/), ...tokens]) {
      if (t && !current.includes(t)) current.push(t);
    }
    this.node.attrs.class = current.join(' ');
  }

  contains(token: string): boolean {
    return (this.node.attrs.class ?? '').split(/\s+/).filter(Boolean).includes(token);
  }
}

/** Thrown as soon as a size-limited HTML render runs out of allowance. */
export class HtmlSizeError extends Error {
  constructor() {
    super('HTML export exceeds resource limits');
    this.name = 'HtmlSizeError';
  }
}

// A render is synchronous, so module-level allowances are enough: both are
// set for the duration of a single `withHtmlLimit` call and unlimited outside
// of it. Every node is charged twice, once against each: `treeCharsLeft` when
// it joins the tree, `htmlCharsLeft` when it is serialized.
let treeCharsLeft = Infinity;
let htmlCharsLeft: number | undefined;
let confineRaw: ((html: string) => string) | undefined;

/**
 * Run a synchronous render whose nodes may serialize to about `limit`
 * characters of markup: each node is charged for its tags, its escaped
 * attributes and its own content. A sheet stores a style string once but
 * writes it into every cell, so the size of the result is not bounded by the
 * size of the sheet; an over-size render is stopped with `HtmlSizeError`
 * instead of building the whole string first.
 *
 * Markup assigned to `innerHTML` is parsed by a browser as a fragment that
 * cannot leave its element, whereas the shim just splices it in. `confine`
 * is applied to every such string when it is serialized, which is the last
 * moment its start and end are still known.
 */
export function withHtmlLimit<T>(
  limit: number,
  render: () => T,
  confine?: (html: string) => string,
): T {
  const previous = htmlCharsLeft;
  const previousConfine = confineRaw;
  const previousTree = treeCharsLeft;
  treeCharsLeft = htmlCharsLeft = limit;
  confineRaw = confine;
  try {
    return render();
  } finally {
    treeCharsLeft = previousTree;
    htmlCharsLeft = previous;
    confineRaw = previousConfine;
  }
}

export class ShimNode {
  tag: string;
  attrs: Record<string, string> = {};
  style: Record<string, string> & { cssText?: string } = {};
  elems: ShimNode[] = [];
  raw = '';
  text: string | undefined;
  #classList: ShimClassList | undefined;

  constructor(tag = 'div') {
    this.tag = tag;
  }

  get id(): string | undefined { return this.attrs.id; }
  // Attribute-backed setters coerce like the DOM does: SocialCalc assigns
  // numbers (e.g. `td.colSpan = span` for merged cells), and `outerHTML`
  // escapes every stored value as a string.
  set id(v: string) { this.attrs.id = String(v); }

  get width(): string | undefined { return this.attrs.width; }
  set width(v: string) { this.attrs.width = String(v); }

  get height(): string | undefined { return this.attrs.height; }
  set height(v: string) { this.attrs.height = String(v); }

  get className(): string | undefined { return this.attrs.class; }
  set className(v: string) { this.attrs.class = String(v); }

  get colSpan(): string | undefined { return this.attrs.colspan; }
  set colSpan(v: string) { this.attrs.colspan = String(v); }

  get rowSpan(): string | undefined { return this.attrs.rowspan; }
  set rowSpan(v: string) { this.attrs.rowspan = String(v); }

  get title(): string | undefined { return this.attrs.title; }
  set title(v: string) { this.attrs.title = String(v); }

  get innerHTML(): string {
    if (this.text !== undefined) return escapeText(this.text);
    if (this.raw) return confineRaw ? confineRaw(this.raw) : this.raw;
    return this.elems.map((e) => e.outerHTML).join('\n');
  }
  // The content setters coerce as well: SocialCalc hands over the bare number
  // of a `forcetext` or `text-html` cell, and a number has no `length` for the
  // allowance to be charged with.
  set innerHTML(v: string) {
    this.raw = String(v);
    this.text = undefined;
  }

  get textContent(): string {
    return this.text ?? '';
  }
  set textContent(v: string) {
    this.text = String(v);
    this.raw = '';
    this.elems = [];
  }

  get classList(): ShimClassList {
    if (!this.#classList) this.#classList = new ShimClassList(this);
    return this.#classList;
  }

  /**
   * Size of this node's own markup: tags, escaped attributes and own content,
   * children left out. Also brings `attrs.style` up to date with `style`.
   */
  #ownLength(): number {
    const css =
      this.style.cssText ??
      Object.entries(this.style)
        .filter(([k]) => k !== 'cssText')
        .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}:${v}`)
        .join(';');
    if (css) this.attrs.style = css;
    else delete this.attrs.style;
    let length = 2 * this.tag.length + 5;
    for (const [k, v] of Object.entries(this.attrs)) length += k.length + 4 + escapedLength(v);
    return length + (this.text === undefined ? this.raw.length : escapedLength(this.text, false));
  }

  get outerHTML(): string {
    // Charge this node ahead of escaping its attributes and of serializing
    // its children: an over-size render then stops at the first node past
    // the allowance, and that node's markup is never built.
    const length = this.#ownLength();
    if (htmlCharsLeft !== undefined && (htmlCharsLeft -= length) < 0) throw new HtmlSizeError();
    const attrStr = Object.entries(this.attrs)
      .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
      .join('');
    return `<${this.tag}${attrStr}>${this.innerHTML}</${this.tag}>`;
  }

  appendChild(n: ShimNode): ShimNode {
    // SocialCalc renders every cell, each with display and style strings of
    // its own, before it serializes the first one. The node is therefore
    // charged here too, the moment the tree is about to keep it.
    if (treeCharsLeft !== Infinity) treeCharsLeft -= n.#ownLength();
    if (treeCharsLeft < 0) throw new HtmlSizeError();
    this.text = undefined;
    this.elems.push(n);
    return n;
  }

  setAttribute(name: string, value: string): void {
    // HTML export is a native, static table, not the editable ARIA grid.
    // The editor's labels include the unformatted value even when the
    // displayed text is masked. Keep them only in the interactive client.
    if (htmlCharsLeft !== undefined &&
        (this.tag === 'td' || this.tag === 'tr' || this.tag === 'table') &&
        (name === 'role' || name.startsWith('aria-'))) return;
    this.attrs[name] = String(value);
  }

  getAttribute(name: string): string | null {
    return name in this.attrs ? this.attrs[name]! : null;
  }

  removeAttribute(name: string): void {
    delete this.attrs[name];
  }
}
