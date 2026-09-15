/**
 * Database driver: SQLite session queries (read-only from plugin perspective)
 *
 * Schema (OpenCode v1.2+):
 * - session: id, title, created_at, updated_at, time_archived, project_id, ...
 * - message: id, session_id, role, content, created_at, ...
 * - part: id, message_id, type, content, ... (for tool calls, reasoning, etc)
 *
 * NOTE: This module is designed to work with sqlite3 CLI or native bindings.
 * For development/testing, mock implementations are provided below.
 */

import { getConfig, validateDbExists } from "./config";
import type { Session, SessionMessage } from "./types";

// Mock database interface for development
interface MockDb {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
  };
  pragma(pragma: string): void;
  close(): void;
}

let dbInstance: MockDb | null = null;

export function initDb(): MockDb {
  if (dbInstance) {
    return dbInstance;
  }

  const config = getConfig();

  if (!validateDbExists(config.dbPath)) {
    throw new Error(
      `OpenCode database not found at ${config.dbPath}. Is OpenCode installed and initialized?`
    );
  }

  // TODO: Implement actual sqlite3 binding or use a Node.js sqlite library
  // For now, return a mock database instance
  dbInstance = createMockDb();
  return dbInstance;
}

/**
 * Create a mock database for development/testing
 */
function createMockDb(): MockDb {
  return {
    prepare: (sql: string) => ({
      get: () => undefined,
      all: () => [],
    }),
    pragma: () => {},
    close: () => {},
  };
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

/**
 * List sessions with filters
 */
export function listSessions(options: {
  archived?: boolean;
  limit?: number;
  offset?: number;
  orderBy?: "created" | "updated" | "title";
  order?: "asc" | "desc";
}): { sessions: Session[]; total: number } {
  const db = initDb();

  const { archived, limit = 20, offset = 0, orderBy = "updated", order = "desc" } = options;

  // Build WHERE clause
  let whereClause = "1=1";
  if (archived !== undefined) {
    whereClause += archived ? " AND time_archived IS NOT NULL" : " AND time_archived IS NULL";
  }

  // Build ORDER clause
  const orderField = orderBy === "created" ? "created_at" : orderBy === "title" ? "title" : "updated_at";
  const orderDir = order === "asc" ? "ASC" : "DESC";

  try {
    // Get total count
    const countStmt = db.prepare(`SELECT COUNT(*) as count FROM session WHERE ${whereClause}`);
    const { count } = countStmt.get() as { count: number };

    // Get paginated sessions
    const stmt = db.prepare(
      `SELECT 
        id, title, created_at, updated_at, time_archived, project_id,
        (SELECT COUNT(*) FROM message WHERE session_id = session.id) as messageCount,
        prompt_tokens as tokens,
        (prompt_tokens + completion_tokens) * 0.00001 as cost
       FROM session 
       WHERE ${whereClause}
       ORDER BY ${orderField} ${orderDir}
       LIMIT ? OFFSET ?`
    );

    const rows = stmt.all(limit, offset) as Array<{
      id: string;
      title: string;
      created_at: number; // unix timestamp
      updated_at: number;
      time_archived: number | null;
      project_id: string | null;
      messageCount: number;
      tokens: number;
      cost: number;
    }>;

    const sessions: Session[] = rows.map((row) => ({
      id: row.id,
      title: row.title,
      created: new Date(row.created_at * 1000).toISOString(),
      updated: new Date(row.updated_at * 1000).toISOString(),
      archived: row.time_archived !== null,
      projectId: row.project_id || undefined,
      messageCount: row.messageCount,
      tokens: row.tokens,
      cost: row.cost,
    }));

    return { sessions, total: count };
  } catch (error) {
    throw new Error(`Failed to list sessions: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Get session by ID
 */
export function getSession(sessionId: string): Session | null {
  const db = initDb();

  try {
    const stmt = db.prepare(
      `SELECT 
        id, title, created_at, updated_at, time_archived, project_id,
        (SELECT COUNT(*) FROM message WHERE session_id = session.id) as messageCount,
        prompt_tokens as tokens,
        (prompt_tokens + completion_tokens) * 0.00001 as cost
       FROM session WHERE id = ?`
    );

    const row = stmt.get(sessionId) as {
      id: string;
      title: string;
      created_at: number;
      updated_at: number;
      time_archived: number | null;
      project_id: string | null;
      messageCount: number;
      tokens: number;
      cost: number;
    } | undefined;

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      title: row.title,
      created: new Date(row.created_at * 1000).toISOString(),
      updated: new Date(row.updated_at * 1000).toISOString(),
      archived: row.time_archived !== null,
      projectId: row.project_id || undefined,
      messageCount: row.messageCount,
      tokens: row.tokens,
      cost: row.cost,
    };
  } catch (error) {
    throw new Error(`Failed to get session: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Get messages for a session
 */
export function getSessionMessages(sessionId: string): SessionMessage[] {
  const db = initDb();

  try {
    const stmt = db.prepare(
      `SELECT id, session_id, role, content, created_at 
       FROM message WHERE session_id = ? 
       ORDER BY created_at ASC`
    );

    const rows = stmt.all(sessionId) as Array<{
      id: string;
      session_id: string;
      role: "user" | "assistant";
      content: string;
      created_at: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      role: row.role,
      content: row.content,
      created: new Date(row.created_at * 1000).toISOString(),
    }));
  } catch (error) {
    throw new Error(
      `Failed to get session messages: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Search sessions by query (title and message content)
 */
export function searchSessions(query: string, options?: {
  limit?: number;
  archived?: boolean;
}): { sessions: Session[]; matchCount: Map<string, number> } {
  const db = initDb();
  const { limit = 100, archived } = options || {};

  try {
    // Search in session titles
    let whereClause = "1=1";
    if (archived !== undefined) {
      whereClause += archived ? " AND time_archived IS NOT NULL" : " AND time_archived IS NULL";
    }

    const searchTerm = `%${query}%`;

    const stmt = db.prepare(
      `SELECT DISTINCT s.id, s.title, s.created_at, s.updated_at, s.time_archived, s.project_id,
        (SELECT COUNT(*) FROM message WHERE session_id = s.id) as messageCount,
        s.prompt_tokens as tokens,
        (s.prompt_tokens + s.completion_tokens) * 0.00001 as cost
       FROM session s
       LEFT JOIN message m ON s.id = m.session_id
       WHERE ${whereClause} AND (s.title LIKE ? OR m.content LIKE ?)
       ORDER BY s.updated_at DESC
       LIMIT ?`
    );

    const rows = stmt.all(searchTerm, searchTerm, limit) as Array<{
      id: string;
      title: string;
      created_at: number;
      updated_at: number;
      time_archived: number | null;
      project_id: string | null;
      messageCount: number;
      tokens: number;
      cost: number;
    }>;

    // Count matches per session
    const matchCount = new Map<string, number>();
    for (const sessionId of rows.map((r) => r.id)) {
      const countStmt = db.prepare(
        `SELECT COUNT(*) as count FROM message WHERE session_id = ? AND content LIKE ?`
      );
      const { count } = countStmt.get(sessionId, searchTerm) as { count: number };
      matchCount.set(sessionId, count);
    }

    const sessions: Session[] = rows.map((row) => ({
      id: row.id,
      title: row.title,
      created: new Date(row.created_at * 1000).toISOString(),
      updated: new Date(row.updated_at * 1000).toISOString(),
      archived: row.time_archived !== null,
      projectId: row.project_id || undefined,
      messageCount: row.messageCount,
      tokens: row.tokens,
      cost: row.cost,
    }));

    return { sessions, matchCount };
  } catch (error) {
    throw new Error(
      `Failed to search sessions: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
