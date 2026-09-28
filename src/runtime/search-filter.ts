/**
 * Search & filter driver: substring matching across session titles and text parts.
 *
 * `scope` restricts the match target to `"title"`, `"content"` (text parts), or
 * `"both"` (default). `regex` (IMPL4) switches from SQL `LIKE` to a JavaScript
 * `RegExp` test: SQLite has no portable `REGEXP` operator and this project must
 * run identically on `better-sqlite3` and the `node:sqlite` fallback, so instead
 * of registering a custom SQL function (not guaranteed available on both
 * backends) candidates are fetched with the existing non-text filters and
 * matched in JS.
 */

import { initDb } from "./db";
import type { SqlDatabase } from "./sqlite";
import type { Session } from "./types";
import { logError } from "./logger";

const SESSION_COLUMNS = `
  id, title, parent_id, project_id,
  time_created, time_updated, time_archived,
  cost, tokens_input, tokens_output, tokens_reasoning,
  (SELECT COUNT(*) FROM message m WHERE m.session_id = id) AS messageCount
`;

type SearchScope = "title" | "content" | "both";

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

/**
 * LIKE-based match: the original (pre-IMPL4) implementation, now scope-aware.
 * `scope === "both"` produces the byte-identical query/behaviour of the
 * original implementation, preserving backward compatibility for existing
 * callers that don't pass `scope`.
 */
function searchSessionsLike(
  db: SqlDatabase,
  query: string,
  whereClause: string,
  conditionParams: unknown[],
  limit: number,
  scope: SearchScope
): { sessions: Session[]; matchCount: Map<string, number> } {
  const searchTerm = `%${query}%`;

  let matchClause: string;
  let matchParams: string[];

  if (scope === "title") {
    matchClause = "s.title LIKE ?";
    matchParams = [searchTerm];
  } else if (scope === "content") {
    matchClause = `EXISTS (SELECT 1 FROM part p
                              WHERE p.session_id = s.id
                                AND json_extract(p.data, '$.type') = 'text'
                                AND json_extract(p.data, '$.text') LIKE ?)`;
    matchParams = [searchTerm];
  } else {
    matchClause = `(s.title LIKE ?
                 OR EXISTS (SELECT 1 FROM part p
                              WHERE p.session_id = s.id
                                AND json_extract(p.data, '$.type') = 'text'
                                AND json_extract(p.data, '$.text') LIKE ?))`;
    matchParams = [searchTerm, searchTerm];
  }

  const rows = db
    .prepare(
      `SELECT ${SESSION_COLUMNS}
         FROM session s
        WHERE ${whereClause}
          AND ${matchClause}
        ORDER BY s.time_updated DESC
        LIMIT ?`
    )
    .all(...conditionParams, ...matchParams, limit) as SessionRow[];

  const matchCount = new Map<string, number>();

  if (scope === "title") {
    // Content wasn't searched, so there's nothing to count.
    for (const row of rows) {
      matchCount.set(row.id, 0);
    }
  } else {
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
  }

  return { sessions: rows.map(toSession), matchCount };
}

/**
 * Regex-based match (IMPL4). Fetches candidates using only the non-text
 * filters (`whereClause`), then tests `query` as a `RegExp` in JS against
 * title and/or content per `scope`. `limit` is applied after filtering,
 * keeping the `time_updated DESC` order.
 */
function searchSessionsRegex(
  db: SqlDatabase,
  query: string,
  whereClause: string,
  conditionParams: unknown[],
  limit: number,
  scope: SearchScope
): { sessions: Session[]; matchCount: Map<string, number> } {
  let re: RegExp;
  try {
    re = new RegExp(query);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid regex pattern "${query}": ${detail}`);
  }

  const rows = db
    .prepare(
      `SELECT ${SESSION_COLUMNS}
         FROM session s
        WHERE ${whereClause}
        ORDER BY s.time_updated DESC`
    )
    .all(...conditionParams) as SessionRow[];

  const partsStmt = db.prepare(
    `SELECT json_extract(data, '$.text') AS text
       FROM part
      WHERE session_id = ?
        AND json_extract(data, '$.type') = 'text'`
  );

  const matchCount = new Map<string, number>();
  const matched: SessionRow[] = [];

  for (const row of rows) {
    let contentMatches = 0;
    let isMatch = false;

    if ((scope === "title" || scope === "both") && row.title !== null && re.test(row.title)) {
      isMatch = true;
    }

    if (scope === "content" || scope === "both") {
      const parts = partsStmt.all(row.id) as { text: string | null }[];
      for (const part of parts) {
        if (part.text !== null && re.test(part.text)) {
          contentMatches++;
        }
      }
      if (contentMatches > 0) {
        isMatch = true;
      }
    }

    if (isMatch) {
      matchCount.set(row.id, contentMatches);
      matched.push(row);
    }

    if (matched.length >= limit) {
      // Stop scanning once enough matches were found, in time_updated DESC order.
      break;
    }
  }

  return { sessions: matched.map(toSession), matchCount };
}

/**
 * Search sessions by keyword (LIKE) or regex, restricted to `scope`
 * (`"title" | "content" | "both"`, default `"both"`).
 */
export function searchSessions(
  query: string,
  options?: {
    limit?: number;
    archived?: boolean;
    projectId?: string;
    regex?: boolean;
    scope?: SearchScope;
    /** Epoch ms, inclusive lower bound on `s.time_created`. */
    createdAfter?: number;
    /** Epoch ms, inclusive upper bound on `s.time_created`. */
    createdBefore?: number;
    /** Epoch ms, inclusive lower bound on `s.time_updated`. */
    updatedAfter?: number;
    /** Epoch ms, inclusive upper bound on `s.time_updated`. */
    updatedBefore?: number;
  }
): { sessions: Session[]; matchCount: Map<string, number> } {
  const db = initDb();
  const {
    limit = 100,
    archived,
    projectId,
    regex = false,
    scope = "both",
    createdAfter,
    createdBefore,
    updatedAfter,
    updatedBefore,
  } = options ?? {};

  const conditions: string[] = ["1=1"];
  const params: unknown[] = [];

  if (archived !== undefined) {
    conditions.push(archived ? "s.time_archived IS NOT NULL" : "s.time_archived IS NULL");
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

  try {
    return regex
      ? searchSessionsRegex(db, query, whereClause, params, limit, scope)
      : searchSessionsLike(db, query, whereClause, params, limit, scope);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logError("search sessions failed", {
      query,
      limit,
      archived,
      projectId,
      regex,
      scope,
      detail,
    });
    throw new Error(`Failed to search sessions: ${detail}`);
  }
}
