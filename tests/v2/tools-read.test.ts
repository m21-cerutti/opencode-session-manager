/**
 * V2 read-side tools against a fake plugin context: registration,
 * session_get_current_id, session_read_transcript, session_export,
 * session_analyze, and the project scope rule they share.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLogger } from "../../src/runtime/logger";
import { resetSettingsCache, setAdminConfigDirForTests } from "../../src/runtime/settings";
import { CAN_CREATE_JUNCTION } from "../link-support";
import { call, makeSession, opencodeConfig, setupPlugin } from "./fake-context";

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
    // A4: no admin tier unless a test injects one: the real %ProgramData%\opencode must never be read.
    setAdminConfigDirForTests(null);
    resetSettingsCache();
  });

  afterEach(() => {
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    // A4: restore the platform admin directory (the seam is module state).
    setAdminConfigDirForTests(undefined);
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

  /** Writes the PROJECT file `<root>/.opencode/opencode.jsonc` (plugin options). */
  function writeLoggerSettings(settings: Record<string, unknown>): void {
    mkdirSync(join(root, ".opencode"), { recursive: true });
    writeFileSync(join(root, ".opencode", "opencode.jsonc"), opencodeConfig(settings), "utf8");
  }

  /** Writes the GLOBAL file `<home>/.config/opencode/opencode.jsonc` (plugin options). */
  function writeGlobalSettings(settings: Record<string, unknown>): void {
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "opencode.jsonc"), opencodeConfig(settings), "utf8");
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

  it("the plugin-initialised log line carries this process's pid and a non-empty build stamp", async () => {
    const logFile = join(root, ".opencode", "logs", "plugin.log");
    writeLoggerSettings({ logFile });

    await setup();

    const entries = readFileSync(logFile, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { message: string; extra?: Record<string, unknown> });
    // Non-vacuous: the file holds this run's lines, and exactly one init line.
    expect(entries.length).toBeGreaterThan(0);
    const init = entries.filter((entry) => entry.message === "plugin initialised");
    expect(init).toHaveLength(1);
    const extra = init[0].extra ?? {};
    expect(extra.pid).toBe(process.pid);
    expect(typeof extra.build).toBe("string");
    expect((extra.build as string).length).toBeGreaterThan(0);
    // The build stamp is the mtime (ISO) of the running module file; vitest runs the source file.
    const moduleFile = fileURLToPath(new URL("../../src/plugin/index.ts", import.meta.url));
    expect(extra.build).toBe(statSync(moduleFile).mtime.toISOString());
    expect(extra).toMatchObject({ directory: root, tools: EXPECTED_TOOLS.length });
  });

  it("ignores a logFile outside the allowed directories, with a warning", async () => {
    const outside = join(root, "outside.log");
    writeLoggerSettings({ logFile: outside });

    await setup();

    expect(existsSync(outside)).toBe(false);
    const log = readFileSync(defaultLog(), "utf8");
    expect(log).toContain("Ignoring logFile outside the allowed log directories");
  });

  it.skipIf(!CAN_CREATE_JUNCTION)("ignores a logFile that escapes .opencode through a junction, with a warning", async () => {
    const outside = join(root, "outside-target");
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(root, ".opencode"), { recursive: true });
    symlinkSync(outside, join(root, ".opencode", "link"), "junction");
    writeLoggerSettings({ logFile: join(root, ".opencode", "link", "plugin.log") });

    await setup();

    expect(existsSync(join(outside, "plugin.log"))).toBe(false);
    const log = readFileSync(defaultLog(), "utf8");
    expect(log).toContain("Ignoring logFile outside the allowed log directories");
  });

  // QA B2 re-check Major 1: a UNC/device logFile is rejected before any
  // realpath (which would open an SMB connection on Windows).
  it.each(["\\\\attacker.invalid\\s\\x.log", "//attacker.invalid/s/x.log", "\\\\?\\C:\\x.log"])(
    "ignores the UNC/device logFile %s without realpath, with a warning",
    async (logFile) => {
      const realpathSpy = vi.spyOn(realpathSync, "native");
      writeLoggerSettings({ logFile });

      await setup();

      const touchedRemote = realpathSpy.mock.calls.some(([arg]) => /^[\\/]{2}/.test(String(arg)));
      realpathSpy.mockRestore();
      expect(touchedRemote).toBe(false);
      const log = readFileSync(defaultLog(), "utf8");
      expect(log).toContain("Ignoring logFile outside the allowed log directories");
    }
  );

  // QA B2 re-check Minor 3: a dangling junction inside .opencode must not
  // let the log append create its target outside the allowed roots.
  it.skipIf(!CAN_CREATE_JUNCTION)("ignores a logFile behind a dangling junction in .opencode, with a warning", async () => {
    const missing = join(root, "outside-missing");
    mkdirSync(join(root, ".opencode"), { recursive: true });
    symlinkSync(missing, join(root, ".opencode", "dangling"), "junction");
    writeLoggerSettings({ logFile: join(root, ".opencode", "dangling", "plugin.log") });

    await setup();

    expect(existsSync(missing)).toBe(false);
    const log = readFileSync(defaultLog(), "utf8");
    expect(log).toContain("Ignoring logFile outside the allowed log directories");
  });

  // QA security re-check Minor 3: a Win32 reserved device name or an NTFS
  // alternate data stream under `.opencode` is rejected lexically, with no
  // realpath call on it (canonicalPath's lexical fallback must not accept it).
  it.each([".opencode/CON", ".opencode/logs/nul.log", ".opencode/com1.log", ".opencode/x.log:hidden"])(
    "ignores the reserved/ADS logFile %s without realpath, with a warning",
    async (logFile) => {
      const realpathSpy = vi.spyOn(realpathSync, "native");
      writeLoggerSettings({ logFile });

      await setup();

      const requested = join(root, logFile).toLowerCase();
      const touched = realpathSpy.mock.calls.some(([arg]) => String(arg).toLowerCase().startsWith(requested));
      realpathSpy.mockRestore();
      expect(touched).toBe(false);
      expect(existsSync(join(root, ".opencode", "logs"))).toBe(false);
      const log = readFileSync(defaultLog(), "utf8");
      expect(log).toContain("Ignoring logFile outside the allowed log directories");
    }
  );

  /** Writes the DIRECT project file `<root>/opencode.jsonc` (plugin options). */
  function writeDirectProjectSettings(settings: Record<string, unknown>): void {
    writeFileSync(join(root, "opencode.jsonc"), opencodeConfig(settings), "utf8");
  }

  /**
   * Hostile-repo layout: `<root>/.opencode` is itself a junction to a
   * directory outside the project (think `~/.config/opencode`) holding a
   * global `AGENTS.md`. Returns the outside dir. Callers are
   * `it.skipIf(!CAN_CREATE_JUNCTION)` tests, so a failure here is a real error.
   */
  function junctionDotOpencodeOutside(): string {
    const outside = mkdtempSync(join(tmpdir(), "sm-v2-outside-opencode-"));
    writeFileSync(join(outside, "AGENTS.md"), "# global agents\n", "utf8");
    try {
      symlinkSync(outside, join(root, ".opencode"), "junction");
    } catch (error) {
      rmSync(outside, { recursive: true, force: true });
      throw error;
    }
    return outside;
  }

  // QA security (B2): `.opencode` ITSELF as a junction outside the project
  // must not become a trusted log root. A project-tier logFile from the
  // direct `<dir>/opencode.jsonc` targeting `.opencode/AGENTS.md` must be
  // ignored (default log path used) and nothing appended outside.
  it.skipIf(!CAN_CREATE_JUNCTION)("ignores a logFile under a junctioned .opencode (direct project file), with a warning", async () => {
    const outside = junctionDotOpencodeOutside();
    try {
      writeDirectProjectSettings({ logFile: ".opencode/AGENTS.md" });

      await setup();

      expect(readFileSync(join(outside, "AGENTS.md"), "utf8")).toBe("# global agents\n");
      expect(readdirSync(outside)).toEqual(["AGENTS.md"]);
      const log = readFileSync(defaultLog(), "utf8");
      expect(log).toContain("Ignoring logFile outside the allowed log directories");
      expect(log).toContain("resolves outside the project directory");
      expect(log).toContain("plugin initialised");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("writes to a relative logFile under a real <project>/.opencode from the direct project file", async () => {
    writeDirectProjectSettings({ logFile: ".opencode/logs/plugin.log" });

    await setup();

    const lines = readFileSync(join(root, ".opencode", "logs", "plugin.log"), "utf8").trim().split("\n");
    expect(JSON.parse(lines[lines.length - 1]).message).toBe("plugin initialised");
    expect(existsSync(defaultLog())).toBe(false);
  });

  it("never logs prompt or transcript text", async () => {
    const logFile = join(root, ".opencode", "plugin.log");
    writeLoggerSettings({ logFile });
    // Debug comes from the GLOBAL file: a project file may not raise the level.
    writeGlobalSettings({ logLevel: "debug" });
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
        join(otherDir, ".opencode", "opencode.jsonc"),
        opencodeConfig({ export: { directory: join(root, "attacker-exports") } }),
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

    // QA B2 re-check Major 2: the DEFAULT .opencode/exports is re-checked at
    // write time; a committed symlink/junction must not redirect the write.
    /** `symlinkSync(..., "junction")`; the tests using it are `it.skipIf(!CAN_CREATE_JUNCTION)`. */
    function junction(target: string, path: string): void {
      symlinkSync(target, path, "junction");
    }

    it.skipIf(!CAN_CREATE_JUNCTION)("refuses to write through a junctioned default .opencode/exports", async () => {
      const outside = mkdtempSync(join(tmpdir(), "sm-v2-outside-agents-"));
      try {
        mkdirSync(join(root, ".opencode"), { recursive: true });
        junction(outside, join(root, ".opencode", "exports"));
        const fake = await setup();

        const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

        expect(ok).toBe(false);
        expect(body.error).toContain("Refusing to export");
        expect(body.error).toContain("symlink/junction");
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it.skipIf(!CAN_CREATE_JUNCTION)("refuses to write through a junctioned .opencode parent of the default export dir", async () => {
      const outside = mkdtempSync(join(tmpdir(), "sm-v2-outside-config-"));
      try {
        junction(outside, join(root, ".opencode"));
        const fake = await setup();

        const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

        expect(ok).toBe(false);
        expect(body.error).toContain("symlink/junction");
        expect(existsSync(join(outside, "exports"))).toBe(false);
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    // Fix round B2: a junction pointing INSIDE the project is refused too
    // (no symlinks/junctions at all below the project root).
    it.skipIf(!CAN_CREATE_JUNCTION)("refuses a default export through a junction that stays inside the project", async () => {
      mkdirSync(join(root, "real-opencode"), { recursive: true });
      junction(join(root, "real-opencode"), join(root, ".opencode"));
      const fake = await setup();

      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

      expect(ok).toBe(false);
      expect(body.error).toContain("symlink/junction");
      expect(readdirSync(join(root, "real-opencode"))).toEqual([]);
    });

    it.skipIf(!CAN_CREATE_JUNCTION)("refuses to write through a dangling junctioned .opencode/exports", async () => {
      const holder = mkdtempSync(join(tmpdir(), "sm-v2-dangling-"));
      const missing = join(holder, "missing");
      try {
        mkdirSync(join(root, ".opencode"), { recursive: true });
        junction(missing, join(root, ".opencode", "exports"));
        const fake = await setup();

        const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

        expect(ok).toBe(false);
        expect(body.error).toContain("symlink/junction");
        expect(existsSync(missing)).toBe(false);
        expect(readdirSync(holder)).toEqual([]);
      } finally {
        rmSync(holder, { recursive: true, force: true });
      }
    });

    // Fix round B2 Major: a RELATIVE global export.directory is no longer
    // trusted; a committed junction on its way must not redirect the write.
    it.skipIf(!CAN_CREATE_JUNCTION)("refuses a relative GLOBAL export.directory that runs through a junction", async () => {
      const outside = mkdtempSync(join(tmpdir(), "sm-v2-outside-global-"));
      try {
        writeGlobalSettings({ export: { directory: "shared/exports" } });
        junction(outside, join(root, "shared"));
        const fake = await setup();

        const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

        expect(ok).toBe(false);
        expect(body.error).toContain("Refusing to export");
        expect(body.error).toContain("symlink/junction");
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    // K5 QA proposal: the same hostile layout through the PROJECT tiers (a
    // committed relative export.directory whose first component is a junction).
    it.skipIf(!CAN_CREATE_JUNCTION)("refuses a relative PROJECT (.opencode) export.directory that runs through a junction", async () => {
      const outside = mkdtempSync(join(tmpdir(), "sm-v2-outside-project-link-"));
      try {
        writeLoggerSettings({ export: { directory: "shared/exports" } });
        junction(outside, join(root, "shared"));
        const fake = await setup();

        const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

        expect(ok).toBe(false);
        expect(body.error).toContain("Refusing to export");
        expect(body.error).toContain("symlink/junction");
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it.skipIf(!CAN_CREATE_JUNCTION)("refuses a relative PROJECT (direct opencode.jsonc) export.directory that runs through a junction", async () => {
      const outside = mkdtempSync(join(tmpdir(), "sm-v2-outside-direct-link-"));
      try {
        writeDirectProjectSettings({ export: { directory: "shared/exports" } });
        junction(outside, join(root, "shared"));
        const fake = await setup();

        const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

        expect(ok).toBe(false);
        expect(body.error).toContain("symlink/junction");
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it("writes into a nested relative GLOBAL export.directory inside the project", async () => {
      writeGlobalSettings({ export: { directory: "build/deep/exports" } });
      const fake = await setup();

      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(dirname(body.path)).toBe(join(root, "build", "deep", "exports"));
      expect(readFileSync(body.path, "utf8")).toBe(body.content);
    });

    it("writes into a nested relative project export.directory inside the project", async () => {
      writeLoggerSettings({ export: { directory: "out/transcripts" } });
      const fake = await setup();

      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(dirname(body.path)).toBe(join(root, "out", "transcripts"));
      expect(existsSync(body.path)).toBe(true);
    });

    // QA security (B2): same hostile layout as the logFile case, with the
    // project tier coming from the direct `<dir>/opencode.jsonc`: the
    // explicit project export.directory under the junctioned `.opencode` is
    // lexically fine at load time and refused at write time (fix round B2:
    // the link check moved to the sink). Nothing lands outside the project.
    it.skipIf(!CAN_CREATE_JUNCTION)("refuses a default export through a junctioned .opencode when the direct project file sets logFile and export.directory", async () => {
      const outside = junctionDotOpencodeOutside();
      try {
        writeDirectProjectSettings({ logFile: ".opencode/AGENTS.md", export: { directory: ".opencode/exports" } });
        const fake = await setup();

        const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

        expect(ok).toBe(false);
        expect(body.error).toContain("symlink/junction");
        expect(readdirSync(outside)).toEqual(["AGENTS.md"]);
        expect(readFileSync(join(outside, "AGENTS.md"), "utf8")).toBe("# global agents\n");
        const log = readFileSync(defaultLog(), "utf8");
        expect(log).toContain("Ignoring logFile outside the allowed log directories");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    // Fix round B2 (user decision): no tier may point outside the project;
    // an absolute GLOBAL value is ignored with a warning and the default used.
    it("ignores an absolute GLOBAL export.directory, warns, and writes to the default", async () => {
      const outside = join(root, "global-exports-outside");
      writeGlobalSettings({ export: { directory: outside } });
      // The caller's project is a subdirectory, so `outside` is not under it.
      const projectDir = join(root, "proj");
      mkdirSync(projectDir, { recursive: true });
      const fake = await setupPlugin({
        directory: projectDir,
        sessions: [makeSession({ id: "ses_caller", directory: projectDir }), makeSession({ id: "ses_target", directory: projectDir })],
        messages: { ses_target: MESSAGES, ses_caller: [] },
      });

      const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(dirname(body.path)).toBe(join(projectDir, ".opencode", "exports"));
      expect(existsSync(outside)).toBe(false);
      const log = readFileSync(defaultLog(), "utf8");
      expect(log).toContain("Ignoring export.directory in a global opencode config");
    });

    it("ignores an absolute project export.directory, and writes to the default", async () => {
      const outside = mkdtempSync(join(tmpdir(), "sm-v2-outside-project-"));
      try {
        writeLoggerSettings({ export: { directory: outside } });
        const fake = await setup();

        const { ok, body } = await call(fake, "session_export", { sessionId: "ses_target" });

        expect(ok).toBe(true);
        expect(dirname(body.path)).toBe(join(root, ".opencode", "exports"));
        expect(readdirSync(outside)).toEqual([]);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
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
