/**
 * REGRESSION — the host calls `execute` WITHOUT running the zod args schema
 * (0.4.0 Defect B).
 *
 * A declared `.default(20)` is documentation for the model, nothing more: the
 * value that actually arrives for an omitted argument is `undefined`. Live
 * proof: `session_list` with no args answered `truncated: false` against
 * `total: 524`, because `args.offset + args.limit` was `undefined + undefined`
 * = `NaN`, and `NaN < 524` is false. Every tool therefore resolves its own
 * effective values with `??` before using them.
 *
 * The old suite could not see this: every tool test either pre-parsed its args
 * through the schema (which DOES apply the defaults) or spelled out every
 * value. So the rule for this file is absolute:
 *
 *   NEVER build args through a zod schema, and never fill in a value the tool
 *   declares a default for. Pass the minimal object the host would pass.
 */

import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFixture, SESSIONS, toolContext, type Fixture } from "./fixture";

/** Epoch MILLISECONDS, like the real schema. */
const T0 = 1_700_000_000_000;

/** Substring shared by every bulk session's TITLE. */
const TOKEN = "BULKMATCH";

/**
 * How many bulk sessions to seed into the current project. Chosen to exceed
 * BOTH page defaults under test at once: `session_list`'s 20 and
 * `session_search`'s 50 — and, for search, to sit between 50 and
 * `searchSessions`' own 100, so a tool that forwards `undefined` returns MORE
 * than its own documented default instead of erroring.
 */
const BULK_COUNT = 60;

/** prj_main already owns alpha, beta and child. */
const BASE_MAIN_SESSIONS = 3;

/**
 * A session whose TITLE does not carry `TOKEN` but whose text part does, and
 * which is the most recently updated row in the project — so it lands first in
 * any search whose `scope` defaulted to `"both"`, and is absent from one that
 * silently defaulted to `"title"`.
 */
const CONTENT_ONLY = "ses_bulk_content";

/**
 * Seed `BULK_COUNT` extra sessions into the CURRENT project through a second
 * connection (the injected handle reads the same file), plus `CONTENT_ONLY`.
 */
function seedBulk(dbPath: string, projectId: string): void {
  const handle = new Database(dbPath);
  try {
    const insertSession = handle.prepare(
      `INSERT INTO session (id, parent_id, project_id, workspace_id, title,
                            time_created, time_updated, time_archived, cost,
                            tokens_input, tokens_output, tokens_reasoning,
                            tokens_cache_read, tokens_cache_write)
       VALUES (?, NULL, ?, NULL, ?, ?, ?, NULL, 0, 0, 0, 0, 0, 0)`
    );

    for (let index = 0; index < BULK_COUNT; index++) {
      const id = `ses_bulk_${String(index).padStart(3, "0")}`;
      insertSession.run(id, projectId, `${TOKEN} session ${index}`, T0, T0 + index);
    }

    // Newest update in the project, and a title that does NOT contain TOKEN.
    insertSession.run(
      CONTENT_ONLY,
      projectId,
      "Plain title, matching body",
      T0,
      T0 + 10_000_000
    );
    handle
      .prepare(
        `INSERT INTO message (id, session_id, time_created, time_updated, data)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run("msg_bulk_content", CONTENT_ONLY, T0, T0, JSON.stringify({ role: "user" }));
    handle
      .prepare(
        `INSERT INTO part (id, message_id, session_id, time_created, data)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        "prt_bulk_content",
        "msg_bulk_content",
        CONTENT_ONLY,
        T0,
        JSON.stringify({ type: "text", text: `body carries ${TOKEN} only` })
      );
  } finally {
    handle.close();
  }
}

/** Every session prj_main owns after `seedBulk`. */
const MAIN_TOTAL = BASE_MAIN_SESSIONS + BULK_COUNT + 1;

describe("omitted args (the host applies no zod defaults)", () => {
  let fixture: Fixture;

  /** Run a tool with a RAW args object — never schema-parsed. */
  const raw = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<Record<string, any>> =>
    JSON.parse(await fixture.tools[name].execute(args, toolContext(fixture)));

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
    seedBulk(fixture.dbPath, "prj_main");
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("session_list", () => {
    it("pages at 20 and reports truncated:true with no limit/offset at all", async () => {
      // THE live bug: `undefined + undefined < total` is `NaN < total`, i.e.
      // false, so the caller was told the (heavily truncated) page was whole.
      const output = await raw("session_list", {});

      expect(output.total).toBe(MAIN_TOTAL);
      expect(output.sessions).toHaveLength(20);
      expect(output.truncated).toBe(true);
    });

    it("reports truncated as a boolean, never a NaN comparison", async () => {
      const output = await raw("session_list", {});

      expect(typeof output.truncated).toBe("boolean");
    });

    it("behaves the same when limit/offset arrive as explicit undefined", async () => {
      // What a host that builds the object but drops unset keys actually sends.
      const output = await raw("session_list", { limit: undefined, offset: undefined });

      expect(output.sessions).toHaveLength(20);
      expect(output.truncated).toBe(true);
    });

    it("applies the default limit to a paged call that omits it", async () => {
      const output = await raw("session_list", { offset: 40 });

      expect(output.sessions).toHaveLength(20);
      // 40 + 20 = 60 < 64 -> more remain.
      expect(output.truncated).toBe(true);
    });

    it("reports truncated:false once the page covers the whole result", async () => {
      const output = await raw("session_list", { limit: 1000 });

      expect(output.sessions).toHaveLength(MAIN_TOTAL);
      expect(output.truncated).toBe(false);
    });

    it("still sorts by updated desc with sortBy/order omitted", async () => {
      // `sortBy`/`order` are deliberately left without a `??` fallback: the
      // runtime default in `listSessions` is identical ("updated"/"desc"), so
      // `undefined` resolves to the documented behaviour. This test is the
      // proof of that claim.
      const output = await raw("session_list", {});
      const updated = output.sessions.map((s: any) => Date.parse(s.updated));

      expect(output.sessions[0].id).toBe(CONTENT_ONLY);
      for (let index = 1; index < updated.length; index++) {
        expect(updated[index]).toBeLessThanOrEqual(updated[index - 1]);
      }
    });
  });

  describe("session_search", () => {
    it("caps at its OWN documented default of 50, not searchSessions' 100", async () => {
      // The second live bug in the same class: the schema documented 50 while
      // `searchSessions`' runtime default was 100, so an omitted limit quietly
      // returned up to 100 rows. 61 rows match here, so the old code returned
      // 61 and the new one returns exactly 50.
      const output = await raw("session_search", { query: TOKEN });

      expect(output.sessions).toHaveLength(50);
      expect(output.totalSessions).toBe(50);
    });

    it("proves the cap is a cap: an explicit higher limit returns more", async () => {
      const output = await raw("session_search", { query: TOKEN, limit: 100 });

      expect(output.sessions.length).toBeGreaterThan(50);
      expect(output.sessions).toHaveLength(BULK_COUNT + 1);
    });

    it("still searches title AND content with scope/regex omitted", async () => {
      // `scope`/`regex` are the other deliberately-untouched pair: their
      // runtime defaults ("both"/false) match the declared ones.
      const output = await raw("session_search", { query: TOKEN });

      expect(output.sessions[0].id).toBe(CONTENT_ONLY);
      expect(output.sessions[0].matchCount).toBe(1);
    });
  });

  describe("session_export", () => {
    it("echoes format:\"markdown\" instead of undefined when format is omitted", async () => {
      // The old response carried `format: undefined`.
      const output = await raw("session_export", { sessionId: SESSIONS.alpha });

      expect(output.success).toBe(true);
      expect(output.format).toBe("markdown");
    });

    it("never drops the format key from a successful response", async () => {
      // `JSON.stringify` omits an `undefined` value entirely, so the old
      // response had no `format` key at all — a field that lied by omission.
      const output = await raw("session_export", { sessionId: SESSIONS.alpha });

      expect(Object.keys(output)).toContain("format");
      expect(output.format).not.toBeUndefined();
    });

    it("echoes a format that matches the file it actually wrote", async () => {
      const omitted = await raw("session_export", { sessionId: SESSIONS.alpha });
      const explicit = await raw("session_export", {
        sessionId: SESSIONS.alpha,
        format: "json",
      });

      // The invariant, both ways: the reported format is the written one.
      const extensionFor = (format: string): string =>
        format === "json" ? ".json" : ".md";

      expect(omitted.path.endsWith(extensionFor(omitted.format))).toBe(true);
      expect(omitted.format).toBe("markdown");
      expect(explicit.path.endsWith(extensionFor(explicit.format))).toBe(true);
    });

    it("still honours an explicit json format", async () => {
      const output = await raw("session_export", {
        sessionId: SESSIONS.alpha,
        format: "json",
      });

      expect(output.format).toBe("json");
      expect(output.path.endsWith(".json")).toBe(true);
    });

    it("still includes metadata with includeMetadata omitted", async () => {
      // `includeMetadata` is deliberately left without a `??`: `transcript.ts`
      // defaults it to true itself.
      const output = await raw("session_export", { sessionId: SESSIONS.alpha });

      expect(output.content).toContain("**Session ID:**");
    });
  });

  describe("session_delete", () => {
    it("still refuses when force is omitted entirely", async () => {
      // `force` needs no fallback: the check is `!== true`, which `undefined`
      // fails closed on.
      const output = await raw("session_delete", { sessionId: SESSIONS.alpha });

      expect(output.success).toBe(false);
      expect(output.error).toContain("pass force:true");
      expect(fixture.deleted).toEqual([]);
    });
  });

  describe("the declared defaults are documentation only", () => {
    /**
     * Each entry: the tool, the arg that declares a zod `.default()`, and the
     * value that default would produce IF anything ran the schema.
     *
     * This test exists so nobody "simplifies" the `??` fallbacks away after
     * reading the schema: it asserts the declared defaults still exist (they
     * are what the model sees) while the behavioural tests above assert the
     * runtime fallbacks are what make an omitted arg work. Both halves must
     * hold; neither implies the other.
     */
    const DECLARED: Array<[tool: string, arg: string, value: unknown]> = [
      ["session_list", "limit", 20],
      ["session_list", "offset", 0],
      ["session_search", "limit", 50],
      ["session_export", "format", "markdown"],
      ["session_list_projects", "limit", 50],
      ["session_list_projects", "offset", 0],
    ];

    it.each(DECLARED)("%s.%s declares a schema default of %s", (name, arg, value) => {
      const schema = fixture.tools[name].args[arg] as { parse(input: unknown): unknown };

      expect(schema.parse(undefined)).toBe(value);
    });

    it("but execute() is reached with those args still undefined", async () => {
      // Proof that nothing between the host and `execute` ran the schema: the
      // raw object below has no `limit` key at all, and the tool still has to
      // produce a 20-row page. If a future host DID apply the defaults, this
      // test keeps passing — the `??` fallbacks are then merely redundant, and
      // the pair of tests documents why they stay.
      const output = await raw("session_list", {});

      expect(output.sessions).toHaveLength(20);
      expect(output.truncated).toBe(true);
    });
  });
});
