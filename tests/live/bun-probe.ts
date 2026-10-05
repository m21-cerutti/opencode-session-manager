/**
 * Bun-side probe for tests/live/bun-driver.test.ts. NOT a vitest test file
 * (no `.test.` in the name): it is executed BY Bun, as `bun <this file>`.
 *
 * Why it exists: vitest runs under Node and never takes the `bun:sqlite`
 * branch of src/runtime/sqlite.ts, and the built bundle does not export
 * `openReadOnly`. Bun runs `.ts` natively, so this imports the project's own
 * runtime sources directly and exercises exactly what the plugin runs under
 * the OpenCode CLI: DB path probe -> openReadOnly -> one query.
 *
 * Output contract (parsed by the test):
 *   BUN_PROBE_OK bun=<version> driver=<driver> count=<n>   exit 0
 *   BUN_PROBE_FAIL <message>                               exit 1
 */

import { detectDbPath } from "../../src/runtime/config";
import { openReadOnly } from "../../src/runtime/sqlite";

try {
  const dbPath = detectDbPath();
  const db = openReadOnly(dbPath);
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number } | undefined;
    if (row === undefined) throw new Error("SELECT COUNT(*) returned no row");
    console.log(`BUN_PROBE_OK bun=${process.versions.bun ?? "none"} driver=${db.driver} count=${row.n}`);
  } finally {
    db.close();
  }
  process.exit(0);
} catch (error) {
  console.log(`BUN_PROBE_FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
