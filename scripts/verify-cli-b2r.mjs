// not Bend: Node verification harness driving b2r-0.5.0 verify and checking the CLI policy receipt and kernel.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { checkProof, sha256 } from './verify-b2r.mjs';

const root = resolve(import.meta.dirname, '../packages/cli/b2r');
const digest = /^[0-9a-f]{64}$/;

export const requiredCliLaws = [
  'flag_overrides_env',
  'env_overrides_default',
  'absent_uses_default',
  'port_within_u16_valid',
  'port_above_u16_rejected',
  'keyless_public_warns',
  'keyed_never_warns',
  'loopback_never_warns',
  'room_index_closed_by_default',
  'room_index_respects_disable_env',
  'room_index_respects_cors',
];

function cliSourceLaws(laws) {
  const names = [...laws.matchAll(/^law (\w+):/gm)].map((match) => match[1]);
  assert.equal(new Set(names).size, names.length, 'Duplicate CLI source law');
  assert.deepEqual(
    requiredCliLaws.filter((name) => !names.includes(name)),
    [],
    'Missing required CLI laws',
  );
  return names;
}

function mutateOnce(source, mutation) {
  const first = source.indexOf(mutation.find);
  assert.notEqual(first, -1, `${mutation.name}: pattern not found`);
  assert.equal(source.indexOf(mutation.find, first + 1), -1, `${mutation.name}: ambiguous pattern`);
  return source.slice(0, first) + mutation.replace + source.slice(first + mutation.find.length);
}

export function checkCliReceipt(receipt, kernel, laws, planJson, casesJson) {
  const names = cliSourceLaws(laws);
  const functions = [...kernel.matchAll(/^def (\w+)\(/gm)].map((match) => match[1]);
  checkProof(receipt, kernel, laws, names, functions);

  const plan = JSON.parse(planJson);
  const cases = JSON.parse(casesJson);
  const { translation, comparison, wasm } = receipt;

  assert.equal(receipt.mutations.planSha256, sha256(planJson), 'CLI receipt is for another mutation plan');
  assert.deepEqual(
    receipt.mutations.results.map((result) => result.name),
    plan.mutations.map(({ name }) => name),
  );
  for (const [i, mutation] of plan.mutations.entries()) {
    const result = receipt.mutations.results[i];
    const targetLaw = mutation.expect.law;
    assert.deepEqual(result.target, { kind: 'law', law: targetLaw });
    assert.equal(result.kernelSha256, sha256(mutateOnce(kernel, mutation)), `${mutation.name}: changed kernel`);
    assert.match(result.specSha256, digest);
    assert.notEqual(result.specSha256, translation.files['specs/Lib.antt'], `${mutation.name}: unchanged spec`);
    for (const gap of ['rejected', 'notFound', 'blocked']) {
      assert.equal(result[gap], undefined, `${mutation.name}: ${gap}`);
    }
    const refutedNames = result.refuted.map(({ name }) => name);
    assert.ok(refutedNames.includes(targetLaw), `${mutation.name}: ${targetLaw} not refuted`);
    const targetRow = result.refuted.find((row) => row.name === targetLaw);
    assert.equal(targetRow?.status, 'refuted', `${mutation.name}: ${targetLaw}`);
  }

  assert.equal(comparison.casesSha256, sha256(casesJson), 'CLI receipt is for other cases');
  assert.equal(comparison.harness, undefined);
  assert.deepEqual(comparison.results.map(({ fn, args, expected }) => ({ fn, args, expected })), cases);
  for (const [i, row] of comparison.results.entries()) {
    const label = `CLI Case ${i + 1}: ${row.fn}(${row.args})`;
    for (const target of ['native', 'wasm', 'rust']) assert.equal(row[target], row.expected, `${label} ${target}`);
    assert.equal(row.nativeBackend, 'bend-c', label);
    assert.equal(row.wasmBackend, 'wasm/index.wasm', label);
    assert.equal(row.rustBackend, 'rustc-projection', label);
  }
  assert.match(wasm.sha256, digest);
  assert.deepEqual(wasm.leftOut, []);
  assert.deepEqual(functions.filter((name) => !wasm.exported.includes(name)), [], 'Missing CLI Wasm exports');
  return { laws: names.length, mutations: plan.mutations.length, cases: cases.length };
}

async function checkShippingJs(casesJson) {
  const { default: cliPolicy } = await import(pathToFileURL(join(root, 'kernel.mjs')).href);
  const cases = JSON.parse(casesJson);
  for (const { fn, args, expected } of cases) {
    if (fn === 'choose') continue;
    assert.equal(typeof cliPolicy[fn], 'function', `kernel.mjs missing ${fn}`);
    assert.equal(cliPolicy[fn](...args), expected, `kernel.mjs ${fn}(${args})`);
  }
}

async function main() {
  const { values } = parseArgs({ options: { receipt: { type: 'string' } } });
  const destination = values.receipt === undefined ? undefined : resolve(values.receipt);
  if (destination) {
    assert.ok(!lstatSync(destination, { throwIfNoEntry: false }), `Refusing to overwrite ${destination}`);
    accessSync(dirname(destination), constants.W_OK);
  }
  const kernel = readFileSync(join(root, 'kernel.bend'), 'utf8');
  const laws = readFileSync(join(root, 'LAWS.bend'), 'utf8');
  const casesJson = readFileSync(join(root, 'cases.json'), 'utf8');
  const planJson = readFileSync(join(root, 'mutants/mutations.json'), 'utf8');
  cliSourceLaws(laws);

  const bendBin = process.env.BEND || 'bend';
  const bendCheck = spawnSync(bendBin, [join(root, 'kernel.bend'), '--verdict'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (bendCheck.error) throw bendCheck.error;
  assert.equal(bendCheck.status, 0, `${bendBin} --verdict failed: ${bendCheck.signal ?? `exit ${bendCheck.status}`}`);

  await checkShippingJs(casesJson);

  const work = mkdtempSync(join(tmpdir(), 'ethercalc-cli-verify-'));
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
    const checked = checkCliReceipt(receipt, kernel, laws, planJson, casesJson);
    if (destination) writeFileSync(destination, bytes, { flag: 'wx' });
    console.log(
      `CLI b2r ${receipt.version}: ${checked.laws} laws proved, ${checked.mutations} mutations refuted, `
      + `${checked.cases} cases agree on native, wasm, rust, and kernel.mjs`,
    );
    if (destination) console.log(`Receipt: ${destination}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
