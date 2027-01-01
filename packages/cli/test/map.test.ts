import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import cliPolicy from '../b2r/kernel.mjs';

import { buildLaunchPlan, formatSocketAddr, standaloneRoomLimit } from '../src/map.ts';
import { CliError } from '../src/parse.ts';

describe('formatSocketAddr', () => {
  it('formats IPv4/hostnames directly and brackets IPv6 addresses', () => {
    expect(formatSocketAddr('0.0.0.0', 8000)).toBe('http=0.0.0.0:8000');
    expect(formatSocketAddr('127.0.0.1', 0)).toBe('http=127.0.0.1:0');
    expect(formatSocketAddr('localhost', 8080)).toBe('http=localhost:8080');
    expect(formatSocketAddr('::1', 8000)).toBe('http=[::1]:8000');
    expect(formatSocketAddr('::', 8000)).toBe('http=[::]:8000');
  });
});

describe('buildLaunchPlan — empty', () => {
  it('produces the documented default bind on 0.0.0.0:8000 with room index closed', () => {
    expect(buildLaunchPlan({})).toEqual({
      host: '0.0.0.0',
      port: 8000,
      socketAddr: 'http=0.0.0.0:8000',
      env: {
        ETHERCALC_PORT: '8000',
        ETHERCALC_HOST: '0.0.0.0',
        ETHERCALC_DISABLE_ROOM_INDEX: '1',
      },
      warnings: [
        'warning: no ETHERCALC_KEY set; anonymous read/write/delete is open. Restrict ingress or set --key/ETHERCALC_KEY.',
      ],
    });
  });
});

describe('buildLaunchPlan — per-flag and env precedence (ANT-2026-3ZZ63ODR)', () => {
  it('--port sets port, socketAddr, and env ETHERCALC_PORT', () => {
    const plan = buildLaunchPlan({ port: 8080 });
    expect(plan.port).toBe(8080);
    expect(plan.socketAddr).toBe('http=0.0.0.0:8080');
    expect(plan.env['ETHERCALC_PORT']).toBe('8080');
    expect(plan.warnings).toHaveLength(1);
  });

  it('--host sets host, socketAddr, and env ETHERCALC_HOST', () => {
    const plan = buildLaunchPlan({ host: '127.0.0.1' });
    expect(plan.host).toBe('127.0.0.1');
    expect(plan.socketAddr).toBe('http=127.0.0.1:8000');
    expect(plan.env['ETHERCALC_HOST']).toBe('127.0.0.1');
    expect(plan.warnings).toEqual([]);
  });

  it('canonicalizes bracketed IPv6 and suppresses keyless warnings only for real loopback hosts', () => {
    expect(buildLaunchPlan({ host: 'localhost' }).warnings).toEqual([]);
    expect(buildLaunchPlan({ host: '::1' }).warnings).toEqual([]);
    expect(buildLaunchPlan({ host: '127.0.0.2' }).warnings).toEqual([]);
    const bracketed = buildLaunchPlan({ host: '[::1]' });
    expect(bracketed.host).toBe('::1');
    expect(bracketed.socketAddr).toBe('http=[::1]:8000');
    expect(bracketed.warnings).toEqual([]);
    // Non-loopback hostnames starting with 127. must still emit the keyless warning.
    expect(buildLaunchPlan({ host: '127.example.com' }).warnings).toHaveLength(1);
  });

  it('honours inherited ETHERCALC_HOST and ETHERCALC_PORT when flags are absent', () => {
    const plan = buildLaunchPlan(
      {},
      { ETHERCALC_PORT: '9000', ETHERCALC_HOST: '127.0.0.1' },
    );
    expect(plan.host).toBe('127.0.0.1');
    expect(plan.port).toBe(9000);
    expect(plan.socketAddr).toBe('http=127.0.0.1:9000');
    expect(plan.env).toEqual({
      ETHERCALC_PORT: '9000',
      ETHERCALC_HOST: '127.0.0.1',
      ETHERCALC_DISABLE_ROOM_INDEX: '1',
    });
    expect(plan.warnings).toEqual([]);
  });

  it('lets explicit --port (including 0) and --host override inherited env vars', () => {
    const plan = buildLaunchPlan(
      { port: 0, host: '::1' },
      { ETHERCALC_PORT: '9000', ETHERCALC_HOST: '0.0.0.0' },
    );
    expect(plan.host).toBe('::1');
    expect(plan.port).toBe(0);
    expect(plan.socketAddr).toBe('http=[::1]:0');
    expect(plan.warnings).toEqual([]);
  });

  it('treats empty inherited ETHERCALC_PORT / ETHERCALC_HOST / ETHERCALC_DATA_DIR as unset', () => {
    const plan = buildLaunchPlan(
      {},
      { ETHERCALC_PORT: '', ETHERCALC_HOST: '', ETHERCALC_DATA_DIR: '' },
    );
    expect(plan.host).toBe('0.0.0.0');
    expect(plan.port).toBe(8000);
    expect(plan.persistTo).toBeUndefined();
  });

  it('rejects malformed or out-of-range ports and hosts instead of widening the bind', () => {
    expect(() => buildLaunchPlan({ port: 65536 })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_PORT: 'abc' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_PORT: 'tcp://127.0.0.1:8000' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_PORT: '70000' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_PORT: '99999999999999999999' })).toThrow(CliError);
    expect(() => buildLaunchPlan({ host: '' })).toThrow(CliError);
    expect(() => buildLaunchPlan({ host: '127.0.0.1:8000' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: '127.0.0.1:8000' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: '[::1]:8000' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: '[127.0.0.1]' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: '[::1' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: 'http://127.0.0.1' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: 'bad host' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: 'http=127.0.0.1' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: '127.0.0.1[x]y' })).toThrow(CliError);
    expect(() => buildLaunchPlan({}, { ETHERCALC_HOST: '127.0.0.1]y' })).toThrow(CliError);
    expect(() => buildLaunchPlan({ persistTo: '' })).toThrow(CliError);
  });

  it('--persist-to overrides ETHERCALC_DATA_DIR and both set persistTo', () => {
    expect(buildLaunchPlan({ persistTo: '/data' }).persistTo).toBe('/data');
    expect(buildLaunchPlan({}, { ETHERCALC_DATA_DIR: '/env-data' }).persistTo).toBe('/env-data');
    expect(
      buildLaunchPlan({ persistTo: '/flag-data' }, { ETHERCALC_DATA_DIR: '/env-data' }).persistTo,
    ).toBe('/flag-data');
  });

  it('--key and inherited ETHERCALC_KEY populate env and silence keyless warnings', () => {
    const byFlag = buildLaunchPlan({ key: 'hunter2' });
    expect(byFlag.env['ETHERCALC_KEY']).toBe('hunter2');
    expect(byFlag.warnings).toEqual([]);

    const byEnv = buildLaunchPlan({}, { ETHERCALC_KEY: 'from-env' });
    expect(byEnv.env['ETHERCALC_KEY']).toBe('from-env');
    expect(byEnv.warnings).toEqual([]);

    const empty = buildLaunchPlan({ key: '' });
    expect(empty.env['ETHERCALC_KEY']).toBeUndefined();
    expect(empty.warnings).toHaveLength(1);

    const cleared = buildLaunchPlan({ key: '' }, { ETHERCALC_KEY: 'from-env' });
    expect(cleared.env['ETHERCALC_KEY']).toBe('');
    expect(cleared.warnings).toHaveLength(1);
  });

  it('honours --cors, ETHERCALC_CORS, and ETHERCALC_DISABLE_ROOM_INDEX', () => {
    const withCorsFlag = buildLaunchPlan({ cors: true });
    expect(withCorsFlag.env['ETHERCALC_CORS']).toBe('1');
    expect(withCorsFlag.env['ETHERCALC_DISABLE_ROOM_INDEX']).toBeUndefined();

    const withCorsFalse = buildLaunchPlan({ cors: false });
    expect(withCorsFalse.env['ETHERCALC_CORS']).toBeUndefined();
    expect(withCorsFalse.env['ETHERCALC_DISABLE_ROOM_INDEX']).toBe('1');

    const withDisableZero = buildLaunchPlan({}, { ETHERCALC_DISABLE_ROOM_INDEX: '0' });
    expect(withDisableZero.env['ETHERCALC_DISABLE_ROOM_INDEX']).toBeUndefined();

    const withInheritedCors = buildLaunchPlan({}, { ETHERCALC_CORS: '0' });
    expect(withInheritedCors.env['ETHERCALC_DISABLE_ROOM_INDEX']).toBeUndefined();
  });

  it('maps --basepath / inherited ETHERCALC_BASEPATH and --expire', () => {
    const fromFlag = buildLaunchPlan({ basepath: '/sheets', expire: 3600 });
    expect(fromFlag.env['BASEPATH']).toBe('/sheets');
    expect(fromFlag.env['ETHERCALC_BASEPATH']).toBe('/sheets');
    expect(fromFlag.env['ETHERCALC_EXPIRE']).toBe('3600');

    const fromEnv = buildLaunchPlan({}, { ETHERCALC_BASEPATH: '/env-sheets' });
    expect(fromEnv.env['BASEPATH']).toBe('/env-sheets');
    expect(fromEnv.env['ETHERCALC_BASEPATH']).toBe('/env-sheets');
  });

  it('emits a single TLS warning for --keyfile / --certfile', () => {
    const kf = buildLaunchPlan({ keyfile: 'k.pem', host: '127.0.0.1' });
    expect(kf.warnings).toHaveLength(1);
    expect(kf.warnings[0]).toContain('--keyfile/--certfile');

    const cf = buildLaunchPlan({ certfile: 'c.pem', host: '127.0.0.1' });
    expect(cf.warnings).toHaveLength(1);
    expect(cf.warnings[0]).toContain('reverse proxy');
  });
});

describe('buildLaunchPlan — delegates policy decisions to proved Bend kernel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('changes its answer when the underlying Bend policy kernel changes', () => {
    // Prove the TS shell has no hidden second policy copy: mutating the Bend
    // kernel return value changes buildLaunchPlan() directly.
    vi.spyOn(cliPolicy, 'bindSource').mockReturnValue(0);
    const plan = buildLaunchPlan({ host: '127.0.0.1', port: 9999 });
    expect(plan.host).toBe('0.0.0.0');
    expect(plan.port).toBe(8000);

    vi.restoreAllMocks();
    vi.spyOn(cliPolicy, 'shouldWarnKeyless').mockReturnValue(0);
    expect(buildLaunchPlan({}).warnings).toEqual([]);

    vi.restoreAllMocks();
    vi.spyOn(cliPolicy, 'roomIndexDefault').mockReturnValue(0);
    expect(buildLaunchPlan({}).env['ETHERCALC_DISABLE_ROOM_INDEX']).toBeUndefined();
  });
});

it('bounds the standalone default by the soft limit, host memory and an upper ceiling', () => {
  const gib = 1024 ** 3;
  expect(standaloneRoomLimit('1024\n', 8*gib)).toBe('282');
  expect(standaloneRoomLimit('unlimited', 8*gib)).toBe('512');
  expect(standaloneRoomLimit('unlimited', 64*gib)).toBe('1024');
  expect(standaloneRoomLimit(null, 8*gib)).toBe('282');
  expect(standaloneRoomLimit('0', 8*gib)).toBe('282');
  expect(standaloneRoomLimit('1', 8*gib)).toBe('1');
});
