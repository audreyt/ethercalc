import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vite-plus';

/**
 * Integration tests (in workerd). Covers Hono routing + DO wiring end-to-end.
 *
 * Coverage is intentionally NOT enforced here because neither `istanbul` nor
 * `v8` providers reliably track hits through the workerd bundle —
 * vitest-pool-workers runs tests in a separate runtime that neither
 * provider can instrument end-to-end. See AGENTS.md §5.2 for the split
 * strategy: pure logic lives in `src/handlers/**` and `src/lib/**` and is
 * covered by `vitest.node.config.ts` (vanilla Node environment, full
 * istanbul coverage). The 100% CI gate applies to that config.
 *
 * Pool-workers 0.14.x replaced `defineWorkersConfig({ poolOptions.workers })`
 * with the `cloudflareTest()` plugin pattern. Same options moved up under
 * the plugin call. See `dist/codemods/vitest-v3-to-v4.mjs` shipped with the
 * package.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      // Pool-workers 0.14.x dropped `singleWorker` / `isolatedStorage`.
      // Miniflare SQLite shm bug that motivated `isolatedStorage: false`
      // is moot — the worker rewrite no longer does worker.fetch → DO
      // → storage from a test context in the shape that tripped it.
      //
      // Don't point at wrangler.toml — its `[[rules]]` for `SocialCalc.js`
      // (needed by `wrangler deploy --dry-run`) ends up merged into
      // miniflare's modulesRules, which then mangles `?raw` imports via
      // `?mf_vitest_force=Text`. Supply the DO binding + entry script
      // directly instead.
      main: './src/index.ts',
      miniflare: {
        compatibilityDate: '2024-11-12',
        // lib/sheet-cache.ts needs `WeakRef`, which this date predates (default from 2025-05-05).
        compatibilityFlags: ['nodejs_compat', 'enable_weak_ref'],
        // Hand workerd the compiled module as Wrangler does, not Vite's
        // filesystem-based WebAssembly loader.
        modulesRules: [{ type: 'CompiledWasm', include: ['**/*.wasm'] }],
        durableObjects: {
          ROOM: { className: 'RoomDO', unsafeUniqueKey: 'RoomDO' },
        },
        // D1 binding (Phase 5.1).
        d1Databases: { DB: 'ethercalc_rooms' },
        // Assets binding (Phase 5.2).
        assets: {
          directory: '../../assets',
          binding: 'ASSETS',
        },
      },
    }),
  ],
  test: {
    // Explicit name: this config is aggregated as a Vitest project by the
    // root vite.config.mts alongside vitest.node.config.ts, which shares
    // this package's package.json name and would otherwise collide.
    name: 'worker:pool',
    include: ['test/**/*.test.ts'],
    exclude: ['test/**/*.node.test.ts'],
  },
});
