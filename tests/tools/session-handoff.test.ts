/**
 * session_handoff (Phase 4a) — args schema, the VERBATIM draft rule, the full
 * `baseBranch` resolution table, the response shape, and the Phase 3a project
 * scoping applied to the created session.
 *
 * `src/runtime/git.ts` is MOCKED here on purpose: the six `baseBranch` cases
 * (including "git is not installed") must be deterministic and must never
 * shell out to the developer's own repository. The helpers themselves are
 * tested against real throwaway repos in `tests/runtime/git.test.ts`.
 *
 * Each `describe` owns its fixture, because the plugin's module-level
 * `projectDirectory` is global — exactly as project-scope.test.ts documents.
 */

import { tool } from "@opencode-ai/plugin";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Controllable stand-in for the three git helpers. `vi.hoisted` is required:
 * the mock factory runs while the fixture imports the plugin, which happens
 * before any plain top-level `const` in this file is initialised.
 */
const gitMock = vi.hoisted(() => ({
  /** `false` covers BOTH "not a git repository" and "git is not installed". */
  isRepo: true,
  /** Branches that `branchExists` reports as present. */
  branches: ["main"] as string[],
  /** `null` = detached HEAD (or unparseable listing). */
  mainWorktreeBranch: "main" as string | null,
  /** Every helper call, in order — proves WHICH directory was validated. */
  calls: [] as Array<{ fn: string; directory: string; branch?: string }>,
  reset(): void {
    this.isRepo = true;
    this.branches = ["main"];
    this.mainWorktreeBranch = "main";
    this.calls = [];
  },
}));

vi.mock("../../src/runtime/git", () => ({
  isGitRepo: (directory: string): boolean => {
    gitMock.calls.push({ fn: "isGitRepo", directory });
    return gitMock.isRepo;
  },
  branchExists: (directory: string, branch: string): boolean => {
    gitMock.calls.push({ fn: "branchExists", directory, branch });
    return gitMock.isRepo && gitMock.branches.includes(branch);
  },
  getMainWorktreeBranch: (directory: string): string | null => {
    gitMock.calls.push({ fn: "getMainWorktreeBranch", directory });
    return gitMock.isRepo ? gitMock.mainWorktreeBranch : null;
  },
}));

import { crossProjectDeniedMessage } from "../../src/runtime/settings";
import {
  createFixture,
  CREATED_SESSION_ID,
  PROJECT_PATHS,
  PROJECTS,
  toolContext,
  type Fixture,
} from "./fixture";

/** The old, deleted template's fingerprints. None may survive anywhere. */
const REMOVED_TEMPLATE_TEXT = [
  "Continuing work on",
  "Files to load",
  "Next steps",
  "None specified",
  "Review the files above",
  "Continue from where we left off",
  "Focus on:",
];

/**
 * A deliberately awkward prompt: leading spaces, a blank line, markdown, a
 * tab, a trailing-whitespace line and a trailing newline+spaces. The draft
 * must reproduce every byte of it.
 */
const AWKWARD_PROMPT =
  "  Leading spaces matter.\n" +
  "\n" +
  "## Plan\n" +
  "\n" +
  "1. Read `src/runtime/git.ts`\n" +
  '2. Keep {"json": true} intact\n' +
  "\tTab-indented line with trailing spaces   \n" +
  "\n   ";

describe("session_handoff (unscoped fixture)", () => {
  let fixture: Fixture;

  const runRaw = (args: Record<string, unknown>): Promise<string> =>
    fixture.tools.session_handoff.execute(args, toolContext());

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await runRaw(args));

  beforeAll(async () => {
    // Deliberately unregistered: the current project is unresolvable. Handoff
    // reads no existing session, so there is nothing to fail closed on — it
    // creates in the current directory and marks the response `unscoped`.
    fixture = await createFixture({ registerProject: false });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.created.length = 0;
  });

  // -------------------------------------------------------------------------
  // 1. Schema: both `title` and `prompt` are mandatory
  // -------------------------------------------------------------------------

  describe("args schema", () => {
    /** The tool's own zod shape, parsed the way OpenCode parses it. */
    const parse = (value: unknown) =>
      tool.schema.object(fixture.tools.session_handoff.args as never).safeParse(value);

    it("accepts the minimal call: title + prompt", () => {
      const result = parse({ title: "Ship 4a", prompt: "Finish the docs" });

      expect(result.success).toBe(true);
      expect(result.success && result.data).toEqual({
        title: "Ship 4a",
        prompt: "Finish the docs",
      });
    });

    it("rejects a call without `prompt`", () => {
      const result = parse({ title: "Ship 4a" });

      expect(result.success).toBe(false);
      expect(result.success === false && result.error.issues.map((i) => i.path)).toEqual([
        ["prompt"],
      ]);
    });

    it("rejects a call without `title`", () => {
      const result = parse({ prompt: "Finish the docs" });

      expect(result.success).toBe(false);
      expect(result.success === false && result.error.issues.map((i) => i.path)).toEqual([
        ["title"],
      ]);
    });

    it("rejects a call with neither, naming both fields", () => {
      const result = parse({});

      expect(result.success).toBe(false);
      expect(
        result.success === false && result.error.issues.map((i) => i.path[0]).sort()
      ).toEqual(["prompt", "title"]);
    });

    it("rejects a non-string prompt", () => {
      expect(parse({ title: "t", prompt: 42 }).success).toBe(false);
      expect(parse({ title: "t", prompt: null }).success).toBe(false);
    });

    it("accepts the optional baseBranch and projectId", () => {
      const result = parse({
        title: "t",
        prompt: "p",
        baseBranch: "main",
        projectId: PROJECTS.main,
      });

      expect(result.success).toBe(true);
    });

    it("exposes exactly the four documented args, `goal`/`files` gone", () => {
      expect(Object.keys(fixture.tools.session_handoff.args).sort()).toEqual([
        "baseBranch",
        "projectId",
        "prompt",
        "title",
      ]);
    });

    it("STRIPS the removed `goal` and `files` args instead of rejecting them", () => {
      // Documented actual behaviour: zod objects strip unknown keys by
      // default, so a stale caller is not hard-failed — the values are simply
      // dropped and never reach `execute`.
      const result = parse({
        title: "t",
        prompt: "p",
        goal: "stale goal",
        files: ["src/a.ts"],
      });

      expect(result.success).toBe(true);
      expect(result.success && result.data).toEqual({ title: "t", prompt: "p" });
      expect(result.success && Object.keys(result.data)).not.toContain("goal");
      expect(result.success && Object.keys(result.data)).not.toContain("files");
    });
  });

  // -------------------------------------------------------------------------
  // 2. The draft is the prompt, VERBATIM
  // -------------------------------------------------------------------------

  describe("draft", () => {
    it("is the prompt plus the resolved base branch, byte for byte", async () => {
      const prompt = "Continue the 4a rewrite.";
      const output = await run({ title: "Phase 4a", prompt });

      expect(output.draft).toBe(`${prompt}\n\nBase branch: main`);
    });

    it("preserves multi-line, markdown and whitespace exactly", async () => {
      const output = await run({ title: "Awkward", prompt: AWKWARD_PROMPT });

      expect(output.draft).toBe(`${AWKWARD_PROMPT}\n\nBase branch: main`);
      // The prompt portion is byte-identical, including the trailing spaces.
      expect(output.draft.slice(0, AWKWARD_PROMPT.length)).toBe(AWKWARD_PROMPT);
      expect(output.draft.startsWith("  Leading spaces matter.")).toBe(true);
    });

    it("is the bare prompt when no branch resolves", async () => {
      gitMock.mainWorktreeBranch = null;

      const output = await run({ title: "Awkward", prompt: AWKWARD_PROMPT });

      expect(output.draft).toBe(AWKWARD_PROMPT);
    });

    it("never injects the removed template text", async () => {
      const raw = await runRaw({
        title: "No template",
        prompt: "Just this sentence.",
      });
      const output = JSON.parse(raw);

      for (const fragment of REMOVED_TEMPLATE_TEXT) {
        expect(raw).not.toContain(fragment);
      }
      expect(output.draft).not.toContain("- @");
      expect(output.draft).toBe("Just this sentence.\n\nBase branch: main");
    });

    it("does not trim, reflow or re-indent a prompt that is only whitespace", async () => {
      const prompt = "   \n\t\n";
      const output = await run({ title: "Whitespace", prompt });

      expect(output.draft).toBe(`${prompt}\n\nBase branch: main`);
    });
  });

  // -------------------------------------------------------------------------
  // 3. `files` / `goal` are gone from the response too
  // -------------------------------------------------------------------------

  describe("removed args", () => {
    it("ignores `files` and `goal` if a stale caller reaches execute", async () => {
      const output = await run({
        title: "Stale caller",
        prompt: "The real prompt.",
        goal: "the old goal",
        files: ["src/runtime/archive.ts", "TODO.md"],
      });

      expect(output.error).toBeUndefined();
      expect(output.draft).toBe("The real prompt.\n\nBase branch: main");
      expect(output.files).toBeUndefined();
      expect(output.goal).toBeUndefined();
      expect(output.draft).not.toContain("the old goal");
      expect(output.draft).not.toContain("archive.ts");
    });

    it("returns exactly the documented keys", async () => {
      const output = await run({ title: "Keys", prompt: "p" });

      // No `projectId`: this fixture's directory matches no project row, so
      // the scope is the unscoped fallback (`projectId: null`) — reported as
      // `unscoped: true` instead.
      expect(Object.keys(output).sort()).toEqual([
        "baseBranch",
        "draft",
        "instruction",
        "message",
        "sessionId",
        "title",
        "unscoped",
      ]);
      expect(output.unscoped).toBe(true);
      expect(output.instruction).toBe("STOP NOW");
      expect(output.message).toContain(CREATED_SESSION_ID);
    });
  });

  // -------------------------------------------------------------------------
  // 4. The created session takes its title from `title`
  // -------------------------------------------------------------------------

  describe("session.create", () => {
    it("is called with the title as body and the project directory as query", async () => {
      const output = await run({
        title: "Dark mode rollout",
        prompt: "Implement the toggle.",
      });

      expect(output.sessionId).toBe(CREATED_SESSION_ID);
      expect(output.title).toBe("Dark mode rollout");
      expect(fixture.created).toEqual([
        {
          body: { title: "Dark mode rollout" },
          query: { directory: fixture.directory },
        },
      ]);
      // No parentID: a handoff is a brand-new session, never a fork.
      expect(fixture.created[0].body?.parentID).toBeUndefined();
    });

    it("never uses the prompt as the title", async () => {
      await run({ title: "Short title", prompt: "A much longer prompt body." });

      expect(fixture.created[0].body?.title).toBe("Short title");
      expect(fixture.created[0].body?.title).not.toContain("longer prompt");
    });
  });

  // -------------------------------------------------------------------------
  // 5. baseBranch resolution — the whole table
  // -------------------------------------------------------------------------

  describe("baseBranch resolution", () => {
    it("provided + exists: validated, appended and returned", async () => {
      gitMock.branches = ["main", "feature/dark-mode"];

      const output = await run({
        title: "t",
        prompt: "p",
        baseBranch: "feature/dark-mode",
      });

      expect(output.error).toBeUndefined();
      expect(output.baseBranch).toBe("feature/dark-mode");
      expect(output.draft).toBe("p\n\nBase branch: feature/dark-mode");
      // Validated against the target directory, and the main worktree's
      // current branch is NOT consulted when an explicit branch is given.
      expect(gitMock.calls).toEqual([
        { fn: "isGitRepo", directory: fixture.directory },
        { fn: "branchExists", directory: fixture.directory, branch: "feature/dark-mode" },
      ]);
    });

    it("provided + missing: hard error naming the branch, nothing created", async () => {
      gitMock.branches = ["main"];

      const output = await run({ title: "t", prompt: "p", baseBranch: "nope" });

      expect(output.error).toBe(`Branch "nope" does not exist in ${fixture.directory}`);
      expect(output.sessionId).toBeUndefined();
      expect(output.draft).toBeUndefined();
      expect(fixture.created).toEqual([]);
    });

    it("provided + not a git repo (or git missing): hard error, nothing created", async () => {
      gitMock.isRepo = false;

      const output = await run({ title: "t", prompt: "p", baseBranch: "main" });

      expect(output.error).toBe(
        `Cannot validate baseBranch "main": ${fixture.directory} is not a git repository, ` +
          "or git is not installed"
      );
      expect(fixture.created).toEqual([]);
      // It fails on the repo check; the branch is never looked up.
      expect(gitMock.calls.map((call) => call.fn)).toEqual(["isGitRepo"]);
    });

    it("omitted + resolves: the main worktree's branch is appended", async () => {
      gitMock.mainWorktreeBranch = "release/1.x";

      const output = await run({ title: "t", prompt: "p" });

      expect(output.baseBranch).toBe("release/1.x");
      expect(output.draft).toBe("p\n\nBase branch: release/1.x");
      expect(gitMock.calls).toEqual([
        { fn: "getMainWorktreeBranch", directory: fixture.directory },
      ]);
    });

    it("omitted + detached HEAD: bare prompt, baseBranch null, no error", async () => {
      gitMock.mainWorktreeBranch = null;

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.baseBranch).toBeNull();
      expect(output.draft).toBe("p");
      expect(output.draft).not.toContain("Base branch");
      expect(output.sessionId).toBe(CREATED_SESSION_ID);
    });

    it("omitted + not a git repo (or git missing): bare prompt, no error", async () => {
      gitMock.isRepo = false;

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.baseBranch).toBeNull();
      expect(output.draft).toBe("p");
      expect(fixture.created).toHaveLength(1);
    });

    it("never validates a branch when none is requested", async () => {
      await run({ title: "t", prompt: "p" });

      expect(gitMock.calls.some((call) => call.fn === "branchExists")).toBe(false);
      expect(gitMock.calls.some((call) => call.fn === "isGitRepo")).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// The skipped-resolution path logs at debug level
// ---------------------------------------------------------------------------

describe("session_handoff (debug logging of a skipped base branch)", () => {
  let fixture: Fixture;
  let envBackup: string | undefined;

  beforeAll(async () => {
    // Pin the level regardless of the developer's own environment: the
    // env var wins over every other source (see runtime/logger.ts).
    envBackup = process.env.SESSION_MANAGER_LOG_LEVEL;
    process.env.SESSION_MANAGER_LOG_LEVEL = "debug";
    fixture = await createFixture();
  });

  afterAll(() => {
    fixture.cleanup();
    if (envBackup === undefined) {
      delete process.env.SESSION_MANAGER_LOG_LEVEL;
    } else {
      process.env.SESSION_MANAGER_LOG_LEVEL = envBackup;
    }
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.logs.length = 0;
  });

  it("logs a debug line when the base branch cannot be resolved", async () => {
    gitMock.mainWorktreeBranch = null;

    const output = JSON.parse(
      await fixture.tools.session_handoff.execute(
        { title: "t", prompt: "p" },
        toolContext()
      )
    );

    expect(output.baseBranch).toBeNull();
    const skipped = fixture.logs.find(
      (entry) =>
        typeof entry.message === "string" &&
        entry.message.startsWith("session_handoff: base branch unresolved")
    );
    expect(skipped).toBeDefined();
    expect(skipped?.level).toBe("debug");
  });

  it("logs nothing about an unresolved branch on the happy path", async () => {
    await fixture.tools.session_handoff.execute({ title: "t", prompt: "p" }, toolContext());

    expect(
      fixture.logs.some(
        (entry) =>
          typeof entry.message === "string" &&
          entry.message.includes("base branch unresolved")
      )
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Phase 3a scope gating, still in force on handoff
// ---------------------------------------------------------------------------

describe("session_handoff scoping (defaults: cross-project denied)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext()));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.created.length = 0;
  });

  it("creates in the current project and reports its id", async () => {
    const output = await run({ title: "t", prompt: "p" });

    expect(output.projectId).toBe(PROJECTS.main);
    // The scope resolved, so the response carries no `unscoped` marker.
    expect(output.unscoped).toBeUndefined();
    expect(fixture.created).toEqual([
      { body: { title: "t" }, query: { directory: fixture.directory } },
    ]);
  });

  it("accepts the current project id passed explicitly", async () => {
    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.main });

    expect(output.error).toBeUndefined();
    expect(output.projectId).toBe(PROJECTS.main);
    expect(fixture.created[0].query?.directory).toBe(fixture.directory);
  });

  it("refuses a foreign projectId and creates nothing", async () => {
    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.error).toBe(crossProjectDeniedMessage("session_handoff"));
    expect(output.sessionId).toBeUndefined();
    expect(fixture.created).toEqual([]);
    // Denied before git is touched at all.
    expect(gitMock.calls).toEqual([]);
  });
});

describe("session_handoff scoping (cross-project enabled)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext()));

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: {
        crossProject: { enabled: true, tools: { session_handoff: true } },
      },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.created.length = 0;
  });

  it("maps an allowed foreign projectId to that project's worktree", async () => {
    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.error).toBeUndefined();
    expect(output.projectId).toBe(PROJECTS.other);
    expect(fixture.created).toEqual([
      { body: { title: "t" }, query: { directory: PROJECT_PATHS.other } },
    ]);
  });

  it("resolves the base branch in the TARGET project's directory", async () => {
    gitMock.branches = ["main", "other-main"];

    const output = await run({
      title: "t",
      prompt: "p",
      baseBranch: "other-main",
      projectId: PROJECTS.other,
    });

    expect(output.baseBranch).toBe("other-main");
    expect(gitMock.calls).toEqual([
      { fn: "isGitRepo", directory: PROJECT_PATHS.other },
      { fn: "branchExists", directory: PROJECT_PATHS.other, branch: "other-main" },
    ]);
  });

  it("reports an unknown projectId once access is granted", async () => {
    const output = await run({ title: "t", prompt: "p", projectId: "prj_nope" });

    expect(output.error).toBe("Unknown project id: prj_nope");
    expect(fixture.created).toEqual([]);
  });
});
