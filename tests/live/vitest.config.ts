/**
 * Config for the opt-in live suite only: `pnpm test:live`, and it still skips
 * unless OPENCODE_LIVE=1. The default config (`vitest.config.ts`) excludes
 * `tests/live/**`, so `pnpm test` / `pnpm test:vitest` never run it.
 */

import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: {
    environment: "node",
    globals: true,
    include: ["tests/live/**/*.test.ts"],
    globalSetup: ["tests/live/global-setup.ts"],
    // One real server per file; files never overlap (worktree ADR 0003 note:
    // concurrent live runs interfere through shared global state).
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 180_000,
    server: {
      deps: {
        // Same reason as vitest.config.ts: extensionless ESM re-exports.
        inline: ["@opencode-ai/plugin"],
      },
    },
  },
});
