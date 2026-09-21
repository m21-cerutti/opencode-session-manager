import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    'session-manager': 'src/plugin/index.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  // `@opencode-ai/*` is the host's own API: it must stay external so the plugin
  // shares the host's instance rather than bundling a second copy.
  //
  // This requires `@opencode-ai/plugin` >= 1.18.30. Up to 0.15.x its own
  // `dist/index.js` was `export * from "./tool"` - an extensionless ESM
  // re-export that Bun resolves but Node/Electron rejects with
  // ERR_MODULE_NOT_FOUND, which silently dropped the plugin on Desktop.
  // 1.18.x emits `export * from "./tool.js"`, so Node resolves it too.
  //
  // `better-sqlite3` and `node:sqlite` are not listed: both are pulled in
  // through createRequire at runtime (src/runtime/sqlite.ts), so the bundler
  // never sees them.
  external: [/^@opencode-ai\//],
  noExternal: ['jsonc-parser', 'zod'],
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
})
