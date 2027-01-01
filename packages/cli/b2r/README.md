# CLI bind and security policy kernel (`@ethercalc/cli`)

`kernel.bend` owns the pure CLI launch decisions for `bin/ethercalc`:

- `bindSource(hasFlag, hasEnv)`: explicit CLI flag (2) > non-empty inherited `ETHERCALC_*` env var (1) > built-in default (0). Closes ANT-2026-3ZZ63ODR.
- `portValid(port)`: admits TCP ports `0..65535` and rejects everything above `65535`.
- `shouldWarnKeyless(hasKey, isLoopback)`: emits the keyless public-bind warning iff no key is configured and the bind is non-loopback.
- `roomIndexDefault(hasDisableEnv, hasCors)`: closes the cross-room index by default under standalone `workerd` unless the operator already configured `ETHERCALC_DISABLE_ROOM_INDEX` or `ETHERCALC_CORS` / `--cors`.

`packages/cli/src/map.ts` imports the compiled `kernel.mjs` directly and has no second policy copy.

## Rebuild and verify

```sh
vp run b2r:cli   # checks kernel.bend, kernel.mjs, 11 laws, 5 mutants, 18 cases
bend packages/cli/b2r/kernel.bend --verdict
bend packages/cli/b2r/kernel.bend -o packages/cli/b2r/kernel.mjs
(cd packages/cli/b2r && b2r-0.5.0 verify kernel.bend --laws LAWS.bend \
  --proof antt --require-core --mutations mutants \
  --compare native,wasm,rust --cases cases.json \
  --receipt /tmp/cli-b2r-receipt.json)
```
