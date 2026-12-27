import { describe, expect, it } from 'vite-plus/test';

import { createSpreadsheet } from '../src/index.js';

type Cell = { datavalue?: unknown; valuetype?: string };

/** Evaluates `formula` in Z1 after storing `texts` as plain text in A1, A2, ... */
function evaluate(formula: string, texts: string[] = []): Cell {
  const sheet = createSpreadsheet();
  sheet.executeCommand(
    [...texts.map((text, row) => `set A${row + 1} text t ${text}`), `set Z1 formula ${formula}`].join('\n'),
  );
  return sheet.exportCell('Z1') as Cell;
}

const value = (formula: string, texts?: string[]) => evaluate(formula, texts).datavalue;
const type = (formula: string, texts?: string[]) => evaluate(formula, texts).valuetype;

describe('TEXT', () => {
  it.each(['a&b', '1 < 2 > 0', '<b>bold</b>', '&amp; &lt; &nbsp; &#39;', 'say "hi"'])(
    'returns %s as plain data',
    (text) => {
      expect(value('TEXT(A1,"@")', [text])).toBe(text);
    },
  );

  it('keeps markup characters of the format and drops its styling', () => {
    expect(value('TEXT("a&b","[red]<@> & co")')).toBe('<a&b> & co');
    expect(value('TEXT(5,"[blue]0 ""<&>""")')).toBe('5 <&>');
    expect(value('TEXT(1234.5,"$#,##0.00")')).toBe('$1,234.50');
    expect(value('TEXT(5,"??0")')).toBe('  5');
  });

  it('still escapes the result when the cell is rendered', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand('set A1 text t <i>x</i>\nset B1 formula TEXT(A1,"@")');
    const html = sheet.createSheetHTML();
    expect(html).not.toContain('<i>');
    expect(html.split('&lt;i&gt;x&lt;/i&gt;')).toHaveLength(3);
  });
});

describe('wildcard XMATCH and XLOOKUP', () => {
  it.each([
    ['b*', ['abc', 'bcd'], 2],
    ['a?c', ['abcd', 'ABC'], 2],
    ['a.c', ['abc', 'a.c'], 2],
    ['(a+', ['a', '(a+'], 2],
    ['a~*', ['ab', 'a*'], 2],
    ['a~?', ['ab', 'a?'], 2],
    ['a~b*', ['ab', 'a~bc'], 2],
  ])('matches %s against whole cells', (pattern, texts, position) => {
    expect(value(`XMATCH("${pattern}",A1:A2,2)`, texts)).toBe(position);
  });

  it('distinguishes empty text, an empty pattern and a lone asterisk', () => {
    const sheet = createSpreadsheet();
    sheet.executeCommand(
      [
        'set A1 formula ""',
        'set A2 text t x',
        'set B1 formula XMATCH("*",A1:A2,2)',
        'set B2 formula XMATCH("",A1:A2,2,-1)',
        'set B3 formula XMATCH("**",A1:A2,2)',
      ].join('\n'),
    );
    expect(['B1', 'B2', 'B3'].map((coord) => (sheet.exportCell(coord) as Cell).datavalue)).toEqual([
      2, 1, 1,
    ]);
  });

  it('searches from the end and reports a missing match', () => {
    expect(value('XMATCH("a*",A1:A3,2,-1)', ['ab', 'ac', 'b'])).toBe(2);
    expect(type('XMATCH("z*",A1:A2,2)', ['ab', 'ac'])).toBe('e#N/A');
    expect(value('XLOOKUP("*c",A1:A2,A1:A2,"none",2)', ['ab', 'ac'])).toBe('ac');
    expect(value('XLOOKUP("z*",A1:A2,A1:A2,"none",2)', ['ab', 'ac'])).toBe('none');
  });
});

describe('REGEX functions', () => {
  it('matches literal text', () => {
    expect(value('REGEXMATCH("say hello","hello")')).toBe(1);
    expect(value('REGEXMATCH("say hello","Hello")')).toBe(0);
    expect(value('REGEXEXTRACT("say hello","hell")')).toBe('hell');
    expect(type('REGEXEXTRACT("say hello","bye")')).toBe('e#N/A');
    expect(value('REGEXREPLACE("a-b-c","-","+")')).toBe('a+b+c');
  });

  it('reads escaped metacharacters as themselves', () => {
    expect(value(String.raw`REGEXMATCH("5x00","5\.00")`)).toBe(0);
    expect(value(String.raw`REGEXEXTRACT("costs $5.00","\$5\.00")`)).toBe('$5.00');
    expect(value(String.raw`REGEXREPLACE("c:\d","\\","/")`)).toBe('c:/d');
  });

  it('inserts the replacement verbatim', () => {
    expect(value('REGEXREPLACE("abc","b","$&$1")')).toBe('a$&$1c');
    expect(value(String.raw`REGEXREPLACE("abc","b","\\1")`)).toBe(String.raw`a\1c`);
    expect(type(String.raw`REGEXREPLACE("abc","b","\1")`)).toBe('e#VALUE!');
  });

  it.each(['a+', 'a*', '^a', 'a$', 'a.', 'a|b', '[a]', '(a)', 'a{1}', 'a?', String.raw`\d`, String.raw`\x61`, '\\', ''])(
    'refuses the pattern "%s"',
    (pattern) => {
      expect(type(`REGEXMATCH("aab1","${pattern}")`)).toBe('e#VALUE!');
      expect(type(`REGEXEXTRACT("aab1","${pattern}")`)).toBe('e#VALUE!');
      expect(type(`REGEXREPLACE("aab1","${pattern}","x")`)).toBe('e#VALUE!');
    },
  );

  it('lets a formula handle a refused pattern and passes argument errors on', () => {
    expect(value('IFERROR(REGEXMATCH("aab","a+"),"unsupported")')).toBe('unsupported');
    expect(type('REGEXMATCH(NA(),"a")')).toBe('e#N/A');
  });
});
