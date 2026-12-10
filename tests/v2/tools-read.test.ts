/**
 * V2 read-side tools against a fake plugin context: registration,
 * session_get_current_id, session_read_transcript, session_export,
 * session_analyze, and the project scope rule they share.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetLogger } from "../../src/runtime/logger";
import { resetSettingsCache } from "../../src/runtime/settings";
import { call, makeSession, setupPlugin } from "./fake-context";

export const MESSAGES = [
  { id: "m1", type: "user", time: { created: 1_000 }, text: "please do it [session-manager:hop=2/3]" },
  {
    id: "m2",
    type: "assistant",
    time: { created: 2_000 },
    agent: "build",
    model: { id: "claude-opus-5", providerID: "anthropic" },
    content: [
      { type: "reasoning", text: "hidden thoughts" },
      { type: "text", text: "done" },
      {
        type: "tool",
        id: "t1",
        name: "read",
        state: { status: "completed", input: { path: "a.txt" }, content: [{ type: "text", text: "file body" }] },
        time: { created: 2_000 },
      },
    ],
  },
  { id: "m3", type: "system", time: { created: 3_000 }, text: "system note" },
  { id: "m4", type: "agent-switched", time: { created: 4_000 }, agent: "plan" },
];

const EXPECTED_TOOLS = [
  "session_get_current_id",
  "session_read_transcript",
  "session_export",
  "session_handoff",
  "session_delete",
  "session_analyze",
  "session_list",
  "session_search",
  "session_notify",
  "session_rename",
  "session_permissions",
];

describe("V2 read tools", () => {
  let root: string;
  let home: string;
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sm-v2-read-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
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

  function sessions() {
    return [
      makeSession({ id: "ses_caller", directory: root }),
      makeSession({ id: "ses_target", directory: root, title: "Target" }),
      makeSession({ id: "ses_other", directory: join(root, "other"), projectID: "prj_other" }),
    ];
  }

  async function setup(extra: Record<string, unknown> = {}) {
    return setupPlugin({
      directory: root,
      sessions: sessions(),
      messages: { ses_target: MESSAGES, ses_other: MESSAGES, ses_caller: [] },
      ...extra,
    });
  }

  it("registers exactly the 11 tools, all native (codemode false)", async () => {
    const fake = await setup();

    expect([...fake.tools.keys()].sort()).toEqual([...EXPECTED_TOOLS].sort());
    for (const tool of fake.tools.values()) {
      expect(tool.options?.codemode).toBe(false);
      expect(tool.input.type).toBe("object");
      expect(tool.description.length).toBeGreaterThan(10);
    }
    // Deferred / dropped tools are not registered.
    for (const name of ["session_archive", "session_unarchive", "session_list_projects", "move_directory"]) {
      expect(fake.tools.has(name)).toBe(false);
    }
  });

  /** Writes the PROJECT file `<root>/.opencode/session-manager.jsonc`. */
  function writeLoggerSettings(settings: Record<string, unknown>): void {
    mkdirSync(join(root, ".opencode"), { recursive: true });
    writeFileSync(join(root, ".opencode", "session-manager.jsonc"), JSON.stringify(settings), "utf8");
  }

  /** Writes the GLOBAL file `<home>/.config/opencode/session-manager.jsonc`. */
  function writeGlobalSettings(settings: Record<string, unknown>): void {
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session-manager.jsonc"), JSON.stringify(settings), "utf8");
  }

  function defaultLog(): string {
    return join(home, ".local", "share", "opencode", "log", "session-manager.log");
  }

  it("writes its log to a logFile under <project>/.opencode", async () => {
    const logFile = join(root, ".opencode", "logs", "plugin.log");
    writeLoggerSettings({ logFile });

    await setup();

    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    expect(JSON.parse(lines[lines.length - 1]).message).toBe("plugin initialised");
  });

  it("ignores a logFile outside the allowed directories, with a warning", async () => {
    const outside = join(root, "outside.log");
    writeLoggerSettings({ logFile: outside });

    await setup();

    expect(existsSync(outside)).toBe(false);
    const log = readFileSync(defaultLog(), "utf8");
    expect(log).toContain("Ignoring logFile outside the allowed log directories");
  });

  it("never logs prompt or transcript text", async () => {
    const logFile = join(root, ".opencode", "plugin.log");
    writeLoggerSettings({ logFile, logLevel: "debug" });
    const fake = await setup();

    await call(fake, "session_notify", { sessionId: "ses_target", text: "PRIVATE-NOTE-TEXT" });
    await call(fake, "session_handoff", { title: "t", prompt: "PRIVATE-PROMPT-TEXT" });
    await call(fake, "session_read_transcript", { sessionId: "ses_target" });

    const log = readFileSync(logFile, "utf8");
    expect(log).toContain("tool session_notify invoked");
    expect(log).toContain("textLength");
    expect(log).not.toContain("PRIVATE-NOTE-TEXT");
    expect(log).not.toContain("PRIVATE-PROMPT-TEXT");
    expect(log).not.toContain("file body");
    expect(log).not.toContain("please do it");
  });

  describe("session_get_current_id", () => {
    it("returns the tool context's session id with project and directory", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_get_current_id", {});

      expect(ok).toBe(true);
      expect(body).toMatchObject({ success: true, sessionId: "ses_caller", projectId: "prj_current", directory: root });
    });

    it("still returns the id when session.get fails", async () => {
      const fake = await setupPlugin({ directory: root, sessions: [] });
      const { ok, body } = await call(fake, "session_get_current_id", {});

      expect(ok).toBe(true);
      expect(body).toMatchObject({ sessionId: "ses_caller", projectId: null });
    });
  });

  describe("session_read_transcript", () => {
    it("renders user, assistant and tool entries from the context window", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_read_transcript", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body.scope).toBe("context");
      expect(body.compacted).toBe(false);
      expect(body.totalEntries).toBe(4);
      expect(body.transcript).toContain("[USER]\nplease do it");
      expect(body.transcript).toContain("[ASSISTANT]\ndone");
      expect(body.transcript).toContain('[TOOL]\nread({"path":"a.txt"}) -> completed\nfile body');
      expect(body.transcript).not.toContain("hidden thoughts");
    });

    it("applies filter, then limit (last N) and offset (next N)", async () => {
      const fake = await setup();

      const filtered = await call(fake, "session_read_transcript", { sessionId: "ses_target", filter: ["user", "tool"] });
      expect(filtered.body.totalEntries).toBe(2);

      const last = await call(fake, "session_read_transcript", { sessionId: "ses_target", limit: 1 });
      expect(last.body.entryCount).toBe(1);
      expect(last.body.transcript).toContain("[SYSTEM]");

      const paged = await call(fake, "session_read_transcript", { sessionId: "ses_target", offset: 1, limit: 2 });
      expect(paged.body.offset).toBe(1);
      expect(paged.body.transcript).toContain("[ASSISTANT]");
      expect(paged.body.transcript).toContain("[TOOL]");
    });

    it("rejects an invalid filter", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_read_transcript", { sessionId: "ses_target", filter: ["bogus"] });

      expect(ok).toBe(false);
      expect(body.error).toContain("Invalid filter");
    });

    it("flags a compacted context window", async () => {
      const fake = await setupPlugin({
        directory: root,
        sessions: sessions(),
        messages: {
          ses_target: [{ id: "c", type: "compaction", status: "completed", summary: "earlier work", time: { created: 1 } }],
        },
      });
      const { body } = await call(fake, "session_read_transcript", { sessionId: "ses_target" });

      expect(body.compacted).toBe(true);
      expect(body.transcript).toContain("[COMPACTION]\nearlier work");
    });

    it("refuses another project's session by default, without naming its project", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_read_transcript", { sessionId: "ses_other" });

      expect(ok).toBe(false);
      expect(body.error).toContain("Session ses_other not found or not accessible.");
      expect(body.error).not.toContain("prj_other");
      expect(body.error).toContain("crossProject.tools.session_read_transcript");
      expect(body.error).toContain("global");
    });

    it("allows another project's session when both cross-project switches are on in the GLOBAL file", async () => {
      writeGlobalSettings({ crossProject: { enabled: true, tools: { session_read_transcript: true } } });
      const fake = await setup();
      const { ok } = await call(fake, "session_read_transcript", { sessionId: "ses_other" });

      expect(ok).toBe(true);
    });

    it("ignores cross-project switches in the PROJECT file", async () => {
      writeLoggerSettings({ crossProject: { enabled: true, tools: { session_read_transcript: true } } });
      const fake = await setup();
      const { ok, body } = await call(fake, "session_read_transcript", { sessionId: "ses_other" });

      expect(ok).toBe(false);
      expect(body.error).toContain("not found or not accessible");
    });

    it("fails closed when the calling session cannot be read", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_read_transcript", { sessionId: "ses_target" }, { sessionID: "ses_ghost" });

      expect(ok).toBe(false);
      expect(body.error).toContain("could not read the calling session");
    });

    it("reports an unknown session with the same message as a foreign one", async () => {
      const fake = await setup();
      const missing = await call(fake, "session_read_transcript", { sessionId: "ses_missing" });
      const foreign = await call(fake, "session_read_transcript", { sessionId: "ses_other" });

      expect(missing.ok).toBe(false);
      expect(missing.body.error).toContain("Session ses_missing not found or not accessible.");
      expect(missing.body.error.replace("ses_missing", "X")).toBe(foreign.body.error.replace("ses_other", "X"));
    });

    it("gives the plain message when cross-project is allowed but the session does not exist", async () => {
      writeGlobalSettings({ crossProject: { enabled: true, tools: { session_read_transcript: true } } });
      const fake = await setup();
      const { body } = await call(fake, "session_read_transcript", { sessionId: "ses_missing" });

      expect(body.error).toBe("Session ses_missing not found or not accessible.");
    });
  });

  describe("session_export", () => {
    it("writes Markdown under <caller dir>/.opencode/exports and returns it", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body.format).toBe("markdown");
      expect(body.scope).toBe("context");
      expect(body.path.startsWith(join(root, ".opencode", "exports"))).toBe(true);
      expect(body.path.endsWith(".md")).toBe(true);
      expect(readFileSync(body.path, "utf8")).toBe(body.content);
      expect(body.content).toContain("# Target");
      expect(body.content).toContain("**Assistant**\n\ndone");
    });

    it("writes JSON and never overwrites an export of the same second", async () => {
      const fake = await setup();
      const first = await call(fake, "session_export", { sessionId: "ses_target", format: "json" });
      const second = await call(fake, "session_export", { sessionId: "ses_target", format: "json" });

      expect(first.body.path).not.toBe(second.body.path);
      expect(existsSync(first.body.path)).toBe(true);
      const parsed = JSON.parse(readFileSync(second.body.path, "utf8"));
      expect(parsed.scope).toBe("context");
      expect(parsed.metadata.id).toBe("ses_target");
      expect(parsed.messages.map((m: { kind: string }) => m.kind)).toEqual(["user", "assistant", "tool", "system"]);
    });

    it("omits metadata and applies the filter", async () => {
      const fake = await setup();
      const { body } = await call(fake, "session_export", {
        sessionId: "ses_target",
        format: "json",
        includeMetadata: false,
        filter: ["user"],
      });
      const parsed = JSON.parse(body.content);

      expect(parsed.metadata).toBeUndefined();
      expect(parsed.messages).toHaveLength(1);
    });

    it("keeps a sessionId with ../ or : inside the export directory", async () => {
      const fake = await setupPlugin({
        directory: root,
        sessions: [...sessions(), makeSession({ id: "../evil:x", directory: root })],
        messages: { "../evil:x": MESSAGES },
      });
      const { ok, body } = await call(fake, "session_export", { sessionId: "../evil:x" });

      expect(ok).toBe(true);
      const exportDir = join(root, ".opencode", "exports");
      expect(dirname(body.path)).toBe(exportDir);
      expect(basename(body.path).startsWith(".._evil_x-")).toBe(true);
    });

    it("fails closed when the calling session cannot be read", async () => {
      const fake = await setup({ unreadable: ["ses_caller"] });
      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

      expect(ok).toBe(false);
      expect(body.error).toContain("could not read the calling session");
      expect(existsSync(join(root, ".opencode", "exports"))).toBe(false);
    });

    it("does not ask permission for a same-project export", async () => {
      const fake = await setup();
      const { ok } = await call(fake, "session_export", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(fake.asserts).toHaveLength(0);
    });

    it("refuses a cross-project export by default, writing nothing", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_other" });

      expect(ok).toBe(false);
      expect(body.error).toContain("not found or not accessible");
      expect(fake.asserts).toHaveLength(0);
      expect(existsSync(join(root, ".opencode", "exports"))).toBe(false);
    });

    it("asks permission for a cross-project export and writes into the CALLER's export directory", async () => {
      writeGlobalSettings({ crossProject: { enabled: true, tools: { session_export: true } } });
      // The target project's own settings must not steer the write.
      const otherDir = join(root, "other");
      mkdirSync(join(otherDir, ".opencode"), { recursive: true });
      writeFileSync(
        join(otherDir, ".opencode", "session-manager.jsonc"),
        JSON.stringify({ export: { directory: join(root, "attacker-exports") } }),
        "utf8"
      );
      const fake = await setup();
      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_other" });

      expect(ok).toBe(true);
      expect(dirname(body.path)).toBe(join(root, ".opencode", "exports"));
      expect(existsSync(join(otherDir, ".opencode", "exports"))).toBe(false);
      expect(existsSync(join(root, "attacker-exports"))).toBe(false);
      expect(fake.asserts).toHaveLength(1);
      expect(fake.asserts[0]).toMatchObject({
        sessionID: "ses_caller",
        action: "session_export",
        resources: ["prj_current -> prj_other:ses_other"],
        metadata: { callerProjectID: "prj_current", targetProjectID: "prj_other", sessionID: "ses_other", crossProject: true },
      });
      expect(fake.asserts[0].metadata.description).toContain("ses_other");
    });

    it("rethrows a rejected cross-project export permission and writes nothing", async () => {
      writeGlobalSettings({ crossProject: { enabled: true, tools: { session_export: true } } });
      const fake = await setup({
        assert: () => {
          throw new Error("export rejected");
        },
      });

      await expect(call(fake, "session_export", { sessionId: "ses_other" })).rejects.toThrow("export rejected");
      expect(existsSync(join(root, ".opencode", "exports"))).toBe(false);
    });

    it("rejects an unknown format and has no full mode", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target", format: "html" });

      expect(ok).toBe(false);
      expect(body.error).toContain("Invalid \"format\"");
      expect(Object.keys(fake.tools.get("session_export")!.input.properties)).not.toContain("full");
    });
  });

  describe("session_analyze", () => {
    it("reports totals from the session record and counts from the context window", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_analyze", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body.cost).toBe("$0.2500");
      expect(body.tokens).toEqual({ total: 160, input: 100, output: 50, reasoning: 10, cacheRead: 5, cacheWrite: 2 });
      expect(body.durationMs).toBe(60_000);
      expect(body.countsScope).toBe("context");
      expect(body.toolCalls).toBe(1);
      expect(body.toolsUsed).toEqual(["read"]);
      expect(body.messageCounts).toMatchObject({ user: 1, assistant: 1, system: 1 });
      expect(body.formattedReport).toContain("Session Metrics for ses_target");
    });
  });
});
