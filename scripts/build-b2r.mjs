import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkSheet } from './check-sheet.mjs';

const mode = process.argv[2];
assert.ok(mode === '--write' || mode === '--check');
const root = resolve(import.meta.dirname, '../packages/worker/b2r');
const scratch = mkdtempSync(join(tmpdir(), 'ethercalc-core-'));
const generated = join(scratch, 'out/wasm');
const rustc = process.env.RUSTC || execFileSync(
  'rustup', ['which', '--toolchain', '1.94.0', 'rustc'], { encoding: 'utf8' },
).trim();
const run = (bin, args) => execFileSync(bin, args, {
  cwd: scratch, env: { ...process.env, RUSTC: rustc }, stdio: 'inherit',
});

try {
  const kernel = join(root, 'kernel.bend');
  run('bend', [kernel, '--verdict']);
  run('b2r', ['--structural', '--wasm', '--kernel', kernel, '--out', 'out']);
  copyFileSync(join(root, 'exports.rs'), join(generated, 'exports.rs'));
  run(rustc, [
    '--edition=2021', '--crate-type=cdylib', '--target=wasm32-unknown-unknown',
    '-Copt-level=s', '-Coverflow-checks=yes', '-Cstrip=symbols', '-Cpanic=abort',
    '--remap-path-prefix', `${scratch}=.`, 'out/wasm/exports.rs', '-o', 'sheet.wasm',
  ]);

  const built = join(scratch, 'sheet.wasm');
  const target = join(root, 'sheet.wasm');
  const bytes = readFileSync(built);
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const { default: reference } = await import(pathToFileURL(join(generated, 'index.js')));
  const { exports: core } = new WebAssembly.Instance(module);
  checkSheet(core, reference);
  if (mode === '--write') copyFileSync(built, target);
  else assert.ok(readFileSync(target).equals(bytes), 'stale sheet.wasm: run vp run b2r:build');
  console.log(`${bytes.length} bytes; ${mode} OK`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
