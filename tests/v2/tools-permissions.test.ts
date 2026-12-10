/**
 * `session_permissions` (ADR 0008) through the real plugin `setup()` and a fake
 * V2 context: registration, sessionId validation, project scope, and the
 * store + transcript merge at tool level.
 *
 * HOME/USERPROFILE point at a temp dir, so the plugin's default store
 * (`os.homedir()`) and the logger never touch the real home directory.
 */

import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetLogger } from "../../src/runtime/logger";
import { createPermissionStore, permissionsDirectory } from "../../src/runtime/permissions";
import { resetSettingsCache, setAdminConfigDirForTests } from "../../src/runtime/settings";
import { call, makeSession, opencodeConfig, setupPlugin } from "./fake-context";

const TRANSCRIPT = [
  { id: "m1", type: "user", time: { created: 1_000 }, text: "read it" },
  {
    id: "m2",
    type: "assistant",
    time: { created: 2_000 },
    content: [
      {
        type: "tool",
        id: "t1",
        name: "read",
        state: { status: "completed", input: { path: "a.txt" }, content: [{ type: "text", text: "body" }] },
        time: { created: 2_000 },
      },
    ],
  },
];

const COMPACTED = [{ id: "m0", type: "compaction", time: { created: 500 } }, ...TRANSCRIPT];

describe("session_permissions tool", () => {
  let root: string;
  let home: string;
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sm-v2-perm-"));
    home = join(root, "home");
    await mkdir(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // A4: no admin tier unless a test injects one: the real %ProgramData%\opencode must never be read.
    setAdminConfigDirForTests(null);
    resetSettingsCache();
  });

  afterEach(async () => {
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    // A4: restore the platform admin directory (the seam is module state).
    setAdminConfigDirForTests(undefined);
    resetSettingsCache();
    resetLogger();
    await rm(root, { recursive: true, force: true });
  });

  async function setup(messages: Record<string, unknown[]> = {}) {
    return setupPlugin({
      directory: root,
      sessions: [
        makeSession({ id: "ses_caller", directory: root }),
        makeSession({ id: "ses_target", directory: root }),
        makeSession({ id: "ses_other", directory: join(root, "other"), projectID: "prj_other" }),
      ],
      messages: { ses_caller: [], ses_target: TRANSCRIPT, ses_other: TRANSCRIPT, ...messages },
    });
  }

  async function seed(sessionID: string, lines: Record<string, unknown>[]): Promise<void> {
    const dir = permissionsDirectory(home);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${sessionID}.jsonl`), lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8");
  }

  const SEED = [
    { ts: 500, kind: "start", sessionID: "ses_target", startedAt: 500 },
    { ts: 2_100, kind: "hook", sessionID: "ses_target", callID: "t1", action: "read", resources: "a.txt", effect: "allow" },
  ];

  it("is registered as a native tool (codemode false) with an optional sessionId", async () => {
    const fake = await setup();
    const tool = fake.tools.get("session_permissions");
    expect(tool).toBeDefined();
    expect(tool!.options?.codemode).toBe(false);
    expect(tool!.input.type).toBe("object");
    expect(Object.keys(tool!.input.properties)).toStrictEqual(["sessionId"]);
    expect(tool!.input.required ?? []).toStrictEqual([]);
  });

  it.each(["ses_a/../x", "ses_", "abc_123", "ses_a b"])("rejects sessionId %j before any lookup", async (bad) => {
    const fake = await setup();
    const { ok, body } = await call(fake, "session_permissions", { sessionId: bad });
    expect(ok).toBe(false);
    expect(body.success).toBe(false);
    expect(body.error).toContain('Invalid "sessionId"');
    expect(fake.getCalls).toStrictEqual([]);
  });

  it("merges the seeded store with the transcript: one allowed event record, partial false", async () => {
    await seed("ses_target", SEED);
    const fake = await setup();
    const { ok, body } = await call(fake, "session_permissions", { sessionId: "ses_target" });
    expect(ok).toBe(true);
    expect(body).toStrictEqual({
      success: true,
      sessionID: "ses_target",
      partial: false,
      partialReasons: [],
      records: [{ timestamp: 2_100, tool: "read", resource: "a.txt", decision: "allowed", answer: null, source: "event" }],
    });
  });

  it("reports partial true at tool level when the window starts at a compaction", async () => {
    await seed("ses_target", SEED);
    const fake = await setup({ ses_target: COMPACTED });
    const { ok, body } = await call(fake, "session_permissions", { sessionId: "ses_target" });
    expect(ok).toBe(true);
    expect(body.partial).toBe(true);
    expect(body.partialReasons).toStrictEqual(["the transcript window is cut by a compaction (older tool calls are not visible)"]);
    expect(body.records).toStrictEqual([
      { timestamp: 2_100, tool: "read", resource: "a.txt", decision: "allowed", answer: null, source: "event" },
    ]);
  });

  it("a failed tool part with an empty store => one failed transcript record, partial (a) + (c)", async () => {
    const failedTranscript = [
      {
        id: "m2",
        type: "assistant",
        time: { created: 2_000 },
        content: [
          {
            type: "tool",
            id: "t1",
            name: "bash",
            state: { status: "error", input: { command: "npm test" }, error: { type: "tool", message: "exit code 1" } },
            time: { created: 2_050 },
          },
        ],
      },
    ];
    const fake = await setup({ ses_target: failedTranscript });
    const { ok, body } = await call(fake, "session_permissions", { sessionId: "ses_target" });
    expect(ok).toBe(true);
    expect(body).toStrictEqual({
      success: true,
      sessionID: "ses_target",
      partial: true,
      partialReasons: [
        "1 completed or failed tool call(s) have no recorded permission record (an approved ask may be missing)",
        "the recorder start marker is missing (the recorder was not running, or the session started before the plugin loaded)",
      ],
      records: [{ timestamp: 2_050, tool: "bash", resource: "npm test", decision: "failed", answer: null, source: "transcript" }],
    });
  });

  it("defaults to the calling session", async () => {
    const fake = await setup();
    const { ok, body } = await call(fake, "session_permissions", {});
    expect(ok).toBe(true);
    expect(body).toStrictEqual({ success: true, sessionID: "ses_caller", partial: false, partialReasons: [], records: [] });
    expect(fake.getCalls).toStrictEqual(["ses_caller"]);
  });

  it("records live events and hook calls through setup(), serves them, and cleans up on shutdown", async () => {
    // Part times lie after the recorder start (Date.now() in setup), so rule (c) holds.
    const later = Date.now() + 60_000;
    const toolPart = (id: string, name: string, input: Record<string, unknown>) => ({
      type: "tool",
      id,
      name,
      state: { status: "completed", input },
      time: { created: later },
    });
    const fake = await setupPlugin({
      directory: root,
      sessions: [makeSession({ id: "ses_caller", directory: root })],
      messages: {
        ses_caller: [
          { id: "m1", type: "assistant", time: { created: later }, content: [toolPart("t1", "read", { path: "a.txt" }), toolPart("t2", "bash", { command: "ls" })] },
        ],
      },
      withEventSubscribe: true,
      withPermissionHook: true,
    });
    expect(fake.events!.subscribeCalls).toBe(1);
    expect(fake.hooks.map((entry) => entry.name)).toStrictEqual(["evaluate"]);

    // asked + replied through the stream first, then the hook, so the record order is fixed.
    fake.events!.push({
      type: "permission.asked",
      data: { id: "per_1", sessionID: "ses_caller", action: "bash", resources: ["ls"], source: { type: "tool", messageID: "m1", id: "t2" } },
    });
    fake.events!.push({ type: "permission.replied", data: { sessionID: "ses_caller", requestID: "per_1", reply: "once" } });
    await fake.events!.idle();
    fake.hooks[0].callback({
      sessionID: "ses_caller",
      action: "read",
      resources: ["a.txt"],
      source: { type: "tool", messageID: "m1", id: "t1" },
      effect: "allow",
    });
    // The write queue is module-level: any store's flush() waits for the plugin's queued writes.
    await createPermissionStore({ homedir: () => home }).flush();

    const { ok, body } = await call(fake, "session_permissions", {});
    expect(ok).toBe(true);
    expect(body).toStrictEqual({
      success: true,
      sessionID: "ses_caller",
      partial: false,
      partialReasons: [],
      records: [
        { timestamp: expect.any(Number), tool: "bash", resource: "ls", decision: "asked", answer: "once", source: "event" },
        { timestamp: expect.any(Number), tool: "read", resource: "a.txt", decision: "allowed", answer: null, source: "event" },
      ],
    });

    // A hook line queued right before shutdown must be on disk when the cleanup resolves.
    fake.hooks[0].callback({ sessionID: "ses_caller", action: "read", resources: ["b.txt"], effect: "deny" });
    expect(fake.cleanup).toBeTypeOf("function");
    await fake.cleanup!();
    const file = join(permissionsDirectory(home), "ses_caller.jsonl");
    const kinds = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { kind: string; resources?: string })
      .map((line) => `${line.kind}:${line.resources ?? ""}`);
    expect(kinds).toStrictEqual(["start:", "asked:ls", "replied:", "hook:a.txt", "hook:b.txt"]);
    expect(fake.events!.signal?.aborted).toBe(true);
    expect(fake.hooks[0].disposeCalls).toBe(1);
    await fake.events!.finished;
  });

  it("refuses a session of another project by default", async () => {
    await seed("ses_other", SEED.map((line) => ({ ...line, sessionID: "ses_other" })));
    const fake = await setup();
    const { ok, body } = await call(fake, "session_permissions", { sessionId: "ses_other" });
    expect(ok).toBe(false);
    expect(body.error).toContain("Session ses_other not found or not accessible.");
    expect(body.error).toContain("crossProject.tools.session_permissions");
    expect(body.records).toBeUndefined();
  });

  it("allows another project with crossProject.enabled and the tool flag", async () => {
    await seed("ses_other", SEED.map((line) => ({ ...line, sessionID: "ses_other" })));
    const dir = join(home, ".config", "opencode");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "opencode.jsonc"),
      opencodeConfig({ crossProject: { enabled: true, tools: { session_permissions: true } } }),
      "utf8"
    );
    const fake = await setup();
    const { ok, body } = await call(fake, "session_permissions", { sessionId: "ses_other" });
    expect(ok).toBe(true);
    expect(body).toStrictEqual({
      success: true,
      sessionID: "ses_other",
      partial: false,
      partialReasons: [],
      records: [{ timestamp: 2_100, tool: "read", resource: "a.txt", decision: "allowed", answer: null, source: "event" }],
    });
    // Read-only: never prompts, even cross-project.
    expect(fake.asserts).toStrictEqual([]);
  });
});
