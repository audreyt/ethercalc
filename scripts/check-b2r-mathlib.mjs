import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// Keep the checked project independent of machine-specific mount paths.
// Review the statements before replacing this pin, not just the proof terms.
const projectHash = 'd2c9bf3f9b9b25fd9a4f427cf1ce5731b5b88302f251921dcf784c12caebd6fc';
const socialcalc = 'f53ebcd160615463cedd9bb2dbc53f043335e00c';
const axioms = ['Prim.Axiom.ac', 'Prim.Axiom.lem', 'coded.Choice.eps'];
const src = resolve(import.meta.dirname, '../packages/worker/b2r');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function upstream(component, digest) {
  const file = `core/${component}/kernel.bend`;
  const bytes = process.env.SOCIALCALC_SOURCE
    ? readFileSync(join(process.env.SOCIALCALC_SOURCE, file))
    : execFileSync('curl', ['-qfsS', '--proto', '=https', '--retry', '3', '--max-time', '60',
      `https://raw.githubusercontent.com/audreyt/socialcalc/${socialcalc}/${file}`]);
  assert.equal(hash(bytes), digest, `${file} differs from SocialCalc ${socialcalc}`);
  return bytes;
}

// Use the same verified Rattle archive (including Mathlib) and Bun as the
// isolated installer. b2r 0.5.0 ships the dependency builder used by `prove`.
function mountDependencies(work, tools) {
  symlinkSync(join(tools, 'antt'), join(work, 'antt'), 'dir');
  execFileSync(join(tools, 'bun'), ['--no-env-file', '--no-install', '-e', `
    import { resolveAnTT, setupAnTTDeps } from './package/src/antt_lock.ts';
    const tool = resolveAnTT();
    if (tool?.source !== 'rattle-root') throw new Error('Expected isolated AnTT');
    setupAnTTDeps(process.argv.at(-1), tool, ['nat']);
  `, work], {
    cwd: tools, stdio: 'inherit',
    env: { PATH: process.env.PATH, HOME: join(tools, 'home'), RATTLE_ROOT: tools },
  });
}

function emit(work, b2r, name, bytes, out) {
  // Every manifest names kernel.bend. Keep the three inputs in separate
  // directories, outside their output crates, and pass each back via --kernel.
  const input = join(work, `${out}-source`, 'kernel.bend');
  mkdirSync(dirname(input));
  writeFileSync(input, bytes);
  execFileSync(b2r, [
    '--structural', '--read-back', '--require-core', '--crate-name', name,
    '--kernel', input, '--out', out,
  ], { cwd: work, stdio: 'inherit' });
  const project = JSON.parse(readFileSync(join(work, 'proofs/antt-project.json')));
  const mounts = Object.fromEntries(Object.entries(project.mounts).filter(([key]) =>
    ['Rattle.core.specs', 'RattleGenerated', 'RattleIntegers', 'RattleIeee', 'native', 'std'].includes(key)));
  writeFileSync(join(work, out, 'antt-project.json'), JSON.stringify({
    name, src: 'specs', mounts, 'native-extensions': ['nat'],
  }));
  const spec = readFileSync(join(work, out, 'specs/Lib.antt'));
  return { name, input, out, sha256: hash(spec) };
}

function check(work, b2r, crates, negative) {
  const result = spawnSync(b2r, [
    'mathlib', 'proofs', '--mathlib', 'antt/mathlib',
    ...crates.flatMap(({ out, input }) => ['--crate', out, '--kernel', input]),
    '--expect-sha256', projectHash, '--allow-axioms', axioms.join(','), '--native-ext', 'nat', '--json',
  ], { cwd: work, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (negative) {
    // A stale manifest, timeout, missing dependency or parse error is not
    // evidence that the bridge rejects an incorrect boundary.
    assert.equal(result.status, 1, result.stderr);
    const failure = JSON.parse(result.stderr);
    const counts = /^AnTT exited 1 \(rejected:user\): sheet\.Grid: (.+)$/m.exec(failure.error);
    assert.ok(counts, failure.error);
    // Both bridges to ec must break. The shape ↔ spill theorem must survive.
    assert.deepEqual(JSON.parse(counts[1]), {
      admitted: 1, admitted_by_signature: 0, axioms: 0, errors_outside: 0,
      rejected: 2, undetermined: 0, with_holes: 0,
    });
    console.log('Grid rejected the retranslated strict-area mutant:', failure.error);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.projectSha256, projectHash);
  assert.equal(report.statementPinChecked, true);
  assert.equal(report.cacheUsed, false);
  assert.deepEqual(report.allowedAxioms, axioms);
  assert.deepEqual(report.nativeExtensions, ['nat']);
  assert.deepEqual(report.crates.map(({ name, sha256 }) => [name, sha256]),
    crates.map(({ name, sha256 }) => [name, sha256]));
  console.log(result.stdout);
}

function main() {
  assert.ok(process.env.B2R, 'Set B2R to the b2r executable from scripts/install-b2r-toolchain.sh');
  const b2r = resolve(process.env.B2R);
  const tools = dirname(dirname(b2r));
  assert.equal(execFileSync(b2r, ['--version'], { encoding: 'utf8' }).trim(), '0.5.0');
  const kernel = readFileSync(join(src, 'kernel.bend'), 'utf8');
  const shape = upstream('array-shape', '7d73670fae2165e9f0aaffbc9981d56e436b149c2c57a776c01ad02fbe18c032');
  const spill = upstream('spill-pivot', '17f5dff2962d61a01082ab71a46469e694688073b0aab5f74e1f6e663484d030');
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'sheet-mathlib-')));
  try {
    cpSync(join(src, 'mathlib'), join(work, 'proofs'), { recursive: true });
    mountDependencies(work, tools);
    const ec = emit(work, b2r, 'ec', kernel, 'ec');
    const upstreamCrates = [emit(work, b2r, 'shape', shape, 'shape'), emit(work, b2r, 'spill', spill, 'spill')];
    check(work, b2r, [ec, ...upstreamCrates], false);

    // Reject an exact fit (e.g. a 1×1 grid with budget 1). Rebuild the
    // source, read-back and spec; keep the reviewed project identical.
    const target = 'Nat.is_le(Nat.mul(rows, cols), areaCap)';
    assert.equal(kernel.split(target).length, 2);
    const mutant = emit(work, b2r, 'ec', kernel.replace(target, target.replace('is_le', 'is_lt')), 'mutant');
    assert.notEqual(mutant.sha256, ec.sha256);
    rmSync(join(work, 'ec'), { recursive: true });
    symlinkSync(join(work, 'mutant'), join(work, 'ec'), 'dir');
    check(work, b2r, [mutant, ...upstreamCrates], true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main();
