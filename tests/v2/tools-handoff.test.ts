/**
 * V2 `session_handoff` against a fake plugin context.
 */

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getMainWorktreePath } from "../../src/runtime/git";
import { recordBinding, resetBindingCache } from "../../src/runtime/handoff-policy";
import { resetLogger } from "../../src/runtime/logger";
import { createPermissionStore } from "../../src/runtime/permissions";
import { loadSettings, resetSettingsCache, setAdminConfigDirForTests } from "../../src/runtime/settings";
import { call, initGitRepo, makeSession, opencodeConfig, setupPlugin, type FakeOptions } from "./fake-context";

/**
 * Global receiver policy for the cross-project cases: the default
 * `handoff.receive.otherProjects` is deny (Epic K), so a cross-project
 * handoff needs the sender's project on the GLOBAL allowList.
 *
 * A4: the default `handoff.send.otherProjects` is `deny` now (BREAKING, was
 * `ask`). These cases exercise the allowed / ask path, so the sender cell is
 * configured explicitly as `ask` (the prompt path the tests were written for).
 */
const TRUST_CURRENT_PROJECT = { send: { otherProjects: "ask" }, receive: { allowList: ["prj_current"] } };

describe("V2 session_handoff", () => {
  let root: string;
  let project: string;
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sm-v2-handoff-"));
    const home = join(root, "home");
    project = join(root, "project");
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    // Same-project handoff needs a git-resolvable project root (Epic K root rule).
    initGitRepo(project);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // No admin tier unless a test injects one: the real %ProgramData%\opencode must never be read.
    setAdminConfigDirForTests(null);
    resetSettingsCache();
  });

  afterEach(async () => {
    // Policy audit lines are queued without awaiting: drain them before removing the temp home.
    await createPermissionStore().flush();
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    // Restore the platform admin directory (the seam is module state).
    setAdminConfigDirForTests(undefined);
    resetSettingsCache();
    resetLogger();
    rmSync(root, { recursive: true, force: true });
  });

  function setup(extra: Partial<FakeOptions> = {}, caller: Record<string, unknown> = {}) {
    return setupPlugin({
      directory: project,
      sessions: [makeSession({ id: "ses_caller", directory: project, ...caller })],
      messages: { ses_caller: [] },
      ...extra,
    });
  }

  function writeProjectSettings(settings: unknown): void {
    mkdirSync(join(project, ".opencode"), { recursive: true });
    writeFileSync(join(project, ".opencode", "opencode.jsonc"), opencodeConfig(settings), "utf8");
  }

  /** Cross-project grants are only honored from the GLOBAL file (ADR 0004 amendment 2026-10-20). */
  function writeGlobalSettings(settings: unknown): void {
    const dir = join(root, "home", ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "opencode.jsonc"), opencodeConfig(settings), "utf8");
  }

  /** The default target: the main worktree when the temp dir is inside a repo, else the project dir. */
  function expectedDefaultTarget(): string {
    return resolve(getMainWorktreePath(project) ?? project);
  }

  it("creates a top-level session with the caller's agent and model, then sends the prompt", async () => {
    const fake = await setup();
    const { ok, body } = await call(fake, "session_handoff", { title: "Next", prompt: "Continue the work" });

    expect(ok).toBe(true);
    expect(body.instruction).toBe("STOP NOW");
    expect(body).toMatchObject({ agent: "build", model: "anthropic/claude-opus-5", hop: 1, maxHops: 3 });

    expect(fake.created).toHaveLength(1);
    const input = fake.created[0];
    expect(input.parentID).toBeUndefined();
    expect(input.title).toBe("Next");
    expect(input.agent).toBe("build");
    expect(input.model).toEqual({ id: "claude-opus-5", providerID: "anthropic" });
    expect(input.location).toEqual({ directory: expectedDefaultTarget() });
    expect(input.metadata).toEqual({ "session-manager": { hop: 1, maxHops: 3, from: "ses_caller" } });

    expect(fake.prompts).toHaveLength(1);
    expect(fake.prompts[0].sessionID).toBe(body.sessionId);
    expect(fake.prompts[0].text.startsWith("[from session ses_caller] Continue the work")).toBe(true);
    expect(fake.prompts[0].text.endsWith("[session-manager:hop=1/3]")).toBe(true);
    expect(body.sentPrompt).toBe(fake.prompts[0].text);
  });

  it("honours explicit agent, model and directory", async () => {
    const target = join(project, "sub");
    mkdirSync(target, { recursive: true });
    const fake = await setup();
    const { ok, body } = await call(fake, "session_handoff", {
      title: "Next",
      prompt: "Go",
      agent: "plan",
      model: "openai/gpt-6",
      directory: target,
    });

    expect(ok).toBe(true);
    expect(body.directory).toBe(resolve(target));
    expect(fake.created[0]).toMatchObject({
      agent: "plan",
      model: { providerID: "openai", id: "gpt-6" },
      location: { directory: resolve(target) },
    });
  });

  it("keeps the caller's model variant when the model is inherited", async () => {
    const fake = await setup({}, { model: { id: "m", providerID: "p", variant: "high" } });
    await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(fake.created[0].model).toEqual({ id: "m", providerID: "p", variant: "high" });
  });

  it("counts hops from session metadata and ignores markers then", async () => {
    const fake = await setup(
      { messages: { ses_caller: [{ id: "u", type: "user", time: { created: 1 }, text: "x [session-manager:hop=3/3]" }] } },
      { metadata: { "session-manager": { hop: 2 } } }
    );
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(true);
    expect(body.hop).toBe(3);
  });

  it("falls back to the legacy marker in user entries when metadata has no hop", async () => {
    const fake = await setup({
      messages: { ses_caller: [{ id: "u", type: "user", time: { created: 1 }, text: "x [session-manager:hop=2/3]" }] },
    });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(true);
    expect(body.hop).toBe(3);
  });

  it("ignores a marker quoted in tool output (regression)", async () => {
    const fake = await setup({
      messages: {
        ses_caller: [
          {
            id: "a",
            type: "assistant",
            time: { created: 1 },
            content: [
              { type: "text", text: "I read the file" },
              {
                type: "tool",
                id: "t1",
                name: "read",
                state: {
                  status: "completed",
                  input: { path: "log.txt" },
                  content: [{ type: "text", text: "old prompt [session-manager:hop=3/3]" }],
                },
              },
            ],
          },
        ],
      },
    });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(true);
    expect(body.hop).toBe(1);
  });

  it("refuses beyond maxHops and creates nothing", async () => {
    const fake = await setup({}, { metadata: { "session-manager": { hop: 3 } } });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(false);
    expect(body.error).toContain("already 3 handoff hop(s) deep");
    expect(fake.created).toHaveLength(0);
  });

  it("refuses when handoff.maxHops is 0", async () => {
    writeProjectSettings({ handoff: { maxHops: 0 } });
    const fake = await setup();
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(false);
    expect(body.error).toContain("handoff.maxHops is 0");
  });

  it("refuses when the caller's history cannot be read (depth unknown)", async () => {
    const fake = await setup({ contextFails: true });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(false);
    expect(body.error).toContain("determine the handoff depth");
    expect(fake.created).toHaveLength(0);
  });

  it("rejects subagents, hidden and unknown agents before creating anything", async () => {
    const fake = await setup();

    const sub = await call(fake, "session_handoff", { title: "t", prompt: "p", agent: "explore" });
    expect(sub.body.error).toContain("subagent or hidden agent");
    expect(sub.body.error).toContain(
      "Subagents only run inside a parent session: hand off to a primary agent instead."
    );

    const hidden = await call(fake, "session_handoff", { title: "t", prompt: "p", agent: "hidden-ops" });
    expect(hidden.body.error).toContain("subagent or hidden agent");
    expect(hidden.body.error).not.toContain("Subagents only run inside a parent session");

    const unknown = await call(fake, "session_handoff", { title: "t", prompt: "p", agent: "nobody" });
    expect(unknown.body.error).toContain('Unknown agent "nobody"');
    expect(unknown.body.error).toContain("Available agents: build, plan");

    expect(fake.created).toHaveLength(0);
  });

  describe("agent list retry (cold location)", () => {
    const PRIMARY = [{ id: "build", name: "build", mode: "primary" as const, hidden: false }];

    /** Run a handoff while only `setTimeout` is faked: each retry sleep is advanced as soon as it is scheduled. */
    async function callWithFakeSleep(fake: Awaited<ReturnType<typeof setup>>, agent?: string) {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        let settled = false;
        const args = agent === undefined ? { title: "t", prompt: "p" } : { title: "t", prompt: "p", agent };
        const pending = call(fake, "session_handoff", args).finally(() => {
          settled = true;
        });
        // 7 sleeps of 500 ms (3.5 s) at most; the loop advances until the handler settles.
        while (!settled) {
          await vi.advanceTimersByTimeAsync(250);
          // Let real (non-timer) I/O of the handler make progress.
          await new Promise<void>((done) => setImmediate(done));
        }
        return await pending;
      } finally {
        vi.useRealTimers();
      }
    }

    it("retries an empty agent list once and succeeds when the second lookup is populated", async () => {
      const fake = await setup({ agentLists: [[], PRIMARY] });
      const { ok, body } = await callWithFakeSleep(fake);

      expect(ok).toBe(true);
      expect(body.agent).toBe("build");
      expect(fake.agentListCalls).toBe(2);
      expect(fake.created).toHaveLength(1);
    });

    it("gives up after 8 lookups on an always-empty list with a retry hint, creating nothing", async () => {
      const fake = await setup({ agentLists: [[]] });
      const { ok, body } = await callWithFakeSleep(fake);

      expect(ok).toBe(false);
      expect(body.error).toContain("is empty");
      expect(body.error).toContain("retry");
      expect(body.error).not.toContain("Unknown agent");
      expect(body.error).not.toContain("(none)");
      expect(fake.agentListCalls).toBe(8);
      expect(fake.created).toHaveLength(0);
    });

    it("retries a non-empty list that lacks the agent and reports Unknown agent after 8 lookups", async () => {
      const fake = await setup({ agentLists: [PRIMARY] });
      const { ok, body } = await callWithFakeSleep(fake, "nobody");

      expect(ok).toBe(false);
      expect(body.error).toContain('Unknown agent "nobody"');
      expect(body.error).toContain("Available agents: build");
      expect(fake.agentListCalls).toBe(8);
      expect(fake.created).toHaveLength(0);
    });

    it("retries a partial list (build, plan) and succeeds once the full list has the agent", async () => {
      const PARTIAL = [
        { id: "build", name: "build", mode: "primary" as const, hidden: false },
        { id: "plan", name: "plan", mode: "primary" as const, hidden: false }
      ];
      const FULL = [...PARTIAL, { id: "reviewer", name: "reviewer", mode: "primary" as const, hidden: false }];
      const fake = await setup({ agentLists: [PARTIAL, FULL] });
      const { ok, body } = await callWithFakeSleep(fake, "reviewer");

      expect(ok).toBe(true);
      expect(body.agent).toBe("reviewer");
      expect(fake.agentListCalls).toBe(2);
      expect(fake.created).toHaveLength(1);
    });

    it("gives up on an always-partial list: Unknown agent with the list, 8 lookups, nothing created", async () => {
      const PARTIAL = [
        { id: "build", name: "build", mode: "primary" as const, hidden: false },
        { id: "plan", name: "plan", mode: "primary" as const, hidden: false }
      ];
      const fake = await setup({ agentLists: [PARTIAL] });
      const { ok, body } = await callWithFakeSleep(fake, "reviewer");

      expect(ok).toBe(false);
      expect(body.error).toContain('Unknown agent "reviewer"');
      expect(body.error).toContain("Available agents: build, plan");
      expect(fake.agentListCalls).toBe(8);
      expect(fake.created).toHaveLength(0);
    });

    it("does not retry when the agent is listed as a subagent or hidden agent", async () => {
      const LISTED = [
        { id: "build", name: "build", mode: "primary" as const, hidden: false },
        { id: "explore", name: "explore", mode: "subagent" as const, hidden: false },
        { id: "hidden-ops", name: "hidden-ops", mode: "primary" as const, hidden: true }
      ];
      for (const agent of ["explore", "hidden-ops"]) {
        const fake = await setup({ agentLists: [LISTED] });
        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", agent });

        expect(ok).toBe(false);
        expect(body.error).toContain(`Agent "${agent}" cannot be used for a handoff`);
        expect(fake.agentListCalls).toBe(1);
        expect(fake.created).toHaveLength(0);
      }
    });

    it("does not retry a thrown agent.list error", async () => {
      const fake = await setup({ agentLists: [new Error("host unavailable")] });
      const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

      expect(ok).toBe(false);
      expect(body.error).toContain("Could not verify agent");
      expect(body.error).toContain("agent lookup failed");
      expect(body.error).toContain("host unavailable");
      expect(fake.agentListCalls).toBe(1);
      expect(fake.created).toHaveLength(0);
    });
  });

  it("inherits a subagent caller's agent only to refuse it, with a hint", async () => {
    const fake = await setup();
    const { body } = await call(
      fake,
      "session_handoff",
      { title: "t", prompt: "p" },
      { sessionID: "ses_caller", agent: "explore" }
    );

    expect(body.error).toContain('Pass agent: "<name>" explicitly');
  });

  it("validates model, directory, title and prompt", async () => {
    const fake = await setup();

    expect((await call(fake, "session_handoff", { title: "t", prompt: "p", model: "nomodel" })).body.error).toContain(
      'Invalid model "nomodel"'
    );
    expect((await call(fake, "session_handoff", { title: "t", prompt: "p", directory: "relative/dir" })).body.error).toContain(
      "expected an absolute path"
    );
    expect(
      (await call(fake, "session_handoff", { title: "t", prompt: "p", directory: join(root, "missing") })).body.error
    ).toContain("not found on disk");
    expect((await call(fake, "session_handoff", { title: "", prompt: "p" })).body.error).toContain('"title"');
    expect((await call(fake, "session_handoff", { title: "t" })).body.error).toContain('"prompt"');
    expect(fake.created).toHaveLength(0);
  });

  it("refuses without a model to inherit", async () => {
    const fake = await setup({}, { model: undefined });
    const { body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(body.error).toContain("Could not resolve the calling session's model");
  });

  it("removes the new session when it lands in another project without cross-project access", async () => {
    const fake = await setup({ projectForDirectory: () => "prj_elsewhere" });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(false);
    expect(body.error).toContain("crossProject.tools.session_handoff");
    expect(fake.removed).toHaveLength(1);
    expect(fake.removed[0].startsWith("ses_new_")).toBe(true);
    expect(fake.prompts).toHaveLength(0);
  });

  it("allows a cross-project handoff when enabled globally, after asking permission", async () => {
    writeGlobalSettings({ crossProject: { enabled: true, tools: { session_handoff: true } }, handoff: TRUST_CURRENT_PROJECT });
    const fake = await setup({ projectForDirectory: () => "prj_elsewhere" });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(true);
    expect(body.projectId).toBe("prj_elsewhere");
    expect(fake.removed).toHaveLength(0);
    expect(fake.asserts).toHaveLength(1);
    expect(fake.asserts[0]).toMatchObject({
      action: "session_handoff",
      resources: [`prj_current -> prj_elsewhere:${body.sessionId}`],
      metadata: {
        callerProjectID: "prj_current",
        targetProjectID: "prj_elsewhere",
        sessionID: body.sessionId,
        crossProject: true,
      },
    });
    expect(fake.prompts).toHaveLength(1);
  });

  it("removes the new session and rethrows when the cross-project permission is rejected", async () => {
    writeGlobalSettings({ crossProject: { enabled: true, tools: { session_handoff: true } }, handoff: TRUST_CURRENT_PROJECT });
    const fake = await setup({
      projectForDirectory: () => "prj_elsewhere",
      assert: () => {
        throw new Error("cross-project rejected");
      },
    });

    await expect(call(fake, "session_handoff", { title: "t", prompt: "p" })).rejects.toThrow("cross-project rejected");
    expect(fake.created).toHaveLength(1);
    expect(fake.removed).toHaveLength(1);
    expect(fake.prompts).toHaveLength(0);
  });

  it("ignores a cross-project handoff grant in the PROJECT file", async () => {
    writeProjectSettings({ crossProject: { enabled: true, tools: { session_handoff: true } } });
    const fake = await setup({ projectForDirectory: () => "prj_elsewhere" });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(false);
    expect(body.error).toContain("crossProject.tools.session_handoff");
    expect(fake.removed).toHaveLength(1);
    expect(fake.prompts).toHaveLength(0);
    expect(fake.asserts).toHaveLength(0);
  });

  it("removes the orphan session when the prompt fails", async () => {
    const fake = await setup({ promptFails: true });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(false);
    expect(body.error).toContain("was removed again");
    expect(fake.removed).toHaveLength(1);
  });

  it("does not ask for permission for a same-agent handoff (unattended)", async () => {
    const fake = await setup();
    const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", agent: "build" });

    expect(ok).toBe(true);
    expect(fake.asserts).toHaveLength(0);
  });

  it("asks for permission for a cross-agent handoff", async () => {
    const fake = await setup();
    const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", agent: "plan" });

    expect(ok).toBe(true);
    expect(fake.asserts).toHaveLength(1);
    expect(fake.asserts[0]).toMatchObject({
      action: "session_handoff",
      resources: ["plan"],
      metadata: { from: "build", to: "plan" },
    });
  });

  it("creates nothing when the cross-agent permission is rejected", async () => {
    const fake = await setup({
      assert: () => {
        throw new Error("rejected");
      },
    });

    await expect(call(fake, "session_handoff", { title: "t", prompt: "p", agent: "plan" })).rejects.toThrow("rejected");
    expect(fake.created).toHaveLength(0);
    expect(fake.prompts).toHaveLength(0);
  });

  it("refuses an explicit directory outside the project before creating anything", async () => {
    const outside = join(root, "elsewhere");
    mkdirSync(outside, { recursive: true });
    const fake = await setup();
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: outside });

    expect(ok).toBe(false);
    expect(body.error).toContain("outside the current project");
    expect(fake.created).toHaveLength(0);
  });

  it("allows an explicit directory outside the project when cross-project handoff is enabled", async () => {
    writeGlobalSettings({ crossProject: { enabled: true, tools: { session_handoff: true } }, handoff: TRUST_CURRENT_PROJECT });
    const outside = join(root, "elsewhere");
    mkdirSync(outside, { recursive: true });
    // An explicit target needs a resolvable project root (Epic K).
    initGitRepo(outside);
    const fake = await setup();
    const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: outside });

    expect(ok).toBe(true);
  });

  it("says so when the discarded session cannot be removed", async () => {
    const fake = await setup({ promptFails: true, removeFails: true });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(false);
    expect(body.error).toContain("could not be removed");
  });

  it("fails closed when the calling session cannot be read", async () => {
    const fake = await setup({ unreadable: ["ses_caller"] });
    const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

    expect(ok).toBe(false);
    expect(body.error).toContain("could not read the calling session");
    expect(fake.created).toHaveLength(0);
  });

  // ------------------------------------------------------------------------
  // Epic K / K5: receiver-side policy, ask outcomes, --auto, timeout, audit.
  // ------------------------------------------------------------------------
  describe("receiver-side handoff policy (Epic K)", () => {
    const envLevelBackup = process.env.SESSION_MANAGER_LOG_LEVEL;
    /** Longer than every truncation limit in the plugin (200 / 500 chars), with an end marker. */
    const LONG_PROMPT = `${"long handoff body ".repeat(80)}END_OF_LONG_PROMPT_MARKER`;
    const SECRET_PROMPT = "SECRET_PROMPT_MARKER_9f3a";
    const FULL_PROMPT_HEADER = "Full prompt that was NOT sent:\n";
    const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

    beforeEach(() => {
      delete process.env.SESSION_MANAGER_LOG_LEVEL;
      resetBindingCache();
    });

    afterEach(() => {
      if (envLevelBackup === undefined) delete process.env.SESSION_MANAGER_LOG_LEVEL;
      else process.env.SESSION_MANAGER_LOG_LEVEL = envLevelBackup;
      resetBindingCache();
    });

    const CROSS = { enabled: true, tools: { session_handoff: true } };

    /**
     * A cross-project handoff to a project the sender is on the allowList of: sender `ask`, receiver `allow` -> ask at Stage 2.
     * A4: the sender cell `ask` is explicit now (the default send.otherProjects is deny).
     */
    function trustedCrossProject(extra: Record<string, unknown> = {}, receive: Record<string, unknown> = {}): void {
      writeGlobalSettings({
        crossProject: CROSS,
        handoff: { send: { otherProjects: "ask" }, receive: { allowList: ["prj_current"], ...receive }, ...extra },
      });
    }

    /** A cross-project handoff with no trust: the receiver cell is the default deny. */
    function untrustedCrossProject(receive: Record<string, unknown> = {}): void {
      writeGlobalSettings({ crossProject: CROSS, handoff: { receive } });
    }

    const elsewhere = () => ({ projectForDirectory: () => "prj_elsewhere" });

    function promptOf(error: string): string {
      return error.slice(error.indexOf(FULL_PROMPT_HEADER) + FULL_PROMPT_HEADER.length);
    }

    function handoffAuditFile(): string {
      return createPermissionStore().filePath("ses_caller");
    }

    async function auditLines() {
      const store = createPermissionStore();
      await store.flush();
      return (await store.read("ses_caller")).filter((line) => line.kind === "handoff");
    }

    function pluginLog(): string {
      try {
        return readFileSync(join(root, "home", ".local", "share", "opencode", "log", "session-manager.log"), "utf8");
      } catch {
        return "";
      }
    }

    describe("unanswered ask (Stage 2): timeout, no prompt UI, host error", () => {
      it("timeout: the error carries the FULL prompt, the created session is removed, nothing is sent", async () => {
        trustedCrossProject({ askTimeoutMs: 50 });
        const fake = await setup({ ...elsewhere(), assert: () => new Promise<void>(() => {}) });
        const started = Date.now();

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: LONG_PROMPT });

        expect(Date.now() - started).toBeLessThan(10_000);
        expect(ok).toBe(false);
        expect(body.error).toContain(FULL_PROMPT_HEADER);
        expect(body.error).toContain(LONG_PROMPT);
        expect(body.error).toContain("END_OF_LONG_PROMPT_MARKER");
        expect(body.error).toContain("handoff.askTimeoutMs (50 ms)");
        expect(body.error).toContain("never auto-allowed");
        expect(fake.created).toHaveLength(1);
        expect(fake.removed).toHaveLength(1);
        expect(fake.sessions.has(fake.removed[0])).toBe(false);
        expect(fake.prompts).toHaveLength(0);
        expect(fake.asserts).toHaveLength(1);
      });

      it("no ctx.permission.assert: the error carries the FULL prompt and the session is removed", async () => {
        trustedCrossProject();
        const fake = await setup(elsewhere());
        delete fake.ctx.permission.assert;

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: LONG_PROMPT });

        expect(ok).toBe(false);
        expect(body.error).toContain("ctx.permission.assert is missing");
        expect(body.error).toContain(LONG_PROMPT);
        expect(fake.created).toHaveLength(1);
        expect(fake.removed).toHaveLength(1);
        expect(fake.prompts).toHaveLength(0);
      });

      it("the text after the header is exactly the prompt that would have been sent (digest matches)", async () => {
        trustedCrossProject({ askTimeoutMs: 50 });
        const fake = await setup({ ...elsewhere(), assert: () => new Promise<void>(() => {}) });

        const { body } = await call(fake, "session_handoff", { title: "t", prompt: LONG_PROMPT });

        const unsent = promptOf(body.error);
        expect(unsent.startsWith(`[from session ses_caller] ${LONG_PROMPT}`)).toBe(true);
        expect(unsent).toMatch(/\[session-manager:hop=1\/3\]$/);
      });

      it("any other assert failure (host 'no UI' error, non-Error value) counts as a rejection: rethrown UNTOUCHED, session removed", async () => {
        trustedCrossProject();
        const noUi = new Error("no permission UI is attached to this session");
        const first = await setup({
          ...elsewhere(),
          assert: () => {
            throw noUi;
          },
        });
        await expect(call(first, "session_handoff", { title: "t", prompt: "p" })).rejects.toBe(noUi);
        expect(first.removed).toHaveLength(1);
        expect(first.prompts).toHaveLength(0);

        const second = await setup({
          ...elsewhere(),
          assert: () => Promise.reject("plain string failure"),
        });
        await expect(call(second, "session_handoff", { title: "t", prompt: "p" })).rejects.toBe("plain string failure");
        expect(second.removed).toHaveLength(1);
        expect(second.prompts).toHaveLength(0);
      });

      it("an explicit human reject is rethrown UNTOUCHED (same object, not wrapped), the session is removed, nothing is sent", async () => {
        trustedCrossProject();
        const rejection = new Error("The user rejected permission to use this specific tool call.");
        const fake = await setup({
          ...elsewhere(),
          assert: () => {
            throw rejection;
          },
        });

        await expect(call(fake, "session_handoff", { title: "t", prompt: LONG_PROMPT })).rejects.toBe(rejection);
        expect(rejection.message).toBe("The user rejected permission to use this specific tool call.");
        expect(rejection.message).not.toContain(LONG_PROMPT);
        expect(fake.created).toHaveLength(1);
        expect(fake.removed).toHaveLength(1);
        expect(fake.sessions.has(fake.removed[0])).toBe(false);
        expect(fake.prompts).toHaveLength(0);
        expect(fake.asserts).toHaveLength(1);
      });

      it("never auto-allows: an unanswered ask never reaches session.prompt", async () => {
        trustedCrossProject({ askTimeoutMs: 50 });
        const fake = await setup({ ...elsewhere(), assert: () => new Promise<void>(() => {}) });

        await call(fake, "session_handoff", { title: "t", prompt: "p" });
        await new Promise((r) => setTimeout(r, 30));

        expect(fake.prompts).toHaveLength(0);
      });
    });

    describe("unanswered ask (Stage 1, sender ask on the same project): nothing is created", () => {
      const ASK_SAME = { send: { sameProject: "ask" } };

      it("timeout: the error carries the FULL prompt and ctx.session.create is never called", async () => {
        writeGlobalSettings({ handoff: { ...ASK_SAME, askTimeoutMs: 50 } });
        const fake = await setup({ assert: () => new Promise<void>(() => {}) });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: LONG_PROMPT });

        expect(ok).toBe(false);
        expect(body.error).toContain(LONG_PROMPT);
        expect(body.error).toContain("nothing was created");
        expect(fake.created).toHaveLength(0);
        expect(fake.removed).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });

      it("no ctx.permission.assert: denied with the FULL prompt, nothing created", async () => {
        writeGlobalSettings({ handoff: ASK_SAME });
        const fake = await setup();
        delete fake.ctx.permission.assert;

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: LONG_PROMPT });

        expect(ok).toBe(false);
        expect(body.error).toContain(LONG_PROMPT);
        expect(fake.created).toHaveLength(0);
      });

      it("an explicit human reject is rethrown UNTOUCHED and nothing is created", async () => {
        writeGlobalSettings({ handoff: ASK_SAME });
        const rejection = new Error("rejected by the human");
        const fake = await setup({
          assert: () => {
            throw rejection;
          },
        });

        await expect(call(fake, "session_handoff", { title: "t", prompt: "p" })).rejects.toBe(rejection);
        expect(fake.created).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });
    });

    describe("at most one prompt per attempt", () => {
      it("same project, sender ask AND another agent: ONE prompt, then the handoff proceeds", async () => {
        writeGlobalSettings({ handoff: { send: { sameProject: "ask" } } });
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", agent: "plan" });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.prompts).toHaveLength(1);
      });

      it("cross project (unbound target), sender ask AND another agent: ONE merged prompt after create", async () => {
        trustedCrossProject();
        const outside = join(root, "elsewhere");
        mkdirSync(outside, { recursive: true });
        initGitRepo(outside);
        const fake = await setup({
          projectForDirectory: (directory) => (resolve(directory) === resolve(outside) ? "prj_elsewhere" : "prj_current"),
        });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", agent: "plan", directory: outside });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.prompts).toHaveLength(1);
      });

      it("a pre-create answer that Stage 2 does not confirm is NOT followed by a second prompt: denied, session removed", async () => {
        // Stage 1 knows the default target as the caller's own project (allow) and asks once for the other agent;
        // the host then reports another project. The earlier answer does not cover that: no second prompt.
        trustedCrossProject();
        const fake = await setup(elsewhere());

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", agent: "plan" });

        expect(ok).toBe(false);
        expect(body.error).toContain("does not cover");
        expect(body.error).toContain("a second prompt is not allowed");
        expect(fake.asserts).toHaveLength(1);
        expect(fake.removed).toHaveLength(1);
        expect(fake.prompts).toHaveLength(0);
      });

      it("same project, same agent, all allow: zero prompts", async () => {
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(0);
      });
    });

    describe("client --auto simulation (assert resolves at once: ask -> allow)", () => {
      it("a SENDER ask (same project) proceeds after the auto-approved prompt", async () => {
        writeGlobalSettings({ handoff: { send: { sameProject: "ask" } } });
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.prompts).toHaveLength(1);
        expect(fake.prompts[0].sessionID).toBe(body.sessionId);
      });

      it("a SENDER ask (cross project, receiver allowList allow) proceeds after the auto-approved prompt", async () => {
        trustedCrossProject();
        const fake = await setup({ ...elsewhere(), assert: async () => {} });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.prompts).toHaveLength(1);
      });

      it("a RECEIVER deny (Stage 2, default receive.otherProjects) still throws and assert is NEVER called", async () => {
        untrustedCrossProject();
        const fake = await setup({ ...elsewhere(), assert: async () => {} });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(fake.asserts).toHaveLength(0);
        expect(fake.created).toHaveLength(1);
        expect(fake.removed).toHaveLength(1);
        expect(fake.prompts).toHaveLength(0);
      });

      it("an explicit global receive.otherProjects deny (sender not on the allowList) also denies, assert never called", async () => {
        untrustedCrossProject({ otherProjects: "deny", allowList: ["prj_somebody_else"] });
        const fake = await setup({ ...elsewhere(), assert: async () => {} });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(false);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.removed).toHaveLength(1);
      });

      it("a RECEIVER deny at Stage 1 (known binding): nothing is created and assert is never called", async () => {
        untrustedCrossProject();
        const outside = join(root, "elsewhere");
        mkdirSync(outside, { recursive: true });
        initGitRepo(outside);
        recordBinding(outside, "prj_elsewhere");
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: outside });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(body.error).toContain("nothing was created");
        expect(fake.created).toHaveLength(0);
        expect(fake.asserts).toHaveLength(0);
      });

      // A4: was "a project receive.otherProjects pin beats a global allowList
      // hit". The pin is gone; the receiving project's `policies` floor always
      // wins. A `deny` floor keeps the old outcome (denied before create).
      it("a project policies receive.otherProjects deny floor beats a global allowList hit: denied, assert never called", async () => {
        trustedCrossProject();
        const outside = join(root, "elsewhere");
        mkdirSync(join(outside, ".opencode"), { recursive: true });
        initGitRepo(outside);
        writeFileSync(
          join(outside, ".opencode", "opencode.jsonc"),
          opencodeConfig({ policies: { handoff: { receive: { otherProjects: "deny" } } } }),
          "utf8"
        );
        const fake = await setup({
          projectForDirectory: (directory) => (resolve(directory) === resolve(outside) ? "prj_elsewhere" : "prj_current"),
          assert: async () => {},
        });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: outside });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(fake.asserts).toHaveLength(0);
        // Unbound target: the provisional Stage 1 decision (policies floor read
        // from the target root) already denies, so nothing is created or removed.
        expect(fake.created).toHaveLength(0);
        expect(fake.removed).toHaveLength(0);
      });

      it("control: without the floor the allowList hit lets the same cross-project handoff through", async () => {
        trustedCrossProject();
        const outside = join(root, "elsewhere");
        mkdirSync(outside, { recursive: true });
        initGitRepo(outside);
        const fake = await setup({
          projectForDirectory: (directory) => (resolve(directory) === resolve(outside) ? "prj_elsewhere" : "prj_current"),
          assert: async () => {},
        });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: outside });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
      });
    });

    describe("Stage 1 / Stage 2 deny effects on ctx.session", () => {
      it("Stage 1 deny: ctx.session.create is not called", async () => {
        untrustedCrossProject();
        const outside = join(root, "elsewhere");
        mkdirSync(outside, { recursive: true });
        initGitRepo(outside);
        recordBinding(outside, "prj_elsewhere");
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: outside });

        expect(ok).toBe(false);
        expect(fake.created).toHaveLength(0);
        expect(fake.removed).toHaveLength(0);
      });

      it("Stage 2 deny: the created session is removed via ctx.session.remove", async () => {
        untrustedCrossProject();
        const fake = await setup(elsewhere());

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(false);
        expect(fake.created).toHaveLength(1);
        expect(fake.removed).toHaveLength(1);
        expect(fake.removed[0].startsWith("ses_new_")).toBe(true);
        expect(fake.prompts).toHaveLength(0);
      });

      it("Stage 1 allow cannot loosen a Stage 2 deny (host reports another project than the binding)", async () => {
        // Default target = the caller's own repo: bound to prj_current (allow at Stage 1); the host says prj_elsewhere.
        untrustedCrossProject();
        const fake = await setup(elsewhere());

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(false);
        expect(fake.removed).toHaveLength(1);
      });
    });

    describe("explicit directory is gated before any create", () => {
      it.each([
        ["UNC path", "\\\\host\\share\\x"],
        ["NT object-namespace path", "\\??\\C:\\x"],
        ["double-slash path", "//host/share/x"],
        ["extended-length device path", "\\\\?\\C:\\x"],
      ])("rejects a %s", async (_label, directory) => {
        writeGlobalSettings({ crossProject: CROSS });
        const fake = await setup();

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory });

        expect(ok).toBe(false);
        expect(body.error).toMatch(/safe local absolute path|expected an absolute path/);
        expect(fake.created).toHaveLength(0);
        expect(fake.asserts).toHaveLength(0);
      });

      it("rejects an in-project directory whose .git is a hostile gitfile, before git or create", async () => {
        const hostile = join(project, "hostile");
        mkdirSync(hostile, { recursive: true });
        writeFileSync(join(hostile, ".git"), "gitdir: \\\\host\\share\\x\n", "utf8");
        const fake = await setup();

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: hostile });

        expect(ok).toBe(false);
        expect(body.error).toContain("no safe project root could be resolved");
        expect(fake.created).toHaveLength(0);
      });
    });

    describe("askTimeoutMs wrapper", () => {
      it("defaults to 300000 ms", () => {
        expect(loadSettings(project).handoff.askTimeoutMs).toBe(300000);
      });

      it("denies on a simulated hang within the configured bound", async () => {
        trustedCrossProject({ askTimeoutMs: 50 });
        const fake = await setup({ ...elsewhere(), assert: () => new Promise<void>(() => {}) });
        const started = Date.now();

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(false);
        expect(body.error).toContain("handoff.askTimeoutMs (50 ms)");
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(fake.removed).toHaveLength(1);
      });

      // A4: a project `policies` value can only tighten, so it cannot raise the
      // bound. (A project `permissions.handoff.askTimeoutMs` MAY raise it now:
      // project permissions override, assumption 5; a global policies floor stops that.)
      it("a project policies value cannot raise the bound (a hanging ask still times out at the global value)", async () => {
        trustedCrossProject({ askTimeoutMs: 50 });
        writeProjectSettings({ policies: { handoff: { askTimeoutMs: 600000 } } });
        const fake = await setup({ ...elsewhere(), assert: () => new Promise<void>(() => {}) });

        const { body } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(body.error).toContain("handoff.askTimeoutMs (50 ms)");
      });

      it("a late APPROVAL after the timeout is ignored: no prompt sent, session stays removed", async () => {
        trustedCrossProject({ askTimeoutMs: 50 });
        let approve!: () => void;
        const fake = await setup({
          ...elsewhere(),
          assert: () => new Promise<void>((resolveAsk) => (approve = resolveAsk)),
        });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });
        expect(ok).toBe(false);

        approve();
        await new Promise((r) => setTimeout(r, 40));

        expect(fake.prompts).toHaveLength(0);
        expect(fake.removed).toHaveLength(1);
        expect(fake.created).toHaveLength(1);
      });

      it("a late REJECTION after the timeout surfaces nothing (no unhandled rejection, no second removal)", async () => {
        trustedCrossProject({ askTimeoutMs: 50 });
        let rejectAsk!: (reason: unknown) => void;
        const fake = await setup({
          ...elsewhere(),
          assert: () => new Promise<void>((_resolve, reject) => (rejectAsk = reject)),
        });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });
        expect(ok).toBe(false);

        rejectAsk(new Error("late human reject"));
        await new Promise((r) => setTimeout(r, 40));

        expect(fake.removed).toHaveLength(1);
        expect(fake.prompts).toHaveLength(0);
      });
    });

    describe("audit line (ADR-0008 store) respects logLevel", () => {
      /** An allowed same-project handoff; returns the prompt that was sent. */
      async function runAllowed(): Promise<string> {
        const fake = await setup();
        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT });
        expect(ok).toBe(true);
        return body.sentPrompt as string;
      }

      it("debug (GLOBAL file): the line includes the full prompt", async () => {
        writeGlobalSettings({ logLevel: "debug" });
        const sent = await runAllowed();

        const lines = await auditLines();

        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(line.kind).toBe("handoff");
          expect(line.sessionID).toBe("ses_caller");
          expect(typeof line.ts).toBe("number");
          expect(line.prompt).toBe(sent);
          expect(line.promptDigest).toBe(sha256(sent));
          expect(line.senderProjectID).toBe("prj_current");
        }
      });

      it.each(["info", "warn", "error"] as const)("%s (GLOBAL file): digest + ts + ids, NO prompt anywhere in the store", async (level) => {
        writeGlobalSettings({ logLevel: level });
        const sent = await runAllowed();

        const lines = await auditLines();

        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(line.kind).toBe("handoff");
          expect(line.sessionID).toBe("ses_caller");
          expect(typeof line.ts).toBe("number");
          expect(line.promptDigest).toBe(sha256(sent));
          expect(line.senderProjectID).toBe("prj_current");
          expect(line.receiverProjectID).toBe("prj_current");
          expect("prompt" in line).toBe(false);
        }
        expect(readFileSync(handoffAuditFile(), "utf8")).not.toContain(SECRET_PROMPT);
      });

      it("no logLevel configured (default info): no prompt in the store", async () => {
        const sent = await runAllowed();

        const lines = await auditLines();

        expect(lines.every((line) => line.promptDigest === sha256(sent) && !("prompt" in line))).toBe(true);
        expect(readFileSync(handoffAuditFile(), "utf8")).not.toContain(SECRET_PROMPT);
      });

      it("a PROJECT logLevel debug with a GLOBAL info is ignored: no prompt in the store", async () => {
        writeGlobalSettings({ logLevel: "info" });
        writeProjectSettings({ logLevel: "debug" });
        await runAllowed();

        await auditLines();

        expect(readFileSync(handoffAuditFile(), "utf8")).not.toContain(SECRET_PROMPT);
      });

      it("a PROJECT logLevel debug with no global level (default info) is ignored too", async () => {
        writeProjectSettings({ logLevel: "debug" });
        await runAllowed();

        await auditLines();

        expect(readFileSync(handoffAuditFile(), "utf8")).not.toContain(SECRET_PROMPT);
      });

      it("a PROJECT logLevel may only lower: global debug + project warn keeps the prompt out", async () => {
        writeGlobalSettings({ logLevel: "debug" });
        writeProjectSettings({ logLevel: "warn" });
        await runAllowed();

        await auditLines();

        expect(readFileSync(handoffAuditFile(), "utf8")).not.toContain(SECRET_PROMPT);
      });

      it("the Stage 2 deny line is labelled handoff / deny; prompt only at debug", async () => {
        untrustedCrossProject();
        const fake = await setup({ ...elsewhere(), assert: async () => {} });
        await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT });

        const lines = await auditLines();
        const deny = lines.find((line) => line.stage === 2 && line.effect === "deny");

        expect(deny).toBeDefined();
        expect(deny?.kind).toBe("handoff");
        expect(deny?.receiverProjectID).toBe("prj_elsewhere");
        expect(deny?.promptDigest).toMatch(/^[0-9a-f]{64}$/);
        expect("prompt" in (deny ?? {})).toBe(false);
      });

      it("the Stage 2 deny line includes the prompt at debug, digest consistent", async () => {
        writeGlobalSettings({ crossProject: CROSS, logLevel: "debug", handoff: { receive: {} } });
        const fake = await setup({ ...elsewhere(), assert: async () => {} });
        await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT });

        const deny = (await auditLines()).find((line) => line.stage === 2 && line.effect === "deny");

        expect(deny?.prompt).toContain(SECRET_PROMPT);
        expect(deny?.prompt?.startsWith("[from session ses_caller] ")).toBe(true);
        expect(deny?.promptDigest).toBe(sha256(deny?.prompt ?? ""));
      });

      it("the ask outcome of a timeout is recorded (outcome + reason, no prompt) and the digest matches the unsent text", async () => {
        trustedCrossProject({ askTimeoutMs: 50 });
        const fake = await setup({ ...elsewhere(), assert: () => new Promise<void>(() => {}) });
        const { body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT });

        const line = (await auditLines()).find((entry) => entry.outcome === "timeout");

        expect(line).toBeDefined();
        expect(line?.reason).toContain("askTimeoutMs");
        expect(line?.promptDigest).toBe(sha256(promptOf(body.error)));
        expect("prompt" in (line ?? {})).toBe(false);
      });
    });

    describe("no logged entry above debug leaks the prompt on the deny paths", () => {
      it("warn level: Stage 2 deny and timeout leave the prompt out of the plugin log", async () => {
        writeGlobalSettings({ crossProject: CROSS, logLevel: "warn", handoff: { receive: { allowList: [] }, askTimeoutMs: 50 } });
        const denied = await setup({ ...elsewhere(), assert: async () => {} });
        const denyResult = await call(denied, "session_handoff", { title: "t", prompt: SECRET_PROMPT });
        expect(denyResult.ok).toBe(false);

        resetSettingsCache();
        writeGlobalSettings({
          crossProject: CROSS,
          logLevel: "warn",
          // A4: sender cell `ask` explicit (default send.otherProjects is deny now), so the ask times out.
          handoff: { send: { otherProjects: "ask" }, receive: { allowList: ["prj_current"] }, askTimeoutMs: 50 },
        });
        const timedOut = await setup({ ...elsewhere(), assert: () => new Promise<void>(() => {}) });
        const timeoutResult = await call(timedOut, "session_handoff", { title: "t", prompt: SECRET_PROMPT });
        expect(timeoutResult.ok).toBe(false);
        // The tool RESULT carries the full prompt (by design); the LOG must not.
        expect(timeoutResult.body.error).toContain(SECRET_PROMPT);

        const log = pluginLog();
        expect(log).toContain("permission prompt not answered");
        expect(log).not.toContain(SECRET_PROMPT);
      });

      it("debug level: the plugin log still never holds the prompt text (arguments are redacted)", async () => {
        writeGlobalSettings({ crossProject: CROSS, logLevel: "debug" });
        const fake = await setup({ ...elsewhere(), assert: async () => {} });
        await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT });

        // Non-vacuous: the log must exist and hold this run's lines before "no prompt in it" means anything.
        expect(pluginLog()).toContain("plugin initialised");
        expect(pluginLog()).not.toContain(SECRET_PROMPT);
      });
    });
  });

  // ------------------------------------------------------------------------
  // Epic L / L3: provisional Stage 1 for a target without a host-recorded
  // binding, and non-git targets (handoff.nonGitTargets).
  // ------------------------------------------------------------------------
  describe("pre-create Stage 1 and non-git targets (Epic L)", () => {
    const envLevelBackup = process.env.SESSION_MANAGER_LOG_LEVEL;
    const SECRET_PROMPT = "SECRET_L3_PROMPT_MARKER_5d21";
    const CROSS = { enabled: true, tools: { session_handoff: true } };
    const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const PROVISIONAL_REASON = "no host-recorded binding: provisional pre-create decision";

    beforeEach(() => {
      delete process.env.SESSION_MANAGER_LOG_LEVEL;
      resetBindingCache();
    });

    afterEach(() => {
      if (envLevelBackup === undefined) delete process.env.SESSION_MANAGER_LOG_LEVEL;
      else process.env.SESSION_MANAGER_LOG_LEVEL = envLevelBackup;
      resetBindingCache();
    });

    /** A directory beside the project (outside it): a git repository or a plain directory. */
    function makeTarget(name: string, kind: "git" | "plain"): string {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      if (kind === "git") initGitRepo(dir);
      return dir;
    }

    /** The fake host gives `target` the project `id`; every other directory keeps the sender's project. */
    function hostSays(target: string, id: string): Pick<FakeOptions, "projectForDirectory"> {
      return {
        projectForDirectory: (directory) =>
          resolve(directory).toLowerCase() === resolve(target).toLowerCase() ? id : "prj_current",
      };
    }

    /**
     * Global settings with cross-project reach and open send/receive cells, so the only
     * thing left to decide is `handoff.nonGitTargets` (`undefined` = not set, default deny).
     */
    function nonGitGlobal(nonGitTargets?: string, handoff: Record<string, unknown> = {}): void {
      writeGlobalSettings({
        crossProject: CROSS,
        handoff: {
          send: { otherProjects: "allow" },
          receive: { otherProjects: "allow" },
          ...(nonGitTargets !== undefined ? { nonGitTargets } : {}),
          ...handoff,
        },
      });
    }

    /** `<dir>/.opencode/opencode.jsonc` with plugin options (a project tier of the RECEIVER). */
    function writeTargetSettings(dir: string, settings: unknown): void {
      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(join(dir, ".opencode", "opencode.jsonc"), opencodeConfig(settings), "utf8");
    }

    async function audit() {
      const store = createPermissionStore();
      await store.flush();
      return (await store.read("ses_caller")).filter((line) => line.kind === "handoff");
    }

    function rawAudit(): string {
      return readFileSync(createPermissionStore().filePath("ses_caller"), "utf8");
    }

    function pluginLog(): string {
      try {
        return readFileSync(join(root, "home", ".local", "share", "opencode", "log", "session-manager.log"), "utf8");
      } catch {
        return "";
      }
    }

    // ----------------------------------------------------------------------
    // (a) provisional Stage 1 deny of an unbound other-project git target
    // ----------------------------------------------------------------------
    describe("provisional Stage 1 deny of an unbound target", () => {
      it("denies before create: no session, no remove, no prompt; the audit line has both effects and no prompt text", async () => {
        writeGlobalSettings({ crossProject: CROSS });
        const target = makeTarget("elsewhere", "git");
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT, directory: target });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(body.error).toContain("another project");
        expect(body.error).toContain("nothing was created");
        expect(body.error).not.toContain(SECRET_PROMPT);
        expect(fake.created).toHaveLength(0);
        expect(fake.removed).toHaveLength(0);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);

        const lines = await audit();
        expect(lines.length).toBeGreaterThan(0);
        const deny = lines.find((line) => line.stage === 1 && line.effect === "deny");
        expect(deny).toBeDefined();
        expect(deny).toMatchObject({
          kind: "handoff",
          sessionID: "ses_caller",
          stage: 1,
          effect: "deny",
          // A4: the default send.otherProjects is deny now (BREAKING, was ask).
          senderEffect: "deny",
          receiverEffect: "deny",
          senderProjectID: "prj_current",
          reason: PROVISIONAL_REASON,
        });
        // The receiver's project is unknown before create: no receiverProjectID is invented.
        expect(deny).not.toHaveProperty("receiverProjectID");
        expect(deny?.promptDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(deny).not.toHaveProperty("prompt");
        expect(lines.filter((line) => line.stage === 2)).toHaveLength(0);

        // No prompt text at info: not in the store file, not in the plugin log.
        expect(rawAudit()).not.toContain(SECRET_PROMPT);
        const log = pluginLog();
        expect(log).toContain("denied by the handoff policy (stage 1)");
        expect(log).not.toContain(SECRET_PROMPT);
      });

      it("the digest matches the text that was NOT sent, and the prompt is stored only at debug", async () => {
        writeGlobalSettings({ crossProject: CROSS, logLevel: "debug" });
        const target = makeTarget("elsewhere", "git");
        const fake = await setup({ assert: async () => {} });

        await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT, directory: target });

        const deny = (await audit()).find((line) => line.stage === 1 && line.effect === "deny");
        expect(deny?.prompt).toContain(SECRET_PROMPT);
        expect(deny?.prompt?.startsWith("[from session ses_caller] ")).toBe(true);
        expect(deny?.promptDigest).toBe(sha256(deny?.prompt ?? ""));
        expect(fake.created).toHaveLength(0);
      });

      it("a sender deny is a provisional Stage 1 deny too (sender cell deny, receiver cell allow)", async () => {
        nonGitGlobal(undefined, { send: { otherProjects: "deny" } });
        const target = makeTarget("elsewhere", "git");
        const fake = await setup();

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        expect(body.error).toContain("nothing was created");
        expect(fake.created).toHaveLength(0);
        const deny = (await audit()).find((line) => line.stage === 1);
        expect(deny).toMatchObject({ effect: "deny", senderEffect: "deny", receiverEffect: "allow" });
      });
    });

    // ----------------------------------------------------------------------
    // (b) a global allow never causes a Stage 1 deny
    // ----------------------------------------------------------------------
    describe("a global receive allow / allowList hit never causes a Stage 1 deny", () => {
      it("receive.otherProjects allow, sender cell ask, same host id: created, exactly ONE prompt (the policy ask)", async () => {
        // A4: sender cell `ask` is explicit (the default send.otherProjects is deny now).
        writeGlobalSettings({ crossProject: CROSS, handoff: { send: { otherProjects: "ask" }, receive: { otherProjects: "allow" } } });
        const target = makeTarget("elsewhere", "git");
        const fake = await setup();

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.removed).toHaveLength(0);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.asserts[0]).toMatchObject({
          action: "session_handoff",
          resources: [`prj_current -> prj_current:${body.sessionId}`],
          metadata: { policy: { decision: "ask", sameProject: false, senderEffect: "ask", receiverEffect: "allow" } },
        });
        expect(fake.prompts).toHaveLength(1);

        const lines = await audit();
        expect(lines.some((line) => line.stage === 1 && line.effect === "deny")).toBe(false);
        const stage2 = lines.find((line) => line.stage === 2 && line.outcome === "approved");
        expect(stage2).toMatchObject({ effect: "ask", senderEffect: "ask", receiverEffect: "allow", receiverProjectID: "prj_current" });
      });

      it("receive.otherProjects allow AND send.otherProjects allow: created with ZERO prompts", async () => {
        writeGlobalSettings({
          crossProject: CROSS,
          handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" } },
        });
        const target = makeTarget("elsewhere", "git");
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(1);
        expect((await audit()).some((line) => line.stage === 1 && line.effect === "deny")).toBe(false);
      });

      it("an allowList hit with the sender id (sender cell allow), host reports another project: one ADR 0004 prompt, no Stage 1 deny", async () => {
        writeGlobalSettings({
          crossProject: CROSS,
          handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["prj_current"] } },
        });
        const target = makeTarget("elsewhere", "git");
        const fake = await setup(hostSays(target, "prj_elsewhere"));

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.asserts[0]).toMatchObject({
          resources: [`prj_current -> prj_elsewhere:${body.sessionId}`],
          metadata: { crossProject: true, targetProjectID: "prj_elsewhere" },
        });
        expect((await audit()).some((line) => line.stage === 1 && line.effect === "deny")).toBe(false);
      });

      it("an allowList hit with the sender cell ask (explicit: the default is deny now), same host id: exactly one prompt", async () => {
        writeGlobalSettings({ crossProject: CROSS, handoff: { send: { otherProjects: "ask" }, receive: { allowList: ["prj_current"] } } });
        const target = makeTarget("elsewhere", "git");
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(1);
      });

      it("control: the same target without any grant IS denied at Stage 1", async () => {
        writeGlobalSettings({ crossProject: CROSS });
        const target = makeTarget("elsewhere", "git");
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        expect(fake.created).toHaveLength(0);
      });
    });

    // ----------------------------------------------------------------------
    // (c) bound target (recordBinding) with a project policies floor: Stage 2 path end to end
    // A4: the "project pin" is gone; the same scenarios use the receiving
    // project's `policies` floor (always wins over an allowList hit).
    // ----------------------------------------------------------------------
    describe("bound target with a project policies floor on receive.otherProjects", () => {
      const GRANT_AND_TRUST = {
        crossProject: CROSS,
        handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "ask", allowList: ["prj_current"] } },
      };

      it("a project policies 'ask' floor blocks the allowList substitution through Stage 1 AND Stage 2: one prompt, mismatch recorded", async () => {
        writeGlobalSettings(GRANT_AND_TRUST);
        const target = makeTarget("pinned", "git");
        writeTargetSettings(target, { policies: { handoff: { receive: { otherProjects: "ask" } } } });
        // The recorded binding differs from the id the host later reports for the created session.
        recordBinding(target, "prj_stale");
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.asserts[0].metadata.policy).toMatchObject({
          decision: "ask",
          allowListHit: true,
          allowListBlockedByPin: true,
          receiverEffect: "ask",
          sameProject: false,
        });
        expect(fake.prompts).toHaveLength(1);

        // Stage 2 writes the policy line first (with the mismatch reason), then the ask outcome line.
        const lines = await audit();
        expect(lines.find((line) => line.stage === 2 && line.outcome === undefined)).toMatchObject({
          effect: "ask",
          senderEffect: "allow",
          receiverEffect: "ask",
          reason: "stage 1 binding projectID differs from created.projectID",
        });
        expect(lines.find((line) => line.stage === 2 && line.outcome === "approved")).toMatchObject({
          effect: "ask",
          senderEffect: "allow",
          receiverEffect: "ask",
        });
      });

      it("control: without the floor the allowList hit lets the same bound handoff through with ZERO prompts", async () => {
        writeGlobalSettings(GRANT_AND_TRUST);
        const target = makeTarget("pinned", "git");
        recordBinding(target, "prj_stale");
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(0);
      });

      it("a project policies 'deny' floor on a bound target denies at Stage 1: nothing created, the audit line names the bound project", async () => {
        writeGlobalSettings({
          crossProject: CROSS,
          handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow", allowList: ["prj_current"] } },
        });
        const target = makeTarget("pinned", "git");
        writeTargetSettings(target, { policies: { handoff: { receive: { otherProjects: "deny" } } } });
        recordBinding(target, "prj_elsewhere");
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        expect(body.error).toContain("nothing was created");
        expect(fake.created).toHaveLength(0);
        expect(fake.asserts).toHaveLength(0);
        const deny = (await audit()).find((line) => line.stage === 1 && line.effect === "deny");
        expect(deny).toMatchObject({ senderEffect: "allow", receiverEffect: "deny", receiverProjectID: "prj_elsewhere" });
        expect(deny).not.toHaveProperty("reason");
      });
    });

    // ----------------------------------------------------------------------
    // (d) non-git targets: handoff.nonGitTargets
    // ----------------------------------------------------------------------
    describe("handoff.nonGitTargets", () => {
      it.each([
        ["not set (default)", undefined],
        ["explicit deny", "deny"],
      ])("%s: denied before create; the error names handoff.nonGitTargets; stage 1 audit line has both effects", async (_label, value) => {
        nonGitGlobal(value);
        const target = makeTarget("nongit", "plain");
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT, directory: target });

        expect(ok).toBe(false);
        expect(body.error).toContain("handoff.nonGitTargets");
        expect(body.error).toContain("directory without a git repository");
        expect(body.error).toContain("nothing was created");
        expect(fake.created).toHaveLength(0);
        expect(fake.removed).toHaveLength(0);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);

        const lines = await audit();
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.find((line) => line.stage === 1)).toMatchObject({
          kind: "handoff",
          effect: "deny",
          senderEffect: "allow",
          receiverEffect: "deny",
          reason: PROVISIONAL_REASON,
        });
        expect(rawAudit()).not.toContain(SECRET_PROMPT);
      });

      it("a sender deny still composes with an allow: nonGitTargets allow + send.otherProjects deny is denied at Stage 1", async () => {
        nonGitGlobal("allow", { send: { otherProjects: "deny" } });
        const target = makeTarget("nongit", "plain");
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        expect(fake.created).toHaveLength(0);
        expect((await audit()).find((line) => line.stage === 1)).toMatchObject({ senderEffect: "deny", receiverEffect: "allow" });
      });

      describe("ask: exactly one prompt, then created", () => {
        it("host gives the non-git directory the sender's project id: one policy prompt", async () => {
          nonGitGlobal("ask");
          const target = makeTarget("nongit", "plain");
          const fake = await setup();

          const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

          expect(ok).toBe(true);
          expect(fake.created).toHaveLength(1);
          expect(fake.asserts).toHaveLength(1);
          expect(fake.asserts[0]).toMatchObject({
            resources: [`prj_current -> prj_current:${body.sessionId}`],
            metadata: {
              policy: { decision: "ask", sameProject: false, nonGitTarget: true, senderEffect: "allow", receiverEffect: "ask" },
            },
          });
          expect(fake.prompts).toHaveLength(1);
          expect((await audit()).find((line) => line.stage === 2 && line.outcome === "approved")).toMatchObject({
            effect: "ask",
            senderEffect: "allow",
            receiverEffect: "ask",
          });
        });

        it("host gives it another project id: still ONE prompt (the cross-project prompt carries the policy)", async () => {
          nonGitGlobal("ask");
          const target = makeTarget("nongit", "plain");
          const fake = await setup(hostSays(target, "prj_nongit"));

          const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

          expect(ok).toBe(true);
          expect(fake.asserts).toHaveLength(1);
          expect(fake.asserts[0]).toMatchObject({
            resources: [`prj_current -> prj_nongit:${body.sessionId}`],
            metadata: { crossProject: true, policy: { decision: "ask", nonGitTarget: true, receiverEffect: "ask" } },
          });
          expect(fake.prompts).toHaveLength(1);
        });

        it("a rejected prompt removes the created session and sends nothing", async () => {
          nonGitGlobal("ask");
          const target = makeTarget("nongit", "plain");
          const rejection = new Error("rejected by the human");
          const fake = await setup({
            assert: () => {
              throw rejection;
            },
          });

          await expect(call(fake, "session_handoff", { title: "t", prompt: "p", directory: target })).rejects.toBe(rejection);

          expect(fake.created).toHaveLength(1);
          expect(fake.removed).toHaveLength(1);
          expect(fake.prompts).toHaveLength(0);
        });
      });

      describe("allow with allow cells: proceeds", () => {
        it("host gives the sender's project id: no prompt at all", async () => {
          nonGitGlobal("allow");
          const target = makeTarget("nongit", "plain");
          const fake = await setup();

          const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

          expect(ok).toBe(true);
          expect(fake.created).toHaveLength(1);
          expect(fake.asserts).toHaveLength(0);
          expect(fake.prompts).toHaveLength(1);
          expect(fake.created[0].location).toEqual({ directory: resolve(target) });
        });

        it("host gives it another project id: the ADR 0004 cross-project prompt still applies (one prompt)", async () => {
          nonGitGlobal("allow");
          const target = makeTarget("nongit", "plain");
          const fake = await setup(hostSays(target, "prj_nongit"));

          const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

          expect(ok).toBe(true);
          expect(fake.asserts).toHaveLength(1);
          expect(fake.asserts[0].metadata).toMatchObject({
            crossProject: true,
            policy: { decision: "allow", nonGitTarget: true, receiverEffect: "allow" },
          });
          expect(body.projectId).toBe("prj_nongit");
          expect(fake.prompts).toHaveLength(1);
        });
      });

      describe("project tier of the receiving (non-git) directory", () => {
        it("a looser project value is ignored: global ask stays ask (one prompt)", async () => {
          nonGitGlobal("ask");
          const target = makeTarget("nongit", "plain");
          writeTargetSettings(target, { handoff: { nonGitTargets: "allow" } });
          const fake = await setup();

          const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

          expect(ok).toBe(true);
          expect(fake.asserts).toHaveLength(1);
          expect(fake.asserts[0].metadata.policy).toMatchObject({ receiverEffect: "ask" });
        });

        it("a looser project value over the default deny is ignored: still denied", async () => {
          nonGitGlobal();
          const target = makeTarget("nongit", "plain");
          writeTargetSettings(target, { handoff: { nonGitTargets: "allow" } });
          const fake = await setup();

          const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

          expect(ok).toBe(false);
          expect(body.error).toContain("handoff.nonGitTargets");
          expect(fake.created).toHaveLength(0);
        });

        it("a stricter project value applies: global allow + project deny is denied", async () => {
          nonGitGlobal("allow");
          const target = makeTarget("nongit", "plain");
          writeTargetSettings(target, { handoff: { nonGitTargets: "deny" } });
          const fake = await setup();

          const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

          expect(ok).toBe(false);
          expect(body.error).toContain("handoff.nonGitTargets");
          expect(fake.created).toHaveLength(0);
          expect(fake.asserts).toHaveLength(0);
        });

        it("a stricter project value applies: global allow + project ask asks once", async () => {
          nonGitGlobal("allow");
          const target = makeTarget("nongit", "plain");
          writeTargetSettings(target, { handoff: { nonGitTargets: "ask" } });
          const fake = await setup();

          const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

          expect(ok).toBe(true);
          expect(fake.asserts).toHaveLength(1);
        });
      });

      it("does not apply to another project whose root is a git repository", async () => {
        nonGitGlobal("deny");
        const target = makeTarget("gitrepo", "git");
        const fake = await setup();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(0);
      });
    });

    // ----------------------------------------------------------------------
    // (e) refused directories keep refusing, naming the gate; nothing created
    // ----------------------------------------------------------------------
    describe("refused directories", () => {
      beforeEach(() => {
        // Reach is granted, so every refusal below comes from the directory gates, not the reach gate.
        nonGitGlobal("allow");
      });

      async function refused(directory: string) {
        const fake = await setup({ assert: async () => {} });
        const result = await call(fake, "session_handoff", { title: "t", prompt: "p", directory });
        expect(result.ok).toBe(false);
        expect(fake.created).toHaveLength(0);
        expect(fake.removed).toHaveLength(0);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
        return result.body.error as string;
      }

      it("a filesystem root", async () => {
        expect(await refused(parse(root).root)).toContain("is a filesystem root");
      });

      it("the user's home directory (no git repository): the error names the home-directory gate", async () => {
        const error = await refused(join(root, "home"));

        expect(error).toContain("no safe project root could be resolved");
        expect(error).toContain("home directory");
      });

      it("a missing path", async () => {
        expect(await refused(join(root, "does-not-exist"))).toContain("not found on disk");
      });

      it("a file", async () => {
        const file = join(root, "afile.txt");
        writeFileSync(file, "x", "utf8");

        expect(await refused(file)).toContain("not found on disk");
      });

      it("a hostile .git gitfile (UNC gitdir) outside the project: the pre-flight gate", async () => {
        const hostile = makeTarget("hostile-out", "plain");
        writeFileSync(join(hostile, ".git"), "gitdir: \\\\host\\share\\x\n", "utf8");

        const error = await refused(hostile);

        expect(error).toContain("no safe project root could be resolved");
        expect(error).toContain("pre-flight");
      });

      it("an empty .git directory (a broken repository) never falls back to a non-git target, even with nonGitTargets allow", async () => {
        const broken = makeTarget("broken-out", "plain");
        mkdirSync(join(broken, ".git"));

        const error = await refused(broken);

        expect(error).toContain("no safe project root could be resolved");
        expect(error).toContain(".git entry exists");
      });

      it("a plain subdirectory below a broken .git ancestor", async () => {
        const broken = makeTarget("broken-parent", "plain");
        mkdirSync(join(broken, ".git"));
        const child = join(broken, "child");
        mkdirSync(child);

        expect(await refused(child)).toContain(".git entry exists");
      });
    });

    // ----------------------------------------------------------------------
    // (f) a handoff within the caller's OWN non-git directory
    // ----------------------------------------------------------------------
    describe("the caller's own non-git directory", () => {
      let own: string;

      beforeEach(() => {
        own = join(root, "own-nongit");
        mkdirSync(own, { recursive: true });
      });

      function setupOwn() {
        return setupPlugin({
          directory: own,
          sessions: [makeSession({ id: "ses_caller", directory: own })],
          messages: { ses_caller: [] },
        });
      }

      it("works with the defaults and zero prompts (default target = the caller's directory)", async () => {
        const fake = await setupOwn();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.created[0].location).toEqual({ directory: resolve(own) });
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(1);
      });

      it("works with the caller's directory given explicitly, zero prompts", async () => {
        const fake = await setupOwn();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: own });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(0);
      });

      it("is unaffected by a global nonGitTargets deny", async () => {
        writeGlobalSettings({ handoff: { nonGitTargets: "deny" } });
        const fake = await setupOwn();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(0);
      });

      it("a SUBDIRECTORY of it is another project: denied by the defaults before create", async () => {
        const sub = join(own, "sub");
        mkdirSync(sub);
        const fake = await setupOwn();

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: sub });

        expect(ok).toBe(false);
        expect(body.error).toContain("handoff.nonGitTargets");
        expect(body.error).toContain("nothing was created");
        expect(fake.created).toHaveLength(0);
        expect(fake.asserts).toHaveLength(0);
      });

      it("control: the same subdirectory proceeds once nonGitTargets and the cells allow it", async () => {
        writeGlobalSettings({
          handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" }, nonGitTargets: "allow" },
        });
        const sub = join(own, "sub");
        mkdirSync(sub);
        const fake = await setupOwn();

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: sub });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
      });
    });

    // ----------------------------------------------------------------------
    // (g) in-process config change, no resetSettingsCache
    // ----------------------------------------------------------------------
    describe("a config change takes effect in-process (no resetSettingsCache)", () => {
      const cells = (receiveOtherProjects: string) => ({
        crossProject: CROSS,
        handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: receiveOtherProjects } },
      });

      it("global receive.otherProjects ask -> deny: the next handoff is denied", async () => {
        writeGlobalSettings(cells("ask"));
        const target = makeTarget("elsewhere", "git");
        const fake = await setup();

        const first = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(first.ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.created).toHaveLength(1);

        writeGlobalSettings(cells("deny"));

        const second = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(second.ok).toBe(false);
        expect(second.body.error).toContain("the handoff policy denies it");
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(1);
      });

      it("global receive.otherProjects deny -> allow: the next handoff goes through", async () => {
        writeGlobalSettings(cells("deny"));
        const target = makeTarget("elsewhere", "git");
        const fake = await setup();

        const first = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(first.ok).toBe(false);
        expect(fake.created).toHaveLength(0);

        writeGlobalSettings(cells("allow"));

        const second = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(second.ok).toBe(true);
        expect(fake.created).toHaveLength(1);
      });

      it("a tightening in the target's project tier is seen by the next handoff", async () => {
        writeGlobalSettings(cells("allow"));
        const target = makeTarget("elsewhere", "git");
        const fake = await setup();

        const first = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(first.ok).toBe(true);

        writeTargetSettings(target, { handoff: { receive: { otherProjects: "deny" } } });

        const second = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(second.ok).toBe(false);
        expect(second.body.error).toContain("the handoff policy denies it");
        expect(fake.created).toHaveLength(1);
      });

      it("global nonGitTargets ask -> deny: the next non-git handoff is denied", async () => {
        nonGitGlobal("ask");
        const target = makeTarget("nongit", "plain");
        const fake = await setup();

        const first = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(first.ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);

        nonGitGlobal("deny");

        const second = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(second.ok).toBe(false);
        expect(second.body.error).toContain("handoff.nonGitTargets");
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(1);
      });
    });
  });

  // ------------------------------------------------------------------------
  // Epic A / A4: the permissions / policies model at the tool level
  // (PLAN_project_receive_grants.md). `assert: async () => {}` simulates a
  // client `--auto` (every prompt is approved at once), so only a deny decided
  // BEFORE the prompt can stop a call.
  // ------------------------------------------------------------------------
  describe("permissions / policies model at the tool level (A4)", () => {
    const envLevelBackup = process.env.SESSION_MANAGER_LOG_LEVEL;
    const SECRET_PROMPT = "SECRET_A4_PROMPT_MARKER_c84e";
    const CROSS = { enabled: true, tools: { session_handoff: true } };
    const OPEN_SENDER = { send: { sameProject: "allow", otherProjects: "allow" } };
    const AUTO = async () => {};

    beforeEach(() => {
      delete process.env.SESSION_MANAGER_LOG_LEVEL;
      resetBindingCache();
    });

    afterEach(() => {
      if (envLevelBackup === undefined) delete process.env.SESSION_MANAGER_LOG_LEVEL;
      else process.env.SESSION_MANAGER_LOG_LEVEL = envLevelBackup;
      resetBindingCache();
    });

    /** A git repository beside the project (another project root). */
    function makeTarget(name = "elsewhere"): string {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      initGitRepo(dir);
      return dir;
    }

    function writeTargetSettings(dir: string, settings: unknown): void {
      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(join(dir, ".opencode", "opencode.jsonc"), opencodeConfig(settings), "utf8");
    }

    function writeAdminRaw(content: string): void {
      const dir = join(root, "admin");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "opencode.jsonc"), content, "utf8");
      setAdminConfigDirForTests(dir);
    }

    function nothingHappened(fake: Awaited<ReturnType<typeof setup>>): void {
      expect(fake.created).toHaveLength(0);
      expect(fake.removed).toHaveLength(0);
      expect(fake.asserts).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
    }

    describe("blockList --auto simulation", () => {
      const BLOCKED = {
        crossProject: CROSS,
        permissions: { handoff: { ...OPEN_SENDER, receive: { sameProject: "allow", otherProjects: "allow", allowList: ["prj_current"] } } },
        policies: { handoff: { receive: { blockList: ["prj_current"] } } },
      };

      it("a sender in the receiver's blockList is refused for another project: no session created, assert never called, no prompt text in the error", async () => {
        writeGlobalSettings(BLOCKED);
        const target = makeTarget();
        const fake = await setup({ assert: AUTO });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT, directory: target });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(body.error).toContain("nothing was created");
        expect(body.error).not.toContain(SECRET_PROMPT);
        nothingHappened(fake);
      });

      it("a sender in the blockList is refused inside its own project too (the default same-project target)", async () => {
        writeGlobalSettings(BLOCKED);
        const fake = await setup({ assert: AUTO });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        nothingHappened(fake);
      });

      it("control: the same config without the blockList entry goes through (the refusal above comes from the blockList)", async () => {
        writeGlobalSettings({ ...BLOCKED, policies: { handoff: { receive: { blockList: ["prj_somebody_else"] } } } });
        const target = makeTarget();
        const fake = await setup({ assert: AUTO });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(0);
      });

      it("a blockList entry of the RECEIVING project's own policies refuses the sender before create", async () => {
        writeGlobalSettings({ crossProject: CROSS, permissions: { handoff: { ...OPEN_SENDER, receive: { otherProjects: "allow" } } } });
        const target = makeTarget();
        writeTargetSettings(target, { policies: { handoff: { receive: { blockList: ["prj_current"] } } } });
        const fake = await setup({ assert: AUTO });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        nothingHappened(fake);
      });

      it("an admin blockList entry cannot be lifted by a project file that lists the sender", async () => {
        writeAdminRaw(opencodeConfig({ policies: { handoff: { receive: { blockList: ["prj_current"] } } } }));
        writeGlobalSettings({ crossProject: CROSS, permissions: { handoff: { ...OPEN_SENDER, receive: { otherProjects: "allow" } } } });
        const target = makeTarget();
        writeTargetSettings(target, { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["prj_current"] } } } });
        const fake = await setup({ assert: AUTO });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        nothingHappened(fake);
      });
    });

    describe("defaults and the sender cell", () => {
      it("default send.otherProjects deny at the tool: another project is refused before create (sender cell deny), no prompt", async () => {
        // Reach and receiver are open, the sender cell is the new default.
        writeGlobalSettings({ crossProject: CROSS, permissions: { handoff: { receive: { otherProjects: "allow" } } } });
        const target = makeTarget();
        const fake = await setup({ assert: AUTO });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT, directory: target });

        expect(ok).toBe(false);
        expect(body.error).toContain("sender cell deny");
        expect(body.error).toContain("nothing was created");
        nothingHappened(fake);
      });

      it("unknown sender + default settings (cross-project reach only): refused, nothing created", async () => {
        writeGlobalSettings({ crossProject: CROSS });
        const target = makeTarget();
        const fake = await setup({ assert: AUTO });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        nothingHappened(fake);
      });
    });

    describe("policies floor versus a project allowList (policy always wins)", () => {
      function targetWithAllowList(): string {
        const target = makeTarget();
        writeTargetSettings(target, { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["prj_current"] } } } });
        return target;
      }

      it("a global policies deny floor beats the project allowList: refused before create, assert never called", async () => {
        writeGlobalSettings({
          crossProject: CROSS,
          permissions: { handoff: OPEN_SENDER },
          policies: { handoff: { receive: { otherProjects: "deny" } } },
        });
        const target = targetWithAllowList();
        const fake = await setup({ assert: AUTO });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        nothingHappened(fake);
      });

      it("a global policies ask floor turns the allowList hit into a PROMPT (one assert), not a silent allow; an unanswered one never sends", async () => {
        writeGlobalSettings({
          crossProject: CROSS,
          permissions: { handoff: { ...OPEN_SENDER, askTimeoutMs: 50 } },
          policies: { handoff: { receive: { otherProjects: "ask" } } },
        });
        const target = targetWithAllowList();

        const hung = await setup({ assert: () => new Promise<void>(() => {}) });
        const timedOut = await call(hung, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(timedOut.ok).toBe(false);
        expect(hung.asserts).toHaveLength(1);
        expect(hung.asserts[0].metadata.policy).toMatchObject({ decision: "ask", allowListHit: true, policyEffect: "ask" });
        expect(hung.prompts).toHaveLength(0);

        const approving = await setup({ assert: AUTO });
        const approved = await call(approving, "session_handoff", { title: "t", prompt: "p", directory: target });
        expect(approved.ok).toBe(true);
        expect(approving.asserts).toHaveLength(1);
        expect(approving.prompts).toHaveLength(1);
      });

      it("an ADMIN policies deny floor beats the project allowList too", async () => {
        writeAdminRaw(opencodeConfig({ policies: { handoff: { receive: { otherProjects: "deny" } } } }));
        writeGlobalSettings({ crossProject: CROSS, permissions: { handoff: OPEN_SENDER } });
        const target = targetWithAllowList();
        const fake = await setup({ assert: AUTO });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(false);
        nothingHappened(fake);
      });

      it("a project allowList hit with no policy lets the handoff through WITHOUT a prompt", async () => {
        writeGlobalSettings({ crossProject: CROSS, permissions: { handoff: OPEN_SENDER } });
        const target = targetWithAllowList();
        const fake = await setup({ assert: AUTO });

        const { ok } = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });

        expect(ok).toBe(true);
        expect(fake.created).toHaveLength(1);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(1);
      });

      it("forged / cloned-repo self-grant at the tool level: honored without a floor, refused with a global floor", async () => {
        writeGlobalSettings({ crossProject: CROSS, permissions: { handoff: OPEN_SENDER } });
        const target = targetWithAllowList();
        const honored = await setup({ assert: AUTO });
        expect((await call(honored, "session_handoff", { title: "t", prompt: "p", directory: target })).ok).toBe(true);

        writeGlobalSettings({
          crossProject: CROSS,
          permissions: { handoff: OPEN_SENDER },
          policies: { handoff: { receive: { otherProjects: "deny" } } },
        });
        const stopped = await setup({ assert: AUTO });
        expect((await call(stopped, "session_handoff", { title: "t", prompt: "p", directory: target })).ok).toBe(false);
        expect(stopped.created).toHaveLength(0);
      });
    });

    describe("refusal text", () => {
      it("a pre-create refusal uses the new model wording and never carries the prompt", async () => {
        writeGlobalSettings({ crossProject: CROSS });
        const target = makeTarget();
        const fake = await setup({ assert: AUTO });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT, directory: target });

        expect(ok).toBe(false);
        expect(body.error).toContain('Grants come from "permissions" (handoff.send / handoff.receive, receive.allowList)');
        expect(body.error).toContain('bounded by "policies" from any tier');
        expect(body.error).toContain("a receive.blockList entry always denies");
        expect(body.error).not.toContain("only honored from the global file");
        expect(body.error).not.toContain(SECRET_PROMPT);
        expect(body.error).not.toContain("Full prompt that was NOT sent");
      });

      it("a Stage 2 refusal (session removed again) has the same wording and no prompt text", async () => {
        writeGlobalSettings({ crossProject: CROSS, permissions: { handoff: OPEN_SENDER } });
        const fake = await setup({ projectForDirectory: () => "prj_elsewhere", assert: AUTO });

        const { ok, body } = await call(fake, "session_handoff", { title: "t", prompt: SECRET_PROMPT });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(body.error).toContain('bounded by "policies" from any tier');
        expect(body.error).toContain("was removed again");
        expect(body.error).not.toContain(SECRET_PROMPT);
        expect(fake.asserts).toHaveLength(0);
      });
    });

    describe("admin tier at the tool level (UNVERIFIED live)", () => {
      it("a broken admin file fails closed: even fully open global cells cannot hand off, nothing is created", async () => {
        writeAdminRaw(`{ "plugins": [{ "package": "opencode-session-manager", "options": { "policies": ]]] }] }`);
        writeGlobalSettings({
          crossProject: CROSS,
          permissions: { handoff: { ...OPEN_SENDER, receive: { sameProject: "allow", otherProjects: "allow" } } },
        });
        const target = makeTarget();
        const fake = await setup({ assert: AUTO });

        const other = await call(fake, "session_handoff", { title: "t", prompt: "p", directory: target });
        const same = await call(fake, "session_handoff", { title: "t", prompt: "p" });

        expect(other.ok).toBe(false);
        expect(same.ok).toBe(false);
        nothingHappened(fake);
      });
    });
  });
});
