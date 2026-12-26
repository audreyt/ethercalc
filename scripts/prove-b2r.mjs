import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../packages/worker/b2r');
const work = mkdtempSync(join(tmpdir(), 'ethercalc-laws-'));
const inputs = ['--kernel', 'kernel.bend', '--laws', 'LAWS.bend'];
const source = readFileSync(join(root, 'kernel.bend'), 'utf8');

function prove(dir, kernel, expectedFailures) {
  writeFileSync(join(work, 'kernel.bend'), kernel);
  // Emit the open propositions. Only the second command can establish them.
  execFileSync('b2r', ['--structural', '--laws-module', '--allow-unproved-laws',
    ...inputs, '--out', dir], { cwd: work, stdio: 'inherit' });
  const result = spawnSync('b2r', ['prove', dir, ...inputs, '--no-cache', '--json'],
    { cwd: work, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.stderr) process.stderr.write(result.stderr);
  const report = JSON.parse(result.stdout);
  console.log(JSON.stringify(report, null, 2));
  assert.equal(result.status, expectedFailures.length ? 1 : 0);
  assert.equal(report.spec.verdict, 'accepted');
  assert.equal(report.source.checkedSpec, true);
  if (!expectedFailures.length) {
    assert.equal(report.source.checkedLaws, true);
  } else {
    // b2r 0.3 cannot certify all law statements on a refutation. Match
    // every byte against the source-checked positive run instead.
    const artifact = (run, part) => readFileSync(join(work, run, part, 'Lib.antt'));
    assert.deepEqual(artifact(dir, 'proofs'), artifact('actual', 'proofs'));
    assert.notDeepEqual(artifact(dir, 'specs'), artifact('actual', 'specs'));
  }
  assert.deepEqual(report.trust.axioms, []);
  assert.equal(report.trust.holes, 0);
  assert.equal(report.trust.cacheUsed, false);
  assert.deepEqual(report.trust.nativeExtensions, ['nat']);
  const names = [...readFileSync(join(work, 'LAWS.bend'), 'utf8').matchAll(/^law (\w+):/gm)]
    .map((match) => match[1]);
  assert.ok(names.length >= 22);
  assert.deepEqual(report.laws.map((law) => law.name), names);
  for (const law of report.laws) {
    assert.equal(law.status, expectedFailures.includes(law.name) ? 'refuted' : 'proved', law.name);
    if (law.status === 'refuted') assert.match(law.detail, /`b2r_arg\d+` = `\d+`/);
  }
  console.log(`${dir}: ${names.length - expectedFailures.length} proved, ${expectedFailures.length} refuted as expected`);
}

try {
  copyFileSync(join(root, 'LAWS.bend.in'), join(work, 'LAWS.bend'));
  prove('actual', source, []);
  const smaller = source.replace('Nat.max(span(', 'Nat.min(span(');
  assert.notEqual(smaller, source);
  prove('undersized-paste', smaller, ['tiled_covers_first', 'tiled_covers_second']);
} finally {
  rmSync(work, { recursive: true, force: true });
}
