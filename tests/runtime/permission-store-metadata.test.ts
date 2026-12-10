/**
 * Permission store metadata tests — `src/runtime/permission-store-metadata.ts`.
 *
 * Covers the contract:
 * 1. append then read round-trip records; read on empty session returns []
 * 2. Other metadata keys preserved after append on fake A (replace) and fake B (shallow merge)
 * 3. maxRecords trim keeps the NEWEST N records
 * 4. maxResourceChars truncation: resource cut to exactly the limit
 * 5. Non-finite options (NaN, Infinity, non-number) fall back to defaults
 * 6. Serialization: concurrent appends keep all records in order; failures don't break later appends
 * 7. Separate sessions do not share queues/records
 * 8. runPermissionMetadataProbe: replace host -> mergeSemantics 'replace', cleanup true, metadata restored
 *    shallow-merge host -> 'merge', cleanup true; cleanup failure -> cleanedUp false, no throw
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PERMISSIONS_METADATA_KEY,
  type PermissionRecord,
  type MetadataContext,
  createMetadataPermissionStore,
  runPermissionMetadataProbe,
} from "../../src/runtime/permission-store-metadata";
import { configureLogger, resetLogger, type LogEntry, type LogSink } from "../../src/runtime/logger";

// ======================================================== Fake hosts

type FakeSession = { metadata?: Record<string, unknown> };
type UpdateAction = (sessionID: string, metadata: Record<string, unknown>) => Promise<void>;

interface FakeHostBehaviour {
  name: string;
  sessions: Map<string, FakeSession>;
  update: UpdateAction;
  getSession: (sessionID: string) => FakeSession;
}

/**
 * Fake A: "replace" host — update(metadata) replaces whole metadata object.
 * Other keys are lost unless we do read-modify-write (which the module does).
 */
function makeFakeReplaceHost(): FakeHostBehaviour {
  const sessions = new Map<string, FakeSession>();
  return {
    name: "replace",
    sessions,
    getSession: (sessionID) => {
      if (!sessions.has(sessionID)) sessions.set(sessionID, {});
      return sessions.get(sessionID)!;
    },
    update: async (sessionID, metadata) => {
      const session = sessions.get(sessionID) || {};
      session.metadata = metadata;
      sessions.set(sessionID, session);
    },
  };
}

/**
 * Fake B: "shallow merge" host — update merges top-level keys.
 * Nested updates replace the whole nested object.
 */
function makeFakeShallowMergeHost(): FakeHostBehaviour {
  const sessions = new Map<string, FakeSession>();
  return {
    name: "shallow-merge",
    sessions,
    getSession: (sessionID) => {
      if (!sessions.has(sessionID)) sessions.set(sessionID, {});
      return sessions.get(sessionID)!;
    },
    update: async (sessionID, metadata) => {
      let session = sessions.get(sessionID) || {};
      if (!session.metadata) {
        session.metadata = metadata;
      } else {
        for (const [key, value] of Object.entries(metadata)) {
          if (value === null) {
            // On merge hosts, null values cannot delete; they persist as null keys.
            session.metadata[key] = null;
          } else {
            session.metadata[key] = value;
          }
        }
      }
      sessions.set(sessionID, session);
    },
  };
}

/**
 * Fake C: "deep merge" host — merges nested objects.
 * Included for probe testing; detects whether host uses deep merge semantics.
 */
function makeFakeDeepMergeHost(): FakeHostBehaviour {
  const sessions = new Map<string, FakeSession>();
  return {
    name: "deep-merge",
    sessions,
    getSession: (sessionID) => {
      if (!sessions.has(sessionID)) sessions.set(sessionID, {});
      return sessions.get(sessionID)!;
    },
    update: async (sessionID, metadata) => {
      let session = sessions.get(sessionID) || {};
      if (!session.metadata) {
        session.metadata = metadata;
      } else {
        for (const [key, value] of Object.entries(metadata)) {
          const current = session.metadata[key];
          if (value === null) {
            session.metadata[key] = null;
          } else if (
            current &&
            typeof current === "object" &&
            !Array.isArray(current) &&
            value &&
            typeof value === "object" &&
            !Array.isArray(value)
          ) {
            // Deep merge: merge nested objects
            session.metadata[key] = { ...current, ...value };
          } else {
            session.metadata[key] = value;
          }
        }
      }
      sessions.set(sessionID, session);
    },
  };
}

// ======================================================== Helper functions

function makeContext(host: FakeHostBehaviour): MetadataContext {
  return {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
      update: async ({ sessionID, metadata }: any) => {
        if (metadata) await host.update(sessionID, metadata as Record<string, unknown>);
      },
    },
  };
}

function makeRecord(overrides: Partial<PermissionRecord> = {}): PermissionRecord {
  return {
    timestamp: Date.now(),
    tool: "test_tool",
    resource: "test_resource",
    decision: "allowed",
    answer: null,
    source: "event",
    ...overrides,
  };
}

// ======================================================== Tests

describe("permission-store-metadata", () => {
  let logCalls: LogEntry[] = [];
  const envBackup = process.env.SESSION_MANAGER_LOG_LEVEL;

  beforeEach(() => {
    delete process.env.SESSION_MANAGER_LOG_LEVEL;
    logCalls = [];
    const sink: LogSink = (entry) => {
      logCalls.push(entry);
    };
    configureLogger({ sink, level: "debug" });
  });

  afterEach(() => {
    resetLogger();
    if (envBackup === undefined) {
      delete process.env.SESSION_MANAGER_LOG_LEVEL;
    } else {
      process.env.SESSION_MANAGER_LOG_LEVEL = envBackup;
    }
  });

  describe("case 1: round-trip records", () => {
    it("appends and reads back a single record on replace host", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host));
      const record = makeRecord({ resource: "test_res_1" });

      await store.append("ses_1", record);
      const read = await store.read("ses_1");

      expect(read).toHaveLength(1);
      expect(read[0].resource).toBe("test_res_1");
      expect(read[0].timestamp).toBe(record.timestamp);
    });

    it("appends and reads back multiple records in order", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host));

      const r1 = makeRecord({ resource: "r1", timestamp: 1000 });
      const r2 = makeRecord({ resource: "r2", timestamp: 2000 });
      const r3 = makeRecord({ resource: "r3", timestamp: 3000 });

      await store.append("ses_1", r1);
      await store.append("ses_1", r2);
      await store.append("ses_1", r3);

      const read = await store.read("ses_1");
      expect(read.map((r) => r.resource)).toEqual(["r1", "r2", "r3"]);
    });

    it("read on empty session returns []", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host));

      const read = await store.read("ses_empty");

      expect(read).toEqual([]);
    });

    it("same behaviour on shallow-merge host", async () => {
      const host = makeFakeShallowMergeHost();
      const store = createMetadataPermissionStore(makeContext(host));
      const record = makeRecord({ resource: "merge_test" });

      await store.append("ses_merge", record);
      const read = await store.read("ses_merge");

      expect(read).toHaveLength(1);
      expect(read[0].resource).toBe("merge_test");
    });
  });

  describe("case 2: other metadata keys preserved", () => {
    it("preserves other keys on replace host (read-modify-write) and includes in all updates", async () => {
      const host = makeFakeReplaceHost();
      host.getSession("ses_1").metadata = { "session-manager": "hop-value", other: "data" };

      const updatePayloads: Record<string, unknown>[] = [];
      const trackingContext: MetadataContext = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
          update: async (input: any) => {
            if (input?.metadata && input?.sessionID) {
              updatePayloads.push(input.metadata as Record<string, unknown>);
              await host.update(input.sessionID, input.metadata as Record<string, unknown>);
            }
          },
        },
      };

      const store = createMetadataPermissionStore(trackingContext);
      await store.append("ses_1", makeRecord());

      // All update payloads must contain "session-manager" (read-modify-write)
      expect(updatePayloads.length).toBeGreaterThan(0);
      for (const payload of updatePayloads) {
        expect(payload).toHaveProperty("session-manager", "hop-value");
      }

      // Final metadata preserved
      const metadata = host.getSession("ses_1").metadata;
      expect(metadata).toBeDefined();
      expect(metadata!).toHaveProperty("session-manager");
      expect(metadata!).toHaveProperty("other");
      expect(metadata!["session-manager"]).toBe("hop-value");
      expect(metadata!["other"]).toBe("data");
    });

    it("preserves other keys on shallow-merge host and includes in all updates", async () => {
      const host = makeFakeShallowMergeHost();
      host.getSession("ses_1").metadata = { "session-manager": "hop-value", other: "data" };

      const updatePayloads: Record<string, unknown>[] = [];
      const trackingContext: MetadataContext = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
          update: async (input: any) => {
            if (input?.metadata && input?.sessionID) {
              updatePayloads.push(input.metadata as Record<string, unknown>);
              await host.update(input.sessionID, input.metadata as Record<string, unknown>);
            }
          },
        },
      };

      const store = createMetadataPermissionStore(trackingContext);
      await store.append("ses_1", makeRecord());

      // All update payloads must contain "session-manager"
      expect(updatePayloads.length).toBeGreaterThan(0);
      for (const payload of updatePayloads) {
        expect(payload).toHaveProperty("session-manager", "hop-value");
      }

      // Final metadata preserved
      const metadata = host.getSession("ses_1").metadata;
      expect(metadata).toBeDefined();
      expect(metadata!).toHaveProperty("session-manager");
      expect(metadata!).toHaveProperty("other");
      expect(metadata!["session-manager"]).toBe("hop-value");
      expect(metadata!["other"]).toBe("data");
    });
  });

  describe("case 3: maxRecords trim keeps NEWEST N", () => {
    it("trims to keep only the newest N records when maxRecords is exceeded", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxRecords: 3 });

      // Append 5 records with distinct timestamps
      for (let i = 1; i <= 5; i++) {
        await store.append("ses_trim", makeRecord({ resource: `r${i}`, timestamp: i * 1000 }));
      }

      const read = await store.read("ses_trim");

      // Should keep the 3 newest: r3, r4, r5
      expect(read).toHaveLength(3);
      expect(read.map((r) => r.resource)).toEqual(["r3", "r4", "r5"]);
    });

    it("keeps all records when under the limit", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxRecords: 5 });

      for (let i = 1; i <= 3; i++) {
        await store.append("ses_under", makeRecord({ resource: `r${i}` }));
      }

      const read = await store.read("ses_under");
      expect(read).toHaveLength(3);
    });

    it("maxRecords 0 clamped to 1; keeps newest only", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxRecords: 0 });

      // Append 205; with clamped Math.max(1, 0) = 1, only newest kept
      for (let i = 1; i <= 205; i++) {
        await store.append("ses_mr0", makeRecord({ resource: `r${i}` }));
      }

      const read = await store.read("ses_mr0");
      // Module clamps to Math.max(1, ...), so min 1 record kept
      expect(read).toHaveLength(1);
      expect(read[0].resource).toBe("r205"); // Newest
    });

    it("maxRecords -5 clamped to 1; keeps newest only", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxRecords: -5 });

      for (let i = 1; i <= 5; i++) {
        await store.append("ses_mr_neg", makeRecord({ resource: `r${i}` }));
      }

      const read = await store.read("ses_mr_neg");
      // Clamped to Math.max(1, ...), so min 1
      expect(read).toHaveLength(1);
      expect(read[0].resource).toBe("r5");
    });
  });

  describe("case 4: maxResourceChars truncation", () => {
    it("truncates resource to exactly the limit", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxResourceChars: 10 });

      const longResource = "a".repeat(100);
      await store.append("ses_trunc", makeRecord({ resource: longResource }));

      const read = await store.read("ses_trunc");
      const resource = read[0].resource;

      // Module adds "..." when truncating, so we expect max length = 10
      expect(resource.length).toBe(10);
      expect(resource).toMatch(/^a+\.\.\.$/);
    });

    it("leaves short resources untouched", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxResourceChars: 100 });

      const shortResource = "short";
      await store.append("ses_short", makeRecord({ resource: shortResource }));

      const read = await store.read("ses_short");
      expect(read[0].resource).toBe("short");
    });

    it("respects minimum truncation length (at least 4 chars for ...)", async () => {
      const host = makeFakeReplaceHost();
      // Module maxes Math.max(0, max - 3), so a limit of 4 allows 1 char + "..."
      const store = createMetadataPermissionStore(makeContext(host), { maxResourceChars: 4 });

      const longResource = "abcdefgh";
      await store.append("ses_min", makeRecord({ resource: longResource }));

      const read = await store.read("ses_min");
      // Math.max(0, 4 - 3) = 1, so "a..."
      expect(read[0].resource).toBe("a...");
    });

    it("maxResourceChars 1 clamped to 4; truncates to 1 char + '...'", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxResourceChars: 1 });

      const longResource = "abcdefgh";
      await store.append("ses_rc1", makeRecord({ resource: longResource }));

      const read = await store.read("ses_rc1");
      // maxResourceChars is clamped to Math.max(4, 1) = 4 in createMetadataPermissionStore
      // Then truncateResource(resource, 4) where resource.length > 4:
      // Math.max(0, 4 - 3) = 1, so "a..."
      expect(read[0].resource).toBe("a...");
    });
  });

  describe("case 5: non-finite options fall back to defaults", () => {
    it("uses default maxRecords (200) when option is NaN; trims to keep newest", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxRecords: NaN });

      // Append 205 records; with default maxRecords=200, keeps newest 200 (r6-r205)
      for (let i = 1; i <= 205; i++) {
        await store.append("ses_nan", makeRecord({ resource: `r${i}` }));
      }

      const read = await store.read("ses_nan");
      expect(read).toHaveLength(200);
      expect(read[0].resource).toBe("r6"); // First kept record is r6
    });

    it("uses default maxRecords (200) when option is Infinity; trims to keep newest", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxRecords: Infinity });

      for (let i = 1; i <= 205; i++) {
        await store.append("ses_inf", makeRecord({ resource: `r${i}` }));
      }

      const read = await store.read("ses_inf");
      expect(read).toHaveLength(200);
      expect(read[0].resource).toBe("r6");
    });

    it("uses default maxResourceChars (200) when option is non-number", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), {
        maxResourceChars: "not_a_number" as unknown as number,
      });

      const longResource = "a".repeat(300);
      await store.append("ses_non_num", makeRecord({ resource: longResource }));

      const read = await store.read("ses_non_num");
      // Default maxResourceChars is 200
      expect(read[0].resource.length).toBe(200);
    });

    it("uses default maxResourceChars (200) when option is NaN", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxResourceChars: NaN });

      const longResource = "b".repeat(300);
      await store.append("ses_res_nan", makeRecord({ resource: longResource }));

      const read = await store.read("ses_res_nan");
      expect(read[0].resource.length).toBe(200);
    });

    it("uses default maxResourceChars (200) when option is Infinity", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host), { maxResourceChars: Infinity });

      const longResource = "c".repeat(300);
      await store.append("ses_res_inf", makeRecord({ resource: longResource }));

      const read = await store.read("ses_res_inf");
      expect(read[0].resource.length).toBe(200);
    });
  });

  describe("case 6: serialization and failure handling", () => {
    it("concurrent appends keep all records in exact order", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host));

      const promises = [];
      for (let i = 1; i <= 10; i++) {
        promises.push(store.append("ses_concurrent", makeRecord({ resource: `r${i}` })));
      }
      await Promise.all(promises);

      const read = await store.read("ses_concurrent");
      expect(read).toHaveLength(10);
      // All records present in exact order
      expect(read.map((r) => r.resource)).toEqual(Array.from({ length: 10 }, (_, i) => `r${i + 1}`));
    });

    it("update failure on first call only: second append still persists", async () => {
      const host = makeFakeReplaceHost();
      let updateCallCount = 0;
      const badContext: MetadataContext = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
          update: async (input: any) => {
            updateCallCount += 1;
            // Fail only on first update call
            if (updateCallCount === 1) throw new Error("first update failed");
            if (input?.metadata && input?.sessionID) {
              await host.update(input.sessionID, input.metadata as Record<string, unknown>);
            }
          },
        },
      };

      const store = createMetadataPermissionStore(badContext);

      // Start both appends without awaiting; they're serialized by enqueue
      const p1 = store.append("ses_fail_first", makeRecord({ resource: "r1" }));
      const p2 = store.append("ses_fail_first", makeRecord({ resource: "r2" }));

      await Promise.all([p1, p2]);

      // Both appends resolve without throwing
      const read = await store.read("ses_fail_first");
      // First append failed, only r2 persisted
      expect(read).toHaveLength(1);
      expect(read[0].resource).toBe("r2");

      // Exactly one warn log for the first append failure
      const warns = logCalls.filter((c) => c.level === "warn");
      expect(warns).toHaveLength(1);
    });

    it("append never throws (even when update fails)", async () => {
      const host = makeFakeReplaceHost();
      host.getSession("ses_bad"); // Initialize session
      const badContext: MetadataContext = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
          update: async () => {
            throw new Error("update broken");
          },
        },
      };

      const store = createMetadataPermissionStore(badContext);

      // Should not throw
      await expect(store.append("ses_bad", makeRecord())).resolves.toBeUndefined();

      // Failure should be logged
      const warns = logCalls.filter((c) => c.level === "warn");
      expect(warns.length).toBeGreaterThan(0);
    });

    it("read never throws on get() failure (returns [])", async () => {
      const badContext: MetadataContext = {
        session: {
          get: async () => {
            throw new Error("get broken");
          },
          update: async () => {},
        },
      };

      const store = createMetadataPermissionStore(badContext);

      const result = await store.read("ses_bad_read");

      expect(result).toEqual([]);
      const warns = logCalls.filter((c) => c.level === "warn");
      expect(warns.length).toBeGreaterThan(0);
    });
  });

  describe("case 7: separate sessions do not share queues or records", () => {
    it("each session has independent records", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host));

      await store.append("ses_a", makeRecord({ resource: "a1" }));
      await store.append("ses_b", makeRecord({ resource: "b1" }));
      await store.append("ses_a", makeRecord({ resource: "a2" }));

      const readA = await store.read("ses_a");
      const readB = await store.read("ses_b");

      expect(readA.map((r) => r.resource)).toEqual(["a1", "a2"]);
      expect(readB.map((r) => r.resource)).toEqual(["b1"]);
    });

    it("session A queue held does not block session B", async () => {
      const host = makeFakeReplaceHost();
      let sesARelease: (() => void) | undefined;
      const sesADeferred = new Promise<void>((resolve) => {
        sesARelease = resolve;
      });

      const delayedContext: MetadataContext = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
          update: async (input: any) => {
            if (input?.sessionID === "ses_a") {
              // Hold session A's update
              await sesADeferred;
            }
            if (input?.metadata && input?.sessionID) {
              await host.update(input.sessionID, input.metadata as Record<string, unknown>);
            }
          },
        },
      };

      const store = createMetadataPermissionStore(delayedContext);

      // Start session A's append (will be held)
      const sesAPromise = store.append("ses_a", makeRecord({ resource: "a1" }));

      // Session B should complete immediately
      await store.append("ses_b", makeRecord({ resource: "b1" }));
      const readB = await store.read("ses_b");
      expect(readB).toHaveLength(1);
      expect(readB[0].resource).toBe("b1");

      // Release session A
      sesARelease!();
      await sesAPromise;

      const readA = await store.read("ses_a");
      expect(readA).toHaveLength(1);
      expect(readA[0].resource).toBe("a1");
    });
  });

  describe("case 8: runPermissionMetadataProbe", () => {
    it("replace host detects mergeSemantics='replace' and preserves other keys", async () => {
      const host = makeFakeReplaceHost();
      host.getSession("ses_probe").metadata = { "session-manager": "hop-value" };
      const store = createMetadataPermissionStore(makeContext(host));

      const report = await runPermissionMetadataProbe(makeContext(host), "ses_probe");

      expect(report.persisted).toBe(true);
      expect(report.mergeSemantics).toBe("replace");
      expect(report.otherKeysPreserved).toBe(true);
      expect(report.cleanedUp).toBe(true);
    });

    it("shallow-merge host detects mergeSemantics='merge' and reports SHALLOW merge", async () => {
      const host = makeFakeShallowMergeHost();
      host.getSession("ses_merge_probe").metadata = { "session-manager": "hop-value" };
      const ctx = makeContext(host);

      const report = await runPermissionMetadataProbe(ctx, "ses_merge_probe");

      expect(report.persisted).toBe(true);
      expect(report.mergeSemantics).toBe("merge");
      expect(report.otherKeysPreserved).toBe(true);
      expect(report.cleanedUp).toBe(true);
      expect(report.notes.some((n) => n.includes("SHALLOW merge"))).toBe(true);
    });

    it("cleanup failure sets cleanedUp=false without throwing; mergeSemantics still detected", async () => {
      const host = makeFakeReplaceHost();
      const snapshot = { "session-manager": "hop-value" };
      host.getSession("ses_cleanup_fail").metadata = snapshot;

      const badContext: MetadataContext = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
          update: async (input: any) => {
            // Fail when restoring snapshot (cleanup tries to write snapshot back)
            if (
              input?.metadata &&
              input.metadata["session-manager"] === "hop-value" &&
              !input.metadata[PERMISSIONS_METADATA_KEY]
            ) {
              throw new Error("cleanup update failed");
            }
            if (input?.metadata && input?.sessionID) {
              await host.update(input.sessionID, input.metadata as Record<string, unknown>);
            }
          },
        },
      };

      const report = await runPermissionMetadataProbe(badContext, "ses_cleanup_fail");

      expect(report.cleanedUp).toBe(false);
      expect(report.notes.some((n) => n.includes("cleanup failed"))).toBe(true);
      // mergeSemantics should still be detected before cleanup
      expect(report.mergeSemantics).toBe("replace");
    });

    it("restores original metadata exactly after probe", async () => {
      const host = makeFakeReplaceHost();
      const original = { "session-manager": "hop-value", custom: { nested: "data" } };
      host.getSession("ses_restore").metadata = JSON.parse(JSON.stringify(original));

      const report = await runPermissionMetadataProbe(makeContext(host), "ses_restore");

      expect(report.cleanedUp).toBe(true);
      // Metadata should be restored to original
      expect(host.getSession("ses_restore").metadata).toEqual(original);
    });

    it("accepts all size steps (1024, 8*1024, 64*1024, 256*1024) and reports largest", async () => {
      const host = makeFakeReplaceHost();
      const report = await runPermissionMetadataProbe(makeContext(host), "ses_size");

      // All size steps should pass on a normal host; largest should be 256*1024 = 262144
      expect(report.firstFailure).toBeNull();
      expect(report.largestAcceptedBytes).toBe(256 * 1024);
    });

    it("reports firstFailure when size step fails due to host truncating", async () => {
      const host = makeFakeReplaceHost();
      const badContext: MetadataContext = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
          update: async (input: any) => {
            if (input?.metadata && input?.sessionID) {
              // Truncate strings to 4096 chars to simulate host limit
              const metadata = input.metadata as Record<string, unknown>;
              const perms = metadata[PERMISSIONS_METADATA_KEY] as Record<string, unknown> | undefined;
              if (perms?.probe && typeof perms.probe === "string" && perms.probe.length > 4096) {
                // Truncate it
                metadata[PERMISSIONS_METADATA_KEY] = { ...perms, probe: perms.probe.slice(0, 4096) };
              }
              await host.update(input.sessionID, metadata);
            }
          },
        },
      };

      const report = await runPermissionMetadataProbe(badContext, "ses_size_truncate");

      // First size step (1024) passes, second (8192) should fail with truncation message
      expect(report.largestAcceptedBytes).toBe(1024);
      expect(report.firstFailure).toMatch(/truncated or dropped at 8192 bytes/);
    });

    it("reports firstFailure when host rejects large payload with error", async () => {
      const host = makeFakeReplaceHost();
      const badContext: MetadataContext = {
        session: {
          get: async ({ sessionID }: { sessionID: string }) => host.getSession(sessionID) as never,
          update: async (input: any) => {
            if (input?.metadata && input?.sessionID) {
              const metadata = input.metadata as Record<string, unknown>;
              const perms = metadata[PERMISSIONS_METADATA_KEY] as Record<string, unknown> | undefined;
              // Throw when probe string exceeds 4096 chars
              if (perms?.probe && typeof perms.probe === "string" && perms.probe.length > 4096) {
                throw new Error("payload too large");
              }
              await host.update(input.sessionID, metadata);
            }
          },
        },
      };

      const report = await runPermissionMetadataProbe(badContext, "ses_size_reject");

      // First size step (1024) passes, second (8192) should fail
      expect(report.largestAcceptedBytes).toBe(1024);
      expect(report.firstFailure).toMatch(/^8192 bytes rejected:/);
    });

    it("does not report mergeSemantics='unknown' when the probe succeeds", async () => {
      const host = makeFakeShallowMergeHost();
      const report = await runPermissionMetadataProbe(makeContext(host), "ses_merge_unknown");

      // Once the merge test runs, it should be known
      expect(report.mergeSemantics).not.toBe("unknown");
    });

    it("shallow-merge host cleanup leaves null-valued extras after restoring snapshot", async () => {
      const host = makeFakeShallowMergeHost();
      host.getSession("ses_merge_cleanup").metadata = {};
      const report = await runPermissionMetadataProbe(makeContext(host), "ses_merge_cleanup");

      // Probe creates temp keys; on merge host they can't be deleted, so nulled
      expect(report.cleanedUp).toBe(true);
      expect(
        report.notes.some((n) => n.includes("host cannot delete metadata keys") && n.includes("null-valued"))
      ).toBe(true);
    });

    it("probe on replace host with pre-existing permissions entry restores exactly", async () => {
      const host = makeFakeReplaceHost();
      const seed = {
        [PERMISSIONS_METADATA_KEY]: {
          v: 1,
          records: [
            {
              timestamp: 1000,
              tool: "existing_tool",
              resource: "existing_resource",
              decision: "allowed" as const,
              answer: null,
              source: "event" as const,
            },
          ],
        },
        "session-manager": "hop",
      };
      host.getSession("ses_pre_existing").metadata = JSON.parse(JSON.stringify(seed));

      const report = await runPermissionMetadataProbe(makeContext(host), "ses_pre_existing");

      // Metadata should be restored exactly
      expect(report.cleanedUp).toBe(true);
      expect(host.getSession("ses_pre_existing").metadata).toEqual(seed);
    });
  });

  describe("edge cases", () => {
    it("handles records with optional fields", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host));

      const record: PermissionRecord = {
        timestamp: Date.now(),
        tool: null,
        resource: "test",
        decision: "denied",
        answer: "reject",
        source: "event",
        callID: "call_123",
        // messageID and others omitted
      };

      await store.append("ses_opt", record);
      const read = await store.read("ses_opt");

      expect(read[0]).toHaveProperty("callID", "call_123");
      // undefined fields should not be serialized
      expect(read[0]).not.toHaveProperty("messageID");
    });

    it("handles empty resource strings", async () => {
      const host = makeFakeReplaceHost();
      const store = createMetadataPermissionStore(makeContext(host));

      await store.append("ses_empty_res", makeRecord({ resource: "" }));

      const read = await store.read("ses_empty_res");
      expect(read[0].resource).toBe("");
    });

    it("deep-merge host probe detects nested semantics and reports DEEP merge", async () => {
      const host = makeFakeDeepMergeHost();
      host.getSession("ses_deep").metadata = { "session-manager": "hop-value" };
      const report = await runPermissionMetadataProbe(makeContext(host), "ses_deep");

      // Probe detects deep merge in notes with exact phrase
      expect(report.notes.some((n) => n.includes("DEEP merge"))).toBe(true);
    });
  });
});
