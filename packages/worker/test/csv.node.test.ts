import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('@ethercalc/socialcalc-headless', () => {
  class FormulaTextLimitError extends Error {}
  return {
    FormulaTextLimitError,
    MAX_SHEET_FORMULA_CHARS: 4,
    csvToSave: (csv: string) => {
      if (csv.startsWith('=')) throw new FormulaTextLimitError();
      if (csv === 'broken') throw new TypeError(csv);
      return `WRAPPED:${csv}`;
    },
  };
});

import { csvToSocialCalc, decodeDoubleEncoded } from '../src/lib/csv.ts';
import { ImportArchiveTooLargeError } from '../src/lib/xlsx-import.ts';

describe('csvToSocialCalc', () => {
  it('delegates to csvToSave', () => {
    expect(csvToSocialCalc('a,b\n1,2')).toBe('WRAPPED:a,b\n1,2');
  });

  it('answers too much formula text like any oversized import', () => {
    expect(() => csvToSocialCalc('=1+2+3')).toThrow(ImportArchiveTooLargeError);
    expect(() => csvToSocialCalc('=1+2+3')).toThrow('6 bytes (limit 4)');
    expect(() => csvToSocialCalc('broken')).toThrow(TypeError);
  });

  it('ends records at a lone CR like the import size preflight does', () => {
    expect(csvToSocialCalc('a,b\r1,2\r\n3,4\r\r\n"x\ry"\r')).toBe(
      'WRAPPED:a,b\n1,2\n3,4\n\n"x\ny"\n',
    );
  });
});

describe('decodeDoubleEncoded', () => {
  it('is idempotent for ASCII input', () => {
    const bytes = new TextEncoder().encode('Hello, World');
    expect(decodeDoubleEncoded(bytes)).toBe('Hello, World');
  });

  it('unwraps UTF-8 masquerading as Latin-1 (e.g. "\u00c3\u00a9" → "é")', () => {
    // "é" encoded as UTF-8 is 0xC3 0xA9. If a client mis-interpreted those
    // bytes as Latin-1 and then re-encoded them as UTF-8, we'd see the two
    // Unicode chars U+00C3 and U+00A9 in the result. The Phase 5 decoder
    // reverses that: the Latin-1 byte view restores the original two-byte
    // sequence, which a final UTF-8 decode resolves to "é".
    const doubleEncoded = new TextEncoder().encode('\u00c3\u00a9');
    expect(decodeDoubleEncoded(doubleEncoded)).toBe('é');
  });

  it('handles an empty payload', () => {
    expect(decodeDoubleEncoded(new Uint8Array())).toBe('');
  });
});
