// not Bend: checks requests and parsed rows; which rows become tabs is decided in ../src/tab-strip/kernel.mjs.
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  encodeSocialCalcText,
  HackFoldr,
  parseTocBody,
  tocRowsEqual,
  type FetchImpl,
} from '../src/Foldr.ts';
import {
  MAX_MULTI_SHEETS,
  MAX_MULTI_SHEET_TITLE_LENGTH,
} from '@ethercalc/shared';

interface FakeRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function makeFetch(
  responses: Array<
    | { ok?: boolean; status?: number; json?: unknown; etag?: string; throwError?: boolean }
    | undefined
  >,
): { fetchImpl: FetchImpl; calls: FakeRequest[] } {
  const calls: FakeRequest[] = [];
  let i = 0;
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    const method = init?.method ?? 'GET';
    const bodyIn = init?.body;
    calls.push({
      url,
      method,
      headers: (init?.headers as Record<string, string>) ?? {},
      body: typeof bodyIn === 'string' ? bodyIn : undefined,
    });
    const r = responses[i++];
    if (!r || r.throwError) throw new Error('fake network failure');
    const ok = r.ok ?? true;
    const jsonPayload = r.json;
    return {
      ok,
      status: r.status ?? (ok ? 200 : 500),
      headers: new Headers(r.etag ? { etag: r.etag } : {}),
      async json() {
        if (jsonPayload === '__THROW__') throw new Error('bad json');
        return jsonPayload;
      },
    } as unknown as Response;
  };
  return { fetchImpl, calls };
}

const HEADER_CELLS = {
  A1: { datatype: 't', datavalue: '#url' },
  B1: { datatype: 't', datavalue: '#title' },
};

describe('HackFoldr', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('strips trailing slashes from the base URL', () => {
    const f = new HackFoldr('http://x///');
    expect(f.base).toBe('http://x');
  });

  it('defaults fetchImpl to global fetch when none given', () => {
    const originalFetch = globalThis.fetch;
    const spy = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    globalThis.fetch = spy as unknown as typeof fetch;
    try {
      const f = new HackFoldr('http://x');
      void f.fetch('r');
      expect(spy).toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('carries a workbook capability through TOC reads and sheet mutations', async () => {
    const { fetchImpl, calls } = makeFetch([
      { json: [['#url', '#title'], ['/r.1', 'Sheet1']] },
      { status: 201, json: { sheet: { subroom: 'r.2', link: '/r.2', title: 'Sheet2', row: 3 } } },
      { ok: true },
      { ok: true },
      { ok: true, json: {} },
    ]);
    const foldr = new HackFoldr('http://x', {
      auth: 'a+b',
      fetchImpl,
      requestIdFactory: () => 'keyed_add',
    });
    await foldr.fetch('r');
    await foldr.push({ link: '/r.2', title: 'Sheet2', row: 3 });
    await foldr.setAt(0, { title: 'Renamed' });
    await foldr.deleteAt(1);
    await foldr.postCsv('/r.3', 'Sheet3');

    expect(calls.map((call) => call.url)).toEqual([
      'http://x/_/r/csv.json?toc=1&auth=a%2Bb',
      'http://x/_/=r/sheet?auth=a%2Bb',
      'http://x/_/r?auth=a%2Bb',
      'http://x/_/r?auth=a%2Bb',
      'http://x/_/r?auth=a%2Bb',
    ]);
  });

  describe('fetch()', () => {
    it('dedupes duplicate links, keeping the last server row (#727)', async () => {
      const { fetchImpl } = makeFetch([
        {
          json: [
            ['#url', '#title'],
            ['/r.1', 'Sheet1'],
            ['/r.1', 'Sheet1'],
            ['/r.2', 'Sheet2'],
          ],
        },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      expect(f.rows).toEqual([
        { link: '/r.1', title: 'Sheet1', row: 3 },
        { link: '/r.2', title: 'Sheet2', row: 4 },
      ]);
    });

    it('parses a TOC response, dropping the header row', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#url', '#title'], ['/r.1', 'Sheet1'], ['/r.2', 'Sheet2']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      expect(calls[0]?.url).toBe('http://x/_/r/csv.json?toc=1');
      expect(f.rows).toEqual([
        { link: '/r.1', title: 'Sheet1', row: 2 },
        { link: '/r.2', title: 'Sheet2', row: 3 },
      ]);
    });

    it('skips rows without a link and rows starting with #', async () => {
      const { fetchImpl } = makeFetch([
        {
          json: [
            ['#url', '#title'],
            ['', 'blank-link'],
            ['#note', 'note row'],
            ['/r.3', 'Real'],
          ],
        },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      expect(f.rows).toEqual([{ link: '/r.3', title: 'Real', row: 4 }]);
    });

    it('defaults missing titles to SheetN (1-based counter)', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#u', '#t'], ['/r.1', ''], ['/r.2', '']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      expect(f.rows.map((r) => r.title)).toEqual(['Sheet1', 'Sheet2']);
    });

    it('ignores non-array entries in the body', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#u', '#t'], 'not-a-row', ['/r.1', 'ok']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      expect(f.rows).toEqual([{ link: '/r.1', title: 'ok', row: 3 }]);
    });

    it('coerces non-string link/title to empty string (skips empties)', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#u', '#t'], [1, 2], [null, null], ['/r.3', undefined]] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      expect(f.rows).toEqual([{ link: '/r.3', title: 'Sheet3', row: 4 }]);
    });

    it('auto-seeds a non-existent workbook through the guarded sheet route', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['']] },
        { json: {} },
        {
          status: 201,
          json: {
            sheet: { subroom: 'r.4', link: '/r.4', title: 'Server Seed', row: 5 },
          },
        },
      ]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'seed_nonexistent',
      });
      await f.fetch('r');

      expect(f.rows).toEqual([{ link: '/r.4', title: 'Server Seed', row: 5 }]);
      expect(f.wasNonExistent).toBe(false);
      expect(f.wasEmpty).toBe(false);
      expect(calls).toHaveLength(3);
      expect(calls[1]).toMatchObject({ url: 'http://x/_/r/cells', method: 'GET' });
      expect(calls[2]).toMatchObject({
        url: 'http://x/_/=r/sheet',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
      });
      expect(JSON.parse(calls[2]?.body ?? '')).toEqual({
        title: 'Sheet1',
        requestId: 'seed_nonexistent',
      });
    });

    it('never seeds a room that holds an ordinary sheet', async () => {
      // Opening `/=room` is a plain navigation (a cross-site link is enough),
      // so it must not write into a room that is not an unused workbook.
      const bodies: unknown[] = [
        [['Name', 'Salary'], ['Ann', '10']],
        [['#url', '#title'], ['/other', 'Elsewhere']],
        [['#url', '#title'], 'not-a-row'],
        [['#url', '#title', 'note']],
        [['#url']],
        ['not-a-row'],
      ];
      for (const json of bodies) {
        const { fetchImpl, calls } = makeFetch([{ json }, { json: { A1: { datavalue: 'x' } } }]);
        const f = new HackFoldr('http://x', { auth: 'k', fetchImpl });
        await f.fetch('r');

        expect(f.rows).toEqual([]);
        expect(f.wasNonExistent).toBe(false);
        expect(f.wasEmpty).toBe(false);
        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
          'GET http://x/_/r/csv.json?toc=1&auth=k',
          'GET http://x/_/r/cells?auth=k',
        ]);
      }
    });

    it('never seeds a sheet whose stored cells only render blank', async () => {
      // csv.json is display text: unfilled formulas look like an empty grid.
      const { fetchImpl, calls } = makeFetch([
        { json: [['', '']] },
        { json: { A1: { formula: 'IF(D1>0,D1*2,"")', datavalue: '' } } },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');

      expect(f.rows).toEqual([]);
      expect(f.wasEmpty).toBe(false);
      expect(calls.every((call) => call.method === 'GET')).toBe(true);
    });

    it('never seeds a sheet whose stored cells only render the TOC header', async () => {
      // A formula shows whatever the room it reads holds, header and blanks
      // included, and that room may be open to anyone.
      const { A1, B1 } = HEADER_CELLS;
      const stored: unknown[] = [
        { A1: { ...A1, datatype: 'f' }, B1: { ...B1, datatype: 'f' } },
        { A1: { ...A1, datatype: 'f' }, B1 },
        { A1, B1: { ...B1, datatype: 'f' } },
        { A1, B1, A2: { datatype: 'f', datavalue: '' } },
        { A1, B1, C3: { datatype: 'v', datavalue: 7 } },
        { A1: B1, B1: A1 },
        { A1 },
        { B1 },
        null,
      ];
      for (const json of stored) {
        const { fetchImpl, calls } = makeFetch([{ json: [['#url', '#title']] }, { json }]);
        const f = new HackFoldr('http://x', { fetchImpl });
        await f.fetch('r');

        expect(f.rows).toEqual([]);
        expect(f.wasEmpty).toBe(false);
        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
          'GET http://x/_/r/csv.json?toc=1',
          'GET http://x/_/r/cells',
        ]);
      }
    });

    it('never seeds a sheet that only renders as the header', async () => {
      const stored: Array<Record<string, unknown>> = [
        { A1: { datatype: 'f', datavalue: '#url' } },
        { B1: { datatype: 'f', datavalue: '#title' } },
        { B1: undefined },
        { A2: { datatype: 'f', datavalue: '' } },
        { D4: { datatype: 'v', datavalue: 12 } },
      ];
      for (const cells of stored) {
        const { fetchImpl, calls } = makeFetch([
          { json: [['#url', '#title'], ['', '']] },
          { json: { ...HEADER_CELLS, ...cells } },
        ]);
        const f = new HackFoldr('http://x', { fetchImpl });
        await f.fetch('r');

        expect(f.rows).toEqual([]);
        expect(f.wasEmpty).toBe(false);
        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
          'GET http://x/_/r/csv.json?toc=1',
          'GET http://x/_/r/cells',
        ]);
      }
    });

    it('never seeds when the room cannot be shown to be unused', async () => {
      const unverified: Array<Parameters<typeof makeFetch>[0]> = [
        [{ throwError: true }, { throwError: true }],
        [{ ok: false, status: 403 }, { ok: false, status: 403 }],
        [{ json: [] }, { json: null }],
        [{ json: [['']] }, { json: [] }],
        [{ json: [['']] }, { json: 'cells' }],
      ];
      for (const responses of unverified) {
        const { fetchImpl, calls } = makeFetch(responses);
        const f = new HackFoldr('http://x', { fetchImpl });
        await f.fetch('r');

        expect(f.rows).toEqual([]);
        expect(f.wasNonExistent).toBe(false);
        expect(f.wasEmpty).toBe(false);
        expect(calls).toHaveLength(2);
        expect(calls.every((call) => call.method === 'GET')).toBe(true);
      }
    });

    it('auto-seeds a header-only workbook through the guarded sheet route', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#url', '#title']] },
        { json: { ...HEADER_CELLS, A2: { datatype: null, datavalue: '' } } },
        {
          status: 201,
          json: {
            sheet: { subroom: 'r.2', link: '/r.2', title: 'Sheet1', row: 2 },
          },
        },
      ]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'seed_empty',
      });
      await f.fetch('r');

      expect(f.rows).toEqual([{ link: '/r.2', title: 'Sheet1', row: 2 }]);
      expect(f.wasEmpty).toBe(false);
      expect(calls).toHaveLength(3);
      expect(calls[2]?.url).toBe('http://x/_/=r/sheet');
      expect(JSON.parse(calls[2]?.body ?? '')).toEqual({
        title: 'Sheet1',
        requestId: 'seed_empty',
      });
    });

    it('seeds on plain-HTTP pages, where crypto.randomUUID is unavailable', async () => {
      // Browsers expose randomUUID only in secure contexts; getRandomValues stays.
      const realCrypto = globalThis.crypto;
      vi.stubGlobal('crypto', { getRandomValues: realCrypto.getRandomValues.bind(realCrypto) });
      try {
        const { fetchImpl, calls } = makeFetch([
          { json: [['#url', '#title']] },
          { json: HEADER_CELLS },
          {
            status: 201,
            json: { sheet: { subroom: 'r.1', link: '/r.1', title: 'Sheet1', row: 2 } },
          },
        ]);
        const f = new HackFoldr('http://x', { fetchImpl });
        await f.fetch('r');

        expect(f.rows).toEqual([{ link: '/r.1', title: 'Sheet1', row: 2 }]);
        expect(JSON.parse(calls[2]?.body ?? '').requestId).toMatch(/^[0-9a-f]{32}$/);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('survives a thrown TOC fetch and seeds a room with no cells', async () => {
      const { fetchImpl } = makeFetch([
        { throwError: true },
        { json: {} },
        {
          status: 201,
          json: { sheet: { subroom: 'r.1', link: '/r.1', title: 'Sheet1', row: 2 } },
        },
      ]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'seed_after_throw',
      });
      await f.fetch('r');
      expect(f.rows).toEqual([{ link: '/r.1', title: 'Sheet1', row: 2 }]);
    });

    it('survives a rejected TOC fetch and seeds a room with no cells', async () => {
      const { fetchImpl } = makeFetch([
        { ok: false },
        { json: {} },
        {
          status: 201,
          json: { sheet: { subroom: 'r.1', link: '/r.1', title: 'Sheet1', row: 2 } },
        },
      ]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'seed_after_reject',
      });
      await f.fetch('r');
      expect(f.rows).toEqual([{ link: '/r.1', title: 'Sheet1', row: 2 }]);
    });

    it('keeps empty rows and init flags when automatic seeding fails', async () => {
      const rejected = makeFetch([{ json: [] }, { json: {} }, { ok: false, status: 409 }]);
      const rejectedFoldr = new HackFoldr('http://x', {
        fetchImpl: rejected.fetchImpl,
        requestIdFactory: () => 'seed_rejected',
      });
      await rejectedFoldr.fetch('r');
      expect(rejectedFoldr.rows).toEqual([]);
      expect(rejectedFoldr.wasNonExistent).toBe(true);
      expect(rejectedFoldr.wasEmpty).toBe(true);

      const malformed = makeFetch([
        { json: [['#url', '#title']] },
        { json: HEADER_CELLS },
        {
          status: 201,
          json: {
            sheet: {
              subroom: 'r.1',
              link: '//evil.example',
              title: 'Sheet1',
              row: 2,
            },
          },
        },
      ]);
      const malformedFoldr = new HackFoldr('http://x', {
        fetchImpl: malformed.fetchImpl,
        requestIdFactory: () => 'seed_malformed',
      });
      await malformedFoldr.fetch('r');
      expect(malformedFoldr.rows).toEqual([]);
      expect(malformedFoldr.wasEmpty).toBe(true);

      const throwing = makeFetch([
        { json: [['#url', '#title']] },
        { json: HEADER_CELLS },
        { throwError: true },
      ]);
      const throwingFoldr = new HackFoldr('http://x', {
        fetchImpl: throwing.fetchImpl,
        requestIdFactory: () => 'seed_throwing',
      });
      await throwingFoldr.fetch('r');
      expect(throwingFoldr.rows).toEqual([]);
      expect(throwingFoldr.wasEmpty).toBe(true);
    });
  });

  describe('size/lastIndex/lastRow/links/titles/at', () => {
    it('returns {} from lastRow/at when empty', async () => {
      const f = new HackFoldr('http://x', {
        fetchImpl: makeFetch([]).fetchImpl,
      });
      expect(f.size()).toBe(0);
      expect(f.lastIndex()).toBe(-1);
      expect(f.lastRow()).toEqual({});
      expect(f.at(0)).toEqual({});
      expect(f.links()).toEqual([]);
      expect(f.titles()).toEqual([]);
    });

    it('reports the correct counts after populate', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A'], ['/r.2', 'B']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      expect(f.size()).toBe(2);
      expect(f.lastIndex()).toBe(1);
      expect(f.lastRow()).toMatchObject({ title: 'B' });
      expect(f.links()).toEqual(['/r.1', '/r.2']);
      expect(f.titles()).toEqual(['A', 'B']);
      expect(f.at(0)).toMatchObject({ title: 'A' });
      expect(f.at(99)).toEqual({});
    });
  });

  describe('push()', () => {
    it('uses the guarded route and mounts authoritative server metadata', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        {
          status: 201,
          json: {
            sheet: {
              subroom: 'r.11',
              link: '/r.11',
              title: 'Server Assigned',
              row: 12,
            },
          },
        },
      ]);
      const f = new HackFoldr('http://x/', {
        fetchImpl,
        requestIdFactory: () => 'push_req_1',
      });
      await f.fetch('r');
      const proposed = {
        link: '/client-proposal',
        title: 'New',
        row: 99,
      };

      await expect(f.push(proposed)).resolves.toBe(f);
      expect(calls[1]).toMatchObject({
        url: 'http://x/_/=r/sheet',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
      });
      expect(JSON.parse(calls[1]?.body ?? '')).toEqual({
        title: 'New',
        requestId: 'push_req_1',
      });
      expect(f.rows[1]).toEqual({
        link: '/r.11',
        title: 'Server Assigned',
        row: 12,
      });
      expect(proposed).toEqual(f.rows[1]);
    });

    it('caps the requested title before sending it to the guarded route', async () => {
      const cappedTitle = 't'.repeat(MAX_MULTI_SHEET_TITLE_LENGTH);
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        {
          status: 201,
          json: {
            sheet: { subroom: 'r.2', link: '/r.2', title: cappedTitle, row: 3 },
          },
        },
      ]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'title_cap',
      });
      await f.fetch('r');
      await f.push({
        link: '/proposal',
        title: `${cappedTitle}overflow`,
        row: 0,
      });

      expect(JSON.parse(calls[1]?.body ?? '')).toEqual({
        title: cappedTitle,
        requestId: 'title_cap',
      });
    });

    it('leaves rows unchanged when the guarded request is rejected', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        { ok: false, status: 409 },
      ]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'rejected_push',
      });
      await f.fetch('r');

      await expect(f.push({ link: '/proposal', title: 'New', row: 0 })).resolves.toBe(f);
      expect(f.rows).toEqual([{ link: '/r.1', title: 'A', row: 2 }]);
    });

    it('rejects malformed 201 sheet responses without mounting a row', async () => {
      const malformed = [
        {},
        { sheet: null },
        { sheet: { subroom: 'r.2', link: '//evil.example', title: 'New', row: 3 } },
        { sheet: { subroom: 'other.2', link: '/other.2', title: 'New', row: 3 } },
        { sheet: { subroom: 'r.3', link: '/r.2', title: 'New', row: 3 } },
        { sheet: { subroom: '', link: '/r.2', title: 'New', row: 3 } },
        {
          sheet: {
            subroom: 'r.2',
            link: '/r.2',
            title: 't'.repeat(MAX_MULTI_SHEET_TITLE_LENGTH + 1),
            row: 3,
          },
        },
        { sheet: { subroom: 'r.2', link: '/r.2', title: 'New', row: 3.5 } },
      ];
      const { fetchImpl } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        ...malformed.map((json) => ({ status: 201, json })),
      ]);
      let request = 0;
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => `malformed_${request++}`,
      });
      await f.fetch('r');

      for (const _ of malformed) {
        await f.push({ link: '/proposal', title: 'New', row: 0 });
      }
      expect(f.rows).toEqual([{ link: '/r.1', title: 'A', row: 2 }]);
    });

    it('leaves rows unchanged when the guarded request or JSON body throws', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        { throwError: true },
        { status: 201, json: '__THROW__' },
      ]);
      let request = 0;
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => `throwing_${request++}`,
      });
      await f.fetch('r');

      await f.push({ link: '/proposal', title: 'Network throw', row: 0 });
      await f.push({ link: '/proposal', title: 'JSON throw', row: 0 });
      expect(f.rows).toEqual([{ link: '/r.1', title: 'A', row: 2 }]);
    });

    it('rejects unsafe links and invalid request IDs without making a request', async () => {
      const { fetchImpl, calls } = makeFetch([]);
      const unsafeLink = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'valid_request',
      });
      await unsafeLink.push({
        link: 'https://evil.example',
        title: 'Evil',
        row: 0,
      });
      const invalidRequestId = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'not valid!',
      });
      await invalidRequestId.push({ link: '/safe', title: 'Safe', row: 0 });
      const throwingRequestId = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => {
          throw new Error('request id unavailable');
        },
      });
      await throwingRequestId.push({ link: '/safe', title: 'Safe', row: 0 });

      expect(calls).toHaveLength(0);
      expect(unsafeLink.rows).toEqual([]);
      expect(invalidRequestId.rows).toEqual([]);
      expect(throwingRequestId.rows).toEqual([]);
    });
  });

  describe('setAt()', () => {
    it('sends a title command when patch.title is defined', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        { ok: true, json: null },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await f.setAt(0, { title: 'Renamed' });
      expect(calls[1]?.body).toBe('set B2 text t Renamed');
      expect(f.at(0)).toMatchObject({ title: 'Renamed' });
    });

    it('encodes title metacharacters without creating a second command', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        { ok: true, json: null },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await f.setAt(0, { title: 'Quarter:1\\draft\r\nset A9 text t owned' });
      expect(calls[1]?.body).toBe(
        'set B2 text t Quarter\\c1\\bdraft\\nset A9 text t owned',
      );
      expect(calls[1]?.body).not.toContain('\n');
    });

    it('rejects an unsafe link mutation', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await f.setAt(0, { link: '//evil.example' });
      expect(calls).toHaveLength(1);
      expect(f.at(0).link).toBe('/r.1');
    });

    it('keeps a link patch within the current workbook', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await f.setAt(0, { link: '/other.1' });
      expect(calls).toHaveLength(1);
      expect(f.at(0).link).toBe('/r.1');
    });

    it('skips the command when no title patch is given', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await f.setAt(0, { link: '/r.3' });
      expect(calls).toHaveLength(1); // only the initial fetch
      expect(f.at(0)).toMatchObject({ link: '/r.3', title: 'A' });
    });

    it('no-ops when index is out of range', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await f.setAt(99, { title: 'x' });
      expect(calls).toHaveLength(1);
    });
  });

  describe('pushChecked()', () => {
    it('returns true and mounts the authoritative guarded response', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        {
          status: 201,
          json: {
            sheet: {
              subroom: 'r.8',
              link: '/r.8',
              title: 'Server Import',
              row: 9,
            },
          },
        },
      ]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'checked_success',
      });
      await f.fetch('r');

      await expect(
        f.pushChecked({ link: '/proposal', title: 'Imported', row: 0 }),
      ).resolves.toBe(true);
      expect(f.rows[1]).toEqual({
        link: '/r.8',
        title: 'Server Import',
        row: 9,
      });
    });

    it('returns false and leaves rows unchanged when the guarded request fails', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        { ok: true, status: 200, json: {} },
      ]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'checked_failure',
      });
      await f.fetch('r');

      await expect(
        f.pushChecked({ link: '/proposal', title: 'Imported', row: 0 }),
      ).resolves.toBe(false);
      expect(f.rows).toEqual([{ link: '/r.1', title: 'A', row: 2 }]);
    });

    it('returns false for unsafe input without sending a request', async () => {
      const { fetchImpl, calls } = makeFetch([]);
      const f = new HackFoldr('http://x', {
        fetchImpl,
        requestIdFactory: () => 'checked_unsafe',
      });

      await expect(
        f.pushChecked({ link: 'https://evil.example', title: 'Imported', row: 0 }),
      ).resolves.toBe(false);
      expect(calls).toHaveLength(0);
    });

    it('shows the new sheet once when a refresh lists it before the answer arrives', async () => {
      let toc = [['#url', '#title'], ['/r.1', 'A']];
      const f = new HackFoldr('http://x', {
        fetchImpl: async (_url, init) => {
          if (init?.method !== 'POST') return Response.json(toc);
          toc = [['#url', '#title'], ['/r.1', 'A'], ['/r.2', 'B']];
          expect(await f.refreshToc()).toBe(true);
          return Response.json(
            { sheet: { subroom: 'r.2', link: '/r.2', title: 'B', row: 3 } },
            { status: 201 },
          );
        },
      });
      await f.fetch('r');
      expect(await f.pushChecked({ link: '/r.2', title: 'B', row: 0 })).toBe(true);
      expect(f.rows).toEqual([
        { link: '/r.1', title: 'A', row: 2 },
        { link: '/r.2', title: 'B', row: 3 },
      ]);
    });
  });

  describe('deleteAt()', () => {
    it('sends a multi-cascade empty command and removes the row', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A'], ['/r.2', 'B']] },
        { ok: true, json: null },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await f.deleteAt(1);
      expect(calls[1]?.body).toBe('set A3:B3 empty multi-cascade');
      expect(f.rows).toHaveLength(1);
      expect(f.at(0)).toMatchObject({ title: 'A' });
    });

    it('no-ops when index is out of range', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await f.deleteAt(99);
      expect(calls).toHaveLength(1);
      expect(f.rows).toHaveLength(1);
    });

    it('removes only that sheet when a refresh moves the rows meanwhile', async () => {
      let toc = [['#url', '#title'], ['/r.1', 'A'], ['/r.2', 'B'], ['/r.3', 'C']];
      const f = new HackFoldr('http://x', {
        fetchImpl: async (_url, init) => {
          if (init?.method !== 'POST') return Response.json(toc);
          toc = [['#url', '#title'], ['/r.1', 'A'], ['', ''], ['/r.3', 'C']];
          expect(await f.refreshToc()).toBe(true);
          return new Response(null, { status: 202 });
        },
      });
      await f.fetch('r');
      await f.deleteAt(1);
      expect(f.titles()).toEqual(['A', 'C']);
    });
  });

  describe('sendCmd()', () => {
    it('survives a POST throw without rejecting', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#', '#'], ['/r.1', 'A']] },
        { throwError: true },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.fetch('r');
      await expect(f.sendCmd('set A1 text t foo')).resolves.toBeUndefined();
    });
  });

  describe('raw-command lazy init flow', () => {

    it('sendCmd triggers lazy init when sheet was non-existent (no row)', async () => {
      // We set the flags by hand to exercise lazy TOC initialization before a
      // non-Add-sheet raw command.
      const { fetchImpl, calls } = makeFetch([
        { ok: true, json: null }, // init post-raw-csv
        { ok: true, json: null }, // sendCmd post
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      f.wasNonExistent = true;
      await f.sendCmd('noop');
      expect(calls[0]?.body).toBe('"#url","#title"\n"/r.1","Sheet1"');
      expect(calls[1]?.body).toBe('noop');
    });

    it('sendCmd triggers lazy init when sheet was empty (no row)', async () => {
      const { fetchImpl, calls } = makeFetch([
        { ok: true, json: null }, // init post-csv (single row)
        { ok: true, json: null }, // sendCmd post
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      f.wasEmpty = true;
      await f.sendCmd('noop');
      expect(calls[0]?.body).toBe('"/r.1","Sheet1"');
      expect(calls[1]?.body).toBe('noop');
    });
  });

  describe('postCsv failure branches', () => {
    it('returns null when the POST throws', async () => {
      const { fetchImpl } = makeFetch([{ throwError: true }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      const out = await f.postCsv('a', 'b');
      expect(out).toBeNull();
    });

    it('returns null when response is !ok', async () => {
      const { fetchImpl } = makeFetch([{ ok: false }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      const out = await f.postCsv('a', 'b');
      expect(out).toBeNull();
    });

    it('returns parsed body when !json still resolves', async () => {
      const { fetchImpl } = makeFetch([{ ok: true, json: { command: 'x' } }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      const out = await f.postCsv('a', 'b');
      expect(out).toEqual({ command: 'x' });
    });

    it('returns null when the response body is not JSON', async () => {
      const { fetchImpl } = makeFetch([{ ok: true, json: '__THROW__' }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      await expect(f.postCsv('a', 'b')).resolves.toBeNull();
    });

    it('escapes double-quotes in the low-level CSV encoder', async () => {
      const { fetchImpl, calls } = makeFetch([{ ok: true, json: null }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      await f.postCsv('/a"b', 'T"t');
      expect(calls[0]?.body).toBe('"/a""b","T""t"');
    });

    it('postCsv uses default empty strings when no args are passed', async () => {
      const { fetchImpl, calls } = makeFetch([{ ok: true, json: null }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      await f.postCsv();
      expect(calls[0]?.body).toBe('"",""');
    });

    it('postRawCsv uses default empty strings when no args are passed', async () => {
      const { fetchImpl, calls } = makeFetch([{ ok: true, json: null }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      await f.postRawCsv();
      expect(calls[0]?.body).toBe('"",""\n"",""');
    });

    it('postInitCsv uses default empty strings when no args are passed', async () => {
      const { fetchImpl, calls } = makeFetch([{ ok: true, json: null }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      await f.postInitCsv();
      expect(calls[0]?.body).toBe('"",""\n"",""\n"",""');
    });
  });

  describe('parseTocBody()', () => {
    it('returns [] for non-array or empty input', () => {
      expect(parseTocBody(null, 'r')).toEqual([]);
      expect(parseTocBody([], 'r')).toEqual([]);
    });

    it('drops cross-origin and traversal links from persisted TOC data', () => {
      expect(
        parseTocBody([
          ['#url', '#title'],
          ['https://evil.example', 'external'],
          ['//evil.example', 'protocol-relative'],
          ['/%2e%2e', 'traversal'],
          ['/r.1', 'Safe'],
          ['/other.1', 'Other'],
        ], 'r'),
      ).toEqual([{ link: '/r.1', title: 'Safe', row: 5 }]);
    });

    it('bounds TOC fan-out and sheet-title length', () => {
      const rows = Array.from({ length: MAX_MULTI_SHEETS + 5 }, (_, index) => [
        `/room.${index + 1}`,
        't'.repeat(MAX_MULTI_SHEET_TITLE_LENGTH + 1),
      ]);
      const parsed = parseTocBody([['#url', '#title'], ...rows], 'room');
      expect(parsed).toHaveLength(MAX_MULTI_SHEETS);
      expect(parsed[0]?.title).toHaveLength(MAX_MULTI_SHEET_TITLE_LENGTH);
    });

    it('shows every sheet below the limit, however many blank rows precede it', () => {
      const blank = Array.from({ length: MAX_MULTI_SHEETS }, () => ['', '']);
      expect(
        parseTocBody(
          [['#url', '#title'], ['/room.1', 'First'], ...blank, ['/room.2', 'Last'], ['/room.3', '']],
          'room',
        ),
      ).toEqual([
        { link: '/room.1', title: 'First', row: 2 },
        { link: '/room.2', title: 'Last', row: MAX_MULTI_SHEETS + 3 },
        { link: '/room.3', title: `Sheet${MAX_MULTI_SHEETS + 3}`, row: MAX_MULTI_SHEETS + 4 },
      ]);
    });

    it('counts sheets, not rows, against the limit and still updates the sheets it shows', () => {
      const sheet = (n: number, title: string) => [`/room.${n}`, title];
      const full = Array.from({ length: MAX_MULTI_SHEETS - 1 }, (_, i) => sheet(i + 1, 'old'));
      const parsed = parseTocBody(
        [
          ['#url', '#title'],
          ...full,
          ...full,
          sheet(MAX_MULTI_SHEETS, 'fits'),
          sheet(MAX_MULTI_SHEETS + 1, 'one too many'),
          sheet(1, 'renamed'),
        ],
        'room',
      );
      expect(parsed.map((row) => row.link)).toEqual(
        Array.from({ length: MAX_MULTI_SHEETS }, (_, i) => `/room.${i + 1}`),
      );
      expect(parsed[0]).toEqual({ link: '/room.1', title: 'renamed', row: 2 * MAX_MULTI_SHEETS + 2 });
      expect(parsed.at(-1)?.title).toBe('fits');
    });

    it('skips rows that are not lists of cells', () => {
      expect(parseTocBody([['#url', '#title'], null, 'x', [7, 8], ['/room.1', 5]], 'room')).toEqual([
        { link: '/room.1', title: 'Sheet4', row: 5 },
      ]);
    });

    it('encodes the complete SocialCalc text-command metacharacter set', () => {
      expect(encodeSocialCalcText('a:b\\c\rd\ne\r\nf')).toBe(
        'a\\cb\\bc\\nd\\ne\\nf',
      );
    });
  });

  describe('tocRowsEqual()', () => {
    it('compares link, title, and row index', () => {
      const a = [{ link: '/r.1', title: 'A', row: 2 }];
      const b = [{ link: '/r.1', title: 'A', row: 2 }];
      const c = [{ link: '/r.1', title: 'B', row: 2 }];
      expect(tocRowsEqual(a, b)).toBe(true);
      expect(tocRowsEqual(a, c)).toBe(false);
      expect(tocRowsEqual(a, [])).toBe(false);
    });
  });

  describe('refreshToc()', () => {
    it('returns false when id is unset', async () => {
      const f = new HackFoldr('http://x', { fetchImpl: makeFetch([]).fetchImpl });
      await expect(f.refreshToc()).resolves.toBe(false);
    });

    it.each([{ throwError: true }, { ok: false }, { json: '__THROW__' }, { json: {} }])(
      'returns null and keeps rows when %j carries no TOC',
      async (response) => {
        const { fetchImpl } = makeFetch([response]);
        const f = new HackFoldr('http://x', { fetchImpl });
        f.id = 'r';
        f.rows = [{ link: '/r.1', title: 'Sheet1', row: 2 }];
        await expect(f.refreshToc()).resolves.toBeNull();
        expect(f.rows).toEqual([{ link: '/r.1', title: 'Sheet1', row: 2 }]);
      },
    );

    it('sends the version it last read as `since`', async () => {
      const json = [['#url', '#title'], ['/r.1', 'Sheet1']];
      const { fetchImpl, calls } = makeFetch([
        { json, etag: 'W/"10"' },
        { status: 204 },
        { json: '__THROW__', etag: 'W/"11"' },
        { json, etag: '"12-gzip"' },
        { json },
        { json },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl, auth: 'k' });
      f.id = 'r';
      const results: Array<boolean | null> = [];
      for (let i = 0; i < 6; i++) results.push(await f.refreshToc());
      expect(results).toEqual([true, false, null, false, false, false]);
      expect(calls.map((call) => call.url)).toEqual(
        ['', '10', '10', '10', '12', ''].map((v) => `http://x/_/r/csv.json?toc=1&since=${v}&auth=k`),
      );
    });

    it('reverts a local edit the server refused although nothing was saved since', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#url', '#title'], ['/r.1', 'Sheet1']], etag: 'W/"10"' },
        { ok: false, status: 403 },
        { status: 204 },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      await f.refreshToc();
      await f.setAt(0, { title: 'Refused' });
      await expect(f.refreshToc()).resolves.toBe(true);
      expect(f.titles()).toEqual(['Sheet1']);
    });

    it('returns false when the server TOC is unchanged', async () => {
      const { fetchImpl, calls } = makeFetch([
        { json: [['#url', '#title'], ['/r.1', 'Sheet1'], ['/r.2', 'Sheet2']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      f.rows = [
        { link: '/r.1', title: 'Sheet1', row: 2 },
        { link: '/r.2', title: 'Sheet2', row: 3 },
      ];
      await expect(f.refreshToc()).resolves.toBe(false);
      expect(calls[0]?.url).toBe('http://x/_/r/csv.json?toc=1&since=');
    });

    it('updates rows and returns true when a peer adds a tab', async () => {
      const { fetchImpl } = makeFetch([
        {
          json: [
            ['#url', '#title'],
            ['/r.1', 'Sheet1'],
            ['/r.2', 'Sheet2'],
            ['/r.3', 'PeerTab'],
          ],
        },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      f.rows = [
        { link: '/r.1', title: 'Sheet1', row: 2 },
        { link: '/r.2', title: 'Sheet2', row: 3 },
      ];
      await expect(f.refreshToc()).resolves.toBe(true);
      expect(f.rows).toEqual([
        { link: '/r.1', title: 'Sheet1', row: 2 },
        { link: '/r.2', title: 'Sheet2', row: 3 },
        { link: '/r.3', title: 'PeerTab', row: 4 },
      ]);
    });

    it('updates rows and returns true when a peer renames a tab', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#url', '#title'], ['/r.1', 'RenamedByPeer']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      f.rows = [{ link: '/r.1', title: 'Sheet1', row: 2 }];
      await expect(f.refreshToc()).resolves.toBe(true);
      expect(f.at(0)).toMatchObject({ title: 'RenamedByPeer' });
    });

    it('updates rows and returns true when a peer deletes a tab', async () => {
      const { fetchImpl } = makeFetch([
        { json: [['#url', '#title'], ['/r.1', 'Sheet1']] },
      ]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      f.rows = [
        { link: '/r.1', title: 'Sheet1', row: 2 },
        { link: '/r.2', title: 'Gone', row: 3 },
      ];
      await expect(f.refreshToc()).resolves.toBe(true);
      expect(f.rows).toHaveLength(1);
    });

    it('does not seed Sheet1 or flip init flags on refresh', async () => {
      const { fetchImpl } = makeFetch([{ json: [] }]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      f.rows = [{ link: '/r.1', title: 'Sheet1', row: 2 }];
      f.wasNonExistent = false;
      f.wasEmpty = false;
      await expect(f.refreshToc()).resolves.toBe(false);
      expect(f.rows).toEqual([{ link: '/r.1', title: 'Sheet1', row: 2 }]);
      expect(f.wasNonExistent).toBe(false);
      expect(f.wasEmpty).toBe(false);
    });
  });

  describe('ping()', () => {
    it.each([
      [{}, true],
      [{ ok: false, status: 404 }, true],
      [{ ok: false, status: 500 }, false],
      [{ throwError: true }, false],
    ])('reads %j as responded: %s', async (response, responded) => {
      const { fetchImpl, calls } = makeFetch([response]);
      const f = new HackFoldr('http://x', { fetchImpl });
      f.id = 'r';
      await expect(f.ping()).resolves.toBe(responded);
      expect(calls[0]?.url).toBe('http://x/_/r/access');
    });
  });
});

it('does not mount a 257th sheet when a refresh fills the strip during Add', async () => {
  const full = Array.from({ length: MAX_MULTI_SHEETS }, (_, i) => [`/r.${i + 1}`, 'Peer']);
  const f = new HackFoldr('http://x', {
    fetchImpl: async (_url, init) => {
      if (init?.method !== 'POST') return Response.json([['#url', '#title'], ...full]);
      await f.refreshToc();
      return Response.json(
        { sheet: { subroom: 'r.257', link: '/r.257', title: 'Late', row: 258 } },
        { status: 201 },
      );
    },
  });
  f.id = 'r';
  const added = await f.pushChecked({ link: '/proposal', title: 'Late', row: 0 });
  expect(f.size()).toBe(MAX_MULTI_SHEETS);
  expect(added).toBe(false);
});

it('reads TOC rows without slicing the whole input', () => {
  const body = [[], [], ['/book.1', 'old'], [], ['/book.1', 'new']];
  const slice = vi.spyOn(body, 'slice');
  expect(parseTocBody(body, 'book')).toEqual([{ link: '/book.1', title: 'new', row: 5 }]);
  expect(slice).not.toHaveBeenCalled();
});
