#!/usr/bin/env bash
#
# Produce a self-contained workerd deployable tree at
# packages/worker/workerd/. This is the artifact that Sandstorm's
# run_grain.sh launches via `workerd serve sandstorm.capnp` (config.capnp
# plus Sandstorm's V8 flags), bypassing
# wrangler dev's Cloudflare-metadata fetch (which fails in
# network-sandboxed grains).
#
# Output layout after this script runs:
#
#   packages/worker/workerd/
#     config.capnp              # static; checked in
#     worker/
#       index.js                # bundled worker (produced here)
#       sheet.wasm              # kernel module with its original name and bytes
#     assets/                   # symlink to ../../../assets — so
#                               # build:assets rebuilds land in place
#     do-storage/               # left empty; workerd creates per-DO
#                               # SQLite files on first boot
#
# The Sandstorm packager (`spk pack`) bundles everything under
# `packages/worker/workerd/` into the .spk; run_grain.sh points workerd
# at the path.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORKER_DIR="$REPO_ROOT/packages/worker"
OUT_DIR="$WORKER_DIR/workerd"
BUNDLE_DIR="$OUT_DIR/worker"

echo "==> Building worker bundle to $BUNDLE_DIR/"
mkdir -p "$OUT_DIR/do-storage"

# Ensure assets/ has been built. The TypeScript builder is idempotent; this
# compatibility wrapper path keeps older self-host workflows working.
if [ ! -d "$REPO_ROOT/assets" ] || [ -z "$(ls -A "$REPO_ROOT/assets" 2>/dev/null)" ]; then
  echo "==> assets/ empty; running scripts/build-assets.sh compatibility wrapper first"
  bash "$REPO_ROOT/scripts/build-assets.sh"
fi

# Symlink assets/ into the workerd tree so live rebuilds propagate.
# `spk pack` dereferences symlinks, so the .spk gets the real files.
if [ ! -L "$OUT_DIR/assets" ] && [ ! -e "$OUT_DIR/assets" ]; then
  ln -s "$REPO_ROOT/assets" "$OUT_DIR/assets"
fi

# Build in an empty directory so stale artifacts cannot satisfy the checks.
# Pin the source config: Vite's deploy redirect renames the Wasm module, but
# config.capnp embeds it under the stable name sheet.wasm.
cd "$WORKER_DIR"
rm -rf "$BUNDLE_DIR"
staged="$(mktemp -d "$OUT_DIR/.bundle.XXXXXX")"
trap 'rm -rf "$staged"' EXIT
wrangler=(vp exec wrangler)
if ! command -v vp >/dev/null 2>&1; then
  # The Docker image ships Bun, not Vite+.
  wrangler=(bunx wrangler)
fi
echo "==> Running wrangler deploy --config wrangler.toml --dry-run"
"${wrangler[@]}" deploy --config wrangler.toml --dry-run --outdir="$staged"

if [ ! -s "$staged/index.js" ]; then
  echo "ERROR: Wrangler did not emit index.js" >&2
  exit 1
fi
if ! cmp -s "$staged/sheet.wasm" b2r/sheet.wasm; then
  echo "ERROR: Wrangler's sheet.wasm is missing or differs from b2r/sheet.wasm" >&2
  exit 1
fi

rm -f "$staged/README.md"
if [ -z "${DEBUG_WORKERD:-}" ]; then
  rm -f "$staged/index.js.map"
fi
chmod 755 "$staged" # mktemp creates mode 0700, unreadable by the Docker runtime user.
mv "$staged" "$BUNDLE_DIR"

echo "==> Bundle ready:"
ls -la "$BUNDLE_DIR/"
echo
echo "==> To launch:"
echo "    cd $OUT_DIR"
echo "    workerd serve config.capnp"
