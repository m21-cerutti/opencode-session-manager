/**
 * REGRESSION — every tool resolves "the current project" from the CALLING
 * invocation's own `ToolContext.directory` (0.4.0 Defect A).
 *
 * Until 0.4.0 the plugin kept a module global assigned ONCE at init, from the
 * plugin hook's `directory`. On Desktop that is the server's launch directory,
 * not the calling session's project, so `session_list` with no arguments
 * happily returned 524 sessions of a completely different project: the filter
 * WAS applied, to the wrong project. Nothing in the old suite could see it,
 * because the old `toolContext()` fed every call the bare OS temp root and the
 * tools ignored it by design.
 *
 * The decisive shape of every test here: call the SAME tool TWICE with two
 * different `context.directory` values, and require the two answers to differ
 * accordingly. A tool that reads an init-time directory cannot pass that —
 * both calls would return the same project's data.
 *
 * Fixture geography (see fixture.ts):
 *   prj_main  -> `fixture.directory`      owns alpha, beta, child
 *   prj_other -> `PROJECT_PATHS.other`    owns gamma
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { listArchivedSessionIds } from "../../src/runtime/archive";
import { resetSettingsCache } from "../../src/runtime/settings";
import {
  createFixture,
  PROJECT_PATHS,
  PROJECTS,
  SESSIONS,
  toolContext,
  type Fixture,
} from "./fixture";

/** `session_list`'s zod defaults, applied by the caller (see omitted-args.test.ts). */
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

/** `<project>/.opencode/exports` — `session_export`'s default target. */
function exportDir(projectDirectory: string): string {
  return join(projectDirectory, ".opencode", "exports");
}

// ---------------------------------------------------------------------------
// The harness itself: a test cannot silently resolve the wrong project
// ---------------------------------------------------------------------------

describe("toolContext() guards the directory it hands the tools", () => {
  it("refuses to build a context with no directory at all", () => {
    // `pnpm typecheck` covers src/** only and vitest transpiles tests without
    // checking them, so the missing argument has to fail at RUNTIME.
    expect(() => (toolContext as (from?: unknown) => unknown)()).toThrow(
      /needs the directory the call is made in/
    );
  });

  it("refuses the bare OS temp root — the old default that hid Defect A", () => {
    expect(() => toolContext(tmpdir())).toThrow(/refuses the bare OS temp root/);
  });

  it("refuses a directory smuggled in through overrides", () => {
    expect(() =>
      toolContext("/some/project", { directory: tmpdir() } as never)
    ).toThrow(/must not set directory\/worktree/);
  });

  it("fills BOTH directory and worktree from the single argument", () => {
    const context = toolContext("/some/project");

    expect(context.directory).toBe("/some/project");
    expect(context.worktree).toBe("/some/project");
  });
});

// ---------------------------------------------------------------------------
// Two registered projects, one fixture: the same tool, two call directories
// ---------------------------------------------------------------------------

describe("per-call directory: the same tool answers per calling directory", () => {
  let fixture: Fixture;

  /** Run `name` as if called from `directory`. */
  const runFrom = async (
    directory: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(directory)));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("session_list", () => {
    it("returns prj_main's sessions when called from prj_main's worktree", async () => {
      const output = await runFrom(fixture.directory, "session_list", listArgs());

      expect(output.total).toBe(3);
      expect(output.sessions.map((s: any) => s.id).sort()).toEqual(
        [SESSIONS.alpha, SESSIONS.beta, SESSIONS.child].sort()
      );
      expect(output.unscoped).toBeUndefined();
    });

    it("returns prj_other's sessions when called from prj_other's worktree", async () => {
      // THE live bug, in one assertion: the old code answered this with
      // prj_main's three sessions, because the project came from plugin init.
      const output = await runFrom(PROJECT_PATHS.other, "session_list", listArgs());

      expect(output.total).toBe(1);
      expect(output.sessions.map((s: any) => s.id)).toEqual([SESSIONS.gamma]);
      expect(output.unscoped).toBeUndefined();
    });

    it("gives two disjoint answers for the two directories, in one run", async () => {
      const fromMain = await runFrom(fixture.directory, "session_list", listArgs());
      const fromOther = await runFrom(PROJECT_PATHS.other, "session_list", listArgs());

      const mainIds: string[] = fromMain.sessions.map((s: any) => s.id);
      const otherIds: string[] = fromOther.sessions.map((s: any) => s.id);

      expect(mainIds.length).toBeGreaterThan(0);
      expect(otherIds.length).toBeGreaterThan(0);
      expect(mainIds.filter((id) => otherIds.includes(id))).toEqual([]);
    });

    it("returns nothing when called from a registered project that has no sessions", async () => {
      const output = await runFrom(PROJECT_PATHS.empty, "session_list", listArgs());

      expect(output.total).toBe(0);
      expect(output.sessions).toEqual([]);
      // Empty because the scope RESOLVED to prj_empty, not because it gave up.
      expect(output.unscoped).toBeUndefined();
    });
  });

  describe("session_search", () => {
    it("finds prj_other's hit only from prj_other's worktree", async () => {
      const fromOther = await runFrom(
        PROJECT_PATHS.other,
        "session_search",
        searchArgs("research")
      );
      const fromMain = await runFrom(
        fixture.directory,
        "session_search",
        searchArgs("research")
      );

      expect(fromOther.sessions.map((s: any) => s.id)).toEqual([SESSIONS.gamma]);
      expect(fromMain.sessions).toEqual([]);
      expect(fromMain.totalSessions).toBe(0);
    });

    it("finds prj_main's hit only from prj_main's worktree", async () => {
      const fromMain = await runFrom(
        fixture.directory,
        "session_search",
        searchArgs("Nightly")
      );
      const fromOther = await runFrom(
        PROJECT_PATHS.other,
        "session_search",
        searchArgs("Nightly")
      );

      expect(fromMain.sessions.map((s: any) => s.id)).toEqual([SESSIONS.alpha]);
      expect(fromOther.sessions).toEqual([]);
    });
  });

  describe("sessionId-scoped tools", () => {
    it("serves prj_main's session from prj_main, refuses it from prj_other", async () => {
      const allowed = await runFrom(fixture.directory, "session_read_transcript", {
        sessionId: SESSIONS.alpha,
      });
      const refused = await runFrom(PROJECT_PATHS.other, "session_read_transcript", {
        sessionId: SESSIONS.alpha,
      });

      expect(allowed.success).toBe(true);
      expect(allowed.messageCount).toBe(2);

      // Cross-project is OFF, and from prj_other's worktree alpha IS another
      // project's session. The old code allowed this: it compared against the
      // launch project, which happened to be prj_main.
      expect(refused.success).toBe(false);
      expect(refused.error).toContain(`Session ${SESSIONS.alpha} belongs to project`);
      expect(refused.error).toContain(PROJECTS.main);
      expect(refused.error).toContain(PROJECTS.other);
    });

    it("serves prj_other's session from prj_other, refuses it from prj_main", async () => {
      const allowed = await runFrom(PROJECT_PATHS.other, "session_analyze", {
        sessionId: SESSIONS.gamma,
      });
      const refused = await runFrom(fixture.directory, "session_analyze", {
        sessionId: SESSIONS.gamma,
      });

      expect(allowed.success).toBe(true);
      expect(allowed.sessionId).toBe(SESSIONS.gamma);

      expect(refused.success).toBe(false);
      expect(refused.error).toContain(`Session ${SESSIONS.gamma} belongs to project`);
    });

    it("refuses session_delete from the wrong project before the force check", async () => {
      const output = await runFrom(PROJECT_PATHS.other, "session_delete", {
        sessionId: SESSIONS.alpha,
        force: true,
      });

      expect(output.success).toBe(false);
      expect(output.error).toContain("belongs to project");
      expect(fixture.deleted).toEqual([]);
    });
  });

  describe("session_handoff", () => {
    it("creates the new session in the CALLING directory, not the launch one", async () => {
      fixture.resetSessionMocks();
      await runFrom(PROJECT_PATHS.other, "session_handoff", { title: "t", prompt: "p" });

      expect(fixture.created.at(-1)?.query?.directory).toBe(PROJECT_PATHS.other);
      expect(fixture.created.at(-1)?.query?.directory).not.toBe(fixture.directory);
    });

    it("reports the calling directory's project as the scope", async () => {
      fixture.resetSessionMocks();
      const fromOther = await runFrom(PROJECT_PATHS.other, "session_handoff", {
        title: "t",
        prompt: "p",
      });
      fixture.resetSessionMocks();
      const fromMain = await runFrom(fixture.directory, "session_handoff", {
        title: "t",
        prompt: "p",
      });

      expect(fromOther.projectId).toBe(PROJECTS.other);
      expect(fromMain.projectId).toBe(PROJECTS.main);
    });
  });
});

// ---------------------------------------------------------------------------
// session_export writes under the CALL's project, never a stale one
// ---------------------------------------------------------------------------

describe("per-call directory: session_export target", () => {
  let fixture: Fixture;

  const exportFrom = async (
    directory: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(
      await fixture.tools.session_export.execute(
        { format: "markdown", includeMetadata: true, ...args },
        toolContext(directory)
      )
    );

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("writes under the calling project's worktree", async () => {
    const output = await exportFrom(fixture.directory, { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(true);
    expect(output.path.startsWith(exportDir(fixture.directory))).toBe(true);
  });

  it("writes under the OTHER project's worktree when called from there", async () => {
    // Old code: refused outright. The scope came from the launch directory
    // (prj_main), so gamma looked like a foreign session, and had it passed,
    // the file would have landed in prj_main's worktree.
    const output = await exportFrom(PROJECT_PATHS.other, { sessionId: SESSIONS.gamma });

    expect(output.success).toBe(true);
    expect(output.path.startsWith(exportDir(PROJECT_PATHS.other))).toBe(true);
    expect(output.path.startsWith(fixture.directory)).toBe(false);
  });

  it("leaves no trace of the foreign export in the launch project's directory", async () => {
    await exportFrom(PROJECT_PATHS.other, { sessionId: SESSIONS.gamma });

    const mainExports = existsSync(exportDir(fixture.directory))
      ? readdirSync(exportDir(fixture.directory))
      : [];

    expect(mainExports.some((name) => name.includes("gamma"))).toBe(false);
    expect(readdirSync(exportDir(PROJECT_PATHS.other)).some((n) => n.includes("gamma"))).toBe(
      true
    );
  });
});

// ---------------------------------------------------------------------------
// The unscoped-fallback refusal names the CALL's directory
// ---------------------------------------------------------------------------

describe("per-call directory: the refusal names the calling directory", () => {
  let fixture: Fixture;
  /** A directory no project owns — and NOT the one the plugin booted in. */
  let strangerDirectory: string;

  const runFrom = async (
    directory: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(directory)));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: false });
    strangerDirectory = mkdtempSync(join(tmpdir(), "session-manager-stranger-"));
  });

  afterAll(() => {
    fixture.cleanup();
    rmSync(strangerDirectory, { recursive: true, force: true });
  });

  it("blames the directory the call came from, not the plugin's launch directory", async () => {
    const output = await runFrom(strangerDirectory, "session_read_transcript", {
      sessionId: SESSIONS.alpha,
    });

    expect(output.success).toBe(false);
    expect(output.error).toContain("the current project could not be resolved from");
    expect(output.error).toContain(strangerDirectory);
    // The old message named the init-time directory. Nothing may reach for it.
    expect(output.error).not.toContain(fixture.directory);
  });

  it("still refuses before session_delete's force check, naming the call's directory", async () => {
    const output = await runFrom(strangerDirectory, "session_delete", {
      sessionId: SESSIONS.gamma,
    });

    expect(output.success).toBe(false);
    expect(output.error).toContain("Refusing session_delete on session");
    expect(output.error).toContain(strangerDirectory);
    expect(output.error).not.toContain("force:true");
    expect(fixture.deleted).toEqual([]);
  });

  it("marks the aggregate tools unscoped for that same directory", async () => {
    const output = await runFrom(strangerDirectory, "session_list", listArgs());

    expect(output.unscoped).toBe(true);
    expect(output.total).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// Defect D — the archive index is per project, resolved per call
// ---------------------------------------------------------------------------

/** `<project>/.opencode/session-archive.json` — the plugin-owned archive index. */
function archiveIndexPath(projectDirectory: string): string {
  return join(projectDirectory, ".opencode", "session-archive.json");
}

describe("per-call directory: the archive index belongs to the calling project", () => {
  let fixture: Fixture;

  const runFrom = async (
    directory: string,
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(directory)));

  const crossProjectConfig = {
    crossProject: {
      enabled: true,
      tools: { session_archive: true, session_unarchive: true, session_list: true },
    },
  };

  beforeAll(async () => {
    // Cross-project archiving is exercised below, so both switches are on.
    fixture = await createFixture({ registerProject: true, settings: crossProjectConfig });

    // The gate is read from the CALLING project, so prj_other needs its own
    // copy — `createFixture` only writes one into the fixture's directory.
    mkdirSync(join(PROJECT_PATHS.other, ".opencode"), { recursive: true });
    writeFileSync(
      join(PROJECT_PATHS.other, ".opencode", "session-manager.jsonc"),
      JSON.stringify(crossProjectConfig, null, 2),
      "utf8"
    );
    resetSettingsCache();
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("writes the index under the CALLING project, not the plugin's launch directory", async () => {
    const output = await runFrom(fixture.directory, "session_archive", {
      sessionId: SESSIONS.alpha,
      reason: "per-call index",
    });

    expect(output.success).toBe(true);
    expect(existsSync(archiveIndexPath(fixture.directory))).toBe(true);

    // Nothing may appear in the OTHER project just because the plugin was
    // loaded there: before 0.4.0 a single init-time path served every call.
    expect(existsSync(archiveIndexPath(PROJECT_PATHS.other))).toBe(false);
  });

  it("keeps two projects' indexes disjoint, in one run", async () => {
    // Called from prj_other, targeting a prj_main session. The index is
    // plugin-owned bookkeeping, so it lands in the CALLING project (0.4.0
    // design choice) — never in the worktree the caller merely points at.
    const archived = await runFrom(PROJECT_PATHS.other, "session_archive", {
      sessionId: SESSIONS.beta,
      projectId: PROJECTS.main,
    });
    expect(archived.error).toBeUndefined();

    expect(listArchivedSessionIds(fixture.directory)).toEqual([SESSIONS.alpha]);
    expect(listArchivedSessionIds(PROJECT_PATHS.other)).toEqual([SESSIONS.beta]);
  });

  it("makes session_list read the calling project's index", async () => {
    // alpha is archived in prj_main only, so prj_main must hide it from the
    // active list while the OTHER project still counts it as active.
    const fromMain = await runFrom(
      fixture.directory,
      "session_list",
      listArgs({ archived: false })
    );
    expect(fromMain.sessions.map((s: any) => s.id)).not.toContain(SESSIONS.alpha);

    const archivedFromMain = await runFrom(
      fixture.directory,
      "session_list",
      listArgs({ archived: true })
    );
    expect(archivedFromMain.sessions.map((s: any) => s.id)).toContain(SESSIONS.alpha);
  });

  it("round-trips archive -> unarchive from a non-launch directory", async () => {
    const output = await runFrom(PROJECT_PATHS.other, "session_unarchive", {
      sessionId: SESSIONS.beta,
      projectId: PROJECTS.main,
    });

    expect(output.success).toBe(true);
    expect(listArchivedSessionIds(PROJECT_PATHS.other)).toEqual([]);
    // The neighbour's round trip leaves this project's entry untouched.
    expect(listArchivedSessionIds(fixture.directory)).toEqual([SESSIONS.alpha]);
  });
});
