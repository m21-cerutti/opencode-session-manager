/**
 * session_handoff (Phase 4a) — args schema, the VERBATIM sent-prompt rule, the
 * full `baseBranch` resolution table, model resolution, the prompt actually
 * being SENT via `session.promptAsync`, the response shape, and the Phase 3a
 * project scoping applied to the created session.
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
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
  // Used by runtime/db.ts only to break a tie between two projects that list the
  // same linked worktree. Never recorded in `gitMock.calls`: those assertions are
  // about the handoff's own git use. `null` = "cannot decide".
  getGitCommonDir: (): string | null => null,
}));

import { crossProjectDeniedMessage } from "../../src/runtime/settings";
import {
  CALLER_MODEL,
  CALLER_MODEL_STRING,
  CALLER_SESSION_ID,
  callerMessagesAtHop,
  callerMessagesWithTexts,
  createFixture,
  CREATED_SESSION_ID,
  defaultCallerMessages,
  hopMarker,
  PROJECT_PATHS,
  PROJECTS,
  toolContext,
  type Fixture,
  type FixtureAgent,
} from "./fixture";

/** The exact hard error for a `model` argument that is not "provider/model". */
const invalidModelMessage = (value: string): string =>
  `Invalid model "${value}": expected "provider/model" (e.g. "anthropic/claude-opus-5"), ` +
  'with a non-empty provider and model on either side of the first "/"';

/**
 * Phase 11a — the exact sent prompt: the caller's prompt BYTE FOR BYTE, then
 * the optional base-branch line, then the hop marker, always last.
 *
 * Spelled out as a composition rather than a literal so every test states which
 * of the three parts it expects, in which order.
 */
const sent = (
  prompt: string,
  options: { branch?: string | null; hop?: number; maxHops?: number } = {}
): string => {
  const { branch = "main", hop = 1, maxHops = 3 } = options;
  return (
    prompt +
    (branch !== null ? `\n\nBase branch: ${branch}` : "") +
    `\n\n${hopMarker(hop, maxHops)}`
  );
};

/** How many hop markers a text carries. The contract is "exactly one". */
const countMarkers = (text: string): number =>
  text.match(/\[session-manager:hop=\d+\/\d+\]/g)?.length ?? 0;

/** The exact refusal when `handoff.maxHops` is 0. */
const HANDOFF_DISABLED_MESSAGE =
  "Refusing session_handoff: handoff is disabled because handoff.maxHops is 0 in " +
  "session-manager.jsonc.";

/** The exact refusal when the next hop would exceed the cap. */
const hopCapMessage = (currentHop: number, maxHops: number): string =>
  `Refusing session_handoff: this session is already ${currentHop} handoff hop(s) deep ` +
  `and handoff.maxHops is ${maxHops}. Raise handoff.maxHops in ` +
  ".opencode/session-manager.jsonc (or the global ~/.config/opencode/session-manager.jsonc) " +
  "if a longer chain is intentional.";

/** The exact refusal when the history lookup THROWS. */
const historyUnreadableMessage = (detail: string): string =>
  "Refusing session_handoff: could not read this session's message history to " +
  `determine the handoff depth: ${detail}`;

/** The exact refusal when the SDK answers the history lookup with an error payload. */
const historyRejectedMessage = (detail: string): string =>
  "Refusing session_handoff: OpenCode rejected the message-history lookup needed to " +
  `determine the handoff depth: ${detail}`;

/** The exact hard error when the `app.agents` lookup throws or answers `{ error }`. */
const lookupFailedMessage = (agent: string, detail: string): string =>
  `Could not verify agent "${agent}": agent lookup failed (${detail}).`;

/** The exact hard error when the caller's own model cannot be resolved. */
const UNRESOLVED_MODEL_MESSAGE =
  "Could not resolve the calling session's current model: no assistant message was found in " +
  "this session's history (or its provider/model fields were missing). Pass model: " +
  '"provider/model" explicitly (e.g. "anthropic/claude-opus-5").';

/** Sentence added to the "cannot be used" error when the target is a subagent (not a hidden agent). */
const SUBAGENT_HINT = "Subagents only run inside a parent session: hand off to a primary agent instead.";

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
 * tab, a trailing-whitespace line and a trailing newline+spaces. The sent
 * prompt must reproduce every byte of it.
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
    fixture.tools.session_handoff.execute(args, toolContext(fixture));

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
    fixture.resetSessionMocks();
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

    it("accepts the optional baseBranch, model and projectId", () => {
      const result = parse({
        title: "t",
        prompt: "p",
        baseBranch: "main",
        model: "anthropic/claude-opus-5",
        projectId: PROJECTS.main,
      });

      expect(result.success).toBe(true);
      expect(result.success && result.data.model).toBe("anthropic/claude-opus-5");
    });

    it("accepts the optional `agent`, and omits it from the minimal call", () => {
      const withAgent = parse({ title: "t", prompt: "p", agent: "plan" });

      expect(withAgent.success).toBe(true);
      expect(withAgent.success && withAgent.data.agent).toBe("plan");
      expect(Object.keys(parse({ title: "t", prompt: "p" }).data ?? {})).not.toContain("agent");
    });

    it("rejects a non-string agent", () => {
      expect(parse({ title: "t", prompt: "p", agent: 42 }).success).toBe(false);
      expect(parse({ title: "t", prompt: "p", agent: null }).success).toBe(false);
    });

    it("treats `model` as optional: the minimal call omits it entirely", () => {
      const result = parse({ title: "t", prompt: "p" });

      expect(result.success).toBe(true);
      expect(result.success && Object.keys(result.data)).not.toContain("model");
    });

    it("rejects a non-string model", () => {
      // The shape check ("provider/model") is a runtime hard error, not zod's
      // job; zod only guarantees a string reaches `execute`.
      expect(parse({ title: "t", prompt: "p", model: 42 }).success).toBe(false);
      expect(parse({ title: "t", prompt: "p", model: null }).success).toBe(false);
      expect(
        parse({ title: "t", prompt: "p", model: { providerID: "a", modelID: "b" } }).success
      ).toBe(false);
    });

    it("exposes exactly the six documented args, `goal`/`files` gone", () => {
      expect(Object.keys(fixture.tools.session_handoff.args).sort()).toEqual([
        "agent",
        "baseBranch",
        "model",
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
  // 2. The sent prompt is the prompt, VERBATIM
  // -------------------------------------------------------------------------

  describe("sentPrompt", () => {
    it("is the prompt plus the resolved base branch plus the hop marker, byte for byte", async () => {
      const prompt = "Continue the 4a rewrite.";
      const output = await run({ title: "Phase 4a", prompt });

      expect(output.sentPrompt).toBe(`${prompt}\n\nBase branch: main\n\n[session-manager:hop=1/3]`);
      expect(output.sentPrompt).toBe(sent(prompt));
    });

    it("preserves multi-line, markdown and whitespace exactly", async () => {
      const output = await run({ title: "Awkward", prompt: AWKWARD_PROMPT });

      expect(output.sentPrompt).toBe(sent(AWKWARD_PROMPT));
      // The prompt portion is byte-identical, including the trailing spaces:
      // the suffixes are APPENDED, the prompt itself is never touched.
      expect(output.sentPrompt.slice(0, AWKWARD_PROMPT.length)).toBe(AWKWARD_PROMPT);
      expect(output.sentPrompt.startsWith("  Leading spaces matter.")).toBe(true);
    });

    it("is the bare prompt plus the hop marker when no branch resolves", async () => {
      gitMock.mainWorktreeBranch = null;

      const output = await run({ title: "Awkward", prompt: AWKWARD_PROMPT });

      expect(output.sentPrompt).toBe(`${AWKWARD_PROMPT}\n\n[session-manager:hop=1/3]`);
      expect(output.sentPrompt).not.toContain("Base branch");
      expect(output.sentPrompt.slice(0, AWKWARD_PROMPT.length)).toBe(AWKWARD_PROMPT);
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
      expect(output.sentPrompt).not.toContain("- @");
      expect(output.sentPrompt).toBe(sent("Just this sentence."));
    });

    it("does not trim, reflow or re-indent a prompt that is only whitespace", async () => {
      const prompt = "   \n\t\n";
      const output = await run({ title: "Whitespace", prompt });

      expect(output.sentPrompt).toBe(sent(prompt));
      expect(output.sentPrompt.slice(0, prompt.length)).toBe(prompt);
    });

    it("is what actually reached promptAsync, byte for byte", async () => {
      const output = await run({ title: "Awkward", prompt: AWKWARD_PROMPT });

      // The response only reports what was sent; `prompted` is the proof.
      expect(fixture.prompted).toHaveLength(1);
      expect(fixture.prompted[0].body.parts).toEqual([
        { type: "text", text: sent(AWKWARD_PROMPT) },
      ]);
      expect(fixture.prompted[0].body.parts[0].text).toBe(output.sentPrompt);
      expect(fixture.prompted[0].path).toEqual({ id: CREATED_SESSION_ID });
    });

    it("carries exactly ONE hop marker, and it is the very end of the text", async () => {
      await run({ title: "Marker", prompt: "Body." });

      const text = fixture.prompted[0].body.parts[0].text;
      expect(countMarkers(text)).toBe(1);
      expect(text.endsWith("\n\n[session-manager:hop=1/3]")).toBe(true);
    });

    it("keeps a marker the CALLER wrote in its prompt and still appends its own", async () => {
      // A prompt is verbatim, even when it looks like plugin output. The
      // appended marker is the last one, so the scan on the next hop reads a
      // maximum that includes both — failing more restrictively, never less.
      const prompt = `Quote of an old prompt: ${hopMarker(7, 9)}`;
      const output = await run({ title: "Quoted marker", prompt });

      expect(output.sentPrompt).toBe(sent(prompt));
      expect(countMarkers(output.sentPrompt)).toBe(2);
      expect(output.sentPrompt.endsWith(hopMarker(1, 3))).toBe(true);
    });

    it("no longer exposes a `draft` key anywhere in the response", async () => {
      // Neither the title nor the prompt may contain the word, or the
      // whole-payload check below would pass for the wrong reason.
      const raw = await runRaw({ title: "Key set", prompt: "p" });

      expect(Object.keys(JSON.parse(raw))).not.toContain("draft");
      expect(raw).not.toContain("draft");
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
      expect(output.sentPrompt).toBe(sent("The real prompt."));
      expect(output.files).toBeUndefined();
      expect(output.goal).toBeUndefined();
      expect(output.sentPrompt).not.toContain("the old goal");
      expect(output.sentPrompt).not.toContain("archive.ts");
    });

    it("returns exactly the documented keys", async () => {
      const output = await run({ title: "Keys", prompt: "p" });

      // No `projectId`: this fixture's directory matches no project row, so
      // the scope is the unscoped fallback (`projectId: null`) — reported as
      // `unscoped: true` instead.
      expect(Object.keys(output).sort()).toEqual([
        "agent",
        "baseBranch",
        "hop",
        "instruction",
        "maxHops",
        "message",
        "model",
        "sentPrompt",
        "sessionId",
        "title",
        "unscoped",
      ]);
      expect(output.hop).toBe(1);
      expect(output.maxHops).toBe(3);
      expect(output.unscoped).toBe(true);
      expect(output.instruction).toBe("STOP NOW");
      expect(output.message).toContain(CREATED_SESSION_ID);
      expect(output.message).toContain(CALLER_MODEL_STRING);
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
      expect(output.sentPrompt).toBe(sent("p", { branch: "feature/dark-mode" }));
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
      expect(output.sentPrompt).toBeUndefined();
      expect(fixture.created).toEqual([]);
      // Nothing was created, so nothing could be prompted either.
      expect(fixture.prompted).toEqual([]);
    });

    it("provided + not a git repo (or git missing): hard error, nothing created", async () => {
      gitMock.isRepo = false;

      const output = await run({ title: "t", prompt: "p", baseBranch: "main" });

      expect(output.error).toBe(
        `Cannot validate baseBranch "main": ${fixture.directory} is not a git repository, ` +
          "or git is not installed"
      );
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
      // It fails on the repo check; the branch is never looked up.
      expect(gitMock.calls.map((call) => call.fn)).toEqual(["isGitRepo"]);
    });

    it("omitted + resolves: the main worktree's branch is appended", async () => {
      gitMock.mainWorktreeBranch = "release/1.x";

      const output = await run({ title: "t", prompt: "p" });

      expect(output.baseBranch).toBe("release/1.x");
      expect(output.sentPrompt).toBe(sent("p", { branch: "release/1.x" }));
      expect(gitMock.calls).toEqual([
        { fn: "getMainWorktreeBranch", directory: fixture.directory },
      ]);
    });

    it("omitted + detached HEAD: bare prompt, baseBranch null, no error", async () => {
      gitMock.mainWorktreeBranch = null;

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.baseBranch).toBeNull();
      expect(output.sentPrompt).toBe(sent("p", { branch: null }));
      expect(output.sentPrompt).not.toContain("Base branch");
      expect(output.sessionId).toBe(CREATED_SESSION_ID);
    });

    it("omitted + not a git repo (or git missing): bare prompt, no error", async () => {
      gitMock.isRepo = false;

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.baseBranch).toBeNull();
      expect(output.sentPrompt).toBe(sent("p", { branch: null }));
      expect(output.sentPrompt).not.toContain("Base branch");
      expect(fixture.created).toHaveLength(1);
    });

    it("never validates a branch when none is requested", async () => {
      await run({ title: "t", prompt: "p" });

      expect(gitMock.calls.some((call) => call.fn === "branchExists")).toBe(false);
      expect(gitMock.calls.some((call) => call.fn === "isGitRepo")).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 6. Model resolution — an explicit `model` argument
  // -------------------------------------------------------------------------

  describe("model resolution (explicit `model`)", () => {
    it("sends exactly that provider/model and round-trips the string", async () => {
      const output = await run({ title: "t", prompt: "p", model: "anthropic/claude-opus-5" });

      expect(output.error).toBeUndefined();
      expect(output.model).toBe("anthropic/claude-opus-5");
      expect(fixture.prompted).toHaveLength(1);
      expect(fixture.prompted[0].body.model).toEqual({
        providerID: "anthropic",
        modelID: "claude-opus-5",
      });
      // An explicit model is authoritative for the MODEL — but the history is
      // still read, exactly once, because the hop depth is only knowable from
      // it (Phase 11a). It is no longer skippable.
      expect(fixture.messagesCalls).toEqual([{ path: { id: CALLER_SESSION_ID } }]);
    });

    it("splits on the FIRST slash only, so a modelID may itself contain slashes", async () => {
      const output = await run({
        title: "t",
        prompt: "p",
        model: "openrouter/meta-llama/llama-3",
      });

      expect(output.error).toBeUndefined();
      expect(fixture.prompted[0].body.model).toEqual({
        providerID: "openrouter",
        modelID: "meta-llama/llama-3",
      });
      expect(output.model).toBe("openrouter/meta-llama/llama-3");
    });

    it.each([
      ["no slash at all", "noslash"],
      ["an empty provider", "/leading"],
      ["an empty model", "trailing/"],
      ["the empty string", ""],
    ])("rejects %s and creates nothing", async (_label, value) => {
      const output = await run({ title: "t", prompt: "p", model: value });

      expect(output.error).toBe(invalidModelMessage(value));
      expect(output.sessionId).toBeUndefined();
      expect(output.sentPrompt).toBeUndefined();
      expect(output.model).toBeUndefined();
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // 7. Model resolution — falling back to the CALLING session's model
  // -------------------------------------------------------------------------

  describe("model resolution (no `model`: the caller's model)", () => {
    it("reads the calling session's history and uses its assistant model", async () => {
      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.model).toBe(CALLER_MODEL_STRING);
      expect(fixture.messagesCalls).toEqual([{ path: { id: CALLER_SESSION_ID } }]);
      expect(fixture.prompted[0].body.model).toEqual({
        providerID: CALLER_MODEL.providerID,
        modelID: CALLER_MODEL.modelID,
      });
    });

    it("picks the NEWEST assistant message when the history has several", async () => {
      fixture.setMessagesResult({
        data: [
          { info: { role: "user" } },
          { info: { role: "assistant", providerID: "openai", modelID: "gpt-4o" } },
          { info: { role: "user" } },
          { info: { role: "assistant", providerID: "anthropic", modelID: "claude-sonnet-4-5" } },
          { info: { role: "user" } },
          { info: { role: "assistant", providerID: "zed", modelID: "newest-wins" } },
        ],
      });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.model).toBe("zed/newest-wins");
      expect(fixture.prompted[0].body.model).toEqual({
        providerID: "zed",
        modelID: "newest-wins",
      });
    });

    it("SKIPS trailing user messages to reach the newest assistant one", async () => {
      fixture.setMessagesResult({
        data: [
          { info: { role: "assistant", providerID: "local", modelID: "qwen-9b" } },
          { info: { role: "user" } },
          { info: { role: "user" } },
        ],
      });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.model).toBe("local/qwen-9b");
    });

    it("hard-errors when the history holds no assistant message at all", async () => {
      fixture.setMessagesResult({ data: [{ info: { role: "user" } }] });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(UNRESOLVED_MODEL_MESSAGE);
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
    });

    it("hard-errors on an empty history", async () => {
      fixture.setMessagesResult({ data: [] });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(UNRESOLVED_MODEL_MESSAGE);
      expect(fixture.created).toEqual([]);
    });

    it("hard-errors when the newest assistant message has no providerID", async () => {
      fixture.setMessagesResult({
        data: [{ info: { role: "assistant", modelID: "claude-opus-5" } }],
      });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(UNRESOLVED_MODEL_MESSAGE);
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
    });

    it("hard-errors when the newest assistant message has no modelID", async () => {
      fixture.setMessagesResult({
        data: [{ info: { role: "assistant", providerID: "anthropic" } }],
      });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(UNRESOLVED_MODEL_MESSAGE);
      expect(fixture.created).toEqual([]);
    });

    it("hard-errors when the history lookup throws", async () => {
      // Phase 11a: the failure is now reported as an UNKNOWN HOP DEPTH, not as
      // an unresolved model — the depth check is the earlier of the two needs.
      fixture.setMessagesRejection(new Error("socket hang up"));

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(historyUnreadableMessage("socket hang up"));
      expect(output.error).not.toBe(UNRESOLVED_MODEL_MESSAGE);
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
    });

    it("hard-errors when the SDK answers with an error payload", async () => {
      fixture.setMessagesResult({ error: { data: { message: "session not found" } } });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(historyRejectedMessage("session not found"));
      expect(output.error).not.toBe(UNRESOLVED_MODEL_MESSAGE);
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // 7b. Agent resolution and validation (Phase A1)
  // -------------------------------------------------------------------------

  describe("agent resolution", () => {
    /** Run with a ToolContext whose `agent` is replaced (or unset). */
    const runAs = async (
      agent: string | undefined,
      args: Record<string, unknown>
    ): Promise<Record<string, any>> =>
      JSON.parse(
        await fixture.tools.session_handoff.execute(args, toolContext(fixture, { agent } as never))
      );

    /** Assert the tool refused and touched nothing on the server. */
    const expectNothingCreated = (): void => {
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
    };

    it("inherits the calling session's agent when no `agent` arg is given", async () => {
      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(fixture.prompted).toHaveLength(1);
      expect(fixture.prompted[0].body.agent).toBe("build");
      expect(output.agent).toBe("build");
    });

    it("sends `{ model, agent, parts }` as the promptAsync body, and nothing else", async () => {
      await run({ title: "t", prompt: "p" });

      expect(Object.keys(fixture.prompted[0].body).sort()).toEqual(["agent", "model", "parts"]);
    });

    it("puts `agent` right after `model` in the response", async () => {
      const output = await run({ title: "t", prompt: "p" });

      const keys = Object.keys(output);
      expect(keys.indexOf("agent")).toBe(keys.indexOf("model") + 1);
    });

    it("lets an explicit `agent` override the caller's, sent and echoed", async () => {
      const output = await run({ title: "t", prompt: "p", agent: "plan" });

      expect(output.error).toBeUndefined();
      expect(fixture.prompted[0].body.agent).toBe("plan");
      expect(output.agent).toBe("plan");
    });

    it("trims an explicit `agent` before validating and sending", async () => {
      const output = await run({ title: "t", prompt: "p", agent: "  plan  " });

      expect(output.error).toBeUndefined();
      expect(fixture.prompted[0].body.agent).toBe("plan");
      expect(output.agent).toBe("plan");
    });

    it("trims the calling session's agent too", async () => {
      const output = await runAs("  build  ", { title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(fixture.prompted[0].body.agent).toBe("build");
      expect(output.agent).toBe("build");
    });

    it("rejects an unknown agent, listing the available ones, and creates nothing", async () => {
      const output = await run({ title: "t", prompt: "p", agent: "nope" });

      expect(output.error).toBe("Unknown agent \"nope\". Available agents: build, plan, general");
      expect(Object.keys(output)).toEqual(["error"]);
      expectNothingCreated();
    });

    it("validates against a fixture-overridden agent list", async () => {
      fixture.setAgentsResult({ data: [{ name: "reviewer" }, { name: "docs" }] });

      const rejected = await run({ title: "t", prompt: "p", agent: "plan" });
      expect(rejected.error).toContain('Unknown agent "plan"');
      expect(rejected.error).toContain("Available agents: reviewer, docs");
      expectNothingCreated();

      const accepted = await run({ title: "t", prompt: "p", agent: "reviewer" });
      expect(accepted.error).toBeUndefined();
      expect(fixture.prompted[0].body.agent).toBe("reviewer");
    });

    it("rejects an unknown INHERITED agent the same way", async () => {
      const output = await runAs("ghost", { title: "t", prompt: "p" });

      expect(output.error).toContain('Unknown agent "ghost"');
      expect(output.error).toContain("build, plan, general");
      expectNothingCreated();
    });

    it("rejects an unknown agent before git is consulted", async () => {
      const output = await run({ title: "t", prompt: "p", agent: "nope", baseBranch: "main" });

      expect(output.error).toContain('Unknown agent "nope"');
      expect(gitMock.calls).toEqual([]);
      expectNothingCreated();
    });

    it.each([
      ["the empty string", ""],
      ["only spaces", "   "],
      ["only whitespace characters", " \t\n "],
    ])("rejects an explicit agent that is %s and creates nothing", async (_label, value) => {
      const output = await run({ title: "t", prompt: "p", agent: value });

      expect(output.error).toBe(`Invalid agent "${value}": expected a non-empty agent name`);
      expectNothingCreated();
      // Never silently falls back to the caller's agent, and never validated.
      expect(fixture.agentsCalls).toEqual([]);
    });

    it.each([
      ["undefined", undefined],
      ["the empty string", ""],
      ["only whitespace", "   "],
    ])("hard-errors when the caller's agent is %s and no `agent` arg is given", async (_label, value) => {
      const output = await runAs(value, { title: "t", prompt: "p" });

      expect(output.error).toBe(
        "Could not resolve the calling session's current agent. " +
          'Pass agent: "<name>" explicitly.'
      );
      expectNothingCreated();
      expect(fixture.agentsCalls).toEqual([]);
    });

    it("an explicit agent still works when the caller's own agent is unresolvable", async () => {
      const output = await runAs(undefined, { title: "t", prompt: "p", agent: "plan" });

      expect(output.error).toBeUndefined();
      expect(fixture.prompted[0].body.agent).toBe("plan");
    });

    it("lists agents in the current directory before session.create", async () => {
      await run({ title: "t", prompt: "p" });

      expect(fixture.agentsCalls).toEqual([{ query: { directory: fixture.directory } }]);
    });

    it("validates the agent even when `model` is explicit", async () => {
      const output = await run({
        title: "t",
        prompt: "p",
        model: "anthropic/claude-opus-5",
        agent: "nope",
      });

      expect(output.error).toContain('Unknown agent "nope"');
      expect(fixture.agentsCalls).toHaveLength(1);
      expectNothingCreated();
    });

    it("sends both the explicit model and the explicit agent", async () => {
      const output = await run({
        title: "t",
        prompt: "p",
        model: "anthropic/claude-opus-5",
        agent: "plan",
      });

      expect(output.error).toBeUndefined();
      expect(fixture.agentsCalls).toHaveLength(1);
      expect(fixture.prompted[0].body.model).toEqual({
        providerID: "anthropic",
        modelID: "claude-opus-5",
      });
      expect(fixture.prompted[0].body.agent).toBe("plan");
    });

    describe("agent-list lookup failures fail CLOSED", () => {
      it("hard-errors when `app.agents` throws, and creates nothing", async () => {
        fixture.setAgentsRejection(new Error("connection refused"));

        const output = await run({ title: "t", prompt: "p", agent: "whatever" });

        expect(output.error).toBe(lookupFailedMessage("whatever", "connection refused"));
        expect(Object.keys(output)).toEqual(["error"]);
        expect(fixture.agentsCalls).toHaveLength(1);
        expectNothingCreated();
      });

      it("hard-errors when `app.agents` rejects with a non-Error", async () => {
        fixture.setAgentsRejection("ECONNRESET");

        const output = await run({ title: "t", prompt: "p" });

        expect(output.error).toBe(lookupFailedMessage("build", "ECONNRESET"));
        expectNothingCreated();
      });

      it("hard-errors when `app.agents` answers with an `{ error }` payload", async () => {
        fixture.setAgentsResult({ error: { data: { message: "instance unavailable" } } });

        const output = await run({ title: "t", prompt: "p", agent: "whatever" });

        expect(output.error).toBe(lookupFailedMessage("whatever", "instance unavailable"));
        expectNothingCreated();
      });
    });

    describe("agent-list validation still fails OPEN on an unusable reply", () => {
      it.each([
        ["undefined", undefined],
        ["null", null],
        ["an object", { name: "build" }],
        ["a string", "build"],
      ])("proceeds, with a warning, when `data` is %s instead of an array", async (_label, data) => {
        fixture.setAgentsResult({ data });
        fixture.logs.length = 0;

        const output = await run({ title: "t", prompt: "p", agent: "whatever" });

        expect(output.error).toBeUndefined();
        expect(output.agent).toBe("whatever");
        expect(fixture.created).toHaveLength(1);
        expect(fixture.prompted[0].body.agent).toBe("whatever");
        expect(
          fixture.logs.filter(
            (entry) =>
              entry.level === "warn" &&
              entry.message === "session_handoff: agent list unavailable, skipping agent validation"
          )
        ).toHaveLength(1);
      });

      it("proceeds silently when the client has no `app` at all", async () => {
        fixture.setAppOmitted(true);

        const output = await run({ title: "t", prompt: "p", agent: "whatever" });

        expect(output.error).toBeUndefined();
        expect(output.agent).toBe("whatever");
        expect(fixture.agentsCalls).toEqual([]);
        expect(fixture.created).toHaveLength(1);
        expect(fixture.prompted[0].body.agent).toBe("whatever");
      });

      it("an EMPTY list is a fetched list: it rejects every agent, listing (none)", async () => {
        // Only an unusable reply fails open. `[]` is a real answer.
        fixture.setAgentsResult({ data: [] });

        const output = await run({ title: "t", prompt: "p", agent: "build" });

        expect(output.error).toBe('Unknown agent "build". Available agents: (none)');
        expectNothingCreated();
      });
    });

    describe("subagent / hidden policy", () => {
      const MIXED: FixtureAgent[] = [
        { name: "build", mode: "primary" },
        { name: "helper", mode: "subagent" },
        { name: "secret", hidden: true },
        { name: "everywhere", mode: "all" },
        { name: "plain" },
      ];
      const MIXED_AVAILABLE = "build, everywhere, plain";

      it("rejects an explicit subagent and creates nothing", async () => {
        fixture.setAgentsResult({ data: MIXED });

        const output = await run({ title: "t", prompt: "p", agent: "helper" });

        expect(output.error).toBe(
          'Agent "helper" cannot be used for a handoff: it is a subagent or hidden agent. ' +
            `${SUBAGENT_HINT} Available agents: ${MIXED_AVAILABLE}`
        );
        expectNothingCreated();
      });

      it("rejects an explicit hidden agent and creates nothing", async () => {
        fixture.setAgentsResult({ data: MIXED });

        const output = await run({ title: "t", prompt: "p", agent: "secret" });

        expect(output.error).toBe(
          'Agent "secret" cannot be used for a handoff: it is a subagent or hidden agent. ' +
            `Available agents: ${MIXED_AVAILABLE}`
        );
        expectNothingCreated();
      });

      it("rejects an INHERITED subagent, with the pass-explicitly hint", async () => {
        fixture.setAgentsResult({ data: MIXED });

        const output = await runAs("helper", { title: "t", prompt: "p" });

        expect(output.error).toBe(
          'Agent "helper" cannot be used for a handoff: it is a subagent or hidden agent. ' +
            `${SUBAGENT_HINT} Available agents: ${MIXED_AVAILABLE}. Pass agent: "<name>" explicitly.`
        );
        expectNothingCreated();
      });

      it("adds the pass-explicitly hint to an unknown INHERITED agent", async () => {
        const output = await runAs("ghost", { title: "t", prompt: "p" });

        expect(output.error).toBe(
          'Unknown agent "ghost". Available agents: build, plan, general. ' +
            'Pass agent: "<name>" explicitly.'
        );
        expectNothingCreated();
      });

      it("omits the pass-explicitly hint when no valid agent is available", async () => {
        fixture.setAgentsResult({ data: [{ name: "helper", mode: "subagent" }] });

        const inherited = await runAs("ghost", { title: "t", prompt: "p" });
        expect(inherited.error).toBe('Unknown agent "ghost". Available agents: (none)');

        const inheritedSubagent = await runAs("helper", { title: "t", prompt: "p" });
        expect(inheritedSubagent.error).toBe(
          'Agent "helper" cannot be used for a handoff: it is a subagent or hidden agent. ' +
            `${SUBAGENT_HINT} Available agents: (none)`
        );
        expectNothingCreated();
      });

      it.each([
        ["primary", "build"],
        ["all", "everywhere"],
        ["unset", "plain"],
      ])("accepts an agent whose mode is %s", async (_label, name) => {
        fixture.setAgentsResult({ data: MIXED });

        const output = await run({ title: "t", prompt: "p", agent: name });

        expect(output.error).toBeUndefined();
        expect(fixture.prompted[0].body.agent).toBe(name);
      });

      it("lists only valid targets, and (none) when none remain", async () => {
        fixture.setAgentsResult({
          data: [
            { name: "helper", mode: "subagent" },
            { name: "secret", hidden: true },
          ],
        });

        const output = await run({ title: "t", prompt: "p", agent: "nope" });

        expect(output.error).toBe('Unknown agent "nope". Available agents: (none)');
        expectNothingCreated();
      });

      it("ignores malformed entries inside a fetched array, without crashing", async () => {
        fixture.setAgentsResult({
          data: [null, {}, { name: 42 }, "build", { name: "plan" }, { mode: "primary" }],
        });

        const rejected = await run({ title: "t", prompt: "p", agent: "build" });
        expect(rejected.error).toBe('Unknown agent "build". Available agents: plan');
        expectNothingCreated();

        const accepted = await run({ title: "t", prompt: "p", agent: "plan" });
        expect(accepted.error).toBeUndefined();
        expect(fixture.prompted[0].body.agent).toBe("plan");
      });
    });

    describe("app.agents is never called when an earlier guard refuses", () => {
      it("skips it (and the history read) for an invalid explicit agent", async () => {
        const output = await run({ title: "t", prompt: "p", agent: "  " });

        expect(output.error).toBe('Invalid agent "  ": expected a non-empty agent name');
        expect(fixture.messagesCalls).toEqual([]);
        expect(fixture.agentsCalls).toEqual([]);
      });

      it("skips it (and the history read) for an unresolvable caller agent", async () => {
        const output = await runAs(undefined, { title: "t", prompt: "p" });

        expect(output.error).toContain("Could not resolve the calling session's current agent.");
        expect(fixture.messagesCalls).toEqual([]);
        expect(fixture.agentsCalls).toEqual([]);
      });

      it("skips it when the history read fails", async () => {
        fixture.setMessagesRejection(new Error("socket hang up"));

        const output = await run({ title: "t", prompt: "p" });

        expect(output.error).toBe(historyUnreadableMessage("socket hang up"));
        expect(fixture.agentsCalls).toEqual([]);
      });

      it("skips it when the hop cap refuses", async () => {
        fixture.setMessagesResult({ data: callerMessagesAtHop(3) });

        const output = await run({ title: "t", prompt: "p" });

        expect(output.error).toBe(hopCapMessage(3, 3));
        expect(fixture.agentsCalls).toEqual([]);
      });

      it("skips it when the model is invalid", async () => {
        const output = await run({ title: "t", prompt: "p", model: "noslash" });

        expect(output.error).toBe(invalidModelMessage("noslash"));
        expect(fixture.agentsCalls).toEqual([]);
      });
    });
  });

  // -------------------------------------------------------------------------
  // 8. Sending the prompt — failures leave the created session behind
  // -------------------------------------------------------------------------

  describe("promptAsync failures", () => {
    it("reports the created session when the send throws", async () => {
      fixture.setPromptAsyncRejection(new Error("connection reset"));

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(
        `Session ${CREATED_SESSION_ID} was created, but sending the prompt failed: connection reset`
      );
      // The session was created and is NOT deleted — the user must be told.
      expect(fixture.created).toHaveLength(1);
      expect(fixture.deleted).toEqual([]);
      // No success keys may leak alongside the error.
      expect(output.sentPrompt).toBeUndefined();
      expect(output.model).toBeUndefined();
      expect(output.sessionId).toBeUndefined();
      expect(output.instruction).toBeUndefined();
      expect(Object.keys(output)).toEqual(["error"]);
    });

    it("reports the created session when OpenCode rejects the prompt", async () => {
      fixture.setPromptAsyncResult({ error: { data: { message: "model not available" } } });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(
        `Session ${CREATED_SESSION_ID} was created, but the prompt was rejected by OpenCode: ` +
          "model not available"
      );
      expect(fixture.created).toHaveLength(1);
      expect(fixture.deleted).toEqual([]);
      expect(output.sentPrompt).toBeUndefined();
      expect(output.model).toBeUndefined();
      expect(Object.keys(output)).toEqual(["error"]);
    });

    it("treats the real 204 (no data payload) as success", async () => {
      // The endpoint answers "Prompt accepted" with no body, so `data` is
      // undefined — that must NOT be read as a failure.
      fixture.setPromptAsyncResult({});

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.sessionId).toBe(CREATED_SESSION_ID);
    });
  });

  // -------------------------------------------------------------------------
  // 9. Order of operations: every step aborts before the next one runs
  // -------------------------------------------------------------------------

  describe("order of operations", () => {
    it("an invalid model is rejected before git and before session.create", async () => {
      const output = await run({ title: "t", prompt: "p", model: "noslash" });

      expect(output.error).toBe(invalidModelMessage("noslash"));
      expect(gitMock.calls).toEqual([]);
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
      // The hop check (d) runs BEFORE model validation (e), so the history was
      // already read once — and only once.
      expect(fixture.messagesCalls).toEqual([{ path: { id: CALLER_SESSION_ID } }]);
    });

    it("reads the caller's history exactly ONCE, reused by the hop scan and the model", async () => {
      await run({ title: "t", prompt: "p" });

      expect(fixture.messagesCalls).toEqual([{ path: { id: CALLER_SESSION_ID } }]);
    });

    it("reads the history exactly once even when `model` is explicit", async () => {
      await run({ title: "t", prompt: "p", model: "anthropic/claude-opus-5" });

      expect(fixture.messagesCalls).toHaveLength(1);
    });

    it("a bad baseBranch prompts nothing, after the hop check already passed", async () => {
      const output = await run({ title: "t", prompt: "p", baseBranch: "nope" });

      expect(output.error).toBe(`Branch "nope" does not exist in ${fixture.directory}`);
      expect(fixture.messagesCalls).toHaveLength(1);
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
    });

    it("an unresolvable caller model is rejected before git and before session.create", async () => {
      fixture.setMessagesResult({ data: [] });

      const output = await run({ title: "t", prompt: "p", baseBranch: "main" });

      expect(output.error).toBe(UNRESOLVED_MODEL_MESSAGE);
      expect(gitMock.calls).toEqual([]);
      expect(fixture.created).toEqual([]);
    });

    it("resolves the model BEFORE validating the base branch", async () => {
      await run({ title: "t", prompt: "p", baseBranch: "main" });

      expect(fixture.messagesCalls).toHaveLength(1);
      expect(gitMock.calls.map((call) => call.fn)).toEqual(["isGitRepo", "branchExists"]);
    });

    it("sends the prompt only after the session exists", async () => {
      await run({ title: "t", prompt: "p" });

      expect(fixture.created).toHaveLength(1);
      expect(fixture.prompted).toHaveLength(1);
      expect(fixture.prompted[0].path.id).toBe(CREATED_SESSION_ID);
    });

    it("an unresolved model never sends a prompt even with a valid branch", async () => {
      fixture.setMessagesResult({ data: [{ info: { role: "user" } }] });

      await run({ title: "t", prompt: "p" });

      expect(fixture.prompted).toEqual([]);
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
        toolContext(fixture)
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
    await fixture.tools.session_handoff.execute({ title: "t", prompt: "p" }, toolContext(fixture));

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
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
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

  it("returns exactly the documented keys, with projectId and without draft", async () => {
    const output = await run({ title: "t", prompt: "p" });

    expect(Object.keys(output).sort()).toEqual([
      "agent",
      "baseBranch",
      "hop",
      "instruction",
      "maxHops",
      "message",
      "model",
      "projectId",
      "sentPrompt",
      "sessionId",
      "title",
    ]);
    expect(output.hop).toBe(1);
    expect(output.maxHops).toBe(3);
    expect(output.draft).toBeUndefined();
  });

  it("prompts in the CURRENT project's directory", async () => {
    await run({ title: "t", prompt: "p" });

    expect(fixture.prompted).toHaveLength(1);
    expect(fixture.prompted[0].query).toEqual({ directory: fixture.directory });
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
    expect(fixture.prompted).toEqual([]);
    // Denied before git is touched at all.
    expect(gitMock.calls).toEqual([]);
    // ...and before ANY history is read: scope is step (a), the hop cap is (b)
    // and the single `session.messages` call is (c). A denied scope must never
    // spend a request.
    expect(fixture.messagesCalls).toEqual([]);
    // ...and before any agent lookup.
    expect(fixture.agentsCalls).toEqual([]);
  });

  it("lists agents in the current project's directory when no projectId is given", async () => {
    await run({ title: "t", prompt: "p" });

    expect(fixture.agentsCalls).toEqual([{ query: { directory: fixture.directory } }]);
  });

  // "Same project" is decided by PROJECT ID, never by comparing the call's
  // directory with the stored worktree path.
  describe("an explicit OWN projectId from a directory that is not the stored path", () => {
    const runIn = async (
      directory: string,
      args: Record<string, unknown>
    ): Promise<Record<string, any>> =>
      JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(directory)));

    it("stored path differing in case/separators: no note, lookup in the call's directory", async () => {
      // Case and a trailing separator on every OS; forward slashes on Windows.
      let variant = fixture.directory.toUpperCase() + sep;
      if (process.platform === "win32") {
        variant = variant.replace(/\\/g, "/");
      }
      expect(variant).not.toBe(fixture.directory);

      const output = await runIn(variant, {
        title: "t",
        prompt: "p",
        projectId: PROJECTS.main,
        agent: "nope",
      });

      expect(output.error).toBe('Unknown agent "nope". Available agents: build, plan, general');
      expect(fixture.agentsCalls).toEqual([{ query: { directory: variant } }]);
      expectNothingCreatedHere();
    });

    const expectNothingCreatedHere = (): void => {
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
    };
  });
});

// ---------------------------------------------------------------------------
// Linked worktrees: a REAL `project.sandboxes` row, no lookup override
//
// OpenCode records a linked git worktree in the main project's `sandboxes`.
// A handoff made from there is a same-project handoff and must land in the
// project's MAIN worktree, never in the linked directory it was called from.
// ---------------------------------------------------------------------------

describe("session_handoff from a linked worktree (project.sandboxes)", () => {
  let fixture: Fixture;
  let linked: string;

  const runIn = async (
    directory: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(directory)));

  beforeAll(async () => {
    linked = mkdtempSync(join(tmpdir(), "session-manager-linked-"));
    fixture = await createFixture({
      registerProject: true,
      sandboxes: { [PROJECTS.main]: [linked] },
    });
  });

  afterAll(() => {
    fixture.cleanup();
    rmSync(linked, { recursive: true, force: true });
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  it("the linked directory is not the stored worktree (premise of the suite)", () => {
    expect(linked).not.toBe(fixture.directory);
  });

  it("no projectId: allowed, resolved to the current project, targets the MAIN worktree", async () => {
    const output = await runIn(linked, { title: "t", prompt: "p" });

    expect(output.error).toBeUndefined();
    expect(output.projectId).toBe(PROJECTS.main);
    // Resolved through the sandbox row, so it is NOT the unscoped fallback.
    expect(output.unscoped).toBeUndefined();
    expect(fixture.agentsCalls).toEqual([{ query: { directory: fixture.directory } }]);
    expect(fixture.created).toEqual([
      { body: { title: "t" }, query: { directory: fixture.directory } },
    ]);
    expect(fixture.prompted).toHaveLength(1);
    expect(fixture.prompted[0].query).toEqual({ directory: fixture.directory });
  });

  it("its own explicit projectId: allowed, targets the MAIN worktree", async () => {
    const output = await runIn(linked, { title: "t", prompt: "p", projectId: PROJECTS.main });

    expect(output.error).toBeUndefined();
    expect(output.projectId).toBe(PROJECTS.main);
    expect(fixture.agentsCalls).toEqual([{ query: { directory: fixture.directory } }]);
    expect(fixture.created[0].query?.directory).toBe(fixture.directory);
    expect(fixture.prompted[0].query?.directory).toBe(fixture.directory);
  });

  it("never addresses the linked directory in any SDK call", async () => {
    await runIn(linked, { title: "t", prompt: "p" });

    const directories = [
      ...fixture.agentsCalls.map((call) => call.query?.directory),
      ...fixture.created.map((call) => call.query?.directory),
      ...fixture.prompted.map((call) => call.query?.directory),
    ];
    expect(directories).toHaveLength(3);
    expect(directories).not.toContain(linked);
  });

  it("validates the agent against the MAIN worktree, with no cross-project note", async () => {
    const output = await runIn(linked, {
      title: "t",
      prompt: "p",
      projectId: PROJECTS.main,
      agent: "nope",
    });

    expect(output.error).toBe('Unknown agent "nope". Available agents: build, plan, general');
    expect(fixture.agentsCalls).toEqual([{ query: { directory: fixture.directory } }]);
    expect(fixture.created).toEqual([]);
  });

  it("resolves the base branch in the MAIN worktree", async () => {
    const output = await runIn(linked, { title: "t", prompt: "p", baseBranch: "main" });

    expect(output.error).toBeUndefined();
    expect(output.baseBranch).toBe("main");
    expect(gitMock.calls).toEqual([
      { fn: "isGitRepo", directory: fixture.directory },
      { fn: "branchExists", directory: fixture.directory, branch: "main" },
    ]);
  });

  it("still denies a foreign projectId from the linked worktree", async () => {
    const output = await runIn(linked, { title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.error).toBe(crossProjectDeniedMessage("session_handoff"));
    expect(fixture.created).toEqual([]);
    expect(fixture.prompted).toEqual([]);
    expect(fixture.agentsCalls).toEqual([]);
    expect(fixture.messagesCalls).toEqual([]);
  });

  it("an unregistered sibling directory is still the unscoped fallback", async () => {
    const stranger = mkdtempSync(join(tmpdir(), "session-manager-stranger-"));
    try {
      const output = await runIn(stranger, { title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.unscoped).toBe(true);
      expect(fixture.created[0].query?.directory).toBe(stranger);
    } finally {
      rmSync(stranger, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// An unusable project worktree is a HARD error, raised before ANYTHING else
//
// The target is the project's MAIN `project.worktree`. If that is missing on
// disk, empty, or a filesystem root, creating a session there would land it in
// the wrong place (or nowhere), so the handoff refuses up front: no history
// read, no agent lookup, no git, no session.
// ---------------------------------------------------------------------------

describe("session_handoff refuses an unusable project worktree", () => {
  let fixture: Fixture;
  /** A linked worktree registered in `prj_main.sandboxes`: the CALLER, so the
   *  project still resolves while `prj_main.worktree` is being broken. */
  let caller: string;

  /** Rewrite `project.worktree` through a second connection to the fixture DB. */
  const setWorktree = (projectId: string, worktree: string): void => {
    const handle = new Database(fixture.dbPath);
    try {
      handle.prepare(`UPDATE project SET worktree = ? WHERE id = ?`).run(worktree, projectId);
    } finally {
      handle.close();
    }
  };

  const runFrom = async (
    directory: string,
    args: Record<string, unknown> = {}
  ): Promise<Record<string, any>> =>
    JSON.parse(
      await fixture.tools.session_handoff.execute({ title: "t", prompt: "p", ...args }, toolContext(directory))
    );

  const run = (args: Record<string, unknown> = {}): Promise<Record<string, any>> =>
    runFrom(caller, args);

  /** Nothing was read, listed, validated or created. */
  const expectNothingHappened = (): void => {
    expect(fixture.created).toEqual([]);
    expect(fixture.prompted).toEqual([]);
    expect(fixture.agentsCalls).toEqual([]);
    // The history read (hop scan / model resolution) never ran.
    expect(fixture.messagesCalls).toEqual([]);
    expect(gitMock.calls).toEqual([]);
  };

  beforeAll(async () => {
    caller = mkdtempSync(join(tmpdir(), "session-manager-caller-"));
    fixture = await createFixture({
      registerProject: true,
      sandboxes: { [PROJECTS.main]: [caller] },
      settings: { crossProject: { enabled: true, tools: { session_handoff: true } } },
    });
  });

  afterAll(() => {
    fixture.cleanup();
    rmSync(caller, { recursive: true, force: true });
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  afterEach(() => {
    setWorktree(PROJECTS.main, fixture.directory);
    mkdirSync(PROJECT_PATHS.other, { recursive: true });
  });

  it("control: with a usable worktree the same call succeeds", async () => {
    const output = await run();

    expect(output.error).toBeUndefined();
    expect(fixture.created).toHaveLength(1);
  });

  it("main worktree removed from disk: exact error, nothing created or read", async () => {
    const removed = mkdtempSync(join(tmpdir(), "session-manager-removed-"));
    rmSync(removed, { recursive: true, force: true });
    setWorktree(PROJECTS.main, removed);

    const output = await run();

    expect(output.error).toBe(
      `Project worktree not found on disk: ${removed} (project ${PROJECTS.main}); ` +
        "refusing to create a session in a missing directory."
    );
    expect(output.sessionId).toBeUndefined();
    expectNothingHappened();
  });

  it("the same refusal with an explicit own projectId", async () => {
    const missing = join(fixture.directory, "no-such-worktree");
    setWorktree(PROJECTS.main, missing);

    const output = await run({ projectId: PROJECTS.main });

    expect(output.error).toBe(
      `Project worktree not found on disk: ${missing} (project ${PROJECTS.main}); ` +
        "refusing to create a session in a missing directory."
    );
    expectNothingHappened();
  });

  it("a worktree that is a FILE, not a directory, counts as missing", async () => {
    const file = join(fixture.directory, "worktree-is-a-file");
    writeFileSync(file, "not a directory", "utf8");
    setWorktree(PROJECTS.main, file);

    const output = await run();

    expect(output.error).toBe(
      `Project worktree not found on disk: ${file} (project ${PROJECTS.main}); ` +
        "refusing to create a session in a missing directory."
    );
    expectNothingHappened();
  });

  it("empty worktree: exact error, nothing created or read", async () => {
    setWorktree(PROJECTS.main, "");

    const output = await run();

    expect(output.error).toBe(
      `Refusing session_handoff: project ${PROJECTS.main} has no worktree recorded in ` +
        "OpenCode's project table."
    );
    expect(output.sessionId).toBeUndefined();
    expectNothingHappened();
  });

  it("filesystem-root worktree (like project `global`): exact error, nothing created or read", async () => {
    const root = parse(tmpdir()).root;
    setWorktree(PROJECTS.main, root);

    const output = await run();

    expect(output.error).toBe(
      `Refusing session_handoff: project ${PROJECTS.main} has no repository worktree ` +
        `(resolved to filesystem root ${root}).`
    );
    expect(output.sessionId).toBeUndefined();
    expectNothingHappened();
  });

  it("cross-project target whose worktree is missing on disk: exact error, nothing created or read", async () => {
    rmSync(PROJECT_PATHS.other, { recursive: true, force: true });

    // Called from the fixture directory: the project-level settings file that
    // enables cross-project access lives there, not in the linked `caller`.
    const output = await runFrom(fixture.directory, { projectId: PROJECTS.other });

    expect(output.error).toBe(
      `Project worktree not found on disk: ${PROJECT_PATHS.other} (project ${PROJECTS.other}); ` +
        "refusing to create a session in a missing directory."
    );
    expect(output.sessionId).toBeUndefined();
    expectNothingHappened();
  });

  it("cross-project target with an empty worktree: exact error, nothing created or read", async () => {
    setWorktree(PROJECTS.other, "");

    try {
      const output = await runFrom(fixture.directory, { projectId: PROJECTS.other });

      expect(output.error).toBe(
        `Refusing session_handoff: project ${PROJECTS.other} has no worktree recorded in ` +
          "OpenCode's project table."
      );
      expectNothingHappened();
    } finally {
      setWorktree(PROJECTS.other, PROJECT_PATHS.other);
    }
  });
});

describe("session_handoff scoping (cross-project enabled)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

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
    fixture.resetSessionMocks();
  });

  it("maps an allowed foreign projectId to that project's worktree", async () => {
    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.error).toBeUndefined();
    expect(output.projectId).toBe(PROJECTS.other);
    expect(fixture.created).toEqual([
      { body: { title: "t" }, query: { directory: PROJECT_PATHS.other } },
    ]);
  });

  it("sends the prompt at the TARGET project's directory, not the current one", async () => {
    // `query.directory` is the same instance selector on both calls: addressing
    // the prompt at the current project would miss the new session entirely.
    await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(fixture.prompted).toHaveLength(1);
    expect(fixture.prompted[0].query).toEqual({ directory: PROJECT_PATHS.other });
    expect(fixture.prompted[0].query?.directory).toBe(fixture.created[0].query?.directory);
    expect(fixture.prompted[0].query?.directory).not.toBe(fixture.directory);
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

  it("lists agents in the TARGET project's directory, not the caller's", async () => {
    // `query.directory` selects the instance whose agents are configured: the
    // new session lives in the TARGET project, so its agents are the ones that
    // count.
    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.error).toBeUndefined();
    expect(fixture.agentsCalls).toEqual([{ query: { directory: PROJECT_PATHS.other } }]);
    expect(fixture.agentsCalls[0].query?.directory).not.toBe(fixture.directory);
  });

  it("sends the inherited agent to the target project and echoes it", async () => {
    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.agent).toBe("build");
    expect(fixture.prompted[0].body.agent).toBe("build");
    expect(fixture.prompted[0].query).toEqual({ directory: PROJECT_PATHS.other });
  });

  it("rejects an agent unknown to the target project before creating anything", async () => {
    // The target's list is what is consulted: here it only knows "reviewer".
    fixture.setAgentsResult({ data: [{ name: "reviewer" }] });

    const output = await run({
      title: "t",
      prompt: "p",
      projectId: PROJECTS.other,
      agent: "plan",
    });

    expect(output.error).toBe(
      'Unknown agent "plan". Available agents: reviewer ' +
        `(checked against the agents of ${PROJECT_PATHS.other})`
    );
    expect(fixture.agentsCalls).toEqual([{ query: { directory: PROJECT_PATHS.other } }]);
    // Validation runs before session.create: nothing exists to clean up.
    expect(fixture.created).toEqual([]);
    expect(fixture.prompted).toEqual([]);
  });

  it("names the target project on a cannot-be-used rejection too", async () => {
    fixture.setAgentsResult({ data: [{ name: "reviewer" }, { name: "helper", mode: "subagent" }] });

    const output = await run({
      title: "t",
      prompt: "p",
      projectId: PROJECTS.other,
      agent: "helper",
    });

    expect(output.error).toBe(
      'Agent "helper" cannot be used for a handoff: it is a subagent or hidden agent. ' +
        `${SUBAGENT_HINT} Available agents: reviewer (checked against the agents of ${PROJECT_PATHS.other})`
    );
    expect(fixture.created).toEqual([]);
  });

  it("puts the target-project note BEFORE the inherited hint", async () => {
    // The caller's inherited "build" is unknown to the target project.
    fixture.setAgentsResult({ data: [{ name: "reviewer" }] });

    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.error).toBe(
      'Unknown agent "build". Available agents: reviewer ' +
        `(checked against the agents of ${PROJECT_PATHS.other}). ` +
        'Pass agent: "<name>" explicitly.'
    );
    expect(fixture.created).toEqual([]);
  });

  it("adds no target-project note when the handoff stays in the current directory", async () => {
    fixture.setAgentsResult({ data: [{ name: "reviewer" }] });

    const output = await run({ title: "t", prompt: "p", agent: "plan" });

    expect(output.error).toBe('Unknown agent "plan". Available agents: reviewer');
  });

  it("validates the agent before git is touched on a cross-project call", async () => {
    const output = await run({
      title: "t",
      prompt: "p",
      projectId: PROJECTS.other,
      agent: "nope",
      baseBranch: "main",
    });

    expect(output.error).toContain('Unknown agent "nope"');
    expect(gitMock.calls).toEqual([]);
    expect(fixture.created).toEqual([]);
  });

  it("reports an unknown projectId once access is granted", async () => {
    const output = await run({ title: "t", prompt: "p", projectId: "prj_nope" });

    expect(output.error).toBe("Unknown project id: prj_nope");
    expect(fixture.created).toEqual([]);
    expect(fixture.prompted).toEqual([]);
    // The unknown-project check runs in step (a), before the hop cap (b) and
    // before the single history read (c).
    expect(fixture.messagesCalls).toEqual([]);
  });
});

// ===========================================================================
// Phase 11a — the HOP CAP
//
// `session_handoff` creates a session AND sends its prompt, so the handed-off
// session inherits the same tools and the same config and can hand off again.
// The cap bounds that chain: every sent prompt ends with
// `[session-manager:hop=<N>/<MAX>]`, and the next handoff in the chain reads the
// highest `<N>` back out of the calling session's history.
//
// `<MAX>` inside a marker is INFORMATIONAL. The enforced limit is always the
// CURRENT `handoff.maxHops` setting of the CALLING project.
// ===========================================================================

describe("session_handoff hop cap (default handoff.maxHops: 3)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    // No `settings` at all: the default cap of 3 has to come from the schema.
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  describe("a fresh session (no marker in history)", () => {
    it("is hop 1 of 3 and stamps the marker exactly once", async () => {
      const output = await run({ title: "t", prompt: "Start here." });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(1);
      expect(output.maxHops).toBe(3);

      const text = fixture.prompted[0].body.parts[0].text;
      expect(text).toContain("[session-manager:hop=1/3]");
      expect(countMarkers(text)).toBe(1);
      expect(text).toBe(sent("Start here."));
    });

    it("counts 0 hops when the history has no `parts` at all", async () => {
      // `defaultCallerMessages()` omits `parts` — a message without them must
      // be skipped, not throw.
      fixture.setMessagesResult({ data: defaultCallerMessages() });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(1);
    });

    it("counts 0 hops when the history is completely empty of text", async () => {
      fixture.setMessagesResult({
        data: [
          { info: { role: "user" }, parts: [] },
          { info: { role: "assistant", providerID: "a", modelID: "b" }, parts: [] },
        ],
      });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.hop).toBe(1);
      expect(output.model).toBe("a/b");
    });
  });

  describe("the depth walk", () => {
    it("history at hop 1 becomes hop 2", async () => {
      fixture.setMessagesResult({ data: callerMessagesAtHop(1) });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(2);
      expect(output.maxHops).toBe(3);
      expect(fixture.prompted[0].body.parts[0].text).toBe(sent("p", { hop: 2 }));
    });

    it("history at hop 2 becomes hop 3 — the last allowed one", async () => {
      fixture.setMessagesResult({ data: callerMessagesAtHop(2) });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(3);
      expect(fixture.prompted[0].body.parts[0].text).toBe(sent("p", { hop: 3 }));
      expect(fixture.created).toHaveLength(1);
    });

    it("history at hop 3 is REFUSED, and nothing is created or prompted", async () => {
      fixture.setMessagesResult({ data: callerMessagesAtHop(3) });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(hopCapMessage(3, 3));
      expect(Object.keys(output)).toEqual(["error"]);
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
      // The refusal happens after the single history read, before git.
      expect(fixture.messagesCalls).toHaveLength(1);
      expect(gitMock.calls).toEqual([]);
    });

    it("history deeper than the cap is refused too, reporting the real depth", async () => {
      fixture.setMessagesResult({ data: callerMessagesAtHop(9) });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(hopCapMessage(9, 3));
      expect(fixture.created).toEqual([]);
    });

    it("refuses even with an explicit model and an explicit valid baseBranch", async () => {
      fixture.setMessagesResult({ data: callerMessagesAtHop(3) });

      const output = await run({
        title: "t",
        prompt: "p",
        model: "anthropic/claude-opus-5",
        baseBranch: "main",
      });

      expect(output.error).toBe(hopCapMessage(3, 3));
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
      expect(gitMock.calls).toEqual([]);
    });
  });

  describe("the current setting wins over the marker's own MAX half", () => {
    it("allows hop 3 when the marker claims `2/2` but the setting says 3", async () => {
      fixture.setMessagesResult({ data: callerMessagesWithTexts(`x ${hopMarker(2, 2)}`) });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(3);
      expect(output.maxHops).toBe(3);
    });

    it("refuses at hop 4 even when the marker claims a MAX of 99", async () => {
      fixture.setMessagesResult({ data: callerMessagesWithTexts(`x ${hopMarker(3, 99)}`) });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(hopCapMessage(3, 3));
      expect(output.error).not.toContain("99");
      expect(fixture.created).toEqual([]);
    });
  });

  describe("the HIGHEST marker wins", () => {
    it("across several messages, in ascending order", async () => {
      fixture.setMessagesResult({
        data: callerMessagesWithTexts(hopMarker(1, 3), hopMarker(2, 3)),
      });

      expect((await run({ title: "t", prompt: "p" })).hop).toBe(3);
    });

    it("across several messages, in DESCENDING order", async () => {
      fixture.setMessagesResult({
        data: callerMessagesWithTexts(hopMarker(2, 3), hopMarker(1, 3)),
      });

      expect((await run({ title: "t", prompt: "p" })).hop).toBe(3);
    });

    it("across several markers inside ONE text part, in any order", async () => {
      fixture.setMessagesResult({
        data: callerMessagesWithTexts(
          `first ${hopMarker(2, 3)} then ${hopMarker(1, 3)} and ${hopMarker(2, 9)}`
        ),
      });

      expect((await run({ title: "t", prompt: "p" })).hop).toBe(3);
    });

    it("across several text parts of the SAME message", async () => {
      fixture.setMessagesResult({
        data: [
          {
            info: { role: "user" },
            parts: [
              { type: "text", text: hopMarker(1, 3) },
              { type: "text", text: hopMarker(2, 3) },
            ],
          },
          ...defaultCallerMessages(),
        ],
      });

      expect((await run({ title: "t", prompt: "p" })).hop).toBe(3);
    });

    it("is not confused by a later, LOWER marker (no lastIndex leakage)", async () => {
      // A `/g` regex reused across messages would skip matches if `lastIndex`
      // were shared. Long texts on purpose, so a leaked offset would land past
      // the marker in the next part.
      const long = "filler ".repeat(40);
      fixture.setMessagesResult({
        data: callerMessagesWithTexts(
          `${long}${hopMarker(2, 3)}${long}`,
          `${hopMarker(1, 3)} early`,
          `${long}${hopMarker(1, 3)}`
        ),
      });

      expect((await run({ title: "t", prompt: "p" })).hop).toBe(3);
    });
  });

  describe("parts that are not scannable text are ignored, never fatal", () => {
    it("ignores a marker inside a non-text part", async () => {
      fixture.setMessagesResult({
        data: [
          {
            info: { role: "user" },
            parts: [
              { type: "tool", text: hopMarker(3, 3) },
              { type: "reasoning", text: hopMarker(3, 3) },
              { type: "file", text: hopMarker(3, 3) },
            ],
          },
          ...defaultCallerMessages(),
        ],
      });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(1);
    });

    it("ignores a text part whose `text` is not a string", async () => {
      fixture.setMessagesResult({
        data: [
          {
            info: { role: "user" },
            parts: [
              { type: "text", text: 3 as unknown as string },
              { type: "text", text: null as unknown as string },
              { type: "text", text: { hop: 3 } as unknown as string },
              { type: "text" },
            ],
          },
          ...defaultCallerMessages(),
        ],
      });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(1);
    });

    it("ignores a part with no `type` at all, even when its text holds a marker", async () => {
      fixture.setMessagesResult({
        data: [
          { info: { role: "user" }, parts: [{ text: hopMarker(3, 3) }] },
          ...defaultCallerMessages(),
        ],
      });

      expect((await run({ title: "t", prompt: "p" })).hop).toBe(1);
    });

    it("ignores marker-SHAPED text that does not match the pattern", async () => {
      fixture.setMessagesResult({
        data: callerMessagesWithTexts(
          "[session-manager:hop=x/3] [session-manager:hop=/3] [session-manager:hop=3]",
          "[session-manager: hop=3/3] [SESSION-MANAGER:HOP=3/3]"
        ),
      });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(1);
    });
  });

  describe("marker composition with the base-branch line", () => {
    it("is prompt, then the base-branch line, then the marker — exactly", async () => {
      gitMock.mainWorktreeBranch = "release/2.x";
      fixture.setMessagesResult({ data: callerMessagesAtHop(1) });

      const output = await run({ title: "t", prompt: "Body of the prompt." });

      expect(output.sentPrompt).toBe(
        "Body of the prompt." +
          "\n\nBase branch: release/2.x" +
          "\n\n[session-manager:hop=2/3]"
      );
      expect(fixture.prompted[0].body.parts[0].text).toBe(output.sentPrompt);
      // Order proof: the marker is after the branch line, not before it.
      expect(output.sentPrompt.indexOf("Base branch:")).toBeLessThan(
        output.sentPrompt.indexOf("[session-manager:hop=")
      );
    });

    it("is prompt then marker when no branch resolves", async () => {
      gitMock.mainWorktreeBranch = null;
      fixture.setMessagesResult({ data: callerMessagesAtHop(2) });

      const output = await run({ title: "t", prompt: "Body." });

      expect(output.sentPrompt).toBe("Body.\n\n[session-manager:hop=3/3]");
    });
  });

  describe("the response", () => {
    it("carries `hop` and `maxHops` next to every pre-existing key", async () => {
      fixture.setMessagesResult({ data: callerMessagesAtHop(1) });

      const output = await run({ title: "Keys", prompt: "p" });

      expect(Object.keys(output).sort()).toEqual([
        "agent",
        "baseBranch",
        "hop",
        "instruction",
        "maxHops",
        "message",
        "model",
        "projectId",
        "sentPrompt",
        "sessionId",
        "title",
      ]);
      expect(output.hop).toBe(2);
      expect(output.maxHops).toBe(3);
      expect(output.instruction).toBe("STOP NOW");
      expect(output.title).toBe("Keys");
      expect(output.model).toBe(CALLER_MODEL_STRING);
    });

    it("reports only `error` on a refusal, with no hop keys leaking", async () => {
      fixture.setMessagesResult({ data: callerMessagesAtHop(3) });

      const output = await run({ title: "t", prompt: "p" });

      expect(Object.keys(output)).toEqual(["error"]);
      expect(output.hop).toBeUndefined();
      expect(output.maxHops).toBeUndefined();
      expect(output.sentPrompt).toBeUndefined();
    });
  });

  describe("the history read is now ALWAYS fatal when it fails", () => {
    it("a thrown lookup refuses, even with an explicit model", async () => {
      fixture.setMessagesRejection(new Error("socket hang up"));

      const output = await run({
        title: "t",
        prompt: "p",
        model: "anthropic/claude-opus-5",
      });

      expect(output.error).toBe(historyUnreadableMessage("socket hang up"));
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
      expect(gitMock.calls).toEqual([]);
    });

    it("an `{ error }` payload refuses, even with an explicit model", async () => {
      fixture.setMessagesResult({ error: { data: { message: "session not found" } } });

      const output = await run({
        title: "t",
        prompt: "p",
        model: "anthropic/claude-opus-5",
      });

      expect(output.error).toBe(historyRejectedMessage("session not found"));
      expect(fixture.created).toEqual([]);
      expect(fixture.prompted).toEqual([]);
      expect(gitMock.calls).toEqual([]);
    });

    it("stringifies a non-Error rejection instead of hiding it", async () => {
      fixture.setMessagesRejection("ECONNRESET");

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(historyUnreadableMessage("ECONNRESET"));
      expect(fixture.created).toEqual([]);
    });

    it("stringifies an opaque `{ error }` payload instead of hiding it", async () => {
      fixture.setMessagesResult({ error: { status: 503 } });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBe(historyRejectedMessage('{"status":503}'));
      expect(fixture.created).toEqual([]);
    });
  });
});

describe("session_handoff hop cap (handoff.maxHops: 0 disables handoff)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: { handoff: { maxHops: 0 } },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  it("refuses with the disabled message and reads NO history at all", async () => {
    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(HANDOFF_DISABLED_MESSAGE);
    expect(Object.keys(output)).toEqual(["error"]);
    // The whole point of the early exit: a disabled handoff costs nothing.
    expect(fixture.messagesCalls).toEqual([]);
    expect(fixture.agentsCalls).toEqual([]);
    expect(fixture.created).toEqual([]);
    expect(fixture.prompted).toEqual([]);
    expect(gitMock.calls).toEqual([]);
  });

  it("refuses before the history read even with a model and a baseBranch given", async () => {
    const output = await run({
      title: "t",
      prompt: "p",
      model: "anthropic/claude-opus-5",
      baseBranch: "main",
    });

    expect(output.error).toBe(HANDOFF_DISABLED_MESSAGE);
    expect(fixture.messagesCalls).toEqual([]);
    expect(gitMock.calls).toEqual([]);
    expect(fixture.created).toEqual([]);
  });

  it("refuses with the disabled message, not the depth message", async () => {
    fixture.setMessagesResult({ data: callerMessagesAtHop(2) });

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(HANDOFF_DISABLED_MESSAGE);
    expect(output.error).not.toContain("hop(s) deep");
  });

  it("refuses with the disabled message even when the history lookup would THROW", async () => {
    // The strongest ordering proof available: if the read happened first, its
    // own hard error would win and this assertion would see that instead.
    fixture.setMessagesRejection(new Error("socket hang up"));

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(HANDOFF_DISABLED_MESSAGE);
    expect(output.error).not.toContain("socket hang up");
    expect(fixture.messagesCalls).toEqual([]);
  });

  it("refuses with the disabled message even when the SDK would REJECT the lookup", async () => {
    fixture.setMessagesResult({ error: { data: { message: "session not found" } } });

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(HANDOFF_DISABLED_MESSAGE);
    expect(output.error).not.toContain("session not found");
    expect(fixture.messagesCalls).toEqual([]);
  });

  it("refuses with the disabled message even when the caller's model is unresolvable", async () => {
    fixture.setMessagesResult({ data: [] });

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(HANDOFF_DISABLED_MESSAGE);
    expect(fixture.messagesCalls).toEqual([]);
  });
});

describe("session_handoff hop cap (handoff.maxHops: 1 — one hop, then stop)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: { handoff: { maxHops: 1 } },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  it("allows the FIRST handoff, stamped 1/1", async () => {
    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBeUndefined();
    expect(output.hop).toBe(1);
    expect(output.maxHops).toBe(1);
    expect(fixture.prompted[0].body.parts[0].text).toBe(sent("p", { hop: 1, maxHops: 1 }));
  });

  it("refuses the SECOND one, from the marker the first left behind", async () => {
    fixture.setMessagesResult({ data: callerMessagesAtHop(1, 1) });

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(hopCapMessage(1, 1));
    expect(fixture.created).toEqual([]);
    expect(fixture.prompted).toEqual([]);
  });

  it("refuses when the marker claims a MAX of 99 — the SETTING is the limit", async () => {
    fixture.setMessagesResult({ data: callerMessagesWithTexts(`x ${hopMarker(1, 99)}`) });

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(hopCapMessage(1, 1));
    expect(fixture.created).toEqual([]);
  });
});

describe("session_handoff hop cap (handoff.maxHops: 5 — a marker's MAX cannot shrink it)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: { handoff: { maxHops: 5 } },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  it("allows hop 3 when the history marker says `2/2`", async () => {
    fixture.setMessagesResult({ data: callerMessagesAtHop(2, 2) });

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBeUndefined();
    expect(output.hop).toBe(3);
    expect(output.maxHops).toBe(5);
    expect(fixture.prompted[0].body.parts[0].text).toBe(sent("p", { hop: 3, maxHops: 5 }));
  });

  it("allows the last hop, 5", async () => {
    fixture.setMessagesResult({ data: callerMessagesAtHop(4, 5) });

    expect((await run({ title: "t", prompt: "p" })).hop).toBe(5);
  });

  it("refuses the sixth", async () => {
    fixture.setMessagesResult({ data: callerMessagesAtHop(5, 5) });

    expect((await run({ title: "t", prompt: "p" })).error).toBe(hopCapMessage(5, 5));
  });
});

describe("session_handoff hop cap (a large custom cap of 10)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: { handoff: { maxHops: 10 } },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  it("stamps 1/10 on a fresh session", async () => {
    const output = await run({ title: "t", prompt: "p" });

    expect(output.hop).toBe(1);
    expect(output.maxHops).toBe(10);
    expect(fixture.prompted[0].body.parts[0].text).toBe(sent("p", { hop: 1, maxHops: 10 }));
  });

  it("allows the whole chain up to hop 10", async () => {
    for (let currentHop = 1; currentHop <= 9; currentHop++) {
      fixture.resetSessionMocks();
      fixture.setMessagesResult({ data: callerMessagesAtHop(currentHop, 10) });

      const output = await run({ title: "t", prompt: "p" });

      expect(output.error).toBeUndefined();
      expect(output.hop).toBe(currentHop + 1);
    }
  });

  it("refuses hop 11", async () => {
    fixture.setMessagesResult({ data: callerMessagesAtHop(10, 10) });

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(hopCapMessage(10, 10));
    expect(fixture.created).toEqual([]);
  });
});

describe("session_handoff hop cap (a malformed session-manager.jsonc falls back to 3)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    // jsonc-parser recovers from syntax errors, so without the explicit
    // `ParseError[]` check this file would yield `maxHops: 99`. The loader must
    // discard the whole file instead — fail-closed at the DEFAULT of 3, never
    // at "no cap".
    fixture = await createFixture({
      registerProject: true,
      settings: `{ "handoff": { "maxHops": 99, ]]]`,
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  it("stamps the DEFAULT cap of 3, not the 99 in the broken file", async () => {
    const output = await run({ title: "t", prompt: "p" });

    expect(output.maxHops).toBe(3);
    expect(fixture.prompted[0].body.parts[0].text).toBe(sent("p"));
  });

  it("still refuses at hop 3, so the broken file did not lift the cap", async () => {
    fixture.setMessagesResult({ data: callerMessagesAtHop(3) });

    const output = await run({ title: "t", prompt: "p" });

    expect(output.error).toBe(hopCapMessage(3, 3));
    expect(fixture.created).toEqual([]);
  });
});

describe("session_handoff hop cap (an unusable maxHops value never widens the cap)", () => {
  /**
   * Each value gets its own fixture, because the plugin's `projectDirectory` is
   * module-global and the settings file is read from it at handoff time.
   * `-1` and `2.5` fail the zod schema (`int().min(0)`); the non-numbers are
   * dropped by the merge's `typeof === "number"` guard. All six must land on
   * the schema default of 3.
   */
  it.each([
    ["a negative number", -1],
    ["a fractional number", 2.5],
    ["a numeric string", "3"],
    ["null", null],
    ["a boolean", true],
    ["an array", []],
  ])("%s falls back to the default cap of 3", async (_label, value) => {
    const fixture = await createFixture({
      registerProject: true,
      settings: { handoff: { maxHops: value } },
    });
    try {
      gitMock.reset();

      const fresh = JSON.parse(
        await fixture.tools.session_handoff.execute({ title: "t", prompt: "p" }, toolContext(fixture))
      );
      expect(fresh.error).toBeUndefined();
      expect(fresh.maxHops).toBe(3);

      fixture.resetSessionMocks();
      fixture.setMessagesResult({ data: callerMessagesAtHop(3) });

      const capped = JSON.parse(
        await fixture.tools.session_handoff.execute({ title: "t", prompt: "p" }, toolContext(fixture))
      );
      expect(capped.error).toBe(hopCapMessage(3, 3));
      expect(fixture.created).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("session_handoff hop cap (cross-project: the CALLER's cap applies)", () => {
  let fixture: Fixture;

  const run = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_handoff.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    // The caller's project caps at 1. The TARGET project has no config file at
    // all, so if the cap were read from the target it would be the default 3
    // and the second test below would pass instead of refusing.
    fixture = await createFixture({
      registerProject: true,
      settings: {
        crossProject: { enabled: true, tools: { session_handoff: true } },
        handoff: { maxHops: 1 },
      },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  beforeEach(() => {
    gitMock.reset();
    fixture.resetSessionMocks();
  });

  it("stamps the caller's cap while creating and prompting in the TARGET project", async () => {
    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.error).toBeUndefined();
    expect(output.projectId).toBe(PROJECTS.other);
    expect(output.hop).toBe(1);
    expect(output.maxHops).toBe(1);
    expect(output.sentPrompt).toBe(sent("p", { hop: 1, maxHops: 1 }));

    // The cap is the caller's; the DIRECTORY is still the target's, on both calls.
    expect(fixture.created[0].query).toEqual({ directory: PROJECT_PATHS.other });
    expect(fixture.prompted[0].query).toEqual({ directory: PROJECT_PATHS.other });
    expect(fixture.prompted[0].query?.directory).not.toBe(fixture.directory);
  });

  it("refuses a cross-project handoff past the CALLER's cap", async () => {
    fixture.setMessagesResult({ data: callerMessagesAtHop(1, 1) });

    const output = await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(output.error).toBe(hopCapMessage(1, 1));
    expect(fixture.created).toEqual([]);
    expect(fixture.prompted).toEqual([]);
  });

  it("reads the caller's OWN session id for the depth scan, not the target's", async () => {
    await run({ title: "t", prompt: "p", projectId: PROJECTS.other });

    expect(fixture.messagesCalls).toEqual([{ path: { id: CALLER_SESSION_ID } }]);
  });
});
