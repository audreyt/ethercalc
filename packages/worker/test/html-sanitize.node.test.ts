import { describe, it, expect } from 'vite-plus/test';

import { HtmlSizeError } from '@ethercalc/socialcalc-headless';
import {
  ALLOWED_ATTRIBUTES,
  ALLOWED_ELEMENTS,
  DANGEROUS_ELEMENTS,
  MAX_ELEMENT_ATTRIBUTES,
  URL_ATTRIBUTES,
  isEventHandlerAttribute,
  isExternalImageSource,
  isUnsafeInlineStyle,
  isUnsafeUrlValue,
  attributeAction,
  attributesToRemove,
  confineCellHtml,
  createCellHtmlConfine,
  htmlExportTagBudget,
  escapeTextMarkup,
  MAX_HTML_EXPORT_ELEMENTS,
  exceedsHtmlExportElementLimit,
} from '../src/lib/html-sanitize.ts';
import { MAX_SHEET_CELLS } from '../src/lib/command-limits.ts';

/**
 * Coverage-gated unit tests for the pure HTML-export sanitisation policy.
 * The `HTMLRewriter` wiring that consumes these predicates lives in the
 * istanbul-ignored `routes/exports.ts`; the security-relevant decisions are
 * proven here and exercised end-to-end in `test/exports.test.ts` (workers
 * pool, where `HTMLRewriter` exists).
 */

describe('element allowlist', () => {
  it('keeps spreadsheet formatting and excludes document-control markup', () => {
    expect(ALLOWED_ELEMENTS).toEqual(
      expect.arrayContaining(['a', 'b', 'img', 'table', 'tr', 'td']),
    );
    expect(ALLOWED_ELEMENTS).not.toEqual(
      expect.arrayContaining(['form', 'input', 'meta', 'style', 'svg']),
    );
    expect(DANGEROUS_ELEMENTS).toEqual(
      expect.arrayContaining([
        'base',
        'iframe',
        'link',
        'meta',
        'script',
        'style',
        'svg',
        'template',
      ]),
    );
  });
});

describe('attribute allowlist', () => {
  it('keeps presentation/link attributes and excludes active navigation controls', () => {
    expect(ALLOWED_ATTRIBUTES).toEqual(
      expect.arrayContaining(['class', 'href', 'src', 'style', 'target']),
    );
    expect(ALLOWED_ATTRIBUTES).not.toEqual(
      expect.arrayContaining(['action', 'formaction', 'http-equiv', 'srcset']),
    );
  });
});

describe('URL_ATTRIBUTES', () => {
  it('lists the URL-bearing attributes we scheme-check', () => {
    expect(URL_ATTRIBUTES).toEqual(['href', 'src']);
  });
});

describe('policy lists are pinned, not merely non-empty', () => {
  // These arrays ARE the export policy: `routes/exports.ts` turns them into
  // HTMLRewriter selectors. A silent edit (or a typo'd entry) would reopen
  // an export sink, so the exact contents are the contract.
  it('pins every removed element', () => {
    expect([...DANGEROUS_ELEMENTS]).toEqual([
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
    ]);
  });

  it('pins every kept element', () => {
    expect([...ALLOWED_ELEMENTS]).toEqual([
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
    ]);
  });

  it('pins every kept attribute', () => {
    expect([...ALLOWED_ATTRIBUTES]).toEqual([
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
    ]);
  });

  it('never keeps an element it also removes', () => {
    for (const element of DANGEROUS_ELEMENTS) {
      expect(ALLOWED_ELEMENTS).not.toContain(element);
    }
  });

  it('caps attributes per element above anything the allowlist can keep', () => {
    // HTMLRewriter removes attributes in linear time each, so the cap bounds
    // the work per element; it must still clear every attribute worth keeping.
    expect(MAX_ELEMENT_ATTRIBUTES).toBe(64);
    expect(MAX_ELEMENT_ATTRIBUTES).toBeGreaterThan(ALLOWED_ATTRIBUTES.length);
  });
});

describe('isEventHandlerAttribute', () => {
  it('matches on* handlers regardless of case', () => {
    expect(isEventHandlerAttribute('onerror')).toBe(true);
    expect(isEventHandlerAttribute('onClick')).toBe(true);
    expect(isEventHandlerAttribute('ONLOAD')).toBe(true);
  });

  it('does not match plain attributes', () => {
    expect(isEventHandlerAttribute('href')).toBe(false);
    expect(isEventHandlerAttribute('class')).toBe(false);
  });

  it('does not match the bare two-character name "on"', () => {
    expect(isEventHandlerAttribute('on')).toBe(false);
  });

  it('anchors the match at the attribute name start', () => {
    // A trailing `on…` (e.g. `data-onclick`) is not an event handler; only a
    // leading one is, and the letter after `on` is what distinguishes it.
    expect(isEventHandlerAttribute('data-onclick')).toBe(false);
    expect(isEventHandlerAttribute('on-click')).toBe(false);
    expect(isEventHandlerAttribute('on1')).toBe(false);
  });
});

describe('isUnsafeUrlValue', () => {
  it('classifies character references as the browser will parse them', () => {
    expect(isUnsafeUrlValue('javascript&#58;alert(1)')).toBe(true);
    expect(isUnsafeUrlValue('javascript&colon;alert(1)')).toBe(true);
    expect(isUnsafeUrlValue('java&#x09;script:alert(1)')).toBe(true);
    expect(isUnsafeUrlValue('https&#58;//example.test/x')).toBe(false);
  });
  it('flags javascript:/data:/vbscript: schemes', () => {
    expect(isUnsafeUrlValue('javascript:alert(1)')).toBe(true);
    expect(isUnsafeUrlValue('data:text/html,<script>')).toBe(true);
    expect(isUnsafeUrlValue('vbscript:msgbox(1)')).toBe(true);
  });

  it('rejects every unapproved absolute scheme', () => {
    expect(isUnsafeUrlValue('file:///etc/passwd')).toBe(true);
    expect(isUnsafeUrlValue('blob:https://example.test/id')).toBe(true);
    expect(isUnsafeUrlValue('custom:payload')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isUnsafeUrlValue('JavaScript:alert(1)')).toBe(true);
  });

  it('strips leading whitespace and embedded control chars before matching', () => {
    expect(isUnsafeUrlValue('  javascript:alert(1)')).toBe(true);
    expect(isUnsafeUrlValue('java\tscript:alert(1)')).toBe(true);
    expect(isUnsafeUrlValue('java\nscript:alert(1)')).toBe(true);
  });

  it('allows safe schemes and relative URLs', () => {
    expect(isUnsafeUrlValue('https://example.test/x')).toBe(false);
    expect(isUnsafeUrlValue('mailto:a@b.test')).toBe(false);
    expect(isUnsafeUrlValue('/relative/path')).toBe(false);
    expect(isUnsafeUrlValue('#anchor')).toBe(false);
    expect(isUnsafeUrlValue('ftp://example.test/file')).toBe(false);
    expect(isUnsafeUrlValue('tel:+12025550123')).toBe(false);
  });

  it('treats a lone control character as collapsible whitespace', () => {
    expect(isUnsafeUrlValue('\u0000javascript:alert(1)')).toBe(true);
    expect(isUnsafeUrlValue('\u0020https://example.test/x')).toBe(false);
  });

  it('accepts a scheme-like path segment that is not a scheme', () => {
    // `a.b-c/x` has no colon, so it stays a relative path.
    expect(isUnsafeUrlValue('a.b-c/x')).toBe(false);
    // A digit before the colon is not a valid scheme prefix either.
    expect(isUnsafeUrlValue('1abc:payload')).toBe(false);
  });
});

describe('isExternalImageSource', () => {
  it('rejects character references that resolve to an external source', () => {
    expect(isExternalImageSource('https&#58;//example.test/pixel')).toBe(true);
    expect(isExternalImageSource('&#47;&#47;example.test/pixel')).toBe(true);
  });
  it('blocks network and data sources while keeping local paths', () => {
    expect(isExternalImageSource('https://tracker.test/pixel')).toBe(true);
    expect(isExternalImageSource('//tracker.test/pixel')).toBe(true);
    expect(isExternalImageSource('\\\\tracker.test\\pixel')).toBe(true);
    expect(isExternalImageSource('data:image/png;base64,AA')).toBe(true);
    expect(isExternalImageSource('/images/local.png')).toBe(false);
    expect(isExternalImageSource('relative.png')).toBe(false);
  });

  it('collapses control characters before classifying the source', () => {
    expect(isExternalImageSource('ht\ttps://tracker.test/pixel')).toBe(true);
    expect(isExternalImageSource('  /images/local.png')).toBe(false);
    // A single slash is a local absolute path; two start an authority.
    expect(isExternalImageSource('/tracker.test/pixel')).toBe(false);
    expect(isExternalImageSource('/\\tracker.test/pixel')).toBe(true);
  });
});

describe('isUnsafeInlineStyle', () => {
  it('rejects character references in fetch-capable CSS', () => {
    expect(isUnsafeInlineStyle('background:u&#114;l(https://example.test/x)')).toBe(true);
  });
  it('blocks CSS fetch and legacy execution constructs', () => {
    expect(isUnsafeInlineStyle('background:url(https://tracker.test/pixel)')).toBe(
      true,
    );
    expect(isUnsafeInlineStyle('background:u/**/rl(//tracker.test/pixel)')).toBe(
      true,
    );
    expect(isUnsafeInlineStyle('background:\\75rl(//tracker.test/pixel)')).toBe(
      true,
    );
    expect(isUnsafeInlineStyle('width:expression(alert(1))')).toBe(true);
  });

  it('keeps inert spreadsheet formatting', () => {
    expect(
      isUnsafeInlineStyle(
        'font-weight:bold;text-align:right;background-color:#fff;border:1px solid #000',
      ),
    ).toBe(false);
  });

  it('blocks each fetch-capable CSS function by name', () => {
    for (const css of [
      'background:url(/x)',
      'background:image(/x)',
      'background:image-set(/x)',
      'background:cross-fade(/x)',
      'background:element(#x)',
      'background:paint(worklet)',
      'width:expression(1)',
      'behavior:url(#default#x)',
      '-moz-binding:url(/x)',
    ]) {
      expect(isUnsafeInlineStyle(css), css).toBe(true);
    }
  });

  it('blocks each escape, comment, and at-rule splice independently', () => {
    expect(isUnsafeInlineStyle('color:re\\64')).toBe(true);
    expect(isUnsafeInlineStyle('color:/*x*/red')).toBe(true);
    expect(isUnsafeInlineStyle('@import "x"')).toBe(true);
  });

  it('blocks bare network references even without a CSS function', () => {
    for (const css of [
      'background:https://tracker.test/x',
      'background:http://tracker.test/x',
      'background:ftp://tracker.test/x',
      'background:file:///etc/passwd',
      'background:data:image/png;base64,AA',
      'background:blob:https://x/id',
      'background://tracker.test/x',
    ]) {
      expect(isUnsafeInlineStyle(css), css).toBe(true);
    }
  });

  it('is case- and whitespace-insensitive', () => {
    expect(isUnsafeInlineStyle('background: URL (/x)')).toBe(true);
    expect(isUnsafeInlineStyle('BACKGROUND:HTTPS://tracker.test/x')).toBe(true);
  });
});

describe('attributeAction', () => {
  it('removes event-handler attributes', () => {
    expect(attributeAction('onerror', 'alert(1)')).toBe('remove');
  });

  it('removes URL attributes carrying a dangerous scheme (case-insensitive name)', () => {
    expect(attributeAction('href', 'javascript:alert(1)')).toBe('remove');
    expect(attributeAction('SRC', 'data:text/html,x')).toBe('remove');
    expect(attributeAction('xlink:href', 'vbscript:x')).toBe('remove');
  });

  it('keeps URL attributes with safe schemes', () => {
    expect(attributeAction('href', 'https://example.test')).toBe('keep');
    expect(attributeAction('src', '/img/x.png')).toBe('keep');
    expect(attributeAction('src', 'https://tracker.test/pixel')).toBe('remove');
  });

  it('keeps allowlisted non-URL attributes and removes every unknown one', () => {
    expect(attributeAction('title', 'javascript:not-a-url')).toBe('keep');
    expect(attributeAction('class', 'foo')).toBe('keep');
    expect(attributeAction('formaction', 'https://evil.test')).toBe('remove');
    expect(attributeAction('data-unknown', 'value')).toBe('remove');
  });
  it('removes inline styles that can issue network requests', () => {
    expect(
      attributeAction('style', 'background:url(//tracker.test/pixel)'),
    ).toBe('remove');
  });
});

describe('attributesToRemove', () => {
  it('lists each rejected attribute once and keeps the rest', () => {
    expect(
      attributesToRemove([
        ['href', 'https://example.test'],
        ['onclick', 'alert(1)'],
        ['class', 'foo'],
        ['style', 'background:url(//tracker.test/pixel)'],
      ]),
    ).toEqual(['onclick', 'style']);
    expect(attributesToRemove([])).toEqual([]);
  });

  it('takes every duplicate of a name once any of its values is rejected', () => {
    // removeAttribute(name) drops the first attribute of that name, so one
    // call per occurrence is what empties the element of it.
    expect(
      attributesToRemove([
        ['href', 'dup-ok'],
        ['title', 'kept'],
        ['href', 'javascript:alert(1)'],
        ['href', 'dup-ok'],
      ]),
    ).toEqual(['href', 'href', 'href']);
    expect(
      attributesToRemove([
        ['src', 'https://tracker.test/pixel'],
        ['src', '/img/x.png'],
      ]),
    ).toEqual(['src', 'src']);
  });

  it('leaves duplicates alone when every value passes', () => {
    expect(
      attributesToRemove([
        ['href', 'a'],
        ['href', 'b'],
      ]),
    ).toEqual([]);
  });

  it('matches duplicate names case-insensitively and returns them as given', () => {
    expect(
      attributesToRemove([
        ['href', 'dup-ok'],
        ['HREF', 'javascript:alert(1)'],
      ]),
    ).toEqual(['href', 'HREF']);
    expect(
      attributesToRemove([
        ['STYLE', 'background:url(/x)'],
        ['style', 'color:red'],
      ]),
    ).toEqual(['STYLE', 'style']);
  });
});

describe('escapeTextMarkup', () => {
  it('escapes every `<` so rewriter text cannot open a tag in a browser', () => {
    // What HTMLRewriter hands over as text after `<svg/><![CDATA[`.
    expect(escapeTextMarkup('><form action="/_/room"><script>alert(1)</script>')).toBe(
      '>&lt;form action="/_/room">&lt;script>alert(1)&lt;/script>',
    );
    // The lone `<` that `<<svg></svg>script>` leaves in front of `script>`.
    expect(escapeTextMarkup('<')).toBe('&lt;');
  });

  it('leaves text without `<` untouched, including existing entities', () => {
    expect(escapeTextMarkup('a &lt; b &amp; c > d')).toBe('a &lt; b &amp; c > d');
    expect(escapeTextMarkup('')).toBe('');
  });
});

describe('exceedsHtmlExportElementLimit', () => {
  const exceeds = (markup: string, count: number): boolean =>
    exceedsHtmlExportElementLimit(markup.repeat(count));

  it('allows a document up to the element limit and refuses one past it', () => {
    expect(exceeds('', 1)).toBe(false);
    expect(exceeds('<table><tr><td>1 &lt; 2</td></tr></table>', 1)).toBe(false);
    expect(exceeds('<hr>', MAX_HTML_EXPORT_ELEMENTS)).toBe(false);
    expect(exceeds('<hr>', MAX_HTML_EXPORT_ELEMENTS + 1)).toBe(true);
  });

  // Keep each full-size boundary independent under Stryker instrumentation.
  it.each(['<HR>', '<', '<1', 'a<!>', 'a<?>', 'a</x>', 'a</>'])(
    'counts every `<` in %s, since each cuts the text into another chunk',
    (markup) => {
      expect(exceeds(markup, MAX_HTML_EXPORT_ELEMENTS)).toBe(false);
      expect(exceeds(markup, MAX_HTML_EXPORT_ELEMENTS + 1)).toBe(true);
    },
  );

  it('does not count a closing bracket alone', () => {
    expect(exceeds('b> ', MAX_HTML_EXPORT_ELEMENTS + 1)).toBe(false);
  });

  it('allows an element both of its tags', () => {
    expect(exceeds('<b></b>', MAX_HTML_EXPORT_ELEMENTS)).toBe(false);
    expect(exceeds('<b></b>', MAX_HTML_EXPORT_ELEMENTS + 1)).toBe(true);
  });

  it('counts `]` from the first CDATA section on', () => {
    const brackets = (count: number): string => ']'.repeat(count);
    // The `<` of `<svg>` and of `<![CDATA[` already used up two of the count.
    const room = MAX_HTML_EXPORT_ELEMENTS - 2;
    expect(exceedsHtmlExportElementLimit(`<svg><![CDATA[${brackets(room)}`)).toBe(false);
    expect(exceedsHtmlExportElementLimit(`<svg><![CDATA[${brackets(room + 1)}`)).toBe(true);
    const many = brackets(MAX_HTML_EXPORT_ELEMENTS + 1);
    expect(exceedsHtmlExportElementLimit(many)).toBe(false);
    expect(exceedsHtmlExportElementLimit(`${many}<svg><![CDATA[a]]></svg>`)).toBe(false);
  });

  it('leaves room for the grid of any sheet within the cell cap', () => {
    // The most markup per cell: one column, so every cell has a row of its
    // own, under SocialCalc's column-width row and table scaffolding.
    const rows = '<tr><td>&nbsp;</td></tr>'.repeat(MAX_SHEET_CELLS + 1);
    const grid = `<table><colgroup><col></col></colgroup><tbody>${rows}</tbody></table>`;
    expect(exceedsHtmlExportElementLimit(grid)).toBe(false);
  });
});

describe('confineCellHtml', () => {
  const confine = (html: string) => confineCellHtml(html, { tags: Infinity });

  it.each([
    '',
    'plain &amp; text',
    '<b>bold</b><br><IMG alt="a>b" title=\'</td>\' src=x/>',
    '<a title = "x>"href=y\n/target>z</a>',
    '<ul><li>a<li>b</ul><p>c<p>d',
    '<table><caption>c</caption><colgroup><col></colgroup><tr><th>h<td>1</td></tr></table>',
    '<table><thead></thead><tbody></tbody><tfoot></tfoot></table>',
    '<table><td><table><th><table><caption><table></table><table></table></table></table></table>',
    `<i${' x'.repeat(MAX_ELEMENT_ATTRIBUTES)}>a</i>`,
  ])('keeps %j', (html) => {
    expect(confine(html)).toBe(html);
  });

  it.each([
    // Table tags with no table of the cell's own around them.
    ['a</td></tr></tbody></table>b', 'ab'],
    ['<tr><td>a</td></tr><TH>b<tbody><thead><tfoot><caption><colgroup><col>', 'ab'],
    ['<table></table><td>a</table>', '<table></table>a'],
    // Tables the cell never closes, and a `<table>` that closes the one before it.
    ['<table><td><table>a', '<table><td><table>a</table></table>'],
    ['<table><table></table></table>', '<table></table><table></table>'],
    ['<table><td></td><table></table></table>', '<table><td></td></table><table></table>'],
    ['<table><td><tr><table>', '<table><td><tr></table><table></table>'],
    // Elements that are unwrapped, including a table.
    ['<table><video></table>a</video>', '<table></table>a'],
    [`<table${' x'.repeat(MAX_ELEMENT_ATTRIBUTES + 1)}><td>a</table>`, 'a'],
    [`<b>a</B${' x'.repeat(MAX_ELEMENT_ATTRIBUTES + 1)}>`, '<b>a</b>'],
    // A removed element stops at its end tag, or at the end of the cell.
    ['a<template><td>b', 'a'],
    ['a<Script>1<b</scriptx></SCRIPT >b</script>c', 'abc'],
    ['a<style/>b</style>c<svg x=/>d</svg>e<svg >f', 'ace'],
    ['<svg/>a<math x="1"/>b<base>c<embed>d<frame>e<link>f<meta>g', 'abcdefg'],
    // Comments, and a tag or comment that the cell leaves unfinished.
    ['a<!-->b<!--->c<!-- > -->d<!--\n--!>e<!x>f<?x>g</ x>h</>i', 'abcdefghi'],
    ['a<!-- > b', 'a'],
    ['a<![CDATA[ b', 'a'],
    ['a<b title="x>', 'a'],
    ["a<b title='x>", 'a'],
    ['a</b', 'a'],
    // The text that remains cannot be pieced together into a tag.
    ['1 < 2<<x>td><', '1 &lt; 2&lt;td>&lt;'],
  ])('rewrites %j', (html, confined) => {
    expect(confine(html)).toBe(confined);
  });

  it('stops once the shared budget is spent', () => {
    const budget = { tags: 4 };
    expect(confineCellHtml('<b></b>', budget)).toBe('<b></b>');
    expect(confineCellHtml('<!---->', budget)).toBe('');
    expect(confineCellHtml('1 < 2', budget)).toBe('1 &lt; 2');
    expect(confineCellHtml('text', budget)).toBe('text');
    expect(() => confineCellHtml('<b>', budget)).toThrow(HtmlSizeError);
  });

  it('builds the default export tag budget and shares it across cells via createCellHtmlConfine', () => {
    expect(htmlExportTagBudget()).toEqual({ tags: 2 * MAX_HTML_EXPORT_ELEMENTS });
    expect(htmlExportTagBudget(2)).toEqual({ tags: 4 });
    expect(createCellHtmlConfine()('a</td>')).toBe('a');

    const atLimit = createCellHtmlConfine(htmlExportTagBudget(2));
    expect(['</x></x>', '</x></x>'].map(atLimit)).toEqual(['', '']);
    expect(() => atLimit('<b>')).toThrow(HtmlSizeError);
  });
});

describe('sanitizer regex lanes', () => {
  it('accepts plain http as well as https, and bare relative words', () => {
    // `https?` — not `https`.
    expect(isUnsafeUrlValue('http://example.test/x')).toBe(false);
    // The `|$` lane: a scheme-less, punctuation-free relative reference.
    expect(isUnsafeUrlValue('relative')).toBe(false);
  });

  it('anchors external-image detection at the start of the value', () => {
    // A colon later in a local path is not a scheme.
    expect(isExternalImageSource('images/logo:v2.png')).toBe(false);
    expect(isExternalImageSource('https://tracker.test/x.png')).toBe(true);
  });

  it('matches CSS function names exactly, not as prefixes', () => {
    // `url(` is fetch-capable; `urlencode(` is inert nonsense.
    expect(isUnsafeInlineStyle('background:url(x)')).toBe(true);
    expect(isUnsafeInlineStyle('background:urlencode(x)')).toBe(false);
  });

  it('flags bare http as a scheme and keeps a lone slash', () => {
    // `https?:` without the `//` authority still names a network scheme.
    expect(isUnsafeInlineStyle('background:http:x')).toBe(true);
    // A single slash is ordinary CSS shorthand, not a protocol-relative URL.
    expect(isUnsafeInlineStyle('font:10px/1.4 serif')).toBe(false);
  });
});
