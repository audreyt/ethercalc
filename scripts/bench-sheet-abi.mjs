// Opt-in local benchmark: the cost of merged rectangles through the shipped
// Worker ABI and through each call path of a b2r 0.5 module generated from the
// same kernel.bend. Synthetic input only; the generated module is discarded.
// Usage: B2R_VERIFY=/path/to/b2r-0.5 node scripts/bench-sheet-abi.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.ok(Number.parseInt(process.versions.node, 10) >= 24, 'Node 24+ required to import TypeScript');

const sizes = [1, 32, 256, 8_192];
const warmups = 20;
const samples = 51;
const rowsPerSample = 16_384; // small vectors repeat, so the clock can resolve them

const worker = resolve(import.meta.dirname, '../packages/worker');
const { core, MAX_SOCIALCALC_COL, MAX_SOCIALCALC_ROW } = await import(
  pathToFileURL(join(worker, 'src/lib/sheet-core.ts'))
);

const merge = (r1, c1, r2, c2) => ({ s: { r: r1, c: c1 }, e: { r: r2, c: c2 } });
const lastRow = MAX_SOCIALCALC_ROW - 1;
const lastCol = MAX_SOCIALCALC_COL - 1;
// Areas written by hand, so the oracle below is itself checked.
const known = [
  [merge(0, 0, 0, 0), 1],
  [merge(lastRow, lastCol, lastRow, lastCol), 1],
  [merge(0, 0, 1, 2), 6],
  [merge(1, 2, 0, 0), 6],
  [merge(9, 3, 5, 7), 25],
  [merge(5, 7, 9, 3), 25],
  [merge(0, 0, lastRow, lastCol), 736_100_352],
  [merge(lastRow, lastCol, 0, 0), 736_100_352],
];
const oracle = ({ s, e }) => (Math.abs(e.r - s.r) + 1) * (Math.abs(e.c - s.c) + 1);
for (const [rectangle, area] of known) assert.equal(oracle(rectangle), area);

function syntheticMerges(count) {
  let state = 0x5eed;
  const below = (n) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
  const merges = known.map(([rectangle]) => rectangle);
  while (merges.length < count) {
    const [r, c] = [below(MAX_SOCIALCALC_ROW - 64), below(MAX_SOCIALCALC_COL - 16)];
    const [r2, c2] = [r + 1 + below(63), c + 1 + below(15)];
    // In turn: singleton, forward, reversed on both axes, reversed on columns.
    merges.push([merge(r, c, r, c), merge(r, c, r2, c2), merge(r2, c2, r, c), merge(r, c2, r2, c)][
      merges.length % 4
    ]);
  }
  return merges.slice(0, count);
}

function toColumns(merges) {
  const columns = Array.from({ length: 4 }, () => new Float64Array(merges.length));
  const [r1, c1, r2, c2] = columns;
  for (let i = 0; i < merges.length; i++) {
    const { s, e } = merges[i];
    r1[i] = s.r;
    c1[i] = s.c;
    r2[i] = e.r;
    c2[i] = e.c;
  }
  return columns;
}

// Every lane returns a new Float64Array with one area per rectangle. The
// scalar loops are spelled out so that each keeps its own JIT call site.
const lanesOf = ({ default: scalar, stock, batch }) => ({
  'production sheet-core.ts': ({ merges }) => {
    const out = new Float64Array(merges.length);
    for (let i = 0; i < merges.length; i++) {
      const { s, e } = merges[i];
      out[i] = core.rectangle(s.r, s.c, e.r, e.c);
    }
    return out;
  },
  'b2r default scalar': ({ merges }) => {
    const out = new Float64Array(merges.length);
    for (let i = 0; i < merges.length; i++) {
      const { s, e } = merges[i];
      out[i] = scalar.rectangle(s.r, s.c, e.r, e.c);
    }
    return out;
  },
  'b2r stock': ({ merges }) => {
    const out = new Float64Array(merges.length);
    for (let i = 0; i < merges.length; i++) {
      const { s, e } = merges[i];
      out[i] = stock.rectangle(s.r, s.c, e.r, e.c);
    }
    return out;
  },
  'b2r batch, prepared columns': ({ columns }) => batch.rectangle(...columns),
  'b2r batch + AoS->columns': ({ merges }) => batch.rectangle(...toColumns(merges)),
});

// Count the Wasm entry points behind each lane, on a separate copy of the
// module so that the timed instances stay uninstrumented.
async function auditRoutes(index, input) {
  const RealInstance = WebAssembly.Instance;
  let calls = {};
  WebAssembly.Instance = function (...args) {
    const { exports } = new RealInstance(...args);
    return {
      exports: Object.fromEntries(Object.entries(exports).map(([name, value]) => [
        name,
        /^b2r_(scalar|call|batch_call)/.test(name)
          ? (...xs) => {
              calls[name] = (calls[name] ?? 0) + 1;
              return value(...xs);
            }
          : value,
      ])),
    };
  };
  try {
    const lanes = lanesOf(await import(`${index}?audit`));
    const { call } = JSON.parse(
      readFileSync(index, 'utf8').match(/^\s*\["rectangle"\]: (\{.*\}),$/m)[1],
    );
    const rows = input.merges.length;
    for (const [name, expected] of [
      ['b2r default scalar', { [`b2r_scalar${call}`]: rows }],
      ['b2r stock', { [`b2r_call${call}`]: rows }],
      ['b2r batch, prepared columns', { b2r_batch_call: 1 }],
      ['b2r batch + AoS->columns', { b2r_batch_call: 1 }],
    ]) {
      calls = {};
      assert.deepEqual(lanes[name](input), input.expected, name);
      assert.deepEqual(calls, expected, `${name}: unexpected Wasm route`);
    }
  } finally {
    WebAssembly.Instance = RealInstance;
  }
}

function measure(lanes, input) {
  const entries = Object.entries(lanes);
  const repeats = Math.ceil(rowsPerSample / input.merges.length);
  const times = new Map(entries.map(([name]) => [name, []]));
  for (let round = 0; round < warmups + samples; round++) {
    for (let i = 0; i < entries.length; i++) {
      const [name, run] = entries[(round + i) % entries.length]; // rotate the order
      let result;
      const start = performance.now();
      for (let repeat = 0; repeat < repeats; repeat++) result = run(input);
      const elapsed = performance.now() - start;
      assert.deepEqual(result, input.expected, name);
      if (round >= warmups) times.get(name).push(elapsed / repeats);
    }
  }
  return entries.map(([name]) => {
    const sorted = times.get(name).sort((a, b) => a - b);
    const percentile = (p) => sorted[Math.ceil(p * sorted.length) - 1];
    return {
      lane: name,
      'median µs/vector': (percentile(0.5) * 1e3).toFixed(3),
      'p95 µs/vector': (percentile(0.95) * 1e3).toFixed(3),
      'median ns/rectangle': ((percentile(0.5) * 1e6) / input.merges.length).toFixed(1),
    };
  });
}

const describe = (bytes) =>
  `${bytes.length} bytes, sha256 ${createHash('sha256').update(bytes).digest('hex')}`;

const b2r = process.env.B2R_VERIFY || 'b2r';
const version = execFileSync(b2r, ['--version'], { encoding: 'utf8' }).trim();
assert.match(version, /^0\.5\./, 'set B2R_VERIFY to a b2r 0.5 executable');
const rustc = process.env.RUSTC || execFileSync(
  'rustup', ['which', '--toolchain', '1.94.0', 'rustc'], { encoding: 'utf8' },
).trim();
const kernel = join(worker, 'b2r/kernel.bend');
const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'ethercalc-bench-abi-'));

try {
  execFileSync(b2r, ['--structural', '--wasm', '--kernel', kernel, '--out', 'out'], {
    cwd: scratch, env: { ...process.env, RUSTC: rustc }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  const index = join(scratch, 'out/wasm/index.js');
  const inputs = sizes.map((size) => {
    const merges = syntheticMerges(size);
    return { merges, columns: toColumns(merges), expected: Float64Array.from(merges, oracle) };
  });
  const lanes = lanesOf(await import(pathToFileURL(index)));
  for (const input of inputs) {
    for (const [name, run] of Object.entries(lanes)) assert.deepEqual(run(input), input.expected, name);
  }
  await auditRoutes(index, inputs.at(-1));

  console.log(`Node ${process.version} · ${process.platform}/${process.arch} · ${cpus()[0].model}`);
  console.log(`b2r ${version} · ${execFileSync(rustc, ['-V'], { encoding: 'utf8' }).trim()}`);
  console.log(`kernel.bend: ${describe(readFileSync(kernel))}`);
  console.log(`Production sheet.wasm: ${describe(readFileSync(join(worker, 'b2r/sheet.wasm')))}`);
  console.log(`Generated index.wasm: ${describe(readFileSync(join(scratch, 'out/wasm/index.wasm')))}`);
  console.log(`Verified before timing: ${Object.keys(lanes).length} lanes equal the oracle row by row at ${sizes.join(', ')} rectangles; b2r routes audited.`);
  console.log(`Wall time per vector; median and p95 (nearest rank) of ${samples} samples after ${warmups} warmups.`);
  console.log('Local synthetic timings only: no threshold, and not Cloudflare CPU readings.');
  for (const input of inputs) {
    console.log(`\n${input.merges.length} rectangle(s) per vector`);
    console.table(measure(lanes, input));
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
