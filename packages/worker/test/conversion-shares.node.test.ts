// not Bend: exercise asynchronous ownership through the runtime request context.
import { expect, it, vi } from 'vite-plus/test';
import { withImportCapacity, reserveConversion } from '../src/lib/import-capacity.ts';
import { chargeExport, withExportHold } from '../src/lib/export-budget.ts';

const Mi = 1024 * 1024;
const empty = async () => {};
const expectBusy = async (value: Response | void, kind: string) => {
  expect(value?.status).toBe(503);
  expect(value?.headers.get('Retry-After')).toBe('5');
  expect(await value?.text()).toBe(kind);
};

it('holds a resized conversion slot through awaits and frees it on exceptions', async () => {
  const busy = 'Import capacity busy';
  const skipped = vi.fn(empty);
  await expect(withImportCapacity(async () => {
    expect(reserveConversion(4 * Mi)).toBeUndefined();
    await withImportCapacity(async () => {
      expect(await withImportCapacity(empty, 'csv')).toBeUndefined();
      expect(reserveConversion(12 * Mi)).toBeUndefined();
      await expectBusy(await withImportCapacity(skipped, 'csv'), busy);
      await expectBusy(reserveConversion(12 * Mi + 1), busy);
      expect(reserveConversion(1)).toBeUndefined();
      await expectBusy(await withImportCapacity(skipped, 'csv'), busy);
    }, 'csv');
    expect(reserveConversion(4 * Mi + 1)).toBeUndefined();
    expect(await withImportCapacity(empty, 'csv')).toBeUndefined();
    await expectBusy(await withImportCapacity(skipped, 'append'), busy);
    expect(reserveConversion(12 * Mi + 1)).toBeUndefined();
    await expectBusy(await withImportCapacity(skipped, 'csv'), busy);
    throw new Error('conversion stopped');
  }, 'csv')).rejects.toThrow('conversion stopped');
  expect(skipped).not.toHaveBeenCalled();
  const admitted = vi.fn(empty);
  await withImportCapacity(admitted);
  expect(admitted).toHaveBeenCalledOnce();
});

function client(ip: string) {
  const raw = new Request('https://example.test/', { headers: { 'CF-Connecting-IP': ip } });
  return { req: { raw } } as Parameters<typeof withExportHold>[0];
}

it.each([
  ['192.0.2.1', 160], ['192.0.2.2', 224],
] as const)('reserves room for another export when the second client is %s', async (ip, limit) => {
  const base = 128 * 1024;
  const first = client('192.0.2.1');
  const result = await withExportHold(first, async (outer) => {
    expect(chargeExport(outer, 40 * Mi - base)).toBe(true);
    return withExportHold(client(ip), async (inner) => {
      expect(inner).not.toEqual(outer);
      const remaining = (limit - 40) * Mi / 2 - base;
      expect(chargeExport(inner, remaining + 1)).toBe(false);
      expect(chargeExport(inner, remaining - 1)).toBe(true);
      expect(chargeExport(inner, 1)).toBe(true);
      expect(chargeExport(inner, 1)).toBe(false);
      return 'finished';
    });
  });
  expect(result).toBe('finished');
});
