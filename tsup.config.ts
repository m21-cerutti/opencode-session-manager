import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    'session-manager': 'src/plugin/index.ts',
  },
  format: ['esm'],
  dts: true,
  sourcemap: true,
  splitting: false,
  external: ['@opencode-ai/sdk', '@opencode-ai/plugin'],
})
