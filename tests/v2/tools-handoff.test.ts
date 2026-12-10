/**
 * V2 `session_handoff` against a fake plugin context.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getMainWorktreePath } from "../../src/runtime/git";
import { resetLogger } from "../../src/runtime/logger";
import { resetSettingsCache } from "../../src/runtime/settings";
import { call, makeSession, opencodeConfig, setupPlugin, type FakeOptions } from "./fake-context";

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
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    resetSettingsCache();
  });

  afterEach(() => {
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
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
    writeGlobalSettings({ crossProject: { enabled: true, tools: { session_handoff: true } } });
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
    writeGlobalSettings({ crossProject: { enabled: true, tools: { session_handoff: true } } });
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
    writeGlobalSettings({ crossProject: { enabled: true, tools: { session_handoff: true } } });
    const outside = join(root, "elsewhere");
    mkdirSync(outside, { recursive: true });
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
});
