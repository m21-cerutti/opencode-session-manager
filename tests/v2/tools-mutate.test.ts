/**
 * V2 mutating tools (session_delete, session_rename, session_notify) and the
 * ctx.session.list tools (session_list, session_search) against a fake
 * plugin context. Mutations must fail closed and go through
 * `ctx.permission.assert` where the design requires it.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLogger, setLogSink, type LogEntry } from "../../src/runtime/logger";
import { permissionsDirectory } from "../../src/runtime/permissions";
import { resetSettingsCache } from "../../src/runtime/settings";
import { call, makeSession, opencodeConfig, setupPlugin, type FakeOptions } from "./fake-context";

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
    resetSettingsCache();
  });

  afterEach(() => {
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    storeSpy.removeHook = undefined;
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
    ];
  }

  function setup(extra: Partial<FakeOptions> = {}) {
    return setupPlugin({ directory: root, sessions: sessions(), withList: true, ...extra });
  }

  /** Cross-project grants are only honored from the GLOBAL file (ADR 0004 amendment 2026-10-20). */
  function enableCrossProject(tool: string): void {
    const dir = join(root, "home", ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "opencode.jsonc"),
      opencodeConfig({ crossProject: { enabled: true, tools: { [tool]: true } } }),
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
      enableCrossProject("session_notify");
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
      expect(body.filteredOut).toBe(5);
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
  });
});
