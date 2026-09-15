/**
 * Archive driver: session archival operations
 *
 * Archive is non-destructive — sessions are flagged with time_archived timestamp
 * and can be restored by clearing that flag.
 */

import { initDb } from "./db";
import type { ArchiveRecord } from "./types";

/**
 * Archive a session (set time_archived to current timestamp)
 * This is a write operation; archive logic must have write access
 */
export function archiveSession(
  sessionId: string,
  reason?: string
): ArchiveRecord {
  // NOTE: This function requires write access to the database.
  // In the plugin context, we'll handle archiving through a separate
  // read-write database connection or defer to OpenCode CLI.
  
  const now = new Date().toISOString();
  
  // For now, return a placeholder response
  return {
    sessionId,
    archivedAt: now,
    reason,
  };
}

/**
 * Restore an archived session (clear time_archived)
 */
export function unarchiveSession(sessionId: string): ArchiveRecord {
  const now = new Date().toISOString();

  return {
    sessionId,
    archivedAt: "unknown", // Would be fetched from DB
    restoredAt: now,
  };
}

/**
 * Check if a session is archived
 */
export function isSessionArchived(sessionId: string): boolean {
  const db = initDb();

  try {
    const stmt = db.prepare("SELECT time_archived FROM session WHERE id = ?");
    const row = stmt.get(sessionId) as { time_archived: number | null } | undefined;

    return row?.time_archived !== null && row?.time_archived !== undefined;
  } catch (error) {
    throw new Error(
      `Failed to check archive status: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Get archive timestamp for a session
 */
export function getArchiveTimestamp(sessionId: string): string | null {
  const db = initDb();

  try {
    const stmt = db.prepare("SELECT time_archived FROM session WHERE id = ?");
    const row = stmt.get(sessionId) as { time_archived: number | null } | undefined;

    if (!row || row.time_archived === null) {
      return null;
    }

    return new Date(row.time_archived * 1000).toISOString();
  } catch (error) {
    throw new Error(
      `Failed to get archive timestamp: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
