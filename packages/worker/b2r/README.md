# Sheet decisions shared by the Worker and native applications

Change `kernel.bend` once. A paste, for instance, covers the larger of
the destination and clipboard spans on each axis. `tiled` makes that
decision. `command-limits.ts` asks it before authorizing the work.
The host still parses commands and handles transactions.

The same module handles A1 arithmetic, inclusive ranges, merged-cell work,
legacy sheet and snapshot growth, command budgets, repeated rows, workbook
limits and delimited text transitions. It receives scalars (including
delimiter and lookahead codes), never cell strings, credentials or storage
handles. The Worker uses only `src/lib/sheet-core.ts` to interpret its
numeric exports. Storage batching stays in TypeScript: AuthDO uses it for
expired challenges and revocations, independently of the sheet engine.
`batchEnd` is still available to native consumers and checked in both ABIs.

## Rebuild and verify

From the repository root, with Bend 2.0.41, b2r 0.3.0 (`b2r setup --antt`),
Rust 1.94.0 including `wasm32-unknown-unknown` and the project toolchain:

```sh
vp run b2r:build    # update sheet.wasm after reviewing a kernel / ABI change
node --test scripts/check-sheet-abi.test.mjs scripts/verify-b2r.test.mjs
vp run b2r:check    # regenerate in scratch; compare bytes and both call paths
vp run b2r:prove    # prove source laws, then reject two deliberate faults
vp run b2r:native   # also link and run a native Rust consumer
vp run b2r:parity   # compare public Worker behavior to the pre-port TS rules
vp run build:assets
vp run @ethercalc/worker#test:coverage
vp run @ethercalc/worker#test:workers
bash scripts/check-workerd-bundle.sh
```

Only `b2r:build` writes the tracked module. Commit `sheet.wasm` with its
inputs. Normal application builds need no Bend tooling. Both Cloudflare
and standalone workerd supply a compiled module; Node reads the same bytes.
The standalone build explicitly selects `wrangler.toml` so a prior Vite
build cannot redirect the embedded import to a hashed asset name.

CI runs `.github/workflows/sheet-kernel.yml` without deployment secrets.
PRs compare against their base SHA, and publishing jobs wait for integrity
on the release revision. After the first PR run, require the reported
`sheet-kernel-integrity` check and code-owner review in branch protection.
`CODEOWNERS` alone requests review; it does not block merges.
Review `kernel.bend`, both Rust adapters, the
toolchain pins, host, ABI checker, law inventory and negative controls as
one trust boundary. Never accept a binary-only diff or regenerate the
tracked file in the verification job.

To reproduce the isolated tool installation on an x86-64 Linux or arm64
macOS builder with a C toolchain, `zstd`, `xz`, `curl` and `shasum`:

```sh
(
  set -eu
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  bash scripts/install-sheet-rust.sh "$scratch/rust"
  GITHUB_PATH="$scratch/path" RUNNER_TEMP="$scratch" bash scripts/install-b2r-toolchain.sh
  IFS= read -r tools < "$scratch/path"
  export B2R="$tools/b2r" BEND="$tools/bend" RUSTC="$scratch/rust/bin/rustc"
  export SHEET_KERNEL_BASE="$(git merge-base HEAD origin/main)"
  vp run b2r:check
  vp run b2r:prove
  vp run b2r:native
)
```

The installers check archive hashes before use. The translator runs on
its own Bun, not the project's package manager. AnTT comes from the
Rattle revision in `antt.lock.json`, built with its pinned nightly and
locked Cargo dependencies. Rust 1.94.0 builds the shipping code. Explicit
`BEND`, `B2R` and `RUSTC` paths take precedence over local shims.

### Additional b2r 0.5 verification

Use a trusted local 0.5 build with the binary product guard, adjacent-law
and native comparison fixes (`41ffafa`), Bun 1.4.4, Clang and the Rust target above.
Keep `B2R` on the release compiler; `B2R_VERIFY` selects only the verifier.
Run from the repository root under Node 24.13 or later:

```sh
export B2R_VERIFY=/absolute/path/to/b2r-0.5
export RUSTC="$(rustup which --toolchain 1.94.0 rustc)"
vp run b2r:verify --receipt /path/to/new-receipt.json
```

Omit `--receipt` to check without saving. The command uses a private scratch
directory and refuses an existing destination, including a symlink. It checks
the actual `kernel.bend` and `LAWS.bend.in` bytes, core attribution without
reader fallback, uncached AnTT proofs, the named refutations and every expected
answer across Bend C, the Rust projection and the generated Wasm. The receipt
identifies that comparison module, **not** the separately linked Worker
artifact. It is not signed and the executable supplied as `B2R_VERIFY` is
trusted. CI runs the verifier's rejection tests without fetching a development
compiler. This additional check does not replace the pinned release checks.

The fixture includes every two-letter and single-letter column and at least
one case for each exported source function. For the original 30-law kernel
the single comparison contained 726 cases; the expanded 48-law kernel has
776. The two deliberate changes share their targets and counterexample
requirements with `b2r:prove` via `scripts/b2r-obligations.mjs`. The large
comparison and the original operand order in `pack` are intentional: do
not split the vector or rewrite the source inside the verification script.

With the same `B2R_VERIFY` and `RUSTC`, run `node scripts/bench-sheet-abi.mjs`
to compare the production rectangle call with generated scalar, stock and
batch calls. The benchmark checks answers and dispatch before timing. Compare
the **object-to-columns** lane, not just the prebuilt column vectors, with
the Worker: workbook merges arrive as endpoint objects. Prepared vectors
can win while the full conversion loses. Do not switch the production ABI
on that evidence alone.

## Native consumers

The translator emits `wasm/kernel.rs`. `exports.rs` exposes only scalar
calls to those functions, avoiding an allocation per spreadsheet cell.
The native crate root is `checked.rs`, not the generated `kernel.rs`.
`kernel` is private. The facade accepts bounded coordinates, checks products
and returns `None` for invalid bytes, indices or unrepresentable results.
See `native.rs` for calls; callers still enforce sheet-specific policy.
`packages/worker/dist/libethercalc_core.rlib` is local to the build host,
not an npm payload. Use the same rustc and target to link it.

## What is checked at each boundary

* `planPaste` computes proposed dimensions and the entire range charge
  before committing either. `advanceBudget` keeps separate range and
  whole-sheet totals. A charge beyond the cap saturates at `cap + 1`;
  shrinking dimensions cannot refund work. `charge_split` proves the
  two-step arithmetic, not a theorem about parsing arbitrary commands.
* The text scanner finds delimiters in JS and carries state across them.
  It reads a six-event transition table from the kernel once per import.
  `text_columns_table_exact` and `text_field_table_exact` prove the two
  samples reconstruct the count for every natural input. Byte-boundary
  comparisons exercise the actual scanner against a resumable test reader.
  The Worker still checks the field limit before it clears a field.
* A repeated blank row costs one position per repetition. Overlapping
  merges each count in full. Workbook admission checks cumulative cells,
  merged positions, text and grid extent in that order. The host validates
  coordinates, decodes the archive and maps refusals to API errors.

## Where the guarantees stop

`LAWS.bend.in` is input to AnTT, not a Bend proof. `b2r:prove` refuses
holes, axioms, cached proofs and changes to the 48 required law names.
Natural-number primitives are trusted. Changing the paste rule to the
smaller span must refute both coverage claims. Counting just one row and
one column of a rectangle must refute `rectangle_exact`. Both variants
must preserve the exact emitted law statements. Arithmetic
round-trip alone is insufficient for columns: at zero-based index 702
the two-byte trick would round-trip an invalid first letter, so the host
uses it only through ZZ and the laws also check the ASCII bounds.

AnTT checks the translated specification, not rustc, the binary or the
host. Tests cover the scalar interface and real I/O. In particular the
host validates coordinates, preserves JS handling of very long workbook
addresses, and keeps command, workbook and formula limits distinct.
The static ABI check permits no imports or start function, checks scalar
signatures, and requires one unshared memory fixed at 17 pages (1,114,112
bytes). The host checks scalars before narrowing and accepts only the
success tag `1` for permissions. A failure during save validation discards
the mutated sheet. The historical `lemma/` model does not certify this binary.

## Resource and rollback rehearsal

Run `vp exec bun --no-install scripts/bench-sheet-kernel.mjs /path/to/baseline`
with dependencies installed in both checkouts. It compares latency, CPU and
peak RSS using fixed local fixtures. These are not Cloudflare CPU readings.
Before rollout repeat representative imports, pastes and saves on isolated
staging rooms, comparing p95/p99, CPU, memory, errors and refused writes.
For a storage rehearsal, start each version in turn against one disposable
workerd data directory. Write both single-key and chunked saves on the old
version, edit on the candidate, verify a refused command leaves the save
unchanged, then read and edit on the old version and reopen on the candidate.
No storage migration is part of this change.
