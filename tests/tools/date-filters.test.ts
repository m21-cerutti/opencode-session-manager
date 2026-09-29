/**
 * Date-range filtering on `session_list` and `session_search`, plus the
 * `parseDateBoundary` helper they both go through.
 *
 * Its own file on purpose. The coverage here needs sessions with KNOWN,
 * widely-spread `time_created` / `time_updated` values, and seeding those into
 * the shared fixture would break the exact-membership assertions the existing
 * suites already make (`session-list.test.ts` asserts `total === 4` and a fixed
 * id ordering; `project-scope.test.ts` asserts fixed search results). A
 * separate file gets its own throwaway fixture DB, so the extra rows are
 * invisible to every other suite.
 *
 * The fixture DOES register its directory as `PROJECTS.main` (the default), so
 * the current project resolves and the project filter is really applied — that
 * is what makes the "a date window must not leak another project's sessions"
 * assertions meaningful.
 *
 * As everywhere in `tests/`, the real `opencode.db` is never opened and
 * HOME/USERPROFILE are redirected by `createFixture` (see fixture.ts).
 */

import Database from "better-sqlite3";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { __setDb, parseDateBoundary } from "../../src/runtime/db";
import {
  createFailingDb,
  createFixture,
  PROJECTS,
  SESSIONS,
  toolContext,
  type Fixture,
  type FixtureTool,
} from "./fixture";

// ---------------------------------------------------------------------------
// Seeded timestamps
// ---------------------------------------------------------------------------

/**
 * Every boundary in this file is built from `Date.UTC(...)`, never from a
 * parsed string, so the EXPECTED values are anchored to UTC by construction
 * and cannot drift with the host timezone. The ISO strings handed to the tools
 * are then written out by hand next to them; the two agreeing is exactly the
 * "no timezone designator means UTC" contract under test.
 */
const TS = {
  d1: { created: Date.UTC(2026, 0, 10, 0, 0, 0), updated: Date.UTC(2026, 2, 1, 0, 0, 0) },
  d2: { created: Date.UTC(2026, 1, 15, 12, 0, 0), updated: Date.UTC(2026, 3, 1, 0, 0, 0) },
  arch: { created: Date.UTC(2026, 1, 20, 0, 0, 0), updated: Date.UTC(2026, 3, 5, 0, 0, 0) },
  d3: { created: Date.UTC(2026, 2, 20, 8, 30, 0), updated: Date.UTC(2026, 4, 10, 6, 0, 0) },
  d4: { created: Date.UTC(2026, 4, 1, 0, 0, 0), updated: Date.UTC(2026, 5, 1, 0, 0, 0) },
} as const;

const DATED = {
  d1: "ses_dated_1",
  d2: "ses_dated_2",
  d3: "ses_dated_3",
  d4: "ses_dated_4",
  /** `prj_main`, archived by OpenCode itself (`time_archived` set). */
  arch: "ses_dated_archived",
  /**
   * `prj_other`. Carries EXACTLY `d2`'s timestamps and matches the same search
   * token, so any date window that catches `d2` would catch this one too if
   * the project filter ever stopped composing with the date filter.
   */
  foreign: "ses_dated_foreign",
} as const;

/** The three pre-existing `prj_main` sessions, all seeded in 2023. */
const LEGACY = [SESSIONS.alpha, SESSIONS.beta, SESSIONS.child];

/** Every `prj_main` session, dated ones included. */
const ALL_MAIN = [...LEGACY, DATED.d1, DATED.d2, DATED.arch, DATED.d3, DATED.d4];

/** The five dated `prj_main` sessions, i.e. everything `datefilter` matches in scope. */
const ALL_DATED = [DATED.d1, DATED.d2, DATED.arch, DATED.d3, DATED.d4];

/** Shared search token. SQLite `LIKE` is case-insensitive for ASCII. */
const TOKEN = "datefilter";

/**
 * Add the dated sessions through a second connection; the injected handle
 * reads the same file (same trick as `seedDelta` in session-tools.test.ts).
 */
function seedDatedSessions(dbPath: string): void {
  const handle = new Database(dbPath);
  try {
    const insertSession = handle.prepare(
      `INSERT INTO session (id, parent_id, project_id, workspace_id, title,
                            time_created, time_updated, time_archived, cost,
                            tokens_input, tokens_output, tokens_reasoning,
                            tokens_cache_read, tokens_cache_write)
       VALUES (?, NULL, ?, NULL, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0)`
    );
    const insertMessage = handle.prepare(
      `INSERT INTO message (id, session_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?)`
    );
    const insertPart = handle.prepare(
      `INSERT INTO part (id, message_id, session_id, time_created, data)
       VALUES (?, ?, ?, ?, ?)`
    );

    const rows: Array<[string, string, string, number, number, number | null]> = [
      [DATED.d1, PROJECTS.main, "Datefilter session one", TS.d1.created, TS.d1.updated, null],
      [DATED.d2, PROJECTS.main, "Datefilter session two", TS.d2.created, TS.d2.updated, null],
      [DATED.d3, PROJECTS.main, "Datefilter session three", TS.d3.created, TS.d3.updated, null],
      [DATED.d4, PROJECTS.main, "Datefilter session four", TS.d4.created, TS.d4.updated, null],
      [
        DATED.arch,
        PROJECTS.main,
        "Datefilter session archived",
        TS.arch.created,
        TS.arch.updated,
        TS.arch.updated,
      ],
      [
        DATED.foreign,
        PROJECTS.other,
        "Datefilter session foreign",
        TS.d2.created,
        TS.d2.updated,
        null,
      ],
    ];

    for (const [id, projectId, title, created, updated, archived] of rows) {
      insertSession.run(id, projectId, title, created, updated, archived);
      insertMessage.run(`msg_${id}`, id, created, created, JSON.stringify({ role: "user" }));
      insertPart.run(
        `prt_${id}`,
        `msg_${id}`,
        id,
        created,
        JSON.stringify({ type: "text", text: `body of ${TOKEN} ${id}` })
      );
    }
  } finally {
    handle.close();
  }
}

// ---------------------------------------------------------------------------
// The exact error string the helper throws — pinned, not matched loosely.
// ---------------------------------------------------------------------------

function invalidBoundaryMessage(argName: string, value: string): string {
  return (
    `Invalid ${argName} "${value}": expected an ISO 8601 date or date-time string ` +
    `naming a REAL calendar date (e.g. "2026-09-01", "2026-09-01T10:00:00Z" or ` +
    `"2026-09-01T10:00:00+02:00"). The date and the time must be separated by "T", ` +
    `never a space, a value with no timezone designator is read as UTC, and an ` +
    `out-of-range calendar date such as "2026-02-30" or "2026-04-31" is rejected, ` +
    `never rolled into the next month.`
  );
}

/** Values that must NEVER reach `Date.parse`'s implementation-defined path. */
const REJECTED_VALUES = [
  "not-a-date",
  "",
  "2026-13-45",
  // GAP A: a space-separated date-time. V8 parses it as LOCAL time.
  "2026-09-01 10:00:00",
  // Same class, same reason: the legacy heuristic parser reads these as LOCAL.
  "2026/09/01",
  "Sep 1 2026",
  "01-09-2026",
  // ISO 8601 "basic" offset (no colon) — not in the ECMA-262 format either.
  "2026-09-01T10:00:00+0200",
  // GAP B: shape-valid, range-invalid. Date.parse silently rolls these into
  // the next month instead of failing — see parseDateBoundary rule 3.
  "2026-02-30",
  "2026-04-31",
  // 2026 is NOT a leap year; Feb 29 rolls into March 1.
  "2026-02-29",
  // June has 30 days.
  "2026-06-31",
];

// ---------------------------------------------------------------------------
// parseDateBoundary — the unit under everything else
// ---------------------------------------------------------------------------

/**
 * Whether this runtime honours a `process.env.TZ` reassignment. Node >= 16
 * does on every platform, but the probe is cheap and keeps the suite honest if
 * it ever runs somewhere that does not. Restored immediately either way.
 */
const ORIGINAL_TZ = process.env.TZ;

function restoreTz(): void {
  if (ORIGINAL_TZ === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = ORIGINAL_TZ;
  }
}

const TZ_SWITCHING_WORKS = ((): boolean => {
  const probe = Date.UTC(2026, 0, 10, 0, 0, 0);
  try {
    process.env.TZ = "Asia/Tokyo";
    const tokyo = new Date(probe).getHours();
    process.env.TZ = "America/Los_Angeles";
    return tokyo !== new Date(probe).getHours();
  } catch {
    return false;
  } finally {
    restoreTz();
  }
})();

describe("parseDateBoundary", () => {
  describe("accepted ISO 8601 shapes", () => {
    it("reads a bare date as UTC midnight", () => {
      expect(parseDateBoundary("createdAfter", "2026-09-01")).toBe(Date.UTC(2026, 8, 1, 0, 0, 0));
    });

    it("reads an explicit Z date-time as UTC", () => {
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00:00Z")).toBe(
        Date.UTC(2026, 8, 1, 10, 0, 0)
      );
    });

    it("accepts a lowercase z designator", () => {
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00:00z")).toBe(
        Date.UTC(2026, 8, 1, 10, 0, 0)
      );
    });

    it("applies a +HH:MM offset", () => {
      // 10:00 at UTC+02:00 is 08:00 UTC.
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00:00+02:00")).toBe(
        Date.UTC(2026, 8, 1, 8, 0, 0)
      );
    });

    it("applies a -HH:MM offset", () => {
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00:00-05:00")).toBe(
        Date.UTC(2026, 8, 1, 15, 0, 0)
      );
    });

    it("accepts hour:minute without seconds", () => {
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00")).toBe(
        Date.UTC(2026, 8, 1, 10, 0, 0)
      );
    });

    it("accepts fractional seconds", () => {
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00:00.123Z")).toBe(
        Date.UTC(2026, 8, 1, 10, 0, 0) + 123
      );
    });

    it("accepts a real leap day (2024-02-29) and resolves to the right instant", () => {
      expect(parseDateBoundary("createdAfter", "2024-02-29")).toBe(Date.UTC(2024, 1, 29, 0, 0, 0));
    });

    it("an offset that shifts the instant onto a DIFFERENT UTC calendar day is still accepted", () => {
      // The calendar-date check validates "2026-02-15" as WRITTEN, not the
      // instant the offset resolves to (2026-02-14T23:00:00Z).
      expect(parseDateBoundary("createdAfter", "2026-02-15T01:00:00+02:00")).toBe(
        Date.UTC(2026, 1, 14, 23, 0, 0)
      );
    });

    it("treats a date-time with NO timezone designator as UTC", () => {
      // The determinism rule. A local-time reading would differ from this on
      // every host whose offset is not zero.
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00:00")).toBe(
        Date.UTC(2026, 8, 1, 10, 0, 0)
      );
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00:00")).toBe(
        parseDateBoundary("createdAfter", "2026-09-01T10:00:00Z")
      );
    });
  });

  describe("rejected values", () => {
    for (const value of REJECTED_VALUES) {
      it(`throws the documented error for ${JSON.stringify(value)}`, () => {
        expect(() => parseDateBoundary("createdAfter", value)).toThrow(
          invalidBoundaryMessage("createdAfter", value)
        );
      });
    }

    it("names the offending argument in the message", () => {
      for (const argName of ["createdAfter", "createdBefore", "updatedAfter", "updatedBefore"]) {
        expect(() => parseDateBoundary(argName, "nope")).toThrow(
          invalidBoundaryMessage(argName, "nope")
        );
      }
    });

    it("GAP A: rejects a space-separated date-time instead of reading it as local time", () => {
      const spaced = "2026-09-01 10:00:00";

      // What V8 would have done: an instant that depends on the host offset.
      // It is only equal to the UTC reading on a UTC host, which is precisely
      // why the value is refused rather than repaired.
      expect(() => parseDateBoundary("createdAfter", spaced)).toThrow(
        invalidBoundaryMessage("createdAfter", spaced)
      );

      // The supported spelling of the same instant still works.
      expect(parseDateBoundary("createdAfter", "2026-09-01T10:00:00")).toBe(
        Date.UTC(2026, 8, 1, 10, 0, 0)
      );
    });

    it("says in the error text that the separator must be T and that bare values are UTC", () => {
      try {
        parseDateBoundary("createdAfter", "2026-09-01 10:00:00");
        expect.unreachable("should have thrown");
      } catch (error) {
        const message = (error as Error).message;
        expect(message).toContain('separated by "T", never a space');
        expect(message).toContain("no timezone designator is read as UTC");
      }
    });
  });

  /**
   * Timezone independence, proved two ways.
   *
   * The assertions above already pin every result to an explicitly computed
   * `Date.UTC(...)` value, which is the portable half of the proof: it holds
   * on any host, and a local-time reading would fail it anywhere the host
   * offset is non-zero.
   *
   * This block is the stronger half — the same inputs really are re-parsed
   * under three different `process.env.TZ` values and must not move. It only
   * runs where reassigning `process.env.TZ` actually takes effect (Node >= 16
   * everywhere, but the probe above decides rather than assumes). Vitest runs
   * the files inside one worker sequentially, and `afterAll` restores the
   * original value, so nothing leaks into another suite.
   */
  describe.runIf(TZ_SWITCHING_WORKS)("timezone independence", () => {
    afterAll(() => {
      restoreTz();
    });

    for (const zone of ["Asia/Tokyo", "America/Los_Angeles", "UTC"]) {
      it(`resolves the same instants under TZ=${zone}`, () => {
        process.env.TZ = zone;

        expect(parseDateBoundary("createdAfter", "2026-01-10")).toBe(Date.UTC(2026, 0, 10));
        expect(parseDateBoundary("createdAfter", "2026-01-10T00:00:00")).toBe(
          Date.UTC(2026, 0, 10)
        );
        expect(parseDateBoundary("createdAfter", "2026-01-10T00:00:00Z")).toBe(
          Date.UTC(2026, 0, 10)
        );
        expect(parseDateBoundary("createdAfter", "2026-02-15T14:00:00+02:00")).toBe(
          TS.d2.created
        );
      });
    }

    it("still refuses the space-separated form under a shifted TZ", () => {
      process.env.TZ = "Asia/Tokyo";
      expect(() => parseDateBoundary("createdAfter", "2026-01-10 00:00:00")).toThrow(
        invalidBoundaryMessage("createdAfter", "2026-01-10 00:00:00")
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Tool-level behaviour
// ---------------------------------------------------------------------------

interface ListOutput {
  sessions: Array<{ id: string; created: string; updated: string }>;
  total: number;
  truncated: boolean;
  error?: string;
}

interface SearchOutput {
  sessions: Array<{ id: string }>;
  totalSessions: number;
  query: string;
  error?: string;
}

describe("date-range filtering", () => {
  let fixture: Fixture;
  let listTool: FixtureTool;
  let searchTool: FixtureTool;

  /** `session_list`'s zod defaults are applied by OpenCode, not by execute(). */
  const list = async (overrides: Record<string, unknown> = {}): Promise<ListOutput> =>
    JSON.parse(
      await listTool.execute(
        { limit: 20, offset: 0, sortBy: "updated", order: "desc", ...overrides },
        toolContext(fixture)
      )
    ) as ListOutput;

  /** `session_search`'s zod defaults, likewise. */
  const search = async (
    overrides: Record<string, unknown> = {}
  ): Promise<SearchOutput> =>
    JSON.parse(
      await searchTool.execute(
        { query: TOKEN, regex: false, fuzzy: true, scope: "both", limit: 50, ...overrides },
        toolContext(fixture)
      )
    ) as SearchOutput;

  const idsOf = (output: { sessions: Array<{ id: string }> }): string[] =>
    output.sessions.map((s) => s.id).sort();

  const expectIds = (
    output: { sessions: Array<{ id: string }> },
    expected: readonly string[]
  ): void => {
    expect(idsOf(output)).toEqual([...expected].sort());
  };

  beforeAll(async () => {
    fixture = await createFixture();
    seedDatedSessions(fixture.dbPath);
    listTool = fixture.tools.session_list;
    searchTool = fixture.tools.session_search;
  });

  afterAll(() => {
    fixture.cleanup();
  });

  // -------------------------------------------------------------------------

  describe("fixture sanity", () => {
    it("seeded the dated sessions with the intended epoch values", () => {
      const rows = fixture.db
        .prepare(`SELECT id, time_created, time_updated FROM session WHERE id LIKE 'ses_dated_%'`)
        .all() as Array<{ id: string; time_created: number; time_updated: number }>;

      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(DATED.d1)).toMatchObject({
        time_created: TS.d1.created,
        time_updated: TS.d1.updated,
      });
      expect(byId.get(DATED.d4)).toMatchObject({
        time_created: TS.d4.created,
        time_updated: TS.d4.updated,
      });
      // The leak probe really does share d2's timestamps.
      expect(byId.get(DATED.foreign)).toMatchObject({
        time_created: TS.d2.created,
        time_updated: TS.d2.updated,
      });
    });
  });

  // -------------------------------------------------------------------------
  // session_list
  // -------------------------------------------------------------------------

  describe("session_list — one argument at a time", () => {
    it("createdAfter keeps only sessions created at or after the bound", async () => {
      expectIds(await list({ createdAfter: "2026-03-01" }), [DATED.d3, DATED.d4]);
    });

    it("createdBefore keeps only sessions created at or before the bound", async () => {
      expectIds(await list({ createdBefore: "2026-01-31" }), [...LEGACY, DATED.d1]);
    });

    it("updatedAfter keeps only sessions updated at or after the bound", async () => {
      expectIds(await list({ updatedAfter: "2026-05-01" }), [DATED.d3, DATED.d4]);
    });

    it("updatedBefore keeps only sessions updated at or before the bound", async () => {
      expectIds(await list({ updatedBefore: "2026-03-15" }), [...LEGACY, DATED.d1]);
    });
  });

  describe("session_list — bounds are INCLUSIVE", () => {
    it("createdAfter includes a session created exactly on the bound", async () => {
      expectIds(await list({ createdAfter: "2026-05-01T00:00:00Z" }), [DATED.d4]);
    });

    it("createdBefore includes a session created exactly on the bound", async () => {
      expectIds(await list({ createdBefore: "2026-01-10T00:00:00Z" }), [...LEGACY, DATED.d1]);
    });

    it("updatedAfter includes a session updated exactly on the bound", async () => {
      expectIds(await list({ updatedAfter: "2026-06-01T00:00:00Z" }), [DATED.d4]);
    });

    it("updatedBefore includes a session updated exactly on the bound", async () => {
      expectIds(await list({ updatedBefore: "2026-03-01T00:00:00Z" }), [...LEGACY, DATED.d1]);
    });

    it("one millisecond past the bound drops it again (createdAfter)", async () => {
      expectIds(await list({ createdAfter: "2026-05-01T00:00:00.001Z" }), []);
    });

    it("one millisecond past the bound drops it again (updatedBefore)", async () => {
      expectIds(await list({ updatedBefore: "2026-02-28T23:59:59.999Z" }), LEGACY);
    });
  });

  describe("session_list — combinations", () => {
    it("createdAfter + createdBefore forms a creation window", async () => {
      expectIds(await list({ createdAfter: "2026-02-01", createdBefore: "2026-03-31" }), [
        DATED.d2,
        DATED.arch,
        DATED.d3,
      ]);
    });

    it("updatedAfter + updatedBefore forms an update window", async () => {
      expectIds(await list({ updatedAfter: "2026-04-01", updatedBefore: "2026-05-31" }), [
        DATED.d2,
        DATED.arch,
        DATED.d3,
      ]);
    });

    it("all four compose as one AND", async () => {
      expectIds(
        await list({
          createdAfter: "2026-02-01",
          createdBefore: "2026-03-31",
          updatedAfter: "2026-04-02",
          updatedBefore: "2026-05-31",
        }),
        [DATED.arch, DATED.d3]
      );
    });

    it("a creation window composes with an independent update window", async () => {
      expectIds(
        await list({ createdBefore: "2026-02-28", updatedAfter: "2026-04-02" }),
        [DATED.arch]
      );
    });
  });

  describe("session_list — inverted range", () => {
    it("returns nothing, with no error, when createdAfter is past createdBefore", async () => {
      const output = await list({ createdAfter: "2026-06-01", createdBefore: "2026-01-01" });

      expect(output.error).toBeUndefined();
      expect(output.sessions).toEqual([]);
      expect(output.total).toBe(0);
      expect(output.truncated).toBe(false);
    });

    it("returns nothing, with no error, when updatedAfter is past updatedBefore", async () => {
      const output = await list({ updatedAfter: "2026-06-01", updatedBefore: "2026-01-01" });

      expect(output.error).toBeUndefined();
      expect(output.sessions).toEqual([]);
      expect(output.total).toBe(0);
    });
  });

  describe("session_list — input formats", () => {
    it("accepts a date-only bound", async () => {
      expectIds(await list({ createdAfter: "2026-02-15" }), [
        DATED.d2,
        DATED.arch,
        DATED.d3,
        DATED.d4,
      ]);
    });

    it("accepts a full ISO date-time with Z", async () => {
      expectIds(await list({ createdAfter: "2026-02-15T12:00:00Z" }), [
        DATED.d2,
        DATED.arch,
        DATED.d3,
        DATED.d4,
      ]);
    });

    it("accepts a full ISO date-time with a +HH:MM offset, and the offset really shifts the bound", async () => {
      // d2 was created at 2026-02-15T12:00:00Z.
      // `12:00:00Z` is the bound itself -> inclusive, d2 is IN.
      expect(idsOf(await list({ createdBefore: "2026-02-15T12:00:00Z" }))).toContain(DATED.d2);

      // `12:00:00+02:00` is 10:00:00Z, two hours EARLIER -> d2 falls on the
      // other side of the bound and drops out.
      const shifted = await list({ createdBefore: "2026-02-15T12:00:00+02:00" });
      expect(shifted.error).toBeUndefined();
      expect(idsOf(shifted)).not.toContain(DATED.d2);
      expectIds(shifted, [...LEGACY, DATED.d1]);
    });

    it("treats a bound with no timezone designator as UTC, not as host-local time", async () => {
      // Identical membership to the explicit-Z spelling. On any host whose
      // offset is not zero, a local-time reading would move the bound off
      // d2's exact creation instant and change this result.
      const bare = await list({ createdBefore: "2026-02-15T12:00:00" });
      const utc = await list({ createdBefore: "2026-02-15T12:00:00Z" });

      expect(idsOf(bare)).toEqual(idsOf(utc));
      expect(idsOf(bare)).toContain(DATED.d2);
    });
  });

  describe("session_list — interaction with the existing filters", () => {
    it("does NOT leak another project's session that sits inside the window", async () => {
      // Proof the row is really in range in the DATABASE...
      const inRange = (
        fixture.db
          .prepare(
            `SELECT id FROM session WHERE time_created >= ? AND time_created <= ? ORDER BY id`
          )
          .all(TS.d2.created, TS.d2.created) as Array<{ id: string }>
      ).map((r) => r.id);
      expect(inRange).toContain(DATED.d2);
      expect(inRange).toContain(DATED.foreign);

      // ...and that the tool still returns only the current project's half.
      const output = await list({
        createdAfter: "2026-02-15T12:00:00Z",
        createdBefore: "2026-02-15T12:00:00Z",
      });

      expectIds(output, [DATED.d2]);
      expect(output.total).toBe(1);
    });

    it("composes with archived: true", async () => {
      expectIds(
        await list({ archived: true, createdAfter: "2026-02-01", createdBefore: "2026-03-31" }),
        [DATED.arch]
      );
    });

    it("composes with archived: false", async () => {
      expectIds(
        await list({ archived: false, createdAfter: "2026-02-01", createdBefore: "2026-03-31" }),
        [DATED.d2, DATED.d3]
      );
    });

    it("reports the DATE-FILTERED total, not the unfiltered one", async () => {
      const unfiltered = await list({ limit: 50 });
      const filtered = await list({
        limit: 50,
        createdAfter: "2026-01-01",
        createdBefore: "2026-12-31",
      });

      expect(unfiltered.total).toBe(ALL_MAIN.length); // 8
      expect(filtered.total).toBe(ALL_DATED.length); // 5
      expectIds(filtered, ALL_DATED);
    });

    it("paginates inside the window and flags truncation from the filtered total", async () => {
      const page1 = await list({
        limit: 2,
        offset: 0,
        createdAfter: "2026-01-01",
        createdBefore: "2026-12-31",
      });

      expect(page1.total).toBe(5);
      expect(page1.sessions).toHaveLength(2);
      expect(page1.truncated).toBe(true);
      // updated DESC: d4 (2026-06-01) then d3 (2026-05-10).
      expect(page1.sessions.map((s) => s.id)).toEqual([DATED.d4, DATED.d3]);
    });

    it("clears truncation on the last page of the window", async () => {
      const last = await list({
        limit: 2,
        offset: 4,
        createdAfter: "2026-01-01",
        createdBefore: "2026-12-31",
      });

      expect(last.total).toBe(5);
      expect(last.sessions).toHaveLength(1);
      expect(last.truncated).toBe(false);
      expect(last.sessions[0].id).toBe(DATED.d1);
    });

    it("composes with offset paging without re-widening the window", async () => {
      const all = await list({
        limit: 50,
        createdAfter: "2026-02-01",
        createdBefore: "2026-03-31",
      });
      const paged = await list({
        limit: 50,
        offset: 1,
        createdAfter: "2026-02-01",
        createdBefore: "2026-03-31",
      });

      expect(all.total).toBe(3);
      expect(paged.total).toBe(3);
      expect(paged.sessions.map((s) => s.id)).toEqual(
        all.sessions.map((s) => s.id).slice(1)
      );
    });
  });

  describe("session_list — omitting the arguments changes nothing", () => {
    it("returns the full unfiltered list when no date argument is given", async () => {
      const output = await list({ limit: 50 });

      expect(output.error).toBeUndefined();
      expectIds(output, ALL_MAIN);
      expect(output.total).toBe(ALL_MAIN.length);
    });

    it("behaves identically when the four arguments are explicitly undefined", async () => {
      const omitted = await list({ limit: 50 });
      const explicit = await list({
        limit: 50,
        createdAfter: undefined,
        createdBefore: undefined,
        updatedAfter: undefined,
        updatedBefore: undefined,
      });

      expect(explicit.error).toBeUndefined();
      expect(idsOf(explicit)).toEqual(idsOf(omitted));
      expect(explicit.total).toBe(omitted.total);
    });
  });

  describe("session_list — invalid values", () => {
    for (const value of REJECTED_VALUES) {
      it(`returns the error payload for createdAfter=${JSON.stringify(value)}`, async () => {
        const output = await list({ createdAfter: value });

        expect(output.error).toBe(invalidBoundaryMessage("createdAfter", value));
        expect(output.sessions).toEqual([]);
        expect(output.total).toBe(0);
      });
    }

    it("reports the failing argument by name for each of the four", async () => {
      for (const argName of ["createdAfter", "createdBefore", "updatedAfter", "updatedBefore"]) {
        const output = await list({ [argName]: "not-a-date" });
        expect(output.error).toBe(invalidBoundaryMessage(argName, "not-a-date"));
      }
    });

    it("rejects before running ANY query", async () => {
      // A database whose every `prepare` throws a distinctive message. If the
      // tool reached the DB at all, that message — not the parse error — would
      // come back.
      __setDb(createFailingDb("QUERY-SHOULD-NOT-HAVE-RUN"));

      try {
        const output = await list({ createdAfter: "not-a-date" });

        expect(output.error).toBe(invalidBoundaryMessage("createdAfter", "not-a-date"));
        expect(output.error).not.toContain("QUERY-SHOULD-NOT-HAVE-RUN");
        expect(output.sessions).toEqual([]);
        expect(output.total).toBe(0);
      } finally {
        __setDb(fixture.db);
      }
    });

    it("rejects an out-of-range calendar date before running ANY query", async () => {
      __setDb(createFailingDb("QUERY-SHOULD-NOT-HAVE-RUN"));

      try {
        const output = await list({ createdAfter: "2026-02-30" });

        expect(output.error).toBe(invalidBoundaryMessage("createdAfter", "2026-02-30"));
        expect(output.error).not.toContain("QUERY-SHOULD-NOT-HAVE-RUN");
        expect(output.sessions).toEqual([]);
        expect(output.total).toBe(0);
      } finally {
        __setDb(fixture.db);
      }
    });

    it("recovers on the next valid call", async () => {
      const output = await list({ limit: 50, createdAfter: "2026-01-01" });

      expect(output.error).toBeUndefined();
      expectIds(output, ALL_DATED);
    });

    it("declares the four arguments as optional strings, so zod rejects a non-string", () => {
      for (const argName of ["createdAfter", "createdBefore", "updatedAfter", "updatedBefore"]) {
        const schema = listTool.args[argName] as {
          safeParse(value: unknown): { success: boolean };
        };

        expect(schema, argName).toBeDefined();
        expect(schema.safeParse(20260101).success, argName).toBe(false);
        expect(schema.safeParse(new Date()).success, argName).toBe(false);
        expect(schema.safeParse(null).success, argName).toBe(false);
        expect(schema.safeParse("2026-01-01").success, argName).toBe(true);
        expect(schema.safeParse(undefined).success, argName).toBe(true);
      }
    });
  });

  // -------------------------------------------------------------------------
  // session_search
  // -------------------------------------------------------------------------

  describe("session_search (LIKE path) — one argument at a time", () => {
    it("matches every dated session in scope when no date filter is given", async () => {
      const output = await search();

      expect(output.error).toBeUndefined();
      expectIds(output, ALL_DATED);
      expect(output.totalSessions).toBe(ALL_DATED.length);
    });

    it("createdAfter keeps only sessions created at or after the bound", async () => {
      expectIds(await search({ createdAfter: "2026-03-01" }), [DATED.d3, DATED.d4]);
    });

    it("createdBefore keeps only sessions created at or before the bound", async () => {
      expectIds(await search({ createdBefore: "2026-01-31" }), [DATED.d1]);
    });

    it("updatedAfter keeps only sessions updated at or after the bound", async () => {
      expectIds(await search({ updatedAfter: "2026-05-01" }), [DATED.d3, DATED.d4]);
    });

    it("updatedBefore keeps only sessions updated at or before the bound", async () => {
      expectIds(await search({ updatedBefore: "2026-03-15" }), [DATED.d1]);
    });
  });

  describe("session_search (LIKE path) — bounds are INCLUSIVE", () => {
    it("createdAfter includes a session created exactly on the bound", async () => {
      expectIds(await search({ createdAfter: "2026-05-01T00:00:00Z" }), [DATED.d4]);
    });

    it("createdBefore includes a session created exactly on the bound", async () => {
      expectIds(await search({ createdBefore: "2026-01-10T00:00:00Z" }), [DATED.d1]);
    });

    it("updatedAfter includes a session updated exactly on the bound", async () => {
      expectIds(await search({ updatedAfter: "2026-06-01T00:00:00Z" }), [DATED.d4]);
    });

    it("updatedBefore includes a session updated exactly on the bound", async () => {
      expectIds(await search({ updatedBefore: "2026-03-01T00:00:00Z" }), [DATED.d1]);
    });
  });

  describe("session_search (LIKE path) — combinations and formats", () => {
    it("createdAfter + createdBefore forms a creation window", async () => {
      expectIds(await search({ createdAfter: "2026-02-01", createdBefore: "2026-03-31" }), [
        DATED.d2,
        DATED.arch,
        DATED.d3,
      ]);
    });

    it("updatedAfter + updatedBefore forms an update window", async () => {
      expectIds(await search({ updatedAfter: "2026-04-01", updatedBefore: "2026-05-31" }), [
        DATED.d2,
        DATED.arch,
        DATED.d3,
      ]);
    });

    it("all four compose as one AND", async () => {
      expectIds(
        await search({
          createdAfter: "2026-02-01",
          createdBefore: "2026-03-31",
          updatedAfter: "2026-04-02",
          updatedBefore: "2026-05-31",
        }),
        [DATED.arch, DATED.d3]
      );
    });

    it("a creation window composes with an independent update window", async () => {
      expectIds(
        await search({ createdBefore: "2026-02-28", updatedAfter: "2026-04-02" }),
        [DATED.arch]
      );
    });

    it("accepts date-only, Z and +HH:MM forms, and the offset shifts the bound", async () => {
      expectIds(await search({ createdAfter: "2026-02-15" }), [
        DATED.d2,
        DATED.arch,
        DATED.d3,
        DATED.d4,
      ]);
      expect(idsOf(await search({ createdBefore: "2026-02-15T12:00:00Z" }))).toContain(DATED.d2);
      // 12:00+02:00 == 10:00Z, two hours before d2's creation instant.
      expectIds(await search({ createdBefore: "2026-02-15T12:00:00+02:00" }), [DATED.d1]);
    });

    it("treats a bound with no timezone designator as UTC", async () => {
      const bare = await search({ createdBefore: "2026-02-15T12:00:00" });
      const utc = await search({ createdBefore: "2026-02-15T12:00:00Z" });

      expect(idsOf(bare)).toEqual(idsOf(utc));
      expect(idsOf(bare)).toContain(DATED.d2);
    });

    it("returns nothing, with no error, for an inverted range", async () => {
      const output = await search({ createdAfter: "2026-06-01", createdBefore: "2026-01-01" });

      expect(output.error).toBeUndefined();
      expect(output.sessions).toEqual([]);
      expect(output.totalSessions).toBe(0);
      expect(output.query).toBe(TOKEN);
    });
  });

  describe("session_search (LIKE path) — interaction with the existing filters", () => {
    it("does NOT leak another project's matching session inside the window", async () => {
      const output = await search({
        createdAfter: "2026-02-15T12:00:00Z",
        createdBefore: "2026-02-15T12:00:00Z",
      });

      expectIds(output, [DATED.d2]);
      expect(idsOf(output)).not.toContain(DATED.foreign);
    });

    it("composes with limit", async () => {
      const output = await search({
        limit: 2,
        createdAfter: "2026-01-01",
        createdBefore: "2026-12-31",
      });

      expect(output.sessions).toHaveLength(2);
      // time_updated DESC: d4 (2026-06-01) then d3 (2026-05-10).
      expect(output.sessions.map((s) => s.id)).toEqual([DATED.d4, DATED.d3]);
    });

    it("composes with scope: title", async () => {
      expectIds(
        await search({ scope: "title", createdAfter: "2026-03-01" }),
        [DATED.d3, DATED.d4]
      );
    });

    it("composes with scope: content", async () => {
      expectIds(
        await search({ scope: "content", createdAfter: "2026-03-01" }),
        [DATED.d3, DATED.d4]
      );
    });
  });

  describe("session_search (regex path) — honours the same date filters", () => {
    const rx = (overrides: Record<string, unknown> = {}) =>
      search({ query: "[Dd]atefilter", regex: true, ...overrides });

    it("matches every dated session in scope without a date filter", async () => {
      const output = await rx();

      expect(output.error).toBeUndefined();
      expectIds(output, ALL_DATED);
    });

    it("applies createdAfter", async () => {
      expectIds(await rx({ createdAfter: "2026-03-01" }), [DATED.d3, DATED.d4]);
    });

    it("applies createdBefore", async () => {
      expectIds(await rx({ createdBefore: "2026-01-31" }), [DATED.d1]);
    });

    it("applies updatedAfter", async () => {
      expectIds(await rx({ updatedAfter: "2026-05-01" }), [DATED.d3, DATED.d4]);
    });

    it("applies updatedBefore", async () => {
      expectIds(await rx({ updatedBefore: "2026-03-15" }), [DATED.d1]);
    });

    it("keeps the bounds inclusive", async () => {
      expectIds(await rx({ createdAfter: "2026-05-01T00:00:00Z" }), [DATED.d4]);
      expectIds(await rx({ createdBefore: "2026-01-10T00:00:00Z" }), [DATED.d1]);
      expectIds(await rx({ updatedAfter: "2026-06-01T00:00:00Z" }), [DATED.d4]);
      expectIds(await rx({ updatedBefore: "2026-03-01T00:00:00Z" }), [DATED.d1]);
    });

    it("combines all four", async () => {
      expectIds(
        await rx({
          createdAfter: "2026-02-01",
          createdBefore: "2026-03-31",
          updatedAfter: "2026-04-02",
          updatedBefore: "2026-05-31",
        }),
        [DATED.arch, DATED.d3]
      );
    });

    it("returns nothing for an inverted range, without an error", async () => {
      const output = await rx({ createdAfter: "2026-06-01", createdBefore: "2026-01-01" });

      expect(output.error).toBeUndefined();
      expect(output.sessions).toEqual([]);
      expect(output.totalSessions).toBe(0);
    });

    it("does NOT leak another project's matching session inside the window", async () => {
      expectIds(
        await rx({
          createdAfter: "2026-02-15T12:00:00Z",
          createdBefore: "2026-02-15T12:00:00Z",
        }),
        [DATED.d2]
      );
    });

    it("treats a bound with no timezone designator as UTC", async () => {
      const bare = await rx({ createdBefore: "2026-02-15T12:00:00" });
      const utc = await rx({ createdBefore: "2026-02-15T12:00:00Z" });

      expect(idsOf(bare)).toEqual(idsOf(utc));
      expect(idsOf(bare)).toContain(DATED.d2);
    });
  });

  describe("session_search — invalid values", () => {
    for (const value of REJECTED_VALUES) {
      it(`returns the error payload for createdAfter=${JSON.stringify(value)}`, async () => {
        const output = await search({ createdAfter: value });

        expect(output.error).toBe(invalidBoundaryMessage("createdAfter", value));
        expect(output.sessions).toEqual([]);
        expect(output.query).toBe(TOKEN);
      });
    }

    it("reports the failing argument by name for each of the four", async () => {
      for (const argName of ["createdAfter", "createdBefore", "updatedAfter", "updatedBefore"]) {
        const output = await search({ [argName]: "2026-13-45" });
        expect(output.error).toBe(invalidBoundaryMessage(argName, "2026-13-45"));
      }
    });

    it("rejects before running ANY query", async () => {
      __setDb(createFailingDb("QUERY-SHOULD-NOT-HAVE-RUN"));

      try {
        const output = await search({ createdAfter: "2026-09-01 10:00:00" });

        expect(output.error).toBe(
          invalidBoundaryMessage("createdAfter", "2026-09-01 10:00:00")
        );
        expect(output.error).not.toContain("QUERY-SHOULD-NOT-HAVE-RUN");
        expect(output.sessions).toEqual([]);
      } finally {
        __setDb(fixture.db);
      }
    });

    it("rejects an out-of-range calendar date before running ANY query", async () => {
      __setDb(createFailingDb("QUERY-SHOULD-NOT-HAVE-RUN"));

      try {
        const output = await search({ createdAfter: "2026-04-31" });

        expect(output.error).toBe(invalidBoundaryMessage("createdAfter", "2026-04-31"));
        expect(output.error).not.toContain("QUERY-SHOULD-NOT-HAVE-RUN");
        expect(output.sessions).toEqual([]);
      } finally {
        __setDb(fixture.db);
      }
    });

    it("declares the four arguments as optional strings, so zod rejects a non-string", () => {
      for (const argName of ["createdAfter", "createdBefore", "updatedAfter", "updatedBefore"]) {
        const schema = searchTool.args[argName] as {
          safeParse(value: unknown): { success: boolean };
        };

        expect(schema, argName).toBeDefined();
        expect(schema.safeParse(20260101).success, argName).toBe(false);
        expect(schema.safeParse(null).success, argName).toBe(false);
        expect(schema.safeParse("2026-01-01").success, argName).toBe(true);
        expect(schema.safeParse(undefined).success, argName).toBe(true);
      }
    });
  });

  // -------------------------------------------------------------------------

  describe("tool descriptions", () => {
    it("session_list no longer advertises a role filter", () => {
      expect(listTool.description).not.toMatch(/\brole\b/i);
      expect(listTool.description).not.toMatch(/\bauthor/i);
      expect(listTool.description).toContain("date range");
    });

    it("no tool description claims role or message-author filtering", () => {
      for (const [name, tool] of Object.entries(fixture.tools)) {
        expect(tool.description, name).not.toMatch(/\brole\b/i);
        expect(tool.description, name).not.toMatch(/\bauthor/i);
      }
    });

    it("documents the inclusive UTC rule on all four arguments of both tools", () => {
      for (const [toolName, tool] of [
        ["session_list", listTool],
        ["session_search", searchTool],
      ] as const) {
        for (const argName of [
          "createdAfter",
          "createdBefore",
          "updatedAfter",
          "updatedBefore",
        ]) {
          const label = `${toolName}.${argName}`;
          const schema = tool.args[argName] as { description?: string };

          expect(schema, label).toBeDefined();
          expect(schema.description, label).toContain("inclusive");
          expect(schema.description, label).toContain("no timezone means UTC");
          expect(schema.description, label).toContain("ISO 8601");
        }
      }
    });
  });
});
