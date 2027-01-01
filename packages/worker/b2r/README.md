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

From the repository root, with Bend 2.0.41, bend2rattle 0.5.0, Node 24.13+
and Rust 1.94.0 including `wasm32-unknown-unknown`. Use the isolated
toolchain below for CI parity. The normal `b2r setup --antt` cache alone
does not include the full AnTT Mathlib tree.

```sh
vp run b2r:build    # update sheet.wasm after reviewing a kernel / ABI change
node --test scripts/check-sheet-abi.test.mjs scripts/verify-b2r.test.mjs
vp run b2r:check    # regenerate in scratch; compare bytes and both call paths
vp run b2r:prove    # prove source laws, then reject ten deliberate faults
vp run b2r:verify   # strict core, counterexamples and three backends
vp run b2r:sequences # zero-axiom list and counting laws
vp run b2r:mathlib  # isolated B2R only, separate trust policy below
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
macOS builder with Clang, `zstd`, `xz`, `curl` and `shasum`:

```sh
(
  set -eu
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT
  bash scripts/install-sheet-rust.sh "$scratch/rust"
  GITHUB_PATH="$scratch/path" RUNNER_TEMP="$scratch" bash scripts/install-b2r-toolchain.sh
  IFS= read -r tools < "$scratch/path"
  export B2R="$tools/b2r" BEND="$tools/bend" RUSTC="$scratch/rust/bin/rustc"
  unset B2R_VERIFY
  export SHEET_KERNEL_BASE="$(git merge-base HEAD origin/main)"
  vp run b2r:check
  vp run b2r:prove
  vp run b2r:verify
  vp run b2r:sequences
  vp run b2r:mathlib
  vp run b2r:native
)
```

The installers check archive hashes before use. The translator runs on
its own Bun, not the project's package manager. AnTT comes from the
Rattle revision in `antt.lock.json`, built with its pinned nightly and
locked Cargo dependencies. Rust 1.94.0 builds the shipping code. Explicit
`BEND`, `B2R` and `RUSTC` paths take precedence over local shims.

### Strict verification

CI builds and verifies with the same npm archive and its own Bun 1.4.4.
For a local comparison `B2R_VERIFY` can override `B2R` for `b2r:verify`
and `b2r:sequences` only. To keep a scalar verification receipt:

```sh
vp run b2r:verify --receipt /path/to/new-receipt.json
```

Omit `--receipt` to check without saving. The command uses a private scratch
directory and refuses an existing destination, including a symlink. It checks
the actual `kernel.bend` and `LAWS.bend.in` bytes, core attribution without
reader fallback, uncached AnTT proofs, the named refutations and every expected
answer across Bend C, the Rust projection and the generated Wasm. The receipt
identifies that comparison module, **not** the separately linked Worker
artifact. It is not signed: the verifier executable is trusted. The
independent byte-for-byte rebuild and static ABI checks remain mandatory.

The fixture includes every two-letter and single-letter column and at least
one case for each exported source function. For the original 30-law kernel
the single comparison contained 726 cases; the expanded 59-law kernel has
788 (adding protected-room wipe rules `roomWipeMode` and `wipeDeletesKey`).
The ten deliberate changes share their targets and counterexample
requirements with `b2r:prove` via `scripts/b2r-obligations.mjs`. The large
comparison and the original operand order in `pack` are intentional: do
not split the vector or rewrite the source inside the verification script.

With `B2R_VERIFY="$B2R"` and `RUSTC` set, run `node scripts/bench-sheet-abi.mjs`
to compare the production rectangle call with generated scalar, stock and
batch calls. The benchmark checks answers and dispatch before timing. Compare
the **object-to-columns** lane, not just the prebuilt column vectors, with
the Worker: workbook merges arrive as endpoint objects. Prepared vectors
can win while the full conversion loses. Do not switch the production ABI
on that evidence alone.

### Sequence models and AnTT Mathlib

`sequences.bend` imports the shipping kernel, not the other way round.
`Sequences.bend.in` supplies nine open goals. The receipt must name the
exact bytes of all three files. The fold sums costs in order and caps the
result at `cap + 1`, even for an empty list with an oversized starting
total. This does not allow commands to be reordered: a resize can change
the next charge. Other goals check the high-water mark, explicit cell
visits, runs of ODS rows with different widths, and column counts while
quoted. They model preclassified inputs, not a parser or a storage transaction.

`b2r:mathlib` checks an **AnTT** project, not a Lean build. It uses the
full Rattle archive pinned by the installer and the dependency builder
`setupAnTTDeps` shipped in that exact b2r package. It downloads only the
two `kernel.bend` files from SocialCalc commit
`f53ebcd160615463cedd9bb2dbc53f043335e00c`. For offline runs set
`SOCIALCALC_SOURCE` to a checkout with the same bytes. Both paths check
the two SHA-256 digests. These are proof inputs, not a change to the
SocialCalc package used by the Worker.

The check emits `ec`, `shape` and `spill` with strict core read-back,
mounts their actual `specs/Lib.antt`, and passes `--kernel` for each
crate to check it against a fresh translation. It does not ask Mathlib
to certify the projects' separate Bend law files.

* `Grid.antt` compares `gridFits` with `plan_rect` and `plan_rect_status`
  for positive dimensions and **common** row, column and area caps. The
  SocialCalc functions take column cap first. At a valid one-based anchor
  `(x,y)`, the remaining rectangle has `R + 1 - y` rows and `C + 1 - x`
  columns; the area cap is unchanged. This says nothing about differing
  default caps, invalid anchors, JS conversions or spill ownership.
* `Merge.antt` indexes occurrences by e.g. `(sheet index, merge index)`.
  The sum of the generated rectangle charges counts `(occurrence, cell)`
  pairs exactly. On one sheet, `A1:B2` twice plus `B2:C3` costs 12 visits
  but covers only 7 cells. The union cannot be larger than the charge and
  is equal for pairwise disjoint ranges. Use a separate union per sheet
  when counting distinct workbook positions.

Only this separate project permits `Prim.Axiom.ac`, `Prim.Axiom.lem`
and `coded.Choice.eps`, with native `nat`. The JSON report separates
allowed, used and reached axioms and lists native operations. The checked
project hash covers `antt-project.json` and every `.antt` source, not
dependencies. When changing a theorem review its statement and the
changed project, then update `projectHash` in `scripts/check-b2r-mathlib.mjs`
using the digest reported by `--expect-sha256`. Do not skip the pin.
The negative control changes the area test from `≤` to `<`, translates
again and requires a rejection in the grid proof itself.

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
  two-step arithmetic. `tiled_exact` rules out charging an extra cell
  even when both ranges are covered. A row of N cells pasted over a
  column of N cells costs N² if admitted.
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
holes, axioms, cached proofs and changes to the 59 required law names.
Natural-number primitives are trusted. Changing the paste rule to the
smaller span must refute both coverage claims. Counting just one row and
one column of a rectangle must refute `rectangle_exact`. Other controls
overcharge a paste, accept partial work, refuse an exact fit or make
repeated blank rows free. All must preserve the emitted law statements.
Failure to find a proof is not a counterexample. Arithmetic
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
