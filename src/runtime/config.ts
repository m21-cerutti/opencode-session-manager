/**
 * Config driver: OpenCode database path detection + schema drift guard (N2).
 *
 * Path detection follows TODO.md D4: probe an ordered candidate list and take
 * the first path that exists. Do NOT branch on `process.platform` — the
 * previously assumed Windows location
 * (`%APPDATA%/ai.opencode.desktop/opencode.db`) does not exist; the Desktop app
 * uses the same `~/.local/share/opencode/opencode.db` file as the CLI. The
 * APPDATA candidate is kept last so a future layout change still resolves.
 */

import { homedir, platform } from "os";
import { join } from "path";
import { existsSync } from "fs";
import { logDebug, logError } from "./logger";
import type { SqlDatabase } from "./sqlite";

export interface Config {
  dbPath: string;
  platform: NodeJS.Platform;
  isWindows: boolean;
}

export interface DbPathCandidate {
  path: string;
  /** Where this candidate came from, for diagnostics. */
  source: string;
  exists: boolean;
}

/**
 * Ordered probe list (D4). First existing path wins.
 */
export function dbPathCandidates(): DbPathCandidate[] {
  const candidates: Array<{ path: string; source: string }> = [];

  const override = process.env.OPENCODE_DB;
  if (override) {
    candidates.push({ path: override, source: "OPENCODE_DB" });
  }

  candidates.push({
    path: join(homedir(), ".local", "share", "opencode", "opencode.db"),
    source: "~/.local/share/opencode",
  });

  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) {
    candidates.push({
      path: join(xdg, "opencode", "opencode.db"),
      source: "XDG_DATA_HOME",
    });
  }

  const appdata = process.env.APPDATA;
  if (appdata) {
    candidates.push({
      path: join(appdata, "ai.opencode.desktop", "opencode.db"),
      source: "APPDATA (legacy desktop layout)",
    });
  }

  return candidates.map((candidate) => ({
    ...candidate,
    exists: existsSync(candidate.path),
  }));
}

/**
 * Resolve the OpenCode database path.
 * Throws with the full probe list when nothing matches, so the user can see
 * exactly which locations were tried.
 */
export function detectDbPath(): string {
  const candidates = dbPathCandidates();
  const hit = candidates.find((candidate) => candidate.exists);

  if (hit) {
    logDebug("resolved opencode database", { path: hit.path, source: hit.source });
    return hit.path;
  }

  const tried = candidates
    .map((candidate) => `  - ${candidate.path} (${candidate.source})`)
    .join("\n");

  logError("opencode database not found", {
    candidates: candidates.map((candidate) => candidate.path).join(", "),
  });

  throw new Error(
    `OpenCode database not found. Tried:\n${tried}\n` +
      `Set OPENCODE_DB to the absolute path of opencode.db to override.`
  );
}

export function getConfig(): Config {
  const currentPlatform = platform();

  return {
    dbPath: detectDbPath(),
    platform: currentPlatform,
    isWindows: currentPlatform === "win32",
  };
}

export function validateDbExists(dbPath: string): boolean {
  return existsSync(dbPath);
}

/**
 * Columns this plugin reads, verified against OpenCode v1.18.31.
 * The guard only checks what we actually query — OpenCode is free to add
 * columns, and it frequently does.
 */
export const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  session: [
    "id",
    "title",
    "parent_id",
    "project_id",
    "time_created",
    "time_updated",
    "time_archived",
    "cost",
    "tokens_input",
    "tokens_output",
    "tokens_reasoning",
    "tokens_cache_read",
    "tokens_cache_write",
  ],
  message: ["id", "session_id", "time_created", "time_updated", "data"],
  part: ["id", "message_id", "session_id", "time_created", "data"],
  project: ["id", "worktree", "time_created", "time_updated"],
};

export interface SchemaDrift {
  /** Tables named in REQUIRED_COLUMNS that do not exist at all. */
  missingTables: string[];
  /** `table.column` entries that are absent. */
  missingColumns: string[];
}

function tableColumns(db: SqlDatabase, table: string): string[] {
  // `PRAGMA table_info` does not accept bound parameters; the table names are
  // our own constants, never user input.
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

/**
 * Compare the live schema against REQUIRED_COLUMNS.
 * Pure inspection — returns the drift instead of throwing, so callers can log
 * it, surface it, or escalate as they see fit.
 */
export function inspectSchema(db: SqlDatabase): SchemaDrift {
  const missingTables: string[] = [];
  const missingColumns: string[] = [];

  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const present = new Set(tableColumns(db, table));

    if (present.size === 0) {
      missingTables.push(table);
      continue;
    }

    for (const column of columns) {
      if (!present.has(column)) {
        missingColumns.push(`${table}.${column}`);
      }
    }
  }

  return { missingTables, missingColumns };
}

/**
 * Drift guard. Throws a message naming every missing table and column so a
 * schema change in OpenCode produces an actionable error instead of a
 * mysterious `no such column` deep inside a query.
 */
export function assertSchema(db: SqlDatabase): void {
  const drift = inspectSchema(db);

  if (drift.missingTables.length === 0 && drift.missingColumns.length === 0) {
    logDebug("schema drift guard passed", { path: db.path, driver: db.driver });
    return;
  }

  const details: string[] = [];
  if (drift.missingTables.length > 0) {
    details.push(`missing tables: ${drift.missingTables.join(", ")}`);
  }
  if (drift.missingColumns.length > 0) {
    details.push(`missing columns: ${drift.missingColumns.join(", ")}`);
  }

  logError("schema drift detected", {
    path: db.path,
    missingTables: drift.missingTables.join(", "),
    missingColumns: drift.missingColumns.join(", "),
  });

  throw new Error(
    `OpenCode database schema at ${db.path} is not compatible with this plugin ` +
      `(${details.join("; ")}). The plugin was verified against OpenCode v1.18.31.`
  );
}
