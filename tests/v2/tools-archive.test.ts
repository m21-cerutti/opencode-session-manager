/**
 * V2 `session_archive` / `session_unarchive` (OSM-207 / OSM-219) against a
 * fake plugin context. Written from the spec, not from the tool code:
 *
 * - both default to the calling session and call
 *   `ctx.session.update({ sessionID, archived })` (no title);
 * - idempotent: no update call when the session is already in the target state;
 * - another session: `ctx.permission.assert` (a rejection is rethrown untouched);
 *   the calling session never prompts;
 * - archive of ANOTHER session is refused while it is busy (`time.busy` set and
 *   `time.idle` absent or `time.busy > time.idle`); the caller is exempt and
 *   unarchive has no busy refusal;
 * - the session is read back after the update; a state mismatch is an error;
 * - cross-project use is denied by default (settings keys default to false).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetLogger } from "../../src/runtime/logger";
import { createPermissionStore } from "../../src/runtime/permissions";
import { loadSettings, resetSettingsCache, setAdminConfigDirForTests } from "../../src/runtime/settings";
import { call, makeSession, opencodeConfig, setupPlugin, type FakeOptions, type FakeSession } from "./fake-context";

const ARCHIVED_AT = 5_000;
const ARCHIVED_AT_ISO = new Date(ARCHIVED_AT).toISOString();
/** What the fake `session.update` stamps into `time.archived` when it applies `archived: true`. */
const FAKE_STAMP_ISO = new Date(2_000_000).toISOString();

describe("V2 session_archive / session_unarchive", () => {
  let root: string;
  let home: string;
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sm-v2-archive-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // No admin tier unless a test injects one: the real %ProgramData%\opencode must never be read.
    setAdminConfigDirForTests(null);
    resetSettingsCache();
  });

  afterEach(async () => {
    await createPermissionStore().flush();
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    setAdminConfigDirForTests(undefined);
    resetSettingsCache();
    resetLogger();
    rmSync(root, { recursive: true, force: true });
  });

  /** Default fixture; `overrides` replace sessions by id (same-project: ses_caller, ses_target; other project: ses_other). */
  function sessions(overrides: Record<string, Partial<FakeSession>> = {}) {
    const base = [
      makeSession({ id: "ses_caller", directory: root, title: "Caller" }),
      makeSession({ id: "ses_target", directory: root, title: "Old work", time: { created: 1, updated: 50 } }),
      makeSession({ id: "ses_other", directory: join(root, "x"), projectID: "prj_other", title: "Other project" }),
    ];
    return base.map((s) => makeSession({ ...s, directory: s.location.directory, ...(overrides[s.id] ?? {}) }));
  }

  function setup(overrides: Record<string, Partial<FakeSession>> = {}, extra: Partial<FakeOptions> = {}) {
    return setupPlugin({ directory: root, sessions: sessions(overrides), ...extra });
  }

  /** Cross-project grants are only honored from the GLOBAL file (ADR 0004 amendment 2026-10-20). */
  function enableCrossProject(tool: string): void {
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "opencode.jsonc"),
      opencodeConfig({ crossProject: { enabled: true, tools: { [tool]: true } } }),
      "utf8"
    );
  }

  const archivedTime = (extra: Partial<FakeSession["time"]> = {}) => ({
    created: 1,
    updated: 50,
    archived: ARCHIVED_AT,
    ...extra,
  });

  describe("own session", () => {
    it("session_archive archives the calling session by default, without a prompt", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_archive", {});

      expect(ok).toBe(true);
      expect(body).toStrictEqual({
        success: true,
        sessionId: "ses_caller",
        title: "Caller",
        archived: true,
        archivedAt: FAKE_STAMP_ISO,
      });
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_caller", archived: true }]);
      expect(fake.asserts).toHaveLength(0);
      expect(fake.sessions.get("ses_caller")?.time.archived).toBeDefined();
    });

    it("session_archive with an explicit sessionId equal to the caller is still the own session (no prompt)", async () => {
      const fake = await setup();
      const { ok } = await call(fake, "session_archive", { sessionId: "ses_caller" });

      expect(ok).toBe(true);
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_caller", archived: true }]);
      expect(fake.asserts).toHaveLength(0);
    });

    it("session_unarchive unarchives the calling session by default, without a prompt", async () => {
      const fake = await setup({ ses_caller: { time: archivedTime() } });
      const { ok, body } = await call(fake, "session_unarchive", {});

      expect(ok).toBe(true);
      expect(body).toStrictEqual({
        success: true,
        sessionId: "ses_caller",
        title: "Caller",
        archived: false,
        archivedAt: null,
      });
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_caller", archived: false }]);
      expect(fake.asserts).toHaveLength(0);
      expect(fake.sessions.get("ses_caller")?.time.archived).toBeUndefined();
    });
  });

  describe("another session", () => {
    it("session_archive: permission granted, asks once, then updates and reports the new state", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body).toStrictEqual({
        success: true,
        sessionId: "ses_target",
        title: "Old work",
        archived: true,
        archivedAt: FAKE_STAMP_ISO,
      });
      expect(fake.asserts).toHaveLength(1);
      expect(fake.asserts[0]).toMatchObject({
        sessionID: "ses_caller",
        action: "session_archive",
        resources: ["ses_target"],
      });
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_target", archived: true }]);
    });

    it("session_unarchive: permission granted, asks once, then updates", async () => {
      const fake = await setup({ ses_target: { time: archivedTime() } });
      const { ok, body } = await call(fake, "session_unarchive", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body).toStrictEqual({
        success: true,
        sessionId: "ses_target",
        title: "Old work",
        archived: false,
        archivedAt: null,
      });
      expect(fake.asserts).toHaveLength(1);
      expect(fake.asserts[0]).toMatchObject({ action: "session_unarchive", resources: ["ses_target"] });
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_target", archived: false }]);
    });

    it.each([
      ["session_archive", {}],
      ["session_unarchive", { time: archivedTime() }],
    ] as const)("%s: a permission rejection is rethrown untouched and nothing is updated", async (tool, target) => {
      const rejection = new Error("rejected by user");
      const fake = await setup(
        { ses_target: target },
        {
          assert: () => {
            throw rejection;
          },
        }
      );

      await expect(call(fake, tool, { sessionId: "ses_target" })).rejects.toBe(rejection);
      expect(fake.asserts).toHaveLength(1);
      expect(fake.updates).toHaveLength(0);
    });
  });

  describe("busy rule (archive of another session only)", () => {
    it("refuses a busy other session (busy set, idle absent): error result, no update", async () => {
      const fake = await setup({ ses_target: { time: { created: 1, updated: 50, busy: 100 } } });
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_target" });

      expect(ok).toBe(false);
      expect(body.success).toBe(false);
      expect(body.error).toContain("busy");
      expect(fake.updates).toHaveLength(0);
      expect(fake.sessions.get("ses_target")?.time.archived).toBeUndefined();
    });

    it("refuses when busy is newer than idle (busy > idle)", async () => {
      const fake = await setup({ ses_target: { time: { created: 1, updated: 50, busy: 200, idle: 100 } } });
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_target" });

      expect(ok).toBe(false);
      expect(body.error).toContain("busy");
      expect(fake.updates).toHaveLength(0);
    });

    it.each([
      ["busy < idle", { busy: 100, idle: 200 }],
      ["busy == idle", { busy: 100, idle: 100 }],
      ["busy absent, idle set", { idle: 100 }],
      ["busy and idle both absent", {}],
    ])("does not treat the session as busy when %s", async (_name, times) => {
      const fake = await setup({ ses_target: { time: { created: 1, updated: 50, ...times } } });
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body.archived).toBe(true);
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_target", archived: true }]);
    });

    it("the calling session is exempt: busy set, no idle, still archives", async () => {
      const fake = await setup({ ses_caller: { time: { created: 1, updated: 50, busy: 500 } } });
      const { ok, body } = await call(fake, "session_archive", {});

      expect(ok).toBe(true);
      expect(body.archived).toBe(true);
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_caller", archived: true }]);
    });

    it("the calling session is exempt even with busy > idle and an explicit own sessionId", async () => {
      const fake = await setup({ ses_caller: { time: { created: 1, updated: 50, busy: 500, idle: 100 } } });
      const { ok } = await call(fake, "session_archive", { sessionId: "ses_caller" });

      expect(ok).toBe(true);
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_caller", archived: true }]);
    });

    it("session_unarchive has no busy refusal (another busy archived session)", async () => {
      const fake = await setup({ ses_target: { time: archivedTime({ busy: 900 }) } });
      const { ok, body } = await call(fake, "session_unarchive", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body.archived).toBe(false);
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_target", archived: false }]);
    });
  });

  describe("idempotence", () => {
    it("session_archive on an already archived session: success with a message, no update", async () => {
      const fake = await setup({ ses_caller: { time: archivedTime() } });
      const { ok, body } = await call(fake, "session_archive", {});

      expect(ok).toBe(true);
      expect(body.success).toBe(true);
      expect(typeof body.message).toBe("string");
      expect(body.message.length).toBeGreaterThan(0);
      expect(body).toMatchObject({ sessionId: "ses_caller", title: "Caller", archived: true, archivedAt: ARCHIVED_AT_ISO });
      expect(fake.updates).toHaveLength(0);
    });

    it("session_unarchive on a session that is not archived: success with a message, no update", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_unarchive", {});

      expect(ok).toBe(true);
      expect(body.success).toBe(true);
      expect(typeof body.message).toBe("string");
      expect(body.message.length).toBeGreaterThan(0);
      expect(body).toMatchObject({ sessionId: "ses_caller", title: "Caller", archived: false, archivedAt: null });
      expect(fake.updates).toHaveLength(0);
    });

    it("an already archived OTHER session: no update and no busy refusal", async () => {
      const fake = await setup({ ses_target: { time: archivedTime({ busy: 900 }) } });
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body.archived).toBe(true);
      expect(fake.updates).toHaveLength(0);
    });

    it("an OTHER session already in the requested state: no update (unarchive of a non-archived session)", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_unarchive", { sessionId: "ses_target" });

      expect(ok).toBe(true);
      expect(body.archived).toBe(false);
      expect(fake.updates).toHaveLength(0);
    });
  });

  describe("read-back check", () => {
    it("archive: a host that ignores `archived` yields an error result (success false)", async () => {
      const fake = await setup({}, { updateIgnoresArchived: true });
      const { ok, body } = await call(fake, "session_archive", {});

      expect(ok).toBe(false);
      expect(body.success).toBe(false);
      expect(typeof body.error).toBe("string");
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_caller", archived: true }]);
      // The session was read back after the update (caller read + read-back).
      expect(fake.getCalls.filter((id) => id === "ses_caller").length).toBeGreaterThanOrEqual(2);
    });

    it("unarchive: a host that ignores `archived` yields an error result (success false)", async () => {
      const fake = await setup({ ses_caller: { time: archivedTime() } }, { updateIgnoresArchived: true });
      const { ok, body } = await call(fake, "session_unarchive", {});

      expect(ok).toBe(false);
      expect(body.success).toBe(false);
      expect(typeof body.error).toBe("string");
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_caller", archived: false }]);
    });

    it("another session: mismatch after a granted prompt is also an error", async () => {
      const fake = await setup({}, { updateIgnoresArchived: true });
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_target" });

      expect(ok).toBe(false);
      expect(body.success).toBe(false);
      expect(fake.asserts).toHaveLength(1);
      expect(fake.updates).toHaveLength(1);
    });
  });

  describe("title", () => {
    it("never sends a title and never changes it (archive and unarchive)", async () => {
      const fake = await setup();
      await call(fake, "session_archive", {});
      await call(fake, "session_unarchive", {});
      await call(fake, "session_archive", { sessionId: "ses_target" });

      expect(fake.updates).toStrictEqual([
        { sessionID: "ses_caller", archived: true },
        { sessionID: "ses_caller", archived: false },
        { sessionID: "ses_target", archived: true },
      ]);
      for (const update of fake.updates) expect("title" in update).toBe(false);
      expect(fake.sessions.get("ses_caller")?.title).toBe("Caller");
      expect(fake.sessions.get("ses_target")?.title).toBe("Old work");
    });
  });

  describe("cross-project access (ADR 0004, default deny)", () => {
    it("the settings keys exist and default to false for both tools", () => {
      const tools = loadSettings(root).crossProject.tools;

      expect(tools.session_archive).toBe(false);
      expect(tools.session_unarchive).toBe(false);
    });

    it.each(["session_archive", "session_unarchive"])("%s on another project's session is denied by default", async (tool) => {
      const fake = await setup({ ses_other: { time: archivedTime() } });
      const { ok, body } = await call(fake, tool, { sessionId: "ses_other" });

      expect(ok).toBe(false);
      expect(body.success).toBe(false);
      expect(body.error).toContain(`crossProject.tools.${tool}`);
      expect(fake.asserts).toHaveLength(0);
      expect(fake.updates).toHaveLength(0);
    });

    it("crossProject.enabled without the tool flag is still denied", async () => {
      enableCrossProject("session_list");
      const fake = await setup();
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_other" });

      expect(ok).toBe(false);
      expect(body.error).toContain("crossProject.tools.session_archive");
      expect(fake.updates).toHaveLength(0);
    });

    it("the flag of one tool does not grant the other", async () => {
      enableCrossProject("session_archive");
      const fake = await setup({ ses_other: { time: archivedTime() } });
      const { ok, body } = await call(fake, "session_unarchive", { sessionId: "ses_other" });

      expect(ok).toBe(false);
      expect(body.error).toContain("crossProject.tools.session_unarchive");
      expect(fake.updates).toHaveLength(0);
    });

    it("session_archive reaches another project when crossProject.enabled and the tool flag are set (still prompts)", async () => {
      enableCrossProject("session_archive");
      const fake = await setup();
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_other" });

      expect(ok).toBe(true);
      expect(body).toMatchObject({ sessionId: "ses_other", archived: true });
      expect(fake.asserts).toHaveLength(1);
      expect(fake.asserts[0]).toMatchObject({ action: "session_archive", resources: ["ses_other"] });
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_other", archived: true }]);
    });

    it("session_unarchive reaches another project when crossProject.enabled and the tool flag are set (still prompts)", async () => {
      enableCrossProject("session_unarchive");
      const fake = await setup({ ses_other: { time: archivedTime() } });
      const { ok, body } = await call(fake, "session_unarchive", { sessionId: "ses_other" });

      expect(ok).toBe(true);
      expect(body).toMatchObject({ sessionId: "ses_other", archived: false });
      expect(fake.asserts).toHaveLength(1);
      expect(fake.updates).toStrictEqual([{ sessionID: "ses_other", archived: false }]);
    });

    it("an unknown sessionId is an error result, not an update", async () => {
      const fake = await setup();
      const { ok, body } = await call(fake, "session_archive", { sessionId: "ses_nope" });

      expect(ok).toBe(false);
      expect(body.success).toBe(false);
      expect(fake.updates).toHaveLength(0);
      expect(fake.asserts).toHaveLength(0);
    });
  });
});
