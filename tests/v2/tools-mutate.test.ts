/**
 * V2 mutating tools (session_delete, session_rename, session_notify) and the
 * ctx.session.list tools (session_list, session_search) against a fake
 * plugin context. Mutations must fail closed and go through
 * `ctx.permission.assert` where the design requires it.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLogger, setLogSink, type LogEntry } from "../../src/runtime/logger";
import { createPermissionStore, permissionsDirectory } from "../../src/runtime/permissions";
import { loadSettings, resetSettingsCache, setAdminConfigDirForTests } from "../../src/runtime/settings";
import { call, initGitRepo, makeSession, opencodeConfig, setupPlugin, type FakeOptions } from "./fake-context";

/**
 * Pass-through wrapper of the plugin's permission store: by default `remove` is the
 * real one; a test can set `removeHook` to observe the call or make it throw (a
 * contract breach that `session_delete` must still survive).
 */
const storeSpy = vi.hoisted(() => ({
  removeHook: undefined as undefined | ((sessionID: string, real: () => Promise<boolean>) => Promise<boolean>),
}));

vi.mock("../../src/runtime/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/runtime/permissions")>();
  return {
    ...actual,
    createPermissionStore: (options?: Parameters<typeof actual.createPermissionStore>[0]) => {
      const store = actual.createPermissionStore(options);
      return {
        ...store,
        remove: (sessionID: string) =>
          storeSpy.removeHook ? storeSpy.removeHook(sessionID, () => store.remove(sessionID)) : store.remove(sessionID),
      };
    },
  };
});

describe("V2 mutating and list tools", () => {
  let root: string;
  let home: string;
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sm-v2-mutate-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    storeSpy.removeHook = undefined;
    // No admin tier unless a test injects one: the real %ProgramData%\opencode must never be read.
    setAdminConfigDirForTests(null);
    resetSettingsCache();
  });

  afterEach(async () => {
    // session_notify queues policy audit lines without awaiting: drain them before removing the temp home.
    await createPermissionStore().flush();
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    storeSpy.removeHook = undefined;
    // Restore the platform admin directory (the seam is module state).
    setAdminConfigDirForTests(undefined);
    resetSettingsCache();
    resetLogger();
    rmSync(root, { recursive: true, force: true });
  });

  function sessions() {
    return [
      makeSession({ id: "ses_root", directory: root, title: "Root" }),
      makeSession({ id: "ses_caller", directory: root, parentID: "ses_root", title: "Caller" }),
      makeSession({ id: "ses_target", directory: root, title: "Old work", time: { created: 1, updated: 50 } }),
      makeSession({ id: "ses_child", directory: root, parentID: "ses_target", title: "Child" }),
      makeSession({ id: "ses_grandchild", directory: root, parentID: "ses_child", title: "Grandchild" }),
      makeSession({ id: "ses_other", directory: join(root, "x"), projectID: "prj_other", title: "Other project" }),
      makeSession({
        id: "ses_archived",
        directory: root,
        title: "Archived work",
        time: { created: 1_000_000, updated: 1_070_000, archived: 2_000_000 },
      }),
    ];
  }

  function setup(extra: Partial<FakeOptions> = {}) {
    return setupPlugin({ directory: root, sessions: sessions(), withList: true, ...extra });
  }

  /** Cross-project grants are only honored from the GLOBAL file (ADR 0004 amendment 2026-10-20). */
  function enableCrossProject(tool: string, extra: Record<string, unknown> = {}): void {
    const dir = join(root, "home", ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "opencode.jsonc"),
      opencodeConfig({ crossProject: { enabled: true, tools: { [tool]: true } }, ...extra }),
      "utf8"
    );
  }

  function writeProjectSettings(settings: unknown): void {
    mkdirSync(join(root, ".opencode"), { recursive: true });
    writeFileSync(join(root, ".opencode", "opencode.jsonc"), opencodeConfig(settings), "utf8");
  }

  describe("session_delete", () => {
    it("asks permission with the recursive child count, then removes", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });

      expect(ok).toBe(true);
      expect(body.childSessionsDeleted).toBe(2);
      expect(fake.asserts).toHaveLength(1);
      expect(fake.asserts[0]).toMatchObject({
        sessionID: "ses_caller",
        agent: "build",
        action: "session_delete",
        resources: ["ses_target"],
        metadata: { childSessions: 2, recursive: true, title: "Old work" },
        source: { type: "tool", messageID: "msg_1", id: "call_1" },
      });
      expect(fake.removed).toEqual(["ses_target"]);
    });

    it("refuses an archived target before asking permission", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_archived", force: true });

      expect(ok).toBe(false);
      expect(body.error).toContain("Refusing to delete ses_archived: it is archived");
      expect(body.error).toContain("session_unarchive");
      expect(fake.asserts).toHaveLength(0);
      expect(fake.removed).toHaveLength(0);
      expect(fake.sessions.has("ses_archived")).toBe(true);
      expect(fake.listCalls).toHaveLength(0);
    });

    it("still counts archived child sessions in the recursive delete", async () => {
      const all = sessions();
      for (const session of all) {
        if (session.id === "ses_child" || session.id === "ses_grandchild") session.time.archived = 2_000_000;
      }
      const fake = await setupPlugin({ directory: root, sessions: all, withList: true });
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });

      expect(ok).toBe(true);
      expect(body.childSessionsDeleted).toBe(2);
      expect(fake.asserts).toHaveLength(1);
      expect(fake.asserts[0]).toMatchObject({ metadata: { childSessions: 2, recursive: true } });
      expect(fake.removed).toEqual(["ses_target"]);
      // The child count must not pass the archived filter to the host.
      expect(fake.listCalls.length).toBeGreaterThan(0);
      for (const listCall of fake.listCalls) expect(listCall).not.toHaveProperty("archived");
    });

    it("refuses without force:true", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target" });

      expect(ok).toBe(false);
      expect(body.error).toContain("force:true");
      expect(body.sessionId).toBe("ses_target");
      expect(fake.asserts).toHaveLength(0);
      expect(fake.removed).toHaveLength(0);
    });

    it("refuses the calling session and its parents", async () => {
      const fake = await setup();

      const self = await call(fake, "session_delete", { sessionId: "ses_caller", force: true });
      expect(self.body.error).toContain("calling session itself");

      const parent = await call(fake, "session_delete", { sessionId: "ses_root", force: true });
      expect(parent.body.error).toContain("parent of the calling session");

      expect(fake.removed).toHaveLength(0);
    });

    it("fails closed without ctx.session.list (OpenCode 2.0.32)", async () => {
      const fake = await setup({ withList: false });
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });

      expect(ok).toBe(false);
      expect(body.error).toContain("cannot be counted");
      expect(body.error).toContain("ctx.session.list is not available");
      expect(fake.asserts).toHaveLength(0);
      expect(fake.removed).toHaveLength(0);
    });

    it("refuses another project's session by default, before asking", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_other", force: true });

      expect(ok).toBe(false);
      expect(body.error).toContain("crossProject.tools.session_delete");
      expect(fake.asserts).toHaveLength(0);
    });

    it("gives the same message for a missing session and another project's session (no oracle)", async () => {
      const fake = await setup();
      const foreign = await call(fake, "session_delete", { sessionId: "ses_other", force: true });
      const missing = await call(fake, "session_delete", { sessionId: "ses_nope", force: true });

      expect(foreign.body.error.startsWith("Session ses_other not found or not accessible.")).toBe(true);
      expect(missing.body.error.startsWith("Session ses_nope not found or not accessible.")).toBe(true);
      expect(foreign.body.error.replace("ses_other", "X")).toBe(missing.body.error.replace("ses_nope", "X"));
      expect(foreign.body.error).not.toContain("prj_other");
    });

    it("ignores a cross-project grant in the PROJECT file", async () => {
      writeProjectSettings({ crossProject: { enabled: true, tools: { session_delete: true } } });
      const fake = await setup();
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_other", force: true });

      expect(ok).toBe(false);
      expect(body.error).toContain("not found or not accessible");
      expect(fake.asserts).toHaveLength(0);
      expect(fake.removed).toHaveLength(0);
    });

    it("rethrows a permission rejection and deletes nothing", async () => {
      const fake = await setup({
        assert: () => {
          throw new Error("rejected by user");
        },
      });

      await expect(call(fake, "session_delete", { sessionId: "ses_target", force: true })).rejects.toThrow(
        "rejected by user"
      );
      expect(fake.removed).toHaveLength(0);
    });

    it("fails closed when an ancestor of the caller cannot be read", async () => {
      const fake = await setup({ unreadable: ["ses_root"] });
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });

      expect(ok).toBe(false);
      expect(body.error).toContain("could not verify the calling session's parents");
      expect(fake.asserts).toHaveLength(0);
      expect(fake.removed).toHaveLength(0);
    });

    it("refuses another project when crossProject.enabled is on but the tool flag is off", async () => {
      enableCrossProject("session_list");
      const fake = await setup();
      const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_other", force: true });

      expect(ok).toBe(false);
      expect(body.error).toContain("crossProject.tools.session_delete");
      expect(fake.removed).toHaveLength(0);
    });

    it("fails closed when the caller cannot be read", async () => {
      const fake = await setup();
      const { ok, body } = await call(
        fake,
        "session_delete",
        { sessionId: "ses_target", force: true },
        { sessionID: "ses_ghost" }
      );

      expect(ok).toBe(false);
      expect(body.error).toContain("could not read the calling session");
      expect(fake.removed).toHaveLength(0);
    });

    describe("permission store file (ADR 0008)", () => {
      const storeDir = () => permissionsDirectory(home);
      const storeFile = (sessionID: string) => join(storeDir(), `${sessionID}.jsonl`);
      const line = (sessionID: string) => `${JSON.stringify({ ts: 1, kind: "start", sessionID, startedAt: 1 })}\n`;

      /** Seed `<home>/.local/share/opencode/session-manager/permissions/<id>.jsonl` for each id. */
      function seedStore(...sessionIDs: string[]): void {
        mkdirSync(storeDir(), { recursive: true });
        for (const id of sessionIDs) writeFileSync(storeFile(id), line(id), "utf8");
      }

      const listing = () => readdirSync(storeDir()).sort();

      const deleted = (permissionsRemoved: boolean) => ({
        success: true,
        message: "Session ses_target deleted with 2 child session(s)",
        sessionId: "ses_target",
        childSessionsDeleted: 2,
        permissionsRemoved,
      });

      it("success removes the target's JSONL (and .tmp) and reports permissionsRemoved:true; other files stay", async () => {
        seedStore("ses_target", "ses_caller", "ses_other", "ses_child");
        writeFileSync(`${storeFile("ses_target")}.tmp`, "leftover", "utf8");
        const fake = await setup();
        const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });

        expect(ok).toBe(true);
        expect(body).toStrictEqual(deleted(true));
        expect(fake.removed).toStrictEqual(["ses_target"]);
        // Child store files are NOT removed (accepted, ADR 0008): ses_child survives.
        expect(listing()).toStrictEqual(["ses_caller.jsonl", "ses_child.jsonl", "ses_other.jsonl"]);
      });

      it("success without any store file still reports permissionsRemoved:true", async () => {
        const fake = await setup();
        const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });
        expect(ok).toBe(true);
        expect(body).toStrictEqual(deleted(true));
      });

      it("calls the store remove only AFTER ctx.session.remove succeeded", async () => {
        seedStore("ses_target");
        const order: string[] = [];
        const fake = await setup();
        storeSpy.removeHook = async (sessionID, real) => {
          order.push(`store.remove:${sessionID}:hostRemoved=${fake.removed.join(",")}`);
          return real();
        };
        const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });
        expect(ok).toBe(true);
        expect(body).toStrictEqual(deleted(true));
        expect(order).toStrictEqual(["store.remove:ses_target:hostRemoved=ses_target"]);
        expect(existsSync(storeFile("ses_target"))).toBe(false);
      });

      it("a store failure (the path is a directory) does not fail the delete: permissionsRemoved:false", async () => {
        mkdirSync(join(storeFile("ses_target"), "inner"), { recursive: true });
        const fake = await setup();
        const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });

        expect(ok).toBe(true);
        expect(body).toStrictEqual(deleted(false));
        expect(fake.removed).toStrictEqual(["ses_target"]);
        expect(existsSync(storeFile("ses_target"))).toBe(true);
      });

      it("a store remove that THROWS is caught: delete succeeds with permissionsRemoved:false and a warning", async () => {
        seedStore("ses_target");
        storeSpy.removeHook = async () => {
          throw new Error("store exploded");
        };
        const fake = await setup();
        // After setup(): the plugin's configureLogger installs its own file sink.
        const logs: LogEntry[] = [];
        setLogSink((entry) => logs.push(entry));
        const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });

        expect(ok).toBe(true);
        expect(body).toStrictEqual(deleted(false));
        expect(fake.removed).toStrictEqual(["ses_target"]);
        expect(existsSync(storeFile("ses_target"))).toBe(true);
        expect(
          logs.some((entry) => entry.level === "warn" && entry.message === "session_delete: permission store removal failed")
        ).toBe(true);
      });

      it("a permission rejection leaves the store file in place", async () => {
        seedStore("ses_target");
        const fake = await setup({
          assert: () => {
            throw new Error("rejected by user");
          },
        });
        await expect(call(fake, "session_delete", { sessionId: "ses_target", force: true })).rejects.toThrow("rejected by user");
        expect(fake.removed).toStrictEqual([]);
        expect(listing()).toStrictEqual(["ses_target.jsonl"]);
      });

      it.each([
        ["without force:true", { sessionId: "ses_target" }, {}],
        ["without ctx.session.list (2.0.32 gap)", { sessionId: "ses_target", force: true }, { withList: false }],
      ])("a refusal (%s) leaves the store file in place", async (_name, input, extra) => {
        seedStore("ses_target");
        const fake = await setup(extra as Partial<FakeOptions>);
        const { ok, body } = await call(fake, "session_delete", input);
        expect(ok).toBe(false);
        expect(body.success).toBe(false);
        expect(body.permissionsRemoved).toBeUndefined();
        expect(fake.removed).toStrictEqual([]);
        expect(listing()).toStrictEqual(["ses_target.jsonl"]);
      });

      it("a refused cross-project delete leaves that session's store file in place", async () => {
        seedStore("ses_other");
        const fake = await setup();
        const { ok } = await call(fake, "session_delete", { sessionId: "ses_other", force: true });
        expect(ok).toBe(false);
        expect(listing()).toStrictEqual(["ses_other.jsonl"]);
      });

      it("a host delete failure (ctx.session.remove throws) leaves the store file in place", async () => {
        seedStore("ses_target");
        let storeCalls = 0;
        storeSpy.removeHook = async (_sessionID, real) => {
          storeCalls += 1;
          return real();
        };
        const fake = await setup({ removeFails: true });
        const { ok, body } = await call(fake, "session_delete", { sessionId: "ses_target", force: true });

        expect(ok).toBe(false);
        expect(body).toStrictEqual({ success: false, error: "remove failed", sessionId: "ses_target" });
        expect(storeCalls).toBe(0);
        expect(listing()).toStrictEqual(["ses_target.jsonl"]);
      });
    });
  });

  describe("session_rename", () => {
    it("renames the calling session without a prompt", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_rename", { title: "New name" });

      expect(ok).toBe(true);
      expect(body).toMatchObject({ sessionId: "ses_caller", previousTitle: "Caller", title: "New name" });
      expect(fake.updates).toEqual([{ sessionID: "ses_caller", title: "New name" }]);
      expect(fake.asserts).toHaveLength(0);
    });

    it("appends (done) once", async () => {
      const fake = await setup();
      const first = await call(fake, "session_rename", { appendDone: true });
      const second = await call(fake, "session_rename", { appendDone: true });

      expect(first.body.title).toBe("Caller (done)");
      expect(second.body.title).toBe("Caller (done)");
    });

    it("asks permission to rename another session", async () => {
      const fake = await setup();
      const { ok } = await call(fake, "session_rename", { sessionId: "ses_target", title: "Renamed" });

      expect(ok).toBe(true);
      expect(fake.asserts[0]).toMatchObject({
        action: "session_rename",
        resources: ["ses_target"],
        metadata: { from: "Old work", to: "Renamed" },
      });
    });

    it("rethrows a rejection for another session and does not update", async () => {
      const fake = await setup({
        assert: () => {
          throw new Error("no");
        },
      });

      await expect(call(fake, "session_rename", { sessionId: "ses_target", title: "x" })).rejects.toThrow("no");
      expect(fake.updates).toHaveLength(0);
    });

    it("refuses another project's session by default and empty requests", async () => {
      const fake = await setup();

      const other = await call(fake, "session_rename", { sessionId: "ses_other", title: "x" });
      expect(other.body.error).toContain("crossProject.tools.session_rename");

      const empty = await call(fake, "session_rename", {});
      expect(empty.body.error).toContain("Nothing to do");

      expect(fake.updates).toHaveLength(0);
    });
  });

  describe("session_notify", () => {
    // Same-project notify needs a git-resolvable project root (Epic K root rule).
    beforeEach(() => {
      initGitRepo(root);
    });

    it("asks permission, then prompts the existing session", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_target", text: "status?" });

      expect(ok).toBe(true);
      expect(body).toMatchObject({ sessionId: "ses_target", projectId: "prj_current", messageId: "msg_1" });
      expect(fake.asserts[0]).toMatchObject({
        action: "session_notify",
        resources: ["ses_target"],
        metadata: { from: "ses_caller", preview: "status?", length: 7 },
      });
      expect(fake.prompts).toEqual([
        {
          sessionID: "ses_target",
          text: "[from session ses_caller] status?",
          delivery: "queue",
          metadata: { "session-manager": { from: "ses_caller", via: "session_notify" } },
        },
      ]);
    });

    it("prefixes multi-line text with the sender session", async () => {
      const fake = await setup();
      await call(fake, "session_notify", { sessionId: "ses_target", text: "line1\nline2" });

      expect(fake.prompts[0].text).toBe("[from session ses_caller] line1\nline2");
    });

    it("caps the permission preview at 500 characters", async () => {
      const fake = await setup();
      await call(fake, "session_notify", { sessionId: "ses_target", text: "z".repeat(800) });

      expect(fake.asserts[0].metadata.length).toBe(800);
      expect(fake.asserts[0].metadata.preview.length).toBe(501); // 500 + ellipsis
    });

    it("refuses the calling session, a project mismatch and other projects by default", async () => {
      const fake = await setup();

      expect((await call(fake, "session_notify", { sessionId: "ses_caller", text: "x" })).body.error).toContain(
        "calling session itself"
      );
      expect(
        (await call(fake, "session_notify", { sessionId: "ses_target", text: "x", projectId: "prj_other" })).body.error
      ).toContain("not prj_other");
      const foreign = (await call(fake, "session_notify", { sessionId: "ses_other", text: "x" })).body.error;
      expect(foreign).toContain("Session ses_other not found or not accessible.");
      expect(foreign).toContain("crossProject.tools.session_notify");
      // A projectId guard must not turn into an oracle for an unreachable session.
      const guarded = (await call(fake, "session_notify", { sessionId: "ses_other", text: "x", projectId: "prj_x" })).body
        .error;
      expect(guarded).toContain("not found or not accessible");
      expect(guarded).not.toContain("prj_other");
      expect(fake.prompts).toHaveLength(0);
      expect(fake.asserts).toHaveLength(0);
    });

    it("reaches another project when enabled", async () => {
      // Default handoff.receive.otherProjects is deny (Epic K): trust the sender globally.
      // A4: the default send.otherProjects is deny now (was ask), so the sender cell is set to ask explicitly.
      enableCrossProject("session_notify", { handoff: { send: { otherProjects: "ask" }, receive: { allowList: ["prj_current"] } } });
      // The target's directory must exist so its project root resolves.
      mkdirSync(join(root, "x"), { recursive: true });
      const fake = await setup();
      const { ok } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x", projectId: "prj_other" });

      expect(ok).toBe(true);
    });

    it("rethrows a permission rejection and sends nothing", async () => {
      const fake = await setup({
        assert: () => {
          throw new Error("denied");
        },
      });

      await expect(call(fake, "session_notify", { sessionId: "ses_target", text: "x" })).rejects.toThrow("denied");
      expect(fake.prompts).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------------------
  // Epic K / K5: receiver-side policy for session_notify.
  // ------------------------------------------------------------------------
  describe("session_notify receiver-side policy (Epic K)", () => {
    const envLevelBackup = process.env.SESSION_MANAGER_LOG_LEVEL;
    /** Longer than every truncation limit in the plugin (200 / 500 chars), with an end marker. */
    const LONG_TEXT = `${"long notify body ".repeat(80)}END_OF_LONG_TEXT_MARKER`;
    const SECRET_TEXT = "SECRET_NOTIFY_MARKER_77c1";
    const FULL_PROMPT_HEADER = "Full prompt that was NOT sent:\n";
    const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

    beforeEach(() => {
      delete process.env.SESSION_MANAGER_LOG_LEVEL;
      // A resolvable project root for the callers and for the target below it (root/x climbs to root).
      initGitRepo(root);
      mkdirSync(join(root, "x"), { recursive: true });
    });

    afterEach(() => {
      if (envLevelBackup === undefined) delete process.env.SESSION_MANAGER_LOG_LEVEL;
      else process.env.SESSION_MANAGER_LOG_LEVEL = envLevelBackup;
    });

    /** Writes the GLOBAL file with arbitrary plugin options (handoff cells, logLevel, ...). */
    function writeGlobalSettings(options: Record<string, unknown>): void {
      const dir = join(home, ".config", "opencode");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "opencode.jsonc"), opencodeConfig(options), "utf8");
    }

    async function auditLines() {
      const store = createPermissionStore();
      await store.flush();
      return (await store.read("ses_caller")).filter((line) => line.kind === "notify");
    }

    function auditFileText(): string {
      return readFileSync(createPermissionStore().filePath("ses_caller"), "utf8");
    }

    function pluginLog(): string {
      try {
        return readFileSync(join(home, ".local", "share", "opencode", "log", "session-manager.log"), "utf8");
      } catch {
        return "";
      }
    }

    const HANG = () => new Promise<void>(() => {});

    describe("unanswered ask: timeout, no prompt UI, host error", () => {
      it("timeout: the error carries the FULL text, nothing is sent, the ask was bounded", async () => {
        writeGlobalSettings({ handoff: { askTimeoutMs: 50 } });
        const fake = await setup({ assert: HANG });
        const started = Date.now();

        const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_target", text: LONG_TEXT });

        expect(Date.now() - started).toBeLessThan(10_000);
        expect(ok).toBe(false);
        expect(body.error).toContain(FULL_PROMPT_HEADER);
        expect(body.error).toContain(`[from session ses_caller] ${LONG_TEXT}`);
        expect(body.error).toContain("END_OF_LONG_TEXT_MARKER");
        expect(body.error).toContain("handoff.askTimeoutMs (50 ms)");
        expect(body.error).toContain("nothing was sent");
        expect(body.error).toContain("never auto-allowed");
        expect(fake.prompts).toHaveLength(0);
        expect(fake.asserts).toHaveLength(1);
      });

      it("no ctx.permission.assert: the error carries the FULL text and nothing is sent", async () => {
        const fake = await setup();
        delete fake.ctx.permission.assert;

        const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_target", text: LONG_TEXT });

        expect(ok).toBe(false);
        expect(body.error).toContain("ctx.permission.assert is missing");
        expect(body.error).toContain(`[from session ses_caller] ${LONG_TEXT}`);
        expect(fake.prompts).toHaveLength(0);
      });

      it("an explicit human reject is rethrown UNTOUCHED (same object) and nothing is sent", async () => {
        const rejection = new Error("The user rejected permission to use this specific tool call.");
        const fake = await setup({
          assert: () => {
            throw rejection;
          },
        });

        await expect(call(fake, "session_notify", { sessionId: "ses_target", text: LONG_TEXT })).rejects.toBe(rejection);
        expect(rejection.message).not.toContain(LONG_TEXT);
        expect(fake.prompts).toHaveLength(0);
        expect(fake.asserts).toHaveLength(1);
      });

      it("any other assert failure (host 'no UI' error, non-Error value) counts as a rejection: rethrown UNTOUCHED", async () => {
        const noUi = new Error("no permission UI is attached to this session");
        const first = await setup({
          assert: () => {
            throw noUi;
          },
        });
        await expect(call(first, "session_notify", { sessionId: "ses_target", text: "x" })).rejects.toBe(noUi);
        expect(first.prompts).toHaveLength(0);

        const second = await setup({ assert: () => Promise.reject("plain string failure") });
        await expect(call(second, "session_notify", { sessionId: "ses_target", text: "x" })).rejects.toBe(
          "plain string failure"
        );
        expect(second.prompts).toHaveLength(0);
      });

      it("a late APPROVAL after the timeout is ignored: nothing is sent", async () => {
        writeGlobalSettings({ handoff: { askTimeoutMs: 50 } });
        let approve!: () => void;
        const fake = await setup({ assert: () => new Promise<void>((resolveAsk) => (approve = resolveAsk)) });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_target", text: "x" });
        expect(ok).toBe(false);

        approve();
        await new Promise((r) => setTimeout(r, 40));

        expect(fake.prompts).toHaveLength(0);
      });

      it("a late REJECTION after the timeout surfaces nothing", async () => {
        writeGlobalSettings({ handoff: { askTimeoutMs: 50 } });
        let rejectAsk!: (reason: unknown) => void;
        const fake = await setup({ assert: () => new Promise<void>((_resolve, reject) => (rejectAsk = reject)) });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_target", text: "x" });
        expect(ok).toBe(false);

        rejectAsk(new Error("late human reject"));
        await new Promise((r) => setTimeout(r, 40));

        expect(fake.prompts).toHaveLength(0);
      });

      it("the default ask bound is 300000 ms; a project policies value cannot raise a lowered global bound", async () => {
        expect(loadSettings(root).handoff.askTimeoutMs).toBe(300000);

        // A4: a project `policies` value only tightens (a project `permissions`
        // value MAY raise it now, assumption 5; a global policies floor stops that).
        writeGlobalSettings({ handoff: { askTimeoutMs: 50 } });
        writeProjectSettings({ policies: { handoff: { askTimeoutMs: 600000 } } });
        resetSettingsCache();
        const fake = await setup({ assert: HANG });

        const { body } = await call(fake, "session_notify", { sessionId: "ses_target", text: "x" });

        expect(body.error).toContain("handoff.askTimeoutMs (50 ms)");
      });
    });

    describe("client --auto simulation (assert resolves at once: ask -> allow)", () => {
      it("a SENDER ask (same project) proceeds after exactly one prompt", async () => {
        writeGlobalSettings({ handoff: { send: { sameProject: "ask" } } });
        const fake = await setup({ assert: async () => {} });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_target", text: "status?" });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.prompts).toHaveLength(1);
      });

      it("a SENDER ask (other project, receiver allowList allow) proceeds after exactly one prompt", async () => {
        // A4: sender cell ask is explicit (the default send.otherProjects is deny now).
        enableCrossProject("session_notify", { handoff: { send: { otherProjects: "ask" }, receive: { allowList: ["prj_current"] } } });
        const fake = await setup({ assert: async () => {} });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.prompts).toHaveLength(1);
      });

      it("a RECEIVER deny (default receive.otherProjects) still throws and assert is NEVER called", async () => {
        enableCrossProject("session_notify");
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });

      it("an explicit receive.otherProjects deny with the sender absent from the allowList: assert never called", async () => {
        enableCrossProject("session_notify", {
          handoff: { receive: { otherProjects: "deny", allowList: ["prj_somebody_else"] } },
        });
        const fake = await setup({ assert: async () => {} });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(ok).toBe(false);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });

      // A4: was "a project receive.otherProjects pin beats a global allowList
      // hit" (it passed only because the old default sender cell asked). The
      // pin is gone: the project `policies` floor always wins. send is allow
      // here so the receiver floor alone decides.
      it("a project policies receive.otherProjects deny floor beats a global allowList hit: assert never called", async () => {
        enableCrossProject("session_notify", { handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["prj_current"] } } });
        writeProjectSettings({ policies: { handoff: { receive: { otherProjects: "deny" } } } });
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });

      it("a receiver deny in the same project (receive.sameProject deny): assert never called", async () => {
        writeGlobalSettings({ handoff: { receive: { sameProject: "deny" } } });
        const fake = await setup({ assert: async () => {} });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_target", text: "x" });

        expect(ok).toBe(false);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });

      it("a sender deny (send.sameProject deny): assert never called", async () => {
        writeGlobalSettings({ handoff: { send: { sameProject: "deny" } } });
        const fake = await setup({ assert: async () => {} });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_target", text: "x" });

        expect(ok).toBe(false);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });
    });

    // A4 (Epic A): the permissions / policies model at the tool level for
    // session_notify. `assert: async () => {}` simulates a client `--auto`
    // (every prompt is approved at once), so the only thing that can stop a
    // call is a deny decided BEFORE the prompt.
    describe("permissions / policies model at the tool level (A4)", () => {
      const NOTIFY_OPEN = {
        send: { sameProject: "allow", otherProjects: "allow" },
        receive: { sameProject: "allow", otherProjects: "allow" },
      };

      function writeAdminRaw(content: string): void {
        const dir = join(root, "admin");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "opencode.jsonc"), content, "utf8");
        setAdminConfigDirForTests(dir);
      }

      it("blockList --auto simulation: a sender in the receiver's blockList is refused (other AND same project), assert is NEVER called, nothing is sent", async () => {
        enableCrossProject("session_notify", {
          permissions: { handoff: { ...NOTIFY_OPEN, receive: { ...NOTIFY_OPEN.receive, allowList: ["prj_current"] } } },
          policies: { handoff: { receive: { blockList: ["prj_current"] } } },
        });
        const fake = await setup({ assert: async () => {} });

        const other = await call(fake, "session_notify", { sessionId: "ses_other", text: SECRET_TEXT });
        const same = await call(fake, "session_notify", { sessionId: "ses_target", text: SECRET_TEXT });

        for (const result of [other, same]) {
          expect(result.ok).toBe(false);
          expect(result.body.error).toContain("the handoff policy denies it");
          expect(result.body.error).not.toContain(SECRET_TEXT);
        }
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
        const lines = await auditLines();
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          // The store reader keeps the documented line fields (the list-hit flags are not part of what it returns).
          expect(line).toMatchObject({ effect: "deny", receiverEffect: "deny" });
        }
      });

      it("an admin blockList entry is refused the same way even when a project file allowList-lists the sender", async () => {
        const adminDir = join(root, "admin");
        mkdirSync(adminDir, { recursive: true });
        writeFileSync(
          join(adminDir, "opencode.jsonc"),
          opencodeConfig({ policies: { handoff: { receive: { blockList: ["prj_current"] } } } }),
          "utf8"
        );
        setAdminConfigDirForTests(adminDir);
        enableCrossProject("session_notify", { permissions: { handoff: NOTIFY_OPEN } });
        writeProjectSettings({ permissions: { handoff: { receive: { allowList: ["prj_current"] } } } });
        const fake = await setup({ assert: async () => {} });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(ok).toBe(false);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });

      it("default send.otherProjects deny: a notify to another project is refused with no prompt (sender cell deny)", async () => {
        // Only the reach and the receiver are open; the sender cell is the new default.
        enableCrossProject("session_notify", { permissions: { handoff: { receive: { otherProjects: "allow" } } } });
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(ok).toBe(false);
        expect(body.error).toContain("sender cell deny");
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });

      it("a global policies deny floor beats a project allowList containing the sender: refused, assert never called", async () => {
        enableCrossProject("session_notify", {
          permissions: { handoff: { send: { otherProjects: "allow" } } },
          policies: { handoff: { receive: { otherProjects: "deny" } } },
        });
        writeProjectSettings({ permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["prj_current"] } } } });
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(ok).toBe(false);
        expect(body.error).toContain("the handoff policy denies it");
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
        expect((await auditLines())[0]).toMatchObject({ effect: "deny", senderEffect: "allow", receiverEffect: "deny" });
      });

      it("a global policies ask floor + a project allowList hit goes through the PROMPT path (one assert), never a silent allow", async () => {
        enableCrossProject("session_notify", {
          permissions: { handoff: { send: { otherProjects: "allow" }, askTimeoutMs: 50 } },
          policies: { handoff: { receive: { otherProjects: "ask" } } },
        });
        writeProjectSettings({ permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["prj_current"] } } } });
        // Unanswered prompt: the call must NOT be allowed on its own (never auto-allowed).
        const hung = await setup({ assert: HANG });

        const timedOut = await call(hung, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(timedOut.ok).toBe(false);
        expect(hung.asserts).toHaveLength(1);
        expect(hung.prompts).toHaveLength(0);

        const approving = await setup({ assert: async () => {} });
        const approved = await call(approving, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(approved.ok).toBe(true);
        expect(approving.asserts).toHaveLength(1);
        expect(approving.prompts).toHaveLength(1);
      });

      it("a project allowList hit with no policy: not denied, only the mandatory notify prompt (one assert), then sent", async () => {
        enableCrossProject("session_notify", { permissions: { handoff: { send: { otherProjects: "allow" } } } });
        writeProjectSettings({ permissions: { handoff: { receive: { allowList: ["prj_current"] } } } });
        const fake = await setup({ assert: async () => {} });

        const { ok } = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        expect(ok).toBe(true);
        expect(fake.asserts).toHaveLength(1);
        expect(fake.asserts[0]).toMatchObject({ action: "session_notify" });
        expect(fake.prompts).toHaveLength(1);
        expect((await auditLines()).every((line) => line.effect !== "deny")).toBe(true);
      });

      it("the refusal text uses the new model wording (permissions, policies, blockList) and never contains the notify text", async () => {
        enableCrossProject("session_notify", { permissions: { handoff: { send: { otherProjects: "allow" } } } });
        const fake = await setup({ assert: async () => {} });

        const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_other", text: SECRET_TEXT });

        expect(ok).toBe(false);
        expect(body.error).toContain('Grants come from "permissions" (handoff.send / handoff.receive, receive.allowList)');
        expect(body.error).toContain('bounded by "policies" from any tier');
        expect(body.error).toContain("a receive.blockList entry always denies");
        expect(body.error).not.toContain(SECRET_TEXT);
        expect(body.error).not.toContain("Full prompt that was NOT sent");
        await auditLines(); // flush the queued audit line before reading the file
        expect(auditFileText()).not.toContain(SECRET_TEXT);
        expect(pluginLog()).not.toContain(SECRET_TEXT);
      });

      it("a broken ADMIN file fails closed at the tool level: even fully open global cells cannot send", async () => {
        writeAdminRaw(`{ "plugins": [{ "package": "opencode-session-manager", "options": { "policies": ]]] }] }`);
        enableCrossProject("session_notify", { permissions: { handoff: NOTIFY_OPEN } });
        const fake = await setup({ assert: async () => {} });

        const other = await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });
        const same = await call(fake, "session_notify", { sessionId: "ses_target", text: "x" });

        expect(other.ok).toBe(false);
        expect(same.ok).toBe(false);
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
      });
    });

    describe("audit line (ADR-0008 store) respects logLevel", () => {
      async function runAllowed(): Promise<string> {
        const fake = await setup();
        const { ok } = await call(fake, "session_notify", { sessionId: "ses_target", text: SECRET_TEXT });
        expect(ok).toBe(true);
        return fake.prompts[0].text as string;
      }

      it("debug (GLOBAL file): the line includes the full text, digest consistent", async () => {
        writeGlobalSettings({ logLevel: "debug" });
        const sent = await runAllowed();

        const lines = await auditLines();

        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(line.kind).toBe("notify");
          expect(line.sessionID).toBe("ses_caller");
          expect(typeof line.ts).toBe("number");
          expect(line.prompt).toBe(sent);
          expect(line.promptDigest).toBe(sha256(sent));
          expect(line.targetSessionID).toBe("ses_target");
          expect(line.senderProjectID).toBe("prj_current");
          expect(line.receiverProjectID).toBe("prj_current");
        }
      });

      it.each(["info", "warn", "error"] as const)("%s (GLOBAL file): digest + ts + ids, NO prompt", async (level) => {
        writeGlobalSettings({ logLevel: level });
        const sent = await runAllowed();

        const lines = await auditLines();

        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(line.kind).toBe("notify");
          expect(line.sessionID).toBe("ses_caller");
          expect(typeof line.ts).toBe("number");
          expect(line.promptDigest).toBe(sha256(sent));
          expect(line.targetSessionID).toBe("ses_target");
          expect("prompt" in line).toBe(false);
        }
        expect(auditFileText()).not.toContain(SECRET_TEXT);
      });

      it("a PROJECT logLevel debug with a GLOBAL info is ignored: no prompt in the store", async () => {
        writeGlobalSettings({ logLevel: "info" });
        writeProjectSettings({ logLevel: "debug" });
        await runAllowed();

        await auditLines();

        expect(auditFileText()).not.toContain(SECRET_TEXT);
      });

      it("the deny line is labelled notify / deny, with a digest and no prompt at info", async () => {
        enableCrossProject("session_notify");
        const fake = await setup({ assert: async () => {} });
        await call(fake, "session_notify", { sessionId: "ses_other", text: SECRET_TEXT });

        const deny = (await auditLines()).find((line) => line.effect === "deny");

        expect(deny).toBeDefined();
        expect(deny?.kind).toBe("notify");
        expect(deny?.targetSessionID).toBe("ses_other");
        expect(deny?.receiverProjectID).toBe("prj_other");
        expect(deny?.promptDigest).toBe(sha256(`[from session ses_caller] ${SECRET_TEXT}`));
        expect("prompt" in (deny ?? {})).toBe(false);
      });

      it("the deny line includes the text at debug", async () => {
        enableCrossProject("session_notify", { logLevel: "debug" });
        const fake = await setup({ assert: async () => {} });
        await call(fake, "session_notify", { sessionId: "ses_other", text: SECRET_TEXT });

        const deny = (await auditLines()).find((line) => line.effect === "deny");

        expect(deny?.prompt).toBe(`[from session ses_caller] ${SECRET_TEXT}`);
      });

      it("the timeout outcome is recorded (outcome + reason, no prompt)", async () => {
        writeGlobalSettings({ handoff: { askTimeoutMs: 50 } });
        const fake = await setup({ assert: HANG });
        await call(fake, "session_notify", { sessionId: "ses_target", text: SECRET_TEXT });

        const line = (await auditLines()).find((entry) => entry.outcome === "timeout");

        expect(line).toBeDefined();
        expect(line?.reason).toContain("askTimeoutMs");
        expect(line?.promptDigest).toBe(sha256(`[from session ses_caller] ${SECRET_TEXT}`));
        expect("prompt" in (line ?? {})).toBe(false);
      });
    });

    // Epic L / L3: both policy cells in every notify audit line, and the
    // non-git target rule (handoff.nonGitTargets) before the mandatory assert.
    describe("audit effects and non-git targets (Epic L)", () => {
      const tempDirs: string[] = [];
      const NOTIFY_CROSS = { crossProject: { enabled: true, tools: { session_notify: true } } };

      afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      /** A plain directory OUTSIDE the git repository `root` (root itself is a repo here). */
      function makeNonGitDirectory(): string {
        const dir = mkdtempSync(join(tmpdir(), "sm-v2-notify-nongit-"));
        tempDirs.push(dir);
        return dir;
      }

      function setupWithNonGit(directory: string, extra: Partial<FakeOptions> = {}) {
        return setup({
          sessions: [
            ...sessions(),
            makeSession({ id: "ses_nongit", directory, projectID: "prj_nongit", title: "Non-git session" }),
          ],
          ...extra,
        });
      }

      /** Open send/receive cells, so only `handoff.nonGitTargets` is left to decide. */
      function nonGitGlobal(nonGitTargets?: string): void {
        writeGlobalSettings({
          ...NOTIFY_CROSS,
          handoff: {
            send: { otherProjects: "allow" },
            receive: { otherProjects: "allow" },
            ...(nonGitTargets !== undefined ? { nonGitTargets } : {}),
          },
        });
      }

      function writeTargetSettings(directory: string, settings: Record<string, unknown>): void {
        mkdirSync(join(directory, ".opencode"), { recursive: true });
        writeFileSync(join(directory, ".opencode", "opencode.jsonc"), opencodeConfig(settings), "utf8");
      }

      it("every audit line of an allowed same-project notify carries senderEffect and receiverEffect", async () => {
        const fake = await setup();
        const { ok } = await call(fake, "session_notify", { sessionId: "ses_target", text: "status?" });
        expect(ok).toBe(true);

        const lines = await auditLines();

        // The policy line and the approved-outcome line.
        expect(lines.length).toBeGreaterThanOrEqual(2);
        for (const line of lines) {
          expect(line.senderEffect).toBe("allow");
          expect(line.receiverEffect).toBe("allow");
        }
      });

      it("a sender ask is recorded as senderEffect ask (receiver allow)", async () => {
        writeGlobalSettings({ handoff: { send: { sameProject: "ask" } } });
        const fake = await setup();
        await call(fake, "session_notify", { sessionId: "ses_target", text: "status?" });

        const lines = await auditLines();

        expect(lines.length).toBeGreaterThanOrEqual(2);
        for (const line of lines) {
          expect(line).toMatchObject({ effect: "ask", senderEffect: "ask", receiverEffect: "allow" });
        }
      });

      // A4: the default send.otherProjects is deny now (BREAKING, was ask).
      it("a receiver-side deny line carries both effects (default send deny, receive deny)", async () => {
        enableCrossProject("session_notify");
        const fake = await setup({ assert: async () => {} });
        await call(fake, "session_notify", { sessionId: "ses_other", text: "x" });

        const lines = await auditLines();

        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ effect: "deny", senderEffect: "deny", receiverEffect: "deny" });
      });

      describe("a non-git target session", () => {
        it("default nonGitTargets deny: refused BEFORE the mandatory assert, nothing is sent; the line has both effects", async () => {
          nonGitGlobal();
          const fake = await setupWithNonGit(makeNonGitDirectory(), { assert: async () => {} });

          const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_nongit", text: SECRET_TEXT });

          expect(ok).toBe(false);
          expect(body.error).toContain("handoff.nonGitTargets");
          expect(body.error).toContain("directory without a git repository");
          expect(body.error).not.toContain(SECRET_TEXT);
          expect(fake.asserts).toHaveLength(0);
          expect(fake.prompts).toHaveLength(0);

          const lines = await auditLines();
          expect(lines).toHaveLength(1);
          expect(lines[0]).toMatchObject({
            kind: "notify",
            effect: "deny",
            senderEffect: "allow",
            receiverEffect: "deny",
            targetSessionID: "ses_nongit",
            receiverProjectID: "prj_nongit",
          });
          expect(lines[0]).not.toHaveProperty("outcome");
          expect(lines[0]).not.toHaveProperty("prompt");
          expect(auditFileText()).not.toContain(SECRET_TEXT);
        });

        it("explicit nonGitTargets deny behaves the same", async () => {
          nonGitGlobal("deny");
          const fake = await setupWithNonGit(makeNonGitDirectory(), { assert: async () => {} });

          const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_nongit", text: "x" });

          expect(ok).toBe(false);
          expect(body.error).toContain("handoff.nonGitTargets");
          expect(fake.asserts).toHaveLength(0);
        });

        it("global ask: the existing assert runs exactly once, then the prompt is sent", async () => {
          nonGitGlobal("ask");
          const fake = await setupWithNonGit(makeNonGitDirectory());

          const { ok } = await call(fake, "session_notify", { sessionId: "ses_nongit", text: "hello" });

          expect(ok).toBe(true);
          expect(fake.asserts).toHaveLength(1);
          expect(fake.asserts[0]).toMatchObject({ action: "session_notify", resources: ["ses_nongit"] });
          expect(fake.prompts).toHaveLength(1);
          const lines = await auditLines();
          expect(lines.length).toBeGreaterThanOrEqual(2);
          for (const line of lines) {
            expect(line).toMatchObject({ effect: "ask", senderEffect: "allow", receiverEffect: "ask" });
          }
          expect(lines.some((line) => line.outcome === "approved")).toBe(true);
        });

        it("global ask: a rejected prompt sends nothing", async () => {
          nonGitGlobal("ask");
          const rejection = new Error("rejected by the human");
          const fake = await setupWithNonGit(makeNonGitDirectory(), {
            assert: () => {
              throw rejection;
            },
          });

          await expect(call(fake, "session_notify", { sessionId: "ses_nongit", text: "hello" })).rejects.toBe(rejection);

          expect(fake.asserts).toHaveLength(1);
          expect(fake.prompts).toHaveLength(0);
        });

        it("global allow: the notify assert is still mandatory (one prompt), the line says allow", async () => {
          nonGitGlobal("allow");
          const fake = await setupWithNonGit(makeNonGitDirectory());

          const { ok } = await call(fake, "session_notify", { sessionId: "ses_nongit", text: "hello" });

          expect(ok).toBe(true);
          expect(fake.asserts).toHaveLength(1);
          expect(fake.prompts).toHaveLength(1);
          const lines = await auditLines();
          expect(lines.length).toBeGreaterThanOrEqual(2);
          for (const line of lines) {
            expect(line).toMatchObject({ effect: "allow", senderEffect: "allow", receiverEffect: "allow" });
          }
        });

        it("a looser project value on the target is ignored (global ask stays ask)", async () => {
          nonGitGlobal("ask");
          const directory = makeNonGitDirectory();
          writeTargetSettings(directory, { handoff: { nonGitTargets: "allow" } });
          const fake = await setupWithNonGit(directory);

          const { ok } = await call(fake, "session_notify", { sessionId: "ses_nongit", text: "hello" });

          expect(ok).toBe(true);
          const lines = await auditLines();
          expect(lines.length).toBeGreaterThan(0);
          expect(lines.every((line) => line.effect === "ask" && line.receiverEffect === "ask")).toBe(true);
        });

        it("a looser project value over the default deny is ignored: still refused before the assert", async () => {
          nonGitGlobal();
          const directory = makeNonGitDirectory();
          writeTargetSettings(directory, { handoff: { nonGitTargets: "allow" } });
          const fake = await setupWithNonGit(directory);

          const { ok, body } = await call(fake, "session_notify", { sessionId: "ses_nongit", text: "hello" });

          expect(ok).toBe(false);
          expect(body.error).toContain("handoff.nonGitTargets");
          expect(fake.asserts).toHaveLength(0);
          expect(fake.prompts).toHaveLength(0);
        });

        it("a stricter project value applies: global allow + project deny is refused before the assert", async () => {
          nonGitGlobal("allow");
          const directory = makeNonGitDirectory();
          writeTargetSettings(directory, { handoff: { nonGitTargets: "deny" } });
          const fake = await setupWithNonGit(directory);

          const { ok } = await call(fake, "session_notify", { sessionId: "ses_nongit", text: "hello" });

          expect(ok).toBe(false);
          expect(fake.asserts).toHaveLength(0);
          expect(fake.prompts).toHaveLength(0);
        });

        it("a config change takes effect in-process: ask -> deny on the next notify", async () => {
          nonGitGlobal("ask");
          const fake = await setupWithNonGit(makeNonGitDirectory());
          expect((await call(fake, "session_notify", { sessionId: "ses_nongit", text: "one" })).ok).toBe(true);
          expect(fake.asserts).toHaveLength(1);

          nonGitGlobal("deny");

          const second = await call(fake, "session_notify", { sessionId: "ses_nongit", text: "two" });
          expect(second.ok).toBe(false);
          expect(second.body.error).toContain("handoff.nonGitTargets");
          expect(fake.asserts).toHaveLength(1);
          expect(fake.prompts).toHaveLength(1);
        });

        it("does not apply to a target in a git repository (nonGitTargets deny, open cells: only the notify assert)", async () => {
          nonGitGlobal("deny");
          const fake = await setup();

          const { ok } = await call(fake, "session_notify", { sessionId: "ses_other", text: "hello" });

          expect(ok).toBe(true);
          expect(fake.asserts).toHaveLength(1);
        });
      });
    });

    describe("no logged entry above debug leaks the text on the deny paths", () => {
      it("warn level: receiver deny and timeout leave the text out of the plugin log", async () => {
        enableCrossProject("session_notify", { logLevel: "warn", handoff: { askTimeoutMs: 50 } });
        const denied = await setup({ assert: async () => {} });
        expect((await call(denied, "session_notify", { sessionId: "ses_other", text: SECRET_TEXT })).ok).toBe(false);

        const timedOut = await setup({ assert: HANG });
        const timeoutResult = await call(timedOut, "session_notify", { sessionId: "ses_target", text: SECRET_TEXT });
        expect(timeoutResult.ok).toBe(false);
        // The tool RESULT carries the full text (by design); the LOG must not.
        expect(timeoutResult.body.error).toContain(SECRET_TEXT);

        const log = pluginLog();
        expect(log).toContain("permission prompt not answered");
        expect(log).not.toContain(SECRET_TEXT);
      });

      it("debug level: the plugin log still never holds the text (arguments are redacted)", async () => {
        enableCrossProject("session_notify", { logLevel: "debug" });
        const fake = await setup({ assert: async () => {} });
        await call(fake, "session_notify", { sessionId: "ses_other", text: SECRET_TEXT });

        // Non-vacuous: the log must exist and hold this run's lines before "no text in it" means anything.
        expect(pluginLog()).toContain("plugin initialised");
        expect(pluginLog()).not.toContain(SECRET_TEXT);
      });
    });
  });

  describe("unreadable calling session (fail closed)", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["session_notify", { sessionId: "ses_target", text: "x" }],
      ["session_rename", { sessionId: "ses_target", title: "x" }],
      ["session_rename", { title: "x" }],
      ["session_list", {}],
      ["session_search", { query: "x" }],
    ];

    for (const [name, input] of cases) {
      it(`${name} ${JSON.stringify(input)} refuses and mutates nothing`, async () => {
        const fake = await setup({ unreadable: ["ses_caller"] });
        const { ok, body } = await call(fake, name, input);

        expect(ok).toBe(false);
        expect(body.error).toContain("could not read the calling session");
        expect(fake.asserts).toHaveLength(0);
        expect(fake.prompts).toHaveLength(0);
        expect(fake.updates).toHaveLength(0);
        expect(fake.listCalls).toHaveLength(0);
      });
    }
  });

  describe("session_list / session_search", () => {
    it("lists the current project, newest first", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_list", { limit: 10 });

      expect(ok).toBe(true);
      expect(fake.listCalls[0]).toMatchObject({ project: "prj_current", limit: 10, order: "desc" });
      expect(body.sessions.map((s: { id: string }) => s.id)).not.toContain("ses_other");
      expect(body.sessions[0]).toMatchObject({ projectId: "prj_current", archived: false });
      expect(body.nextCursor).toBeNull();
    });

    it("filters by parent", async () => {
      const fake = await setup();
      const { body } = await call(fake, "session_list", { parentId: "ses_target" });

      expect(body.sessions.map((s: { id: string }) => s.id)).toEqual(["ses_child"]);
    });

    it("searches titles", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_search", { query: "old" });

      expect(ok).toBe(true);
      expect(body.searched).toBe("title");
      expect(body.sessions.map((s: { id: string }) => s.id)).toEqual(["ses_target"]);
    });

    it("needs cross-project access for another projectId", async () => {
      const fake = await setup();
      const denied = await call(fake, "session_list", { projectId: "prj_other" });
      expect(denied.ok).toBe(false);
      expect(denied.body.error).toContain("crossProject.tools.session_list");

      enableCrossProject("session_search");
      resetSettingsCache();
      const allowed = await call(fake, "session_search", { query: "other", projectId: "prj_other" });
      expect(allowed.body.sessions.map((s: { id: string }) => s.id)).toEqual(["ses_other"]);
    });

    it("does not add filteredOut when nothing was dropped", async () => {
      const fake = await setup();
      const list = await call(fake, "session_list", {});
      const search = await call(fake, "session_search", { query: "o" });

      expect(list.body).not.toHaveProperty("filteredOut");
      expect(search.body).not.toHaveProperty("filteredOut");
    });

    it("drops foreign-project sessions when a cursor overrides the project filter", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_list", { cursor: "cur_from_unfiltered_query" });

      expect(ok).toBe(true);
      // The fake host returned every project (cursor wins over `project`)...
      expect(fake.listCalls[0]).toMatchObject({ project: "prj_current", cursor: "cur_from_unfiltered_query" });
      // ...and the plugin kept only the resolved project.
      const ids = body.sessions.map((s: { id: string }) => s.id);
      expect(ids).not.toContain("ses_other");
      expect(ids).toContain("ses_target");
      expect(body.filteredOut).toBe(1);
      expect(body.count).toBe(ids.length);
    });

    it("drops foreign-project sessions when the host ignores the project filter", async () => {
      const fake = await setup({ listIgnoresProject: true });

      const list = await call(fake, "session_list", {});
      expect(list.body.sessions.map((s: { id: string }) => s.id)).not.toContain("ses_other");
      expect(list.body.filteredOut).toBe(1);

      const search = await call(fake, "session_search", { query: "project" });
      expect(search.body.sessions).toEqual([]);
      expect(search.body.filteredOut).toBe(1);
    });

    it("drops another project's child sessions listed through parentId", async () => {
      const fake = await setupPlugin({
        directory: root,
        sessions: [...sessions(), makeSession({ id: "ses_foreign_child", projectID: "prj_other", parentID: "ses_other" })],
        withList: true,
        listIgnoresProject: true,
      });
      const { body } = await call(fake, "session_list", { parentId: "ses_other" });

      expect(body.sessions).toEqual([]);
      expect(body.filteredOut).toBe(1);
    });

    it("keeps only the requested project on an allowed cross-project list", async () => {
      enableCrossProject("session_list");
      const fake = await setup({ listIgnoresProject: true });
      const { body } = await call(fake, "session_list", { projectId: "prj_other" });

      expect(body.sessions.map((s: { id: string }) => s.id)).toEqual(["ses_other"]);
      // The host drops the archived fixture (archived:false); the other five are foreign to prj_other.
      expect(body.filteredOut).toBe(5);
      expect(body).not.toHaveProperty("archivedFilteredOut");
    });

    it("reports the gap without ctx.session.list (OpenCode 2.0.32)", async () => {
      const fake = await setup({ withList: false });

      for (const [name, input] of [
        ["session_list", {}],
        ["session_search", { query: "x" }],
      ] as const) {
        const { ok, body } = await call(fake, name, input);
        expect(ok).toBe(false);
        expect(body.error).toContain("ctx.session.list is not available");
        expect(body.sessions).toEqual([]);
      }
    });

    it("validates arguments", async () => {
      const fake = await setup();

      expect((await call(fake, "session_list", { limit: 0 })).body.error).toContain('"limit"');
      expect((await call(fake, "session_list", { order: "up" })).body.error).toContain('"order"');
      expect((await call(fake, "session_search", {})).body.error).toContain('"query"');
    });

    describe("archived filter", () => {
      const ids = (body: { sessions: Array<{ id: string }> }) => body.sessions.map((s) => s.id);

      it("session_list hides archived sessions by default and asks the host for archived:false", async () => {
        const fake = await setup();
        const { ok, body } = await call(fake, "session_list", {});

        expect(ok).toBe(true);
        expect(fake.listCalls[0]).toMatchObject({ archived: false });
        expect(ids(body)).not.toContain("ses_archived");
        expect(ids(body)).toContain("ses_target");
        expect(body).not.toHaveProperty("archivedFilteredOut");
        expect(body).not.toHaveProperty("filteredOut");
      });

      it("session_list archived:only lists only archived sessions (host archived:true)", async () => {
        const fake = await setup();
        const { ok, body } = await call(fake, "session_list", { archived: "only" });

        expect(ok).toBe(true);
        expect(fake.listCalls[0]).toMatchObject({ archived: true });
        expect(ids(body)).toEqual(["ses_archived"]);
        expect(body.sessions[0]).toMatchObject({ archived: true });
      });

      it("session_list archived:include lists both and omits the host filter", async () => {
        const fake = await setup();
        const { ok, body } = await call(fake, "session_list", { archived: "include" });

        expect(ok).toBe(true);
        expect(fake.listCalls[0]).not.toHaveProperty("archived");
        expect(ids(body)).toContain("ses_archived");
        expect(ids(body)).toContain("ses_target");
        expect(body).not.toHaveProperty("archivedFilteredOut");
      });

      it("session_list archived:exclude behaves like the default", async () => {
        const fake = await setup();
        const { body } = await call(fake, "session_list", { archived: "exclude" });

        expect(fake.listCalls[0]).toMatchObject({ archived: false });
        expect(ids(body)).not.toContain("ses_archived");
      });

      it("session_search hides archived by default, shows them with only/include", async () => {
        const fake = await setup();

        const def = await call(fake, "session_search", { query: "work" });
        expect(fake.listCalls[0]).toMatchObject({ archived: false });
        expect(ids(def.body)).toEqual(["ses_target"]);
        expect(def.body).not.toHaveProperty("archivedFilteredOut");

        const only = await call(fake, "session_search", { query: "work", archived: "only" });
        expect(fake.listCalls[1]).toMatchObject({ archived: true });
        expect(ids(only.body)).toEqual(["ses_archived"]);

        const include = await call(fake, "session_search", { query: "work", archived: "include" });
        expect(fake.listCalls[2]).not.toHaveProperty("archived");
        expect(ids(include.body)).toEqual(["ses_archived", "ses_target"]);
      });

      it("rejects an invalid archived value on both tools, naming the choices", async () => {
        const fake = await setup();

        for (const [name, input] of [
          ["session_list", { archived: "all" }],
          ["session_search", { query: "work", archived: "all" }],
        ] as const) {
          const { ok, body } = await call(fake, name, input);
          expect(ok).toBe(false);
          expect(body.error).toBe('Invalid "archived": expected "exclude", "only" or "include"');
          expect(body.error).toContain("exclude");
          expect(body.error).toContain("only");
          expect(body.error).toContain("include");
        }
        expect(fake.listCalls).toHaveLength(0);
      });

      it("post-filters on the client when the host ignores archived (counts archivedFilteredOut)", async () => {
        const fake = await setup({ listIgnoresArchived: true });

        const list = await call(fake, "session_list", {});
        expect(fake.listCalls[0]).toMatchObject({ archived: false });
        expect(ids(list.body)).not.toContain("ses_archived");
        expect(list.body.archivedFilteredOut).toBe(1);
        expect(list.body).not.toHaveProperty("filteredOut");

        const search = await call(fake, "session_search", { query: "work" });
        expect(ids(search.body)).toEqual(["ses_target"]);
        expect(search.body.archivedFilteredOut).toBe(1);

        const only = await call(fake, "session_list", { archived: "only" });
        expect(ids(only.body)).toEqual(["ses_archived"]);
        // root, caller, target, child, grandchild.
        expect(only.body.archivedFilteredOut).toBe(5);

        const include = await call(fake, "session_list", { archived: "include" });
        expect(ids(include.body)).toContain("ses_archived");
        expect(include.body).not.toHaveProperty("archivedFilteredOut");
      });

      it("keeps filteredOut (foreign project) separate from archivedFilteredOut", async () => {
        const fake = await setup({ listIgnoresProject: true, listIgnoresArchived: true });
        const { body } = await call(fake, "session_list", {});

        expect(body.filteredOut).toBe(1);
        expect(body.archivedFilteredOut).toBe(1);
        expect(body.count).toBe(5);
        expect(ids(body)).not.toContain("ses_other");
        expect(ids(body)).not.toContain("ses_archived");
      });

      it("a non-number time.archived counts as archived for list, delete and archive alike", async () => {
        const all = sessions();
        for (const session of all) {
          if (session.id === "ses_archived") session.time.archived = "2026-01-01" as unknown as number;
        }
        // The fake host filters by typeof number, so it ignores the value; the client post-filter (isArchived) decides.
        const fake = await setupPlugin({ directory: root, sessions: all, withList: true, listIgnoresArchived: true });

        const only = await call(fake, "session_list", { archived: "only" });
        expect(ids(only.body)).toEqual(["ses_archived"]);
        const def = await call(fake, "session_list", {});
        expect(ids(def.body)).not.toContain("ses_archived");

        const del = await call(fake, "session_delete", { sessionId: "ses_archived", force: true });
        expect(del.ok).toBe(false);
        expect(del.body.error).toContain("session_unarchive");
        expect(fake.removed).toHaveLength(0);

        const archive = await call(fake, "session_archive", { sessionId: "ses_archived" });
        expect(archive.ok).toBe(true);
        expect(archive.body.message).toBe("Session is already archived");
        expect(fake.updates).toHaveLength(0);
      });

      describe("cursor consistency over several pages", () => {
        const stamp = (id: string, updated: number, archived = false) =>
          makeSession({
            id,
            directory: root,
            time: archived ? { created: 1, updated, archived: 2_000_000 } : { created: 1, updated },
          });

        function paged(extra: Partial<FakeOptions> = {}) {
          return setupPlugin({
            directory: root,
            withList: true,
            sessions: [
              stamp("ses_caller", 100),
              stamp("ses_a1", 200),
              stamp("ses_a2", 300),
              stamp("ses_a3", 400),
              stamp("ses_x1", 250, true),
              stamp("ses_x2", 350, true),
              stamp("ses_x3", 450, true),
            ],
            ...extra,
          });
        }

        /** Follow nextCursor until null; returns every page body. */
        async function walk(fake: Awaited<ReturnType<typeof paged>>, input: Record<string, unknown>) {
          const pages: any[] = [];
          let cursor: string | undefined;
          do {
            const { ok, body } = await call(fake, "session_list", { limit: 2, ...input, ...(cursor ? { cursor } : {}) });
            expect(ok).toBe(true);
            pages.push(body);
            cursor = body.nextCursor ?? undefined;
            expect(pages.length).toBeLessThan(10);
          } while (cursor);
          return pages;
        }

        const allIds = (pages: any[]) => pages.flatMap((page) => ids(page));

        it("default: archived forwarded on page 1 only, no archived row leaks (host filters)", async () => {
          const fake = await paged();
          const pages = await walk(fake, {});

          expect(pages).toHaveLength(2);
          expect(allIds(pages)).toEqual(["ses_a3", "ses_a2", "ses_a1", "ses_caller"]);
          expect(fake.listCalls).toHaveLength(2);
          expect(fake.listCalls[0]).toMatchObject({ archived: false });
          expect(fake.listCalls[0]).not.toHaveProperty("cursor");
          expect(fake.listCalls[1]).toMatchObject({ cursor: pages[0].nextCursor });
          expect(fake.listCalls[1]).not.toHaveProperty("archived");
          for (const page of pages) expect(page).not.toHaveProperty("archivedFilteredOut");
        });

        it("default: every page is post-filtered when the host ignores archived", async () => {
          const fake = await paged({ listIgnoresArchived: true });
          const pages = await walk(fake, {});

          expect(allIds(pages)).toEqual(["ses_a3", "ses_a2", "ses_a1", "ses_caller"]);
          expect(allIds(pages).some((id) => id.startsWith("ses_x"))).toBe(false);
          expect(fake.listCalls[0]).toMatchObject({ archived: false });
          for (const listCall of fake.listCalls.slice(1)) {
            expect(listCall).toHaveProperty("cursor");
            expect(listCall).not.toHaveProperty("archived");
          }
          // Pages 1-3 each carried one archived row; page 4 only the caller.
          expect(pages.map((page) => page.archivedFilteredOut)).toEqual([1, 1, 1, undefined]);
        });

        it("only: archived rows across pages, post-filtered, short and empty pages keep a cursor", async () => {
          const host = await paged();
          expect(allIds(await walk(host, { archived: "only" }))).toEqual(["ses_x3", "ses_x2", "ses_x1"]);
          expect(host.listCalls[0]).toMatchObject({ archived: true });
          expect(host.listCalls[1]).not.toHaveProperty("archived");

          const fake = await paged({ listIgnoresArchived: true });
          const first = await call(fake, "session_list", { limit: 1, archived: "only" });
          expect(ids(first.body)).toEqual(["ses_x3"]);
          const second = await call(fake, "session_list", { limit: 1, archived: "only", cursor: first.body.nextCursor });
          // Host page held ses_a3: filtered to an empty page that still has a next cursor.
          expect(second.body.count).toBe(0);
          expect(second.body.archivedFilteredOut).toBe(1);
          expect(second.body.nextCursor).not.toBeNull();
          expect(allIds(await walk(fake, { archived: "only" }))).toEqual(["ses_x3", "ses_x2", "ses_x1"]);
        });

        it("include: nothing filtered on any page and no archived forwarded", async () => {
          const fake = await paged();
          const pages = await walk(fake, { archived: "include" });

          expect(allIds(pages)).toHaveLength(7);
          for (const listCall of fake.listCalls) expect(listCall).not.toHaveProperty("archived");
          for (const page of pages) expect(page).not.toHaveProperty("archivedFilteredOut");
        });
      });
    });
  });
});
