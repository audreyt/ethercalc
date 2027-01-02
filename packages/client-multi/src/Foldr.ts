// not Bend: talks to the server and holds the workbook's rows; ./tab-strip/kernel.mjs decides which of them become tabs.
import {
  frameAwareFetch,
  holdsLiteral,
  isSafeMultiSheetLink,
  isWorkbookChildLink,
  MAX_MULTI_SHEETS,
  MAX_MULTI_SHEET_TITLE_LENGTH,
} from '@ethercalc/shared';
import tabStripKernel from './tab-strip/kernel.mjs';
import { withAuthQuery } from './url.ts';

/**
 * Port of `multi/foldr.ls` (`HackFoldr`) from LiveScript/superagent to TS/fetch.
 *
 * Semantics preserved:
 *   - Strip trailing slashes from `base` on construction.
 *   - `fetch(id)` GETs `{base}/_/{id}/csv.json?toc=1`, drops the header row, and
 *     builds `rows = [{link, title, row}]` for each body row where `link` is
 *     non-empty and not `#…`-prefixed. Missing titles become `SheetN` where
 *     `N = idx+2` in the source sheet (row `2` onwards, matching legacy).
 *     With `toc=1` a private room omits every link that was not typed.
 *   - If the TOC is empty and the room is unused (no stored cells, or only
 *     a typed `#url/#title` header), seeds the first sheet through the guarded
 *     `POST /_/=:room/sheet` endpoint. A room that holds anything else is
 *     somebody's sheet: loading the page never writes to it.
 *   - `push(row)` asks that endpoint to allocate and initialize the child
 *     sheet, then mounts only the authoritative row returned by the server.
 *   - `setAt(idx, {title})` sends `set B{row} text t {title}` via POST.
 *   - `deleteAt(idx)` sends `set A{row}:B{row} empty multi-cascade`.
 *
 * Any behavior below not marked "legacy bug" is a faithful port.
 *
 * Add-sheet failures are intentionally swallowed by `push`, which preserves
 * its `Promise<this>` API. `pushChecked` reports the same failure as `false`.
 */

export interface FoldrRow {
  link: string;
  title: string;
  row: number;
}

export interface FoldrPushResponse {
  // Command server may echo back a `paste A<n>` in the body; legacy reads
  // `res.body.command[1]`. Its body is sometimes an array (`[status,cmd]`).
  command?: unknown;
}

export type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;
export type RequestIdFactory = () => string;

export interface FoldrOptions {
  /** Override `fetch` (e.g. test mock). Defaults to the global `fetch`. */
  readonly fetchImpl?: FetchImpl;
  /** Override guarded Add Sheet request IDs (e.g. deterministic unit tests). */
  readonly requestIdFactory?: RequestIdFactory;
  /** Current workbook capability, if the entry URL supplied one. */
  readonly auth?: string | null;
}

/**
 * `HackFoldr` — the name is kept from the legacy source for grep-ability.
 * This class is intentionally framework-free so it can be unit-tested
 * exhaustively without a DOM.
 */
export class HackFoldr {
  readonly base: string;
  /** The room name, decoded. Use `segment` when building a request URL. */
  id = '';
  rows: FoldrRow[] = [];
  wasNonExistent = false;
  wasEmpty = false;
  private readonly fetchImpl: FetchImpl;
  private readonly requestIdFactory: RequestIdFactory;
  private readonly auth: string | null;
  /** The server's TOC as `refreshToc` last read it; an empty export has no rows. */
  private synced: { version: string; rows: readonly FoldrRow[] | null } = { version: '', rows: null };

  constructor(base: string, options: FoldrOptions = {}) {
    this.base = base.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? frameAwareFetch(globalThis);
    this.requestIdFactory = options.requestIdFactory ?? defaultRequestId;
    this.auth = options.auth ?? null;
  }

  private get segment(): string {
    return encodeURIComponent(this.id);
  }

  size(): number {
    return this.rows.length;
  }

  lastIndex(): number {
    return this.rows.length - 1;
  }

  lastRow(): { link?: string; title?: string; row?: number } {
    return this.rows.length ? (this.rows[this.rows.length - 1] as FoldrRow) : {};
  }

  links(): string[] {
    return this.rows.map((r) => r.link);
  }

  titles(): string[] {
    return this.rows.map((r) => r.title);
  }

  at(idx: number): { link?: string; title?: string; row?: number } {
    return this.rows[idx] ?? {};
  }

  /**
   * Load TOC from the CSV-as-JSON endpoint. Resolves when the Foldr is ready.
   */
  async fetch(id: string): Promise<this> {
    this.id = id;
    const body = await this.loadJson('csv.json?toc=1');
    if (Array.isArray(body) && body.length > 0) {
      this.rows = parseTocBody(body, this.id);
    } else {
      this.wasNonExistent = true;
    }

    if (this.rows.length === 0) {
      // No sheet rows is not proof of a new workbook: an ordinary sheet has
      // none either. Loading the page is a plain navigation, so it may only
      // initialize a room that verifiably holds nobody's data. Otherwise
      // leave it alone, lazy `initIfNeeded` included.
      if (!(await this.isUnused())) {
        this.wasNonExistent = false;
        return this;
      }
      this.wasEmpty = true;
      const seed: FoldrRow = { link: `/${this.id}.1`, title: 'Sheet1', row: 2 };
      this.rows = [];
      await this.push(seed);
    }
    return this;
  }

  /**
   * Re-fetch the TOC without seeding or touching init flags. Returns `true`
   * when the in-memory row list changed (add/rename/delete from a peer), and
   * `null` when the request brought no TOC back. The server is told which
   * version was read last: it answers 204 instead of exporting the sheet
   * again for as long as nothing newer has been saved.
   */
  async refreshToc(): Promise<boolean | null> {
    if (!this.id) return false;
    let synced = this.synced;
    try {
      const res = await this.get(`csv.json?toc=1&since=${synced.version}`);
      if (res.status !== 204) {
        const body: unknown = res.ok ? await res.json() : null;
        if (!Array.isArray(body)) return null;
        synced = this.synced = {
          // A proxy may weaken or suffix the ETag: only its digits count.
          version: /\d+/.exec(res.headers?.get('etag') ?? '')?.[0] ?? '',
          rows: body.length === 0 ? null : parseTocBody(body, this.id),
        };
      }
    } catch {
      return null;
    }
    if (!synced.rows || tocRowsEqual(this.rows, synced.rows)) return false;
    // Copied: local edits mutate `this.rows` in place, and the server may refuse them.
    this.rows = synced.rows.map((row) => ({ ...row }));
    return true;
  }

  /**
   * Check reachability without loading sheet data. Use the access route
   * so the request adds no work and only waits behind what the server is
   * already busy with; a refusal counts as an answer too.
   */
  async ping(): Promise<boolean> {
    try {
      const res = await this.get('access');
      return res.ok || res.status < 500;
    } catch {
      return false;
    }
  }

  /**
   * `csv.json` carries display text only, so a sheet of formulas that
   * currently render blank, or as the TOC header, looks unused there. The
   * stored cell map does not.
   */
  private async isUnused(): Promise<boolean> {
    const cells = await this.loadJson('cells');
    return (
      cells !== null &&
      typeof cells === 'object' &&
      !Array.isArray(cells) &&
      (Object.keys(cells).length === 0 || isHeaderOnlyToc(cells as Record<string, unknown>))
    );
  }

  private async loadJson(resource: 'csv.json?toc=1' | 'cells'): Promise<unknown> {
    try {
      const res = await this.get(resource);
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  private get(resource: string): Promise<Response> {
    return this.fetchImpl(withAuthQuery(`${this.base}/_/${this.segment}/${resource}`, this.auth));
  }

  /** Ask the server to create and append a new sheet, preserving the `this` API. */
  async push(row: FoldrRow): Promise<this> {
    await this.pushChecked(row);
    return this;
  }

  /**
   * Append only after the guarded server endpoint has initialized the child
   * sheet and returned its authoritative TOC metadata.
   */
  async pushChecked(row: FoldrRow): Promise<boolean> {
    if (!isSafeMultiSheetLink(row.link)) return false;
    const title = row.title.slice(0, MAX_MULTI_SHEET_TITLE_LENGTH);
    let requestId: string;
    try {
      requestId = this.requestIdFactory();
    } catch {
      return false;
    }
    if (
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      !REQUEST_ID_RE.test(requestId)
    ) {
      return false;
    }
    const sheet = await this.postSheet(title, requestId);
    if (!sheet) return false;
    // The response is validated, but a refresh may have filled the strip meanwhile.
    const known = this.rows.some((entry) => entry.link === sheet.link);
    const step = tabStripKernel.row_step(true, known, this.rows.length, MAX_MULTI_SHEETS);
    if (step.$ === 'RsSkip') return false;
    Object.assign(row, sheet);
    this.rows = [...this.rowsWithout(row.link), row];
    this.wasNonExistent = false;
    this.wasEmpty = false;
    return true;
  }

  private async postSheet(title: string, requestId: string): Promise<FoldrRow | null> {
    try {
      const res = await this.fetchImpl(withAuthQuery(`${this.base}/_/=${this.segment}/sheet`, this.auth), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ title, requestId }),
      });
      if (res.status !== 201) return null;
      return parseCreatedSheet(await res.json(), this.id);
    } catch {
      return null;
    }
  }

  /**
   * Update a row in-place. When `title` is set, dispatches a
   * `set B<row> text t <title>` command to the server. Returns `this`.
   */
  async setAt(idx: number, patch: Partial<FoldrRow>): Promise<this> {
    const existing = this.rows[idx];
    if (!existing) return this;
    if (patch.link !== undefined && !isWorkbookChildLink(patch.link, this.id)) return this;
    if (patch.title !== undefined) {
      const title = patch.title.slice(0, MAX_MULTI_SHEET_TITLE_LENGTH);
      await this.sendCmd(`set B${existing.row} text t ${encodeSocialCalcText(title)}`);
      Object.assign(existing, patch, { title });
      return this;
    }
    Object.assign(existing, patch);
    return this;
  }

  /**
   * Remove a row from the table of contents.
   */
  async deleteAt(idx: number): Promise<this> {
    const existing = this.rows[idx];
    if (!existing) return this;
    await this.sendCmd(`set A${existing.row}:B${existing.row} empty multi-cascade`);
    this.rows = this.rowsWithout(existing.link);
    return this;
  }

  /** By link: a refresh may have added or moved rows while a request was under way. */
  private rowsWithout(link: string): FoldrRow[] {
    return this.rows.filter((row) => row.link !== link);
  }

  /** Send a raw SocialCalc command string via text/plain POST. */
  async sendCmd(cmd: string): Promise<void> {
    await this.initIfNeeded();
    try {
      await this.fetchImpl(withAuthQuery(`${this.base}/_/${this.segment}`, this.auth), {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: cmd,
      });
    } catch {
      // Legacy swallowed errors silently.
    }
  }

  private async initIfNeeded(): Promise<void> {
    if (this.wasNonExistent) {
      this.wasNonExistent = false;
      this.wasEmpty = false;
      await this.postRawCsv('#url', '#title', `/${this.id}.1`, 'Sheet1');
      return;
    }
    if (this.wasEmpty) {
      this.wasEmpty = false;
      await this.postCsv(`/${this.id}.1`, 'Sheet1');
    }
  }

  /** Low-level single-row CSV POST retained for raw TOC initialization callers. */
  async postCsv(a = '', b = ''): Promise<FoldrPushResponse | null> {
    const body = `"${escapeCsv(a)}","${escapeCsv(b)}"`;
    return this.postCsvBody(body);
  }

  /** Low-level two-row CSV POST retained for raw TOC initialization callers. */
  async postRawCsv(a = '', b = '', c = '', d = ''): Promise<FoldrPushResponse | null> {
    const body = `"${escapeCsv(a)}","${escapeCsv(b)}"\n"${escapeCsv(c)}","${escapeCsv(d)}"`;
    return this.postCsvBody(body);
  }

  /** Low-level three-row CSV POST retained for non-Add-sheet callers. */
  async postInitCsv(
    a = '',
    b = '',
    c = '',
    d = '',
    e = '',
    f = '',
  ): Promise<FoldrPushResponse | null> {
    const body = `"${escapeCsv(a)}","${escapeCsv(b)}"\n"${escapeCsv(c)}","${escapeCsv(d)}"\n"${escapeCsv(e)}","${escapeCsv(f)}"`;
    return this.postCsvBody(body);
  }

  private async postCsvBody(body: string): Promise<FoldrPushResponse | null> {
    try {
      const res = await this.fetchImpl(withAuthQuery(`${this.base}/_/${this.segment}`, this.auth), {
        method: 'POST',
        headers: {
          'content-type': 'text/csv',
          accept: 'application/json',
        },
        body,
      });
      if (!res.ok) return null;
      const parsed = await res.json().catch(() => null);
      return parsed as FoldrPushResponse | null;
    } catch {
      return null;
    }
  }
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]+$/;

function defaultRequestId(): string {
  const { crypto } = globalThis;
  // randomUUID exists only in secure contexts; a Sandstorm grain or self-host
  // served over plain HTTP still has getRandomValues.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

function parseCreatedSheet(body: unknown, workbook: string): FoldrRow | null {
  if (body === null || typeof body !== 'object' || !('sheet' in body)) return null;
  const sheet = body.sheet;
  if (sheet === null || typeof sheet !== 'object') return null;
  if (!('subroom' in sheet) || typeof sheet.subroom !== 'string' || sheet.subroom.length === 0) {
    return null;
  }
  if (
    !('link' in sheet) ||
    typeof sheet.link !== 'string' ||
    !isWorkbookChildLink(sheet.link, workbook) ||
    sheet.subroom !== decodeURIComponent(sheet.link.slice(1))
  ) {
    return null;
  }
  if (
    !('title' in sheet) ||
    typeof sheet.title !== 'string' ||
    sheet.title.length > MAX_MULTI_SHEET_TITLE_LENGTH
  ) {
    return null;
  }
  if (
    !('row' in sheet) ||
    typeof sheet.row !== 'number' ||
    !Number.isInteger(sheet.row) ||
    sheet.row < 2
  ) {
    return null;
  }
  return { link: sheet.link, title: sheet.title, row: sheet.row };
}

/** A workbook whose sheet rows were all removed: only `#url/#title` is left. */
function isHeaderOnlyToc({ A1, B1, ...rest }: Record<string, unknown>): boolean {
  return (
    holdsLiteral(A1, '#url') &&
    holdsLiteral(B1, '#title') &&
    Object.values(rest).every((cell) => holdsLiteral(cell, ''))
  );
}

/**
 * Parse a `csv.json` body (array-of-arrays) into TOC rows: one for each sheet,
 * at most `MAX_MULTI_SHEETS`. Rows that name no sheet of this workbook do not
 * count: deleting a sheet leaves its row in the table, blank.
 * Exported for unit tests; `fetch` and `refreshToc` both use this.
 *
 * Legacy seeding can POST the same link more than once (see FINDINGS.md).
 * Duplicate React keys made every tab but one vanish on rename (#635); a
 * stale "Sheet1" row also reappeared as a ghost tab after delete/rename
 * cycles (#727). Keep one entry per link, preferring the last server row.
 */
export function parseTocBody(body: unknown, workbook: string): FoldrRow[] {
  if (!Array.isArray(body)) return [];
  const rows: FoldrRow[] = [];
  const tabs = new Map<string, number>();
  for (let i = 1; i < body.length; i++) {
    const raw: unknown = body[i];
    const [cellA, cellB] = Array.isArray(raw) ? (raw as unknown[]) : [];
    const link = typeof cellA === 'string' ? cellA : '';
    const title = (typeof cellB === 'string' && cellB) || `Sheet${i}`;
    const tab = tabs.get(link) ?? rows.length;
    const step = tabStripKernel.row_step(
      isWorkbookChildLink(link, workbook),
      tab < rows.length,
      rows.length,
      MAX_MULTI_SHEETS,
    );
    if (step.$ === 'RsSkip') continue;
    tabs.set(link, tab);
    rows[tab] = { link, title: title.slice(0, MAX_MULTI_SHEET_TITLE_LENGTH), row: i + 1 };
  }
  return rows;
}

/** Shallow compare of two TOC row lists (link, title, row index). */
export function tocRowsEqual(a: readonly FoldrRow[], b: readonly FoldrRow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.link !== right.link || left.title !== right.title || left.row !== right.row) {
      return false;
    }
  }
  return true;
}

function escapeCsv(s: string): string {
  return s.replace(/"/g, '""');
}

/** Encode text embedded in a SocialCalc command without permitting a new command line. */
export function encodeSocialCalcText(value: string): string {
  return value
    .replace(/\\/g, '\\b')
    .replace(/:/g, '\\c')
    .replace(/\r\n?|\n/g, '\\n');
}
