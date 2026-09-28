/**
 * Project scoping (Phase 3a) — `resolveProjectScope`, `checkSessionInScope`,
 * the new current-project default of `session_list` / `session_search`, and
 * the gated `session_list_projects` tool.
 *
 * Four fixtures, each in its own `describe` so the plugin's module-level
 * `projectDirectory` is set by exactly one of them at a time:
 *
 *   A  current project resolvable, cross-project at its DEFAULTS (denied)
 *   B  current project resolvable, cross-project ENABLED for some tools
 *   C  current project UNRESOLVABLE -> documented unscoped fallback
 *   D  master switch on, the per-tool flag off
 *
 * No test touches the real opencode.db, nor the real global config file (the
 * fixture redirects HOME/USERPROFILE — see fixture.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { checkSessionInScope, resolveProjectScope } from "../../src/plugin/index";
import { crossProjectDeniedMessage } from "../../src/runtime/settings";
import type { Session } from "../../src/runtime/types";
import {
  createFixture,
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

// ---------------------------------------------------------------------------
// A — current project resolvable, cross-project at its defaults (denied)
// ---------------------------------------------------------------------------

describe("project scoping (defaults: cross-project denied)", () => {
  let fixture: Fixture;

  const run = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext()));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("resolveProjectScope", () => {
    it("defaults to the current project when no projectId is given", () => {
      expect(resolveProjectScope("session_list")).toEqual({
        ok: true,
        projectId: PROJECTS.main,
      });
    });

    it("allows the current project id passed explicitly", () => {
      expect(resolveProjectScope("session_list", PROJECTS.main)).toEqual({
        ok: true,
        projectId: PROJECTS.main,
      });
    });

    it("denies a foreign project id with the canonical message", () => {
      expect(resolveProjectScope("session_list", PROJECTS.other)).toEqual({
        ok: false,
        error: crossProjectDeniedMessage("session_list"),
      });
    });

    it("names the calling tool in the denial", () => {
      const result = resolveProjectScope("session_archive", PROJECTS.other);

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error).toContain(
        'crossProject.tools.session_archive"'
      );
      expect(result.ok === false && result.error).toContain('"crossProject.enabled"');
    });

    it("denies an unknown project id too, without leaking whether it exists", () => {
      expect(resolveProjectScope("session_list", UNKNOWN_PROJECT)).toEqual({
        ok: false,
        error: crossProjectDeniedMessage("session_list"),
      });
    });
  });

  describe("checkSessionInScope", () => {
    it("passes a session of the same project", () => {
      expect(
        checkSessionInScope("session_export", session(SESSIONS.alpha, PROJECTS.main), {
          projectId: PROJECTS.main,
        })
      ).toBeNull();
    });

    it("refuses a session of another project, naming project and both switches", () => {
      const message = checkSessionInScope(
        "session_export",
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
        checkSessionInScope("session_export", session(SESSIONS.alpha, undefined), {
          projectId: PROJECTS.main,
        })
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

    it("still finds hits inside the current project", async () => {
      const output = await run("session_search", searchArgs("Nightly"));

      expect(output.totalSessions).toBe(1);
      expect(output.sessions[0].id).toBe(SESSIONS.alpha);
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
    JSON.parse(await fixture.tools[name].execute(args, toolContext()));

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
      expect(resolveProjectScope("session_list", PROJECTS.other)).toEqual({
        ok: true,
        projectId: PROJECTS.other,
      });
    });

    it("still denies a tool whose own flag is off", () => {
      expect(resolveProjectScope("session_analyze", PROJECTS.other)).toEqual({
        ok: false,
        error: crossProjectDeniedMessage("session_analyze"),
      });
    });

    it("reports an unknown project id once access is granted", () => {
      expect(resolveProjectScope("session_list", UNKNOWN_PROJECT)).toEqual({
        ok: false,
        error: `Unknown project id: ${UNKNOWN_PROJECT}`,
      });
    });

    it("still defaults to the current project when no projectId is given", () => {
      expect(resolveProjectScope("session_list")).toEqual({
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
// C — current project unresolvable: unscoped fallback, never a hard failure
// ---------------------------------------------------------------------------

describe("project scoping (current project unresolvable)", () => {
  let fixture: Fixture;

  const run = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext()));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: false });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("falls back to an unscoped result instead of failing", () => {
    expect(resolveProjectScope("session_list")).toEqual({ ok: true, projectId: null });
  });

  it("logs a warning about the fallback", () => {
    resolveProjectScope("session_list");

    const messages = fixture.logs.map((entry) => entry.message);
    expect(messages).toContain(
      "current project id unresolved; falling back to unscoped behaviour"
    );
  });

  it("does not block any session in the unscoped fallback", () => {
    expect(
      checkSessionInScope("session_export", session(SESSIONS.gamma, PROJECTS.other), {
        projectId: null,
      })
    ).toBeNull();
  });

  it("session_list returns sessions from every project", async () => {
    const output = await run("session_list", listArgs());

    expect(output.total).toBe(4);
    expect(output.sessions.map((s: any) => s.id)).toContain(SESSIONS.gamma);
  });

  it("session_export serves a session of any project", async () => {
    const output = await run("session_export", {
      sessionId: SESSIONS.gamma,
      format: "json",
      includeMetadata: true,
    });

    expect(output.success).toBe(true);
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
      await fixture.tools.session_list_projects.execute({}, toolContext())
    );

    expect(output.success).toBe(false);
    expect(output.error).toBe(crossProjectDeniedMessage("session_list_projects"));
  });
});
