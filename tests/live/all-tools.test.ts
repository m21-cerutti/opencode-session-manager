/**
 * Opt-in LIVE smoke test: every one of the 11 `session_*` tools, one minimal
 * call each, against a real `opencode serve` and the real OpenCode database.
 *
 * Run:  $env:OPENCODE_LIVE = "1"; pnpm test:live        (pwsh)
 *       OPENCODE_LIVE=1 pnpm test:live                   (POSIX)
 *
 * Scope: success SHAPE only (no deep checks; the unit suites own behaviour).
 * The point is that each tool runs end to end against a live server + DB.
 *
 * How the tools run: the BUILT bundle executes in this process with a real SDK
 * client (see tests/live/helpers/live-server.ts). The fixture project is this
 * suite's own throwaway repo; nothing here addresses any other project.
 *
 * Tests run in order and share state: `session_handoff` creates the ONE session
 * that the transcript / analyze / export / archive / unarchive / delete tests
 * then act on. `session_delete` removes it (force: true); `afterAll` sweeps
 * whatever is left (the caller session, a failed run's leftovers), removes the
 * export files and the archive index, and deletes the fixture.
 */

import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ToolContext } from "@opencode-ai/plugin";
import type { OpencodeClient } from "@opencode-ai/sdk";

import {
  canonicalDirectory,
  createFixtureProject,
  FIXTURE_DIR,
  LIVE,
  LIVE_TEST_MODEL,
  liveToolContext,
  listFixtureSessions,
  loadBuiltPlugin,
  NO_LLM_MODEL,
  rmWithRetry,
  sameDirectory,
  startLiveServer,
  sweepFixtureSessions,
  waitForUserMessage,
  type LiveServer,
  type LiveTool,
} from "./helpers/live-server";

describe.skipIf(!LIVE)("live: all 11 session_* tools, one minimal call each", () => {
  let server: LiveServer;
  let client: OpencodeClient;
  let tools: Record<string, LiveTool>;
  let callerId: string;
  /** The session `session_handoff` created. Everything after the handoff test acts on it. */
  let handoffId: string | undefined;
  let primaryAgent: string;
  /** Files this suite caused to be written, removed in afterAll even if a test fails midway. */
  const exportedFiles: string[] = [];
  let archived = false;
  let savedArchiveIndexEnv: string | undefined;

  /**
   * OpenCode hands a tool its CANONICAL `ToolContext.directory` (symlinks
   * resolved; `tmp/` is a symlink in a worktree checkout). The project scope
   * is resolved from it, so use that spelling.
   */
  function context(): ToolContext {
    const directory = canonicalDirectory(FIXTURE_DIR);
    return { ...liveToolContext(callerId, primaryAgent), directory, worktree: directory };
  }

  async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
    const raw = await tools[name].execute(args, context());
    expect(typeof raw, `${name} did not return a string`).toBe("string");
    return JSON.parse(raw) as T;
  }

  function requireHandoff(): string {
    expect(handoffId, "the session_handoff test did not create a session; the tests after it depend on it").toBeDefined();
    return handoffId as string;
  }

  beforeAll(async () => {
    // The archive index path honours this override over the per-project path;
    // make sure a stray value cannot send the write outside the fixture.
    savedArchiveIndexEnv = process.env.SESSION_MANAGER_ARCHIVE_INDEX;
    delete process.env.SESSION_MANAGER_ARCHIVE_INDEX;

    await createFixtureProject();
    // `session_list_projects` is gated on crossProject.enabled (its own per-tool
    // flag ships as true). Only the FIXTURE's settings are touched.
    mkdirSync(join(FIXTURE_DIR, ".opencode"), { recursive: true });
    writeFileSync(
      join(FIXTURE_DIR, ".opencode", "session-manager.jsonc"),
      '// Written by tests/live/all-tools.test.ts. Disposable.\n{ "crossProject": { "enabled": true } }\n',
      "utf8"
    );

    server = await startLiveServer(FIXTURE_DIR);
    client = server.client;

    const leftovers = await sweepFixtureSessions(client);
    if (leftovers.length > 0) console.info(`[live] swept ${leftovers.length} leftover fixture session(s)`);

    tools = await loadBuiltPlugin(client, FIXTURE_DIR);

    const caller = await client.session.create({
      body: { title: "live-test all-tools caller" },
      query: { directory: FIXTURE_DIR },
    });
    if (!caller.data?.id) throw new Error(`[live] could not create the caller session: ${JSON.stringify(caller.error)}`);
    callerId = caller.data.id;

    // A visible primary agent to hand off to (same rule as session-handoff.test.ts).
    const listed = await client.app.agents({ query: { directory: FIXTURE_DIR } });
    const candidates = (listed.data ?? [])
      .map((a) => a as unknown as { name: string; mode?: string; hidden?: boolean })
      .filter((a) => a.mode === "primary" && a.hidden !== true);
    const picked = candidates.find((a) => a.name === "build") ?? candidates.find((a) => a.name === "plan") ?? candidates[0];
    if (!picked) throw new Error("[live] no visible primary agent on the live server");
    primaryAgent = picked.name;
    console.info(`[live][all-tools] server ${server.url}, fixture ${FIXTURE_DIR}, agent ${primaryAgent}, model ${LIVE_TEST_MODEL}`);
  });

  afterAll(async () => {
    if (savedArchiveIndexEnv === undefined) delete process.env.SESSION_MANAGER_ARCHIVE_INDEX;
    else process.env.SESSION_MANAGER_ARCHIVE_INDEX = savedArchiveIndexEnv;

    // Archive entry left by a failed run: restore it through the tool itself.
    if (archived && handoffId && tools) {
      await call("session_unarchive", { sessionId: handoffId }).catch(() => undefined);
    }
    for (const file of exportedFiles) rmSync(file, { force: true });

    if (client) {
      const deleted = await sweepFixtureSessions(client).catch((error) => {
        console.warn(`[live] session sweep failed: ${String(error)}`);
        return [];
      });
      console.info(`[live][all-tools] deleted ${deleted.length} remaining fixture session(s)`);
    }
    await server?.stop();
    await rmWithRetry(FIXTURE_DIR);
  });

  test("session_list: returns a sessions array and a total", async () => {
    const result = await call<{ sessions?: unknown; total?: unknown; error?: string; unscoped?: boolean }>("session_list", {
      limit: 5,
    });
    expect(result.error, result.error).toBeUndefined();
    expect(Array.isArray(result.sessions)).toBe(true);
    expect(typeof result.total).toBe("number");
    console.info(`[live][all-tools] session_list: total=${String(result.total)} unscoped=${String(result.unscoped ?? false)}`);
  });

  test("session_search: returns a sessions array and echoes the query", async () => {
    const result = await call<{ sessions?: unknown; totalSessions?: unknown; query?: unknown; error?: string }>(
      "session_search",
      { query: "live-test all-tools", scope: "title", limit: 5 }
    );
    expect(result.error, result.error).toBeUndefined();
    expect(Array.isArray(result.sessions)).toBe(true);
    expect(typeof result.totalSessions).toBe("number");
    expect(result.query).toBe("live-test all-tools");
  });

  test("session_list_projects: returns projects, a total and the current project key", async () => {
    // pathContains keeps the page small: the real DB holds a project row per directory ever opened.
    const result = await call<{
      success?: boolean;
      projects?: unknown;
      total?: unknown;
      truncated?: unknown;
      error?: string;
    }>("session_list_projects", { limit: 5, pathContains: "live" });
    expect(result.success, result.error).toBe(true);
    expect(Array.isArray(result.projects)).toBe(true);
    expect(typeof result.total).toBe("number");
    expect(typeof result.truncated).toBe("boolean");
    expect(result).toHaveProperty("currentProjectId");
    console.info(`[live][all-tools] session_list_projects: currentProjectId=${JSON.stringify((result as Record<string, unknown>).currentProjectId)}`);
  });

  test("session_get_current_id: returns the calling session's id", async () => {
    const result = await call<{ sessionId?: string; error?: string }>("session_get_current_id", {});
    expect(result.error, result.error).toBeUndefined();
    expect(result.sessionId).toBe(callerId);
  });

  test("session_handoff: creates a new session in the fixture project and sends the prompt", async () => {
    const result = await call<{ error?: string; sessionId?: string; sentPrompt?: string; model?: string; agent?: string }>(
      "session_handoff",
      { title: "live-test all-tools handoff", prompt: "live-test all-tools prompt", agent: primaryAgent, model: LIVE_TEST_MODEL }
    );
    expect(result.error, result.error).toBeUndefined();
    expect(result.sessionId).toMatch(/^ses_/);
    handoffId = result.sessionId;
    expect(typeof result.sentPrompt).toBe("string");

    // Prove the session lives in the FIXTURE project (and is not the caller).
    expect(handoffId).not.toBe(callerId);
    const fixtureSessions = await listFixtureSessions(client);
    expect(fixtureSessions.map((s) => s.id)).toContain(handoffId);

    // Wait for the first user message so the later tools see a non-empty session.
    const message = await waitForUserMessage(client, handoffId as string);
    if (LIVE_TEST_MODEL !== NO_LLM_MODEL) {
      await client.session.abort({ path: { id: handoffId as string }, query: { directory: FIXTURE_DIR } });
    }
    expect(message, "the handoff session never recorded a user message").not.toBeNull();
  });

  test("session_read_transcript: returns a transcript with message counts", async () => {
    const result = await call<{
      success?: boolean;
      sessionId?: string;
      totalMessages?: unknown;
      messageCount?: unknown;
      transcript?: unknown;
      error?: string;
    }>("session_read_transcript", { sessionId: requireHandoff(), limit: 5 });
    expect(result.success, result.error).toBe(true);
    expect(result.sessionId).toBe(handoffId);
    expect(typeof result.totalMessages).toBe("number");
    expect(typeof result.messageCount).toBe("number");
    expect(typeof result.transcript).toBe("string");
  });

  test("session_analyze: returns message and token metrics", async () => {
    const result = await call<{
      success?: boolean;
      sessionId?: string;
      totalMessages?: unknown;
      tokens?: unknown;
      formattedReport?: unknown;
      error?: string;
    }>("session_analyze", { sessionId: requireHandoff() });
    expect(result.success, result.error).toBe(true);
    expect(result.sessionId).toBe(handoffId);
    expect(typeof result.totalMessages).toBe("number");
    expect(typeof result.tokens).toBe("object");
    expect(typeof result.formattedReport).toBe("string");
  });

  test("session_export: writes the transcript under the fixture's .opencode/exports/", async () => {
    const result = await call<{ success?: boolean; path?: string; content?: unknown; format?: string; error?: string }>(
      "session_export",
      { sessionId: requireHandoff(), format: "markdown" }
    );
    if (typeof result.path === "string") exportedFiles.push(result.path); // cleaned in afterAll regardless of the asserts below
    expect(result.success, result.error).toBe(true);
    expect(result.format).toBe("markdown");
    expect(typeof result.content).toBe("string");
    expect(typeof result.path).toBe("string");

    const exportPath = result.path as string;
    const exportsDir = join(canonicalDirectory(FIXTURE_DIR), ".opencode", "exports");
    expect(
      sameDirectory(canonicalDirectory(dirname(exportPath)), exportsDir),
      `export landed in ${dirname(exportPath)}, expected ${exportsDir}`
    ).toBe(true);
    expect(existsSync(exportPath), `no file at ${exportPath}`).toBe(true);
    expect(readFileSync(exportPath, "utf8")).toBe(result.content);
  });

  test("session_archive + session_unarchive: archive then restore the handoff session", async () => {
    const sessionId = requireHandoff();

    const archive = await call<{ success?: boolean; sessionId?: string; archivedAt?: unknown; error?: string }>(
      "session_archive",
      { sessionId, reason: "live-test all-tools" }
    );
    archived = archive.success === true;
    expect(archive.success, archive.error).toBe(true);
    expect(archive.sessionId).toBe(sessionId);
    expect(typeof archive.archivedAt).toBe("string");

    const restore = await call<{ success?: boolean; sessionId?: string; restoredAt?: unknown; error?: string }>(
      "session_unarchive",
      { sessionId }
    );
    if (restore.success === true) archived = false;
    expect(restore.success, restore.error).toBe(true);
    expect(restore.sessionId).toBe(sessionId);
    expect(typeof restore.restoredAt).toBe("string");
  });

  test("session_delete: force-deletes ONLY the session the handoff created", async () => {
    const sessionId = requireHandoff();
    expect(sessionId).not.toBe(callerId);

    const result = await call<{ success?: boolean; sessionId?: string; message?: unknown; error?: string }>(
      "session_delete",
      { sessionId, force: true }
    );
    expect(result.success, result.error).toBe(true);
    expect(result.sessionId).toBe(sessionId);
    expect(typeof result.message).toBe("string");

    const remaining = (await listFixtureSessions(client)).map((s) => s.id);
    expect(remaining).not.toContain(sessionId);
    // The caller session is untouched here (afterAll sweeps it).
    expect(remaining).toContain(callerId);
    handoffId = undefined;
  });
});
