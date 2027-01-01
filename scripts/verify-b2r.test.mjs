import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  cases, casesJson, checkReceipt, planJson, sha256, sourceLaws,
} from './verify-b2r.mjs';

import { mutate, mutations, requiredLaws } from './b2r-obligations.mjs';
import { checkSequences } from './check-b2r-sequences.mjs';

const source = new URL('../packages/worker/b2r/', import.meta.url);
const kernel = readFileSync(new URL('kernel.bend', source), 'utf8');
const laws = readFileSync(new URL('LAWS.bend.in', source), 'utf8');

// The fields and values of a real b2r 0.5 receipt that the checks depend on.
function fixture(lawText = laws) {
  const names = [...lawText.matchAll(/^law (\w+):/gm)].map((match) => match[1]);
  const functions = [...kernel.matchAll(/^def (\w+)\(/gm)].map((match) => match[1]);
  const core = (keys) => Object.fromEntries(keys.map((key) => [key, 'core']));
  return {
    format: 'b2r-assurance-v1',
    status: 'passed',
    version: '0.5.0-dev.1',
    locks: { bend: sha256('bend'), antt: sha256('antt') },
    translation: {
      status: 'matches-fresh-translation',
      sourceInputs: {
        kernel: { path: 'kernel.bend', sha256: sha256(kernel) },
        laws: { path: 'LAWS.bend', sha256: sha256(lawText) },
      },
      files: { 'specs/Lib.antt': sha256('original spec') },
    },
    requireCore: true,
    readBack: {
      functions: functions.length + 1, equations: 18, confirmed: 18, laws: names.length,
      unread: [], outside: [], fallback: [], expanded: [],
      checkedBy: core([...functions, 'Nat_div']), lawsCheckedBy: core(names),
    },
    omittedGenerics: [],
    antt: {
      spec: { ok: true, verdict: 'accepted' },
      source: { checkedSpec: true, checkedLaws: true },
      trust: { nativeExtensions: ['nat'], cacheUsed: false, axioms: [], holes: 0 },
      laws: names.map((name) => ({ name, declName: `law-${name}`, status: 'proved' })),
    },
    coverage: names.map((law) => ({ law, declaration: `law-${law}`, readBack: 'core', proof: 'generated' })),
    mutations: {
      planSha256: sha256(planJson),
      results: mutations.map((mutation) => ({
        name: mutation.name,
        target: { kind: 'law', law: mutation.refutes[0] },
        kernelSha256: sha256(mutate(kernel, mutation)),
        specSha256: sha256(mutation.name),
        refuted: mutation.refutes.map((name) => (
          { name, declName: `law-${name}`, status: 'refuted', detail: 'fails at `b2r_arg0` = `0`' }
        )),
      })),
    },
    comparison: {
      casesSha256: sha256(casesJson),
      results: cases.map((row) => ({
        ...row, native: row.expected, wasm: row.expected, rust: row.expected,
        nativeBackend: 'bend-c', wasmBackend: 'wasm/index.wasm', rustBackend: 'rustc-projection',
      })),
    },
    wasm: { sha256: sha256('wasm'), exported: functions, leftOut: [] },
  };
}

test('covers every column from A to ZZ once, plus the scalar edges', () => {
  const functions = [...kernel.matchAll(/^def (\w+)\(/gm)].map((match) => match[1]);
  assert.deepEqual([...new Set(cases.map(({ fn }) => fn))].sort(), functions.sort());
  assert.equal(cases.length, 798);
  assert.equal(new Set(cases.map((row) => JSON.stringify(row))).size, 798);
  const letters = cases.filter(({ fn }) => fn === 'letters');
  assert.deepEqual(letters.map(({ args }) => args[0]), Array.from({ length: 702 }, (_, index) => index));
  for (const [index, packed] of [[0, 0x41], [25, 0x5a], [26, 0x4141], [701, 0x5a5a]]) {
    assert.equal(letters[index].expected, packed);
  }
});

test('accepts a complete receipt, including one for an appended law', () => {
  assert.equal(checkReceipt(fixture(), kernel, laws).cases, 798);
  const more = `${laws}\nlaw another:\n  {1n == 1n : Nat}\n`;
  assert.equal(checkReceipt(fixture(more), kernel, more).laws, sourceLaws(laws).length + 1);
  // The new source law must be covered as well.
  const stale = fixture();
  stale.translation.sourceInputs.laws.sha256 = sha256(more);
  assert.throws(() => checkReceipt(stale, kernel, more), assert.AssertionError);
});

test('refuses missing, renamed and duplicate source laws', () => {
  for (const name of requiredLaws) {
    assert.throws(() => sourceLaws(laws.replace(`law ${name}:`, `law ${name}_renamed:`)), /Missing required laws/);
  }
  assert.throws(() => sourceLaws(`${laws}\nlaw span_same:\n`), /Duplicate source law/);
});

test('a sequence proof is bound to the imported shipping kernel, not just the two entry points', () => {
  const model = readFileSync(new URL('sequences.bend', source), 'utf8');
  const goals = readFileSync(new URL('Sequences.bend.in', source), 'utf8');
  const inputs = { 'sequences.bend': model, 'LAWS.bend': goals, 'kernel.bend': kernel };
  const receipt = fixture(goals);
  receipt.translation.sourceInputs.kernel = { path: 'sequences.bend', sha256: sha256(model) };
  receipt.translation.bendInputs = { 'sequences.bend': sha256(model), 'LAWS.bend': sha256(goals),
    'kernel.bend': sha256(kernel) };
  const readBack = receipt.readBack;
  readBack.checkedBy = Object.fromEntries(Object.keys(readBack.checkedBy).map(name => [`kernel_${name}`, 'core']));
  checkSequences(receipt, inputs);
  const other = { ...inputs, 'kernel.bend': mutate(kernel, mutations[0]) };
  assert.throws(() => checkSequences(receipt, other), /Wrong sequence inputs/);
  readBack.checkedBy.kernel_repeated = 'reader';
  assert.throws(() => checkSequences(receipt, inputs), /Read-back of kernel_repeated/);
});

test('controls both sides of the paste cost, its refusal and blank ODS rows', () => {
  assert.deepEqual(mutations.map(({ name }) => name), [
    'undersized paste', 'undercounted rectangle', 'overcharged paste',
    'undercharged excess paste', 'refused paste at the exact budget', 'free blank ODS rows',
    'deleteAll on private room', 'deleteAll on parented child',
    'protected wipe deletes tombstone key', 'refused deleteAll on public room',
    'allow missing image asset through', 'serve non-image asset on image fetch',
    'skip sanitizing public-to-private copy',
  ]);
  for (const { name, refutes } of mutations) {
    assert.deepEqual(refutes.filter((law) => !requiredLaws.includes(law)), [], name);
  }
});

test('refuses a proof merely not found in place of any expected refutation', () => {
  for (const [i, { name, refutes }] of mutations.entries()) {
    for (const law of refutes) {
      const moved = fixture();
      const result = moved.mutations.results[i];
      result.notFound = result.refuted.filter((row) => row.name === law)
        .map((row) => ({ ...row, status: 'not found' }));
      result.refuted = result.refuted.filter((row) => row.name !== law);
      assert.throws(() => checkReceipt(moved, kernel, laws), new RegExp(`${name}: wrong refutations`));

      const relabeled = fixture();
      relabeled.mutations.results[i].refuted.find((row) => row.name === law).status = 'not found';
      assert.throws(() => checkReceipt(relabeled, kernel, laws), new RegExp(`${name}: ${law}`));
    }
  }
});

test('refuses a receipt with any section missing', () => {
  for (const key of Object.keys(fixture()).filter((name) => name !== 'version')) {
    const receipt = fixture();
    delete receipt[key];
    assert.throws(() => checkReceipt(receipt, kernel, laws), undefined, key);
  }
  for (const receipt of [null, [], {}, 'passed']) assert.throws(() => checkReceipt(receipt, kernel, laws));
});

for (const [violation, change, reason] of [
  ['another format', (r) => { r.format = 'b2r-assurance-v2'; }, /b2r-assurance-v2/],
  ['old translator', (r) => { r.version = '0.3.0'; }, /Expected a b2r 0.5 receipt/],
  ['extraneous refutation', (r) => { r.mutations.results[1].refuted.push({ name: 'span_same' }); }, /wrong refutations/],
  ['a refusal', (r) => { r.status = 'refused'; }, /refused/],
  ['another kernel', (r) => { r.translation.sourceInputs.kernel.sha256 = sha256(''); }, /another kernel/],
  ['other laws', (r) => { r.translation.sourceInputs.laws.sha256 = sha256(''); }, /other laws/],
  ['optional core read-back', (r) => { r.requireCore = false; }, /false !== true/],
  ['a read-back fallback', (r) => { r.readBack.fallback.push({ name: 'span', reason: '' }); }, /Read-back fallback/],
  ['a function checked by the reader', (r) => { r.readBack.checkedBy.span = 'reader'; }, /Read-back of span/],
  ['a helper checked by the reader', (r) => { r.readBack.checkedBy.Nat_div = 'reader'; }, /reader/],
  ['a law checked by the reader', (r) => { r.readBack.lawsCheckedBy.span_same = 'reader'; }, /reader/],
  ['an unconfirmed equation', (r) => { r.readBack.confirmed--; }, /17 !== 18/],
  ['unchecked law statements', (r) => { r.antt.source.checkedLaws = false; }, /false !== true/],
  ['an axiom', (r) => { r.antt.trust.axioms.push('choice'); }, /choice/],
  ['a hole', (r) => { r.antt.trust.holes = 1; }, /1 !== 0/],
  ['a cached proof', (r) => { r.antt.trust.cacheUsed = true; }, /true !== false/],
  ['another native extension', (r) => { r.antt.trust.nativeExtensions.push('string'); }, /string/],
  ['an unproved law', (r) => { r.antt.laws[3].status = 'not found'; }, /span_exact/],
  ['a missing law result', (r) => { r.antt.laws.pop(); }, /AnTT law inventory/],
  ['a missing coverage row', (r) => { r.coverage.pop(); }, /Coverage law inventory/],
  ['a duplicated coverage row', (r) => { r.coverage[1] = r.coverage[0]; }, /Coverage law inventory/],
  ['a client proof standing in', (r) => { r.coverage[0].proof = { file: 'x.antt' }; }, /span_same/],
  ['no requested mutations', (r) => { r.mutations = null; }, /null/],
  ['another mutation plan', (r) => { r.mutations.planSha256 = sha256(''); }, /another mutation plan/],
  ['a missing mutation', (r) => { r.mutations.results.pop(); }, /skip sanitizing public-to-private copy/],
  ['a different changed kernel', (r) => { r.mutations.results[0].kernelSha256 = sha256(kernel); }, /changed kernel/],
  ['a mutation without a changed spec', (r) => {
    r.mutations.results[0].specSha256 = r.translation.files['specs/Lib.antt'];
  }, /unchanged spec/],
  ['one named law not refuted', (r) => { r.mutations.results[0].refuted.splice(1, 1); }, /tiled_covers_second/],
  ['another law not found', (r) => { r.mutations.results[2].notFound = [{ name: 'span_same' }]; }, /notFound/],
  ['another law rejected', (r) => { r.mutations.results[2].rejected = [{ name: 'span_same' }]; }, /rejected/],
  ['another law blocked', (r) => { r.mutations.results[2].blocked = [{ name: 'span_same' }]; }, /blocked/],
  ['a refutation without a counterexample', (r) => {
    r.mutations.results[1].refuted[0].detail = 'proof not found';
  }, /no counterexample/],
  ['no requested comparison', (r) => { r.comparison = null; }, /null/],
  ['other cases', (r) => { r.comparison.casesSha256 = sha256(''); }, /other cases/],
  ['a missing case', (r) => { r.comparison.results.pop(); }, /deep/],
  ['a wrong Wasm answer', (r) => { r.comparison.results[725].wasm = 0; }, /letters\(701\) wasm/],
  ['a number for a Boolean', (r) => { r.comparison.results[9].native = 1; }, /fits\(10,10,3\) native/],
  ['a missing Rust answer', (r) => { delete r.comparison.results[0].rust; }, /span\(7,2\) rust/],
  ['a substituted backend', (r) => { r.comparison.results[0].nativeBackend = 'js'; }, /bend-c/],
  ['an omitted Wasm export', (r) => { r.wasm.exported.pop(); }, /Missing Wasm exports/],
  ['an untested Wasm binary', (r) => { r.wasm = { binary: 'not-requested' }; }, /sha256|string/],
]) {
  test(`refuses ${violation}`, () => {
    const receipt = fixture();
    change(receipt);
    assert.throws(() => checkReceipt(receipt, kernel, laws), reason);
  });
}

// Stand in for b2r only at the process boundary. It checks the staged inputs,
// then does what BEHAVIOR says with the receipt we supply.
const fake = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const { copyFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
assert.deepEqual(args, ['verify', 'kernel.bend', '--laws', 'LAWS.bend', '--proof', 'antt',
  '--require-core', '--compare', 'native,wasm,rust', '--cases', 'cases.json',
  '--mutations', 'mutants', '--receipt', 'receipt.json']);
assert.equal(JSON.parse(readFileSync('cases.json')).length, 798);
assert.equal(JSON.parse(readFileSync('mutants/mutations.json')).mutations.length, 13);
if (process.env.BEHAVIOR !== 'silent') copyFileSync(process.env.RECEIPT, 'receipt.json');
if (process.env.BEHAVIOR === 'fail') process.exitCode = 1;
`;

function run(t, { text = JSON.stringify(fixture()), behavior = '', args = () => [], command } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-b2r-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scratch = mkdtempSync(join(dir, 'scratch-'));
  writeFileSync(join(dir, 'b2r'), fake, { mode: 0o755 });
  writeFileSync(join(dir, 'supplied.json'), text);
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'verify-b2r.mjs'), ...args(dir)], {
    encoding: 'utf8',
    env: {
      ...process.env, TMPDIR: scratch, BEHAVIOR: behavior, RECEIPT: join(dir, 'supplied.json'),
      B2R_VERIFY: command ?? join(dir, 'b2r'),
    },
  });
  assert.deepEqual(readdirSync(scratch), [], 'Scratch was left behind');
  return { ...result, dir, text };
}
const save = (dir) => ['--receipt', join(dir, 'saved.json')];

test('the command saves the exact receipt it checked', (t) => {
  const { status, stdout, stderr, dir, text } = run(t, { args: save });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /798 cases/);
  assert.equal(readFileSync(join(dir, 'saved.json'), 'utf8'), text);
});

for (const [violation, options, reason] of [
  ['b2r fails after writing a receipt', { behavior: 'fail' }, /verify failed: exit 1/],
  ['b2r writes no receipt', { behavior: 'silent' }, /ENOENT/],
  ['the receipt is truncated', { text: JSON.stringify(fixture()).slice(0, -1) }, /SyntaxError/],
  ['the receipt is incomplete', { text: '{"format":"b2r-assurance-v1","status":"passed"}' }, /TypeError/],
  ['b2r is not installed', { command: '/nonexistent/b2r' }, /ENOENT/],
]) {
  test(`the command saves nothing when ${violation}`, (t) => {
    const { status, stdout, stderr, dir } = run(t, { ...options, args: save });
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, reason);
    assert.equal(existsSync(join(dir, 'saved.json')), false);
  });
}

test('the command never replaces an existing receipt or link', (t) => {
  const existing = run(t, { args: (dir) => ['--receipt', join(dir, 'supplied.json')] });
  assert.equal(existing.status, 1);
  assert.match(existing.stderr, /Refusing to overwrite/);
  assert.equal(readFileSync(join(existing.dir, 'supplied.json'), 'utf8'), existing.text);
  const linked = run(t, { args: (dir) => {
    symlinkSync(join(dir, 'elsewhere.json'), join(dir, 'link.json'));
    return ['--receipt', join(dir, 'link.json')];
  } });
  assert.equal(linked.status, 1);
  assert.match(linked.stderr, /Refusing to overwrite/);
  assert.equal(existsSync(join(linked.dir, 'elsewhere.json')), false);
});

test('the command rejects unknown options', (t) => {
  assert.match(run(t, { args: () => ['--skip'] }).stderr, /Unknown option/);
});
