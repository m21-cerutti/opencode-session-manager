/**
 * Project scoping (Phase 3a) — `resolveProjectScope`, `checkSessionInScope`,
 * the new current-project default of `session_list` / `session_search`, and
 * the gated `session_list_projects` tool.
 *
 * Four fixtures, each in its own `describe` so exactly one of them owns the
 * injected fixture DB at a time (the plugin keeps NO module-level directory:
 * every tool resolves its project from the call's own `ToolContext.directory`,
 * which `toolContext(fixture)` supplies):
 *
 *   A  current project resolvable, cross-project at its DEFAULTS (denied)
 *   B  current project resolvable, cross-project ENABLED for some tools
 *   C  current project UNRESOLVABLE -> documented unscoped fallback
 *   D  master switch on, the per-tool flag off
 *
 * No test touches the real opencode.db, nor the real global config file (the
 * fixture redirects HOME/USERPROFILE — see fixture.ts).
 */

import Database from "better-sqlite3";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { checkSessionInScope, resolveProjectScope } from "../../src/runtime/scope";
import { crossProjectDeniedMessage } from "../../src/runtime/settings";
import type { Session } from "../../src/runtime/types";
import {
  createFixture,
  PROJECT_PATHS,
  PROJECTS,
  SESSIONS,
  TITLES,
  toolContext,
  type Fixture,
} from "./fixture";

/** `session_list`'s zod defaults are applied by OpenCode, not by execute(). */
function listArgs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { limit: 20, offset: 0, sortBy: "updated", order: "desc", ...overrides };
}

/** `session_search`'s zod defaults, likewise. */
function searchArgs(
  query: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return { query, regex: false, fuzzy: true, scope: "both", limit: 50, ...overrides };
}

/** A `Session` stub — only the fields `checkSessionInScope` reads matter. */
function session(id: string, projectId?: string): Session {
  return {
    id,
    title: "stub",
    created: new Date(0).toISOString(),
    updated: new Date(0).toISOString(),
    archived: false,
    projectId,
    messageCount: 0,
    tokens: 0,
    cost: 0,
  };
}

const UNKNOWN_PROJECT = "prj_does_not_exist";

/** A session whose `project_id` is NULL — no project owns it. */
const ORPHAN = "ses_orphan";

/**
 * Add a session with `project_id IS NULL` through a second connection on the
 * fixture DB (the injected handle reads the same file). The seeded fixture has
 * no such row, and it is the one session the fail-closed guard must let
 * through: unattributable data cannot belong to "another project".
 */
function seedOrphanSession(dbPath: string, id: string): void {
  const handle = new Database(dbPath);
  try {
    handle
      .prepare(
        `INSERT INTO session (id, parent_id, project_id, workspace_id, title,
                              time_created, time_updated, time_archived, cost,
                              tokens_input, tokens_output, tokens_reasoning,
                              tokens_cache_read, tokens_cache_write)
         VALUES (?, NULL, NULL, NULL, 'Orphan session', 0, 0, NULL, 0, 0, 0, 0, 0, 0)`
      )
      .run(id);
  } finally {
    handle.close();
  }
}

/** `<project>/.opencode/exports` — `session_export`'s default target. */
function defaultExportDir(projectDirectory: string): string {
  return join(projectDirectory, ".opencode", "exports");
}

// ---------------------------------------------------------------------------
// A — current project resolvable, cross-project at its defaults (denied)
// ---------------------------------------------------------------------------

describe("project scoping (defaults: cross-project denied)", () => {
  let fixture: Fixture;

  const run = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("resolveProjectScope", () => {
    it("defaults to the current project when no projectId is given", () => {
      expect(resolveProjectScope("session_list", fixture.directory)).toEqual({
        ok: true,
        projectId: PROJECTS.main,
      });
    });

    it("allows the current project id passed explicitly", () => {
      expect(resolveProjectScope("session_list", fixture.directory, PROJECTS.main)).toEqual({
        ok: true,
        projectId: PROJECTS.main,
      });
    });

    it("denies a foreign project id with the canonical message", () => {
      expect(resolveProjectScope("session_list", fixture.directory, PROJECTS.other)).toEqual({
        ok: false,
        error: crossProjectDeniedMessage("session_list"),
      });
    });

    it("names the calling tool in the denial", () => {
      const result = resolveProjectScope("session_archive", fixture.directory, PROJECTS.other);

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error).toContain(
        'crossProject.tools.session_archive"'
      );
      expect(result.ok === false && result.error).toContain('"crossProject.enabled"');
    });

    it("denies an unknown project id too, without leaking whether it exists", () => {
      expect(resolveProjectScope("session_list", fixture.directory, UNKNOWN_PROJECT)).toEqual({
        ok: false,
        error: crossProjectDeniedMessage("session_list"),
      });
    });
  });

  describe("checkSessionInScope", () => {
    it("passes a session of the same project", () => {
      expect(
        checkSessionInScope(
          "session_export",
          fixture.directory,
          session(SESSIONS.alpha, PROJECTS.main),
          { projectId: PROJECTS.main }
        )
      ).toBeNull();
    });

    it("refuses a session of another project, naming project and both switches", () => {
      const message = checkSessionInScope(
        "session_export",
        fixture.directory,
        session(SESSIONS.gamma, PROJECTS.other),
        { projectId: PROJECTS.main }
      );

      expect(message).not.toBeNull();
      expect(message).toContain(SESSIONS.gamma);
      expect(message).toContain(PROJECTS.other);
      expect(message).toContain(PROJECTS.main);
      expect(message).toContain(`projectId: "${PROJECTS.other}"`);
      expect(message).toContain("crossProject.enabled");
      expect(message).toContain("crossProject.tools.session_export");
    });

    it("does not block a session whose project is unknown", () => {
      expect(
        checkSessionInScope(
          "session_export",
          fixture.directory,
          session(SESSIONS.alpha, undefined),
          { projectId: PROJECTS.main }
        )
      ).toBeNull();
    });
  });

  describe("session_list", () => {
    it("defaults to the current project, hiding other projects' sessions", async () => {
      const output = await run("session_list", listArgs());

      expect(output.total).toBe(3);
      expect(output.sessions.map((s: any) => s.id).sort()).toEqual(
        [SESSIONS.alpha, SESSIONS.beta, SESSIONS.child].sort()
      );
      expect(output.sessions.map((s: any) => s.id)).not.toContain(SESSIONS.gamma);
    });

    it("does not flag `unscoped` when the scope resolved", async () => {
      const output = await run("session_list", listArgs());

      expect(output.unscoped).toBeUndefined();
    });

    it("refuses a foreign projectId", async () => {
      const output = await run("session_list", listArgs({ projectId: PROJECTS.other }));

      expect(output.error).toBe(crossProjectDeniedMessage("session_list"));
      expect(output.sessions).toEqual([]);
      expect(output.total).toBe(0);
    });
  });

  describe("session_search", () => {
    it("defaults to the current project, hiding other projects' hits", async () => {
      const output = await run("session_search", searchArgs("research"));

      expect(output.totalSessions).toBe(0);
      expect(output.sessions).toEqual([]);
    });

    it("still finds hits inside the current project, without the `unscoped` flag", async () => {
      const output = await run("session_search", searchArgs("Nightly"));

      expect(output.totalSessions).toBe(1);
      expect(output.sessions[0].id).toBe(SESSIONS.alpha);
      expect(output.unscoped).toBeUndefined();
    });

    it("refuses a foreign projectId", async () => {
      const output = await run(
        "session_search",
        searchArgs("research", { projectId: PROJECTS.other })
      );

      expect(output.error).toBe(crossProjectDeniedMessage("session_search"));
      expect(output.sessions).toEqual([]);
    });
  });

  describe("sessionId-scoped tools", () => {
    it("session_export refuses a session owned by another project", async () => {
      const output = await run("session_export", {
        sessionId: SESSIONS.gamma,
        format: "markdown",
        includeMetadata: true,
      });

      expect(output.success).toBe(false);
      expect(output.error).toContain(`Session ${SESSIONS.gamma} belongs to project`);
      expect(output.error).toContain(PROJECTS.other);
      expect(output.error).toContain("crossProject.tools.session_export");
    });

    it("session_analyze refuses it too, naming its own flag", async () => {
      const output = await run("session_analyze", { sessionId: SESSIONS.gamma });

      expect(output.success).toBe(false);
      expect(output.error).toContain("crossProject.tools.session_analyze");
    });

    it("still serves a session of the current project", async () => {
      const output = await run("session_read_transcript", { sessionId: SESSIONS.alpha });

      expect(output.success).toBe(true);
      expect(output.messageCount).toBe(2);
    });
  });

  describe("session_list_projects", () => {
    it("is denied while the master switch is off", async () => {
      const output = await run("session_list_projects", {});

      expect(output.success).toBe(false);
      expect(output.error).toBe(crossProjectDeniedMessage("session_list_projects"));
      expect(output.projects).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// B — cross-project enabled for a subset of tools
// ---------------------------------------------------------------------------

describe("project scoping (cross-project enabled for some tools)", () => {
  let fixture: Fixture;

  const run = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: {
        crossProject: {
          enabled: true,
          tools: {
            session_list: true,
            session_search: true,
            session_export: true,
            session_list_projects: true,
            // session_analyze deliberately left at its `false` default.
          },
        },
      },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("resolveProjectScope", () => {
    it("allows a foreign project id for an enabled tool", () => {
      expect(resolveProjectScope("session_list", fixture.directory, PROJECTS.other)).toEqual({
        ok: true,
        projectId: PROJECTS.other,
        crossProject: true,
      });
    });

    it("still denies a tool whose own flag is off", () => {
      expect(resolveProjectScope("session_analyze", fixture.directory, PROJECTS.other)).toEqual({
        ok: false,
        error: crossProjectDeniedMessage("session_analyze"),
      });
    });

    it("reports an unknown project id once access is granted", () => {
      expect(resolveProjectScope("session_list", fixture.directory, UNKNOWN_PROJECT)).toEqual({
        ok: false,
        error: `Unknown project id: ${UNKNOWN_PROJECT}`,
      });
    });

    it("still defaults to the current project when no projectId is given", () => {
      expect(resolveProjectScope("session_list", fixture.directory)).toEqual({
        ok: true,
        projectId: PROJECTS.main,
      });
    });
  });

  describe("session_list", () => {
    it("switches the filter to the requested project", async () => {
      const output = await run("session_list", listArgs({ projectId: PROJECTS.other }));

      expect(output.error).toBeUndefined();
      expect(output.total).toBe(1);
      expect(output.sessions.map((s: any) => s.id)).toEqual([SESSIONS.gamma]);
    });

    it("returns nothing for a project that has no sessions", async () => {
      const output = await run("session_list", listArgs({ projectId: PROJECTS.empty }));

      expect(output.total).toBe(0);
      expect(output.sessions).toEqual([]);
    });
  });

  describe("session_search", () => {
    it("switches the filter to the requested project", async () => {
      const output = await run(
        "session_search",
        searchArgs("research", { projectId: PROJECTS.other })
      );

      expect(output.totalSessions).toBe(1);
      expect(output.sessions[0].id).toBe(SESSIONS.gamma);
      expect(output.sessions[0].title).toBe(TITLES.gamma);
    });
  });

  describe("sessionId-scoped tools", () => {
    it("session_export reaches a foreign session when told which project", async () => {
      const output = await run("session_export", {
        sessionId: SESSIONS.gamma,
        format: "json",
        includeMetadata: true,
        projectId: PROJECTS.other,
      });

      expect(output.success).toBe(true);
      expect(JSON.parse(output.content).metadata.id).toBe(SESSIONS.gamma);
    });

    it("session_export still refuses it without the projectId argument", async () => {
      const output = await run("session_export", {
        sessionId: SESSIONS.gamma,
        format: "json",
        includeMetadata: true,
      });

      expect(output.success).toBe(false);
      expect(output.error).toContain("belongs to project");
    });
  });

  describe("session_list_projects", () => {
    it("returns every project plus the current one", async () => {
      const output = await run("session_list_projects", {});

      expect(output.success).toBe(true);
      expect(output.currentProjectId).toBe(PROJECTS.main);
      expect(output.projects.map((p: any) => p.id).sort()).toEqual(
        [PROJECTS.main, PROJECTS.other, PROJECTS.empty].sort()
      );
    });

    it("returns the documented { id, path, lastActivity } shape", async () => {
      const output = await run("session_list_projects", {});

      for (const project of output.projects) {
        expect(Object.keys(project).sort()).toEqual(["id", "lastActivity", "path"]);
        expect(typeof project.id).toBe("string");
        expect(typeof project.path).toBe("string");
      }
    });

    it("reports lastActivity as null for a project with no sessions", async () => {
      const output = await run("session_list_projects", {});
      const empty = output.projects.find((p: any) => p.id === PROJECTS.empty);

      expect(empty.lastActivity).toBeNull();
      // Nulls sort last.
      expect(output.projects[output.projects.length - 1].id).toBe(PROJECTS.empty);
    });

    it("reports the current project's path as its worktree", async () => {
      const output = await run("session_list_projects", {});
      const current = output.projects.find((p: any) => p.id === PROJECTS.main);

      expect(current.path).toBe(fixture.directory);
    });
  });
});

// ---------------------------------------------------------------------------
// C — current project unresolvable (finding H1): the fallback is NOT a
//     permission. Aggregate tools stay unscoped and say so; every
//     `sessionId`-scoped tool fails closed on an attributable session.
// ---------------------------------------------------------------------------

describe("project scoping (current project unresolvable)", () => {
  let fixture: Fixture;

  const run = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(fixture)));

  /** `<project>/.opencode/exports` — where a fallback export would land. */
  const exportDir = (): string => join(fixture.directory, ".opencode", "exports");

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: false });
    // A session no project owns: `session.project_id IS NULL`.
    seedOrphanSession(fixture.dbPath, ORPHAN);
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("falls back to an unscoped result, marked as such, instead of failing", () => {
    expect(resolveProjectScope("session_list", fixture.directory)).toEqual({
      ok: true,
      projectId: null,
      unscoped: true,
    });
  });

  it("logs a warning about the fallback", () => {
    resolveProjectScope("session_list", fixture.directory);

    const messages = fixture.logs.map((entry) => entry.message);
    expect(messages).toContain(
      "current project id unresolved; falling back to unscoped behaviour"
    );
  });

  describe("checkSessionInScope fails closed", () => {
    it("refuses a session that names an owning project", () => {
      const message = checkSessionInScope(
        "session_export",
        fixture.directory,
        session(SESSIONS.gamma, PROJECTS.other),
        { projectId: null }
      );

      expect(message).not.toBeNull();
      expect(message).toContain(SESSIONS.gamma);
      expect(message).toContain(PROJECTS.other);
    });

    it("refuses the current project's own sessions too — it cannot prove they are", () => {
      // The whole point: under the fallback `prj_main` is no more provable than
      // `prj_other`, so neither may pass.
      expect(
        checkSessionInScope(
          "session_delete",
          fixture.directory,
          session(SESSIONS.alpha, PROJECTS.main),
          { projectId: null }
        )
      ).not.toBeNull();
    });

    it("blames the unresolvable directory, not a missing switch", () => {
      const message = checkSessionInScope(
        "session_export",
        fixture.directory,
        session(SESSIONS.gamma, PROJECTS.other),
        { projectId: null }
      );

      expect(message).toContain("the current project could not be resolved from");
      expect(message).toContain(fixture.directory);
      // Both ways forward, in that order of preference.
      expect(message).toContain("Run the tool from a directory OpenCode has indexed");
      expect(message).toContain(`projectId: "${PROJECTS.other}"`);
      expect(message).toContain("crossProject.enabled");
      expect(message).toContain("crossProject.tools.session_export");
      // NOT the ordinary cross-project mismatch text.
      expect(message).not.toContain("not the resolved scope");
    });

    it("names the calling tool in the refusal", () => {
      const message = checkSessionInScope(
        "session_analyze",
        fixture.directory,
        session(SESSIONS.gamma, PROJECTS.other),
        { projectId: null }
      );

      expect(message).toContain("Refusing session_analyze on session");
      expect(message).toContain("crossProject.tools.session_analyze");
    });

    it("still passes a session with no project_id: nobody's data to leak", () => {
      expect(
        checkSessionInScope("session_export", fixture.directory, session(ORPHAN, undefined), {
          projectId: null,
        })
      ).toBeNull();
    });
  });

  describe("aggregate tools keep the fallback, stamped", () => {
    it("session_list returns sessions from every project and flags `unscoped`", async () => {
      const output = await run("session_list", listArgs());

      expect(output.error).toBeUndefined();
      expect(output.unscoped).toBe(true);
      // 4 seeded + the orphan added by this suite.
      expect(output.total).toBe(5);
      expect(output.sessions.map((s: any) => s.id)).toContain(SESSIONS.gamma);
    });

    it("session_search searches every project and flags `unscoped`", async () => {
      const output = await run("session_search", searchArgs("research"));

      expect(output.unscoped).toBe(true);
      expect(output.sessions.map((s: any) => s.id)).toEqual([SESSIONS.gamma]);
    });

    it("session_handoff still creates in the current directory, flagged `unscoped`", async () => {
      const output = await run("session_handoff", { title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.unscoped).toBe(true);
      // No project id could be resolved, so none is reported.
      expect(output.projectId).toBeUndefined();
      expect(fixture.created.at(-1)?.query?.directory).toBe(fixture.directory);
    });
  });

  describe("sessionId-scoped tools fail closed", () => {
    it("session_export refuses a foreign session, writes no file, creates no directory", async () => {
      const output = await run("session_export", {
        sessionId: SESSIONS.gamma,
        format: "json",
        includeMetadata: true,
      });

      expect(output.success).toBe(false);
      expect(output.error).toContain("the current project could not be resolved from");
      expect(output.path).toBeUndefined();
      expect(output.content).toBeUndefined();
      expect(existsSync(exportDir())).toBe(false);
      expect(existsSync(defaultExportDir(PROJECT_PATHS.other))).toBe(false);
    });

    it("session_delete refuses a foreign session and never reaches the SDK", async () => {
      const output = await run("session_delete", {
        sessionId: SESSIONS.gamma,
        force: true,
      });

      expect(output.success).toBe(false);
      expect(output.error).toContain("Refusing session_delete on session");
      expect(output.error).toContain("the current project could not be resolved from");
      expect(fixture.deleted).toEqual([]);
    });

    it("session_delete refuses BEFORE the force check, so force:true is irrelevant", async () => {
      const unforced = await run("session_delete", { sessionId: SESSIONS.gamma });

      expect(unforced.success).toBe(false);
      expect(unforced.error).toContain("the current project could not be resolved from");
      expect(unforced.error).not.toContain("force:true");
      expect(fixture.deleted).toEqual([]);
    });

    it("refuses every read-only sessionId-scoped tool as well", async () => {
      for (const tool of [
        "session_analyze",
        "session_read_transcript",
        "session_archive",
        "session_unarchive",
      ]) {
        const output = await run(tool, { sessionId: SESSIONS.gamma });

        expect(output.success, tool).toBe(false);
        expect(output.error, tool).toContain(`Refusing ${tool} on session`);
        expect(output.transcript, tool).toBeUndefined();
      }
      // Nothing was archived either: the index file was never created.
      expect(
        existsSync(join(fixture.directory, ".opencode", "session-archive.json"))
      ).toBe(false);
    });

    it("still serves a session with no project_id", async () => {
      const output = await run("session_read_transcript", { sessionId: ORPHAN });

      expect(output.success).toBe(true);
      expect(output.totalMessages).toBe(0);
    });
  });

  it("still denies an explicit foreign projectId", async () => {
    // With no current project there is nothing to compare against, so the
    // request is treated as cross-project and stays gated.
    const output = await run("session_list", listArgs({ projectId: PROJECTS.other }));

    expect(output.error).toBe(crossProjectDeniedMessage("session_list"));
  });
});

// ---------------------------------------------------------------------------
// D — master switch on, per-tool flag off
// ---------------------------------------------------------------------------

describe("project scoping (master switch on, per-tool flag off)", () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: {
        crossProject: { enabled: true, tools: { session_list_projects: false } },
      },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("session_list_projects is denied by its own flag alone", async () => {
    const output = JSON.parse(
      await fixture.tools.session_list_projects.execute({}, toolContext(fixture))
    );

    expect(output.success).toBe(false);
    expect(output.error).toBe(crossProjectDeniedMessage("session_list_projects"));
  });
});

// ---------------------------------------------------------------------------
// E — a call made from a LINKED worktree registered in `project.sandboxes`
//
// OpenCode records a linked git worktree of a repo under the main project's
// `sandboxes`, not its `worktree`. A call made from there is a same-project
// call: sessionId-scoped tools must serve the project's own sessions and still
// refuse another project's (cross-project stays at its default, denied).
// ---------------------------------------------------------------------------

describe("project scoping (call made from a linked worktree in project.sandboxes)", () => {
  let fixture: Fixture;
  let linked: string;

  const runFromLinked = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(linked)));

  beforeAll(async () => {
    linked = mkdtempSync(join(tmpdir(), "session-manager-scope-linked-"));
    fixture = await createFixture({
      registerProject: true,
      sandboxes: { [PROJECTS.main]: [linked] },
    });
  });

  afterAll(() => {
    fixture.cleanup();
    rmSync(linked, { recursive: true, force: true });
  });

  it("resolves the linked directory to the main project", () => {
    expect(resolveProjectScope("session_read_transcript", linked)).toEqual({
      ok: true,
      projectId: PROJECTS.main,
    });
  });

  it("checkSessionInScope passes a session of the same project", () => {
    const scope = resolveProjectScope("session_export", linked);
    expect(scope.ok).toBe(true);
    if (!scope.ok) return;

    expect(
      checkSessionInScope("session_export", linked, session(SESSIONS.alpha, PROJECTS.main), scope)
    ).toBeNull();
  });

  it("checkSessionInScope still refuses another project's session", () => {
    const scope = resolveProjectScope("session_export", linked);
    expect(scope.ok).toBe(true);
    if (!scope.ok) return;

    const message = checkSessionInScope(
      "session_export",
      linked,
      session(SESSIONS.gamma, PROJECTS.other),
      scope
    );

    expect(message).not.toBeNull();
    expect(message).toContain(`Session ${SESSIONS.gamma} belongs to project ${PROJECTS.other}`);
    expect(message).toContain(`not the resolved scope ${PROJECTS.main}`);
  });

  it("session_read_transcript serves a session of the same project", async () => {
    const output = await runFromLinked("session_read_transcript", { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(true);
    expect(output.messageCount).toBe(2);
  });

  it("session_analyze serves a session of the same project", async () => {
    const output = await runFromLinked("session_analyze", { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(true);
  });

  it("session_read_transcript refuses another project's session", async () => {
    const output = await runFromLinked("session_read_transcript", { sessionId: SESSIONS.gamma });

    expect(output.success).toBe(false);
    expect(output.error).toContain(`Session ${SESSIONS.gamma} belongs to project ${PROJECTS.other}`);
  });

  it("session_export refuses another project's session", async () => {
    const output = await runFromLinked("session_export", {
      sessionId: SESSIONS.gamma,
      format: "markdown",
      includeMetadata: true,
    });

    expect(output.success).toBe(false);
    expect(output.error).toContain("crossProject.tools.session_export");
  });

  it("session_list from the linked directory lists the main project's sessions, not the unscoped fallback", async () => {
    const output = await runFromLinked("session_list", listArgs());

    expect(output.unscoped).toBeUndefined();
    expect(output.sessions.map((s: any) => s.id).sort()).toEqual(
      [SESSIONS.alpha, SESSIONS.beta, SESSIONS.child].sort()
    );
  });
});
