# Packaging EtherCalc for Sandstorm

Sandstorm packaging for the TypeScript EtherCalc rewrite lives on `main`
alongside the worker:

  - `sandstorm-pkgdef.capnp` — the Sandstorm package definition
    (Cap'n Proto), signed with the EtherCalc app ID
    `a0n6hwm32zjsrzes8gnjg734dh6jwt7x83xdgytspe761pe2asw0`.
  - `DESCRIPTION.mkdn`, `CHANGELOG.mkdn` — App Market metadata embedded
    in the package definition.
  - `run_grain.sh` — the grain's boot script. On first boot it migrates
    any legacy `/var/dump*` content into the Worker's Durable Object
    storage, and only then starts standalone `workerd` on port 33411
    (the port sandstorm-http-bridge proxies).
  - `sandstorm-migrate.mjs` — bundled Node migration entrypoint produced
    by `scripts/build-sandstorm-migrate.sh`.
  - `sandstorm-files.list` — runtime dependency list traced with
    `spk dev --proc`.

## Building the .spk

On a machine with Sandstorm + `spk` installed:

    # 1. Ensure Bun, Node, and Vite+ are available. The grain uses
    #    `/usr/local/bin/node` for the one-shot migrator.
    curl -fsSL https://bun.sh/install | bash
    curl -fsSL https://vite.plus | bash
    export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
    node_source="$(readlink -f "$(command -v node)")"
    if [ "$node_source" != /usr/local/bin/node ]; then
      sudo install -m 0755 "$node_source" /usr/local/bin/node
    fi

    # 2. Install workspace deps (one-time).
    vp install

    # 3. Build the client assets, worker, and migration bundle.
    vp run build:assets
    bash scripts/build-workerd-bundle.sh
    bash scripts/build-sandstorm-migrate.sh

    # 4. Generate sandstorm-files.list by tracing a dev-mode run.
    spk dev --proc
    # Create a grain, poke around, stop; spk will write the file list.

    # 5. Build the signed package.
    spk pack ethercalc.spk
    spk verify ethercalc.spk

The resulting `ethercalc.spk` is the upgrade artifact for Sandstorm's
app market listing.

## Who publishes the `.spk`?

EtherCalc's Sandstorm app ID
(`a0n6hwm32zjsrzes8gnjg734dh6jwt7x83xdgytspe761pe2asw0`) is its
public key. An upgrade for existing grains must be signed with the
matching private key; this repository has no signing credential. The
[maintained Sandstorm package](https://github.com/sandstorm-org/ethercalc-sandstorm)
has separate packaging and release infrastructure. Coordinate an App
Market update with its current maintainer and key holder.

The Sandstorm package smoke workflow builds and tests a temporary-ID
`.spk` on an x86_64 runner, then retains the test package as a short-lived
CI artifact. It does not create an update for the existing App Market
listing. That requires the original app-ID private signing key, which is
held outside this repository.

Release checklist on a machine with Sandstorm + `spk` + the app private key:

1. Prepare the release branch, including `appVersion` /
   `appMarketingVersion` in `sandstorm-pkgdef.capnp`.
2. Install the Linux runtime dependencies and build from that branch.
3. Build assets, worker, and migration bundles with the commands above.
4. `spk dev --proc` to refresh `sandstorm-files.list`; exercise fresh
   and legacy grains, then review the generated file list. It must
   include both `packages/worker/workerd/worker/index.js` and
   `packages/worker/workerd/worker/sheet.wasm`. Omit the generated
   `assets/multi/assets/` filenames from the checked-in trace: `alwaysInclude`
   recursively packages `assets/` and the content hashes change across builds.
5. `spk pack ethercalc.spk` and `spk verify ethercalc.spk`.
6. Upload the SPK to a test server and exercise the packaged grain,
   including a restart and a legacy-grain upgrade. Coordinate App
   Market submission with the maintainer who holds the signing key. Tag
   the tested source commit before publishing the other release channels.

If `spk pack` fails with a signing/keyring error, the private key is not
on that machine — recover it from your Sandstorm key backup or the
machine that originally ran `spk init`, not from this repository.

## Legacy-grain migration path

Before this release, Sandstorm's EtherCalc ran the LiveScript codebase
with `OPENSHIFT_DATA_DIR=/var` and no Redis. Per-grain state lived in:

  - `/var/dump.json` — single-blob JSON, older layout.
  - `/var/dump/snapshot-<room>.txt` + `/var/dump/audit-<room>.txt` —
    directory layout, with `\\n`/`\\r`/`\\\\`-escaped audit lines.

On the first boot after upgrade, `run_grain.sh` detects either layout
and pipes it through `ethercalc migrate --source file:///var…` with a
temporary bearer. This is idempotent — re-running would just
overwrite each room with the same value — but we drop a
`/var/.migrated` sentinel to avoid paying the per-boot probe cost.

The grain root opens `/=sheet`: `sheet` is the workbook table-of-contents
room and its links identify the worksheet rooms (legacy grains normally use
`sheet1` for the first tab). Rewrite releases before issue #838 instead opened
`/sheet1` directly, hiding the tab bar. The root handler now classifies the
configured `sheet` room: migrated TOCs and fresh grains open with tabs. If
`sheet` is absent but a rewrite-era `sheet1` room exists, the root falls back
to `/sheet1` so the upgrade never hides user data. If a room check fails and
`sheet1` is not known to be absent, the root answers a retryable 503 rather
than pick a room blindly.

What carries over:

  - Directory layout → snapshots + audit logs (legacy keeps only these
    on disk; log/chat/ecell are in-memory only and lost across any
    Redis-unavailable restart).
  - JSON blob layout → everything (snapshots, logs, audit, chat, ecell,
    timestamps).

What does not carry over (either layout):

  - Cron triggers (`cron-list`, `cron-nextTriggerTime` — in-memory only
    in legacy).
  - socket.io session IDs (transport detail, not user data).

If `run_grain.sh` reports a migration failure, it does NOT drop the
sentinel, so the next grain boot retries. Check the grain log.

## Worker runtime inside the grain: standalone workerd

The grain runs `workerd` directly rather than `wrangler dev` +
Miniflare. Wrangler and Miniflare both make an outbound HTTP call to
`workers.cloudflare.com` during `setupCf` to fetch metadata; Sandstorm
grains have **no outbound network by default**, so that fetch hangs
and aborts with `Unexpected server response: 101` before the worker
ever binds to :33411. `workerd serve` skips that dance entirely — it
just loads the pre-bundled worker, the DO/asset configuration, and
listens.

### The bundle

`scripts/build-workerd-bundle.sh` produces a self-contained tree at
`packages/worker/workerd/`:

  - `config.capnp`  — Cap'n Proto config checked in; declares the
                       worker, bindings, DO namespace, HTTP socket.
  - `sandstorm.capnp` — the grain's config: `config.capnp`'s services,
                       sockets and V8 flags plus `--no-memory-protection-keys`.
                       Sandstorm's default seccomp filter allows
                       `pkey_alloc` but returns ENOSYS for
                       `pkey_mprotect`, so on CPUs with memory
                       protection keys V8 would trap (SIGTRAP, exit
                       133) at startup.
  - `worker/index.js` — bundled worker (built by
                       `wrangler deploy --config wrangler.toml --dry-run --outdir=…`
                       from `packages/worker/`).
  - `worker/sheet.wasm` — the separately embedded kernel module, byte
                         for byte the checked-in `packages/worker/b2r/sheet.wasm`.
  - `assets/`       — symlink to the repo-root `assets/` tree
                       (re-pointed at runtime via `-dassets=`).
  - `do-storage/`   — empty dir; workerd creates per-DO SQLite files
                       (re-pointed at runtime via `-ddo=`).

The explicit Wrangler config bypasses the deploy redirect left by
`vp build`, which would otherwise change the Wasm import name. The
script rebuilds the bundle from scratch and refuses to leave a bundle
if either output is missing or the Wasm bytes differ from the source.
On Linux or macOS, run `bash scripts/check-workerd-bundle.sh` to test
both build orders with standalone workerd in a disposable copy. The
check requires the repo toolchain but no Sandstorm or Docker daemon.

`run_grain.sh` finds the `workerd` binary under `node_modules/` (the
`@cloudflare/workerd-linux-64` package ships it), then runs:

```
workerd serve packages/worker/workerd/sandstorm.capnp \
    -ddo=/var/do-storage \
    -dassets=./assets
```

### Live-verified on a real Sandstorm grain (2026-04-22)

End-to-end upgrade test against `apps.sandstorm.io` legacy
v2017.02.21.0 on Ubuntu 24.04 x86_64:

  1. Legacy grain boots, writes `/var/dump.json` with cells
     `A1=HELLO-FROM-LEGACY-2017`, `B1=42`, `C1=preserve-me`, 3 log
     entries, 3 audit entries, 1 chat, 1 ecell, timestamps.
  2. `spk dev` swaps in the new app. Legacy grain is torn down;
     Sandstorm starts a fresh supervisor against the new pkgdef.
  3. New `run_grain.sh` boots workerd on :33411, hits `/_health` in
     <1s, detects `/var/dump.json`, invokes `ethercalc migrate`.
  4. Migrator seeds the worker's Durable Object storage:
     `migrated 1 rooms (1 snapshots, 3 log, 3 audit, 1 chat, 1 ecell)`.
  5. `/var/.migrated` sentinel dropped.
  6. Verified via `curl /_/sheet1` inside the grain's network
     namespace: all three cells preserved in the returned SocialCalc
     save. DO storage at `/var/do-storage/<uniqueKey>/<objId>.sqlite`
     contains `audit:`, `chat:`, `ecell:`, `log:`, `snapshot`, and
     `meta:updated_at` entries.

### Grain sandbox env vars (applied in run_grain.sh)

  - `HOME=/var/home` — writable home for grain-local tools.
  - `TMPDIR=/var/tmp` — writable temporary directory.

The migration bundle runs on the packaged Node runtime. The CI smoke
workflow installs a temporary-ID SPK and tests its grain without `/proc`.
An existing-grain upgrade still needs a package signed with the original
app key and a test against a legacy grain before App Market publication.

## Grain-local migrate token

When a grain contains legacy data, `run_grain.sh` creates a fresh bearer
for that migration attempt and gives it to the temporary worker and
migrator. The worker accepts the bearer on migration routes during that
attempt. That temporary worker listens on `127.0.0.1:33412`, a port the
bridge does not proxy, so users wait until the migration has finished
instead of reaching it. Normal grain operation starts without a
migration bearer, so the seed routes are disabled.
