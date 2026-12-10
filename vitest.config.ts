import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/**/*.test.ts'],
    // TODO(SM.cleanup): tests/live/**, tests/tools/** and the two
    // tests/runtime/db-*.test.ts files are the retired V1 suites (SQLite
    // fixture DB, V1 SDK client, V1 live server). Delete them, then drop
    // them here. The V2 tool tests live in tests/v2/**. A V2 live suite
    // (OPENCODE_LIVE=1) is a follow-up (TODO.md Epic I).
    exclude: [
      'node_modules',
      'dist',
      'tests/live/**',
      'tests/tools/**',
      'tests/runtime/db-projects.test.ts',
      'tests/runtime/db-schema.test.ts',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
    },
  },
});
