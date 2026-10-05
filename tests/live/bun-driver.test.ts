/**
 * Opt-in LIVE test: the Bun branch of src/runtime/sqlite.ts.
 *
 * Vitest runs under Node and never takes the `bun:sqlite` branch, and on
 * opencode 1.18.31 (embedded Bun 1.3.14) the old `better-sqlite3` path aborted
 * the whole process with `NAPI FATAL ERROR`, which no try/catch can see. So
 * this spawns a REAL Bun on tests/live/bun-probe.ts, which imports the
 * project's own runtime sources (DB path probe + `openReadOnly`) and runs one
 * query.
 *
 * Which Bun: the one embedded in the `opencode` executable
 * (`BUN_BE_BUN=1 opencode <file.ts>` runs it as plain Bun), because that is
 * exactly what the CLI loads the plugin with. A standalone `bun` is the
 * fallback. Neither on PATH: the test is skipped and says why.
 *
 * Run: $env:OPENCODE_LIVE = "1"; pnpm test:live
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { LIVE, REPO_ROOT, stripAnsi } from "./helpers/live-server";

const PROBE = join(REPO_ROOT, "tests", "live", "bun-probe.ts");

interface BunRuntime {
  label: string;
  command: string;
  env: NodeJS.ProcessEnv;
}

function versionOf(command: string, env: NodeJS.ProcessEnv): string | null {
  const result = spawnSync(command, ["--version"], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
  if (result.error || result.status !== 0) return null;
  return stripAnsi(result.stdout ?? "").trim() || null;
}

/**
 * Embedded Bun when `BUN_BE_BUN=1` makes `opencode --version` report something
 * other than OpenCode's own version (proof the switch took effect), else a
 * standalone `bun`, else a reason string.
 */
function resolveBun(): { runtime: BunRuntime } | { skipReason: string } {
  const opencodeOwn = versionOf("opencode", {});
  const opencodeAsBun = versionOf("opencode", { BUN_BE_BUN: "1" });
  if (opencodeOwn !== null && opencodeAsBun !== null && opencodeAsBun !== opencodeOwn) {
    return {
      runtime: { label: `embedded Bun ${opencodeAsBun} (BUN_BE_BUN=1 opencode)`, command: "opencode", env: { BUN_BE_BUN: "1" } },
    };
  }
  const standalone = versionOf("bun", {});
  if (standalone !== null) {
    return { runtime: { label: `standalone Bun ${standalone}`, command: "bun", env: {} } };
  }
  return {
    skipReason:
      "no Bun available: `opencode` is not on PATH (or BUN_BE_BUN=1 did not turn it into Bun) and no standalone `bun` is on PATH",
  };
}

const resolved = LIVE ? resolveBun() : { skipReason: "OPENCODE_LIVE is not 1" };
if (LIVE && "skipReason" in resolved) console.warn(`[live][bun-driver] SKIPPED: ${resolved.skipReason}`);

describe.skipIf(!LIVE || "skipReason" in resolved)("live: sqlite driver under Bun", () => {
  test("openReadOnly picks bun:sqlite and queries the real DB without crashing the runtime", () => {
    if ("skipReason" in resolved) return; // unreachable: skipIf above
    const { runtime } = resolved;

    const result = spawnSync(runtime.command, [PROBE], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, ...runtime.env },
    });
    const output = stripAnsi(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    const line = output.split(/\r?\n/).find((l) => l.startsWith("BUN_PROBE_")) ?? "(no BUN_PROBE_ line)";
    console.info(`[live][bun-driver] ${runtime.label}: ${line}`);

    expect(output, "Bun crashed").not.toMatch(/panic\(|Bun has crashed/);
    expect(result.error, String(result.error)).toBeUndefined();
    expect(result.status, `probe exited non-zero:\n${output}`).toBe(0);
    expect(output).toMatch(/BUN_PROBE_OK bun=\S+ driver=bun:sqlite count=\d+/);
    expect(output).not.toContain("driver=better-sqlite3");
  });
});
