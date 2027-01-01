import { describe, expect, it, vi } from 'vite-plus/test';

import { main } from '../src/run.ts';
import type { MainDeps } from '../src/run.ts';
import type { LaunchPlan } from '../src/map.ts';
import * as parseMod from '../src/parse.ts';

function makeDeps(launchImpl?: MainDeps['launch']): {
  deps: MainDeps;
  stdout: string[];
  stderr: string[];
  launches: LaunchPlan[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const launches: LaunchPlan[] = [];
  const deps: MainDeps = {
    stdout: (s) => {
      stdout.push(s);
    },
    stderr: (s) => {
      stderr.push(s);
    },
    launch:
      launchImpl ??
      ((plan) => {
        launches.push(plan);
        return 0;
      }),
  };
  return { deps, stdout, stderr, launches };
}

describe('main — happy paths', () => {
  it('launches standalone workerd with the documented default bind when argv is empty', async () => {
    const { deps, stderr, launches } = makeDeps();
    const code = await main([], deps);
    expect(code).toBe(0);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toEqual({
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
    expect(stderr.join('')).toContain('no ETHERCALC_KEY');
  });

  it('forwards --port/--host and honours ETHERCALC_HOST/ETHERCALC_PORT from deps.env', async () => {
    const { deps, stderr, launches } = makeDeps();
    deps.env = { ETHERCALC_HOST: '127.0.0.1', ETHERCALC_PORT: '9000' };
    expect(await main([], deps)).toBe(0);
    expect(launches[0]?.socketAddr).toBe('http=127.0.0.1:9000');
    expect(stderr).toEqual([]);

    expect(await main(['--port', '8080', '--host', '::1'], deps)).toBe(0);
    expect(launches[1]?.socketAddr).toBe('http=[::1]:8080');
  });

  it('passes --key and inherited ETHERCALC_KEY into launch env without warning', async () => {
    const { deps, stderr, launches } = makeDeps();
    await main(['--key', 'secret'], deps);
    expect(launches[0]?.env['ETHERCALC_KEY']).toBe('secret');
    expect(stderr.join('')).not.toContain('no ETHERCALC_KEY');
  });

  it('propagates synchronous and async launcher exit codes', async () => {
    const syncDeps = makeDeps(() => 17);
    expect(await main([], syncDeps.deps)).toBe(17);

    const asyncDeps = makeDeps(async () => 42);
    expect(await main([], asyncDeps.deps)).toBe(42);
  });
});

describe('main — --help', () => {
  it('prints help and returns 0 without launching workerd', async () => {
    const launchSpy = vi.fn(() => 0);
    const { deps, stdout } = makeDeps(launchSpy);
    const code = await main(['--help'], deps);
    expect(code).toBe(0);
    expect(stdout.join('')).toContain('ethercalc');
    expect(stdout.join('')).toContain('--port');
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it('-h short form also works', async () => {
    const launchSpy = vi.fn(() => 0);
    const { deps, stdout } = makeDeps(launchSpy);
    expect(await main(['-h'], deps)).toBe(0);
    expect(stdout.join('')).toContain('ethercalc');
    expect(launchSpy).not.toHaveBeenCalled();
  });
});

describe('main — parse and env validation errors', () => {
  it('returns 2 and writes to stderr for an unknown flag', async () => {
    const launchSpy = vi.fn(() => 0);
    const { deps, stderr } = makeDeps(launchSpy);
    const code = await main(['--nope'], deps);
    expect(code).toBe(2);
    expect(stderr.join('')).toContain('Unknown flag');
    expect(stderr.join('')).toContain('--help');
    expect(launchSpy).not.toHaveBeenCalled();
  });

  it('returns 2 for malformed --port or malformed ETHERCALC_HOST / ETHERCALC_PORT', async () => {
    const { deps, stderr } = makeDeps();
    expect(await main(['--port', 'abc'], deps)).toBe(2);
    expect(stderr.join('')).toContain('non-negative integer');

    const badEnv = makeDeps();
    badEnv.deps.env = { ETHERCALC_HOST: '127.0.0.1:8000' };
    expect(await main([], badEnv.deps)).toBe(2);
    expect(badEnv.stderr.join('')).toContain('ETHERCALC_HOST');
    expect(badEnv.launches).toHaveLength(0);
  });

  it('returns 2 for missing required value', async () => {
    const { deps, stderr } = makeDeps();
    expect(await main(['--key'], deps)).toBe(2);
    expect(stderr.join('')).toContain('requires a value');
  });
});

describe('main — non-CliError propagates', () => {
  it('re-raises unexpected errors from parseFlags so bugs are not swallowed', async () => {
    const spy = vi.spyOn(parseMod, 'parseFlags').mockImplementation(() => {
      throw new Error('unexpected boom');
    });
    const { deps } = makeDeps();
    await expect(main([], deps)).rejects.toThrow('unexpected boom');
    spy.mockRestore();
  });
});

describe('main — TLS warnings', () => {
  it('prints the TLS deferral warning on stderr and still launches', async () => {
    const { deps, stderr, launches } = makeDeps();
    const code = await main(['--keyfile', 'k.pem', '--certfile', 'c.pem'], deps);
    expect(code).toBe(0);
    expect(stderr.some((s) => s.includes('--keyfile/--certfile'))).toBe(true);
    expect(stderr.join('')).toContain('reverse proxy');
    expect(launches).toHaveLength(1);
  });
});
