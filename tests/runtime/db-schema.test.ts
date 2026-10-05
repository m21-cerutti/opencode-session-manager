/**
 * Schema-drift alarm against the REAL OpenCode database.
 *
 * Every other suite runs on a fixture. This one deliberately does not: it is
 * the only place that answers "does the database this plugin actually ships
 * against still look the way `REQUIRED_COLUMNS` claims?". OpenCode owns that
 * schema and can change it at any release; when it does, this suite fails with
 * the exact table/column that disappeared instead of a mystery `no such
 * column` deep inside a query at runtime.
 *
 * STRICTLY READ-ONLY:
 * - the handle comes from `openReadOnly` (better-sqlite3 `readonly: true`,
 *   node:sqlite `readOnly: true`), and a test below asserts those flags are
 *   still in the adapter's source;
 * - every statement issued here is a `SELECT` or a `PRAGMA`;
 * - no test ever writes, and none is allowed to.
 *
 * CI-SAFE: when no database is found on the machine (the normal case on a
 * build agent) the whole suite SKIPS. It never fails for a missing DB.
 * `$OPENCODE_DB` is honoured first, via the plugin's own probe list.
 */

import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { dbPathCandidates, inspectSchema, REQUIRED_COLUMNS } from "../../src/runtime/config";
import { __setDb, listProjects, listSessions } from "../../src/runtime/db";
import { resetLogger } from "../../src/runtime/logger";
import { openReadOnly, type SqlDatabase } from "../../src/runtime/sqlite";
import { asSqlDatabase, FIXTURE_SCHEMA } from "../tools/fixture";

/** First existing candidate from the plugin's own probe list, or null. */
const candidates = dbPathCandidates();
const dbPath = candidates.find((candidate) => candidate.exists)?.path ?? null;

if (dbPath === null) {
  // Not an error: no OpenCode install on this machine (CI). Make the reason
  // visible in the reporter output rather than silently reporting "0 tests".
  console.info(
    "[db-schema] SKIPPED: no OpenCode database found. Probed:\n" +
      candidates.map((c) => `  - ${c.path} (${c.source})`).join("\n") +
      "\n  Set OPENCODE_DB to run this schema-drift check."
  );
}

/** Columns the plugin reads by NAME, beyond the generic REQUIRED_COLUMNS sweep. */
const NAMED_READS: Array<{ table: string; column: string; usedBy: string }> = [
  { table: "session", column: "project_id", usedBy: "listSessions/searchSessions project filter" },
  { table: "session", column: "time_updated", usedBy: "listProjects MAX(s.time_updated)" },
  { table: "project", column: "id", usedBy: "listProjects / getProjectIdForDirectory" },
  { table: "project", column: "worktree", usedBy: "getProjectIdForDirectory path match" },
];

describe.skipIf(dbPath === null)("real OpenCode database schema", () => {
  let db: SqlDatabase;

  /** Column names of `table`, empty when the table does not exist. */
  const columnsOf = (table: string): string[] =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (row) => row.name
    );

  beforeAll(() => {
    // READ-ONLY handle; see the file header.
    db = openReadOnly(dbPath as string);
    // The query tests below exercise the shipped functions, which resolve
    // their handle through the runtime singleton.
    __setDb(db);
  });

  afterAll(() => {
    __setDb(null);
    resetLogger();
    db.close();
  });

  describe("adapter", () => {
    it("opens the database with one of the supported drivers", () => {
      expect(["better-sqlite3", "node:sqlite", "bun:sqlite"]).toContain(db.driver);
      expect(db.path).toBe(dbPath);
    });

    it("still opens read-only in every driver", () => {
      const source = readFileSync(resolve("src/runtime/sqlite.ts"), "utf8");

      expect(
        source,
        "src/runtime/sqlite.ts must keep better-sqlite3's `readonly: true` — " +
          "this plugin must never be able to write to OpenCode's database."
      ).toContain("readonly: true");
      expect(
        source,
        "src/runtime/sqlite.ts must keep node:sqlite's `readOnly: true` — " +
          "this plugin must never be able to write to OpenCode's database."
      ).toContain("readOnly: true");

      // The bun:sqlite opener (used under the Bun CLI) must be read-only too.
      const bunOpener = source.slice(
        source.indexOf("function openBunSqlite"),
        source.indexOf("function isBunRuntime")
      );
      expect(bunOpener).toContain("new Database(path, { readonly: true })");
    });
  });

  describe("REQUIRED_COLUMNS matches the live schema", () => {
    for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
      it(`table \`${table}\` exists`, () => {
        expect(
          columnsOf(table).length,
          `SCHEMA DRIFT: table \`${table}\` does not exist in ${dbPath}. ` +
            `OpenCode removed or renamed it. Update REQUIRED_COLUMNS in ` +
            `src/runtime/config.ts and every query in src/runtime/db.ts that reads it.`
        ).toBeGreaterThan(0);
      });

      it(`table \`${table}\` has every column in REQUIRED_COLUMNS`, () => {
        const present = new Set(columnsOf(table));
        const missing = required.filter((column) => !present.has(column));

        expect(
          missing,
          `SCHEMA DRIFT: ${missing.map((c) => `${table}.${c}`).join(", ")} ` +
            `missing from ${dbPath} (live columns: ${[...present].join(", ")}). ` +
            `Update REQUIRED_COLUMNS in src/runtime/config.ts and the queries ` +
            `in src/runtime/db.ts that read those columns.`
        ).toEqual([]);
      });
    }

    it("covers the four tables this plugin reads", () => {
      expect(Object.keys(REQUIRED_COLUMNS).sort()).toEqual([
        "message",
        "part",
        "project",
        "session",
      ]);
    });

    it.each(NAMED_READS)(
      "`$table`.`$column` is present ($usedBy)",
      ({ table, column, usedBy }) => {
        expect(
          columnsOf(table),
          `SCHEMA DRIFT: \`${table}.${column}\` is gone from ${dbPath}. ` +
            `It is read by ${usedBy} — that query must be rewritten.`
        ).toContain(column);
      }
    );

    it("passes the shipped drift guard with no missing tables or columns", () => {
      const drift = inspectSchema(db);

      expect(
        drift,
        `SCHEMA DRIFT against ${dbPath}: missing tables [${drift.missingTables.join(", ")}], ` +
          `missing columns [${drift.missingColumns.join(", ")}]. ` +
          `assertSchema() would refuse to initialise the plugin. ` +
          `Update REQUIRED_COLUMNS in src/runtime/config.ts.`
      ).toEqual({ missingTables: [], missingColumns: [] });
    });
  });

  describe("shipped read-only queries execute against the live schema", () => {
    it("listProjects() runs and returns the documented shape", () => {
      const { projects, total } = listProjects();

      expect(Array.isArray(projects)).toBe(true);
      expect(typeof total).toBe("number");
      expect(total).toBe(projects.length);

      for (const project of projects.slice(0, 25)) {
        expect(Object.keys(project).sort()).toEqual(["id", "lastActivity", "path"]);
        expect(typeof project.id).toBe("string");
        expect(typeof project.path).toBe("string");
        expect(
          project.lastActivity === null || typeof project.lastActivity === "number",
          `project ${project.id} has a non-numeric, non-null lastActivity`
        ).toBe(true);
      }
    });

    it("listProjects() orders by last activity, nulls last", () => {
      const activity = listProjects().projects.map((project) => project.lastActivity);
      const firstNull = activity.indexOf(null);

      if (firstNull !== -1) {
        expect(activity.slice(firstNull).every((value) => value === null)).toBe(true);
      }

      const dated = activity.filter((value): value is number => value !== null);
      for (let index = 1; index < dated.length; index++) {
        expect(dated[index]).toBeLessThanOrEqual(dated[index - 1] as number);
      }
    });

    it("the project-filtered listSessions() path runs and returns the documented shape", () => {
      const { projects } = listProjects();
      const withSessions = projects.find((project) => project.lastActivity !== null);

      // A brand-new install can have projects but no sessions; the query still
      // has to execute, so fall back to a project id that matches nothing.
      const projectId = withSessions?.id ?? "prj_no_such_project";
      const { sessions, total } = listSessions({ projectId, limit: 5 });

      expect(typeof total).toBe("number");
      expect(Array.isArray(sessions)).toBe(true);
      expect(sessions.length).toBeLessThanOrEqual(5);

      if (withSessions) {
        expect(total).toBeGreaterThan(0);
      }

      for (const item of sessions) {
        expect(typeof item.id).toBe("string");
        expect(typeof item.title).toBe("string");
        expect(new Date(item.created).toISOString()).toBe(item.created);
        expect(new Date(item.updated).toISOString()).toBe(item.updated);
        expect(typeof item.messageCount).toBe("number");
        expect(typeof item.tokens).toBe("number");
        expect(item.projectId).toBe(projectId);
      }
    });

    it("the unfiltered listSessions() path still runs", () => {
      const { sessions, total } = listSessions({ limit: 3 });

      expect(typeof total).toBe("number");
      expect(sessions.length).toBeLessThanOrEqual(3);
    });
  });
});

// ---------------------------------------------------------------------------
// `project.sandboxes` is OPTIONAL (linked-worktree resolution, B1/B2)
//
// Older OpenCode versions have no such column. `getProjectIdForDirectory` reads
// it only when `PRAGMA table_info(project)` lists it, so the drift guard must
// NOT demand it: requiring it would make `assertSchema` refuse to initialise
// the plugin on a database that works fine. Runs on throwaway in-memory
// databases, so it is not skipped on CI (unlike the real-database suite above).
// ---------------------------------------------------------------------------

describe("project.sandboxes is optional for the drift guard", () => {
  const withHandle = (dropSandboxes: boolean, check: (db: SqlDatabase) => void): void => {
    const handle = new Database(":memory:");
    try {
      handle.exec(FIXTURE_SCHEMA);
      if (dropSandboxes) {
        handle.exec(`ALTER TABLE project DROP COLUMN sandboxes`);
      }
      check(asSqlDatabase(handle, ":memory:"));
    } finally {
      handle.close();
    }
  };

  it("is not listed in REQUIRED_COLUMNS", () => {
    expect(REQUIRED_COLUMNS.project).not.toContain("sandboxes");
  });

  it("the guard reports no drift on a schema WITHOUT the column (older OpenCode)", () => {
    withHandle(true, (db) => {
      const columns = (db.prepare(`PRAGMA table_info(project)`).all() as Array<{ name: string }>).map(
        (row) => row.name
      );
      expect(columns).not.toContain("sandboxes");

      expect(inspectSchema(db)).toEqual({ missingTables: [], missingColumns: [] });
    });
  });

  it("the guard reports no drift on a schema WITH the column either", () => {
    withHandle(false, (db) => {
      const columns = (db.prepare(`PRAGMA table_info(project)`).all() as Array<{ name: string }>).map(
        (row) => row.name
      );
      expect(columns).toContain("sandboxes");

      expect(inspectSchema(db)).toEqual({ missingTables: [], missingColumns: [] });
    });
  });
});
