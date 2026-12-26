# Sheet decisions shared by the Worker and native applications

Change `kernel.bend` once. A paste, for instance, covers the larger of
the destination and clipboard spans on each axis. `tiled` makes that
decision. `command-limits.ts` asks it before authorizing the work.
The host still parses commands and handles transactions.

The same module handles A1 arithmetic, inclusive ranges, merged-cell work,
legacy sheet and snapshot growth, storage batch boundaries, and delimited
text import events and dimensions. This does not replace SocialCalc's
formula evaluator, the browser UI, the workbook codec or the HTTP server.

From the repository root, with Bend 2.0.41, b2r 0.3.0 (`b2r setup --antt`),
Rust 1.94.0 including `wasm32-unknown-unknown` and the project toolchain:

```sh
vp run b2r:build    # update sheet.wasm after reviewing a kernel / ABI change
vp run b2r:check    # regenerate in scratch; compare bytes and both call paths
vp run b2r:prove    # re-emit and check source laws, then a deliberate fault
vp run b2r:native   # also link and run a native Rust consumer
vp run @ethercalc/worker#test:coverage
vp run @ethercalc/worker#test:workers
```

Commit the generated `sheet.wasm` with the source. Normal builds need no
Bend tooling. Both Cloudflare and standalone workerd supply a compiled
module; Node loads the identical bytes. The standalone manifest depends
on Wrangler preserving `sheet.wasm` as the import name.

The translator emits `wasm/kernel.rs`. `exports.rs` exposes only scalar
calls to those functions, avoiding an allocation per spreadsheet cell.
The native build links that same generated Rust directly, without the
scalar adapter. It produces `packages/worker/dist/libethercalc_core.rlib`
for the build machine. Use the same rustc and target to link it, as in
`native.rs`. The optional `RUSTC` override must support the Wasm target;
changing compilers may change the bytes and fail the reproducibility gate.

## Where the guarantees stop

`LAWS.bend.in` is input to AnTT, not a Bend proof. `b2r:prove` refuses
holes, axioms and cached proofs. Natural-number primitives are trusted.
Changing the paste rule to the smaller span must refute both coverage
claims while preserving the exact emitted law statements. Arithmetic
round-trip alone is insufficient for columns: at zero-based index 702
the two-byte trick would round-trip an invalid first letter, so the host
uses it only through ZZ and the laws also check the ASCII bounds.

AnTT checks the translated specification, not rustc, the binary or the
host. Tests cover the scalar interface and real I/O. In particular the
host validates coordinates, preserves JS handling of very long workbook
addresses, and keeps command, workbook and formula limits distinct.
The independent historical `lemma/` model does not certify this binary.
