#!/bin/bash
#
# Sandstorm grain entrypoint for EtherCalc (TypeScript / Cloudflare
# rewrite). Invoked by `sandstorm-http-bridge 33411 -- ./run_grain.sh`
# as the continueCommand in sandstorm-pkgdef.capnp.
#
# Responsibilities:
#   1. Boot workerd on port 33411, persisting Durable Object state to
#      /var/do-storage (the grain's writable volume). We use workerd
#      directly (rather than `wrangler dev` + Miniflare) because
#      wrangler's startup fetches Cloudflare's metadata endpoint for
#      `setupCf`, which fails in Sandstorm grains (no outbound network
#      by default).
#   2. On the first boot after an upgrade from the legacy LiveScript
#      EtherCalc (appVersion ≤ 201910080), stream the previous dump
#      through `ethercalc migrate` so users keep their spreadsheets.
#   3. Run until Sandstorm signals exit, then shut the worker down
#      cleanly so DO storage gets a chance to flush.
#
# The one-shot migrator and its temporary workerd share a fresh bearer
# and talk over a loopback port that the bridge does not forward.
# Normal grain operation runs workerd without the bearer.
set -euo pipefail

# Resolve the app directory from the script's own path. Under
# `spk dev` this is the source tree on the dev machine; under a
# packaged grain (after `spk pack` + `spk install`) this resolves
# to /opt/app, Sandstorm's standard mount point.
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR"

# Each Sandstorm grain IS one workbook. The legacy client opened `/=sheet`,
# where `sheet` is the table-of-contents room and `sheet1` is its first
# worksheet. The root handler classifies `sheet`: migrated TOCs and fresh
# grains open with tabs, while an existing ordinary room stays single-sheet.
export ETHERCALC_DEFAULT_ROOM="sheet"
# SH-6: honour Sandstorm viewer vs editor roles via bridge headers.
export ETHERCALC_SANDSTORM="1"
# Keep writable home and temporary directories for the packaged
# migration runtime and other grain-local tools.
export HOME="/var/home"
export TMPDIR="/var/tmp"
mkdir -p "$HOME" "$TMPDIR" /var/do-storage

# Match the workerd package used by the standalone config. Other dev tools
# may install older workerd releases into the same node_modules tree.
WORKERD_BIN="$APP_DIR/node_modules/.bun/@cloudflare+workerd-linux-64@1.20260714.1/node_modules/@cloudflare/workerd-linux-64/bin/workerd"
if [ ! -x "$WORKERD_BIN" ]; then
  echo "run_grain: ERROR — workerd binary not found under node_modules" >&2
  echo "           run 'bun install' before packaging" >&2
  exit 127
fi

NODE_BIN="/usr/local/bin/node"
MIGRATOR="$APP_DIR/sandstorm-migrate.mjs"
if [ ! -x "$NODE_BIN" ] || [ ! -f "$MIGRATOR" ]; then
  echo "run_grain: ERROR — packaged migration runtime is missing" >&2
  exit 127
fi

# Every awake room holds three file descriptors (config.capnp:
# durableObjectStorage) and workerd exits when accept() finds none left.
# Take all the hard limit allows, then tell the Worker how many rooms fit:
# eight for every 29 descriptors. The rooms use 24 of those, the Worker
# grants WebSockets three more, and the last two cover workerd's own files
# and the requests in flight. At 1024 the WebSockets' part is larger than
# the number of connections deploy/nginx allows a single address.
ulimit -Sn "$(ulimit -Hn)" 2>/dev/null || true
if [ -z "${ETHERCALC_LIVE_ROOM_LIMIT:-}" ]; then
  nofile="$(ulimit -Sn)"
  if [ "$nofile" = "unlimited" ]; then nofile=1048576; fi
  export ETHERCALC_LIVE_ROOM_LIMIT="$(( nofile * 8 / 29 ))"
fi

WORKER_PID=""
# The migration worker stays off the bridge's 33411, so users cannot reach
# it and the bridge goes on waiting for its port until the data is seeded.
MIGRATE_ADDR="127.0.0.1:33412"

start_workerd() {
  local migrate_token="${1:-}"
  local -a extra_env=() extra_args=()
  if [ -n "$migrate_token" ]; then
    extra_env+=(ETHERCALC_MIGRATE_TOKEN="$migrate_token")
    extra_args+=(--socket-addr "http=$MIGRATE_ADDR")
  fi
  # sandstorm.capnp = config.capnp plus the V8 flags Sandstorm's seccomp
  # filter needs (see the comment in that file).
  env "${extra_env[@]}" \
    "$WORKERD_BIN" serve \
    "$APP_DIR/packages/worker/workerd/sandstorm.capnp" \
    -ddo="/var/do-storage" \
    -dassets="$APP_DIR/assets" \
    "${extra_args[@]}" \
    &
  WORKER_PID=$!
}

stop_workerd() {
  if [ -n "$WORKER_PID" ]; then
    kill -TERM "$WORKER_PID" 2>/dev/null || true
    # After SIGTERM workerd drains its connections before it exits, and an
    # idle WebSocket never drains: its peer decides when it closes. Give it
    # five seconds, then kill; acknowledged writes are already on disk.
    for _ in $(seq 1 50); do
      kill -0 "$WORKER_PID" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "$WORKER_PID" 2>/dev/null || true
    wait "$WORKER_PID" 2>/dev/null || true
    WORKER_PID=""
  fi
}

# Forward SIGTERM/SIGINT so DO storage flushes before the grain tears
# down. workerd traps SIGTERM cleanly and writes pending .sqlite pages.
trap 'stop_workerd; exit 0' TERM INT

wait_for_health() {
  for _ in $(seq 1 60); do
    if curl -sf "http://$MIGRATE_ADDR/_health" > /dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "run_grain: ERROR — workerd failed /_health within 60s" >&2
  return 1
}

# First-load migration from the legacy LiveScript EtherCalc. That
# version ran Node + the db.ls filesystem fallback (no Redis on
# Sandstorm), which wrote either:
#   /var/dump.json   — single-blob JSON of all legacy Redis keys
#   /var/dump/*.txt  — per-key text files (snapshot-* raw, audit-*
#                      with \n/\r/\\ escape encoding)
# We feed whichever shape we find into `ethercalc migrate`, which
# seeds the worker's DO storage with full fidelity (snapshot + audit
# from dir mode; snapshot + log + audit + chat + ecell + timestamps
# from JSON mode). A /var/.migrated sentinel prevents re-runs.
if [ ! -f /var/.migrated ]; then
  LEGACY_SOURCE=""
  if [ -f /var/dump.json ]; then
    LEGACY_SOURCE="file:///var/dump.json"
  elif [ -d /var/dump ]; then
    LEGACY_SOURCE="file:///var/dump"
  fi

  if [ -n "$LEGACY_SOURCE" ]; then
    MIGRATE_TOKEN="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
    if [ "${#MIGRATE_TOKEN}" -ne 64 ]; then
      echo "run_grain: ERROR — could not create migration bearer" >&2
      exit 1
    fi
    echo "run_grain: migrating legacy EtherCalc dump at $LEGACY_SOURCE" >&2
    start_workerd "$MIGRATE_TOKEN"
    wait_for_health
    if ETHERCALC_MIGRATE_TOKEN="$MIGRATE_TOKEN" "$NODE_BIN" "$MIGRATOR" \
        --source "$LEGACY_SOURCE" \
        --target "http://$MIGRATE_ADDR"; then
      echo "run_grain: legacy migration complete" >&2
      touch /var/.migrated
    else
      echo "run_grain: legacy migration FAILED — will retry on next boot" >&2
      stop_workerd
      exit 1
    fi
    stop_workerd
  else
    # Fresh grain, no legacy state. Mark sentinel so the /var probes
    # don't fire on every subsequent continueCommand invocation.
    touch /var/.migrated
  fi
fi

# Normal operation — migrate seed routes stay disarmed (SH-7).
start_workerd
wait $WORKER_PID
