import { describe, expect, it } from 'vite-plus/test';
import {
  holdsLiteral,
  isSafeMultiSheetLink,
  isWorkbookChildLink,
  MAX_MULTI_SHEET_LINK_LENGTH,
  MAX_MULTI_SHEET_TITLE_LENGTH,
  MAX_MULTI_SHEETS,
} from '../src/multi.ts';

describe('multi-sheet trust policy', () => {
  it('publishes finite workbook and TOC limits', () => {
    expect(MAX_MULTI_SHEETS).toBe(256);
    expect(MAX_MULTI_SHEET_TITLE_LENGTH).toBe(256);
    expect(MAX_MULTI_SHEET_LINK_LENGTH).toBe(2_048);
  });

  it.each(['/room.1', '/caf%C3%A9', '/$&room', '/raw-unicode-東京'])(
    'accepts a same-origin single room segment: %s',
    (link) => {
      expect(isSafeMultiSheetLink(link)).toBe(true);
    },
  );

  it.each([
    '',
    '/',
    'room',
    '//evil.example',
    '/room/child',
    '/%',
    '/.',
    '/..',
    '/%2e%2e',
    '/room%2fchild',
    '/room%5cchild',
    '/room?x',
    '/room#x',
    '/room%22x',
    '/room!A1',
    '/room%0ax',
    '/room%7fx',
  ])('rejects a cross-boundary or malformed link: %s', (link) => {
    expect(isSafeMultiSheetLink(link)).toBe(false);
  });

  it('rejects a link beyond the bounded TOC cell length', () => {
    expect(isSafeMultiSheetLink('/' + 'a'.repeat(MAX_MULTI_SHEET_LINK_LENGTH))).toBe(false);
  });

  it('accepts the shortest and the exactly-capped link', () => {
    // Two chars is the shortest well-formed `/room` path.
    expect(isSafeMultiSheetLink('/a')).toBe(true);
    expect(
      isSafeMultiSheetLink('/' + 'a'.repeat(MAX_MULTI_SHEET_LINK_LENGTH - 1)),
    ).toBe(true);
  });

  it('accepts only numbered children of the selected workbook', () => {
    expect(isWorkbookChildLink('/book.1', 'book')).toBe(true);
    expect(isWorkbookChildLink('/caf%C3%A9.12', 'café')).toBe(true);
    expect(isWorkbookChildLink('/book.2', '')).toBe(false);
    // `/.1` is a safe link. With an empty workbook the prefix is `.`, so
    // skipping the guard accepts it as a child. An unsafe link must be
    // rejected before a second decode (which throws on `/%`).
    expect(isWorkbookChildLink('/.1', '')).toBe(false);
    expect(isWorkbookChildLink('/%', 'book')).toBe(false);
    expect(isWorkbookChildLink('//outside.test', 'book')).toBe(false);
    expect(isWorkbookChildLink('/other.1', 'book')).toBe(false);
    expect(isWorkbookChildLink('/book.0', 'book')).toBe(false);
    expect(isWorkbookChildLink('/book.01', 'book')).toBe(false);
    expect(isWorkbookChildLink('/book.1.extra', 'book')).toBe(false);
  });
});

it('distinguishes literal titles from formula results and absent cells', () => {
  expect(holdsLiteral({ datatype: 't', datavalue: '表' }, '表')).toBe(true);
  expect(holdsLiteral({ datatype: 'f', datavalue: '表' }, '表')).toBe(false);
  expect(holdsLiteral({ datatype: 't', datavalue: '表' }, '書')).toBe(false);
  expect(holdsLiteral(null, '表')).toBe(false);
});
