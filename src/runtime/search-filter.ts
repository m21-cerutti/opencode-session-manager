/**
 * Search & filter driver: substring matching across session titles and text parts.
 *
 * Regex and fuzzy matching are NOT handled here (that's IMPL4 — a future task).
 * SQLite has no portable regex operator, so the DB layer only does LIKE.
 */

import { initDb } from "./db";
import type { Session } from "./types";
import { logError } from "./logger";

const SESSION_COLUMNS = `
  id, title, parent_id, project_id,
  time_created, time_updated, time_archived,
  cost, tokens_input, tokens_output, tokens_reasoning,
  (SELECT COUNT(*) FROM message m WHERE m.session_id = id) AS messageCount
`;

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
 * Search sessions by substring across session titles and text parts.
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
    const detail = error instanceof Error ? error.message : String(error);
    logError("search sessions failed", { query, limit, archived, projectId, detail });
    throw new Error(`Failed to search sessions: ${detail}`);
  }
}
