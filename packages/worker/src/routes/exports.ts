/**
 * Export HTTP routes (Phase 8 — AGENTS.md §6.1 and §8).
 *
 * Covers the read-only export surface from the inventory:
 *
 *   GET /_/:room/html, /:room.html
 *   GET /_/:room/csv,  /:room.csv           + Content-Disposition
 *   GET /_/:room/csv.json, /:room.csv.json
 *   GET /_/:room/csv.json?since=<version>   204 while no newer save exists
 *   GET /_/:room/xlsx, /:room.xlsx          + Content-Disposition (binary)
 *   GET /_/:room/ods,  /:room.ods           + Content-Disposition (binary)
 *   GET /_/:room/fods, /:room.fods          + Content-Disposition (binary)
 *   GET /_/:room/md,   /:room.md
 *
 * Each route dispatches to the target DO's `/_do/<format>` endpoint and
 * streams the body back. Text bodies go through `Response.text()` (fine —
 * each DO response fits in memory by construction, and what all of them hold
 * at once is bounded by `lib/export-budget.ts`); binary bodies are read
 * chunk by chunk so we can re-emit them verbatim with the correct headers.
 *
 * ─── Multi-sheet export (`GET /_/=:room/xlsx` etc.) ─────────────────────
 *
 * Legacy behavior (src/main.ls:363-392): iterates the TOC sheet rows,
 * fetches each sub-sheet by its `<room>.<N>` key, and merges them into a
 * single workbook with one named sheet per row. Only the workbook formats
 * (xlsx/ods/fods) exist for `=:room`, as in legacy; a single-sheet format
 * (csv, csv.json, html, md) cannot hold several sheets, so those requests
 * get a 400 naming the workbook export and the per-sheet route (#861).
 *
 * Route registration is via `registerExports(app)`, separate from
 * `registerRoomRoutes(app)` to avoid collisions with Phase 6's planned
 * POST /_/:room additions on the same file. The registration order in
 * `src/index.ts` is documented there.
 */
/* istanbul ignore file */
import type { Context, Hono } from 'hono';
import {
  MAX_MULTI_SHEETS,
  MAX_MULTI_SHEET_TITLE_LENGTH,
  isWorkbookChildLink,
} from '@ethercalc/shared';

import { MAX_LEGACY_SHEET_CELLS } from '../lib/command-limits.ts';
import { LOAD_MS_HEADER, doFetch } from '../lib/do-dispatch.ts';
import {
  EXPORT_HOLD_HEADER,
  chargeExport,
  exportBusyResponse,
  withExportHold,
} from '../lib/export-budget.ts';
import { isViewerRequest } from '../lib/live-rooms.ts';
import { readBoundedResponseText } from '../lib/cross-sheet.ts';
import { getFreshSessionPrincipal, getSessionPrincipal } from '../lib/session-middleware.ts';
import type { SessionPrincipal } from '../lib/session.ts';
import {
  BINARY_CONTENT_TYPES,
  type BinaryFormat,
  ExportMergeWorkTooLargeError,
  WorkbookTooLargeError,
  buildMultiSheetWorkbookFromSheets,
  exportGridArea,
} from '../lib/xlsx-build.ts';
import {
  ALLOWED_ELEMENTS,
  DANGEROUS_ELEMENTS,
  MAX_ELEMENT_ATTRIBUTES,
  MAX_HTML_EXPORT_DEPTH,
  MAX_HTML_EXPORT_BYTES,
  attributesToRemove,
  escapeTextMarkup,
  exceedsHtmlExportElementLimit,
  pinExportEncoding,
} from '../lib/html-sanitize.ts';
import { MAX_IMPORT_CELLS } from '../lib/xlsx-import.ts';
import type { Env, EtherCalcHonoEnv } from '../env.ts';

const TEXT_CT = 'text/plain; charset=utf-8';

/** 400 for a single-sheet format requested on a multi-sheet workbook. */
function singleSheetFormatOnWorkbook(key: string): Response {
  return new Response(
    `A multi-sheet workbook has no single ${key} export. Download the whole workbook ` +
      `as /=<id>.xlsx (or .ods/.fods), or one sheet as /<id>.<N>.${key}.`,
    { status: 400, headers: { 'Content-Type': TEXT_CT } },
  );
}
const MAX_MULTI_EXPORT_TOC_BYTES = 1024 * 1024;
const MAX_MULTI_EXPORT_SHEET_BYTES = 8 * 1024 * 1024;
const MAX_MULTI_EXPORT_TOTAL_CHARS = 12 * 1024 * 1024;
const MAX_MULTI_EXPORT_GRID_CELLS = MAX_LEGACY_SHEET_CELLS;
/**
 * How long a single request goes on loading sheets. The caps above bound what
 * the sheets answer, not the seconds a room may compute before it answers,
 * and workerd keeps the handler running after its client has hung up. Beyond
 * this the client is sent back to the same URL, so the loading continues only
 * for as long as somebody keeps asking. Kept below the 60 s for which the
 * shipped nginx waits on an upstream answer.
 */
const MULTI_EXPORT_REQUEST_MS = 50_000;
/**
 * Load work from which an export is treated as slow. An export that is only
 * waiting, on the network or behind other people's requests, is never
 * redirected.
 */
const MULTI_EXPORT_SLOW_MS = 2_000;
/** How long the sheets of a redirected export are kept for the request that resumes it. */
const MULTI_EXPORT_HANDOVER_MS = 20_000;

interface SheetAnswer {
  readonly etag: string | null;
  readonly chars: number;
  readonly view: unknown;
}

/**
 * Workbook → room → the answer that room gave an export which was then
 * redirected; by the time it resumes, workerd has unloaded most of those
 * rooms. An answer is used only after its room has let the new reader in
 * and confirmed the ETag.
 */
const handedOver = new Map<string, ReadonlyMap<string, SheetAnswer>>();

function multiExportTooLarge(): Response {
  return new Response('multi-sheet export exceeds resource limits', {
    status: 413,
    headers: { 'Content-Type': TEXT_CT },
  });
}

/**
 * Mirror a DO 401/403 auth verdict to the client verbatim (status +
 * text/plain body). Returns null for any other status so callers fall
 * through to their normal handling — export headers (attachment,
 * CSP, content type) never dress up a denial.
 */
async function authVerdict(res: Response): Promise<Response | null> {
  if (res.status !== 401 && res.status !== 403) return null;
  return new Response(await res.text(), {
    status: res.status,
    headers: { 'Content-Type': TEXT_CT },
  });
}

/**
 * Fetch the TOC sheet (at `:room`, sans `=` prefix) and its sub-rooms, then
 * build a single workbook with one worksheet per TOC row. TOC shape matches
 * `packages/client-multi/src/Foldr.ts`: first row is headers; subsequent
 * rows are `[link, title]` where link is `/<subroom>` and title is the
 * user-chosen sheet tab name.
 *
 * Returns `null` when the TOC is missing or empty — caller emits 404.
 * Returns a `Response` when the DO denied a read (401/403) — caller
 * propagates the verdict instead of masking it as a 404 — or when a slow
 * export hands the rest of its work to a follow-up request (307).
 */
async function fetchMultiSheetBundle(
  c: Context<EtherCalcHonoEnv>,
  room: string,
  hold: string,
): Promise<Array<{ name: string; subroom: string; view: unknown }> | Response | null> {
  const env = c.env;
  const startedAt = Date.now();
  let principal = await getSessionPrincipal(c);
  const handoverKey = JSON.stringify([room, principal?.uid, principal?.exp]);
  const inherited = handedOver.get(handoverKey);
  const viewer = await isViewerRequest(env, c.req.raw, principal, room);
  const held = { headers: { [EXPORT_HOLD_HEADER]: hold } };
  const tocRes = await doFetch(env, room, TOC_FORMAT.doPath, held, principal, viewer);
  const tocDenied = await authVerdict(tocRes);
  if (tocDenied) return tocDenied;
  if (tocRes.status === 503) return tocRes;
  if (tocRes.status === 413) return multiExportTooLarge();
  if (tocRes.status !== 200) return null;
  const tocText = await readBoundedResponseText(
    tocRes,
    MAX_MULTI_EXPORT_TOC_BYTES,
  );
  if (tocText === null) return multiExportTooLarge();
  // The text was charged by the DO; parsing adds a second copy next to it.
  if (!chargeExport(hold, tocText.length)) return exportBusyResponse();
  let rows: unknown;
  try {
    rows = JSON.parse(tocText);
  } catch {
    return null;
  }
  if (!Array.isArray(rows) || rows.length < 2) return null;
  if (rows.length - 1 > MAX_MULTI_SHEETS) return multiExportTooLarge();

  // Skip the header row. Import and export share the same persisted TOC
  // limits, so a hand-edited TOC cannot fan one request out across an
  // unbounded number of Durable Objects.
  const tocRows = rows.slice(1) as unknown[];
  const bundle: Array<{ name: string; subroom: string; view: unknown }> = [];
  let totalChars = 0;
  let totalCells = 0;
  let totalArea = 0;
  let loadMs = 0;
  const answers = new Map<string, SheetAnswer>();
  for (const raw of tocRows) {
    if (!Array.isArray(raw)) continue;
    const link = typeof raw[0] === 'string' ? raw[0] : '';
    if (!isWorkbookChildLink(link, room)) continue;
    // Under standalone workerd every child answers from this same process,
    // so yield to the event loop between children to avoid starving other rooms.
    const { promise: yielded, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await yielded;
    if (loadMs >= MULTI_EXPORT_SLOW_MS && Date.now() - startedAt >= MULTI_EXPORT_REQUEST_MS) {
      if (!handedOver.has(handoverKey) && handedOver.size >= 2) return exportBusyResponse();
      handedOver.set(handoverKey, answers);
      const { promise: expired, resolve: expire } = Promise.withResolvers<void>();
      setTimeout(() => {
        if (handedOver.get(handoverKey) === answers) handedOver.delete(handoverKey);
        expire();
      }, MULTI_EXPORT_HANDOVER_MS);
      c.executionCtx.waitUntil(expired);
      return c.redirect(new URL(c.req.url).search || '?', 307);
    }
    const subroom = decodeURIComponent(link.slice(1));
    const rawTitle = typeof raw[1] === 'string' ? raw[1] : '';
    const title =
      rawTitle.length > 0 && rawTitle.length <= MAX_MULTI_SHEET_TITLE_LENGTH
        ? rawTitle
        : `Sheet${bundle.length + 1}`;
    // Each sheet answers in its own time, so the session is confirmed again
    // before every further read: a sign-out must stop what is still unsent.
    principal = await getFreshSessionPrincipal(c);
    const known = answers.get(subroom) ?? inherited?.get(subroom);
    const sheetRes = await doFetch(
      env,
      subroom,
      '/_do/sheet-data',
      known?.etag ? { headers: { ...held.headers, 'If-None-Match': known.etag } } : held,
      principal,
      // No room is named: a single token would otherwise let every sheet
      // of the TOC be woken out of the reserve kept for editors.
      await isViewerRequest(env, c.req.raw, principal, null),
    );
    const sheetDenied = await authVerdict(sheetRes);
    if (sheetDenied) return sheetDenied;
    if (sheetRes.status === 503) return sheetRes;
    if (sheetRes.status === 413) return multiExportTooLarge();
    let answer = sheetRes.status === 304 ? known : undefined;
    if (!answer) {
      if (sheetRes.status !== 200) continue;
      loadMs += Number(sheetRes.headers.get(LOAD_MS_HEADER));
      const sheetText = await readBoundedResponseText(
        sheetRes,
        MAX_MULTI_EXPORT_SHEET_BYTES,
      );
      if (sheetText === null) return multiExportTooLarge();
      try {
        answer = {
          etag: sheetRes.headers.get('ETag'),
          chars: sheetText.length,
          view: JSON.parse(sheetText),
        };
      } catch {
        continue;
      }
    }
    const { chars, view } = answer;
    if (!chargeExport(hold, chars)) return exportBusyResponse();
    if (totalChars + chars > MAX_MULTI_EXPORT_TOTAL_CHARS) return multiExportTooLarge();
    const coords =
      view !== null &&
      typeof view === 'object' &&
      'cells' in view &&
      view.cells !== null &&
      typeof view.cells === 'object' &&
      !Array.isArray(view.cells)
        ? Object.keys(view.cells)
        : [];
    const cells = coords.length;
    const area = exportGridArea(coords);
    if (
      totalCells + cells > MAX_IMPORT_CELLS ||
      totalArea + area > MAX_MULTI_EXPORT_GRID_CELLS
    ) {
      return multiExportTooLarge();
    }
    totalChars += chars;
    totalCells += cells;
    totalArea += area;
    answers.set(subroom, answer);
    bundle.push({ name: title, subroom, view });
  }
  if (handedOver.get(handoverKey) === inherited) handedOver.delete(handoverKey);
  return bundle.length > 0 ? bundle : null;
}

async function dispatchMultiSheetExport(
  c: Context<EtherCalcHonoEnv>,
  room: string,
  format: BinaryFormat,
): Promise<Response> {
  // Nothing below waits before the workbook is built, so the hold can end here.
  const bundle = await withExportHold(c, (hold) => fetchMultiSheetBundle(c, room, hold));
  if (bundle instanceof Response) return bundle;
  if (!bundle) {
    return new Response('', { status: 404, headers: { 'Content-Type': TEXT_CT } });
  }
  // `buildMultiSheetWorkbookFromSheets` expects `SocialCalcSheetView` —
  // the JSON we got from the DO is structurally identical.
  let bytes: Uint8Array;
  try {
    bytes = buildMultiSheetWorkbookFromSheets(
      bundle as ReadonlyArray<{ name: string; subroom: string; view: Parameters<typeof buildMultiSheetWorkbookFromSheets>[0][number]['view'] }>,
      format,
    );
  } catch (err) {
    if (
      err instanceof WorkbookTooLargeError ||
      err instanceof ExportMergeWorkTooLargeError
    ) {
      return multiExportTooLarge();
    }
    throw err;
  }
  // `bytes as unknown as BodyInit`: workerd accepts a `Uint8Array` body at
  // runtime; the cast satisfies the stricter `Uint8Array<ArrayBufferLike>`
  // lib typing that doesn't structurally match `BodyInit`.
  return new Response(bytes as unknown as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': BINARY_CONTENT_TYPES[format],
      'Content-Disposition': attachmentHeader(room, format),
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Content-Security-Policy for the HTML export. SocialCalc emits cells whose
 * `valueformat===text-html` are NOT escaped (socialcalc.bundled.ts), so an
 * attacker who can write a room (anonymous write is by design) could plant
 * `<img src=x onerror=…>` / `<script>` that would run in the deployment
 * origin when someone opens `/:room.html`. The exported document is a static
 * `<table>` with inline styles, so we lock it down to exactly that:
 *
 *   - `default-src 'none'` blocks scripts, fetch, frames, objects, etc.
 *     (this alone neutralizes `<script>` and inline `onerror` handlers).
 *   - `style-src 'unsafe-inline'` keeps the table's inline cell styling.
 *   - `img-src` is intentionally omitted (covered by `default-src 'none'`)
 *     so injected `<img>` never loads its `onerror` payload.
 *   - `form-action 'none'` and `base-uri 'none'` close what `default-src`
 *     does not fall back to.
 *
 * `frame-ancestors` is deliberately NOT set — the HTML export is a
 * documented external-embed surface (§13 Q8), so we must stay iframe-able.
 */
const HTML_EXPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";

/** Format registry for dispatcher. Keyed by URL suffix / slot. */
interface ExportFormat {
  /** `/_do/<path>` on the DO. */
  readonly doPath: string;
  /** Content type that overrides whatever the DO sent (for defensive sanity). */
  readonly contentType: string;
  /** Whether this format is binary (passed on as bytes) or text. */
  readonly binary: boolean;
  /** If set, emit `Content-Disposition: attachment; filename="<room>.<ext>"`. */
  readonly attachmentExt?: string;
  /** If set, emit this `Content-Security-Policy` on the response. */
  readonly csp?: string;
  /**
   * If set, run the (text) body through `HTMLRewriter` to strip
   * script-bearing markup before it leaves the worker. Defence-in-depth
   * beyond the CSP for the HTML export — see `lib/html-sanitize.ts`.
   */
  readonly sanitizeHtml?: boolean;
}

function htmlExportTooLarge(): Response {
  return new Response('HTML export exceeds resource limits', {
    status: 413,
    headers: { 'Content-Type': TEXT_CT },
  });
}

/**
 * Sanitize the export with the same element/attribute allowlist as the live
 * client. Active and parser-state elements are removed with their contents;
 * unknown inert tags (and allowed elements carrying > MAX_ELEMENT_ATTRIBUTES)
 * are unwrapped so their text survives, with any `<` in text escaped.
 * Where one cell ends and the next begins cannot be seen at this stage: the
 * room has confined each cell's markup to its `<td>` beforehand
 * (`confineCellHtml`).
 *
 * The decision rules live in `lib/html-sanitize.ts` (pure, coverage-gated);
 * this wiring is workerd-only so the file carries `istanbul ignore file`.
 */
async function sanitizeHtmlBody(
  html: string,
  headers: Record<string, string>,
): Promise<Response> {
  const rewriter = new HTMLRewriter().on('*', {
    element(el) {
      const tag = el.tagName.toLowerCase();
      if (DANGEROUS_ELEMENTS.includes(tag)) {
        el.remove();
        return;
      }
      if (!ALLOWED_ELEMENTS.includes(tag)) {
        el.removeAndKeepContent();
        return;
      }
      // `el.attributes` yields `[name, value]` pairs at runtime (workerd).
      // Collect first because removeAttribute mutates the iterator.
      const attrIter = el.attributes as unknown as Iterable<readonly [string, string]>;
      const attrs: Array<readonly [string, string]> = [];
      for (const attr of attrIter) {
        // Each removeAttribute is linear in the element's attribute count;
        // unwrap an attribute flood rather than strip it quadratically.
        if (attrs.length === MAX_ELEMENT_ATTRIBUTES) {
          el.removeAndKeepContent();
          return;
        }
        attrs.push(attr);
      }
      // Duplicates included: removeAttribute drops one occurrence per call.
      for (const name of attributesToRemove(attrs)) el.removeAttribute(name);
      if (tag === 'a' && el.getAttribute('target')?.toLowerCase() === '_blank') {
        el.setAttribute('rel', 'noopener noreferrer');
      }
    },
  });
  // Selects an element that the rewriter itself holds MAX_HTML_EXPORT_DEPTH
  // open ancestors for; throwing ends the transform below at once.
  rewriter.on(`${'* > '.repeat(MAX_HTML_EXPORT_DEPTH)}*`, {
    element() {
      throw new RangeError('HTML export nested too deeply');
    },
  });
  rewriter.onDocument({
    text(chunk) {
      const escaped = escapeTextMarkup(chunk.text);
      if (escaped !== chunk.text) chunk.replace(escaped, { html: true });
    },
  });
  let sanitized: ArrayBuffer;
  try {
    sanitized = await rewriter.transform(new Response(html)).arrayBuffer();
  } catch {
    return htmlExportTooLarge();
  }
  // The encoding pin adds a three-byte UTF-8 BOM. Count it before allocating.
  if (sanitized.byteLength + 3 > MAX_HTML_EXPORT_BYTES) return htmlExportTooLarge();
  return new Response(pinExportEncoding(new Uint8Array(sanitized)), { headers });
}

const FORMATS: Readonly<Record<string, ExportFormat>> = {
  html: {
    doPath: '/_do/html',
    contentType: 'text/html; charset=utf-8',
    binary: false,
    csp: HTML_EXPORT_CSP,
    sanitizeHtml: true,
  },
  csv: {
    doPath: '/_do/csv',
    contentType: 'text/csv; charset=utf-8',
    binary: false,
    attachmentExt: 'csv',
  },
  'csv.json': {
    doPath: '/_do/csv.json',
    contentType: 'application/json; charset=utf-8',
    binary: false,
  },
  md: {
    doPath: '/_do/md',
    contentType: 'text/x-markdown; charset=utf-8',
    binary: false,
  },
  xlsx: {
    doPath: '/_do/xlsx',
    contentType: BINARY_CONTENT_TYPES.xlsx,
    binary: true,
    attachmentExt: 'xlsx',
  },
  ods: {
    doPath: '/_do/ods',
    contentType: BINARY_CONTENT_TYPES.ods,
    binary: true,
    attachmentExt: 'ods',
  },
  fods: {
    doPath: '/_do/fods',
    contentType: BINARY_CONTENT_TYPES.fods,
    binary: true,
    attachmentExt: 'fods',
  },
};

/** `csv.json?toc=1`: the same grid, read as a workbook's table of contents. */
const TOC_FORMAT: ExportFormat = { ...FORMATS['csv.json']!, doPath: '/_do/csv.json?toc=1' };

function attachmentHeader(room: string, ext: string): string {
  // `encodeURI` preserves the shape legacy used everywhere (src/main.ls line
  // 143-144). Spaces become `%20`; quotes are escaped at the header level.
  const safe = encodeURI(room).replace(/"/g, '%22');
  return `attachment; filename="${safe}.${ext}"`;
}

/**
 * Consume `res` completely, so the room is released however slowly the client
 * reads, then pass its chunks along untouched. Going through `arrayBuffer()`
 * and a fresh `Response` would copy a workbook of tens of megabytes twice.
 * `expectedLength` is what lets the runtime still send a Content-Length.
 */
async function drainBody(res: Response): Promise<ReadableStream<Uint8Array>> {
  const chunks: Uint8Array[] = [];
  let expectedLength = 0;
  for await (const chunk of res.body!) {
    chunks.push(chunk);
    expectedLength += chunk.byteLength;
  }
  const source = {
    expectedLength,
    start(controller: ReadableStreamDefaultController<Uint8Array>) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  };
  return new ReadableStream(source);
}

async function dispatchExport(
  env: Env,
  room: string,
  format: ExportFormat,
  principal: SessionPrincipal | null,
  viewer: boolean,
  hold: string,
  since?: string,
): Promise<Response> {
  const query = since === undefined ? '' : `${format.doPath.includes('?') ? '&' : '?'}since=${encodeURIComponent(since)}`;
  const held = { headers: { [EXPORT_HOLD_HEADER]: hold } };
  const res = await doFetch(env, room, format.doPath + query, held, principal, viewer);
  const denied = await authVerdict(res);
  if (denied) return denied;
  if (res.status === 404) {
    return new Response('', { status: 404, headers: { 'Content-Type': TEXT_CT } });
  }
  if (format.sanitizeHtml && res.status === 413 && res.headers.get('X-EC-HTML-Limit') === '1') {
    await res.body?.cancel();
    return htmlExportTooLarge();
  }
  // Only successful exports get format headers or HTML rewriting. Return an
  // upstream refusal unchanged so callers can distinguish it from a download.
  if (res.status !== 200) return res;
  const headers: Record<string, string> = {
    'Content-Type': format.contentType,
    // Stop browsers from MIME-sniffing an export (e.g. a `.csv` whose first
    // bytes look like HTML) into an executable type.
    'X-Content-Type-Options': 'nosniff',
  };
  const etag = res.headers.get('ETag');
  if (etag) headers['ETag'] = etag;
  if (format.csp) {
    headers['Content-Security-Policy'] = format.csp;
  }
  if (format.attachmentExt) {
    headers['Content-Disposition'] = attachmentHeader(room, format.attachmentExt);
  }
  if (format.binary) {
    return new Response(await drainBody(res), { status: res.status, headers });
  }
  const body = await res.text();
  if (format.sanitizeHtml) {
    if (exceedsHtmlExportElementLimit(body)) return htmlExportTooLarge();
    return sanitizeHtmlBody(body, headers);
  }
  return new Response(body, { status: res.status, headers });
}

/**
 * Register export routes on the Hono app. Call AFTER `registerRoomRoutes`
 * (which owns `/_/:room`) and BEFORE `registerRoomCatchAll` (which owns
 * `/:room`). Hono's trie matches longer literals first, so `/_/:room/csv`
 * still wins over `/_/:room` despite being registered after it.
 */
export function registerExports(app: Hono<EtherCalcHonoEnv>): void {
  // Multi-sheet export routes — AGENTS.md §6.1. These MUST come before the
  // single-sheet routes so Hono's literal prefix matcher routes `/=:room`
  // before `/:room`. Each walks the TOC via DO-to-DO fetches and assembles
  // one workbook with formula-fidelity per sub-sheet.
  for (const fmt of ['xlsx', 'ods', 'fods'] as const) {
    app.get(`/_/=:room/${fmt}`, async (c) =>
      dispatchMultiSheetExport(c, c.req.param('room') ?? '', fmt),
    );
    app.get(`/=:room.${fmt}`, async (c) => {
      const raw = c.req.param('room') ?? '';
      const room = raw.slice(0, raw.length - fmt.length - 1);
      return dispatchMultiSheetExport(c, room, fmt);
    });
  }

  // Single-sheet routes. Registered under both `/_/:room/<fmt>` and
  // `/:room.<fmt>` aliases — legacy API surface preserved byte-for-byte
  // (AGENTS.md §6.1 table entries).
  for (const [key, format] of Object.entries(FORMATS)) {
    // `/_/:room/<key>` form — explicit, no suffix-matching needed.
    //
    // Guard: if the room name starts with `=` we're actually in the
    // multi-sheet path. Hono's `:room` matcher greedily consumes `=room`
    // into the param so we peel it at runtime: workbook formats dispatch
    // to the multi-sheet export, single-sheet formats get a 400.
    app.get(`/_/:room/${key}`, async (c) => {
      const room = c.req.param('room') ?? '';
      if (room.startsWith('=')) {
        // Multi-sheet only supports binary formats.
        if (format.binary && format.attachmentExt) {
          return dispatchMultiSheetExport(c, room.slice(1), format.attachmentExt as BinaryFormat);
        }
        return singleSheetFormatOnWorkbook(key);
      }
      const principal = await getSessionPrincipal(c);
      const viewer = await isViewerRequest(c.env, c.req.raw, principal, room);
      const toc = key === 'csv.json' && c.req.query('toc') === '1';
      return withExportHold(c, (hold) =>
        dispatchExport(c.env, room, toc ? TOC_FORMAT : format, principal, viewer, hold, c.req.query('since')),
      );
    });
    // `/:room.<key>` form — the room name may NOT contain a dot-extension
    // matching another registered format (legacy rule; rooms with dots are
    // encoded via `encodeURI` but the `.xlsx`/`.csv` suffixes are special).
    //
    // Hono's matcher treats `.` as a literal in the pattern, so this route
    // registers exactly as written. Rooms that end in the same suffix would
    // eagerly match this route — that matches legacy behavior.
    //
    // Hono runs a `{pattern}` param over the whole remaining path, not over
    // one segment, so the pattern itself has to keep `/` out; with `.+` a
    // slash-named room also answered at `/.well-known/…`, `/etc/…`, `/multi/…`.
    // It exports as `/a%2Fb.csv`, one segment as on every other `:room` route.
    app.get(`/:room{[^/]+\\.${key.replace('.', '\\.')}}`, async (c) => {
      const raw = c.req.param('room') ?? '';
      const room = raw.slice(0, raw.length - key.length - 1);
      if (room.startsWith('=')) {
        if (format.binary && format.attachmentExt) {
          return dispatchMultiSheetExport(c, room.slice(1), format.attachmentExt as BinaryFormat);
        }
        return singleSheetFormatOnWorkbook(key);
      }
      const principal = await getSessionPrincipal(c);
      const viewer = await isViewerRequest(c.env, c.req.raw, principal, room);
      return withExportHold(c, (hold) =>
        dispatchExport(c.env, room, format, principal, viewer, hold),
      );
    });
  }
}
