import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkSheet } from './check-sheet.mjs';
import { checkSheetAbi } from './check-sheet-abi.mjs';

const mode = process.argv[2];
assert.ok(['--write', '--check', '--native'].includes(mode));
const root = resolve(import.meta.dirname, '../packages/worker/b2r');
// CI checks the complete PR, not each individual commit. Independently of
// history, --check below always proves equality with a fresh local build.
const base = process.env.SHEET_KERNEL_BASE;
if (mode === '--check' && base) {
  assert.match(base, /^[a-f0-9]{40}$/);
  const files = execFileSync('git', [
    'diff', '--name-only', '-z', base, '--',
    'packages/worker/b2r/sheet.wasm', 'packages/worker/b2r/kernel.bend',
    'packages/worker/b2r/exports.rs', 'scripts/build-b2r.mjs',
    'scripts/install-b2r-toolchain.sh', 'scripts/install-sheet-rust.sh',
  ], { cwd: resolve(root, '../../..'), encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length !== 1 || files[0] !== 'packages/worker/b2r/sheet.wasm',
    'sheet.wasm changed without a kernel, ABI or toolchain change');
}
const rustc = process.env.RUSTC || execFileSync(
  'rustup', ['which', '--toolchain', '1.94.0', 'rustc'], { encoding: 'utf8' },
).trim();
assert.match(execFileSync(rustc, ['-Vv'], { encoding: 'utf8' }),
  /^commit-hash: 4a4ef493e3a1488c6e321570238084b38948f6db$/m, 'expected Rust 1.94.0');
// rustc records the physical cwd in rmeta (on macOS /var is a symlink).
const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'ethercalc-core-'));
const generated = join(scratch, 'out/wasm');
const run = (bin, args) => execFileSync(bin, args, {
  cwd: scratch, env: { ...process.env, RUSTC: rustc }, stdio: 'inherit',
});

try {
  const kernel = join(root, 'kernel.bend');
  run(process.env.BEND || 'bend', [kernel, '--verdict']);
  run(process.env.B2R || 'b2r', ['--structural', '--wasm', '--kernel', kernel, '--out', 'out']);
  copyFileSync(join(root, 'exports.rs'), join(generated, 'exports.rs'));
  run(rustc, [
    '--edition=2021', '--crate-type=cdylib', '--target=wasm32-unknown-unknown',
    '-Copt-level=s', '-Coverflow-checks=yes', '-Cstrip=symbols', '-Cpanic=abort',
    // Scalar calls need no heap growth: 16 stack pages + 1 data page.
    '-Clink-arg=--max-memory=1114112',
    '--remap-path-prefix', `${scratch}=.`, 'out/wasm/exports.rs', '-o', 'sheet.wasm',
  ]);

  const built = join(scratch, 'sheet.wasm');
  const target = join(root, 'sheet.wasm');
  const bytes = readFileSync(built);
  const module = checkSheetAbi(bytes);
  if (mode !== '--write') {
    assert.ok(readFileSync(target).equals(bytes), 'stale sheet.wasm: run vp run b2r:build');
  }
  const { default: reference } = await import(pathToFileURL(join(generated, 'index.js')));
  const { exports: core } = new WebAssembly.Instance(module);
  checkSheet(core, reference);
  if (mode === '--write') {
    copyFileSync(built, target);
    chmodSync(target, 0o644);
  }
  if (mode === '--native') {
    // Link an independent caller against the emitted functions, not against
    // the JS adapter or a second implementation of the spreadsheet.
    const library = 'libethercalc_core.rlib';
    copyFileSync(join(root, 'checked.rs'), join(generated, 'checked.rs'));
    run(rustc, [
      '--edition=2021', '--crate-name=ethercalc_core', '--crate-type=rlib',
      '-O', '-Coverflow-checks=yes', '--remap-path-prefix', `${scratch}=.`,
      'out/wasm/checked.rs', '-o', library,
    ]);
    run(rustc, [
      '--edition=2021', '--test', join(root, 'native.rs'), '--extern',
      `ethercalc_core=${library}`, '-o', 'native-check',
    ]);
    run(join(scratch, 'native-check'), []);
    const dist = resolve(root, '../dist');
    mkdirSync(dist, { recursive: true });
    copyFileSync(join(scratch, library), join(dist, library));
    console.log(join(dist, library));
  }
  console.log(`${bytes.length} bytes; ${mode} OK`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
