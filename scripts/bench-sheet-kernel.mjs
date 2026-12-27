import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const usage = "Usage: vp exec bun --no-install scripts/bench-sheet-kernel.mjs <baseline-checkout>";
const warmup = 10;
const file = import.meta.path;

function delimited({ columns, separator, quoted }) {
  const rows = Array.from({ length: 600 }, (_, row) =>
    Array.from({ length: columns }, (_, col) => {
      const label = `item-${row}-${col}`;
      if (!quoted) return label;
      const lineBreak = col % 5 === 0 ? "\ncontinued" : "";
      return `"${label}${separator} revision ""OK""${lineBreak}"`;
    }).join(separator),
  );
  return new TextEncoder().encode(rows.join(quoted ? "\r\n" : "\n"));
}

async function workloads() {
  const lib = resolve("packages/worker/src/lib");
  const { DEFAULT_TEXT_IMPORT_LIMITS, enforceTextImportLimits, prepareAppendImportPlan } =
    await import(`${lib}/multi-sheet-import.ts`);
  const { countWorksheetMergedCells, ImportDimensionsTooLargeError } = await import(
    `${lib}/xlsx-import.ts`
  );
  const { isCommandBatchWithinLimits } = await import(`${lib}/command-limits.ts`);
  const { isSnapshotWithinSizeLimit, readSnapshot, snapshotEntries, SNAPSHOT_CHUNK_BYTES } =
    await import(`${lib}/snapshot-storage.ts`);
  const { deleteStorageKeysBatched, getStorageValuesBatched, putStorageEntriesBatched } =
    await import(`${lib}/storage-batch.ts`);

  const textCases = [
    { format: "csv", columns: 12, separator: ",", quoted: false },
    { format: "csv", columns: 32, separator: ",", quoted: true },
    { format: "tsv", columns: 32, separator: "\t", quoted: true },
  ].map((fixture) => {
    const bytes = delimited(fixture);
    const limits = { ...DEFAULT_TEXT_IMPORT_LIMITS, maxRows: 600, maxCols: fixture.columns };
    enforceTextImportLimits(bytes, fixture.format, limits);
    for (const tooSmall of [{ maxRows: 599 }, { maxCols: fixture.columns - 1 }]) {
      assert.throws(
        () => enforceTextImportLimits(bytes, fixture.format, { ...limits, ...tooSmall }),
        ImportDimensionsTooLargeError,
      );
    }
    const name = `${fixture.quoted ? "Quote-heavy" : "Ordinary"} ${fixture.format.toUpperCase()}`;
    return {
      name: `${name} (600×${fixture.columns}, ${bytes.length} B)`,
      samples: 100,
      run: () => enforceTextImportLimits(bytes, fixture.format),
      expected: undefined,
    };
  });

  // Supply a decoded workbook via the same seam as the import tests: measure
  // workbook budget accounting, not XLSX decompression or SocialCalc replay.
  const SheetNames = ["North", "South", "East", "West"];
  const Sheets = Object.fromEntries(
    SheetNames.map((name) => {
      const merges = Array.from({ length: 250 }, (_, i) => ({
        s: { r: 2 * i, c: 0 },
        e: { r: 2 * i + 1, c: 1 },
      }));
      return [name, { "!ref": "A1:B500", "!merges": merges, A1: { t: "s", v: name } }];
    }),
  );
  assert.equal(
    Object.values(Sheets).reduce((total, sheet) => total + countWorksheetMergedCells(sheet), 0),
    4_000,
  );
  const workbookBytes = new Uint8Array();
  const readWorkbook = () => ({ SheetNames, Sheets });

  const ceiling = { rows: 500, columns: 400 };
  const pasteCases = [
    ["Tiled paste at range budget", "copy A1:A1000\npaste A1:GQ1 all", undefined, true],
    ["Tiled paste over range budget", "copy A1:A1000\npaste A1:GR1 all", undefined, false],
    ["Paste ends at sheet ceiling", "copy A1:A2\npaste A499 all", ceiling, true],
    ["Paste grows past sheet ceiling", "copy A1:A2\npaste A500 all", ceiling, false],
  ].map(([name, commands, dimensions, expected]) => ({
    name,
    samples: 1_000,
    run: () => isCommandBatchWithinLimits(commands, dimensions),
    expected,
  }));

  const snapshot =
    Array.from(
      { length: 48_000 },
      (_, i) => `cell:A${i + 1}:t:Résumé 東京 🙂 - weekly inventory\n`,
    ).join("") + "sheet:c:1:r:48000\n";
  const snapshotBytes = Buffer.byteLength(snapshot);
  const chunks = snapshotEntries(snapshot);
  assert.equal(chunks["snapshot:meta"].bytes, snapshotBytes);
  const parts = Object.entries(chunks)
    .filter(([key]) => key.startsWith("snapshot:chunk:"))
    .map(([, value]) => value);
  assert.equal(parts.length, chunks["snapshot:meta"].chunks);
  assert.ok(parts.length > 1);
  assert.ok(
    parts.every((part) => part.isWellFormed() && Buffer.byteLength(part) <= SNAPSHOT_CHUNK_BYTES),
  );
  assert.equal(
    await readSnapshot({
      async get(key) {
        return typeof key === "string" ? chunks[key] : new Map(key.map((k) => [k, chunks[k]]));
      },
    }),
    snapshot,
  );

  const keys = Array.from({ length: 257 }, (_, i) => `key:${i}`);
  const entries = Object.fromEntries(keys.map((key, i) => [key, i]));
  async function storageRoundTrip() {
    const data = new Map();
    const batches = [];
    const storage = {
      async put(batch) {
        const pairs = Object.entries(batch);
        batches.push(pairs.length);
        for (const [key, value] of pairs) data.set(key, value);
      },
      async get(batch) {
        batches.push(batch.length);
        return new Map(batch.map((key) => [key, data.get(key)]));
      },
      async delete(batch) {
        batches.push(batch.length);
        for (const key of batch) data.delete(key);
      },
    };
    await putStorageEntriesBatched(storage, entries);
    const stored = await getStorageValuesBatched(storage, keys);
    await deleteStorageKeysBatched(storage, keys);
    return { batches, stored, remaining: data.size };
  }

  return [
    ...textCases,
    {
      name: "Workbook merge accounting (4 sheets × 250 merges)",
      samples: 500,
      run: () => prepareAppendImportPlan(workbookBytes, "xlsx", undefined, readWorkbook).count,
      expected: 4,
    },
    ...pasteCases,
    {
      name: `Snapshot UTF-8 size limit (${snapshotBytes} B)`,
      samples: 100,
      run: () => isSnapshotWithinSizeLimit(snapshot, null),
      expected: true,
    },
    {
      name: `Snapshot UTF-8 chunking (${snapshotBytes} B)`,
      samples: 100,
      run: () => snapshotEntries(snapshot)["snapshot:meta"].bytes,
      expected: snapshotBytes,
    },
    {
      name: "Storage put/get/delete (257 keys per operation)",
      samples: 500,
      run: storageRoundTrip,
      expected: {
        batches: [128, 128, 1, 128, 128, 1, 128, 128, 1],
        stored: new Map(Object.entries(entries)),
        remaining: 0,
      },
    },
  ];
}

async function measure({ name, samples, run, expected }) {
  assert.deepEqual(await run(), expected, name);
  for (let i = 0; i < warmup; i++) await run();
  const times = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    const result = run();
    if (result instanceof Promise) await result;
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const percentile = (p) => times[Math.ceil(p * times.length) - 1].toFixed(4);
  return {
    workload: name,
    calls: samples,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

async function compare(baseline) {
  const candidate = realpathSync(resolve(import.meta.dirname, ".."));
  assert.notEqual(baseline, candidate, "Baseline must be a separate checkout");
  console.log(`Bun ${Bun.version} · ${process.platform}/${process.arch}`);
  console.log(`Call latency in ms (nearest rank, ${warmup} warmups per workload).`);
  console.log("CPU and peak RSS cover the full child lifetime, including setup and warmup.");
  console.log("No network, real storage, or pass/fail latency threshold.");
  for (const [label, cwd] of [
    ["Baseline", baseline],
    ["Candidate", candidate],
  ]) {
    const git = (args) =>
      execFileSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8" }).trim();
    assert.equal(
      realpathSync(git(["rev-parse", "--show-toplevel"])),
      cwd,
      "Expected a checkout root",
    );
    const head = git(["rev-parse", "--short", "HEAD"]);
    const dirty = git(["status", "--porcelain", "--untracked-files=no"]);
    const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", file, "--child"], {
      cwd,
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    const [json, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    assert.equal(code, 0, `${label} benchmark child failed`);
    const { cpuTime, maxRSS } = child.resourceUsage();
    const ms = (us) => (Number(us) / 1_000).toFixed(1);
    console.log(`\n${label} ${head}${dirty ? " (tracked working-tree changes)" : ""}`);
    console.table(JSON.parse(json));
    console.log(
      `CPU ${ms(cpuTime.total)} ms (user ${ms(cpuTime.user)}, system ${ms(cpuTime.system)}); peak RSS ${(maxRSS / 1024 ** 2).toFixed(1)} MiB`,
    );
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--child") {
  const rows = [];
  for (const workload of await workloads()) rows.push(await measure(workload));
  console.log(JSON.stringify(rows));
} else if (args.length === 1 && args[0] === "--help") {
  console.log(usage);
} else if (args.length === 1 && !args[0].startsWith("-")) {
  await compare(realpathSync(args[0]));
} else {
  console.error(usage);
  process.exitCode = 2;
}
