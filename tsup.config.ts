import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    'session-manager': 'src/plugin/index.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  // `@opencode/*` and `effect` are provided by the OpenCode V2 host: a plugin
  // that bundles or loads its own copy is rejected at load time. They must
  // stay external so the plugin shares the host's instance.
  external: [/^@opencode\//, /^effect(\/|$)/],
  noExternal: ['jsonc-parser', 'zod'],
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
})
