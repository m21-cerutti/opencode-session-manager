/**
 * Database driver: OpenCode session queries (N3).
 *
 * READ-ONLY. OpenCode owns this schema; the plugin never writes to it.
 * Mutations go through the CLI/SDK (`session_delete`) or the plugin's own JSON
 * archive index (`archive.ts`).
 *
 * Schema verified against OpenCode v1.18.31 (TODO.md Phase 2 "Ground truth"):
 * - session(id, title, parent_id, project_id, time_created, time_updated,
 *           time_archived, cost, tokens_input, tokens_output, tokens_reasoning,
 *           tokens_cache_read, tokens_cache_write, ...)
 * - message(id, session_id, time_created, time_updated, data JSON)
 *     data.role = "user" | "assistant"
 * - part(id, message_id, session_id, time_created, data JSON)
 *     data.type = "text" | "tool" | "reasoning" | "step-start" | ...
 *     data.text holds the text body when data.type = "text"
 *
 * All `time_*` columns are UNIX epoch MILLISECONDS (not seconds).
 * Cost and token counts are denormalized onto `session` — read them, never
 * recompute them from messages.
 */

import { dirname, resolve as resolvePath, sep } from "node:path";

import { assertSchema, getConfig } from "./config";
import { getGitCommonDir } from "./git";
import { logError, logInfo, logWarn } from "./logger";
import { openReadOnly, type SqlDatabase } from "./sqlite";
import type { ProjectSummary, Session, SessionMessage } from "./types";

let dbInstance: SqlDatabase | null = null;

/**
 * Inject a database handle, bypassing path detection.
 * Used by tests to point the runtime at a fixture database.
 * Pass `null` to clear.
 */
export function __setDb(db: SqlDatabase | null): void {
  dbInstance = db;
}

export function initDb(): SqlDatabase {
  if (dbInstance) {
    return dbInstance;
  }

  // `getConfig()` throws with the full probe list when nothing is found.
  const config = getConfig();
  const db = openReadOnly(config.dbPath);

  try {
    assertSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }

  dbInstance = db;
  logInfo("database ready", { path: db.path, driver: db.driver });
  return dbInstance;
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

function fail(action: string, error: unknown): never {
  const detail = error instanceof Error ? error.message : String(error);
  logError(`query failed: ${action}`, { detail });
  throw new Error(`Failed to ${action}: ${detail}`);
}

/** Raw shape returned by SESSION_COLUMNS. */
interface SessionRow {
  id: string;
  title: string | null;
  parent_id: string | null;
  project_id: string | null;
  time_created: number;
  time_updated: number;
  time_archived: number | null;
  cost: number | null;
  tokens_input: number | null;
  tokens_output: number | null;
  tokens_reasoning: number | null;
  messageCount: number;
}

/**
 * Shared projection. `s` must be the alias bound to `session`.
 */
const SESSION_COLUMNS = `
  s.id, s.title, s.parent_id, s.project_id,
  s.time_created, s.time_updated, s.time_archived,
  s.cost, s.tokens_input, s.tokens_output, s.tokens_reasoning,
  (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS messageCount
`;

function toSession(row: SessionRow): Session {
  const tokens =
    (row.tokens_input ?? 0) + (row.tokens_output ?? 0) + (row.tokens_reasoning ?? 0);

  return {
    id: row.id,
    title: row.title ?? "(untitled)",
    created: new Date(row.time_created).toISOString(),
    updated: new Date(row.time_updated).toISOString(),
    archived: row.time_archived !== null,
    timeArchived:
      row.time_archived !== null ? new Date(row.time_archived).toISOString() : undefined,
    projectId: row.project_id ?? undefined,
    parentId: row.parent_id ?? undefined,
    messageCount: row.messageCount,
    tokens,
    cost: row.cost ?? 0,
  };
}

const ORDER_FIELDS = {
  created: "s.time_created",
  updated: "s.time_updated",
  title: "s.title",
} as const;

/**
 * The ONLY shapes a date boundary may take: a calendar date `YYYY-MM-DD`,
 * optionally followed by `T` + `HH:MM`, optional `:SS`, optional fractional
 * seconds, and an optional `Z` / `±HH:MM` timezone designator.
 *
 * Deliberately a WHITELIST, not a blacklist — see `parseDateBoundary`.
 */
const ISO_DATE_BOUNDARY =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/;

/**
 * Parse an ISO 8601 date or date-time string into epoch milliseconds, for
 * comparison against the `time_created` / `time_updated` columns (both
 * already epoch ms — see module header).
 *
 * Timezone determinism is the whole point of this helper: the same argument
 * must select the same sessions on every machine. Three rules get it there.
 *
 * 1. **Non-ISO input is rejected, never repaired.** `Date.parse` only
 *    guarantees UTC-anchored behaviour for the ECMA-262 Date Time String
 *    Format; for anything else it falls back to an implementation-defined
 *    parser that reads the value as LOCAL time. On V8 that silently swallows
 *    `"2026-09-01 10:00:00"` (space instead of `T`), `"2026/09/01"` and
 *    `"Sep 1 2026"`, each landing on a different instant per host timezone.
 *    Normalizing the space-separated form alone would leave the rest of that
 *    class open, so `ISO_DATE_BOUNDARY` gates the value first and everything
 *    outside it throws — a loud, actionable error beats a window that looks
 *    right and is not.
 * 2. **No timezone designator means UTC.** `Date.parse` already reads a bare
 *    date (`"2026-09-01"`) as UTC midnight, but reads a date-time with no
 *    offset (`"2026-09-01T10:00:00"`) as LOCAL, so a trailing `Z` is appended
 *    in that one case. Values that already carry `Z` / `z` / `±HH:MM` are
 *    passed through untouched, offset included.
 * 3. **The calendar date must exist, not just look right.** `ISO_DATE_BOUNDARY`
 *    only checks digit SHAPE, and `Date.parse` silently rolls an out-of-range
 *    day into the next month (`"2026-02-30"` parses as `2026-03-02T00:00:00Z`)
 *    instead of failing — the same "loud error beats a wrong-looking window"
 *    problem as rule 1, one level down. The fix re-parses just the `YYYY-MM-DD`
 *    prefix of the input as UTC midnight and requires the result's own
 *    `YYYY-MM-DD` to round-trip back to that same prefix; a rollover changes
 *    the prefix, so it is caught. This check is deliberately done on the
 *    DATE PREFIX ALONE, never on the full parsed instant: a value carrying an
 *    explicit offset (e.g. `"2026-02-15T01:00:00+02:00"`) legitimately
 *    resolves to a different UTC calendar day (`2026-02-14T23:00:00Z`), and
 *    checking the full instant would wrongly reject that — the prefix is the
 *    calendar date the caller WROTE, independent of what the offset later
 *    does to the instant.
 *
 * `argName` is used only to word the thrown error; callers (the tool layer)
 * pass the caller-facing arg name (`createdAfter`, `updatedBefore`, ...) so
 * the error names the exact offending argument.
 *
 * Throws on any unparsable `value` or nonexistent calendar date; never
 * returns `NaN`.
 */
export function parseDateBoundary(argName: string, value: string): number {
  const hasTime = value.includes("T");
  const hasDesignator = /(?:[Zz]|[+-]\d{2}:\d{2})$/.test(value);
  const shapeOk = ISO_DATE_BOUNDARY.test(value);

  const ms = shapeOk ? Date.parse(hasTime && !hasDesignator ? `${value}Z` : value) : Number.NaN;

  // Rule 3: the YYYY-MM-DD the caller wrote must survive a UTC-midnight
  // round trip. Short-circuited behind `shapeOk && !Number.isNaN(ms)` so
  // `datePrefix` is only ever built from digit-shape input that already
  // parsed — `new Date(NaN).toISOString()` throws, and a garbage prefix like
  // "not-a-dat" would parse to NaN here too, so this line never runs on it.
  const datePrefix = value.slice(0, 10);
  const validCalendarDate =
    shapeOk &&
    !Number.isNaN(ms) &&
    new Date(Date.parse(`${datePrefix}T00:00:00Z`)).toISOString().startsWith(datePrefix);

  if (!validCalendarDate) {
    throw new Error(
      `Invalid ${argName} "${value}": expected an ISO 8601 date or date-time string ` +
        `naming a REAL calendar date (e.g. "2026-09-01", "2026-09-01T10:00:00Z" or ` +
        `"2026-09-01T10:00:00+02:00"). The date and the time must be separated by "T", ` +
        `never a space, a value with no timezone designator is read as UTC, and an ` +
        `out-of-range calendar date such as "2026-02-30" or "2026-04-31" is rejected, ` +
        `never rolled into the next month.`
    );
  }
  return ms;
}

/**
 * List sessions with filters.
 */
export function listSessions(options: {
  archived?: boolean;
  projectId?: string;
  limit?: number;
  offset?: number;
  orderBy?: "created" | "updated" | "title";
  order?: "asc" | "desc";
  /**
   * Sessions archived by the plugin's own index (archive.ts). They carry no
   * `time_archived` flag in the DB, so the caller passes them in to keep the
   * archived/active filter honest. Kept as a parameter rather than an import
   * so this module never depends on the archive layer.
   */
  archivedIds?: string[];
  /** Epoch ms, inclusive lower bound on `s.time_created`. */
  createdAfter?: number;
  /** Epoch ms, inclusive upper bound on `s.time_created`. */
  createdBefore?: number;
  /** Epoch ms, inclusive lower bound on `s.time_updated`. */
  updatedAfter?: number;
  /** Epoch ms, inclusive upper bound on `s.time_updated`. */
  updatedBefore?: number;
}): { sessions: Session[]; total: number } {
  const db = initDb();
  const {
    archived,
    projectId,
    limit = 20,
    offset = 0,
    orderBy = "updated",
    order = "desc",
    archivedIds = [],
    createdAfter,
    createdBefore,
    updatedAfter,
    updatedBefore,
  } = options;

  const conditions: string[] = ["1=1"];
  const params: unknown[] = [];

  if (archived !== undefined) {
    const placeholders = archivedIds.map(() => "?").join(", ");
    if (archived) {
      conditions.push(
        archivedIds.length > 0
          ? `(s.time_archived IS NOT NULL OR s.id IN (${placeholders}))`
          : "s.time_archived IS NOT NULL"
      );
    } else {
      conditions.push(
        archivedIds.length > 0
          ? `(s.time_archived IS NULL AND s.id NOT IN (${placeholders}))`
          : "s.time_archived IS NULL"
      );
    }
    params.push(...archivedIds);
  }
  if (projectId !== undefined) {
    conditions.push("s.project_id = ?");
    params.push(projectId);
  }
  if (createdAfter !== undefined) {
    conditions.push("s.time_created >= ?");
    params.push(createdAfter);
  }
  if (createdBefore !== undefined) {
    conditions.push("s.time_created <= ?");
    params.push(createdBefore);
  }
  if (updatedAfter !== undefined) {
    conditions.push("s.time_updated >= ?");
    params.push(updatedAfter);
  }
  if (updatedBefore !== undefined) {
    conditions.push("s.time_updated <= ?");
    params.push(updatedBefore);
  }

  const whereClause = conditions.join(" AND ");
  const orderField = ORDER_FIELDS[orderBy] ?? ORDER_FIELDS.updated;
  const orderDir = order === "asc" ? "ASC" : "DESC";

  try {
    const countRow = db
      .prepare(`SELECT COUNT(*) AS count FROM session s WHERE ${whereClause}`)
      .get(...params) as { count: number } | undefined;

    const rows = db
      .prepare(
        `SELECT ${SESSION_COLUMNS}
         FROM session s
         WHERE ${whereClause}
         ORDER BY ${orderField} ${orderDir}
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as SessionRow[];

    return { sessions: rows.map(toSession), total: countRow?.count ?? 0 };
  } catch (error) {
    return fail("list sessions", error);
  }
}

/**
 * Get a single session by id.
 */
export function getSession(sessionId: string): Session | null {
  const db = initDb();

  try {
    const row = db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM session s WHERE s.id = ?`)
      .get(sessionId) as SessionRow | undefined;

    return row ? toSession(row) : null;
  } catch (error) {
    return fail("get session", error);
  }
}

/**
 * Direct child sessions of `sessionId` (chain tracking via `parent_id`).
 */
export function getChildSessions(sessionId: string): Session[] {
  const db = initDb();

  try {
    const rows = db
      .prepare(
        `SELECT ${SESSION_COLUMNS}
         FROM session s
         WHERE s.parent_id = ?
         ORDER BY s.time_created ASC`
      )
      .all(sessionId) as SessionRow[];

    return rows.map(toSession);
  } catch (error) {
    return fail("get child sessions", error);
  }
}

/**
 * Message text lives in `part` rows of type "text", one row per chunk.
 * Concatenate them in insertion order to rebuild the message body.
 */
const MESSAGE_TEXT = `
  (SELECT group_concat(json_extract(p.data, '$.text'), char(10))
     FROM part p
    WHERE p.message_id = m.id
      AND json_extract(p.data, '$.type') = 'text')
`;

/**
 * Get messages for a session, oldest first.
 */
export function getSessionMessages(sessionId: string): SessionMessage[] {
  const db = initDb();

  try {
    const rows = db
      .prepare(
        `SELECT m.id,
                m.session_id,
                m.time_created,
                json_extract(m.data, '$.role') AS role,
                ${MESSAGE_TEXT} AS content
           FROM message m
          WHERE m.session_id = ?
          ORDER BY m.time_created ASC, m.id ASC`
      )
      .all(sessionId) as Array<{
      id: string;
      session_id: string;
      time_created: number;
      role: string | null;
      content: string | null;
    }>;

    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      role: row.role === "user" ? "user" : "assistant",
      content: row.content ?? "",
      created: new Date(row.time_created).toISOString(),
    }));
  } catch (error) {
    return fail("get session messages", error);
  }
}

/**
 * Token and cost totals, read straight off `session` (D5).
 */
export function getSessionTokens(sessionId: string): {
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
} | null {
  const db = initDb();

  try {
    const row = db
      .prepare(
        `SELECT cost, tokens_input, tokens_output, tokens_reasoning,
                tokens_cache_read, tokens_cache_write
           FROM session WHERE id = ?`
      )
      .get(sessionId) as
      | {
          cost: number | null;
          tokens_input: number | null;
          tokens_output: number | null;
          tokens_reasoning: number | null;
          tokens_cache_read: number | null;
          tokens_cache_write: number | null;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      cost: row.cost ?? 0,
      input: row.tokens_input ?? 0,
      output: row.tokens_output ?? 0,
      reasoning: row.tokens_reasoning ?? 0,
      cacheRead: row.tokens_cache_read ?? 0,
      cacheWrite: row.tokens_cache_write ?? 0,
    };
  } catch (error) {
    return fail("get session tokens", error);
  }
}

/**
 * Count `part` rows per `data.type` for a session.
 * Drives tool-call counts in `metrics.ts` without heuristics.
 */
export function countPartTypes(sessionId: string): Record<string, number> {
  const db = initDb();

  try {
    const rows = db
      .prepare(
        `SELECT json_extract(p.data, '$.type') AS type, COUNT(*) AS count
           FROM part p
          WHERE p.session_id = ?
          GROUP BY type`
      )
      .all(sessionId) as Array<{ type: string | null; count: number }>;

    const result: Record<string, number> = {};
    for (const row of rows) {
      if (row.type) {
        result[row.type] = row.count;
      }
    }
    return result;
  } catch (error) {
    return fail("count part types", error);
  }
}

/**
 * Distinct tool names invoked in a session (`part.data.tool`).
 */
export function getToolNames(sessionId: string): string[] {
  const db = initDb();

  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT json_extract(p.data, '$.tool') AS tool
           FROM part p
          WHERE p.session_id = ?
            AND json_extract(p.data, '$.type') = 'tool'
            AND json_extract(p.data, '$.tool') IS NOT NULL
          ORDER BY tool`
      )
      .all(sessionId) as Array<{ tool: string | null }>;

    return rows.map((row) => row.tool).filter((tool): tool is string => Boolean(tool));
  } catch (error) {
    return fail("get tool names", error);
  }
}

/**
 * Search sessions by substring, across session titles and text parts.
 *
 * Regex and fuzzy matching are applied by the caller on top of this result —
 * SQLite has no portable regex operator, so the DB layer only does LIKE.
 */
export function searchSessions(
  query: string,
  options?: { limit?: number; archived?: boolean; projectId?: string }
): { sessions: Session[]; matchCount: Map<string, number> } {
  const db = initDb();
  const { limit = 100, archived, projectId } = options ?? {};

  const conditions: string[] = ["1=1"];
  const params: unknown[] = [];

  if (archived !== undefined) {
    conditions.push(archived ? "s.time_archived IS NOT NULL" : "s.time_archived IS NULL");
  }
  if (projectId !== undefined) {
    conditions.push("s.project_id = ?");
    params.push(projectId);
  }

  const searchTerm = `%${query}%`;
  const whereClause = conditions.join(" AND ");

  try {
    const rows = db
      .prepare(
        `SELECT ${SESSION_COLUMNS}
           FROM session s
          WHERE ${whereClause}
            AND (s.title LIKE ?
                 OR EXISTS (SELECT 1 FROM part p
                             WHERE p.session_id = s.id
                               AND json_extract(p.data, '$.type') = 'text'
                               AND json_extract(p.data, '$.text') LIKE ?))
          ORDER BY s.time_updated DESC
          LIMIT ?`
      )
      .all(...params, searchTerm, searchTerm, limit) as SessionRow[];

    const matchCount = new Map<string, number>();
    const countStmt = db.prepare(
      `SELECT COUNT(*) AS count
         FROM part p
        WHERE p.session_id = ?
          AND json_extract(p.data, '$.type') = 'text'
          AND json_extract(p.data, '$.text') LIKE ?`
    );

    for (const row of rows) {
      const counted = countStmt.get(row.id, searchTerm) as { count: number } | undefined;
      matchCount.set(row.id, counted?.count ?? 0);
    }

    return { sessions: rows.map(toSession), matchCount };
  } catch (error) {
    return fail("search sessions", error);
  }
}

/**
 * Normalize a filesystem path for comparison: resolve to an absolute path
 * (also handles `project.worktree` rows that use forward slashes on
 * Windows — `path.resolve` accepts either separator and normalizes to the
 * platform's own), strip a trailing separator, and lowercase. Lowercasing
 * makes the compare case-insensitive everywhere, matching Windows semantics
 * (the platform this plugin is primarily verified on); harmless on
 * case-sensitive filesystems since it is only used for equality checks here.
 */
export function normalizePathForCompare(path: string): string {
  const resolved = resolvePath(path);
  const trimmed = resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -sep.length) : resolved;
  return trimmed.toLowerCase();
}

/** Raw shape of a `project` row used by listProjects / getProjectIdForDirectory. */
interface ProjectRow {
  id: string;
  worktree: string;
  last_activity: number | null;
}

/**
 * Escape a raw substring for safe use inside a `LIKE ... ESCAPE '\'` pattern:
 * literal `%` and `_` in `value` must match themselves, never act as SQL
 * wildcards. The backslash itself is the escape character, so any backslash
 * already present in `value` (routine in Windows paths) is doubled FIRST —
 * before `%`/`_` are prefixed — so the two escaping passes never collide
 * (see `listProjects`'s `pathContains` handling for the worked examples this
 * was verified against).
 */
function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * List projects known to OpenCode, with each project's last activity derived
 * from its sessions (`project` has no last-activity column of its own — see
 * tmp/research_project_schema_and_sdk.md section 4).
 *
 * Sorted by last activity, most recent first; projects with no sessions
 * (`lastActivity: null`) sort last (SQLite's default NULL-ordering already
 * puts NULLs last under DESC, so no explicit NULLS LAST clause is needed).
 *
 * With no `options` (or none of the three fields set), returns EVERY project,
 * unfiltered and unpaginated — the shape every existing caller
 * (`resolveProjectScope`'s existence check, `session_handoff` /
 * `session_export`'s projectId->worktree lookup) relies on. `limit`/`offset`/
 * `pathContains` are opt-in, applied in SQL, and only the `session_list_projects`
 * tool passes them.
 *
 * `pathContains` is matched case-insensitively (both sides folded through
 * `LOWER()`) as a substring against `p.worktree`, via a parameterised
 * `LIKE ... ESCAPE '\'` — the value is never interpolated into the SQL text.
 *
 * `total` is the count of projects matching `pathContains` (or all projects,
 * when omitted), BEFORE `limit`/`offset` are applied.
 */
export function listProjects(options?: {
  limit?: number;
  offset?: number;
  pathContains?: string;
}): { projects: ProjectSummary[]; total: number } {
  const db = initDb();
  const { limit, offset, pathContains } = options ?? {};

  const conditions: string[] = ["1=1"];
  const params: unknown[] = [];

  if (pathContains !== undefined) {
    conditions.push("LOWER(p.worktree) LIKE LOWER(?) ESCAPE '\\'");
    params.push(`%${escapeLikePattern(pathContains)}%`);
  }

  const whereClause = conditions.join(" AND ");

  try {
    const countRow = db
      .prepare(`SELECT COUNT(*) AS count FROM project p WHERE ${whereClause}`)
      .get(...params) as { count: number } | undefined;

    let sql = `SELECT p.id, p.worktree, MAX(s.time_updated) AS last_activity
                 FROM project p
            LEFT JOIN session s ON s.project_id = p.id
                WHERE ${whereClause}
             GROUP BY p.id
             ORDER BY last_activity DESC`;

    const queryParams: unknown[] = [...params];
    if (limit !== undefined) {
      sql += ` LIMIT ? OFFSET ?`;
      queryParams.push(limit, offset ?? 0);
    }

    const rows = db.prepare(sql).all(...queryParams) as ProjectRow[];

    return {
      projects: rows.map((row) => ({
        id: row.id,
        path: row.worktree,
        lastActivity: row.last_activity ?? null,
      })),
      total: countRow?.count ?? 0,
    };
  } catch (error) {
    return fail("list projects", error);
  }
}

/**
 * Per-handle cache of "does `project` have a `sandboxes` column?". Keyed by
 * the db handle (WeakMap) so a test swapping handles via `__setDb` never sees
 * a stale answer. The column is optional: older OpenCode versions lack it, so
 * it is deliberately NOT in `REQUIRED_COLUMNS` (config.ts drift guard).
 */
const sandboxesColumnCache = new WeakMap<SqlDatabase, boolean>();

function hasSandboxesColumn(db: SqlDatabase): boolean {
  const cached = sandboxesColumnCache.get(db);
  if (cached !== undefined) {
    return cached;
  }
  const rows = db.prepare(`PRAGMA table_info(project)`).all() as Array<{ name: string }>;
  const present = rows.some((row) => row.name === "sandboxes");
  sandboxesColumnCache.set(db, present);
  return present;
}

/**
 * Tolerant parse of `project.sandboxes` (TEXT JSON array of linked-worktree
 * paths). Anything that is not a JSON array of strings yields only the string
 * entries (or `[]` for null / malformed / non-array values); never throws.
 */
function parseSandboxes(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim() === "") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry !== "");
  } catch {
    return [];
  }
}

/**
 * Resolve the `project.id` that owns `directory`, or `null` when no project
 * matches. A directory belongs to a project when it equals the project's
 * `worktree` (main worktree) OR one of the entries of `project.sandboxes`
 * (linked git worktrees, which OpenCode records there instead of in
 * `worktree`). Comparison is path-normalized (see `normalizePathForCompare`)
 * so Windows path-separator/case differences between `directory` (as
 * OpenCode passes it to the plugin) and the stored values don't cause a
 * false miss.
 *
 * `sandboxes` is optional (older OpenCode lacks the column); when absent only
 * `worktree` is compared.
 *
 * Determinism and ambiguity. Rows are read `ORDER BY time_updated DESC, id`
 * (most recently updated project first, id as the stable tie-break), so the
 * same database always yields the same answer.
 * - `worktree` matches beat `sandboxes` matches. Several projects sharing the
 *   same `worktree` (duplicates): the first by that order wins, with a warning.
 * - With no `worktree` match, several DISTINCT projects may still list the
 *   directory in their `sandboxes`. That is resolved with git: the directory's
 *   common git dir (`getGitCommonDir`, `<main>/.git` for a linked worktree) is
 *   mapped to its parent, and the candidate whose normalized `worktree` equals
 *   that parent wins. If git cannot decide (not a repo, git missing or too old,
 *   no candidate matches), the first candidate by the order above is used and a
 *   warning is logged.
 */
export function getProjectIdForDirectory(directory: string): string | null {
  const db = initDb();

  try {
    const withSandboxes = hasSandboxesColumn(db);
    const rows = db
      .prepare(
        withSandboxes
          ? `SELECT id, worktree, sandboxes FROM project ORDER BY time_updated DESC, id`
          : `SELECT id, worktree FROM project ORDER BY time_updated DESC, id`
      )
      .all() as Array<{ id: string; worktree: string; sandboxes?: unknown }>;

    const target = normalizePathForCompare(directory);

    const worktreeMatches: string[] = [];
    const sandboxMatches: Array<{ id: string; worktree: string }> = [];
    for (const row of rows) {
      if (normalizePathForCompare(row.worktree) === target) {
        worktreeMatches.push(row.id);
        continue;
      }
      if (withSandboxes && parseSandboxes(row.sandboxes).some((entry) => normalizePathForCompare(entry) === target)) {
        sandboxMatches.push({ id: row.id, worktree: row.worktree });
      }
    }

    if (worktreeMatches.length > 0) {
      const distinct = [...new Set([...worktreeMatches, ...sandboxMatches.map((match) => match.id)])];
      if (distinct.length > 1) {
        logWarn("directory matches more than one project; using first worktree match", {
          directory,
          projectIds: distinct.join(", "),
          chosen: worktreeMatches[0],
        });
      }
      return worktreeMatches[0];
    }

    // Sandbox-only matches (deterministic order, duplicates collapsed).
    const candidates: Array<{ id: string; worktree: string }> = [];
    for (const match of sandboxMatches) {
      if (!candidates.some((candidate) => candidate.id === match.id)) {
        candidates.push(match);
      }
    }
    if (candidates.length === 0) {
      return null;
    }
    if (candidates.length === 1) {
      return candidates[0].id;
    }

    const commonDir = getGitCommonDir(directory);
    if (commonDir !== null) {
      const mainWorktree = normalizePathForCompare(dirname(commonDir));
      const byGit = candidates.find((candidate) => normalizePathForCompare(candidate.worktree) === mainWorktree);
      if (byGit) {
        return byGit.id;
      }
    }

    logWarn("directory is a sandbox of more than one project and git could not decide; using first", {
      directory,
      projectIds: candidates.map((candidate) => candidate.id).join(", "),
      chosen: candidates[0].id,
    });
    return candidates[0].id;
  } catch (error) {
    return fail("resolve project id for directory", error);
  }
}

/**
 * The project's main `worktree` path for `projectId`. Read-only single-row
 * lookup (no session aggregation, unlike `listProjects`). Three outcomes:
 * - `undefined`: no `project` row has that id;
 * - `null`: the row exists but its `worktree` is empty (or not a string);
 * - a non-empty string: the stored `worktree` path.
 */
export function getProjectWorktree(db: SqlDatabase, projectId: string): string | null | undefined {
  try {
    const row = db.prepare(`SELECT worktree FROM project WHERE id = ?`).get(projectId) as
      | { worktree: string | null }
      | undefined;
    if (!row) {
      return undefined;
    }
    return typeof row.worktree === "string" && row.worktree !== "" ? row.worktree : null;
  } catch (error) {
    return fail("resolve worktree for project id", error);
  }
}
