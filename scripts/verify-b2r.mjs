import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { mutate, mutations, requiredLaws } from './b2r-obligations.mjs';

const root = resolve(import.meta.dirname, '../packages/worker/b2r');

// Spell every column, rather than repeating the kernel's division.
const alphabet = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
const columns = ['', ...alphabet].flatMap((high) => alphabet.map((low) => high + low));
export const cases = [
  ['span', [7, 2], 6],
  ['rectangle', [1, 1, 1048576, 702], 736100352],
  ['rectangle', [3, 4, 1, 2], 9],
  ['rectangle', [0, 0, 0, 0], 1],
  ['tiled', [1, 5, 7, 6], 5],
  ['tiled', [1, 1, 20, 1], 20],
  ['column', [26, 90], 702],
  ['column', [0, 65], 1],
  ['pack', [1, 0], 16705],
  ['fits', [10, 10, 3], true],
  ['fits', [10, 11, 3], false],
  ['fits', [1, 200000, 200000], true],
  ['batchEnd', [128, 129, 128], 129],
  ['batchEnd', [0, 129, 128], 128],
  ['gridFits', [400, 500, 400, 500, 200000], true],
  ['gridFits', [400, 501, 400, 501, 200000], false],
  ['choose', [true, 1, 3], 1],
  ['delimiter', [0, 13, 10], 5],
  ['delimiter', [1, 34, 34], 2],
  ['delimiter', [1, 10, 0], 0],
  ['delimiter', [0, 44, 0], 3],
  ['finalRow', [0, 0, 0], false],
  ['finalRow', [3, 1, 10], true],
  ['finalRow', [2, 0, 10], false],
  ...columns.map((name, index) => ['letters', [index], Buffer.from(name).readUIntBE(0, name.length)]),
  ['pasteEnd', [199999, 2], 200000],
  ['pasteEnd', [0, 1], 0],
  ['admit', [12, 11], 0],
  ['admit', [12, 12], 12],
  ['pasteCharge', [400, 500, 200000], 200000],
  ['pasteCharge', [400, 500, 199999], 0],
  ['charge', [0, 200000, 200000], 200000],
  ['charge', [200000, 1, 200000], 200001],
  ['charge', [200001, 0, 200000], 200001],
  ['charge', [9, 4, 10], 11],
  ['highWater', [300000, 2], 300000],
  ['highWater', [1, 10], 10],
  ['repeated', [9, 17, 0], 26],
  ['repeated', [0, 400, 500], 200000],
  ['repeated', [199999, 2, 1], 200001],
  ['workbookRefusal', [3, 3, 5, 6, 3, 5, 6], 0],
  ['workbookRefusal', [4, 4, 6, 7, 3, 5, 6], 1],
  ['workbookRefusal', [3, 4, 6, 7, 3, 5, 6], 2],
  ['workbookRefusal', [3, 3, 6, 7, 3, 5, 6], 3],
  ['workbookRefusal', [3, 3, 5, 7, 3, 5, 6], 4],
  ['consumed', [0], 1],
  ['quotedAfter', [0, 0], 0],
  ['quotedAfter', [1, 0], 1],
  ['columnsAfter', [7, 0], 7],
  ['fieldAfter', [9, 0], 10],
  ['consumed', [1], 1],
  ['quotedAfter', [0, 1], 1],
  ['quotedAfter', [1, 1], 0],
  ['columnsAfter', [7, 1], 7],
  ['fieldAfter', [9, 1], 10],
  ['consumed', [2], 2],
  ['quotedAfter', [0, 2], 0],
  ['quotedAfter', [1, 2], 1],
  ['columnsAfter', [7, 2], 7],
  ['fieldAfter', [9, 2], 10],
  ['consumed', [3], 1],
  ['quotedAfter', [0, 3], 0],
  ['quotedAfter', [1, 3], 1],
  ['columnsAfter', [7, 3], 8],
  ['fieldAfter', [9, 3], 0],
  ['consumed', [4], 1],
  ['quotedAfter', [0, 4], 0],
  ['quotedAfter', [1, 4], 1],
  ['columnsAfter', [7, 4], 1],
  ['fieldAfter', [9, 4], 0],
  ['consumed', [5], 2],
  ['quotedAfter', [0, 5], 0],
  ['quotedAfter', [1, 5], 1],
  ['columnsAfter', [7, 5], 1],
  ['fieldAfter', [9, 5], 0],
  ['roomWipeMode', [0, 0, 0], 0],
  ['roomWipeMode', [1, 0, 0], 0],
  ['roomWipeMode', [2, 0, 0], 1],
  ['roomWipeMode', [3, 0, 0], 1],
  ['roomWipeMode', [0, 1, 0], 1],
  ['roomWipeMode', [0, 0, 1], 1],
  ['roomWipeMode', [1, 0, 1], 1],
  ['wipeDeletesKey', [0, 0], 1],
  ['wipeDeletesKey', [0, 1], 1],
  ['wipeDeletesKey', [1, 0], 1],
  ['wipeDeletesKey', [1, 1], 0],
  ['wipeDeletesKey', [1, 2], 0],
  ['imageRequestAction', [0, 0, 0], 0],
  ['imageRequestAction', [0, 1, 1], 0],
  ['imageRequestAction', [1, 1, 1], 1],
  ['imageRequestAction', [1, 0, 1], 2],
  ['imageRequestAction', [1, 1, 0], 2],
  ['imageRequestAction', [1, 0, 0], 2],
  ['privateCopySanitizeMode', [0, 1], 1],
  ['privateCopySanitizeMode', [1, 1], 0],
  ['privateCopySanitizeMode', [0, 0], 0],
  ['privateCopySanitizeMode', [1, 0], 0],
].map(([fn, args, expected]) => ({ fn, args, expected }));

export const casesJson = JSON.stringify(cases);
export const planJson = JSON.stringify({
  format: 'b2r-mutations-v1',
  mutations: mutations.map(({ name, find, replace, refutes }) => (
    { name, find, replace, expect: { law: refutes[0] } }
  )),
});

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function sourceLaws(laws) {
  const names = [...laws.matchAll(/^law (\w+):/gm)].map((match) => match[1]);
  assert.equal(new Set(names).size, names.length, 'Duplicate source law');
  assert.deepEqual(requiredLaws.filter((name) => !names.includes(name)), [], 'Missing required laws');
  return names;
}

const digest = /^[0-9a-f]{64}$/;

/** Shared proof checks for both the scalar module and the list models. */
export function checkProof(receipt, kernel, laws, names, functions) {
  assert.equal(receipt.format, 'b2r-assurance-v1');
  assert.equal(receipt.status, 'passed');
  assert.match(receipt.locks.bend, digest);
  assert.match(receipt.locks.antt, digest);
  assert.match(receipt.version, /^0\.5\./, 'Expected a b2r 0.5 receipt');

  const { translation, readBack, antt, coverage } = receipt;
  assert.equal(translation.status, 'matches-fresh-translation');
  assert.equal(translation.sourceInputs.kernel.sha256, sha256(kernel), 'Receipt is for another kernel');
  assert.equal(translation.sourceInputs.laws.sha256, sha256(laws), 'Receipt is for other laws');

  // Bend read every definition and law back, without the fallback reader.
  assert.equal(receipt.requireCore, true);
  for (const gap of ['unread', 'outside', 'fallback']) assert.deepEqual(readBack[gap], [], `Read-back ${gap}`);
  assert.deepEqual(receipt.omittedGenerics, []);
  assert.ok(readBack.equations > 0);
  assert.equal(readBack.confirmed, readBack.equations);
  assert.equal(readBack.functions, Object.keys(readBack.checkedBy).length);
  for (const name of functions) assert.equal(readBack.checkedBy[name], 'core', `Read-back of ${name}`);
  assert.deepEqual([...new Set(Object.values(readBack.checkedBy))], ['core']);
  assert.equal(readBack.laws, names.length);
  assert.deepEqual(Object.keys(readBack.lawsCheckedBy).sort(), names.toSorted());
  assert.deepEqual([...new Set(Object.values(readBack.lawsCheckedBy))], ['core']);

  // AnTT proved every source law from scratch, with nothing assumed.
  assert.equal(antt.spec.ok, true);
  assert.equal(antt.spec.verdict, 'accepted');
  assert.equal(antt.source.checkedSpec, true);
  assert.equal(antt.source.checkedLaws, true);
  assert.deepEqual(antt.trust.axioms, []);
  assert.equal(antt.trust.holes, 0);
  assert.equal(antt.trust.cacheUsed, false);
  assert.deepEqual(antt.trust.nativeExtensions, ['nat']);
  assert.deepEqual(antt.laws.map((law) => law.name), names, 'AnTT law inventory');
  assert.deepEqual(coverage.map((row) => row.law), names, 'Coverage law inventory');
  for (const [i, law] of antt.laws.entries()) {
    assert.equal(law.status, 'proved', law.name);
    assert.equal(coverage[i].declaration, law.declName, law.name);
    assert.equal(coverage[i].readBack, 'core', law.name);
    assert.equal(coverage[i].proof, 'generated', law.name);
  }
}

/** Throw unless a receipt establishes every requested check for these exact inputs. */
export function checkReceipt(receipt, kernel, laws) {
  const names = sourceLaws(laws);
  const functions = [...kernel.matchAll(/^def (\w+)\(/gm)].map((match) => match[1]);
  checkProof(receipt, kernel, laws, names, functions);
  const { translation, comparison, wasm } = receipt;

  // Each wrong rule must be the one we asked for, and fail by counterexample.
  assert.equal(receipt.mutations.planSha256, sha256(planJson), 'Receipt is for another mutation plan');
  assert.deepEqual(receipt.mutations.results.map((result) => result.name), mutations.map(({ name }) => name));
  for (const [i, mutation] of mutations.entries()) {
    const result = receipt.mutations.results[i];
    assert.deepEqual(result.target, { kind: 'law', law: mutation.refutes[0] });
    assert.equal(result.kernelSha256, sha256(mutate(kernel, mutation)), `${mutation.name}: changed kernel`);
    assert.match(result.specSha256, digest);
    assert.notEqual(result.specSha256, translation.files['specs/Lib.antt'], `${mutation.name}: unchanged spec`);
    assert.deepEqual(result.refuted.map(({ name }) => name).sort(), mutation.refutes.toSorted(),
      `${mutation.name}: wrong refutations`);
    // b2r omits these when empty. A law it could not decide is not a refutation.
    for (const gap of ['rejected', 'notFound', 'blocked']) {
      assert.equal(result[gap], undefined, `${mutation.name}: ${gap}`);
    }
    for (const name of mutation.refutes) {
      const law = result.refuted.find((row) => row.name === name);
      assert.equal(law?.status, 'refuted', `${mutation.name}: ${name}`);
      assert.match(law.detail, /`b2r_arg\d+` = `\d+`/, `${mutation.name}: ${name} has no counterexample`);
    }
  }

  // Strict equality keeps true distinct from 1, and catches reordered cases.
  assert.equal(comparison.casesSha256, sha256(casesJson), 'Receipt is for other cases');
  assert.equal(comparison.harness, undefined);
  assert.deepEqual(comparison.results.map(({ fn, args, expected }) => ({ fn, args, expected })), cases);
  for (const [i, row] of comparison.results.entries()) {
    const label = `Case ${i + 1}: ${row.fn}(${row.args})`;
    for (const target of ['native', 'wasm', 'rust']) assert.equal(row[target], row.expected, `${label} ${target}`);
    assert.equal(row.nativeBackend, 'bend-c', label);
    assert.equal(row.wasmBackend, 'wasm/index.wasm', label);
    assert.equal(row.rustBackend, 'rustc-projection', label);
  }
  assert.match(wasm.sha256, digest);
  assert.deepEqual(wasm.leftOut, []);
  assert.deepEqual(functions.filter((name) => !wasm.exported.includes(name)), [], 'Missing Wasm exports');
  return { laws: names.length, mutations: mutations.length, cases: cases.length };
}

function main() {
  const { values } = parseArgs({ options: { receipt: { type: 'string' } } });
  const destination = values.receipt === undefined ? undefined : resolve(values.receipt);
  if (destination) {
    // Refuse before a run that can take minutes. The final write is exclusive too.
    assert.ok(!lstatSync(destination, { throwIfNoEntry: false }), `Refusing to overwrite ${destination}`);
    accessSync(dirname(destination), constants.W_OK);
  }
  const kernel = readFileSync(join(root, 'kernel.bend'), 'utf8');
  const laws = readFileSync(join(root, 'LAWS.bend.in'), 'utf8');
  sourceLaws(laws);
  const work = mkdtempSync(join(tmpdir(), 'ethercalc-verify-'));
  try {
    writeFileSync(join(work, 'kernel.bend'), kernel);
    writeFileSync(join(work, 'LAWS.bend'), laws);
    writeFileSync(join(work, 'cases.json'), casesJson);
    mkdirSync(join(work, 'mutants'));
    writeFileSync(join(work, 'mutants/mutations.json'), planJson);
    const command = process.env.B2R_VERIFY || process.env.B2R || 'b2r';
    const result = spawnSync(command, [
      'verify', 'kernel.bend', '--laws', 'LAWS.bend', '--proof', 'antt', '--require-core',
      '--compare', 'native,wasm,rust', '--cases', 'cases.json', '--mutations', 'mutants',
      '--receipt', 'receipt.json',
    ], { cwd: work, stdio: ['ignore', 'ignore', 'inherit'] });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${command} verify failed: ${result.signal ?? `exit ${result.status}`}`);
    const bytes = readFileSync(join(work, 'receipt.json'));
    const receipt = JSON.parse(bytes);
    const checked = checkReceipt(receipt, kernel, laws);
    if (destination) writeFileSync(destination, bytes, { flag: 'wx' });
    console.log(`b2r ${receipt.version}: ${checked.laws} laws proved, ${checked.mutations} mutations refuted, `
      + `${checked.cases} cases agree on native, wasm and rust`);
    if (destination) console.log(`Receipt: ${destination}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) main();
