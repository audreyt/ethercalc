// not Bend: compares real workbook files; what counts as a difference is proved in ../src/xlsx-policy.
import { writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { zipSync } from 'fflate';
import { describe, it, expect, beforeAll } from 'vite-plus/test';

import { encodeBase64, matchXlsx } from '../src/matchers.ts';
import {
  OPTIONAL_XLSX_ZIP_ENTRIES,
  VOLATILE_XLSX_DOCPROPS,
  canonicalizeContentTypesXml,
  canonicalizeWorkbookRelsXml,
  canonicalizeXlsxWorkbookXml,
  canonicalizeXlsxWorksheetXml,
  canonicalizeZipEntry,
  compareZipArchives,
  unzipOrError,
} from '../src/zip-canonical.ts';
import { buildBasicXlsx, buildCorruptedZip } from './zip-fixtures.ts';

const __dirnameHere = dirname(fileURLToPath(import.meta.url));

const FIXTURES_DIR = join(__dirnameHere, 'fixtures', 'xlsx');

/**
 * Persist each fixture the first time it's requested. Subsequent runs
 * rebuild the bytes in memory but only write to disk if the file is
 * missing — so the `.xlsx` files checked into git stay deterministic.
 */
function writeIfMissing(name: string, bytes: Uint8Array): void {
  const path = join(FIXTURES_DIR, name);
  if (!existsSync(path)) writeFileSync(path, bytes);
}

beforeAll(() => {
  if (!existsSync(FIXTURES_DIR)) mkdirSync(FIXTURES_DIR, { recursive: true });
  writeIfMissing('basic.xlsx', buildBasicXlsx());
  writeIfMissing(
    'docprops-only-diff.xlsx',
    buildBasicXlsx({
      created: '2099-12-31T23:59:59Z',
      modified: '2099-12-31T23:59:59Z',
      lastModifiedBy: 'rewritten-worker',
      appVersion: '999.999',
    }),
  );
  writeIfMissing('cell-value-diff.xlsx', buildBasicXlsx({ cellA2Value: 99 }));
  writeIfMissing('corrupted.xlsx', buildCorruptedZip());
});

describe('zip-canonical helpers', () => {
  it('exports the volatile docProps map', () => {
    expect(VOLATILE_XLSX_DOCPROPS['docProps/core.xml']).toContain('dcterms:created');
    expect(VOLATILE_XLSX_DOCPROPS['docProps/core.xml']).toContain('dcterms:modified');
    expect(VOLATILE_XLSX_DOCPROPS['docProps/core.xml']).toContain('cp:lastModifiedBy');
    expect(VOLATILE_XLSX_DOCPROPS['docProps/app.xml']).toContain('AppVersion');
  });

  it.each([
    {
      pathName: 'docProps/core.xml',
      elementName: 'cp:revision',
      namespace: 'xmlns:cp="urn:core"',
    },
    { pathName: 'docProps/app.xml', elementName: 'TotalTime', namespace: '' },
  ])(
    'canonicalizeZipEntry drops volatile $elementName metadata',
    ({ pathName, elementName, namespace }) => {
      const xml = `<root${namespace ? ` ${namespace}` : ''}><${elementName}>volatile</${elementName}><keep>stable</keep></root>`;
      const out = canonicalizeZipEntry(
        pathName,
        new TextEncoder().encode(xml),
        VOLATILE_XLSX_DOCPROPS,
      );
      expect(out).not.toContain('volatile');
      expect(out).toContain('<keep>stable</keep>');
    },
  );

  it('unzipOrError reports fflate errors', () => {
    const r = unzipOrError(buildCorruptedZip(), 'expected body');
    expect(r.diff).toMatch(/not a valid zip/);
    expect(r.entries).toBeUndefined();
  });

  it('unzipOrError returns entries on success', () => {
    const r = unzipOrError(buildBasicXlsx(), 'expected body');
    expect(r.entries).toBeDefined();
    expect(Object.keys(r.entries!)).toContain('xl/workbook.xml');
    expect(r.diff).toBeUndefined();
  });

  it('canonicalizeZipEntry ignores volatile elements in core.xml', () => {
    const a = buildBasicXlsx({ created: '2020-01-01T00:00:00Z' });
    const b = buildBasicXlsx({ created: '2099-12-31T23:59:59Z' });
    const pathName = 'docProps/core.xml';
    const ae = unzipOrError(a, 'a').entries!;
    const be = unzipOrError(b, 'b').entries!;
    const ac = canonicalizeZipEntry(pathName, ae[pathName]!, VOLATILE_XLSX_DOCPROPS);
    const bc = canonicalizeZipEntry(pathName, be[pathName]!, VOLATILE_XLSX_DOCPROPS);
    expect(ac).toBe(bc);
  });

  it('canonicalizeZipEntry produces byte-stable output for binary entries', () => {
    // No binary entries in our xlsx fixtures; simulate by passing a
    // non-xml path. The function should route to hex encoding.
    const hex = canonicalizeZipEntry(
      'xl/media/image1.png',
      new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      {},
    );
    expect(hex).toBe('deadbeef');
  });

  it('canonicalizeZipEntry hex-encodes low-value bytes with a leading zero', () => {
    // Exercises the byte < 16 branch in bytesToHex.
    const hex = canonicalizeZipEntry('x.bin', new Uint8Array([0x00, 0x0a, 0xff]), {});
    expect(hex).toBe('000aff');
  });

  it('canonicalizeZipEntry does not pad the first two-digit byte', () => {
    const hex = canonicalizeZipEntry('x.bin', new Uint8Array([0x0f, 0x10]), {});
    expect(hex).toBe('0f10');
  });

  it('compareZipArchives surfaces entry-list differences', () => {
    const a = buildBasicXlsx();
    // Build a partial archive with a disjoint path set.
    const partial = zipSync({ 'only-one.xml': new Uint8Array([]) });
    const r = compareZipArchives(a, partial, VOLATILE_XLSX_DOCPROPS);
    expect(r.equal).toBe(false);
    expect(r.diff).toMatch(/entry list differs/);
  });

  it('compareZipArchives reports a required path missing from either side', () => {
    const common = new TextEncoder().encode('<root/>');
    const full = zipSync({ 'common.xml': common, 'required.xml': common });
    const partial = zipSync({ 'common.xml': common });

    const missingActual = compareZipArchives(full, partial, {});
    expect(missingActual.equal).toBe(false);
    expect(missingActual.diff).toContain('expected-only\nrequired.xml');

    const missingExpected = compareZipArchives(partial, full, {});
    expect(missingExpected.equal).toBe(false);
    expect(missingExpected.diff).toContain('actual-only\nrequired.xml');
  });

  it('compareZipArchives returns equal for identical archives', () => {
    const a = buildBasicXlsx();
    const b = buildBasicXlsx();
    const r = compareZipArchives(a, b, VOLATILE_XLSX_DOCPROPS);
    expect(r.equal).toBe(true);
    expect(r.diff).toBeUndefined();
  });

  it('canonicalizeContentTypesXml drops optional overrides and data defaults', () => {
    const legacy = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
    </Types>`;
    const worker = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="data" ContentType="application/vnd.openxmlformats-officedocument.model+data"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/metadata.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
    </Types>`;
    const lc = canonicalizeContentTypesXml(legacy, OPTIONAL_XLSX_ZIP_ENTRIES);
    const wc = canonicalizeContentTypesXml(worker, OPTIONAL_XLSX_ZIP_ENTRIES);
    expect(lc).toBe(wc);
    expect(lc).toContain('/xl/workbook.xml');
    expect(lc).not.toContain('sharedStrings');
    expect(lc).not.toContain('metadata');
    expect(lc).not.toContain('model+data');
  });

  it('canonicalizeContentTypesXml accepts optional paths with a leading slash', () => {
    const xml = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Override PartName="/xl/metadata.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
    </Types>`;
    const out = canonicalizeContentTypesXml(xml, new Set(['/xl/metadata.xml']));
    expect(out).toContain('/xl/workbook.xml');
    expect(out).not.toContain('metadata');
  });

  it('canonicalizeContentTypesXml handles prefixed optional and required declarations', () => {
    const xml = `<ct:Types xmlns:ct="http://schemas.openxmlformats.org/package/2006/content-types">
      <ct:Default Extension="data" ContentType="drop-default"/>
      <ct:Default Extension="xml" ContentType="keep-default"/>
      <ct:Override PartName="/xl/metadata.xml" ContentType="drop-override"/>
      <ct:Override PartName="/xl/workbook.xml" ContentType="keep-override"/>
    </ct:Types>`;
    const out = canonicalizeContentTypesXml(xml, OPTIONAL_XLSX_ZIP_ENTRIES);
    expect(out).not.toContain('drop-default');
    expect(out).not.toContain('drop-override');
    expect(out).toContain('keep-default');
    expect(out).toContain('keep-override');
  });

  it('canonicalizeWorkbookRelsXml drops optional relationship targets', () => {
    const legacy = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Target="sharedStrings.xml" Type="sharedStrings"/><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="worksheet"/></Relationships>`;
    const worker = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId4" Target="metadata.xml" Type="sheetMetadata"/><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="worksheet"/></Relationships>`;
    expect(canonicalizeWorkbookRelsXml(legacy, OPTIONAL_XLSX_ZIP_ENTRIES)).toBe(
      canonicalizeWorkbookRelsXml(worker, OPTIONAL_XLSX_ZIP_ENTRIES),
    );
  });

  it('canonicalizeWorkbookRelsXml keeps prefixed required and targetless relationships', () => {
    const xml = `<r:Relationships xmlns:r="http://schemas.openxmlformats.org/package/2006/relationships">
      <r:Relationship Id="drop" Target="metadata.xml" Type="drop-optional"/>
      <r:Relationship Id="keep" Target="worksheets/sheet1.xml" Type="keep-required"/>
      <r:Relationship Id="targetless" Type="keep-targetless"/>
    </r:Relationships>`;
    const out = canonicalizeWorkbookRelsXml(xml, OPTIONAL_XLSX_ZIP_ENTRIES);
    expect(out).not.toContain('drop-optional');
    expect(out).toContain('keep-required');
    expect(out).toContain('keep-targetless');
    expect(out).not.toContain('Id=');
  });

  it('canonicalizeZipEntry routes OOXML metadata files', () => {
    const contentTypes = `<Types><Default Extension="data" ContentType="drop-default"/></Types>`;
    const canonicalTypes = canonicalizeZipEntry(
      '[Content_Types].xml',
      new TextEncoder().encode(contentTypes),
      {},
    );
    expect(canonicalTypes).not.toContain('drop-default');

    const relationships = `<Relationships><Relationship Target="metadata.xml" Type="drop-optional"/></Relationships>`;
    const canonicalRelationships = canonicalizeZipEntry(
      'xl/_rels/workbook.xml.rels',
      new TextEncoder().encode(relationships),
      {},
      OPTIONAL_XLSX_ZIP_ENTRIES,
    );
    expect(canonicalRelationships).not.toContain('drop-optional');
  });

  it('canonicalizeZipEntry treats any .rels path as XML', () => {
    const xml = '<Relationships><Relationship Target="xl/workbook.xml"/></Relationships>';
    const out = canonicalizeZipEntry('_rels/.rels', new TextEncoder().encode(xml), {});
    expect(out).toContain('<Relationship');
  });

  it('canonicalizeXlsxWorkbookXml drops date1904 metadata drift', () => {
    const legacy = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><workbookPr date1904="false"/></workbook>`;
    const worker = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><workbookPr/></workbook>`;
    expect(canonicalizeXlsxWorkbookXml(legacy)).toBe(canonicalizeXlsxWorkbookXml(worker));
  });

  it('canonicalizeXlsxWorksheetXml normalizes shared-string vs inline layout drift', () => {
    const sharedStrings = new TextEncoder().encode(
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1"><si><t>oracle</t></si></sst>`,
    );
    const legacy = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr codeName="Sheet1"/><dimension ref="A1"/><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>`;
    const worker = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:A1"/><sheetData><row r="1"><c r="A1" t="str"><v>oracle</v></c></row></sheetData><ignoredErrors><ignoredError sqref="A1:A1"/></ignoredErrors></worksheet>`;
    const entries = { 'xl/sharedStrings.xml': sharedStrings };
    expect(canonicalizeXlsxWorksheetXml(legacy, entries)).toBe(
      canonicalizeXlsxWorksheetXml(worker, entries),
    );
  });

  it('canonicalizeZipEntry routes xl/worksheets/sheet1.xml', () => {
    const xml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="str"><v>x</v></c></row></sheetData></worksheet>`;
    const out = canonicalizeZipEntry('xl/worksheets/sheet1.xml', new TextEncoder().encode(xml), {});
    expect(out).toContain('<v>x</v>');
    expect(out).not.toContain('t="str"');
    expect(out).toContain('t="s"');
  });

  it('canonicalizeXlsxWorksheetXml handles namespace-prefixed worksheet scaffolding', () => {
    const xml = `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <x:sheetPr codeName="Sheet1"/>
      <x:dimension ref="A1:A1"/>
      <x:sheetData><x:row r="1"><x:c r="A1" t="str"><x:v>value</x:v></x:c></x:row></x:sheetData>
      <x:ignoredErrors/>
    </x:worksheet>`;
    const out = canonicalizeXlsxWorksheetXml(xml);
    expect(out).not.toContain('sheetPr');
    expect(out).not.toContain('ignoredErrors');
    expect(out).toContain('ref="A1"');
    expect(out).not.toContain('t="str"');
    expect(out).toContain('t="s"');
    expect(out).toContain('<x:v>value</x:v>');
  });

  it('canonicalizeZipEntry routes only numbered worksheet paths', () => {
    const xml = '<worksheet><sheetPr codeName="Sheet1"/><sheetData/></worksheet>';
    const encode = (value: string) => new TextEncoder().encode(value);

    expect(canonicalizeZipEntry('xl/worksheets/sheet10.xml', encode(xml), {})).not.toContain(
      'sheetPr',
    );
    expect(canonicalizeZipEntry('xl/worksheets/sheetA.xml', encode(xml), {})).toContain('sheetPr');
    expect(
      canonicalizeZipEntry('prefix/xl/worksheets/sheet1.xml', encode(xml), {}),
    ).toContain('sheetPr');
    expect(
      canonicalizeZipEntry('xl/worksheets/sheet1.xml.extra.xml', encode(xml), {}),
    ).toContain('sheetPr');
  });

  it('canonicalizeXlsxWorksheetXml throws on malformed xml', () => {
    expect(() => canonicalizeXlsxWorksheetXml('<')).toThrow(/xml/);
  });

  it('canonicalizeXlsxWorksheetXml handles edge branches in layout normalization', () => {
    const sharedStrings = new TextEncoder().encode(
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si/><si><ns0:t xmlns:ns0="http://schemas.openxmlformats.org/spreadsheetml/2006/main">hi</ns0:t></si></sst>`,
    );
    const xml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <dimension ref="A1:B2"/>
      <sheetData>
        <row r="1"><c r="A1" t="s"><v>9</v></c><c r="B1"/></row>
        <row r="2"><c r="A2"><ns0:v xmlns:ns0="http://schemas.openxmlformats.org/spreadsheetml/2006/main">1</ns0:v></c><c r="Z2"><w/></c></row>
      </sheetData>
    </worksheet>`;
    const emptyShared = canonicalizeXlsxWorksheetXml(
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="3"><c r="A3" t="s">text<ns0:v xmlns:ns0="http://schemas.openxmlformats.org/spreadsheetml/2006/main">0</ns0:v></c></row></sheetData></worksheet>`,
      { 'xl/sharedStrings.xml': new Uint8Array(0) },
    );
    expect(emptyShared).toContain('ns0:v');
    const out = canonicalizeXlsxWorksheetXml(xml, { 'xl/sharedStrings.xml': sharedStrings });
    expect(out).toContain('ref="A1:B2"');
    expect(out).toContain('<v />');
    expect(out).toContain('ns0:v');
  });

  it('canonicalizeZipEntry routes xl/workbook.xml', () => {
    const xml = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><workbookPr date1904="false"/></workbook>`;
    const out = canonicalizeZipEntry('xl/workbook.xml', new TextEncoder().encode(xml), {});
    expect(out).not.toContain('date1904');
  });

  it('canonicalizeXlsxWorkbookXml throws on malformed xml', () => {
    expect(() => canonicalizeXlsxWorkbookXml('<')).toThrow(/xml/);
  });

  it('canonicalizeWorkbookRelsXml throws on malformed xml', () => {
    expect(() => canonicalizeWorkbookRelsXml('<', OPTIONAL_XLSX_ZIP_ENTRIES)).toThrow(/xml/);
  });

  it('canonicalizeContentTypesXml throws on malformed xml', () => {
    expect(() => canonicalizeContentTypesXml('<', OPTIONAL_XLSX_ZIP_ENTRIES)).toThrow(/xml/);
  });

  it('compareZipArchives ignores optional entry-list drift', () => {
    const full = unzipOrError(buildBasicXlsx(), 'full').entries!;
    const workerLayout = { ...full };
    delete workerLayout['xl/sharedStrings.xml'];
    workerLayout['xl/worksheets/sheet1.xml'] = new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="str"><v>hello</v></c></row>
    <row r="2"><c r="A2"><v>42</v></c></row>
  </sheetData>
</worksheet>`,
    );
    const a = zipSync(full);
    const b = zipSync(workerLayout);
    const r = compareZipArchives(a, b, VOLATILE_XLSX_DOCPROPS, OPTIONAL_XLSX_ZIP_ENTRIES);
    expect(r.equal).toBe(true);
    expect(r.diff).toBeUndefined();
  });
});

describe('matchXlsx', () => {
  it('accepts two identical archives', () => {
    const a = buildBasicXlsx();
    const b = buildBasicXlsx();
    const r = matchXlsx({ expectedBase64: encodeBase64(a), actualBytes: b });
    expect(r).toBeNull();
  });

  it('treats docProps-only differences as equal', () => {
    // Same content cells, different timestamps + authorship + app version.
    const a = buildBasicXlsx({
      created: '2026-01-01T00:00:00Z',
      modified: '2026-01-01T00:00:00Z',
      lastModifiedBy: 'oracle',
      appVersion: '16.0',
    });
    const b = buildBasicXlsx({
      created: '2099-12-31T23:59:59Z',
      modified: '2099-12-31T23:59:59Z',
      lastModifiedBy: 'rewritten-worker',
      appVersion: '999.999',
    });
    const r = matchXlsx({ expectedBase64: encodeBase64(a), actualBytes: b });
    expect(r).toBeNull();
  });

  it('reports a real cell-value difference', () => {
    const a = buildBasicXlsx({ cellA2Value: 42 });
    const b = buildBasicXlsx({ cellA2Value: 99 });
    const r = matchXlsx({ expectedBase64: encodeBase64(a), actualBytes: b });
    expect(r).toMatch(/xlsx mismatch/);
    expect(r).toMatch(/sheet1\.xml/);
    expect(r).toMatch(/42/);
    expect(r).toMatch(/99/);
  });

  it('reports a parse error on a corrupted actual archive', () => {
    const a = buildBasicXlsx();
    const b = buildCorruptedZip();
    const r = matchXlsx({ expectedBase64: encodeBase64(a), actualBytes: b });
    expect(r).toMatch(/xlsx mismatch/);
    expect(r).toMatch(/not a valid zip/);
  });

  it('reports a parse error on a corrupted expected archive', () => {
    const a = buildCorruptedZip();
    const b = buildBasicXlsx();
    const r = matchXlsx({ expectedBase64: encodeBase64(a), actualBytes: b });
    expect(r).toMatch(/xlsx mismatch/);
    expect(r).toMatch(/not a valid zip/);
  });

  it('fails loudly when expected is null', () => {
    const r = matchXlsx({ expectedBase64: null, actualBytes: buildBasicXlsx() });
    expect(r).toMatch(/null/);
  });

  it('catches worksheet link swaps, date1904 epoch, text-vs-number, preserved spaces and rich shared strings', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const makeBook = (opts: {
      date1904?: string;
      rel1Target?: string;
      rel2Target?: string;
      northRid?: string;
      southRid?: string;
      sheet1Xml?: string;
      sheet2Xml?: string;
      sstXml?: string;
      metadataXml?: string;
    }) => {
      const wbPr = opts.date1904 !== undefined ? `<workbookPr date1904="${opts.date1904}"/>` : '<workbookPr/>';
      const files: Record<string, Uint8Array> = {
        'xl/workbook.xml': enc(
          `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${wbPr}<sheets><sheet name="North" sheetId="1" r:id="${opts.northRid ?? 'rId1'}"/><sheet name="South" sheetId="2" r:id="${opts.southRid ?? 'rId2'}"/></sheets></workbook>`,
        ),
        'xl/_rels/workbook.xml.rels': enc(
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${opts.rel1Target ?? 'worksheets/sheet1.xml'}"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${opts.rel2Target ?? 'worksheets/sheet2.xml'}"/></Relationships>`,
        ),
        'xl/worksheets/sheet1.xml': enc(
          opts.sheet1Xml ??
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="n"><v>101</v></c></row></sheetData></worksheet>',
        ),
        'xl/worksheets/sheet2.xml': enc(
          opts.sheet2Xml ??
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>202</v></c></row></sheetData></worksheet>',
        ),
      };
      if (opts.sstXml !== undefined) files['xl/sharedStrings.xml'] = enc(opts.sstXml);
      if (opts.metadataXml !== undefined) files['xl/metadata.xml'] = enc(opts.metadataXml);
      return zipSync(files);
    };

    const base = makeBook({});
    // 1. Swapping rels targets without updating workbook.xml must be reported.
    const swappedLinks = makeBook({ rel1Target: 'worksheets/sheet2.xml', rel2Target: 'worksheets/sheet1.xml' });
    expect(matchXlsx({ expectedBase64: encodeBase64(base), actualBytes: swappedLinks })).toMatch(/workbook\.xml/);

    // 2. Renumbering both workbook.xml and rels consistently must match.
    const renumbered = makeBook({
      northRid: 'rId2',
      southRid: 'rId1',
      rel1Target: 'worksheets/sheet2.xml',
      rel2Target: 'worksheets/sheet1.xml',
    });
    expect(matchXlsx({ expectedBase64: encodeBase64(base), actualBytes: renumbered })).toBeNull();

    // Unresolved r:id must be marked distinctly.
    const dangling = makeBook({ northRid: 'rId99' });
    expect(matchXlsx({ expectedBase64: encodeBase64(base), actualBytes: dangling })).toMatch(/__unresolved__:rId99/);

    // 3. date1904 true/1 differs from false/0/absent, while true==1 and false==0==absent.
    const d1900False = makeBook({ date1904: 'false' });
    const d1900Zero = makeBook({ date1904: '0' });
    const d1904True = makeBook({ date1904: 'true' });
    const d1904One = makeBook({ date1904: '1' });
    const dOther = makeBook({ date1904: 'maybe' });
    expect(matchXlsx({ expectedBase64: encodeBase64(base), actualBytes: d1900False })).toBeNull();
    expect(matchXlsx({ expectedBase64: encodeBase64(d1900False), actualBytes: d1900Zero })).toBeNull();
    expect(matchXlsx({ expectedBase64: encodeBase64(d1904True), actualBytes: d1904One })).toBeNull();
    expect(matchXlsx({ expectedBase64: encodeBase64(d1900False), actualBytes: d1904True })).toMatch(/date1904/);
    expect(matchXlsx({ expectedBase64: encodeBase64(d1900False), actualBytes: dOther })).toMatch(/maybe/);

    // 4. Number 42 vs text "42" and leading/trailing spaces must differ; t="b" stays intact.
    const num42 = makeBook({
      sheet1Xml:
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>42</v></c><c r="B1" t="b"><v>1</v></c></row></sheetData></worksheet>',
    });
    const str42 = makeBook({
      sheet1Xml:
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="b"><v>1</v></c></row></sheetData></worksheet>',
      sstXml: '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>42</t></si></sst>',
    });
    const spaced = makeBook({
      sheet1Xml:
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="b"><v>1</v></c></row></sheetData></worksheet>',
      sstXml:
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t xml:space="preserve">  42  </t></si></sst>',
    });
    expect(matchXlsx({ expectedBase64: encodeBase64(num42), actualBytes: str42 })).toMatch(/sheet1\.xml/);
    expect(matchXlsx({ expectedBase64: encodeBase64(str42), actualBytes: spaced })).toMatch(/sheet1\.xml/);

    // 5. Rich shared strings (<si><r><t>) swap must differ; reindexed sharedStrings must match.
    const richA = makeBook({
      sheet1Xml:
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>',
      sstXml:
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><r><t>Al</t></r><r><t>pha</t></r></si><si><r><t>Be</t></r><r><t>ta</t></r></si></sst>',
    });
    const richSwapped = makeBook({
      sheet1Xml:
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>1</v></c><c r="A2" t="s"><v>0</v></c></row></sheetData></worksheet>',
      sstXml:
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><r><t>Al</t></r><r><t>pha</t></r></si><si><r><t>Be</t></r><r><t>ta</t></r></si></sst>',
    });
    const richReindexed = makeBook({
      sheet1Xml:
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>1</v></c><c r="A2" t="s"><v>0</v></c></row></sheetData></worksheet>',
      sstXml:
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><r><t>Be</t></r><r><t>ta</t></r></si><si><r><t>Al</t></r><r><t>pha</t></r></si></sst>',
    });
    expect(matchXlsx({ expectedBase64: encodeBase64(richA), actualBytes: richSwapped })).toMatch(/sheet1\.xml/);
    expect(matchXlsx({ expectedBase64: encodeBase64(richA), actualBytes: richReindexed })).toBeNull();

    // 6. Anti-overcorrection: one-sided xl/metadata.xml is skipped, two-sided diff is caught.
    const meta1 = makeBook({ metadataXml: '<metadata fDynamic="1"/>' });
    const meta2 = makeBook({ metadataXml: '<metadata fDynamic="0"/>' });
    expect(matchXlsx({ expectedBase64: encodeBase64(base), actualBytes: meta1 })).toBeNull();
    expect(matchXlsx({ expectedBase64: encodeBase64(meta1), actualBytes: meta2 })).toMatch(/metadata\.xml/);

    // 7. Edge branches: sheet without r:id, workbook without rels, empty rels, phonetic <rPh> & empty <r/>.
    const wbNoLink = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Bare" sheetId="1"/></sheets></workbook>`;
    expect(canonicalizeXlsxWorkbookXml(wbNoLink)).toContain('name="Bare"');
    const wbEmptyRels = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="A" r:id="rId1"/></sheets></workbook>`;
    expect(canonicalizeXlsxWorkbookXml(wbEmptyRels, { 'xl/_rels/workbook.xml.rels': enc('') })).toContain('__unresolved__:rId1');
    expect(canonicalizeXlsxWorkbookXml(wbEmptyRels, { 'xl/_rels/workbook.xml.rels': enc('<Relationships><Relationship Target=only.xml/></Relationships>') })).toContain('__unresolved__:rId1');
    const sstRichEdge = enc(
      '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si> <r><t>Hi</t></r><r/><rPh><t>skip</t></rPh></si></sst>',
    );
    const wsRichEdge = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>';
    expect(canonicalizeXlsxWorksheetXml(wsRichEdge, { 'xl/sharedStrings.xml': sstRichEdge })).toContain('<v>Hi</v>');
  });
});

describe('what the workbook comparison reads', () => {
  const enc = (text: string) => new TextEncoder().encode(text);
  const cell = (xml: string) =>
    canonicalizeXlsxWorksheetXml(
      `<worksheet><sheetData><row r="1">${xml}</row></sheetData></worksheet>`,
    );
  const book = (xml: string, rels?: string) =>
    canonicalizeXlsxWorkbookXml(
      `<workbook xmlns:r="rel" xmlns:q="rel" xmlns:x="main">${xml}</workbook>`,
      rels === undefined
        ? undefined
        : { 'xl/_rels/workbook.xml.rels': enc(`<Relationships>${rels}</Relationships>`) },
    );
  const sheet1 = '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/>';

  it('reads a number the same with or without t="n" and spaces around it', () => {
    expect(cell('<c t="n"><v>1</v></c>')).toBe(cell('<c><v>1</v></c>'));
    expect(cell('<c><v> 1 </v></c>')).toBe(cell('<c><v>1</v></c>'));
  });

  it('tells a number, a text, a boolean and an error apart', () => {
    const cells = ['', ' t="str"', ' t="b"', ' t="e"'].map((t) => cell(`<c${t}><v>1</v></c>`));
    expect(new Set(cells).size).toBe(4);
  });

  it('keeps the spaces in a text, whether or not the file asks for it', () => {
    const asked = cell('<c t="str"><f>B1</f><v xml:space="preserve"> a </v></c>');
    expect(asked).toBe(cell('<c t="str"><f>B1</f><v> a </v></c>'));
    expect(asked).toContain('<v> a </v>');
  });

  it('looks up shared strings when every element has a prefix', () => {
    const xml =
      '<x:worksheet xmlns:x="main"><x:c t="s"><x:v>1</x:v></x:c><x:c t="s"><x:v>2</x:v></x:c></x:worksheet>';
    const strings = enc(
      '<x:sst xmlns:x="main"><x:si><x:t>no</x:t></x:si><x:si><x:t>yes</x:t></x:si><x:si><x:r><x:t>ri</x:t></x:r><x:r><x:t>ch</x:t></x:r></x:si></x:sst>',
    );
    const out = canonicalizeXlsxWorksheetXml(xml, { 'xl/sharedStrings.xml': strings });
    expect(out).toContain('<x:v>yes</x:v>');
    expect(out).toContain('<x:v>rich</x:v>');
  });

  it('writes either spelling of the 1904 date system as true', () => {
    expect(book('<workbookPr date1904="1"/>')).toContain('date1904="true"');
  });

  it('finds the worksheet behind a link, however its path is written', () => {
    for (const root of ['', '/', 'xl/', '/xl/']) {
      const rel = `<Relationship Id="rId1" Target="${root}worksheets/sheet1.xml"/>`;
      expect(book('<sheet r:id="rId1"/>', rel)).toContain('r:id="worksheets/sheet1.xml"');
    }
  });

  it('looks up the links of sheets only, whatever their prefix', () => {
    expect(book('<x:sheet q:id="rId1"/>', sheet1)).toContain('q:id="worksheets/sheet1.xml"');
    expect(book('<externalReference r:id="rId1"/>', sheet1)).toContain('r:id="rId1"');
  });

  it('leaves a sheet alone when it has no link or the archive lists none', () => {
    expect(book('<sheet name="A"/>', sheet1)).toContain('<sheet name="A" />');
    expect(book('<sheet r:id="rId1"/>')).toContain('<sheet r:id="rId1" />');
  });

  it('marks a link that no relationship with a target answers', () => {
    const rels = '<Relationship Id="rId1"/><Other Id="rId2" Target="worksheets/sheet2.xml"/>';
    const out = book('<sheet r:id="rId1"/><sheet r:id="rId2"/>', rels);
    expect(out).toContain('r:id="__unresolved__:rId1"');
    expect(out).toContain('r:id="__unresolved__:rId2"');
  });

  it('compares the shared strings themselves when no worksheet uses them', () => {
    const archive = (text: string) =>
      zipSync({ 'xl/sharedStrings.xml': enc(`<sst><si><t>${text}</t></si></sst>`) });
    const compare = (a: string, b: string) =>
      compareZipArchives(archive(a), archive(b), {}, OPTIONAL_XLSX_ZIP_ENTRIES);
    expect(compare('a', 'a').equal).toBe(true);
    expect(compare('a', 'b').diff).toMatch(/sharedStrings\.xml/);
  });
});

it('does not let an extra cell attribute make a number compare equal to text', () => {
  const sheet = (attrs: string) => canonicalizeXlsxWorksheetXml(`<worksheet><c ${attrs}><v>1</v></c></worksheet>`);
  expect(sheet('data-ec-string="1"')).not.toBe(sheet('t="str"'));
});

describe('shared string coverage', () => {
  const book = (value: string, word?: string, path = 'xl/worksheets/sheet2.xml', type = 's') => {
    const enc = (text: string) => new TextEncoder().encode(text);
    const entries: Record<string, Uint8Array> = {
      'xl/worksheets/sheet1.xml': enc('<worksheet/>'),
      [path]: enc(`<worksheet><sheetData><row><c t="${type}"><v>${value}</v></c></row></sheetData></worksheet>`),
    };
    if (word !== undefined) entries['xl/sharedStrings.xml'] = enc(`<sst><si><t>${word}</t></si></sst>`);
    return zipSync(entries);
  };
  const equal = (a: Uint8Array, b: Uint8Array) =>
    compareZipArchives(a, b, VOLATILE_XLSX_DOCPROPS, OPTIONAL_XLSX_ZIP_ENTRIES).equal;
  it.each(['xl/worksheets/data.xml', 'xl/custom/data.xml'])('resolves %s alongside sheet1', (path) => {
    expect(equal(book('0', 'red', path), book('0', 'blue', path))).toBe(false);
    expect(equal(book('0', 'red', path), book('red', undefined, path, 'str'))).toBe(true);
  });
  it('keeps invalid indices distinct and compares the unresolved table', () => {
    expect(equal(book('1', 'red'), book('2', 'red'))).toBe(false);
    expect(equal(book('1', 'red'), book('1', 'blue'))).toBe(false);
    expect(equal(book('0x', 'red'), book('0', 'red'))).toBe(false);
    expect(equal(book('1', 'red'), book('1', 'red'))).toBe(true);
  });
  it('does not collapse missing tables into empty strings', () => {
    expect(equal(book('0'), book('1'))).toBe(false);
    expect(equal(book('0'), book('0', ''))).toBe(false);
    expect(equal(book('0'), book('0', 'red'))).toBe(false);
    expect(equal(book('0'), book('0'))).toBe(true);
  });
});

it('uses relative worksheet relationships even for nonstandard part extensions', () => {
  const archive = (cell: string, word: string) => {
    const enc = (xml: string) => new TextEncoder().encode(xml);
    return zipSync({
      'xl/worksheets/sheet1.xml': enc('<worksheet/>'),
      'xl/_rels/workbook.xml.rels': enc('<Relationships><Relationship Type="urn:example/worksheet" Id="a" Target="../custom/tab.part"/></Relationships>'),
      'custom/tab.part': enc(`<worksheet>${cell}</worksheet>`),
      'xl/sharedStrings.xml': enc(`<sst><si><t>${word}</t></si></sst>`),
    });
  };
  const compare = (a: Uint8Array, b: Uint8Array) =>
    compareZipArchives(a, b, VOLATILE_XLSX_DOCPROPS, OPTIONAL_XLSX_ZIP_ENTRIES).equal;
  const ref = '<c t="s"><v>0</v></c>';
  expect(compare(archive(ref, 'red'), archive(ref, 'blue'))).toBe(false);
  expect(compare(archive(ref, 'red'), archive('<c t="str"><v>red</v></c>', 'blue'))).toBe(true);
  expect(compare(archive('<c t="s"/>', 'red'), archive('<c t="s"/>', 'blue'))).toBe(false);
  expect(compare(archive('<c t="s"/>', 'red'), archive('<c t="s"/>', ' red '))).toBe(false);
});

it('requires the table for an unreadable worksheet target', () => {
  const archive = (word: string) => {
    const enc = (xml: string) => new TextEncoder().encode(xml);
    return zipSync({
      'xl/worksheets/sheet1.xml': enc('<worksheet/>'),
      'xl/_rels/workbook.xml.rels': enc('<Relationships><Relationship Type="worksheet" Id="a" Target="http://["/></Relationships>'),
      'xl/sharedStrings.xml': enc(`<sst><si><t>${word}</t></si></sst>`),
    });
  };
  expect(compareZipArchives(archive('red'), archive('blue'), {}, OPTIONAL_XLSX_ZIP_ENTRIES).equal).toBe(false);
});

describe('shared string information beyond displayed text', () => {
  const plain = '<si><t>red</t></si>';
  const bold = '<si><r><rPr><b/></rPr><t>red</t></r></si>';
  const italic = bold.replace('<b/>', '<i/>');
  const archive = (items: string, indices = [0], attrs = '') => zipSync({
    'xl/worksheets/sheet1.xml': new TextEncoder().encode(
      `<worksheet>${indices.map(i => `<c t="s"><v>${i}</v></c>`).join('')}</worksheet>`,
    ),
    'xl/sharedStrings.xml': new TextEncoder().encode(`<sst ${attrs}>${items}</sst>`),
  });
  const equal = (a: Uint8Array, b: Uint8Array) =>
    compareZipArchives(a, b, {}, OPTIONAL_XLSX_ZIP_ENTRIES).equal;
  it.each([italic, plain])('distinguishes bold from %s', other => {
    expect(equal(archive(bold), archive(other))).toBe(false);
  });
  it('binds formatting to the cell rather than table position', () => {
    const a = archive(bold + italic, [0, 1]);
    expect(equal(a, archive(italic + bold, [1, 0]))).toBe(true);
    expect(equal(a, archive(italic + bold, [0, 1]))).toBe(false);
  });
  it('coalesces text-only runs', () => {
    expect(equal(archive('<si><r><t>re</t></r><r><t>d</t></r></si>'), archive(plain))).toBe(true);
  });
  it.each(['<rPh sb="0" eb="3"><t>read</t></rPh>', '<phoneticPr/>', '<extra/>', '<t>extra</t>'])('retains %s', extra => {
    expect(equal(archive(plain.replace('</si>', `${extra}</si>`)), archive(plain))).toBe(false);
  });
  it('compares unused entries even with a resolved worksheet', () => {
    expect(equal(archive(plain + bold), archive(plain + italic))).toBe(false);
    expect(equal(archive(plain + plain), archive(plain + '<si><t>blue</t></si>'))).toBe(false);
  });
  it('retains table extensions and attributes', () => {
    expect(equal(archive(plain + "<extLst> </extLst>"), archive(plain + "<extLst/>"))).toBe(false);
    expect(equal(archive(plain + "<!--ok-->"), archive(plain))).toBe(true);
    expect(equal(archive(plain + "other"), archive(plain))).toBe(false);
    expect(equal(archive(plain + '<extLst/>'), archive(plain))).toBe(false);
    expect(equal(archive(plain, [0], 'custom="1"'), archive(plain))).toBe(false);
  });
});

it('compares referenced strings exactly even when another cell cannot resolve', () => {
  const archive = (text: string) => zipSync({
    'xl/worksheets/sheet1.xml': new TextEncoder().encode('<worksheet><c t="s"><v>0</v></c><c t="s"><v>9</v></c></worksheet>'),
    'xl/sharedStrings.xml': new TextEncoder().encode(`<sst><si><t>${text}</t></si></sst>`),
  });
  expect(compareZipArchives(archive('a'), archive(' a'), {}, OPTIONAL_XLSX_ZIP_ENTRIES).equal).toBe(false);
});
