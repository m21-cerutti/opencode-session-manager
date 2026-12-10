/**
 * Permission record store backed by SESSION METADATA (proof of concept).
 *
 * Alternative to a global JSONL file: the records live next to the session
 * they belong to, in ONE namespaced key of `Session.Info.metadata`, written
 * through `ctx.session.get` / `ctx.session.update` (no database, no files).
 *
 * Host behaviour that decides the design, all from the installed 2.0.32 typings:
 * - metadata is `Record<string, Json>`: values must be JSON-serializable
 *   (`@opencode/schema` `session-metadata.js`); no size limit is documented.
 * - whether `session.update({metadata})` MERGES or REPLACES is NOT documented
 *   and the server code is not shipped: UNVERIFIED. The update event
 *   `session.metadata.updated` carries the FULL metadata object, which hints
 *   at replace. So every write here is read-modify-write that sends the
 *   COMPLETE metadata object (every other key, including the handoff hop key
 *   `session-manager`, copied untouched). That is correct on a merge host
 *   (idempotent top-level keys) and on a replace host. CAVEAT: on a DEEP-merge
 *   host (nested keys merged, arrays possibly concatenated) the read-modify-write
 *   trimming and the probe cleanup of a pre-existing permissions entry may be
 *   ineffective; the probe reports nested semantics (UNVERIFIED).
 * - every update emits a DURABLE event with the full metadata (event log
 *   growth: see `maxRecords` / `maxResourceChars`).
 *
 * Concurrency: writers in THIS process are serialized per session by a
 * promise chain (module level, so the store and the probe share it). Other
 * writers (another plugin, the host) are not serialized: a read-modify-write
 * race with them can lose one side's update. Not fixable without a host
 * compare-and-set; accepted for the PoC.
 *
 * Failure policy: `PermissionStore.append` NEVER throws. It is called from
 * an event handler where a failure must not break the permission flow; the
 * failure is logged (`logWarn`) and the record is dropped. `read` also never
 * throws (returns `[]`, logs). The probe uses the strict internals so it can
 * report the real error text.
 */

import { errorMessage, type PluginContext } from "./v2";
import { logDebug, logWarn } from "./logger";

/** Namespaced key in `Session.Info.metadata` (distinct from the handoff key `session-manager`). */
export const PERMISSIONS_METADATA_KEY = "sessionManagerPermissions";

/** Provisional shape; will be aligned with ADR 0008. */
export type PermissionRecord = {
  timestamp: number;
  tool: string | null;
  resource: string;
  decision: "allowed" | "asked" | "denied" | "interrupted";
  answer: "once" | "always" | "reject" | null;
  source: "event";
  requestID?: string;
  callID?: string;
  messageID?: string;
  autoReleased?: boolean;
};

export interface PermissionStore {
  append(sessionID: string, record: PermissionRecord): Promise<void>;
  read(sessionID: string): Promise<PermissionRecord[]>;
}

export interface PermissionStoreOptions {
  /** Newest records kept per session (default 200). Older ones are dropped. */
  maxRecords?: number;
  /** `resource` is cut to this many characters (default 200). */
  maxResourceChars?: number;
}

/** The only parts of the plugin context the store needs (a fake is trivial). */
export type MetadataContext = {
  session: Pick<PluginContext["session"], "get" | "update">;
};

type Metadata = Record<string, unknown>;

const DEFAULT_MAX_RECORDS = 200;
const DEFAULT_MAX_RESOURCE_CHARS = 200;

// ------------------------------------------------------------------ serialization

const chains = new Map<string, Promise<unknown>>();

/** Run `task` after every earlier task of the same session; one failure never poisons the chain. */
function enqueue<T>(sessionID: string, task: () => Promise<T>): Promise<T> {
  const previous = chains.get(sessionID) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  chains.set(sessionID, tail);
  void tail.then(() => {
    if (chains.get(sessionID) === tail) chains.delete(sessionID);
  });
  return run;
}

// ------------------------------------------------------------------ helpers

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Order-independent JSON for deep equality. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function truncateResource(resource: string, max: number): string {
  if (resource.length <= max) return resource;
  const keep = Math.max(0, max - 3);
  return `${resource.slice(0, keep)}...`;
}

/** Copy without `undefined` fields (metadata values must be JSON) and with a bounded `resource`. */
function normalizeRecord(record: PermissionRecord, maxResourceChars: number): PermissionRecord {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) clean[key] = value;
  }
  clean.resource = truncateResource(String(record.resource ?? ""), maxResourceChars);
  return clean as PermissionRecord;
}

/** Stored records of a metadata object; anything malformed counts as empty. */
function recordsOf(metadata: Metadata | undefined): PermissionRecord[] {
  const entry = metadata?.[PERMISSIONS_METADATA_KEY];
  const records = (entry as { records?: unknown } | null | undefined)?.records;
  if (!Array.isArray(records)) return [];
  return records.filter(
    (item): item is PermissionRecord => !!item && typeof item === "object" && typeof (item as { timestamp?: unknown }).timestamp === "number"
  );
}

/** Fresh metadata of a session (`ctx.session.get` every call, no cache). Throws on failure. */
async function readMetadata(ctx: MetadataContext, sessionID: string): Promise<Metadata> {
  const session = await ctx.session.get({ sessionID });
  return clone((session.metadata ?? {}) as Metadata);
}

/** Write the COMPLETE metadata object (see the file header: merge or replace host). */
async function writeMetadata(ctx: MetadataContext, sessionID: string, metadata: Metadata): Promise<void> {
  await ctx.session.update({ sessionID, metadata: metadata as never });
}

/** One locked-section append: fresh read, add, trim, write the whole object. Throws on failure. */
async function appendUnlocked(
  ctx: MetadataContext,
  sessionID: string,
  record: PermissionRecord,
  maxRecords: number,
  maxResourceChars: number
): Promise<void> {
  const metadata = await readMetadata(ctx, sessionID);
  const records = [...recordsOf(metadata), normalizeRecord(record, maxResourceChars)];
  const kept = records.length > maxRecords ? records.slice(records.length - maxRecords) : records;
  await writeMetadata(ctx, sessionID, {
    ...metadata,
    [PERMISSIONS_METADATA_KEY]: { v: 1, records: kept },
  });
}

// ------------------------------------------------------------------ store

export function createMetadataPermissionStore(
  ctx: MetadataContext,
  opts: PermissionStoreOptions = {}
): PermissionStore {
  const maxRecords = Math.max(1, Math.floor(typeof opts.maxRecords === "number" && Number.isFinite(opts.maxRecords) ? opts.maxRecords : DEFAULT_MAX_RECORDS));
  const maxResourceChars = Math.max(4, Math.floor(typeof opts.maxResourceChars === "number" && Number.isFinite(opts.maxResourceChars) ? opts.maxResourceChars : DEFAULT_MAX_RESOURCE_CHARS));

  return {
    async append(sessionID, record) {
      try {
        await enqueue(sessionID, () => appendUnlocked(ctx, sessionID, record, maxRecords, maxResourceChars));
      } catch (error) {
        // Never into the caller (an event handler): log and drop the record.
        logWarn("permission store: append to session metadata failed", { sessionID, error: errorMessage(error) });
      }
    },

    async read(sessionID) {
      try {
        // Behind pending appends of this process, so a read sees them.
        return await enqueue(sessionID, async () => recordsOf(await readMetadata(ctx, sessionID)));
      } catch (error) {
        logWarn("permission store: read of session metadata failed", { sessionID, error: errorMessage(error) });
        return [];
      }
    },
  };
}

// ------------------------------------------------------------------ live probe

export interface ProbeReport {
  /** The marker record was found after a FRESH `ctx.session.get`. */
  persisted: boolean;
  /** Every pre-existing metadata key (e.g. the handoff hop key) was unchanged after the store append. */
  otherKeysPreserved: boolean;
  /** Result of a partial update `{metadata: {onlyOneKey}}`: "merge" keeps other keys, "replace" drops them. */
  mergeSemantics: "merge" | "replace" | "unknown";
  /** Largest payload (bytes of one string field) that was stored and read back intact; 0 if none. */
  largestAcceptedBytes: number;
  /** Error text (or "truncated: ...") of the first size step that failed; null if all passed. */
  firstFailure: string | null;
  /** The original metadata was restored (null-valued leftover keys on a merge host still count). */
  cleanedUp: boolean;
  notes: string[];
}

const SIZE_STEPS_BYTES = [1024, 8 * 1024, 64 * 1024, 256 * 1024];

const PROBE_MARKER_KEY = "sessionManagerPermissionsProbeMarker";

/**
 * Live probe of the metadata persistence behaviour (UNVERIFIED host facts).
 * Runs entirely inside the per-session lock, so appends of this process wait.
 * It temporarily rewrites the session metadata and restores the snapshot in a
 * `finally`; a crash in between (or a write by another plugin meanwhile) can
 * lose keys: run it on a throwaway session.
 */
export async function runPermissionMetadataProbe(ctx: MetadataContext, sessionID: string): Promise<ProbeReport> {
  return enqueue(sessionID, () => probeUnlocked(ctx, sessionID));
}

async function probeUnlocked(ctx: MetadataContext, sessionID: string): Promise<ProbeReport> {
  const report: ProbeReport = {
    persisted: false,
    otherKeysPreserved: false,
    mergeSemantics: "unknown",
    largestAcceptedBytes: 0,
    firstFailure: null,
    cleanedUp: false,
    notes: [],
  };

  // (a) snapshot
  const snapshot = await readMetadata(ctx, sessionID);
  const snapshotKeys = Object.keys(snapshot);
  report.notes.push(`snapshot: ${snapshotKeys.length} metadata key(s): ${snapshotKeys.join(", ") || "(none)"}`);
  const originalPermissionsEntry = snapshot[PERMISSIONS_METADATA_KEY];

  try {
    // (b) marker append through the real store path, (c) fresh re-read
    const markerID = `probe-${Date.now()}`;
    try {
      await appendUnlocked(
        ctx,
        sessionID,
        {
          timestamp: Date.now(),
          tool: "session_permissions_probe",
          resource: markerID,
          decision: "allowed",
          answer: null,
          source: "event",
          requestID: markerID,
        },
        DEFAULT_MAX_RECORDS,
        DEFAULT_MAX_RESOURCE_CHARS
      );
      const after = await readMetadata(ctx, sessionID);
      report.persisted = recordsOf(after).some((item) => item.requestID === markerID);
      // (d) every pre-existing key other than ours is unchanged
      const lost = snapshotKeys.filter((key) => key !== PERMISSIONS_METADATA_KEY && stable(after[key]) !== stable(snapshot[key]));
      report.otherKeysPreserved = lost.length === 0;
      if (lost.length > 0) report.notes.push(`keys lost or changed by the store append: ${lost.join(", ")}`);
      if (!report.persisted) report.notes.push("marker not found after a fresh ctx.session.get (update did not stick)");
      if (snapshotKeys.filter((key) => key !== PERMISSIONS_METADATA_KEY).length === 0) {
        report.notes.push("no other metadata keys existed: otherKeysPreserved is trivially true, run on a session with a handoff hop to be meaningful");
      }
    } catch (error) {
      report.notes.push(`marker append failed: ${errorMessage(error)}`);
    }

    // (e) size step-up: one string field inside the namespaced key
    for (const bytes of SIZE_STEPS_BYTES) {
      const payload = "x".repeat(bytes);
      try {
        await writeMetadata(ctx, sessionID, { ...snapshot, [PERMISSIONS_METADATA_KEY]: { v: 1, records: [], probe: payload } });
        const back = await readMetadata(ctx, sessionID);
        const stored = (back[PERMISSIONS_METADATA_KEY] as { probe?: unknown } | undefined)?.probe;
        if (typeof stored === "string" && stored.length === bytes) {
          report.largestAcceptedBytes = bytes;
        } else {
          report.firstFailure = `truncated or dropped at ${bytes} bytes: read back ${typeof stored === "string" ? `${stored.length} chars` : typeof stored}`;
          break;
        }
      } catch (error) {
        report.firstFailure = `${bytes} bytes rejected: ${errorMessage(error)}`;
        break;
      }
    }

    // (merge test) last, because on a replace host it drops the other keys until the cleanup.
    // Baseline: our key plus the snapshot, small. Then a PARTIAL update with one foreign key.
    try {
      await writeMetadata(ctx, sessionID, { ...snapshot, [PERMISSIONS_METADATA_KEY]: { v: 1, records: [], probe: "keep" } });
      await writeMetadata(ctx, sessionID, { [PROBE_MARKER_KEY]: 1 });
      const afterPartial = await readMetadata(ctx, sessionID);
      if (afterPartial[PROBE_MARKER_KEY] !== 1) {
        report.notes.push("merge test inconclusive: the partial update's own key was not read back");
      } else if (PERMISSIONS_METADATA_KEY in afterPartial) {
        report.mergeSemantics = "merge";
        // Nested: update our key with a different shape and see whether the old field survives.
        await writeMetadata(ctx, sessionID, { [PERMISSIONS_METADATA_KEY]: { probeNested: 1 } });
        const nested = (await readMetadata(ctx, sessionID))[PERMISSIONS_METADATA_KEY] as Record<string, unknown> | undefined;
        if (nested && "probe" in nested) {
          report.notes.push("nested keys: DEEP merge (old field `probe` survived a partial update of the same key)");
        } else if (nested && "probeNested" in nested) {
          report.notes.push("nested keys: SHALLOW merge (the value of a key is replaced as a whole)");
        } else {
          report.notes.push("nested test inconclusive: partial update of our key was not applied");
        }
      } else {
        report.mergeSemantics = "replace";
      }
    } catch (error) {
      report.notes.push(`merge test failed: ${errorMessage(error)}`);
    }
  } finally {
    // (f) cleanup: restore the snapshot; on a merge host a key cannot be deleted, so null it.
    try {
      await writeMetadata(ctx, sessionID, snapshot);
      let now = await readMetadata(ctx, sessionID);
      const extras = Object.keys(now).filter((key) => !(key in snapshot));
      if (extras.length > 0) {
        const nulled: Metadata = { ...snapshot };
        for (const key of extras) nulled[key] = null;
        await writeMetadata(ctx, sessionID, nulled);
        now = await readMetadata(ctx, sessionID);
        report.notes.push(`host cannot delete metadata keys; left null-valued: ${extras.join(", ")}`);
      }
      const leftovers = Object.keys(now).filter((key) => !(key in snapshot) && now[key] !== null);
      const changed = snapshotKeys.filter((key) => stable(now[key]) !== stable(snapshot[key]));
      report.cleanedUp = leftovers.length === 0 && changed.length === 0;
      if (!report.cleanedUp) {
        report.notes.push(`cleanup incomplete: leftover=${leftovers.join(",") || "-"} changed=${changed.join(",") || "-"}`);
      }
      if (originalPermissionsEntry !== undefined && stable(now[PERMISSIONS_METADATA_KEY]) !== stable(originalPermissionsEntry)) {
        report.notes.push("the pre-existing permissions entry was not restored exactly");
      }
    } catch (error) {
      report.cleanedUp = false;
      report.notes.push(`cleanup failed: ${errorMessage(error)}`);
      logWarn("permission probe: cleanup failed", { sessionID, error: errorMessage(error) });
    }
    logDebug("permission probe finished", { sessionID, cleanedUp: report.cleanedUp });
  }

  return report;
}
