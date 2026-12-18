import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('@ethercalc/socialcalc-headless', () => ({
  // Return a recognisable shape so we can assert it flows through.
  csvToSave: (csv: string) => `SC:${csv}`,
}));

import { classifyRequestBody, requestedRoom } from '../src/handlers/rooms.ts';
import { MAX_SOCIALCALC_COL } from '../src/lib/command-limits.ts';
import { ImportDimensionsTooLargeError } from '../src/lib/xlsx-import.ts';

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

describe('classifyRequestBody', () => {
  it('parses JSON body with snapshot string', () => {
    const out = classifyRequestBody(
      'application/json',
      enc('{"snapshot":"save-text"}'),
    );
    expect(out).toEqual({ kind: 'save', snapshot: 'save-text' });
  });

  it('parses JSON with charset param', () => {
    const out = classifyRequestBody(
      'application/json; charset=utf-8',
      enc('{"snapshot":"x"}'),
    );
    expect(out).toEqual({ kind: 'save', snapshot: 'x' });
  });

  it('treats malformed JSON as empty', () => {
    const out = classifyRequestBody('application/json', enc('{not json'));
    expect(out).toEqual({ kind: 'empty' });
  });

  it('treats JSON missing snapshot as empty', () => {
    const out = classifyRequestBody('application/json', enc('{"room":"r"}'));
    expect(out).toEqual({ kind: 'empty' });
  });

  it('treats JSON with non-string snapshot as empty', () => {
    const out = classifyRequestBody(
      'application/json',
      enc('{"snapshot":42}'),
    );
    expect(out).toEqual({ kind: 'empty' });
  });

  it('treats JSON with null payload as empty', () => {
    const out = classifyRequestBody('application/json', enc('null'));
    expect(out).toEqual({ kind: 'empty' });
  });

  it('passes text/x-socialcalc body through as snapshot', () => {
    const out = classifyRequestBody('text/x-socialcalc', enc('sheet:…'));
    expect(out).toEqual({ kind: 'save', snapshot: 'sheet:…' });
  });

  it('passes text/plain body through as snapshot', () => {
    const out = classifyRequestBody('text/plain; charset=utf-8', enc('x'));
    expect(out).toEqual({ kind: 'save', snapshot: 'x' });
  });

  it('empty body on unknown content-type becomes empty', () => {
    const out = classifyRequestBody('text/plain', enc(''));
    expect(out).toEqual({ kind: 'empty' });
  });

  it('converts text/csv to save via csvToSave', () => {
    const out = classifyRequestBody('text/csv', enc('a,b\n1,2'));
    expect(out).toEqual({ kind: 'save', snapshot: 'SC:a,b\n1,2' });
  });

  it('bounds CSV before invoking the conversion for either accepted encoding', () => {
    const oversized = enc(`${'x,'.repeat(MAX_SOCIALCALC_COL)}x`);
    expect(() => classifyRequestBody('text/csv', oversized))
      .toThrow(ImportDimensionsTooLargeError);
    expect(() => classifyRequestBody('text/x-ethercalc-csv-double-encoded', oversized))
      .toThrow(ImportDimensionsTooLargeError);
  });

  it('handles text/x-ethercalc-csv-double-encoded', () => {
    // Simple ASCII CSV survives the UTF-8 → Latin-1 → UTF-8 round-trip.
    const out = classifyRequestBody(
      'text/x-ethercalc-csv-double-encoded',
      enc('a,b\n1,2'),
    );
    expect(out).toEqual({ kind: 'save', snapshot: 'SC:a,b\n1,2' });
  });

  it('empty XLSX body is flagged as empty, not parsed', () => {
    const out = classifyRequestBody(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      new Uint8Array(),
    );
    expect(out).toEqual({ kind: 'empty' });
  });

  it('garbage XLSX body returns xlsx-deferred', () => {
    const out = classifyRequestBody(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      enc('not a real xlsx'),
    );
    expect(out).toEqual({ kind: 'xlsx-deferred' });
  });
});

describe('requestedRoom', () => {
  it('returns the room a JSON body names', () => {
    expect(
      requestedRoom('Application/JSON; charset=utf-8', enc('{"room":"r","snapshot":"s"}')),
    ).toBe('r');
  });

  it.each(['{"room":""}', '{"room":1}', '{}', '[]', 'null', '{not json'])(
    'returns undefined for %s',
    (text) => {
      expect(requestedRoom('application/json', enc(text))).toBeUndefined();
    },
  );

  it('ignores other content types', () => {
    expect(requestedRoom('text/plain', enc('{"room":"r"}'))).toBeUndefined();
    expect(requestedRoom('', enc('{"room":"r"}'))).toBeUndefined();
  });
});
