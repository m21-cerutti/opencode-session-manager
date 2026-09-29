import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/**/*.test.ts'],
    // tests/live/** is the opt-in live suite: `pnpm test:live` with
    // OPENCODE_LIVE=1 (own config: tests/live/vitest.config.ts).
    exclude: ['node_modules', 'dist', 'tests/live/**'],
    server: {
      deps: {
        // @opencode-ai/plugin ships extensionless relative imports in its ESM
        // build ("./tool"), which Node cannot resolve. Let Vite transform it
        // so the tool tests can load the real plugin entry point.
        inline: ['@opencode-ai/plugin'],
      },
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
    },
  },
});
