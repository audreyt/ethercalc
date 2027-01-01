/**
 * Maps parsed legacy flags + inherited environment variables into a standalone
 * `workerd` launch plan.
 *
 * Precedence, TCP port bounds, keyless-public warnings, and default room-index
 * gating are decided by the proved Bend kernel (`../b2r/kernel.bend` ->
 * `../b2r/kernel.mjs`). This TypeScript shell only validates host/port string
 * syntax and formats the resulting `workerd` socket address and env map.
 */
import cliPolicy from '../b2r/kernel.mjs';
import { CliError } from './parse.ts';
import type { ParsedFlags } from './parse.ts';

const DEFAULT_PORT = 8000;
const DEFAULT_HOST = '0.0.0.0';

export interface InheritedEnv {
  readonly ETHERCALC_PORT?: string;
  readonly ETHERCALC_HOST?: string;
  readonly ETHERCALC_KEY?: string;
  readonly ETHERCALC_BASEPATH?: string;
  readonly ETHERCALC_DATA_DIR?: string;
  readonly ETHERCALC_DISABLE_ROOM_INDEX?: string;
  readonly ETHERCALC_CORS?: string;
}

/**
 * Result of mapping `ParsedFlags` + `InheritedEnv` to a standalone `workerd`
 * launch plan. `bin/ethercalc` merges `env` onto the parent environment and
 * starts native `workerd serve` directly — never `wrangler dev` / Miniflare.
 */
export interface LaunchPlan {
  /** Effective listening host (IPv6 stored unbracketed, e.g. `::1`). */
  host: string;
  /** Effective listening TCP port (`0..65535`; `0` = OS-assigned). */
  port: number;
  /** Formatted `workerd --socket-addr` value, e.g. `http=127.0.0.1:8000` or `http=[::1]:8000`. */
  socketAddr: string;
  /** Persistent Durable Object directory when `--persist-to` or `ETHERCALC_DATA_DIR` is set. */
  persistTo?: string;
  /** Additional environment variables to merge into the `workerd` process environment. */
  env: Record<string, string>;
  /** Non-fatal notices printed to stderr before launch. */
  warnings: string[];
}

/**
 * Format a validated host + port as a `workerd --socket-addr` argument.
 * Bare IPv6 addresses are bracketed so `workerd` parses host and port cleanly.
 */
export function formatSocketAddr(host: string, port: number): string {
  return host.includes(':') ? `http=[${host}]:${port}` : `http=${host}:${port}`;
}

function isBareIpv6(value: string): boolean {
  const firstColon = value.indexOf(':');
  return (
    firstColon >= 0 &&
    value.indexOf(':', firstColon + 1) >= 0 &&
    /^[0-9a-fA-F:.]+$/.test(value)
  );
}

/**
 * Validate a bind host and canonicalize bracketed IPv6 (`[::1]` -> `::1`).
 * Rejects empty values, whitespace/control chars, URLs, and host:port pairs
 * such as `127.0.0.1:8000` so malformed env vars fail closed instead of
 * widening to a wider bind.
 */
function normalizeHost(raw: string, sourceName: string): string {
  if (raw.length === 0 || /[\s/=\u0000-\u001f\u007f]/.test(raw)) {
    throw new CliError(`${sourceName} must be a valid host address, got "${raw}"`);
  }
  if (raw.startsWith('[') || raw.endsWith(']')) {
    if (raw.startsWith('[') && raw.endsWith(']')) {
      const inner = raw.slice(1, -1);
      if (isBareIpv6(inner)) return inner;
    }
    throw new CliError(`${sourceName} must be a valid host address, got "${raw}"`);
  }
  if (raw.includes('[') || raw.includes(']')) {
    throw new CliError(`${sourceName} must be a valid host address, got "${raw}"`);
  }
  if (raw.includes(':')) {
    if (!isBareIpv6(raw)) {
      throw new CliError(
        `${sourceName} must not include a port or invalid IPv6 syntax, got "${raw}"`,
      );
    }
    return raw;
  }
  return raw;
}

/**
 * Build a standalone `workerd` launch plan from parsed flags and inherited env.
 * Pure — no IO.
 *
 * Precedence for `--port` / `--host` / `--persist-to` / `--key` / `--basepath`:
 *   explicit CLI flag > non-empty inherited `ETHERCALC_*` env var > default.
 */
export function buildLaunchPlan(
  flags: ParsedFlags,
  inheritedEnv: InheritedEnv = {},
): LaunchPlan {
  const env: Record<string, string> = {};
  const warnings: string[] = [];

  const portSource = cliPolicy.bindSource(
    flags.port !== undefined ? 1 : 0,
    inheritedEnv.ETHERCALC_PORT ? 1 : 0,
  );
  let port: number;
  if (portSource === 2) {
    port = flags.port as number;
  } else if (portSource === 1) {
    const rawPort = inheritedEnv.ETHERCALC_PORT as string;
    if (!/^\d+$/.test(rawPort)) {
      throw new CliError(`ETHERCALC_PORT expects a non-negative integer, got "${rawPort}"`);
    }
    port = Number(rawPort);
  } else {
    port = DEFAULT_PORT;
  }
  if (!Number.isSafeInteger(port) || cliPolicy.portValid(port) !== 1) {
    throw new CliError(`port must be between 0 and 65535, got ${port}`);
  }

  const hostSource = cliPolicy.bindSource(
    flags.host !== undefined ? 1 : 0,
    inheritedEnv.ETHERCALC_HOST ? 1 : 0,
  );
  const rawHost =
    hostSource === 2
      ? (flags.host as string)
      : hostSource === 1
        ? (inheritedEnv.ETHERCALC_HOST as string)
        : DEFAULT_HOST;
  const host = normalizeHost(rawHost, hostSource === 2 ? '--host' : 'ETHERCALC_HOST');

  const socketAddr = formatSocketAddr(host, port);
  env['ETHERCALC_PORT'] = String(port);
  env['ETHERCALC_HOST'] = host;

  const persistSource = cliPolicy.bindSource(
    flags.persistTo !== undefined ? 1 : 0,
    inheritedEnv.ETHERCALC_DATA_DIR ? 1 : 0,
  );
  let persistTo: string | undefined;
  if (persistSource === 2) {
    if (flags.persistTo === '') {
      throw new CliError('--persist-to must not be empty');
    }
    persistTo = flags.persistTo;
  } else if (persistSource === 1) {
    persistTo = inheritedEnv.ETHERCALC_DATA_DIR;
  }

  const key = flags.key ?? inheritedEnv.ETHERCALC_KEY;
  const hasKey = key !== undefined && key !== '';
  if (hasKey) {
    env['ETHERCALC_KEY'] = key;
  } else if (flags.key === '' && inheritedEnv.ETHERCALC_KEY) {
    // Explicit empty --key overrides an inherited secret so workerd sees no key.
    env['ETHERCALC_KEY'] = '';
  }
  if (flags.cors === true) {
    env['ETHERCALC_CORS'] = '1';
  }
  // Match Docker/workerd-entrypoint.sh and wrangler.toml: hide cross-room
  // discovery endpoints by default unless the operator explicitly configured
  // ETHERCALC_DISABLE_ROOM_INDEX or ETHERCALC_CORS / --cors.
  const hasDisableEnv =
    inheritedEnv.ETHERCALC_DISABLE_ROOM_INDEX !== undefined &&
    inheritedEnv.ETHERCALC_DISABLE_ROOM_INDEX !== '';
  const hasCors =
    flags.cors === true ||
    (inheritedEnv.ETHERCALC_CORS !== undefined && inheritedEnv.ETHERCALC_CORS !== '');
  if (cliPolicy.roomIndexDefault(hasDisableEnv ? 1 : 0, hasCors ? 1 : 0) === 1) {
    env['ETHERCALC_DISABLE_ROOM_INDEX'] = '1';
  }

  const basepath = flags.basepath ?? inheritedEnv.ETHERCALC_BASEPATH;
  if (basepath !== undefined && basepath !== '') {
    env['BASEPATH'] = basepath;
    env['ETHERCALC_BASEPATH'] = basepath;
  }
  if (flags.expire !== undefined) {
    env['ETHERCALC_EXPIRE'] = String(flags.expire);
  }

  if (flags.keyfile !== undefined || flags.certfile !== undefined) {
    warnings.push(
      'warning: --keyfile/--certfile are not supported directly; ' +
        'terminate TLS at a reverse proxy. See AGENTS.md §8 Phase 11 FINDINGS.',
    );
  }

  if (cliPolicy.shouldWarnKeyless(hasKey ? 1 : 0, isLoopbackHost(host) ? 1 : 0) === 1) {
    warnings.push(
      'warning: no ETHERCALC_KEY set; anonymous read/write/delete is open. ' +
        'Restrict ingress or set --key/ETHERCALC_KEY.',
    );
  }

  return persistTo === undefined
    ? { host, port, socketAddr, env, warnings }
    : { host, port, socketAddr, persistTo, env, warnings };
}

const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || IPV4_LOOPBACK_RE.test(host);
}

/** Default for native workerd when the operator did not set a room limit. */
export function standaloneRoomLimit(softLimit: string | null, memoryBytes: number): string {
  const raw = softLimit?.trim();
  const files = raw === 'unlimited' ? 1048576 : Number(raw);
  const slots = Number.isSafeInteger(files) && files > 0 ? Math.floor(files * 8 / 29) : 282;
  const memorySlots = Math.floor(memoryBytes / (16 * 1024 * 1024));
  return String(Math.max(1, Math.min(1024, slots, memorySlots)));
}
