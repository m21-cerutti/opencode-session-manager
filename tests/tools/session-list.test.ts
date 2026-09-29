/**
 * Tests for session_list — real tool, real SQL, fixture database (N8).
 *
 * Replaces the former placeholder suite: the tool is now loaded from the
 * plugin itself and executed against a seeded fixture DB.
 *
 * This fixture deliberately does NOT register its directory as a project: the
 * unscoped fallback is what gives `session_list` the whole-database view these
 * listing/sorting/pagination assertions need. `session_list` keeps that
 * fallback by design (it only widens visibility) — the `sessionId`-scoped tools
 * do not, which is why the two archive calls below go through the runtime
 * helper instead of `session_archive`.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";

import { archiveSession, unarchiveSession } from "../../src/runtime/archive";
import { __setDb } from "../../src/runtime/db";
import {
  createFailingDb,
  createFixture,
  SESSIONS,
  TITLES,
  toolContext,
  type Fixture,
  type FixtureTool,
} from "./fixture";

interface ListedSession {
  id: string;
  title: string;
  created: string;
  updated: string;
  archived: boolean;
  messageCount: number;
  tokens: number;
  cost: string;
}

interface ListOutput {
  sessions: ListedSession[];
  total: number;
  truncated: boolean;
  error?: string;
}

/** session_list's zod defaults are applied by OpenCode, not by execute(). */
function listArgs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { limit: 20, offset: 0, sortBy: "updated", order: "desc", ...overrides };
}

describe("session_list tool", () => {
  let fixture: Fixture;
  let tool: FixtureTool;

  const list = async (overrides: Record<string, unknown> = {}): Promise<ListOutput> =>
    JSON.parse(await tool.execute(listArgs(overrides), toolContext(fixture))) as ListOutput;

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: false });
    tool = fixture.tools.session_list;
  });

  afterAll(() => {
    fixture.cleanup();
  });

  describe("registration", () => {
    it("is exposed by the plugin with a description", () => {
      expect(tool).toBeDefined();
      expect(tool.description).toContain("List");
      expect(typeof tool.execute).toBe("function");
    });

    it("declares its argument schema", () => {
      for (const key of ["archived", "limit", "offset", "sortBy", "order"]) {
        expect(tool.args).toHaveProperty(key);
      }
    });
  });

  describe("listing", () => {
    it("is running under the UNSCOPED fallback, deliberately", async () => {
      // This suite's whole-database expectations (total: 4 below) only hold
      // because the fixture directory matches no project row, so the tool
      // widens to every project and says so. If this ever stops being true the
      // counts here are meaningless, so assert the precondition itself.
      const output = (await list()) as ListOutput & { unscoped?: boolean };

      expect(output.unscoped).toBe(true);
    });

    it("returns every session, newest update first", async () => {
      const output = await list();

      expect(output.total).toBe(4);
      expect(output.sessions.map((s) => s.id)).toEqual([
        SESSIONS.beta,
        SESSIONS.alpha,
        SESSIONS.child,
        SESSIONS.gamma,
      ]);
    });

    it("maps rows onto the documented shape", async () => {
      const output = await list();
      const alpha = output.sessions.find((s) => s.id === SESSIONS.alpha);

      expect(alpha).toBeDefined();
      expect(alpha?.title).toBe(TITLES.alpha);
      expect(alpha?.messageCount).toBe(2);
      // tokens = input + output + reasoning (100 + 200 + 50)
      expect(alpha?.tokens).toBe(350);
      expect(alpha?.cost).toBe("1.2345");
      expect(alpha?.archived).toBe(false);
      expect(new Date(alpha?.created ?? "").toISOString()).toBe(alpha?.created);
    });

    it("reports zero cost and zero messages without crashing", async () => {
      const output = await list();
      const gamma = output.sessions.find((s) => s.id === SESSIONS.gamma);

      expect(gamma?.messageCount).toBe(0);
      expect(gamma?.tokens).toBe(0);
      expect(gamma?.cost).toBe("0.0000");
    });
  });

  describe("archived filter", () => {
    it("returns only OpenCode-archived sessions when archived is true", async () => {
      const output = await list({ archived: true });

      expect(output.total).toBe(1);
      expect(output.sessions[0].id).toBe(SESSIONS.gamma);
      expect(output.sessions[0].archived).toBe(true);
    });

    it("excludes archived sessions when archived is false", async () => {
      const output = await list({ archived: false });

      expect(output.total).toBe(3);
      expect(output.sessions.map((s) => s.id)).not.toContain(SESSIONS.gamma);
    });
  });

  describe("plugin-archived sessions", () => {
    // Straight at the archive index: `session_archive` is a sessionId-scoped
    // tool, so it (correctly) refuses to act while the current project is
    // unresolvable. What is under test here is how session_list READS the
    // index, not how the entry got there.
    //
    // The directory comes first and must be the SAME one `list()` calls from
    // (`toolContext(fixture)`), because the index is resolved per call from
    // `ToolContext.directory` — see CHANGELOG 0.4.0, Defect D.
    beforeAll(() => {
      archiveSession(fixture.directory, SESSIONS.beta, "list filter test");
    });

    afterAll(() => {
      unarchiveSession(fixture.directory, SESSIONS.beta);
    });

    it("counts index-archived sessions as archived", async () => {
      const output = await list({ archived: true });

      expect(output.sessions.map((s) => s.id).sort()).toEqual(
        [SESSIONS.beta, SESSIONS.gamma].sort()
      );
      expect(output.sessions.find((s) => s.id === SESSIONS.beta)?.archived).toBe(true);
    });

    it("drops index-archived sessions from the active list", async () => {
      const output = await list({ archived: false });

      expect(output.total).toBe(2);
      expect(output.sessions.map((s) => s.id)).not.toContain(SESSIONS.beta);
    });
  });

  describe("pagination", () => {
    it("honours limit and flags truncation", async () => {
      const output = await list({ limit: 2, offset: 0 });

      expect(output.sessions).toHaveLength(2);
      expect(output.total).toBe(4);
      expect(output.truncated).toBe(true);
    });

    it("honours offset and clears truncation on the last page", async () => {
      const output = await list({ limit: 2, offset: 2 });

      expect(output.sessions.map((s) => s.id)).toEqual([SESSIONS.child, SESSIONS.gamma]);
      expect(output.truncated).toBe(false);
    });
  });

  describe("sorting", () => {
    it("sorts by title ascending", async () => {
      const output = await list({ sortBy: "title", order: "asc" });

      expect(output.sessions.map((s) => s.title)).toEqual([
        TITLES.child,
        TITLES.alpha,
        TITLES.gamma,
        TITLES.beta,
      ]);
    });

    it("sorts by creation time descending", async () => {
      const output = await list({ sortBy: "created", order: "desc" });

      expect(output.sessions.map((s) => s.id)).toEqual([
        SESSIONS.child,
        SESSIONS.beta,
        SESSIONS.alpha,
        SESSIONS.gamma,
      ]);
    });
  });

  describe("error handling", () => {
    it("returns an error payload instead of throwing when the DB fails", async () => {
      __setDb(createFailingDb("database is locked"));

      try {
        const output = await list();

        expect(output.error).toContain("database is locked");
        expect(output.sessions).toEqual([]);
        expect(output.total).toBe(0);
      } finally {
        __setDb(fixture.db);
      }
    });

    it("recovers once the database handle is restored", async () => {
      const output = await list();

      expect(output.error).toBeUndefined();
      expect(output.total).toBe(4);
    });
  });
});
