/**
 * Vitest `globalSetup` for the opt-in live suite (`pnpm test:live`).
 *
 * Without OPENCODE_LIVE=1 it does nothing: the suite reports as skipped.
 * With it, the prerequisites are hard requirements - the caller opted in, so
 * a missing CLI or a failed build is an error, not a skip:
 *   1. `opencode` on PATH;
 *   2. a fresh `dist/session-manager.js` (`pnpm build`), the file under test;
 *   3. no live server orphaned by an interrupted earlier run (reaped before
 *      and after, by command-line marker only - see SERVER_MARKER).
 */

import { buildBundle, LIVE, opencodeVersion, reapOrphanLiveServers } from "./helpers/live-server";

export async function setup(): Promise<void> {
  if (!LIVE) {
    console.info("[live] OPENCODE_LIVE is not 1: the live suite is skipped.");
    return;
  }
  const version = opencodeVersion();
  if (version === null) {
    throw new Error(
      "[live] OPENCODE_LIVE=1 but `opencode --version` failed: install the OpenCode CLI " +
        "(it must be on PATH), or unset OPENCODE_LIVE."
    );
  }
  console.info(`[live] opencode ${version}; building dist/session-manager.js`);
  buildBundle();
  await reapOrphanLiveServers();
}

export async function teardown(): Promise<void> {
  if (LIVE) await reapOrphanLiveServers();
}
