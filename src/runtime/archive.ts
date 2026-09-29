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

/**
 * TEST-ONLY override of the archive index path. Production never sets this —
 * every exported function below takes the CALLING directory as its first
 * parameter and resolves the index path from it, per call (Defect D: a
 * module-level path set once at plugin init leaked one project's archive
 * index into every other project on Desktop). Tests still want a single
 * fixed path regardless of which directory a call claims, so the override
 * is kept and, when set, wins over the per-call `directory`.
 */
let indexPathOverride: string | null = null;

/**
 * Point the archive index at an explicit file, overriding the per-call
 * resolution below. TEST-ONLY. Pass `null` to fall back to per-call
 * resolution again.
 */
export function __setArchiveIndexPath(path: string | null): void {
  indexPathOverride = path;
  logDebug("archive index path set", { path: path ?? "(auto)" });
}

/**
 * Resolve the archive index path for `directory` — the CALLING tool
 * invocation's own directory (`ToolContext.directory`), the same value
 * `resolveProjectScope` scopes a call from. The archive index is plugin-owned
 * metadata for the project the call is made in, not the target project of a
 * cross-project `projectId` argument.
 *
 * Precedence: `__setArchiveIndexPath` override (tests only) >
 * `SESSION_MANAGER_ARCHIVE_INDEX` env > `<directory>/.opencode/session-archive.json`.
 */
export function getArchiveIndexPath(directory: string): string {
  if (indexPathOverride) {
    return indexPathOverride;
  }

  const fromEnv = process.env.SESSION_MANAGER_ARCHIVE_INDEX;
  if (fromEnv) {
    return fromEnv;
  }

  return join(directory, ".opencode", INDEX_FILENAME);
}

/**
 * Read the index. A missing or unreadable file yields an empty index rather
 * than throwing — an absent index simply means "nothing archived yet".
 */
export function readArchiveIndex(directory: string): ArchiveIndex {
  const path = getArchiveIndexPath(directory);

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

function writeArchiveIndex(directory: string, index: ArchiveIndex): void {
  const path = getArchiveIndexPath(directory);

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
 * Archive a session by recording it in the plugin index for `directory` —
 * the CALLING tool invocation's directory. Does not touch `opencode.db`.
 */
export function archiveSession(
  directory: string,
  sessionId: string,
  reason?: string
): ArchiveRecord {
  if (archivedByOpencode(sessionId)) {
    throw new Error(`Session is already archived by OpenCode: ${sessionId}`);
  }

  const index = readArchiveIndex(directory);
  if (index.records[sessionId]) {
    throw new Error(`Session is already archived: ${sessionId}`);
  }

  const record: ArchiveRecord = {
    sessionId,
    archivedAt: new Date().toISOString(),
    ...(reason ? { reason } : {}),
  };

  index.records[sessionId] = record;
  writeArchiveIndex(directory, index);
  logInfo("session archived", { sessionId, index: getArchiveIndexPath(directory) });

  return record;
}

/**
 * Restore a session archived by this plugin, by dropping it from the index
 * for `directory` — the CALLING tool invocation's directory. Sessions
 * archived by OpenCode itself cannot be restored here.
 */
export function unarchiveSession(directory: string, sessionId: string): ArchiveRecord {
  const index = readArchiveIndex(directory);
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
  writeArchiveIndex(directory, index);
  logInfo("session unarchived", { sessionId, index: getArchiveIndexPath(directory) });

  return { ...record, restoredAt: new Date().toISOString() };
}

/**
 * Archived per OpenCode's own flag OR per the plugin index for `directory` —
 * the CALLING tool invocation's directory.
 */
export function isSessionArchived(directory: string, sessionId: string): boolean {
  if (readArchiveIndex(directory).records[sessionId]) {
    return true;
  }
  return archivedByOpencode(sessionId);
}

/**
 * Archive timestamp (ISO 8601), or null when the session is not archived.
 * The plugin index for `directory` — the CALLING tool invocation's directory
 * — wins over OpenCode's flag when both are present.
 */
export function getArchiveTimestamp(directory: string, sessionId: string): string | null {
  const record = readArchiveIndex(directory).records[sessionId];
  if (record) {
    return record.archivedAt;
  }

  // session.time_archived is epoch MILLISECONDS; db.ts already converts it.
  return getSession(sessionId)?.timeArchived ?? null;
}

/** Session ids currently archived by this plugin, for `directory`. */
export function listArchivedSessionIds(directory: string): string[] {
  return Object.keys(readArchiveIndex(directory).records);
}
