# Dependency patches

`bun install` / `vp install` applies these through `patchedDependencies` in
the root `package.json`. They are kept under `third-party/` because the
Dockerfile copies that directory before it installs and the npm tarball
includes it.

## miniflare

Puts `no_web_socket_compression` on Miniflare's entry Worker. Under
`wrangler dev` (`bin/ethercalc`) the listening socket belongs to that Worker,
so it negotiates WebSocket extensions for every upgrade on the port, and it
does so under its own hard-coded flags; the flag in `wrangler.toml` never
reaches it.

Bun says nothing when it skips a patch whose version is no longer installed,
so `scripts/vite-workflow.test.ts` looks at the installed copy. After a
Wrangler bump, make the patch again for the new version and delete the old
entry and file:

    bun patch miniflare@<version>
    # add the flag to SERVICE_ENTRY in node_modules/miniflare/dist/src/index.js
    bun patch --commit node_modules/miniflare --patches-dir third-party/patches
