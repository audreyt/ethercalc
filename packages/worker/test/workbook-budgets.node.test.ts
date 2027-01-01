// not Bend: exercise the worker's actual SheetJS and Hono integration.
import { describe, expect, it } from 'vite-plus/test';
import { chargeExport, MAX_EXPORT_CHARS_PER_CLIENT, withExportHold } from '../src/lib/export-budget.ts';
import { csvToBinaryWorkbook, writtenTextChars } from '../src/lib/xlsx-build.ts';
import {
  DEFAULT_WORKBOOK_READ_LIMITS,
  ImportArchiveTooLargeError,
  ImportTooLargeError,
  readBoundedWorkbook,
} from '../src/lib/xlsx-import.ts';

describe('workbook accounting', () => {
  it.each(['xlsx', 'ods', 'fods'] as const)('round trips Unicode in %s', (format) => {
    const bytes = csvToBinaryWorkbook('臺北,é&港\n', format);
    const book = readBoundedWorkbook(bytes);
    const sheet = book.Sheets[book.SheetNames[0]!];
    expect([sheet?.A1?.v, sheet?.B1?.v]).toEqual(['臺北', 'é&港']);
  });

  it('counts escaped XML as UTF-8 bytes when requested', () => {
    expect(writtenTextChars('é&港😀', false, true)).toBe(2 + 5 + 3 + 4);
  });

  it('resets per-book limits after a refused read', () => {
    const bytes = csvToBinaryWorkbook('one,two\n', 'xlsx');
    const read = (limits: Partial<typeof DEFAULT_WORKBOOK_READ_LIMITS>) =>
      readBoundedWorkbook(bytes, undefined, undefined, { ...DEFAULT_WORKBOOK_READ_LIMITS, ...limits });
    expect(() => read({ maxMarkup: 1 })).toThrow(ImportArchiveTooLargeError);
    expect(() => read({ maxSheets: 0 })).toThrow(ImportArchiveTooLargeError);
    expect(() => read({ maxCells: 1 })).toThrow(ImportTooLargeError);
    expect(read({ maxCells: 2 }).SheetNames).toHaveLength(1);
  });

  it('releases a failed export before the next request', async () => {
    const ctx = { req: { raw: new Request('https://example.test/') } } as Parameters<typeof withExportHold>[0];
    const run = () => withExportHold(ctx, async () => 'ok');
    await expect(withExportHold(ctx, async (id) => {
      expect(chargeExport(id, MAX_EXPORT_CHARS_PER_CLIENT)).toBe(true);
      const busy = await run();
      expect(busy).toBeInstanceOf(Response);
      expect((busy as Response).status).toBe(503);
      expect((busy as Response).headers.get('Retry-After')).toBe('5');
      throw new Error('export cancelled');
    })).rejects.toThrow('export cancelled');
    expect(await run()).toBe('ok');
  });
});
