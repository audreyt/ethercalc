// not Bend: compares exported Markdown text.
import { describe, it, expect } from 'vite-plus/test';

import { ExportSizeError } from '@ethercalc/socialcalc-headless';

import { ExportWriter } from '../src/lib/export-writer.ts';
import { renderMarkdownTable as renderChunks } from '../src/lib/md.ts';

const renderMarkdownTable = (grid: string[][], out?: ExportWriter): string =>
  Buffer.concat(renderChunks(grid, out)).toString();

/**
 * Pure unit tests for the GFM markdown renderer.
 */
describe('renderMarkdownTable', () => {
  it('returns empty string for empty grid', () => {
    expect(renderMarkdownTable([])).toBe('');
  });

  it('returns empty string for grid with zero-width rows', () => {
    // A row with no cells renders no columns — equivalent to empty.
    expect(renderMarkdownTable([[]])).toBe('');
  });

  it('renders a one-row grid as header + separator (no body rows)', () => {
    expect(renderMarkdownTable([['a', 'b']])).toBe('| a | b |\n| --- | --- |');
  });

  it('renders a header + body rows', () => {
    expect(
      renderMarkdownTable([
        ['h1', 'h2'],
        ['a', 'b'],
        ['1', '2'],
      ]),
    ).toBe('| h1 | h2 |\n| --- | --- |\n| a | b |\n| 1 | 2 |');
  });

  it('pads every row to the width of the widest', () => {
    expect(
      renderMarkdownTable([
        ['a', 'b', 'c'],
        ['1'],
      ]),
    ).toBe('| a | b | c |\n| --- | --- | --- |\n| 1 |  |  |');
  });

  it('keeps the cells of a row that is longer than the header', () => {
    expect(renderMarkdownTable([['a'], ['1', '2', '3']])).toBe(
      '| a |  |  |\n| --- | --- | --- |\n| 1 | 2 | 3 |',
    );
  });

  it('escapes pipes inside cells', () => {
    expect(renderMarkdownTable([['a|b']])).toBe('| a\\|b |\n| --- |');
  });

  it('escapes backslashes', () => {
    expect(renderMarkdownTable([['a\\b']])).toBe('| a\\\\b |\n| --- |');
  });

  it('escapes backticks', () => {
    expect(renderMarkdownTable([['`code`']])).toBe('| \\`code\\` |\n| --- |');
  });

  it('renders HTML and Markdown links as inert cell text', () => {
    expect(
      renderMarkdownTable([
        ['<script>alert(1)</script>', '![track](https://evil.test/pixel)', '&lt;b&gt;'],
      ]),
    ).toBe(
      '| &lt;script&gt;alert(1)&lt;/script&gt; | !\\[track\\](https:<wbr/>//evil.test/pixel) | &amp;lt;b&amp;gt; |\n' +
        '| --- | --- | --- |',
    );
  });

  it('splits GFM autolink literals so bare URLs and addresses stay text', () => {
    expect(
      renderMarkdownTable([
        ['see https://a.test/x', 'WWW.a.test', 'mailto:u@a.test', 'ask @team'],
      ]),
    ).toBe(
      '| see https:<wbr/>//a.test/x | WWW<wbr/>.a.test | mailto:u<wbr/>@a.test | ask @team |\n' +
        '| --- | --- | --- | --- |',
    );
  });

  it('escapes emphasis marks', () => {
    expect(renderMarkdownTable([['*a* _b_ ~~c~~']])).toBe(
      '| \\*a\\* \\_b\\_ \\~\\~c\\~\\~ |\n| --- |',
    );
  });

  it('encodes braces so MDX and template expressions stay text', () => {
    expect(renderMarkdownTable([['{1+1}', '{{ site.title }}']])).toBe(
      '| &#123;1+1&#125; | &#123;&#123; site.title &#125;&#125; |\n| --- | --- |',
    );
  });

  it('replaces embedded LF with <br>', () => {
    expect(renderMarkdownTable([['a\nb']])).toBe('| a<br>b |\n| --- |');
  });

  it('replaces embedded CRLF with <br>', () => {
    expect(renderMarkdownTable([['a\r\nb']])).toBe('| a<br>b |\n| --- |');
  });

  it('replaces lone CR with <br>', () => {
    expect(renderMarkdownTable([['a\rb']])).toBe('| a<br>b |\n| --- |');
  });

  it('splits autolinks next to escaped characters and only there', () => {
    expect(renderMarkdownTable([['*@@ @', 'a:/b//c', 'ww.a', ':///', 'a\n@']])).toBe(
      '| \\*<wbr/>@<wbr/>@ @ | a:/b//c | ww.a | :<wbr/>/// | a<br>@ |\n| --- | --- | --- | --- | --- |',
    );
  });

  it('renders more rows than a call takes arguments', () => {
    const table = renderMarkdownTable(Array.from({ length: 200_000 }, () => ['a']));
    expect(table).toBe(`| a |\n| --- |${'\n| a |'.repeat(199_999)}`);
  });

  it('stops once the escapes outgrow their budget', () => {
    expect(renderMarkdownTable([['a@'], ['*']], new ExportWriter(7))).toBe(
      '| a<wbr/>@ |\n| --- |\n| \\* |',
    );
    expect(() => renderMarkdownTable([['a@'], ['*']], new ExportWriter(6))).toThrow(ExportSizeError);
  });
});
