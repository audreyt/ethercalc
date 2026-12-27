import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../packages/worker/b2r');
const b2r = process.env.B2R || 'b2r';
const inputs = ['--kernel', 'kernel.bend', '--laws', 'LAWS.bend'];
const source = readFileSync(join(root, 'kernel.bend'), 'utf8');
// Pin the obligations independently of the template and the prover's report.
const requiredLaws = [
  'span_same',
  'span_sym',
  'span_ge_1',
  'span_exact',
  'rectangle_single_cell',
  'rectangle_sym',
  'rectangle_ge_1',
  'rectangle_exact',
  'tiled_covers_first',
  'tiled_covers_second',
  'tiled_sym',
  'column_ge_base',
  'letters_lo_ascii',
  'letters_hi_ascii_socialcalc',
  'letters_roundtrip_1letter',
  'letters_roundtrip_2letter',
  'fits_at_limit',
  'fits_unchanged',
  'fits_excess_rejected',
  'fits_exact_threshold',
  'fits_all_excess_rejected',
  'batch_bounded',
  'batch_bounded_by_limit',
  'batch_progress',
  'quoted_line_is_data',
  'open_quote_has_final_row',
  'grid_never_above_area_budget',
  'grid_never_above_row_cap',
  'grid_never_above_col_cap',
  'grid_accepts_within_caps',
];
const work = mkdtempSync(join(tmpdir(), 'ethercalc-laws-'));

function prove(dir, kernel, expectedFailures) {
  writeFileSync(join(work, 'kernel.bend'), kernel);
  // Emit the open propositions. Only the second command can establish them.
  execFileSync(b2r, ['--structural', '--laws-module', '--allow-unproved-laws',
    ...inputs, '--out', dir], { cwd: work, stdio: 'inherit' });
  const result = spawnSync(b2r, ['prove', dir, ...inputs, '--no-cache', '--json'],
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
  assert.deepEqual(report.laws.map((law) => law.name), requiredLaws);
  for (const law of report.laws) {
    assert.equal(law.status, expectedFailures.includes(law.name) ? 'refuted' : 'proved', law.name);
    if (law.status === 'refuted') assert.match(law.detail, /`b2r_arg\d+` = `\d+`/);
  }
  console.log(`${dir}: ${requiredLaws.length - expectedFailures.length} proved, ${expectedFailures.length} refuted as expected`);
}

try {
  copyFileSync(join(root, 'LAWS.bend.in'), join(work, 'LAWS.bend'));
  const names = [...readFileSync(join(work, 'LAWS.bend'), 'utf8').matchAll(/^law (\w+):/gm)]
    .map((match) => match[1]);
  assert.deepEqual(names, requiredLaws, 'Unexpected source law inventory');
  prove('actual', source, []);
  const smaller = source.replace('Nat.max(span(', 'Nat.min(span(');
  assert.notEqual(smaller, source);
  prove('undersized-paste', smaller, ['tiled_covers_first', 'tiled_covers_second']);
  // Counting just one row and one column still passes the old rectangle laws.
  const undercount = source.replace(
    'Nat.mul(span(r1, r2), span(c1, c2))',
    'Nat.sub(Nat.add(span(r1, r2), span(c1, c2)), 1n)',
  );
  assert.notEqual(undercount, source);
  prove('undercounted-rectangle', undercount, ['rectangle_exact']);
} finally {
  rmSync(work, { recursive: true, force: true });
}
