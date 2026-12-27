import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkProof, sha256 } from './verify-b2r.mjs';

const required = [
  'batch_equals_sum', 'batch_refusal_is_final', 'whole_sheet_costs_never_refund',
  'edit_then_walk', 'row_counts_each_cell', 'visits_are_product', 'rectangle_counts_cells',
  'runs_equal_expansion', 'quoted_field_keeps_columns',
];

export function checkSequences(receipt, inputs) {
  checkProof(receipt, inputs['sequences.bend'], inputs['LAWS.bend'], required, [
    'kernel_charge', 'kernel_highWater', 'kernel_repeated', 'kernel_rectangle',
    'kernel_columnsAfter', 'kernel_delimiter',
  ]);
  // sourceInputs names only the two entry points. The third file is the
  // shipping kernel: a valid receipt for different cost rules must fail.
  const hashes = Object.entries(inputs).map(([file, text]) => [file, sha256(text)]);
  assert.deepEqual(receipt.translation.bendInputs, Object.fromEntries(hashes), 'Wrong sequence inputs');
}

if (import.meta.main) {
  const load = file => readFileSync(resolve(import.meta.dirname, '../packages/worker/b2r', file), 'utf8');
  const inputs = {
    'sequences.bend': load('sequences.bend'),
    'LAWS.bend': load('Sequences.bend.in'),
    'kernel.bend': load('kernel.bend'),
  };
  const cwd = mkdtempSync(join(tmpdir(), 'sheet-sequences-'));
  try {
    for (const [file, text] of Object.entries(inputs)) writeFileSync(join(cwd, file), text);
    execFileSync(process.env.B2R_VERIFY || process.env.B2R || 'b2r', [
      'verify', 'sequences.bend', '--laws', 'LAWS.bend', '--proof', 'antt',
      '--require-core', '--receipt', 'checked.json',
    ], { cwd, stdio: 'inherit' });
    checkSequences(JSON.parse(readFileSync(join(cwd, 'checked.json'))), inputs);
    console.log(`Sequence laws proved with core read-back, no axioms or cache: ${required.join(', ')}`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
