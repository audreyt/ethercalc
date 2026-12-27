#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/ethercalc-workerd-check.XXXXXX")"
pid=
stop_workerd() {
  if [ -n "$pid" ]; then
    kill -KILL "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    pid=
  fi
}
trap 'stop_workerd; rm -rf "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Include tracked work and new Worker sources, not unrelated untracked
# documents, credentials or local build output from the developer's checkout.
mkdir "$scratch/repo"
(
  cd "$ROOT"
  {
    git ls-files -z --cached
    git ls-files -z --others --exclude-standard -- ':(glob)packages/worker/src/**/*.ts' scripts/web-jquery.ts
  } | tar -cf - --null -T -
) | tar -xf - -C "$scratch/repo"
cd "$scratch/repo"

# The root postinstall runs a separate production install outside Git checkouts.
export CI=true WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$scratch/wrangler.log"
vp install --frozen-lockfile --ignore-scripts
# Run Wrangler's platform binary directly; the Node wrapper does not pass fd 3.
workerd_deps="$(cd -P node_modules/wrangler && cd -P ../workerd && cd .. && pwd -P)"
native=("$workerd_deps"/@cloudflare/workerd-*/bin/workerd)
if [ "${#native[@]}" -ne 1 ] || [ ! -x "${native[0]}" ]; then
  echo "ERROR: expected one executable platform workerd under $workerd_deps" >&2
  exit 1
fi
workerd="${native[0]}"
out=packages/worker/workerd
bundle="$out/worker"
cp packages/worker/b2r/sheet.wasm "$scratch/expected.wasm"
for module in index.js sheet.wasm; do
  grep -Fxq "$bundle/$module" sandstorm-files.list
done
mkfifo "$scratch/ready"

check_boot() {
  local config="$1" ready port health
  "$workerd" compile --config-only "$config" > "$scratch/config.bin"
  "$workerd" serve --binary "$scratch/config.bin" --control-fd=3 \
    -s http=127.0.0.1:0 -ddo="$PWD/$out/do-storage" -dassets="$PWD/assets" \
    3>"$scratch/ready" >"$scratch/workerd.log" 2>&1 &
  pid=$!
  if ! read -r -t 30 ready < "$scratch/ready"; then
    echo "ERROR: workerd did not listen with $config" >&2
    >&2 cat "$scratch/workerd.log"
    exit 1
  fi
  port="$(printf '%s\n' "$ready" | sed -n 's/.*"port":[[:space:]]*\([0-9][0-9]*\).*/\1/p')"
  if [ -z "$port" ] ||
    ! health="$(curl --noproxy 127.0.0.1 -fsS --max-time 10 "http://127.0.0.1:$port/_health")" ||
    ! grep -Fq '"status":"ok"' <<< "$health"; then
    echo "ERROR: workerd failed the health check with $config" >&2
    >&2 cat "$scratch/workerd.log"
    exit 1
  fi
  stop_workerd
  echo "==> workerd compiled, loaded and served /_health with $config"
}

check_bundle() {
  bash scripts/build-workerd-bundle.sh
  cmp "$scratch/expected.wasm" "$bundle/sheet.wasm"
  check_boot "$out/config.capnp"
  check_boot "$out/sandstorm.capnp"
}

vp run build:assets
test ! -e packages/worker/.wrangler/deploy/config.json
echo '==> Checking standalone bundle before vp build'
check_bundle
cp "$bundle/index.js" "$scratch/clean-index.js"

vp build
test -s packages/worker/.wrangler/deploy/config.json
printf 'stale JS\n' > "$bundle/index.js"
printf 'stale Wasm\n' > "$bundle/sheet.wasm"
echo '==> Checking standalone bundle after vp build'
check_bundle
cmp "$scratch/clean-index.js" "$bundle/index.js"
echo '==> workerd bundle checks passed'
