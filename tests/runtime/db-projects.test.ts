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
      expect(listProjects().projects.map((project) => project.id)).toEqual([
        "prj_recent",
        "prj_older",
        "prj_mixed",
        "prj_idle",
      ]);
    });

    it("puts projects without sessions last, with a null lastActivity", () => {
      const { projects } = listProjects();
      const idle = projects[projects.length - 1];

      expect(idle.id).toBe("prj_idle");
      expect(idle.lastActivity).toBeNull();
    });

    it("derives lastActivity from the newest session of the project", () => {
      const recent = listProjects().projects.find((project) => project.id === "prj_recent");

      // MAX(time_updated) over ses_1 (T0+900k) and ses_2 (T0+100k).
      expect(recent?.lastActivity).toBe(T0 + 900_000);
    });

    it("returns the documented { id, path, lastActivity } shape", () => {
      for (const project of listProjects().projects) {
        expect(Object.keys(project).sort()).toEqual(["id", "lastActivity", "path"]);
        expect(typeof project.id).toBe("string");
        expect(typeof project.path).toBe("string");
        expect(
          project.lastActivity === null || typeof project.lastActivity === "number"
        ).toBe(true);
      }
    });

    it("exposes project.worktree as `path`", () => {
      expect(
        listProjects().projects.find((project) => project.id === "prj_recent")?.path
      ).toBe(PATHS.recent);
    });

    it("returns every project and a matching `total` when no options are given", () => {
      // The shape every pre-0.4.0 caller depends on: `resolveProjectScope`'s
      // existence check and the projectId->worktree lookups pass NO options and
      // must keep seeing the WHOLE table.
      const { projects, total } = listProjects();

      expect(projects).toHaveLength(4);
      expect(total).toBe(4);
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

// ---------------------------------------------------------------------------
// REGRESSION — `listProjects` pagination and `pathContains` (0.4.0 Defect C)
//
// The live `session_list_projects` call returned 663 projects / ~86 KB and blew
// the tool-output budget, most of it another plugin's temp test worktrees. The
// fix is SQL-side: a COUNT for `total`, `LIMIT ? OFFSET ?` for the page, and an
// opt-in `pathContains` substring filter.
//
// `pathContains` goes into a `LIKE ... ESCAPE '\'` pattern, so it has to be
// safe twice over: parameterised (no SQL injection) AND escaped (a caller's
// literal `%`, `_` or `\` must match itself, never act as a wildcard). Every
// row below exists to prove one of those, with a decoy that a wildcard would
// wrongly match.
// ---------------------------------------------------------------------------

/**
 * Worktrees crafted for the escaping proof. The `*_decoy` rows are what an
 * UNESCAPED pattern would additionally match: `%` matches any run of
 * characters, `_` matches exactly one.
 */
const FILTER_PATHS = {
  /** Contains a literal `%`. */
  percent: "/lp/100%-done/app",
  /** `%100%-done%` would match this too if `%` stayed a wildcard. */
  percentDecoy: "/lp/100ANYTHING-done/app",
  /** Contains a literal `_`. */
  underscore: "/lp/my_app/src",
  /** `%my_app%` would match this too if `_` stayed a wildcard. */
  underscoreDecoy: "/lp/myXapp/src",
  /** A verbatim Windows path: backslashes, which ARE the escape character. */
  windows: "C:\\Projects\\Win_App\\src",
  /** No special character at all. */
  plain: "/lp/plain/app",
} as const;

describe("listProjects pagination and pathContains", () => {
  let directory: string;
  let handle: Database.Database;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "session-manager-listprojects-"));
    const dbPath = join(directory, "projects.db");
    handle = new Database(dbPath);
    handle.exec(SCHEMA);

    const project = handle.prepare(
      `INSERT INTO project (id, worktree, time_created, time_updated) VALUES (?, ?, ?, ?)`
    );
    const session = handle.prepare(
      `INSERT INTO session (id, project_id, time_updated) VALUES (?, ?, ?)`
    );

    // Insert order is deliberately NOT the expected output order: activity is.
    const rows: Array<[id: string, worktree: string, activity: number | null]> = [
      ["prj_percent", FILTER_PATHS.percent, T0 + 600_000],
      ["prj_percent_decoy", FILTER_PATHS.percentDecoy, T0 + 500_000],
      ["prj_underscore", FILTER_PATHS.underscore, T0 + 400_000],
      ["prj_underscore_decoy", FILTER_PATHS.underscoreDecoy, T0 + 300_000],
      ["prj_windows", FILTER_PATHS.windows, T0 + 200_000],
      ["prj_plain", FILTER_PATHS.plain, null],
    ];

    for (const [id, worktree, activity] of rows) {
      project.run(id, worktree, T0, T0);
      if (activity !== null) {
        session.run(`ses_of_${id}`, id, activity);
      }
    }

    __setDb(asSqlDatabase(handle, dbPath));
  });

  afterAll(() => {
    __setDb(null);
    resetLogger();
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  });

  /** Ids of the page, in the order the query returned them. */
  const ids = (options?: Parameters<typeof listProjects>[0]): string[] =>
    listProjects(options).projects.map((project) => project.id);

  describe("pagination", () => {
    it("returns every project and total=6 with no options", () => {
      const { projects, total } = listProjects();

      expect(projects).toHaveLength(6);
      expect(total).toBe(6);
    });

    it("limits the page while keeping the activity order", () => {
      expect(ids({ limit: 2 })).toEqual(["prj_percent", "prj_percent_decoy"]);
    });

    it("pages with offset, without gaps or repeats", () => {
      const page1 = ids({ limit: 2, offset: 0 });
      const page2 = ids({ limit: 2, offset: 2 });
      const page3 = ids({ limit: 2, offset: 4 });

      expect(page2).toEqual(["prj_underscore", "prj_underscore_decoy"]);
      expect([...page1, ...page2, ...page3]).toEqual(ids());
    });

    it("treats a missing offset as 0", () => {
      expect(ids({ limit: 3 })).toEqual(ids({ limit: 3, offset: 0 }));
    });

    it("reports the FULL total on every page, not the page size", () => {
      expect(listProjects({ limit: 2, offset: 2 }).total).toBe(6);
      expect(listProjects({ limit: 2, offset: 2 }).projects).toHaveLength(2);
    });

    it("returns an empty page past the end, with the total intact", () => {
      const { projects, total } = listProjects({ limit: 2, offset: 100 });

      expect(projects).toEqual([]);
      expect(total).toBe(6);
    });

    it("keeps nulls last under a limit that reaches them", () => {
      expect(ids({ limit: 6 }).at(-1)).toBe("prj_plain");
      expect(listProjects({ limit: 6 }).projects.at(-1)?.lastActivity).toBeNull();
    });
  });

  describe("pathContains", () => {
    it("matches a plain substring", () => {
      expect(ids({ pathContains: "plain" })).toEqual(["prj_plain"]);
    });

    it("matches case-insensitively, both directions", () => {
      expect(ids({ pathContains: "PLAIN" })).toEqual(["prj_plain"]);
      expect(ids({ pathContains: "c:\\projects\\win_app" })).toEqual(["prj_windows"]);
    });

    it("counts matching rows BEFORE limit/offset", () => {
      const { projects, total } = listProjects({ pathContains: "/lp/", limit: 2 });

      // Five of the six live under /lp/; the Windows one does not.
      expect(total).toBe(5);
      expect(projects).toHaveLength(2);
    });

    it("treats a literal % as a character, not a wildcard", () => {
      // Unescaped, `%100%-done%` would drag in prj_percent_decoy as well.
      expect(ids({ pathContains: "100%-done" })).toEqual(["prj_percent"]);
      expect(listProjects({ pathContains: "100%-done" }).total).toBe(1);
    });

    it("treats a literal _ as a character, not a single-char wildcard", () => {
      // Unescaped, `%my_app%` would also match myXapp.
      expect(ids({ pathContains: "my_app" })).toEqual(["prj_underscore"]);
      expect(listProjects({ pathContains: "my_app" }).total).toBe(1);
    });

    it("matches a Windows path with backslashes unmodified", () => {
      // Both escaping passes at once: the backslashes are doubled (they ARE the
      // escape character) and the `_` is escaped, in that order.
      expect(ids({ pathContains: "Projects\\Win_App" })).toEqual(["prj_windows"]);
      expect(ids({ pathContains: FILTER_PATHS.windows })).toEqual(["prj_windows"]);
    });

    it("does not let a lone trailing backslash swallow the closing wildcard", () => {
      expect(ids({ pathContains: "C:\\Projects\\" })).toEqual(["prj_windows"]);
    });

    it("matches nothing for a substring no worktree has", () => {
      const { projects, total } = listProjects({ pathContains: "no-such-path" });

      expect(projects).toEqual([]);
      expect(total).toBe(0);
    });

    it("is parameterised: a SQL payload is data, not syntax", () => {
      for (const payload of [
        "' OR 1=1 --",
        "'; DROP TABLE project; --",
        '" OR "1"="1',
        "%' --",
      ]) {
        const { projects, total } = listProjects({ pathContains: payload });

        expect(projects, payload).toEqual([]);
        expect(total, payload).toBe(0);
      }

      // The table is still there and still complete.
      expect(listProjects().total).toBe(6);
    });

    it("combines with pagination", () => {
      const { projects, total } = listProjects({
        pathContains: "/lp/",
        limit: 2,
        offset: 4,
      });

      expect(total).toBe(5);
      expect(projects.map((project) => project.id)).toEqual(["prj_plain"]);
    });
  });
});
