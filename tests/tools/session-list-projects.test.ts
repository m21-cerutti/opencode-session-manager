/**
 * REGRESSION — `session_list_projects` pagination and filtering (0.4.0
 * Defect C), plus its per-call `currentProjectId` (Defect A).
 *
 * The live call returned 663 projects / ~86 KB, blew the tool-output budget and
 * spilled to a file; most rows were another plugin's throwaway temp worktrees.
 * The tool now pages (default 50) and can filter by path substring, and its
 * response carries `total` (matching rows BEFORE pagination) and `truncated`.
 *
 * The suite seeds MORE than one default page of projects on purpose: a default
 * that does not bite proves nothing.
 *
 * Cross-project is enabled here because this tool is gated on its own flag and
 * nothing else — it is cross-project by nature (see ADR-0004).
 */

import Database from "better-sqlite3";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { crossProjectDeniedMessage, resetSettingsCache } from "../../src/runtime/settings";
import { createFixture, PROJECT_PATHS, PROJECTS, toolContext, type Fixture } from "./fixture";

/** Epoch MILLISECONDS, like the real schema. */
const T0 = 1_700_000_000_000;

/** Extra projects to seed, chosen to exceed the default page of 50. */
const BULK_COUNT = 60;

/** The fixture already seeds prj_main, prj_other and prj_empty. */
const BASE_PROJECTS = 3;

const TOTAL_PROJECTS = BASE_PROJECTS + BULK_COUNT;

/** Substring every bulk worktree shares, and none of the three base ones do. */
const BULK_MARKER = "bulk-worktree";

/** A worktree carrying a literal `%`, to prove the LIKE escaping at tool level. */
const PERCENT_PATH = resolve("/slp/90%-idle/app");

/**
 * Seed `BULK_COUNT` extra projects (each with one session, so `lastActivity`
 * orders them deterministically) plus one `%`-bearing worktree, through a
 * second connection on the fixture DB.
 */
function seedProjects(dbPath: string): void {
  const handle = new Database(dbPath);
  try {
    const project = handle.prepare(
      `INSERT INTO project (id, worktree, time_created, time_updated) VALUES (?, ?, ?, ?)`
    );
    const session = handle.prepare(
      `INSERT INTO session (id, parent_id, project_id, workspace_id, title,
                            time_created, time_updated, time_archived, cost,
                            tokens_input, tokens_output, tokens_reasoning,
                            tokens_cache_read, tokens_cache_write)
       VALUES (?, NULL, ?, NULL, ?, ?, ?, NULL, 0, 0, 0, 0, 0, 0)`
    );

    for (let index = 0; index < BULK_COUNT - 1; index++) {
      const id = `prj_bulk_${String(index).padStart(3, "0")}`;
      const worktree = resolve(`/slp/${BULK_MARKER}-${String(index).padStart(3, "0")}`);
      project.run(id, worktree, T0, T0);
      // Descending activity, all OLDER than the three base projects, so the
      // base ones stay at the head of page 1 and the order is total.
      session.run(`ses_of_${id}`, id, `bulk ${index}`, T0, T0 - index * 1_000);
    }

    // The 60th bulk project: same marker, plus a literal `%` in its path.
    project.run("prj_percent", PERCENT_PATH, T0, T0);
    session.run("ses_of_prj_percent", "prj_percent", "percent", T0, T0 - 999_000);
  } finally {
    handle.close();
  }
}

describe("session_list_projects pagination and filtering", () => {
  let fixture: Fixture;

  const run = async (
    args: Record<string, unknown>,
    directory?: string
  ): Promise<Record<string, any>> =>
    JSON.parse(
      await fixture.tools.session_list_projects.execute(
        args,
        toolContext(directory ?? fixture)
      )
    );

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: {
        crossProject: { enabled: true, tools: { session_list_projects: true } },
      },
    });
    seedProjects(fixture.dbPath);

    // Settings are per-project, read from the CALLING directory: give
    // prj_other's worktree its own enabling config so a call made from there
    // gets past the gate. prj_empty's worktree deliberately gets none.
    mkdirSync(join(PROJECT_PATHS.other, ".opencode"), { recursive: true });
    writeFileSync(
      join(PROJECT_PATHS.other, ".opencode", "session-manager.jsonc"),
      JSON.stringify({
        crossProject: { enabled: true, tools: { session_list_projects: true } },
      }),
      "utf8"
    );
    resetSettingsCache();
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("default page", () => {
    it("returns 50 projects, not all 63, when no args are given", async () => {
      // The live failure: every project in one payload. Note the RAW `{}` —
      // the host applies no zod defaults, so the 50 comes from the tool.
      const output = await run({});

      expect(output.success).toBe(true);
      expect(output.projects).toHaveLength(50);
      expect(output.total).toBe(TOTAL_PROJECTS);
      expect(output.truncated).toBe(true);
    });

    it("keeps the documented { id, path, lastActivity } row shape", async () => {
      const output = await run({});

      for (const project of output.projects) {
        expect(Object.keys(project).sort()).toEqual(["id", "lastActivity", "path"]);
      }
    });

    it("orders most-recent-activity first", async () => {
      const output = await run({});
      const activity = output.projects.map((p: any) => p.lastActivity);

      for (let index = 1; index < activity.length; index++) {
        expect(activity[index]).toBeLessThanOrEqual(activity[index - 1]);
      }
      // prj_main (T0+900_000) is the most recently active seeded project.
      expect(output.projects[0].id).toBe(PROJECTS.main);
    });
  });

  describe("pagination", () => {
    it("pages with offset and closes truncated on the last page", async () => {
      const page2 = await run({ limit: 50, offset: 50 });

      expect(page2.projects).toHaveLength(TOTAL_PROJECTS - 50);
      expect(page2.total).toBe(TOTAL_PROJECTS);
      expect(page2.truncated).toBe(false);
    });

    it("covers every project across the two pages, with no repeats", async () => {
      const page1 = await run({ limit: 50, offset: 0 });
      const page2 = await run({ limit: 50, offset: 50 });

      const all = [...page1.projects, ...page2.projects].map((p: any) => p.id);

      expect(all).toHaveLength(TOTAL_PROJECTS);
      expect(new Set(all).size).toBe(TOTAL_PROJECTS);
    });

    it("reports truncated:false when the page covers everything", async () => {
      const output = await run({ limit: 1000 });

      expect(output.projects).toHaveLength(TOTAL_PROJECTS);
      expect(output.truncated).toBe(false);
    });

    it("puts the null-activity project last, never on an early page", async () => {
      const last = await run({ limit: 50, offset: 50 });

      expect(last.projects.at(-1).id).toBe(PROJECTS.empty);
      expect(last.projects.at(-1).lastActivity).toBeNull();
    });

    it("returns an empty page past the end, with the total intact", async () => {
      const output = await run({ limit: 10, offset: 500 });

      expect(output.projects).toEqual([]);
      expect(output.total).toBe(TOTAL_PROJECTS);
      expect(output.truncated).toBe(false);
    });
  });

  describe("pathContains", () => {
    it("filters the noise out and counts only the matches", async () => {
      const output = await run({ pathContains: BULK_MARKER, limit: 100 });

      expect(output.total).toBe(BULK_COUNT - 1);
      expect(output.projects).toHaveLength(BULK_COUNT - 1);
      expect(output.projects.every((p: any) => p.path.includes(BULK_MARKER))).toBe(true);
    });

    it("still pages a filtered result at the default 50", async () => {
      const output = await run({ pathContains: BULK_MARKER });

      expect(output.projects).toHaveLength(50);
      expect(output.total).toBe(BULK_COUNT - 1);
      expect(output.truncated).toBe(true);
    });

    it("reports the pre-pagination total alongside a short page", async () => {
      const output = await run({ pathContains: BULK_MARKER, limit: 5 });

      expect(output.projects).toHaveLength(5);
      expect(output.total).toBe(BULK_COUNT - 1);
      expect(output.truncated).toBe(true);
    });

    it("matches case-insensitively", async () => {
      const output = await run({ pathContains: BULK_MARKER.toUpperCase() });

      expect(output.total).toBe(BULK_COUNT - 1);
    });

    it("treats a literal % as a character, not a wildcard", async () => {
      const output = await run({ pathContains: "90%-idle" });

      expect(output.total).toBe(1);
      expect(output.projects.map((p: any) => p.id)).toEqual(["prj_percent"]);
    });

    it("returns an empty, successful result for a substring nothing matches", async () => {
      const output = await run({ pathContains: "no-project-lives-here" });

      expect(output.success).toBe(true);
      expect(output.projects).toEqual([]);
      expect(output.total).toBe(0);
      expect(output.truncated).toBe(false);
    });
  });

  describe("the CALLING directory drives the answer", () => {
    it("names the calling project as currentProjectId, per call", async () => {
      const fromMain = await run({}, fixture.directory);
      const fromOther = await run({}, PROJECT_PATHS.other);

      expect(fromMain.currentProjectId).toBe(PROJECTS.main);
      // The old code resolved this from the plugin's init directory, so BOTH
      // calls reported prj_main.
      expect(fromOther.currentProjectId).toBe(PROJECTS.other);
    });

    it("reads the cross-project gate from the CALLING project, not the launch one", async () => {
      // prj_empty's worktree has no session-manager.jsonc, so the gate is at
      // its default (denied) — even though the project the plugin booted in
      // enabled it. The old code read the launch project's settings and
      // answered this call in full.
      const output = await run({}, PROJECT_PATHS.empty);

      expect(output.success).toBe(false);
      expect(output.error).toBe(crossProjectDeniedMessage("session_list_projects"));
      expect(output.projects).toBeUndefined();
    });
  });
});
