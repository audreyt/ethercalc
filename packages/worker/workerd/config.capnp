# Standalone workerd config for self-hosted deployments that can't run
# `wrangler dev` — notably Sandstorm grains, whose sandbox blocks outbound
# network and breaks wrangler/miniflare's `setupCf` Cloudflare-metadata fetch.
#
# This config pins:
#   - The pre-bundled worker at `./worker/index.js` (produced by
#     `wrangler deploy --dry-run --outdir=workerd/worker/`).
#   - `assets/` served as a DiskDirectory at a side-service, wrapped into
#     the worker's `env.ASSETS` binding.
#   - `RoomDO` storage on localDisk (grain-local `/var/do-storage`).
#   - All env-var bindings that the worker reads at runtime.
#
# Launched via:
#   workerd serve config.capnp
#
# Override paths at runtime with `workerd serve ... -dassets=<path> \
# -ddo=<path>` to point the disk services at grain-local directories.

using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = .services,
  sockets = .sockets,
  # One isolate serves every room, and V8 keeps a single string table for it;
  # names that collide there turn its lookups quadratic. sandstorm.capnp
  # repeats both flags.
  #   - Seed the hashes anew in each process. With the seed that ships inside
  #     workerd, property keys that collide in SheetJS or SocialCalc can be
  #     worked out in advance.
  #   - Keep the string values JSON parsing yields (sheet titles, cell text)
  #     out of the table: a decimal one hashes to its value under any seed.
  v8Flags = ["--expose-gc", "--rehash-snapshot", "--json-parse-max-heuristically-internalized-strings=0"],
);

# Shared with sandstorm.capnp, which serves the same worker with the V8
# flags a Sandstorm grain needs. Keep this file's only Config constant
# `config`, so `workerd serve config.capnp` still needs no constant name.
const services :List(Workerd.Service) = [
  # Main worker. Exports RoomDO + default fetch handler.
  (name = "main", worker = .mainWorker),

  # Curated static-asset tree — the output of scripts/build-assets.ts.
  # Default points at the sibling `assets/` dir; override with
  # `workerd serve config.capnp -dassets=/path/to/assets` at runtime.
  (name = "assets", disk = (path = "assets", writable = false)),

  # Durable Object on-disk storage. One subdirectory per DO namespace
  # (keyed by uniqueKey), SQLite files per object. Default is grain-
  # local `do-storage/`; override with `-ddo=/var/do-storage`.
  (name = "do", disk = (path = "do-storage", writable = true)),

  # Internet service — left unbound. The worker never makes outbound
  # fetches (it's all local DO + assets under this standalone config), so no outbound HTTP
  # egress is needed.
];

const sockets :List(Workerd.Socket) = [
  (
    name = "http",
    address = "*:33411",
    http = (),
    service = "main",
  ),
];

const mainWorker :Workerd.Worker = (
  modules = [
    # Wrangler preserves the static import path for the computation kernel.
    (name = "worker.js", esModule = embed "worker/index.js"),
    (name = "sheet.wasm", wasm = embed "worker/sheet.wasm"),
  ],

  # Standalone workerd rejects dates newer than its baked-in release date.
  # Keep this at or below the workerd version pinned in bun.lock; Wrangler
  # may safely use a newer date because it clamps with a warning.
  compatibilityDate = "2026-07-14",
  # `no_web_socket_compression`: at this date workerd otherwise accepts any
  # client's permessage-deflate offer on `/_ws` and the legacy `/socket.io`
  # upgrade, and inflates a ~30 KB frame to as much as 32 MiB before RoomDO's
  # MAX_WS_FRAME_CHARS check can see its size. Keep in step with
  # wrangler.toml (scripts/vite-workflow.test.ts).
  compatibilityFlags = ["nodejs_compat", "no_web_socket_compression"],

  bindings = [
    # Per-room Durable Object. The wrangler.toml uniqueKey and class
    # name must match; we use the same `RoomDO` / empty-uniqueKey
    # pair so grains upgraded from an earlier capnp-based deploy keep
    # the same storage addressing.
    (name = "ROOM", durableObjectNamespace = "RoomDO"),

    # Phase A — singleton AuthDO (WebAuthn credentials + sessions).
    (name = "AUTH", durableObjectNamespace = "AuthDO"),

    # Static asset proxy. The worker calls `env.ASSETS.fetch(request)`
    # with pathnames like `/index.html`; workerd's DiskDirectory
    # service responds by reading files out of the mapped directory.
    # Content-Type is omitted by DiskDirectory — the worker's asset
    # routes set it explicitly where needed (see src/routes/assets.ts).
    (name = "ASSETS", service = "assets"),

    # URL base path. Docker/Helm expose the legacy `ETHERCALC_BASEPATH`
    # operator knob, while the Worker binding itself is `BASEPATH` to match
    # wrangler.toml and the legacy app's internal variable name.
    (name = "BASEPATH", fromEnvironment = "ETHERCALC_BASEPATH"),

    # `fromEnvironment` pulls the value from the workerd process env at
    # startup. The grain's run_grain.sh exports this before exec'ing
    # workerd; for non-Sandstorm self-host, the Dockerfile's CMD does.
    (name = "ETHERCALC_MIGRATE_TOKEN", fromEnvironment = "ETHERCALC_MIGRATE_TOKEN"),

    # Optional env vars, read from the process env. NOTE: a missing
    # env var arrives in the Worker as `null`, NOT an empty string
    # (verified with workerd 1.20260420.1) — worker code must guard
    # with truthiness / `!= null`, never `!== undefined`.
    (name = "ETHERCALC_KEY", fromEnvironment = "ETHERCALC_KEY"),
    (name = "ETHERCALC_DISABLE_ROOM_INDEX", fromEnvironment = "ETHERCALC_DISABLE_ROOM_INDEX"),
    (name = "ETHERCALC_CORS", fromEnvironment = "ETHERCALC_CORS"),
    (name = "ETHERCALC_EXPIRE", fromEnvironment = "ETHERCALC_EXPIRE"),
    (name = "ETHERCALC_RATELIMIT", fromEnvironment = "ETHERCALC_RATELIMIT"),
    (name = "ETHERCALC_ROOM_CREATE_LIMIT", fromEnvironment = "ETHERCALC_ROOM_CREATE_LIMIT"),
    # Must stay bound: left unset it reaches the Worker as `null`, and the
    # per-IP limiters then ignore `CF-Connecting-IP`, a header that nothing
    # in this config stops a client from sending (src/lib/rate-limit.ts).
    (name = "ETHERCALC_TRUST_CF_CONNECTING_IP", fromEnvironment = "ETHERCALC_TRUST_CF_CONNECTING_IP"),
    (name = "ETHERCALC_SANDSTORM", fromEnvironment = "ETHERCALC_SANDSTORM"),
    # Most rooms awake at once; see `durableObjectStorage` below. The
    # launchers (bin/workerd-entrypoint.sh, run_grain.sh) derive it from
    # `ulimit -n`. Unset, the Worker allows 282, which fits 1024 descriptors.
    (name = "ETHERCALC_LIVE_ROOM_LIMIT", fromEnvironment = "ETHERCALC_LIVE_ROOM_LIMIT"),
    # Every client connection is a descriptor of this process. This tells the
    # Worker to cut those a room no longer counts (src/lib/ws-lifeline.ts).
    (name = "ETHERCALC_SELF_HOSTED", text = "1"),
    (name = "DEVMODE", fromEnvironment = "DEVMODE"),

    # Phase A — passkey auth. All four must be set for `/_auth/*` to
    # light up; the RP ID / origin are WebAuthn trust anchors and must
    # match the URL users visit (e.g. ETHERCALC_RP_ID=sheets.example.com,
    # ETHERCALC_ORIGIN=https://sheets.example.com).
    (name = "ETHERCALC_AUTH", fromEnvironment = "ETHERCALC_AUTH"),
    (name = "ETHERCALC_RP_ID", fromEnvironment = "ETHERCALC_RP_ID"),
    (name = "ETHERCALC_RP_NAME", fromEnvironment = "ETHERCALC_RP_NAME"),
    (name = "ETHERCALC_ORIGIN", fromEnvironment = "ETHERCALC_ORIGIN"),

    # Default workbook room for a single-grain deployment. The root handler
    # opens fresh rooms and existing TOCs in the multi-sheet client while
    # preserving the classic client for existing ordinary rooms.
    (name = "ETHERCALC_DEFAULT_ROOM", fromEnvironment = "ETHERCALC_DEFAULT_ROOM"),
  ],

  durableObjectNamespaces = [
    (
      className = "RoomDO",
      # Must match wrangler.toml's uniqueKey or legacy grains lose
      # their existing DO storage on upgrade. EtherCalc's wrangler.toml
      # doesn't explicitly set one, so workerd defaults to the class
      # name hashed into a random-looking bytestring. We pin it so the
      # value is stable across rebuilds.
      uniqueKey = "ethercalc-roomdo-v1",
    ),
    (
      className = "AuthDO",
      # Stable storage addressing for the auth singleton (same rationale
      # as RoomDO above).
      uniqueKey = "ethercalc-authdo-v1",
    ),
  ],

  # On-disk storage for DO state. Points at the `do` service above;
  # workerd creates `<uniqueKey>/<objectId>.sqlite` under it.
  #
  # Every awake object keeps three descriptors open (`.sqlite`, `-wal`,
  # `-shm`) until it has been idle for ten seconds, and workerd exits when
  # `accept()` finds none left. The Worker therefore wakes at most
  # ETHERCALC_LIVE_ROOM_LIMIT rooms at a time (src/lib/live-rooms.ts); keep
  # three times that number well below the process's `ulimit -n`. Rooms set
  # no alarm of their own here, because workerd starts alarms without asking
  # the Worker (src/lib/housekeeping.ts).
  durableObjectStorage = (localDisk = "do"),
);
