import { describe, expect, it } from 'vite-plus/test';

import { HELP_TEXT } from '../src/help.ts';

describe('HELP_TEXT', () => {
  it('documents every legacy flag by name', () => {
    const requiredFlags = [
      '--key',
      '--cors',
      '--port',
      '--host',
      '--expire',
      '--basepath',
      '--persist-to',
      '--keyfile',
      '--certfile',
      '--help',
    ];
    for (const flag of requiredFlags) {
      expect(HELP_TEXT).toContain(flag);
    }
  });

  it('flags the TLS flags as deferred', () => {
    expect(HELP_TEXT).toContain('DEFERRED');
  });

  it('mentions the env-var translations so users can skip the CLI flags', () => {
    expect(HELP_TEXT).toContain('ETHERCALC_PORT');
    expect(HELP_TEXT).toContain('ETHERCALC_HOST');
    expect(HELP_TEXT).toContain('ETHERCALC_KEY');
    expect(HELP_TEXT).toContain('ETHERCALC_CORS');
    expect(HELP_TEXT).toContain('ETHERCALC_BASEPATH');
    expect(HELP_TEXT).toContain('ETHERCALC_EXPIRE');
    expect(HELP_TEXT).toContain('ETHERCALC_DATA_DIR');
  });

  it('describes standalone workerd rather than wrangler dev', () => {
    expect(HELP_TEXT).toContain('workerd');
    expect(HELP_TEXT).not.toContain('wrangler dev');
  });

  it('starts with the "ethercalc" program banner', () => {
    expect(HELP_TEXT.split('\n')[0]).toMatch(/^ethercalc/);
  });
});
