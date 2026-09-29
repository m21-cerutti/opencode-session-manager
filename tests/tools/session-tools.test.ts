/**
 * Tests for the remaining plugin tools against a fixture database (N8).
 *
 * session_list has its own suite (session-list.test.ts) and the project
 * scoping rules have theirs (project-scope.test.ts). Together the three files
 * cover all 11 tools. No test touches the real opencode.db.
 *
 * This fixture registers its directory as `PROJECTS.main` (the `createFixture`
 * default), so the current project resolves and the `sessionId`-scoped tools
 * run their normal in-scope path. Every session used here therefore belongs to
 * `PROJECTS.main` — including `DELTA`, seeded below as the in-project stand-in
 * for the empty, OpenCode-archived `SESSIONS.gamma` (which belongs to another
 * project and is refused, as project-scope.test.ts asserts).
 */

import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, it, expect, beforeAll, afterAll } from "vitest";

import { __setDb } from "../../src/runtime/db";
import {
  ALPHA_TOKENS,
  CALLER_MODEL,
  CALLER_MODEL_STRING,
  createFailingDb,
  createFixture,
  CREATED_SESSION_ID,
  PROJECTS,
  SESSIONS,
  TITLES,
  toolContext,
  type Fixture,
} from "./fixture";

const UNKNOWN = "ses_does_not_exist";

/** Empty and archived by OpenCode itself, but in the CURRENT project. */
const DELTA = "ses_delta";

/** Add DELTA through a second connection; the injected handle reads the file. */
function seedDelta(dbPath: string): void {
  const handle = new Database(dbPath);
  try {
    handle
      .prepare(
        `INSERT INTO session (id, parent_id, project_id, workspace_id, title,
                              time_created, time_updated, time_archived, cost,
                              tokens_input, tokens_output, tokens_reasoning,
                              tokens_cache_read, tokens_cache_write)
         VALUES (?, NULL, ?, NULL, 'Empty archived session', 1, 2, 3,
                 NULL, NULL, NULL, NULL, NULL, NULL)`
      )
      .run(DELTA, PROJECTS.main);
  } finally {
    handle.close();
  }
}

describe("plugin tools", () => {
  let fixture: Fixture;

  /** Run a tool and parse its JSON payload. */
  const run = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(fixture)));

  const readIndex = (): Record<string, any> => {
    const path = join(fixture.directory, ".opencode", "session-archive.json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { records: {} };
  };

  beforeAll(async () => {
    fixture = await createFixture();
    seedDelta(fixture.dbPath);
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("registration", () => {
    it("exposes all 11 tools", () => {
      expect(Object.keys(fixture.tools).sort()).toEqual(
        [
          "session_analyze",
          "session_archive",
          "session_delete",
          "session_export",
          "session_get_current_id",
          "session_handoff",
          "session_list",
          "session_list_projects",
          "session_read_transcript",
          "session_search",
          "session_unarchive",
        ].sort()
      );
    });

    it("gives every tool a description and an execute function", () => {
      for (const [name, tool] of Object.entries(fixture.tools)) {
        expect(typeof tool.description, name).toBe("string");
        expect(tool.description.length, name).toBeGreaterThan(0);
        expect(typeof tool.execute, name).toBe("function");
      }
    });
  });

  describe("session_search", () => {
    const search = (query: string, overrides: Record<string, unknown> = {}) =>
      run("session_search", { query, regex: false, fuzzy: true, limit: 50, ...overrides });

    it("matches on session title", async () => {
      const output = await search("Nightly");

      expect(output.totalSessions).toBe(1);
      expect(output.sessions[0].id).toBe(SESSIONS.alpha);
      expect(output.sessions[0].title).toBe(TITLES.alpha);
      expect(output.query).toBe("Nightly");
    });

    it("matches on message text and counts the matching parts", async () => {
      const output = await search("sqlite");

      expect(output.sessions.map((s: any) => s.id)).toEqual([SESSIONS.alpha]);
      // Two text parts contain "sqlite"; matchCount counts parts, not sessions.
      expect(output.sessions[0].matchCount).toBe(2);
    });

    it("reports zero text matches for a title-only hit", async () => {
      const output = await search("Nightly");

      expect(output.sessions[0].matchCount).toBe(0);
    });

    it("returns nothing for a query that matches nothing", async () => {
      const output = await search("zzzz-no-such-token");

      expect(output.sessions).toEqual([]);
      expect(output.totalSessions).toBe(0);
    });

    it("honours the limit", async () => {
      const output = await search("a", { limit: 1 });

      expect(output.sessions).toHaveLength(1);
    });

    it("returns an error payload when the DB fails", async () => {
      __setDb(createFailingDb("no such table: part"));

      try {
        const output = await search("sqlite");

        expect(output.error).toContain("no such table: part");
        expect(output.sessions).toEqual([]);
      } finally {
        __setDb(fixture.db);
      }
    });
  });

  /**
   * Smoke coverage only, and deliberately environment-agnostic: `git` is NOT
   * mocked in this file, so whether a base branch resolves depends on where
   * the fixture's temp directory lives. The exhaustive contract — schema,
   * verbatim sent prompt, the whole `baseBranch` table, model resolution,
   * scoping — is in session-handoff.test.ts, which mocks `src/runtime/git.ts`.
   */
  describe("session_handoff", () => {
    const PROMPT = "Finish the archive index.\n\n- keep @src/runtime/archive.ts read-only";

    it("creates a session titled after `title` and sends the prompt verbatim", async () => {
      const output = await run("session_handoff", {
        title: "Archive index",
        prompt: PROMPT,
      });

      expect(output.instruction).toBe("STOP NOW");
      expect(output.sessionId).toBe(CREATED_SESSION_ID);
      expect(output.title).toBe("Archive index");
      expect(fixture.created.at(-1)).toEqual({
        body: { title: "Archive index" },
        query: { directory: fixture.directory },
      });

      // The prompt is the start of the sent text, byte for byte. The only
      // things that may follow are the resolved base branch and the Phase 11a
      // hop marker, in that order.
      expect(output.sentPrompt.startsWith(PROMPT)).toBe(true);
      expect(output.sentPrompt).toBe(
        PROMPT +
          (output.baseBranch === null ? "" : `\n\nBase branch: ${output.baseBranch}`) +
          `\n\n[session-manager:hop=${output.hop}/${output.maxHops}]`
      );
      expect(output.hop).toBe(1);
      expect(output.maxHops).toBe(3);

      // It really is SENT: the same text reaches promptAsync, on the model the
      // calling session reports.
      expect(output.model).toBe(CALLER_MODEL_STRING);
      expect(fixture.prompted.at(-1)).toEqual({
        path: { id: CREATED_SESSION_ID },
        body: {
          model: { providerID: CALLER_MODEL.providerID, modelID: CALLER_MODEL.modelID },
          // No `agent` arg: the new session inherits the caller's (the
          // fixture ToolContext's `build`).
          agent: "build",
          parts: [{ type: "text", text: output.sentPrompt }],
        },
        query: { directory: fixture.directory },
      });
    });

    it("drops the old template and the removed `goal` / `files` args", async () => {
      const output = await run("session_handoff", {
        title: "Ship it",
        prompt: "Ship it.",
        goal: "stale",
        files: ["TODO.md"],
      });

      expect(output.goal).toBeUndefined();
      expect(output.files).toBeUndefined();
      expect(output.draft).toBeUndefined();
      for (const fragment of ["Continuing work on", "Files to load", "Next steps", "None specified"]) {
        expect(output.sentPrompt).not.toContain(fragment);
      }
    });
  });

  describe("session_archive and session_unarchive", () => {
    it("refuses an unknown session", async () => {
      const output = await run("session_archive", { sessionId: UNKNOWN });

      expect(output.success).toBe(false);
      expect(output.error).toContain("Session not found");
    });

    it("refuses a session OpenCode already archived", async () => {
      const output = await run("session_archive", { sessionId: DELTA });

      expect(output.success).toBe(false);
      expect(output.error).toContain("already archived by OpenCode");
    });

    it("archives into the plugin index, not the database", async () => {
      const output = await run("session_archive", {
        sessionId: SESSIONS.alpha,
        reason: "superseded",
      });

      expect(output.success).toBe(true);
      expect(output.sessionId).toBe(SESSIONS.alpha);
      expect(new Date(output.archivedAt).toISOString()).toBe(output.archivedAt);

      const index = readIndex();
      expect(index.records[SESSIONS.alpha].reason).toBe("superseded");

      // The DB row is untouched: OpenCode's own flag is still null.
      const listed = await run("session_list", {
        limit: 20,
        offset: 0,
        sortBy: "updated",
        order: "desc",
      });
      expect(
        listed.sessions.find((s: any) => s.id === SESSIONS.alpha).archived
      ).toBe(true);
    });

    it("refuses to archive the same session twice", async () => {
      const output = await run("session_archive", { sessionId: SESSIONS.alpha });

      expect(output.success).toBe(false);
      expect(output.error).toContain("already archived");
    });

    it("refuses to unarchive an unknown session", async () => {
      const output = await run("session_unarchive", { sessionId: UNKNOWN });

      expect(output.success).toBe(false);
      expect(output.error).toContain("Session not found");
    });

    it("refuses to unarchive a session that is not archived", async () => {
      const output = await run("session_unarchive", { sessionId: SESSIONS.child });

      expect(output.success).toBe(false);
      expect(output.error).toContain("not archived");
    });

    it("cannot unarchive what OpenCode archived", async () => {
      const output = await run("session_unarchive", { sessionId: DELTA });

      expect(output.success).toBe(false);
      expect(output.error).toContain("archived by OpenCode");
    });

    it("restores a plugin-archived session", async () => {
      const output = await run("session_unarchive", { sessionId: SESSIONS.alpha });

      expect(output.success).toBe(true);
      expect(new Date(output.restoredAt).toISOString()).toBe(output.restoredAt);
      expect(readIndex().records[SESSIONS.alpha]).toBeUndefined();
    });
  });

  describe("session_export", () => {
    const exportSession = (sessionId: string, overrides: Record<string, unknown> = {}) =>
      run("session_export", {
        sessionId,
        format: "markdown",
        includeMetadata: true,
        ...overrides,
      });

    it("exports markdown with metadata and both roles", async () => {
      const output = await exportSession(SESSIONS.alpha);

      expect(output.success).toBe(true);
      expect(output.format).toBe("markdown");
      expect(output.content).toContain(`# ${TITLES.alpha}`);
      expect(output.content).toContain(`**Session ID:** \`${SESSIONS.alpha}\``);
      expect(output.content).toContain("**User**");
      expect(output.content).toContain("Please implement the sqlite driver");
      expect(output.content).toContain("**Assistant**");
      // Multiple text parts of one message are joined with a newline.
      expect(output.content).toContain("Done: driver added\nwith a node:sqlite fallback");
    });

    it("omits metadata when asked", async () => {
      const output = await exportSession(SESSIONS.alpha, { includeMetadata: false });

      expect(output.content).not.toContain(`# ${TITLES.alpha}`);
      expect(output.content.startsWith("**User**")).toBe(true);
    });

    it("exports json with metadata and messages", async () => {
      const output = await exportSession(SESSIONS.alpha, { format: "json" });

      expect(output.format).toBe("json");
      const parsed = JSON.parse(output.content);
      expect(parsed.metadata.id).toBe(SESSIONS.alpha);
      expect(parsed.metadata.messageCount).toBe(2);
      expect(parsed.messages).toHaveLength(2);
      expect(parsed.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    });

    it("exports an empty session", async () => {
      const output = await exportSession(DELTA, { format: "json" });

      expect(output.success).toBe(true);
      expect(JSON.parse(output.content).messages).toEqual([]);
    });

    it("fails on an unknown session", async () => {
      const output = await exportSession(UNKNOWN);

      expect(output.success).toBe(false);
      expect(output.error).toContain("Session not found");
    });
  });

  describe("session_analyze", () => {
    it("reads tokens and cost straight off the session row", async () => {
      const output = await run("session_analyze", { sessionId: SESSIONS.alpha });

      expect(output.success).toBe(true);
      expect(output.totalMessages).toBe(2);
      expect(output.tokens).toEqual({
        total: ALPHA_TOKENS.input + ALPHA_TOKENS.output + ALPHA_TOKENS.reasoning,
        input: ALPHA_TOKENS.input,
        output: ALPHA_TOKENS.output,
        reasoning: ALPHA_TOKENS.reasoning,
        cacheRead: ALPHA_TOKENS.cacheRead,
        cacheWrite: ALPHA_TOKENS.cacheWrite,
      });
      expect(output.cost).toBe("$1.2345");
    });

    it("counts tool parts instead of guessing from text", async () => {
      const output = await run("session_analyze", { sessionId: SESSIONS.alpha });

      expect(output.toolCalls).toBe(2);
      expect(output.toolsUsed).toEqual(["bash", "edit"]);
      expect(output.parts).toEqual({ text: 3, tool: 2, reasoning: 1 });
    });

    it("derives duration from first and last message", async () => {
      const output = await run("session_analyze", { sessionId: SESSIONS.alpha });

      expect(output.durationMs).toBe(60_000);
      expect(output.formattedReport).toContain("Tool Calls: 2");
      expect(output.formattedReport).toContain("Duration: 1m 0s");
    });

    it("handles a session with no messages", async () => {
      const output = await run("session_analyze", { sessionId: DELTA });

      expect(output.success).toBe(true);
      expect(output.toolCalls).toBe(0);
      expect(output.toolsUsed).toEqual([]);
      expect(output.durationMs).toBe(0);
      expect(output.cost).toBe("$0.0000");
    });

    it("fails on an unknown session", async () => {
      const output = await run("session_analyze", { sessionId: UNKNOWN });

      expect(output.success).toBe(false);
      expect(output.error).toContain("Session not found");
    });
  });

  describe("session_read_transcript", () => {
    it("returns the full transcript", async () => {
      const output = await run("session_read_transcript", {
        sessionId: SESSIONS.alpha,
      });

      expect(output.success).toBe(true);
      expect(output.messageCount).toBe(2);
      expect(output.transcript).toContain("[USER]");
      expect(output.transcript).toContain("[ASSISTANT]");
      expect(output.transcript).toContain("Done: driver added\nwith a node:sqlite fallback");
    });

    it("keeps only the last N messages when limited", async () => {
      const output = await run("session_read_transcript", {
        sessionId: SESSIONS.alpha,
        limit: 1,
      });

      expect(output.messageCount).toBe(1);
      expect(output.transcript.startsWith("[ASSISTANT]")).toBe(true);
      expect(output.transcript).not.toContain("[USER]");
    });

    it("returns an empty transcript for a session with no messages", async () => {
      const output = await run("session_read_transcript", {
        sessionId: DELTA,
      });

      expect(output.success).toBe(true);
      expect(output.messageCount).toBe(0);
      expect(output.transcript).toBe("");
    });

    it("fails on an unknown session", async () => {
      const output = await run("session_read_transcript", { sessionId: UNKNOWN });

      expect(output.success).toBe(false);
      expect(output.error).toContain("Session not found");
    });
  });

  describe("session_delete", () => {
    it("fails on an unknown session", async () => {
      const output = await run("session_delete", { sessionId: UNKNOWN, force: true });

      expect(output.success).toBe(false);
      expect(output.error).toContain("Session not found");
    });

    it("deletes through the SDK client and never writes to the database", async () => {
      const output = await run("session_delete", {
        sessionId: SESSIONS.beta,
        force: true,
      });

      expect(output.success).toBe(true);
      expect(output.sessionId).toBe(SESSIONS.beta);
      expect(output.message).toContain(SESSIONS.beta);
      expect(output.message).not.toContain("placeholder");
      expect(fixture.deleted).toContain(SESSIONS.beta);

      // D2: opencode.db is read-only for this plugin. OpenCode performs the
      // deletion server-side, so the fixture DB is left exactly as it was.
      const listed = await run("session_list", {
        limit: 20,
        offset: 0,
        sortBy: "updated",
        order: "desc",
      });
      expect(listed.total).toBe(4);
    });

    it("reports an SDK error", async () => {
      fixture.setDeleteResult({
        error: { name: "NotFoundError", data: { message: "session is busy" } },
      });

      try {
        const output = await run("session_delete", {
          sessionId: SESSIONS.child,
          force: true,
        });

        expect(output.success).toBe(false);
        expect(output.error).toContain("session is busy");
        expect(output.sessionId).toBe(SESSIONS.child);
      } finally {
        fixture.setDeleteResult({ data: true });
      }
    });

    it("refuses to delete without force and never reaches the SDK", async () => {
      const output = await run("session_delete", { sessionId: SESSIONS.alpha });

      expect(output.success).toBe(false);
      expect(output.error).toContain("force:true");
      expect(output.sessionId).toBe(SESSIONS.alpha);
      expect(fixture.deleted).not.toContain(SESSIONS.alpha);
    });

    it("fails when the SDK reports it did not delete", async () => {
      fixture.setDeleteResult({ data: false });

      try {
        const output = await run("session_delete", {
          sessionId: SESSIONS.child,
          force: true,
        });

        expect(output.success).toBe(false);
        expect(output.error).toContain("did not delete");
        expect(output.message).toBeUndefined();
      } finally {
        fixture.setDeleteResult({ data: true });
      }
    });

    it("fails when the SDK call rejects", async () => {
      fixture.setDeleteRejection(new Error("fetch failed"));

      try {
        const output = await run("session_delete", {
          sessionId: SESSIONS.child,
          force: true,
        });

        expect(output.success).toBe(false);
        expect(output.error).toContain("fetch failed");
        expect(output.sessionId).toBe(SESSIONS.child);
      } finally {
        fixture.setDeleteRejection(null);
      }
    });
  });

  describe("logging wiring", () => {
    it("logs plugin init and every tool invocation", async () => {
      await run("session_handoff", { title: "log check", prompt: "log check" });

      const messages = fixture.logs.map((entry) => entry.message);
      expect(messages).toContain("plugin initialised");
      expect(messages).toContain("tool session_handoff completed");
      expect(fixture.logs.every((entry) => entry.service === "session-manager")).toBe(
        true
      );
    });
  });
});
