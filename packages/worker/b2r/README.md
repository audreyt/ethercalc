# Sheet decisions shared by the Worker and native applications

Change `kernel.bend` once. A paste, for instance, covers the larger of
the destination and clipboard spans on each axis. `tiled` makes that
decision. `command-limits.ts` asks it before authorizing the work.
The host still parses commands and handles transactions.

The same module handles A1 arithmetic, inclusive ranges, merged-cell work,
legacy sheet and snapshot growth, and delimited text import events and
dimensions. It never receives cell text, room names, credentials or storage
handles. The Worker uses only `src/lib/sheet-core.ts` to interpret its
numeric exports. Storage batching stays in TypeScript: AuthDO uses it for
expired challenges and revocations, independently of the sheet engine.
`batchEnd` is still available to native consumers and checked in both ABIs.

## Rebuild and verify

From the repository root, with Bend 2.0.41, b2r 0.3.0 (`b2r setup --antt`),
Rust 1.94.0 including `wasm32-unknown-unknown` and the project toolchain:

```sh
vp run b2r:build    # update sheet.wasm after reviewing a kernel / ABI change
node --test scripts/check-sheet-abi.test.mjs  # checkout-only ABI fault fixtures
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

## Native consumers

The translator emits `wasm/kernel.rs`. `exports.rs` exposes only scalar
calls to those functions, avoiding an allocation per spreadsheet cell.
The native crate root is `checked.rs`, not the generated `kernel.rs`.
`kernel` is private. The facade accepts bounded coordinates, checks products
and returns `None` for invalid bytes, indices or unrepresentable results.
See `native.rs` for calls; callers still enforce sheet-specific policy.
`packages/worker/dist/libethercalc_core.rlib` is local to the build host,
not an npm payload. Use the same rustc and target to link it.

## Where the guarantees stop

`LAWS.bend.in` is input to AnTT, not a Bend proof. `b2r:prove` refuses
holes, axioms, cached proofs and changes to the 30 required law names.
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
