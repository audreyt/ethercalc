/**
 * Multi-sheet workbook IMPORT routes — the inverse of the multi-sheet
 * exports in `routes/exports.ts`.
 *
 *   - `PUT /=:room.{xlsx,ods,fods}` / `PUT /_/=:room/{xlsx,ods,fods}`:
 *     Full room REPLACE operation (`API.md:24`). Parses the uploaded workbook
 *     into a TOC sheet + one sub-room per worksheet starting at `.1` and overwrites
 *     the TOC. Sub-rooms first, TOC last, so the TOC never points at a missing sub-room.
 *
 *   - `POST /=:room.{xlsx,ods,fods,csv,tsv,txt,socialcalc}` /
 *     `POST /_/=:room/{xlsx,ods,fods,csv,tsv,txt,socialcalc}`:
 *     Multi-sheet APPEND operation. Parses the upload, then asks the parent
 *     RoomDO (`POST /_do/import-append-toc`) to atomically allocate unique child
 *     ids and append TOC rows under `blockConcurrencyWhile`. Child snapshots are
 *     PUT only after allocation succeeds. Concurrent appends therefore never
 *     share `base.N` or overwrite each other's TOC rows. Text formats
 *     (csv/tsv/txt/socialcalc) are single-sheet appends through this same door.
 *
 * Returns `201 OK`. Access is gated by parent room write permissions when operating
 * on existing rooms.
 *
 * Children are initialized atomically with immutable `meta:parent` before
 * their TOC rows are committed. Private replacements choose unused child
 * names when an existing room cannot be safely reused.
 */
import { reserveConversion } from '../lib/import-capacity.ts';
import type { Context, Hono } from "hono";

import type { Env, EtherCalcHonoEnv } from "../env.ts";
import { verifyAuth } from "../lib/auth.ts";
import { doFetch, paceRoomVisit } from "../lib/do-dispatch.ts";
import { encodeRoom, isValidRoomName } from "../lib/room-name.ts";
import { getFreshSessionPrincipal, getSessionPrincipal } from "../lib/session-middleware.ts";
import type { SessionPrincipal } from "../lib/session.ts";
import {
  APPEND_IMPORT_FORMATS,
  WORKBOOK_IMPORT_FORMATS,
  buildMultiSheetImport,
  parseAddSheetRequest,
  prepareAppendImportPlan,
  ImportTooManySheetsError,
  ImportUnsupportedFormatError,
} from "../lib/multi-sheet-import.ts";
import type { WorkbookImportFormat } from "../lib/multi-sheet-import.ts";
import {
  assertWorkbookFormat,
  ImportArchiveInvalidError,
  ImportOdfUnsupportedFeatureError,
  ImportArchiveTooLargeError,
  ImportColumnOutOfRangeError,
  ImportDimensionsTooLargeError,
  ImportRowOutOfRangeError,
  ImportTooLargeError,
} from "../lib/xlsx-import.ts";

const TEXT_CT = "text/plain; charset=utf-8";
/** Returned while a new child/parent RoomDO protocol is not yet available. */
export const PARENTED_CHILD_DO_SKEW_MESSAGE =
  "Sheet creation is briefly unavailable while the server finishes updating. Please retry in a moment.";
function parentedChildSkewResponse(): Response {
  return new Response(PARENTED_CHILD_DO_SKEW_MESSAGE, {
    status: 503,
    headers: {
      "Content-Type": TEXT_CT,
      "Retry-After": "5",
    },
  });
}
async function parentedProtocolFetch(
  env: Env,
  room: string,
  path: string,
  init: RequestInit,
  principal: SessionPrincipal | null,
): Promise<Response | null> {
  try {
    return await doFetch(env, room, path, init, principal);
  } catch {
    return null;
  }
}

/**
 * The runtime abandons a request once its client has disconnected, and an
 * import now takes more than one event-loop turn. Hold it open to the end:
 * a dropped connection must not leave a workbook replaced by halves, nor a
 * reservation that nobody commits.
 */
function finishWithoutClient<T>(c: Context<EtherCalcHonoEnv>, work: Promise<T>): Promise<T> {
  try {
    c.executionCtx.waitUntil(work.catch(() => undefined));
  } catch {
    // Called without an ExecutionContext (bare `app.fetch`): no request is dropped there.
  }
  return work;
}

/**
 * Mirror a DO 401/403 auth verdict to the client verbatim (status +
 * text/plain body). Returns null for any other status so callers fall
 * through to their normal handling.
 */
async function authVerdict(res: Response): Promise<Response | null> {
  if (res.status !== 401 && res.status !== 403) return null;
  return new Response(await res.text(), {
    status: res.status,
    headers: { "Content-Type": TEXT_CT },
  });
}

async function getParentAccessInfo(
  env: Env,
  base: string,
  principal: SessionPrincipal | null,
  suppliedAuth: string,
): Promise<{ isPrivate?: boolean; errorResponse?: Response }> {
  if (!isValidRoomName(base) || !isValidRoomName(`=${base}`)) {
    return {
      errorResponse: new Response("Invalid room name", {
        status: 400,
        headers: { "Content-Type": TEXT_CT },
      }),
    };
  }
  // Match the legacy write capability on the ordinary room routes. The DO's
  // public-room ACL deliberately allows anonymous writes, so it cannot by
  // itself enforce a deployment's ETHERCALC_KEY for workbook operations.
  if (suppliedAuth === "0") {
    return {
      errorResponse: new Response("Forbidden", {
        status: 403,
        headers: { "Content-Type": TEXT_CT },
      }),
    };
  }
  let accessRes: Response;
  try {
    accessRes = await doFetch(env, base, "/_do/access", {}, principal, false);
  } catch {
    return {
      errorResponse: new Response("import failed", {
        status: 500,
        headers: { "Content-Type": TEXT_CT },
      }),
    };
  }
  const denied = await authVerdict(accessRes);
  if (denied) return { errorResponse: denied };
  if (accessRes.status !== 200) {
    return {
      errorResponse: new Response("import failed", {
        status: 500,
        headers: { "Content-Type": TEXT_CT },
      }),
    };
  }
  const text = await accessRes.text().catch(() => "");
  try {
    const json: unknown = JSON.parse(text);
    if (
      json !== null &&
      typeof json === "object" &&
      "canRead" in json &&
      typeof json.canRead === "boolean" &&
      "canWrite" in json &&
      typeof json.canWrite === "boolean" &&
      "isPrivate" in json &&
      typeof json.isPrivate === "boolean"
    ) {
      if (!json.canWrite) {
        return {
          errorResponse: new Response("Forbidden", {
            status: 403,
            headers: { "Content-Type": TEXT_CT },
          }),
        };
      }
      if (
        !json.isPrivate &&
        env.ETHERCALC_KEY &&
        !(await verifyAuth(env.ETHERCALC_KEY, encodeRoom(`=${base}`), suppliedAuth))
      ) {
        return {
          errorResponse: new Response("Forbidden", {
            status: 403,
            headers: { "Content-Type": TEXT_CT },
          }),
        };
      }
      return { isPrivate: json.isPrivate };
    }
  } catch {
    // ignore
  }
  return {
    errorResponse: new Response("import failed", {
      status: 500,
      headers: { "Content-Type": TEXT_CT },
    }),
  };
}

function mapImportBuildError(err: unknown): Response | null {
  if (
    err instanceof ImportTooLargeError ||
    err instanceof ImportArchiveTooLargeError ||
    err instanceof ImportDimensionsTooLargeError ||
    err instanceof ImportTooManySheetsError
  ) {
    return new Response(err.message, {
      status: 413,
      headers: { "Content-Type": TEXT_CT },
    });
  }
  if (
    err instanceof ImportArchiveInvalidError ||
    err instanceof ImportOdfUnsupportedFeatureError ||
    err instanceof ImportColumnOutOfRangeError ||
    err instanceof ImportRowOutOfRangeError ||
    err instanceof ImportUnsupportedFormatError
  ) {
    return new Response(err.message, {
      status: 400,
      headers: { "Content-Type": TEXT_CT },
    });
  }
  return null;
}
type AllocatedSheet = { subroom: string; link: string; title: string };
type CommittedSheet = AllocatedSheet & { row: number };

async function preferredPrivateFirstIndex(
  env: Env,
  base: string,
  principal: SessionPrincipal | null,
): Promise<number | Response> {
  const toc = await parentedProtocolFetch(env, base, "/_do/csv.json?toc=1", {}, principal);
  if (toc === null) return parentedChildSkewResponse();
  if (toc.status === 404) return 1;
  const denied = await authVerdict(toc);
  if (denied) return denied;
  if (toc.status !== 200) {
    return new Response("import failed", {
      status: toc.status >= 400 ? toc.status : 500,
      headers: { "Content-Type": TEXT_CT },
    });
  }
  const rows: unknown = await toc.json().catch(() => null);
  if (!Array.isArray(rows)) {
    return new Response("import failed", { status: 500, headers: { "Content-Type": TEXT_CT } });
  }
  const prefix = `/${base}.`;
  for (const row of rows.slice(1)) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !row[0].startsWith(prefix)) continue;
    const suffix = row[0].slice(prefix.length);
    if (!/^[1-9]\d*$/.test(suffix)) continue;
    const index = Number(suffix);
    if (Number.isSafeInteger(index) && index <= Number.MAX_SAFE_INTEGER - 256) return index;
  }
  return 1;
}

function freshPrivateFirstIndex(): number {
  const random = crypto.getRandomValues(new Uint32Array(2));
  return 1_000_000_000_000 + (random[0]! & 0xffff) * 0x1_0000_0000 + random[1]!;
}

async function probePrivateChildren(
  c: Context<EtherCalcHonoEnv>,
  base: string,
  subSheets: ReadonlyArray<{ readonly subroom: string }>,
): Promise<"available" | "occupied" | Response> {
  for (const { subroom } of subSheets) {
    await paceRoomVisit();
    const principal = await getFreshSessionPrincipal(c);
    const probe = await parentedProtocolFetch(
      c.env,
      subroom,
      "/_do/child-snapshot",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent: base, snapshot: "", mode: "probe" }),
      },
      principal,
    );
    if (probe === null || probe.status === 400 || probe.status === 501) {
      return parentedChildSkewResponse();
    }
    if (probe.status === 409) return "occupied";
    const denied = await authVerdict(probe);
    if (denied) return denied;
    if (probe.status !== 200) {
      return new Response("import failed", {
        status: probe.status >= 400 ? probe.status : 500,
        headers: { "Content-Type": TEXT_CT },
      });
    }
  }
  return "available";
}

// Keep small payloads wire-compatible. Large saves travel unescaped so a
// second JSON string and its decoded object never coexist with the workbook.
export function childUpload(parent: string, snapshot: string, requestId?: string): RequestInit {
  const mode = requestId ? 'create' : 'replace';
  const headers = new Headers();
  if (requestId) headers.set('X-EC-Allocation', requestId);
  if (snapshot.length <= 65536) {
    headers.set('Content-Type', 'application/json');
    return {method:'POST', headers, body:JSON.stringify({parent, snapshot, mode})};
  }
  headers.set('Content-Type', 'application/x-ethercalc-sheet');
  headers.set('X-EC-Child-Parent', encodeRoom(parent));
  headers.set('X-EC-Child-Mode', mode);
  // In Unicode mode this matches isolated surrogate code units only.
  return {method:'POST', headers, body:snapshot.replace(/[\uD800-\uDFFF]/gu, '\uFFFD')};
}

async function reserveInitializeCommit(
  c: Context<EtherCalcHonoEnv>,
  base: string,
  requestId: string,
  titles: readonly string[],
  materializeSaves: (firstIndex: number) => readonly string[],
  seed?: true,
): Promise<{ ok: true; sheets: CommittedSheet[] } | { ok: false; response: Response }> {
  const env = c.env;
  // Every room answers in its own time, the caller's access check included,
  // so the session is confirmed again before each write: a sign-out must
  // stop what is still unsent.
  let principal = await getFreshSessionPrincipal(c);
  const reserve = await parentedProtocolFetch(
    env,
    base,
    "/_do/import-append-toc",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        phase: "reserve",
        seed,
        requestId,
        // `sheets` is intentionally incompatible with the old one-phase
        // `{titles}` contract, which would publish TOC rows too early.
        sheets: titles.map((title) => ({ title })),
      }),
    },
    principal,
  );
  if (reserve === null) {
    return { ok: false, response: parentedChildSkewResponse() };
  }
  const denied = await authVerdict(reserve);
  if (denied) return { ok: false, response: denied };
  if (reserve.status === 501 || reserve.status === 400) {
    return { ok: false, response: parentedChildSkewResponse() };
  }
  if (reserve.status !== 201) {
    return {
      ok: false,
      response: new Response(await reserve.text().catch(() => "import failed"), {
        status: reserve.status >= 400 ? reserve.status : 500,
        headers: { "Content-Type": TEXT_CT },
      }),
    };
  }
  const allocation: unknown = await reserve.json().catch(() => null);
  if (
    allocation === null ||
    typeof allocation !== "object" ||
    !("requestId" in allocation) ||
    allocation.requestId !== requestId ||
    !("firstIndex" in allocation) ||
    typeof allocation.firstIndex !== "number" ||
    !("sheets" in allocation) ||
    !Array.isArray(allocation.sheets) ||
    allocation.sheets.length !== titles.length
  ) {
    return {
      ok: false,
      response: new Response("import failed", {
        status: 500,
        headers: { "Content-Type": TEXT_CT },
      }),
    };
  }
  const sheets: AllocatedSheet[] = [];
  for (const row of allocation.sheets) {
    if (
      row === null ||
      typeof row !== "object" ||
      !("subroom" in row) ||
      typeof row.subroom !== "string" ||
      !("link" in row) ||
      typeof row.link !== "string" ||
      !("title" in row) ||
      typeof row.title !== "string"
    ) {
      return {
        ok: false,
        response: new Response("import failed", {
          status: 500,
          headers: { "Content-Type": TEXT_CT },
        }),
      };
    }
    sheets.push({
      subroom: row.subroom,
      link: row.link,
      title: row.title,
    });
  }

  let saves: readonly string[];
  try {
    saves = materializeSaves(allocation.firstIndex);
  } catch (err) {
    const mapped = mapImportBuildError(err);
    if (mapped) return { ok: false, response: mapped };
    throw err;
  }
  for (let index = 0; index < sheets.length; index++) {
    const sheet = sheets[index]!;
    // The parent verifies the surviving child's immutable parent before
    // publishing. Do not write an empty sheet over it or change its owner.
    if (seed && 'recover' in allocation && allocation.recover === true) continue;
    await paceRoomVisit();
    principal = await getFreshSessionPrincipal(c);
    const child = await parentedProtocolFetch(
      env,
      sheet.subroom,
      "/_do/child-snapshot",
      childUpload(base, saves[index] ?? "", requestId),
      principal,
    );
    if (child === null) {
      return { ok: false, response: parentedChildSkewResponse() };
    }
    if (child.status === 501) {
      return { ok: false, response: parentedChildSkewResponse() };
    }
    const childDenied = await authVerdict(child);
    if (childDenied) return { ok: false, response: childDenied };
    if (child.status !== 201) {
      return {
        ok: false,
        response: new Response(await child.text().catch(() => "import failed"), {
          status: child.status >= 400 ? child.status : 500,
          headers: { "Content-Type": TEXT_CT },
        }),
      };
    }
    // Every upload reserves under a fresh request id. A child that existed
    // before it is therefore a sheet missing from the TOC, and that child
    // kept its own content instead of storing the upload.
    const initialized = (await child.json().catch(() => null)) as { created?: unknown } | null;
    if (saves[index] && initialized?.created === false) {
      return {
        ok: false,
        response: new Response("Child room is occupied", {
          status: 409,
          headers: { "Content-Type": TEXT_CT },
        }),
      };
    }
  }

  principal = await getFreshSessionPrincipal(c);
  const commit = await parentedProtocolFetch(
    env,
    base,
    "/_do/import-append-toc",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phase: "commit", requestId }),
    },
    principal,
  );
  if (commit === null) {
    return { ok: false, response: parentedChildSkewResponse() };
  }
  if (commit.status === 501 || commit.status === 400) {
    return { ok: false, response: parentedChildSkewResponse() };
  }
  const commitDenied = await authVerdict(commit);
  if (commitDenied) return { ok: false, response: commitDenied };
  if (commit.status !== 201) {
    return {
      ok: false,
      response: new Response(await commit.text().catch(() => "import failed"), {
        status: commit.status >= 400 ? commit.status : 500,
        headers: { "Content-Type": TEXT_CT },
      }),
    };
  }
  const committedPayload: unknown = await commit.json().catch(() => null);
  if (
    committedPayload === null ||
    typeof committedPayload !== "object" ||
    !("requestId" in committedPayload) ||
    committedPayload.requestId !== requestId ||
    !("sheets" in committedPayload) ||
    !Array.isArray(committedPayload.sheets) ||
    committedPayload.sheets.length !== sheets.length
  ) {
    return {
      ok: false,
      response: new Response("import failed", {
        status: 500,
        headers: { "Content-Type": TEXT_CT },
      }),
    };
  }
  const committedSheets: CommittedSheet[] = [];
  for (let index = 0; index < sheets.length; index++) {
    const expected = sheets[index]!;
    const row = committedPayload.sheets[index];
    if (
      row === null ||
      typeof row !== "object" ||
      !("subroom" in row) ||
      row.subroom !== expected.subroom ||
      !("link" in row) ||
      row.link !== expected.link ||
      !("title" in row) ||
      row.title !== expected.title ||
      !("row" in row) ||
      typeof row.row !== "number" ||
      !Number.isSafeInteger(row.row) ||
      row.row < 2
    ) {
      return {
        ok: false,
        response: new Response("import failed", {
          status: 500,
          headers: { "Content-Type": TEXT_CT },
        }),
      };
    }
    committedSheets.push({ ...expected, row: row.row });
  }
  return { ok: true, sheets: committedSheets };
}

async function importWorkbook(
  c: Context<EtherCalcHonoEnv>,
  base: string,
  bytes: Uint8Array,
  format: WorkbookImportFormat,
  suppliedAuth: string,
): Promise<Response> {
  const env = c.env;
  let principal = await getSessionPrincipal(c);
  const { isPrivate, errorResponse } = await getParentAccessInfo(env, base, principal, suppliedAuth);
  if (errorResponse) return errorResponse;
  const busy = reserveConversion(bytes.byteLength);
  if (busy) return busy;

  let firstIndex = 1;
  if (isPrivate) {
    // The access check waited on the parent room, long enough perhaps for a
    // sign-out. The TOC read and every probe below confirm the session again,
    // as the writes further down already do.
    principal = await getFreshSessionPrincipal(c);
    const preferred = await preferredPrivateFirstIndex(env, base, principal);
    if (preferred instanceof Response) return preferred;
    firstIndex = preferred;
  }

  let tocSave = "";
  let subSheets: ReadonlyArray<{ readonly subroom: string; readonly save: string }> = [];
  try {
    assertWorkbookFormat(bytes, format);
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = buildMultiSheetImport(bytes, base, undefined, firstIndex);
      tocSave = res.tocSave;
      subSheets = res.subSheets;
      if (!isPrivate) break;
      const last = subSheets.at(-1)?.subroom;
      if (last && !isValidRoomName(last)) {
        return new Response("child room namespace exhausted", { status: 413, headers: { "Content-Type": TEXT_CT } });
      }
      const probe = await probePrivateChildren(c, base, subSheets);
      if (probe instanceof Response) return probe;
      if (probe === "available") break;
      if (attempt === 4) {
        return new Response("Sheet names are unavailable; retry the import", {
          status: 409,
          headers: { "Content-Type": TEXT_CT },
        });
      }
      firstIndex = freshPrivateFirstIndex();
    }
  } catch (err) {
    const mapped = mapImportBuildError(err);
    if (mapped) return mapped;
    throw err;
  }

  let firstManaged = firstIndex === 1;
  for (const { subroom, save } of subSheets) {
    await paceRoomVisit();
    // The access check, the probes and every earlier sheet each waited for
    // a room that may have been kept busy. Confirm the session again before
    // each write, so a sign-out stops the sheets that are still unsent.
    principal = await getFreshSessionPrincipal(c);
    let res = await parentedProtocolFetch(
      env,
      subroom,
      "/_do/child-snapshot",
      childUpload(base, save),
      principal,
    );
    if (res === null) return parentedChildSkewResponse();
    if (res.status === 501) return parentedChildSkewResponse();
    // Existing public workbooks may predate parent markers. Keep their
    // established write behavior while private replacements use fresh names.
    if (res.status === 409 && !isPrivate) {
      if (subroom === `${base}.1`) firstManaged = false;
      principal = await getFreshSessionPrincipal(c);
      res = await doFetch(env, subroom, "/_do/snapshot", { method: "PUT", body: save }, principal);
    }
    const denied = await authVerdict(res);
    if (denied) return denied;
    if (res.status !== 201) {
      const body = await res.text().catch(() => "import failed");
      return new Response(body || "import failed", {
        status: res.status >= 400 ? res.status : 500,
        headers: { "Content-Type": TEXT_CT },
      });
    }
  }
  principal = await getFreshSessionPrincipal(c);
  const toc = await doFetch(
    env,
    base,
    "/_do/snapshot",
    { method: "PUT", body: tocSave, headers: {
      "X-EC-Next-Child": String(firstIndex + subSheets.length),
      ...(firstManaged ? {"X-EC-First-Child": "1"} : {}),
    } },
    principal,
  );
  const tocDenied = await authVerdict(toc);
  if (tocDenied) return tocDenied;
  if (toc.status !== 201) {
    return new Response("import failed", {
      status: toc.status >= 400 ? toc.status : 500,
      headers: { "Content-Type": TEXT_CT },
    });
  }
  return new Response("OK", {
    status: 201,
    headers: { "Content-Type": TEXT_CT, "Content-Length": "2" },
  });
}

async function appendWorkbook(
  c: Context<EtherCalcHonoEnv>,
  base: string,
  bytes: Uint8Array,
  format: string,
  titleHint?: string,
  suppliedAuth = "",
): Promise<Response> {
  const principal = await getSessionPrincipal(c);
  const { isPrivate, errorResponse } = await getParentAccessInfo(c.env, base, principal, suppliedAuth);
  if (errorResponse) return errorResponse;
  const busy = reserveConversion(bytes.byteLength);
  if (busy) return busy;

  let plan;
  try {
    if (format === 'xlsx' || format === 'ods' || format === 'fods') {
      assertWorkbookFormat(bytes, format);
    }
    plan = prepareAppendImportPlan(bytes, format, titleHint);
  } catch (err) {
    const mapped = mapImportBuildError(err);
    if (mapped) return mapped;
    throw err;
  }
  if (plan.count === 0) {
    return new Response("OK", {
      status: 201,
      headers: { "Content-Type": TEXT_CT, "Content-Length": "2" },
    });
  }
  const result = await finishWithoutClient(
    c,
    reserveInitializeCommit(c, base, crypto.randomUUID(), plan.preferredTitles, (firstIndex) =>
      plan.materializeSaves(base, firstIndex, isPrivate),
    ),
  );
  if (!result.ok) return result.response;
  return new Response("OK", {
    status: 201,
    headers: { "Content-Type": TEXT_CT, "Content-Length": "2" },
  });
}

function titleHintFromRequest(request: Request): string | undefined {
  const url = new URL(request.url);
  const q = url.searchParams.get("title");
  if (q && q.trim()) return q.trim().slice(0, 256);
  return undefined;
}

export function registerMultiSheetImport(app: Hono<EtherCalcHonoEnv>): void {
  // 1. `/_/=:room/<fmt>` form — explicit segment form (workbook replace only).
  // Guarded Add Sheet / auto-seed path. The server assigns the child id and
  // initializes its immutable parent marker before the TOC row is committed.
  app.post("/_/:room/sheet", async (c, next) => {
    const room = c.req.param("room") ?? "";
    if (!room.startsWith("=")) return next();
    const base = room.slice(1);
    // Keep neither the body text nor its parse here (nor in Hono's body cache):
    // an async handler holds its locals until the last DO call has answered.
    let sheetRequest: ReturnType<typeof parseAddSheetRequest>;
    try {
      sheetRequest = parseAddSheetRequest(await c.req.raw.text());
    } catch {
      return new Response("sheet body must be valid JSON", {
        status: 400,
        headers: { "Content-Type": TEXT_CT },
      });
    }
    if (sheetRequest === null) {
      return new Response("sheet body must be {title,requestId}", {
        status: 400,
        headers: { "Content-Type": TEXT_CT },
      });
    }
    const principal = await getSessionPrincipal(c);
    const { errorResponse } = await getParentAccessInfo(c.env, base, principal, c.req.query("auth") ?? "");
    if (errorResponse) return errorResponse;
    const result = await finishWithoutClient(
      c,
      reserveInitializeCommit(c, base, sheetRequest.requestId, [sheetRequest.title], () => [""], true),
    );
    if (!result.ok) return result.response;
    const sheet = result.sheets[0];
    if (!sheet) {
      return new Response("sheet creation failed", {
        status: 500,
        headers: { "Content-Type": TEXT_CT },
      });
    }
    return Response.json({ sheet }, { status: 201 });
  });
  app.put("/_/:room/:fmt", async (c, next) => {
    const room = c.req.param("room") ?? "";
    const fmt = (c.req.param("fmt") ?? "").toLowerCase();
    if (!room.startsWith("=") || !(WORKBOOK_IMPORT_FORMATS as readonly string[]).includes(fmt)) {
      return next();
    }
    const base = room.slice(1);
    const bytes = new Uint8Array(await c.req.raw.arrayBuffer());
    return finishWithoutClient(
      c,
      importWorkbook(c, base, bytes, fmt as WorkbookImportFormat, c.req.query("auth") ?? ""),
    );
  });

  // 2. `/=:room.<fmt>` form — suffix form (workbook replace only).
  app.put("/:room", async (c, next) => {
    const room = c.req.param("room") ?? "";
    if (!room.startsWith("=")) {
      return next();
    }
    const fmt = WORKBOOK_IMPORT_FORMATS.find((f) => room.toLowerCase().endsWith(`.${f}`));
    if (!fmt) {
      return next();
    }
    const base = room.slice(1, room.length - fmt.length - 1);
    const bytes = new Uint8Array(await c.req.raw.arrayBuffer());
    return finishWithoutClient(c, importWorkbook(c, base, bytes, fmt, c.req.query("auth") ?? ""));
  });

  // 3. `POST /_/:room/:fmt` append form — workbook + text formats.
  app.post("/_/:room/:fmt", async (c, next) => {
    const room = c.req.param("room") ?? "";
    const fmt = (c.req.param("fmt") ?? "").toLowerCase();
    if (!room.startsWith("=") || !(APPEND_IMPORT_FORMATS as readonly string[]).includes(fmt)) {
      return next();
    }
    const base = room.slice(1);
    const bytes = new Uint8Array(await c.req.raw.arrayBuffer());
    return appendWorkbook(
      c,
      base,
      bytes,
      fmt,
      titleHintFromRequest(c.req.raw),
      c.req.query("auth") ?? "",
    );
  });

  // 4. `POST /=:room.<fmt>` append form — workbook + text formats.
  app.post("/:room", async (c, next) => {
    const room = c.req.param("room") ?? "";
    if (!room.startsWith("=")) {
      return next();
    }
    const fmt = APPEND_IMPORT_FORMATS.find((f) => room.toLowerCase().endsWith(`.${f}`));
    if (!fmt) {
      return next();
    }
    const base = room.slice(1, room.length - fmt.length - 1);
    const bytes = new Uint8Array(await c.req.raw.arrayBuffer());
    return appendWorkbook(
      c,
      base,
      bytes,
      fmt,
      titleHintFromRequest(c.req.raw),
      c.req.query("auth") ?? "",
    );
  });
}
