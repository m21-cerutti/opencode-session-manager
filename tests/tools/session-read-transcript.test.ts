/**
 * `session_read_transcript` pagination (Phase 5a).
 *
 * Two modes, decided by whether `offset` is present:
 *
 *   offset omitted  -> `limit` = the LAST N messages (legacy behaviour)
 *   offset provided -> `slice(offset, limit ? offset + limit : undefined)`
 *
 * The suite seeds a 5-message session through a second connection on the
 * fixture DB, because the shared fixture's sessions have at most 2 messages —
 * too few to tell a head window from a tail window.
 *
 * `execute()` is called directly, so zod never runs on these args (OpenCode
 * validates them in production). The schema itself is therefore asserted
 * separately, straight off `tool.args`.
 */

import Database from "better-sqlite3";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFixture, PROJECTS, SESSIONS, toolContext, type Fixture } from "./fixture";

/** The seeded pager session: 5 messages, alternating roles, distinct bodies. */
const PAGER = "ses_pager";
const PAGER_TEXTS = ["M0-first", "M1-second", "M2-third", "M3-fourth", "M4-last"] as const;

/**
 * A message-less session in the CURRENT project. `SESSIONS.gamma` is also
 * empty but belongs to another project, so it cannot serve the "no messages"
 * case without also testing the scope guard.
 */
const EMPTY = "ses_empty_current";

function seedPagerSession(dbPath: string): void {
  const handle = new Database(dbPath);
  try {
    const insertSession = handle.prepare(
      `INSERT INTO session (id, parent_id, project_id, workspace_id, title,
                            time_created, time_updated, time_archived, cost,
                            tokens_input, tokens_output, tokens_reasoning,
                            tokens_cache_read, tokens_cache_write)
       VALUES (?, NULL, ?, NULL, ?, 0, 0, NULL, 0, 0, 0, 0, 0, 0)`
    );
    insertSession.run(PAGER, PROJECTS.main, "Pagination fixture");
    insertSession.run(EMPTY, PROJECTS.main, "Empty session");

    const insertMessage = handle.prepare(
      `INSERT INTO message (id, session_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?)`
    );
    const insertPart = handle.prepare(
      `INSERT INTO part (id, message_id, session_id, time_created, data)
       VALUES (?, ?, ?, ?, ?)`
    );

    PAGER_TEXTS.forEach((text, index) => {
      const messageId = `msg_pager_${index}`;
      const created = 1_000 + index * 1_000;
      insertMessage.run(
        messageId,
        PAGER,
        created,
        created,
        JSON.stringify({ role: index % 2 === 0 ? "user" : "assistant" })
      );
      insertPart.run(
        `prt_pager_${index}`,
        messageId,
        PAGER,
        created,
        JSON.stringify({ type: "text", text })
      );
    });
  } finally {
    handle.close();
  }
}

describe("session_read_transcript pagination", () => {
  let fixture: Fixture;

  const read = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_read_transcript.execute(args, toolContext(fixture)));

  /** Which of the seeded bodies the returned transcript contains, in order. */
  const bodies = (transcript: string): string[] =>
    PAGER_TEXTS.filter((text) => transcript.includes(text));

  beforeAll(async () => {
    fixture = await createFixture();
    seedPagerSession(fixture.dbPath);
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("legacy mode (no offset)", () => {
    it("returns every message when neither offset nor limit is given", async () => {
      const output = await read({ sessionId: PAGER });

      expect(output.success).toBe(true);
      expect(output.messageCount).toBe(5);
      expect(output.totalMessages).toBe(5);
      expect(output.offset).toBe(0);
      expect(bodies(output.transcript)).toEqual([...PAGER_TEXTS]);
    });

    it("keeps the LAST N messages, not the first N", async () => {
      const output = await read({ sessionId: PAGER, limit: 2 });

      expect(output.messageCount).toBe(2);
      expect(output.totalMessages).toBe(5);
      expect(output.offset).toBe(0);
      expect(bodies(output.transcript)).toEqual(["M3-fourth", "M4-last"]);
      expect(output.transcript).not.toContain("M0-first");
      expect(output.transcript).not.toContain("M2-third");
    });

    it("returns everything when the limit exceeds the message count", async () => {
      const output = await read({ sessionId: PAGER, limit: 50 });

      expect(output.messageCount).toBe(5);
      expect(bodies(output.transcript)).toEqual([...PAGER_TEXTS]);
    });
  });

  describe("offset mode", () => {
    it("returns from offset to the end when only offset is given", async () => {
      const output = await read({ sessionId: PAGER, offset: 1 });

      expect(output.messageCount).toBe(4);
      expect(output.totalMessages).toBe(5);
      expect(output.offset).toBe(1);
      expect(bodies(output.transcript)).toEqual([
        "M1-second",
        "M2-third",
        "M3-fourth",
        "M4-last",
      ]);
    });

    it("returns exactly the window for offset + limit", async () => {
      const output = await read({ sessionId: PAGER, offset: 1, limit: 2 });

      expect(output.messageCount).toBe(2);
      expect(output.totalMessages).toBe(5);
      expect(output.offset).toBe(1);
      expect(bodies(output.transcript)).toEqual(["M1-second", "M2-third"]);
    });

    it("offset 0 + limit returns the HEAD N — the mode switch", async () => {
      const head = await read({ sessionId: PAGER, offset: 0, limit: 2 });
      const tail = await read({ sessionId: PAGER, limit: 2 });

      expect(bodies(head.transcript)).toEqual(["M0-first", "M1-second"]);
      expect(bodies(tail.transcript)).toEqual(["M3-fourth", "M4-last"]);
      expect(head.offset).toBe(0);
      expect(head.messageCount).toBe(2);
    });

    it("clamps a window that runs past the end", async () => {
      const output = await read({ sessionId: PAGER, offset: 4, limit: 10 });

      expect(output.messageCount).toBe(1);
      expect(output.totalMessages).toBe(5);
      expect(bodies(output.transcript)).toEqual(["M4-last"]);
    });

    it("walks the whole session in windows without gaps or repeats", async () => {
      const seen: string[] = [];
      for (let offset = 0; offset < 5; offset += 2) {
        const page = await read({ sessionId: PAGER, offset, limit: 2 });
        expect(page.totalMessages).toBe(5);
        seen.push(...bodies(page.transcript));
      }

      expect(seen).toEqual([...PAGER_TEXTS]);
    });

    it("returns an empty transcript when offset equals the message count", async () => {
      const output = await read({ sessionId: PAGER, offset: 5 });

      expect(output.success).toBe(true);
      expect(output.messageCount).toBe(0);
      expect(output.transcript).toBe("");
      expect(output.totalMessages).toBe(5);
      expect(output.offset).toBe(5);
    });

    it("returns an empty transcript when offset is far beyond the end", async () => {
      const output = await read({ sessionId: PAGER, offset: 999, limit: 3 });

      expect(output.success).toBe(true);
      expect(output.messageCount).toBe(0);
      expect(output.transcript).toBe("");
      expect(output.totalMessages).toBe(5);
      expect(output.offset).toBe(999);
    });

    it("reports totalMessages 0 for a session with no messages", async () => {
      const output = await read({ sessionId: EMPTY, offset: 0, limit: 5 });

      expect(output.success).toBe(true);
      expect(output.totalMessages).toBe(0);
      expect(output.messageCount).toBe(0);
      expect(output.transcript).toBe("");
    });
  });

  describe("response shape", () => {
    it("reports totalMessages pre-slice in every mode", async () => {
      for (const args of [
        {},
        { limit: 1 },
        { offset: 0 },
        { offset: 2 },
        { offset: 1, limit: 1 },
        { offset: 99 },
      ]) {
        const output = await read({ sessionId: PAGER, ...args });
        expect(output.totalMessages, JSON.stringify(args)).toBe(5);
      }
    });

    it("echoes offset 0 when the argument is omitted", async () => {
      const output = await read({ sessionId: PAGER, limit: 1 });

      expect(output.offset).toBe(0);
    });

    it("fails on an unknown session before paginating anything", async () => {
      const output = await read({ sessionId: "ses_does_not_exist", offset: 0 });

      expect(output.success).toBe(false);
      expect(output.error).toContain("Session not found");
      expect(output.totalMessages).toBeUndefined();
    });
  });

  describe("argument schema (zod, as declared on the tool)", () => {
    const schema = (name: string): { safeParse(value: unknown): { success: boolean } } =>
      fixture.tools.session_read_transcript.args[name] as {
        safeParse(value: unknown): { success: boolean };
      };

    it("rejects a negative offset", () => {
      expect(schema("offset").safeParse(-1).success).toBe(false);
    });

    it("rejects a fractional offset", () => {
      expect(schema("offset").safeParse(1.5).success).toBe(false);
    });

    it("accepts offset 0 and an omitted offset", () => {
      expect(schema("offset").safeParse(0).success).toBe(true);
      expect(schema("offset").safeParse(undefined).success).toBe(true);
    });

    it("rejects limit 0 and a negative limit", () => {
      expect(schema("limit").safeParse(0).success).toBe(false);
      expect(schema("limit").safeParse(-3).success).toBe(false);
    });

    it("accepts a positive limit and an omitted limit", () => {
      expect(schema("limit").safeParse(1).success).toBe(true);
      expect(schema("limit").safeParse(undefined).success).toBe(true);
    });

    it("has no default for either field, so omission stays omitted", () => {
      // A zod default on `offset` would silently flip every legacy call into
      // offset mode — the one regression this pagination design must not have.
      expect(
        (schema("offset").safeParse(undefined) as { data?: unknown }).data
      ).toBeUndefined();
      expect(
        (schema("limit").safeParse(undefined) as { data?: unknown }).data
      ).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Scope gating (Phase 3a) still applies, pagination or not
// ---------------------------------------------------------------------------

describe("session_read_transcript refuses a foreign session by default", () => {
  let fixture: Fixture;

  const read = async (args: Record<string, unknown>): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools.session_read_transcript.execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("refuses a session of another project, with or without offset", async () => {
    for (const args of [{}, { offset: 0 }, { offset: 1, limit: 2 }]) {
      const output = await read({ sessionId: SESSIONS.gamma, ...args });

      expect(output.success, JSON.stringify(args)).toBe(false);
      expect(output.error).toContain(`Session ${SESSIONS.gamma} belongs to project`);
      expect(output.error).toContain("crossProject.tools.session_read_transcript");
      expect(output.transcript).toBeUndefined();
    }
  });

  it("still paginates a session of the current project", async () => {
    const output = await read({ sessionId: SESSIONS.alpha, offset: 1 });

    expect(output.success).toBe(true);
    expect(output.totalMessages).toBe(2);
    expect(output.messageCount).toBe(1);
    expect(output.transcript.startsWith("[ASSISTANT]")).toBe(true);
  });
});
