/**
 * Project queries in `src/runtime/db.ts` (Phase 3a).
 *
 * Covers the two functions the project-scoping layer is built on:
 * - `listProjects()`   — shape and ordering (most recent first, nulls last)
 * - `getProjectIdForDirectory()` — Windows-safe path matching
 *
 * Both run against a throwaway SQLite file seeded here, never the real
 * `opencode.db`.
 */

import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { __setDb, getProjectIdForDirectory, listProjects } from "../../src/runtime/db";
import { resetLogger } from "../../src/runtime/logger";
import { asSqlDatabase } from "../tools/fixture";

/** Epoch MILLISECONDS, like the real schema. */
const T0 = 1_700_000_000_000;

/**
 * `worktree` values, deliberately varied to exercise `normalizePathForCompare`:
 * - `recent`   plain absolute path
 * - `older`    stored WITH a trailing separator
 * - `mixed`    stored with POSIX separators (OpenCode writes these on Windows)
 * - `idle`     no sessions at all -> lastActivity null
 */
const PATHS = {
  recent: resolve("/db-projects/recent"),
  older: `${resolve("/db-projects/older")}${sep}`,
  mixed: "/db-projects/mixed",
  idle: resolve("/db-projects/idle"),
} as const;

const SCHEMA = `
CREATE TABLE project (
  id           TEXT PRIMARY KEY,
  worktree     TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL
);

CREATE TABLE session (
  id           TEXT PRIMARY KEY,
  project_id   TEXT,
  time_updated INTEGER NOT NULL
);
`;

describe("db project queries", () => {
  let directory: string;
  let handle: Database.Database;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "session-manager-projects-"));
    const dbPath = join(directory, "projects.db");
    handle = new Database(dbPath);
    handle.exec(SCHEMA);

    const project = handle.prepare(
      `INSERT INTO project (id, worktree, time_created, time_updated) VALUES (?, ?, ?, ?)`
    );
    project.run("prj_recent", PATHS.recent, T0, T0);
    project.run("prj_older", PATHS.older, T0, T0);
    project.run("prj_mixed", PATHS.mixed, T0, T0);
    project.run("prj_idle", PATHS.idle, T0, T0);

    const session = handle.prepare(
      `INSERT INTO session (id, project_id, time_updated) VALUES (?, ?, ?)`
    );
    session.run("ses_1", "prj_recent", T0 + 900_000);
    session.run("ses_2", "prj_recent", T0 + 100_000);
    session.run("ses_3", "prj_older", T0 + 500_000);
    session.run("ses_4", "prj_mixed", T0 + 300_000);
    // prj_idle deliberately has none.

    __setDb(asSqlDatabase(handle, dbPath));
  });

  afterAll(() => {
    __setDb(null);
    resetLogger();
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  });

  describe("listProjects", () => {
    it("orders by last activity, most recent first", () => {
      expect(listProjects().map((project) => project.id)).toEqual([
        "prj_recent",
        "prj_older",
        "prj_mixed",
        "prj_idle",
      ]);
    });

    it("puts projects without sessions last, with a null lastActivity", () => {
      const projects = listProjects();
      const idle = projects[projects.length - 1];

      expect(idle.id).toBe("prj_idle");
      expect(idle.lastActivity).toBeNull();
    });

    it("derives lastActivity from the newest session of the project", () => {
      const recent = listProjects().find((project) => project.id === "prj_recent");

      // MAX(time_updated) over ses_1 (T0+900k) and ses_2 (T0+100k).
      expect(recent?.lastActivity).toBe(T0 + 900_000);
    });

    it("returns the documented { id, path, lastActivity } shape", () => {
      for (const project of listProjects()) {
        expect(Object.keys(project).sort()).toEqual(["id", "lastActivity", "path"]);
        expect(typeof project.id).toBe("string");
        expect(typeof project.path).toBe("string");
        expect(
          project.lastActivity === null || typeof project.lastActivity === "number"
        ).toBe(true);
      }
    });

    it("exposes project.worktree as `path`", () => {
      expect(listProjects().find((project) => project.id === "prj_recent")?.path).toBe(
        PATHS.recent
      );
    });
  });

  describe("getProjectIdForDirectory", () => {
    it("matches an exact path", () => {
      expect(getProjectIdForDirectory(PATHS.recent)).toBe("prj_recent");
    });

    it("matches when the STORED path carries a trailing separator", () => {
      expect(getProjectIdForDirectory(resolve("/db-projects/older"))).toBe("prj_older");
    });

    it("matches when the QUERIED path carries a trailing separator", () => {
      expect(getProjectIdForDirectory(`${PATHS.recent}${sep}`)).toBe("prj_recent");
    });

    it("matches case-insensitively (Windows semantics)", () => {
      expect(getProjectIdForDirectory(PATHS.recent.toUpperCase())).toBe("prj_recent");
      expect(getProjectIdForDirectory(PATHS.recent.toLowerCase())).toBe("prj_recent");
    });

    it("matches a stored POSIX-separator path against a resolved one", () => {
      expect(getProjectIdForDirectory(resolve("/db-projects/mixed"))).toBe("prj_mixed");
    });

    it("returns null for a directory no project owns", () => {
      expect(getProjectIdForDirectory(resolve("/db-projects/not-a-project"))).toBeNull();
    });

    it("does not match a parent or child directory", () => {
      expect(getProjectIdForDirectory(resolve("/db-projects"))).toBeNull();
      expect(getProjectIdForDirectory(resolve("/db-projects/recent/src"))).toBeNull();
    });
  });
});
