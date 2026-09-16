/**
 * Archive driver: session archival via a plugin-owned JSON index (N4, D2).
 *
 * OpenCode's `session.time_archived` column exists and is read here, but
 * OpenCode v1.18.31 exposes NO write surface for it: the CLI only offers
 * `session list` / `session delete`, and the SDK's `session.update` body is
 * `{ title?: string }` only. `opencode.db` is therefore strictly read-only for
 * this plugin (D2).
 *
 * So archiving is plugin-local: an index file at
 * `<project>/.opencode/session-archive.json` records which sessions this
 * plugin considers archived, with an optional reason. A session is reported as
 * archived when EITHER OpenCode flagged it (`time_archived`) OR it is present
 * in this index.
 *
 * Sessions archived by OpenCode itself cannot be unarchived here — that would
 * require writing `opencode.db`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { getSession } from "./db";
import { logDebug, logInfo } from "./logger";
import type { ArchiveRecord } from "./types";

const INDEX_VERSION = 1;
const INDEX_FILENAME = "session-archive.json";

export interface ArchiveIndex {
  version: number;
  /** Currently-archived sessions, keyed by session id. */
  records: Record<string, ArchiveRecord>;
}

let indexPathOverride: string | null = null;

/**
 * Point the archive index at an explicit file.
 * Called at plugin init with the project `directory`, and by tests.
 * Pass `null` to fall back to auto-detection.
 */
export function __setArchiveIndexPath(path: string | null): void {
  indexPathOverride = path;
  logDebug("archive index path set", { path: path ?? "(auto)" });
}

/**
 * Resolve the archive index path.
 * Precedence: explicit override > `SESSION_MANAGER_ARCHIVE_INDEX` env >
 * `<cwd>/.opencode/session-archive.json`.
 */
export function getArchiveIndexPath(): string {
  if (indexPathOverride) {
    return indexPathOverride;
  }

  const fromEnv = process.env.SESSION_MANAGER_ARCHIVE_INDEX;
  if (fromEnv) {
    return fromEnv;
  }

  return join(process.cwd(), ".opencode", INDEX_FILENAME);
}

/**
 * Read the index. A missing or unreadable file yields an empty index rather
 * than throwing — an absent index simply means "nothing archived yet".
 */
export function readArchiveIndex(): ArchiveIndex {
  const path = getArchiveIndexPath();

  if (!existsSync(path)) {
    return { version: INDEX_VERSION, records: {} };
  }

  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ArchiveIndex>;
    return {
      version: parsed.version ?? INDEX_VERSION,
      records: parsed.records ?? {},
    };
  } catch (error) {
    throw new Error(
      `Archive index is corrupt (${path}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

function writeArchiveIndex(index: ArchiveIndex): void {
  const path = getArchiveIndexPath();

  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new Error(
      `Failed to write archive index (${path}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/** True when OpenCode itself flagged the session as archived. */
function archivedByOpencode(sessionId: string): boolean {
  return getSession(sessionId)?.archived ?? false;
}

/**
 * Archive a session by recording it in the plugin index.
 * Does not touch `opencode.db`.
 */
export function archiveSession(sessionId: string, reason?: string): ArchiveRecord {
  if (archivedByOpencode(sessionId)) {
    throw new Error(`Session is already archived by OpenCode: ${sessionId}`);
  }

  const index = readArchiveIndex();
  if (index.records[sessionId]) {
    throw new Error(`Session is already archived: ${sessionId}`);
  }

  const record: ArchiveRecord = {
    sessionId,
    archivedAt: new Date().toISOString(),
    ...(reason ? { reason } : {}),
  };

  index.records[sessionId] = record;
  writeArchiveIndex(index);
  logInfo("session archived", { sessionId, index: getArchiveIndexPath() });

  return record;
}

/**
 * Restore a session archived by this plugin, by dropping it from the index.
 * Sessions archived by OpenCode itself cannot be restored here.
 */
export function unarchiveSession(sessionId: string): ArchiveRecord {
  const index = readArchiveIndex();
  const record = index.records[sessionId];

  if (!record) {
    if (archivedByOpencode(sessionId)) {
      throw new Error(
        `Session was archived by OpenCode, not by this plugin: ${sessionId}. ` +
          `opencode.db is read-only here, so it cannot be restored by the plugin.`
      );
    }
    throw new Error(`Session is not archived: ${sessionId}`);
  }

  delete index.records[sessionId];
  writeArchiveIndex(index);
  logInfo("session unarchived", { sessionId, index: getArchiveIndexPath() });

  return { ...record, restoredAt: new Date().toISOString() };
}

/**
 * Archived per OpenCode's own flag OR per the plugin index.
 */
export function isSessionArchived(sessionId: string): boolean {
  if (readArchiveIndex().records[sessionId]) {
    return true;
  }
  return archivedByOpencode(sessionId);
}

/**
 * Archive timestamp (ISO 8601), or null when the session is not archived.
 * The plugin index wins over OpenCode's flag when both are present.
 */
export function getArchiveTimestamp(sessionId: string): string | null {
  const record = readArchiveIndex().records[sessionId];
  if (record) {
    return record.archivedAt;
  }

  // session.time_archived is epoch MILLISECONDS; db.ts already converts it.
  return getSession(sessionId)?.timeArchived ?? null;
}

/** Session ids currently archived by this plugin. */
export function listArchivedSessionIds(): string[] {
  return Object.keys(readArchiveIndex().records);
}
