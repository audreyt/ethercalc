/**
 * Optional per-IP rate limit on room-creation endpoints (SH-3). Gated by
 * `ETHERCALC_ROOM_CREATE_LIMIT` (default off). Complements the general
 * `ETHERCALC_RATELIMIT` bucket — creation paths get a stricter default.
 */

import { isTemplateFormPath } from './clone-navigation.ts';
import { tryDecodeURIComponent } from 'hono/utils/url';

import {
  createRateLimitStore,
  type RateLimitConfig,
  type RateLimitStore,
} from './rate-limit.ts';

export interface RoomCreateLimitEnv {
  readonly ETHERCALC_ROOM_CREATE_LIMIT?: string | null;
}

/** Six new rooms per minute per source (burst 6). */
const DEFAULT_CAPACITY = 6;
const DEFAULT_REFILL_PER_SEC = 6 / 60;

// Equivalent-by-construction with the numeric fallback in
// `parseRoomCreateLimitConfig` — see the note on `rateLimitDisabled`.
// Stryker disable all
function limitDisabled(raw: string): boolean {
  switch (raw.trim().toLowerCase()) {
    case '':
    case '0':
    case 'false':
    case 'no':
    case 'off':
      return true;
    default:
      return false;
  }
}
// Stryker restore all

/**
 * Parse `ETHERCALC_ROOM_CREATE_LIMIT` — same forms as `ETHERCALC_RATELIMIT`
 * but bare `1`/`true`/`on` defaults to 6 creations per 60 seconds.
 */
export function parseRoomCreateLimitConfig(
  raw: string | null | undefined,
): RateLimitConfig | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (limitDisabled(trimmed)) return null;

  switch (trimmed.toLowerCase()) {
    case '1':
    case 'true':
    case 'yes':
    case 'on':
      return {
        capacity: DEFAULT_CAPACITY,
        refillPerSec: DEFAULT_REFILL_PER_SEC,
      };
  }

  const colon = trimmed.indexOf(':');
  if (colon >= 0) {
    const windowSec = Number(trimmed.slice(0, colon).trim());
    const maxRequests = Number(trimmed.slice(colon + 1).trim());
    if (
      !Number.isFinite(windowSec) ||
      !Number.isFinite(maxRequests) ||
      windowSec <= 0 ||
      maxRequests <= 0
    ) {
      return null;
    }
    return {
      capacity: maxRequests,
      refillPerSec: maxRequests / windowSec,
    };
  }

  const rps = Number(trimmed);
  if (!Number.isFinite(rps) || rps <= 0) return null;
  return {
    capacity: Math.max(rps * 3, rps),
    refillPerSec: rps,
  };
}

export function roomCreateLimitFromEnv(
  env: RoomCreateLimitEnv,
): RateLimitConfig | null {
  return parseRoomCreateLimitConfig(env.ETHERCALC_ROOM_CREATE_LIMIT);
}

/** Routes that mint or seed a new room DO. */
export function isRoomCreationRoute(method: string, pathname: string): boolean {
  if (method === 'POST' && (pathname === '/_' || pathname === '/_/private')) {
    return true;
  }
  // Hono answers HEAD by running the matching GET handler, so HEAD creates
  // rooms on the GET routes below exactly like GET does.
  const isGet = method === 'GET' || method === 'HEAD';
  if (isGet && (pathname === '/_new' || pathname === '/=_new')) {
    return true;
  }
  if (isGet && /^\/_from\/[^/]+$/.test(pathname)) return true;
  if (method === 'POST' && /^\/_from\/[^/]+\/private$/.test(pathname)) {
    return true;
  }
  if (isGet && isTemplateFormPath(pathname)) return true;
  // `routes/multi-import.ts` picks the workbook routes out of `c.req.param()`,
  // where every segment has been percent-decoded one time more than in
  // `c.req.path`, and it compares the format without regard to case. Match on
  // that same view. A decoded `/` is re-escaped so it cannot split a segment.
  const workbookPath = pathname
    .split('/')
    .map((segment) => tryDecodeURIComponent(segment).replaceAll('/', '%2F'))
    .join('/')
    .toLowerCase();
  if (
    method === 'PUT' &&
    (/^\/=[^/]+\.(?:xlsx|ods|fods)$/.test(workbookPath) ||
      /^\/_\/=[^/]+\/(?:xlsx|ods|fods)$/.test(workbookPath))
  ) {
    return true;
  }
  // Appending to a workbook creates one child room for each imported sheet.
  if (
    method === 'POST' &&
    (/^\/=[^/]+\.(?:xlsx|ods|fods|csv|tsv|txt|socialcalc)$/.test(workbookPath) ||
      /^\/_\/=[^/]+\/(?:xlsx|ods|fods|csv|tsv|txt|socialcalc)$/.test(workbookPath))
  ) {
    return true;
  }
  if (method === 'PUT' && pathname.startsWith('/_/')) {
    const rest = pathname.slice(3);
    return rest.length > 0 && !rest.includes('/');
  }
  return false;
}

export { createRateLimitStore, type RateLimitStore };