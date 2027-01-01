// not Bend: Vitest unit tests for template-sanitize.ts line/save rewriter.
import { describe, expect, it } from 'vite-plus/test';

import {
  flattenUntrustedTemplateLine,
  flattenUntrustedTemplateSave,
} from '../src/lib/template-sanitize.ts';

describe('flattenUntrustedTemplateSave (ANT-2026-YTCUADOW)', () => {
  it('returns empty string unchanged', () => {
    expect(flattenUntrustedTemplateSave('')).toBe('');
  });

  it('converts vtf formulas and vtc constant expressions to stored vt values without recalculation', () => {
    const save = [
      'socialcalc:version:1.5',
      'sheet:c:26:r:31:tvf:1',
      'cell:A1:t:Salary',
      'cell:Z1:vtf:n:0:IF(ISNUMBER("dial"!A1),120000*(1+MOD(INT(B1/4^"dial"!A1),4)),0):cf:1',
      'cell:Z2:vtc:n:42:40+2:b:1:2:3:4:f:1',
      'cell:B1:vt:n:12345:validation:list\\ca,b:ro:yes',
      'name:TIMING:desc:=REPT("a",B1)',
      'condfmt:A1\\cB2:gt:0:1',
      'col:Z:hide:yes',
    ].join('\n');

    expect(flattenUntrustedTemplateSave(save)).toBe(
      [
        'socialcalc:version:1.5',
        'sheet:c:26:r:31:tvf:1',
        'cell:A1:t:Salary',
        'cell:Z1:vt:n:0:cf:1',
        'cell:Z2:vt:n:42:b:1:2:3:4:f:1',
        'cell:B1:vt:n:12345:ro:yes',
        'col:Z:hide:yes',
      ].join('\n'),
    );
  });

  it('preserves CRLF endings, trailing empty tokens, and truncated vtf/vtc fields safely', () => {
    expect(flattenUntrustedTemplateLine('cell:A1:vtf:t:hello:1+1\r')).toBe('cell:A1:vt:t:hello\r');
    expect(flattenUntrustedTemplateLine('col:A:vtf:n:1:1+1')).toBe('col:A:vtf:n:1:1+1');
    expect(flattenUntrustedTemplateLine('cell:A1:t:ok::vtf:n:1:1+1\r')).toBe('cell:A1:t:ok::vtf:n:1:1+1\r');
    expect(flattenUntrustedTemplateLine('cell:A1:t:ok::x:vtf:n:1:1+1\r')).toBe('cell:A1:t:ok::x:vtf:n:1:1+1\r');
    expect(flattenUntrustedTemplateLine('cell:A1:b:1:2:3:vtf:vtf:n:7:1+1')).toBe('cell:A1:b:1:2:3:vtf:vt:n:7');
    expect(flattenUntrustedTemplateLine('cell:A1:vtf')).toBe('cell:A1:vt::');
    expect(flattenUntrustedTemplateLine('name:X::=A1\r')).toBeNull();
    expect(flattenUntrustedTemplateLine('condfmt:A1:gt:1:1\r')).toBeNull();
  });
});
