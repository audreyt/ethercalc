/**
 * Help text for `bin/ethercalc`.
 *
 * Kept separate from `parse.ts` so a test can snapshot it without importing
 * argv-parsing side effects. Format mirrors the legacy README "Runtime
 * Flags" section (see README.md) so long-time users recognize the layout.
 */
export const HELP_TEXT: string = [
  'ethercalc — multi-user spreadsheet server (standalone workerd)',
  '',
  'USAGE',
  '  ethercalc [OPTIONS]',
  '',
  'OPTIONS',
  '  --key <secret>       HMAC secret for read-write auth (§6.4).',
  '                       Sets ETHERCALC_KEY for the Worker.',
  '  --cors               Legacy compatibility flag: hide room-index routes.',
  '                       Sets ETHERCALC_CORS=1; CORS headers stay permissive.',
  '  --port <n>           Listening port (default: ETHERCALC_PORT or 8000).',
  '  --host <addr>        Listening address (default: ETHERCALC_HOST or 0.0.0.0).',
  '  --expire <sec>       Seconds of inactivity before a room is pruned.',
  '                       Sets ETHERCALC_EXPIRE=<sec>.',
  '  --basepath <prefix>  URL prefix when running behind a reverse proxy.',
  '                       Sets BASEPATH=<prefix> and ETHERCALC_BASEPATH=<prefix>.',
  '  --keyfile <path>     TLS private key (DEFERRED — terminate TLS at a',
  '                       reverse proxy such as nginx/caddy/traefik).',
  '  --certfile <path>    TLS certificate (DEFERRED — see --keyfile).',
  '  --persist-to <dir>   Persist Durable Object SQLite state under <dir>.',
  '                       Default: ETHERCALC_DATA_DIR or ./.ethercalc-data.',
  '  -h, --help           Print this help and exit.',
  '',
  'See AGENTS.md §8 Phase 11 and §13 Q6 for the design rationale.',
].join('\n');
