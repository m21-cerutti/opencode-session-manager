/**
 * Independent tests for `src/runtime/permissions.ts` (ADR 0008): the mapping
 * table, the merge rules, the partial flag, the JSONL store (validation,
 * queue, trim, rename retry) and the observe-only recorder.
 *
 * Never touches the real home directory: every store gets an injected
 * `homedir` pointing at a temp dir, and HOME/USERPROFILE point there too (the
 * logger default path also derives from the home directory).
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename as realRename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetLogger, setLogSink, type LogEntry } from "../../src/runtime/logger";
import {
  clip,
  createPermissionStore,
  isValidSessionID,
  joinResources,
  mergePermissions,
  parseStoreLines,
  parseTranscriptCalls,
  permissionsDirectory,
  SESSION_ID_PATTERN,
  startPermissionRecorder,
  TRIM_KEEP_BYTES,
  TRIM_THRESHOLD_BYTES,
  type PermissionStore,
  type StoreLine,
} from "../../src/runtime/permissions";
import { createFakeContext } from "../v2/fake-context";

const SID = "ses_test1";
const OTHER = "ses_test2";
const CALL = "call_1";

// ------------------------------------------------------------------ transcript builders

type State = Record<string, unknown>;
const INPUT = { command: "ls -la" };
const completed: State = { status: "completed", input: INPUT };
const running: State = { status: "running", input: INPUT };
const err = (type: string, message: string): State => ({ status: "error", input: INPUT, error: { type, message } });
const declined = err("aborted", "The user declined this tool call");
const ruleDeny = err("permission.rejected", "Permission denied: shell");
const feedback = err("permission.rejected", "no, use rg instead");
const interrupted = err("aborted", "Tool execution interrupted");
const shutDown = err("aborted", "Interaction cancelled because the location shut down");
const failed = err("tool", "exit code 1");

/** Tool part named `bash`; the permission action is `shell`, so `tool` tells matched from unmatched. */
function part(state: State, id = CALL, created: number | null = 1000): Record<string, unknown> {
  return { type: "tool", id, name: "bash", state, ...(created !== null ? { time: { created } } : {}) };
}

function calls(...parts: Record<string, unknown>[]) {
  return parseTranscriptCalls([{ id: "m1", type: "assistant", time: { created: 900 }, content: parts }]);
}

// ------------------------------------------------------------------ store line builders

const START: StoreLine = { ts: 10, kind: "start", sessionID: SID, startedAt: 10 };
const asked = (extra: Partial<StoreLine> = {}): StoreLine => ({
  ts: 1100,
  kind: "asked",
  sessionID: SID,
  requestID: "per_1",
  callID: CALL,
  action: "shell",
  resources: "ls -la",
  message: "Run ls?",
  ...extra,
});
const replied = (reply: string, extra: Partial<StoreLine> = {}): StoreLine => ({
  ts: 1200,
  kind: "replied",
  sessionID: SID,
  requestID: "per_1",
  reply,
  ...extra,
});
const hook = (effect: string, extra: Partial<StoreLine> = {}): StoreLine => ({
  ts: 1050,
  kind: "hook",
  sessionID: SID,
  callID: CALL,
  action: "shell",
  resources: "ls -la",
  effect,
  ...extra,
});
/** Same as `asked` / `hook` without `source` (a non-tool `permission.assert`). */
const noSource = (line: StoreLine): StoreLine => {
  const { callID: _drop, ...rest } = line;
  return rest;
};

// ------------------------------------------------------------------ expected record builders

const ev = (decision: string, answer: string | null, timestamp: number, inferred = false, tool = "bash") => ({
  timestamp,
  tool,
  resource: "ls -la",
  decision,
  answer,
  source: "event",
  ...(inferred ? { inferred: true } : {}),
});
const tr = (decision: string, answer: string | null, inferred = false, timestamp = 1000) => ({
  timestamp,
  tool: "bash",
  resource: "ls -la",
  decision,
  answer,
  source: "transcript",
  ...(inferred ? { inferred: true } : {}),
});

function merge(lines: StoreLine[], transcript = calls(), compacted = false) {
  return mergePermissions(lines, transcript, { sessionID: SID, compacted });
}

// ================================================================== mapping table

describe("mapping table (ADR 0008, 18 rows)", () => {
  // [row, name, lines, transcript calls, expected records]
  const rows: Array<[number, string, StoreLine[], ReturnType<typeof calls>, unknown[]]> = [
    [1, "asked + replied once", [asked(), replied("once")], calls(part(completed)), [ev("asked", "once", 1100)]],
    [1, "asked + replied once, part failed => asked/once only (no failed row)", [asked(), replied("once")], calls(part(failed)), [ev("asked", "once", 1100)]],
    [1, "asked + replied always", [asked(), replied("always")], calls(part(completed)), [ev("asked", "always", 1100)]],
    [2, "asked + replied reject (declined part)", [asked(), replied("reject")], calls(part(declined)), [ev("denied", "reject", 1100)]],
    [3, "asked + replied reject, part interrupted", [asked(), replied("reject")], calls(part(interrupted)), [ev("interrupted", null, 1100)]],
    [3, "asked + replied reject, part location shut down", [asked(), replied("reject")], calls(part(shutDown)), [ev("interrupted", null, 1100)]],
    // No `replied` rows, asked form and hook-ask form (hook ask without asked).
    [4, "asked, no replied, part completed", [asked()], calls(part(completed)), [ev("asked", "always", 1100, true)]],
    [4, "hook ask, no asked, part completed", [hook("ask")], calls(part(completed)), [ev("asked", "always", 1050, true)]],
    [4, "asked, no replied, part failed => asked/always inferred (not failed)", [asked()], calls(part(failed)), [ev("asked", "always", 1100, true)]],
    [4, "hook ask, no asked, part failed => asked/always inferred (not failed)", [hook("ask")], calls(part(failed)), [ev("asked", "always", 1050, true)]],
    [5, "asked, no replied, part declined", [asked()], calls(part(declined)), [ev("denied", "reject", 1100, true)]],
    [5, "hook ask, part declined", [hook("ask")], calls(part(declined)), [ev("denied", "reject", 1050, true)]],
    [6, "asked, no replied, part rule deny", [asked()], calls(part(ruleDeny)), [ev("denied", null, 1100, true)]],
    [6, "hook ask, part rule deny", [hook("ask")], calls(part(ruleDeny)), [ev("denied", null, 1050, true)]],
    [7, "asked, no replied, part feedback reject", [asked()], calls(part(feedback)), [ev("denied", "reject", 1100, true)]],
    [7, "hook ask, part feedback reject", [hook("ask")], calls(part(feedback)), [ev("denied", "reject", 1050, true)]],
    [8, "asked, no replied, part interrupted", [asked()], calls(part(interrupted)), [ev("interrupted", null, 1100, true)]],
    [8, "hook ask, part location shut down", [hook("ask")], calls(part(shutDown)), [ev("interrupted", null, 1050, true)]],
    [9, "asked, no replied, part running", [asked()], calls(part(running)), [ev("asked", null, 1100, true)]],
    [9, "hook ask, part running", [hook("ask")], calls(part(running)), [ev("asked", null, 1050, true)]],
    [10, "asked without source", [noSource(asked())], calls(), [ev("asked", null, 1100, true, "shell")]],
    [10, "hook ask without source", [noSource(hook("ask"))], calls(), [ev("asked", null, 1050, true, "shell")]],
    [10, "asked whose part is outside the window", [asked({ callID: "call_gone" })], calls(), [ev("asked", null, 1100, true, "shell")]],
    [11, "hook allow", [hook("allow")], calls(part(completed)), [ev("allowed", null, 1050)]],
    [11, "hook allow, part failed => only the allowed record (no failed row)", [hook("allow")], calls(part(failed)), [ev("allowed", null, 1050)]],
    [12, "hook deny", [noSource(hook("deny"))], calls(), [ev("denied", null, 1050, false, "shell")]],
    [12, "hook deny, part failed => only the denied record (no failed row)", [hook("deny")], calls(part(failed)), [ev("denied", null, 1050)]],
    [13, "transcript only: declined", [], calls(part(declined)), [tr("denied", "reject")]],
    [13, "transcript only: declined with a non-aborted error type stays denied (not failed)", [], calls(part(err("tool", "The user declined this tool call"))), [tr("denied", "reject")]],
    [14, "transcript only: rule deny", [], calls(part(ruleDeny)), [tr("denied", null)]],
    [15, "transcript only: feedback reject", [], calls(part(feedback)), [tr("denied", "reject", true)]],
    [15, "transcript only: permission.rejected with a tool-like message stays denied (not failed)", [], calls(part(err("permission.rejected", "exit code 1"))), [tr("denied", "reject", true)]],
    [16, "transcript only: interrupted", [], calls(part(interrupted)), [tr("interrupted", null)]],
    [16, "transcript only: location shut down", [], calls(part(shutDown)), [tr("interrupted", null)]],
    [17, "transcript only: completed", [], calls(part(completed)), [tr("allowed", null, true)]],
    [18, "transcript only: failed => failed/null, no inferred key", [], calls(part(failed)), [tr("failed", null)]],
    [18, "transcript only: failed with an unknown error type => failed/null", [], calls(part(err("unknown", "boom"))), [tr("failed", null)]],
    // Choices outside the table (ADR 0008 Merge rules — "running" and "streaming").
    [0, "transcript only: running => no record", [], calls(part(running)), []],
    [0, "transcript only: streaming => no record", [], calls(part({ status: "streaming", input: INPUT })), []],
  ];

  it("covers all 18 rows (1..18, nothing else)", () => {
    const numbered = [...new Set(rows.map(([row]) => row).filter((row) => row > 0))].sort((a, b) => a - b);
    expect(numbered).toStrictEqual(Array.from({ length: 18 }, (_, index) => index + 1));
  });

  it.each(rows)("row %i: %s", (_row, _name, lines, transcript, expected) => {
    const result = merge([START, ...lines], transcript);
    expect(result.records).toStrictEqual(expected);
  });
});

// ================================================================== merge rules

describe("merge rules", () => {
  it("collapses hook ask + asked + replied into ONE record with the first ts", () => {
    const result = merge([START, asked(), hook("ask"), replied("once")], calls(part(completed)));
    expect(result.records).toStrictEqual([ev("asked", "once", 1050)]);
  });

  it("keeps the first ts when the asked line is the earliest", () => {
    const result = merge([START, asked({ ts: 1000 }), hook("ask", { ts: 1040 }), replied("always")], calls(part(completed)));
    expect(result.records).toStrictEqual([ev("asked", "always", 1000)]);
  });

  it("hook allow is one record", () => {
    expect(merge([START, hook("allow")], calls(part(completed))).records).toStrictEqual([ev("allowed", null, 1050)]);
  });

  it("a part matches every record with the same source.id", () => {
    const result = merge(
      [START, hook("allow"), hook("allow", { ts: 1060, resources: "b.txt" })],
      calls(part(completed))
    );
    expect(result.records).toStrictEqual([ev("allowed", null, 1050), { ...ev("allowed", null, 1060), resource: "b.txt" }]);
    expect(result.partial).toBe(false);
  });

  it("joins hook ask + asked without source on (action, resources): same => 1 record", () => {
    const result = merge([START, noSource(asked()), noSource(hook("ask"))]);
    expect(result.records).toStrictEqual([ev("asked", null, 1050, true, "shell")]);
  });

  it("joins hook ask + asked without source on (action, resources): different resources => 2 records", () => {
    const result = merge([START, noSource(asked()), noSource(hook("ask", { resources: "pwd" }))]);
    expect(result.records).toStrictEqual([
      { ...ev("asked", null, 1050, true, "shell"), resource: "pwd" },
      ev("asked", null, 1100, true, "shell"),
    ]);
  });

  it("hook ask + asked that differ ONLY by callID => 2 records", () => {
    const result = merge([START, asked({ callID: "call_2" }), hook("ask")]);
    expect(result.records).toStrictEqual([ev("asked", null, 1050, true, "shell"), ev("asked", null, 1100, true, "shell")]);
  });

  it("hook ask + asked that differ ONLY by action => 2 records", () => {
    const result = merge([START, asked({ action: "edit" }), hook("ask")]);
    expect(result.records).toStrictEqual([ev("asked", null, 1050, true, "shell"), ev("asked", null, 1100, true, "edit")]);
  });

  it("two hook asks + ONE asked with the same key: the asked pairs with exactly one hook ask", () => {
    const result = merge([START, asked(), hook("ask"), hook("ask", { ts: 1070 })], calls(part(completed)));
    expect(result.records).toStrictEqual([ev("asked", "always", 1050, true), ev("asked", "always", 1070, true)]);
  });

  it("a replied line with an unknown reply is ignored (falls back to the no-replied inference)", () => {
    const result = merge([START, asked(), replied("maybe")], calls(part(completed)));
    expect(result.records).toStrictEqual([ev("asked", "always", 1100, true)]);
  });

  it("a replied line without asked produces no record", () => {
    expect(merge([START, replied("once")]).records).toStrictEqual([]);
  });

  it("a real replied reject + interrupted part => interrupted/null with no inferred key", () => {
    const result = merge([START, asked(), replied("reject")], calls(part(interrupted)));
    expect(result.records).toStrictEqual([ev("interrupted", null, 1100)]);
    expect(Object.keys(result.records[0])).not.toContain("inferred");
  });

  it("no replied + interrupted part => interrupted/null inferred", () => {
    const result = merge([START, asked()], calls(part(interrupted)));
    expect(result.records).toStrictEqual([ev("interrupted", null, 1100, true)]);
  });

  it.each([
    ["declined", declined, tr("denied", "reject")],
    ["feedbackReject", feedback, tr("denied", "reject", true)],
    ["ruleDeny", ruleDeny, tr("denied", null)],
  ])("hook allow + %s part => the allowed event row AND the denied transcript row", (_kind, state, denied) => {
    const result = merge([START, hook("allow")], calls(part(state)));
    expect(result.records).toStrictEqual([denied, ev("allowed", null, 1050)]);
  });

  it("hook deny + rule-deny part => exactly one denied row (no duplicate)", () => {
    const result = merge([START, hook("deny")], calls(part(ruleDeny)));
    expect(result.records).toStrictEqual([ev("denied", null, 1050)]);
  });

  it("ignores store lines of another session", () => {
    const result = merge(
      [START, hook("allow", { sessionID: OTHER }), asked({ sessionID: OTHER }), { ts: 5, kind: "trimmed", sessionID: OTHER, dropped: 3 }],
      calls(part(completed))
    );
    expect(result.records).toStrictEqual([tr("allowed", null, true)]);
    expect(result.partialReasons.some((reason) => reason.includes("trimmed"))).toBe(false);
  });

  it("sorts ascending by timestamp, ties keep insertion order (recorded before transcript)", () => {
    const result = merge(
      [
        START,
        hook("allow", { ts: 3000, callID: "c3" }),
        asked({ ts: 1000, callID: "c1", requestID: "r1" }),
        hook("allow", { ts: 1000, callID: "c2" }),
      ],
      calls(part(completed, "c1", 500), part(completed, "c2", 600), part(completed, "c3", 700), part(ruleDeny, "c4", 1000))
    );
    expect(result.records).toStrictEqual([
      ev("asked", "always", 1000, true),
      ev("allowed", null, 1000),
      tr("denied", null, false, 1000),
      ev("allowed", null, 3000),
    ]);
  });

  it("two transcript-only failed calls sort ascending by part time (not transcript order)", () => {
    const result = merge([START], calls(part(failed, "c2", 2000), part(failed, "c1", 1500)));
    expect(result.records).toStrictEqual([tr("failed", null, false, 1500), tr("failed", null, false, 2000)]);
  });

  it("a transcript-only failed record takes tool from the part name and resource from the input", () => {
    const transcript = parseTranscriptCalls([
      {
        id: "m1",
        type: "assistant",
        time: { created: 900 },
        content: [{ type: "tool", id: "c9", name: "read", state: { status: "error", input: { filePath: "x.txt" }, error: { type: "tool", message: "ENOENT" } }, time: { created: 1234 } }],
      },
    ]);
    expect(merge([START], transcript).records).toStrictEqual([
      { timestamp: 1234, tool: "read", resource: "x.txt", decision: "failed", answer: null, source: "transcript" },
    ]);
  });
});

// ================================================================== partial flag

describe("partial flag", () => {
  const reasonA = (count: number) =>
    `${count} completed or failed tool call(s) have no recorded permission record (an approved ask may be missing)`;
  const REASON_A = reasonA(1);
  const REASON_B = "the transcript window is cut by a compaction (older tool calls are not visible)";
  const REASON_C_LATE = "the recorder started after the first tool call of the session (earlier permission events were not recorded)";
  const REASON_C_MISSING =
    "the recorder start marker is missing (the recorder was not running, or the session started before the plugin loaded)";
  const REASON_C_UNKNOWN = "call times unknown (no tool call has a time.created), so the recorder start marker cannot be checked";

  it("(a) a completed call without a recorded record => partial", () => {
    const result = merge([START], calls(part(completed)));
    expect(result.partial).toBe(true);
    expect(result.partialReasons).toStrictEqual([REASON_A]);
  });

  it("(a) a `failed` call with no recorded record DOES add the (a) reason", () => {
    // Owner decision (ADR 0008): a failed call ran, so it was permitted; rule (a) counts it.
    const result = merge([START], calls(part(failed)));
    expect(result).toStrictEqual({ sessionID: SID, partial: true, partialReasons: [REASON_A], records: [tr("failed", null)] });
  });

  it.each([
    ["hook allow", [hook("allow")], [ev("allowed", null, 1050)]],
    ["asked (no replied)", [asked()], [ev("asked", "always", 1100, true)]],
    ["asked + replied once", [asked(), replied("once")], [ev("asked", "once", 1100)]],
  ])("(a) a `failed` call WITH a recorded record (%s) does not add the (a) reason", (_name, lines, expected) => {
    const result = merge([START, ...lines], calls(part(failed)));
    expect(result).toStrictEqual({ sessionID: SID, partial: false, partialReasons: [], records: expected });
  });

  it("(a) a mixed transcript (completed + failed, no records) => partial with count 2", () => {
    const result = merge([START], calls(part(completed, "c1", 1000), part(failed, "c2", 1100)));
    expect(result).toStrictEqual({
      sessionID: SID,
      partial: true,
      partialReasons: [reasonA(2)],
      records: [tr("allowed", null, true, 1000), tr("failed", null, false, 1100)],
    });
  });

  it("(a) a running call with no record does not add the (a) reason", () => {
    const result = merge([START], calls(part(running)));
    expect(result).toStrictEqual({ sessionID: SID, partial: false, partialReasons: [], records: [] });
  });

  it("(b) a compaction => partial", () => {
    const result = merge([], calls(), true);
    expect(result.partial).toBe(true);
    expect(result.partialReasons).toStrictEqual([REASON_B]);
  });

  it("(c) a start marker later than the first call => partial", () => {
    const result = merge([{ ...START, startedAt: 2000 }, hook("allow")], calls(part(completed)));
    expect(result.partialReasons).toStrictEqual([REASON_C_LATE]);
    expect(result.partial).toBe(true);
  });

  it("(c) uses the EARLIEST of several start lines", () => {
    const result = merge(
      [{ ...START, startedAt: 5000 }, { ...START, ts: 20, startedAt: 500 }, hook("allow")],
      calls(part(completed))
    );
    expect(result.partialReasons).toStrictEqual([]);
    expect(result.partial).toBe(false);
  });

  it("(c) startedAt === first call time => not partial", () => {
    const result = merge([{ ...START, startedAt: 1000 }, hook("allow")], calls(part(completed)));
    expect(result.partialReasons).toStrictEqual([]);
    expect(result.partial).toBe(false);
  });

  it("(c) a missing start marker with calls => partial", () => {
    const result = merge([hook("allow")], calls(part(completed)));
    expect(result.partialReasons).toStrictEqual([REASON_C_MISSING]);
  });

  it("(c) is skipped when the transcript has no call", () => {
    const result = merge([], calls());
    expect(result).toStrictEqual({ sessionID: SID, partial: false, partialReasons: [], records: [] });
  });

  it("(c) fails closed when no call has a time (created === 0)", () => {
    const transcript = parseTranscriptCalls([{ id: "m1", type: "assistant", content: [part(completed, CALL, null)] }]);
    expect(transcript[0].created).toBe(0);
    const result = merge([START, hook("allow")], transcript);
    expect(result.partial).toBe(true);
    expect(result.partialReasons).toStrictEqual([REASON_C_UNKNOWN]);
  });

  it("(d) a trimmed marker => partial with the dropped count", () => {
    const result = merge([START, { ts: 5, kind: "trimmed", dropped: 7 }], calls());
    expect(result.partial).toBe(true);
    expect(result.partialReasons).toStrictEqual(["the permission store was trimmed (7 older line(s) dropped)"]);
  });

  it("transcript-only denials, declines and interruptions do not set partial", () => {
    const result = merge(
      [START],
      calls(part(declined, "c1"), part(ruleDeny, "c2"), part(feedback, "c3"), part(interrupted, "c4"), part(shutDown, "c5"))
    );
    expect(result.records).toHaveLength(5);
    expect(result.partialReasons).toStrictEqual([]);
    expect(result.partial).toBe(false);
  });

  it("inferred alone does not set partial", () => {
    const result = merge([START, hook("ask")], calls(part(running)));
    expect(result.records).toStrictEqual([ev("asked", null, 1050, true)]);
    expect(result.partial).toBe(false);
  });
});

// ================================================================== store

describe("permission store", () => {
  let root: string;
  let home: string;
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let logs: LogEntry[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sm-perm-store-"));
    home = join(root, "home");
    await mkdir(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    logs = [];
    setLogSink((entry) => logs.push(entry));
  });

  afterEach(async () => {
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    resetLogger();
    await rm(root, { recursive: true, force: true });
  });

  const dir = () => permissionsDirectory(home);
  const file = (sessionID = SID) => join(dir(), `${sessionID}.jsonl`);
  const lineText = (line: StoreLine) => `${JSON.stringify(line)}\n`;

  it("exports the ADR constants", () => {
    expect(TRIM_THRESHOLD_BYTES).toBe(256 * 1024);
    expect(TRIM_KEEP_BYTES).toBe(128 * 1024);
    expect(SESSION_ID_PATTERN.source).toBe("^ses_[A-Za-z0-9]+$");
  });

  it("builds the path under <home>/.local/share/opencode/session-manager/permissions", () => {
    const store = createPermissionStore({ homedir: () => home });
    expect(store.filePath(SID)).toBe(join(home, ".local", "share", "opencode", "session-manager", "permissions", `${SID}.jsonl`));
  });

  it.each(["ses_a/../x", "ses_a\\..\\x", "", "abc_123", "ses_", "ses_a b", "../ses_a"])(
    "rejects session id %j: filePath throws, append writes nothing, read returns []",
    async (bad) => {
      const store = createPermissionStore({ homedir: () => home });
      expect(isValidSessionID(bad)).toBe(false);
      expect(() => store.filePath(bad)).toThrow();
      await store.append(bad, { ts: 1, kind: "hook", sessionID: bad });
      await store.flush();
      expect(await store.read(bad)).toStrictEqual([]);
      expect(existsSync(dir()) ? await readdir(dir()) : []).toStrictEqual([]);
      expect(await readdir(home)).toStrictEqual([]);
    }
  );

  it("isValidSessionID accepts only ^ses_[A-Za-z0-9]+$ strings", () => {
    expect(isValidSessionID("ses_Abc123")).toBe(true);
    expect(isValidSessionID(42)).toBe(false);
    expect(isValidSessionID(undefined)).toBe(false);
    expect(isValidSessionID("ses_abc\n")).toBe(false);
  });

  it("append then read roundtrips the lines", async () => {
    const store = createPermissionStore({ homedir: () => home });
    const lines: StoreLine[] = [START, hook("allow"), asked(), replied("once")];
    for (const line of lines) await store.append(SID, line);
    expect(await store.read(SID)).toStrictEqual(lines);
    expect(await readFile(file(), "utf8")).toBe(lines.map(lineText).join(""));
  });

  it("read of a missing file returns []", async () => {
    const store = createPermissionStore({ homedir: () => home });
    expect(await store.read(SID)).toStrictEqual([]);
  });

  it("read drops lines of another session (keeps lines without sessionID)", async () => {
    await mkdir(dir(), { recursive: true });
    const marker: StoreLine = { ts: 1, kind: "trimmed", dropped: 2 };
    await writeFile(file(), [marker, hook("allow", { sessionID: OTHER }), hook("deny")].map(lineText).join(""), "utf8");
    const store = createPermissionStore({ homedir: () => home });
    expect(await store.read(SID)).toStrictEqual([marker, hook("deny")]);
  });

  it("parseStoreLines skips malformed lines", () => {
    const text = [
      "garbage",
      '{"ts":1}',
      '{"kind":"hook"}',
      '{"ts":"x","kind":"hook"}',
      '{"ts":1,"kind":"weird"}',
      "[1,2]",
      "",
      '{"ts":2,"kind":"hook","sessionID":"ses_a","extra":1,"dropped":"x","startedAt":null}',
      '  {"ts":3,"kind":"trimmed","dropped":4}  ',
    ].join("\n");
    expect(parseStoreLines(text)).toStrictEqual([
      { ts: 2, kind: "hook", sessionID: "ses_a" },
      { ts: 3, kind: "trimmed", dropped: 4 },
    ]);
  });

  it("serializes writes per file: a slow first write finishes before a fast second one starts", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const store = createPermissionStore({
      homedir: () => home,
      fs: {
        mkdir: async () => undefined,
        stat: async () => {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
        appendFile: async (_path, data) => {
          const id = (JSON.parse(data) as StoreLine).callID;
          order.push(`${id}:start`);
          if (id === "slow") await gate;
          order.push(`${id}:end`);
        },
      },
    });
    const first = store.append(SID, hook("allow", { callID: "slow" }));
    const second = store.append(SID, hook("allow", { callID: "fast" }));
    // Every fake resolves through microtasks only; one macrotask turn drains them all.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toStrictEqual(["slow:start"]);
    release();
    await Promise.all([first, second]);
    expect(order).toStrictEqual(["slow:start", "slow:end", "fast:start", "fast:end"]);
  });

  it("flush() waits for queued appends", async () => {
    const store = createPermissionStore({ homedir: () => home });
    void store.append(SID, hook("allow"));
    void store.append(SID, hook("deny"));
    await store.flush();
    expect(await readFile(file(), "utf8")).toBe(lineText(hook("allow")) + lineText(hook("deny")));
  });

  it("truncates joined resources and the asked message to 200 characters (recorder -> store -> read)", async () => {
    const store = createPermissionStore({ homedir: () => home });
    const fake = createFakeContext({ directory: root, withEventSubscribe: true, withPermissionHook: true });
    const controller = new AbortController();
    const recorder = await startPermissionRecorder(fake.ctx, { signal: controller.signal, store, now: () => 7 });
    const resources = ["a".repeat(150), "b".repeat(100)];
    fake.hooks[0].callback({ sessionID: SID, action: "shell", resources, source: { type: "tool", messageID: "m", id: CALL }, effect: "allow" });
    fake.events!.push({
      type: "permission.asked",
      data: { id: "per_1", sessionID: SID, action: "shell", resources, message: "m".repeat(300) },
    });
    await fake.events!.idle();
    controller.abort();
    await recorder.stop();
    await store.flush();

    const joined = `${"a".repeat(150)}, ${"b".repeat(100)}`.slice(0, 200);
    expect(joinResources(resources)).toBe(joined);
    expect(clip("x".repeat(201))).toBe("x".repeat(200));
    expect(await store.read(SID)).toStrictEqual([
      { ts: 7, kind: "start", sessionID: SID, startedAt: 7 },
      { ts: 7, kind: "hook", sessionID: SID, callID: CALL, action: "shell", resources: joined, effect: "allow" },
      { ts: 7, kind: "asked", sessionID: SID, requestID: "per_1", action: "shell", resources: joined, message: "m".repeat(200) },
    ]);
  });

  // ---------------------------------------------------------------- remove (session_delete)

  /** Write raw text to `<dir>/<name>` (creates the directory). */
  async function seedFile(name: string, text = lineText(hook("allow"))): Promise<string> {
    await mkdir(dir(), { recursive: true });
    const path = join(dir(), name);
    await writeFile(path, text, "utf8");
    return path;
  }

  it("remove deletes the session file AND its leftover .tmp, returns true", async () => {
    await seedFile(`${SID}.jsonl`);
    await seedFile(`${SID}.jsonl.tmp`, "partial trim output");
    const store = createPermissionStore({ homedir: () => home });
    expect(await store.remove(SID)).toBe(true);
    expect(await readdir(dir())).toStrictEqual([]);
  });

  it("remove deletes a lone leftover .tmp (no .jsonl), returns true", async () => {
    await seedFile(`${SID}.jsonl.tmp`, "partial trim output");
    const store = createPermissionStore({ homedir: () => home });
    expect(await store.remove(SID)).toBe(true);
    expect(await readdir(dir())).toStrictEqual([]);
  });

  it("remove leaves another session's file (and its .tmp) untouched", async () => {
    await seedFile(`${SID}.jsonl`);
    const otherText = lineText(hook("deny", { sessionID: OTHER }));
    await seedFile(`${OTHER}.jsonl`, otherText);
    await seedFile(`${OTHER}.jsonl.tmp`, "other tmp");
    const store = createPermissionStore({ homedir: () => home });
    expect(await store.remove(SID)).toBe(true);
    expect((await readdir(dir())).sort()).toStrictEqual([`${OTHER}.jsonl`, `${OTHER}.jsonl.tmp`]);
    expect(await readFile(file(OTHER), "utf8")).toBe(otherText);
  });

  it("a second remove of an already missing file returns true (idempotent)", async () => {
    await seedFile(`${SID}.jsonl`);
    const store = createPermissionStore({ homedir: () => home });
    expect(await store.remove(SID)).toBe(true);
    expect(await store.remove(SID)).toBe(true);
    expect(await readdir(dir())).toStrictEqual([]);
  });

  it("remove of a session that never had a file returns true and creates nothing", async () => {
    const store = createPermissionStore({ homedir: () => home });
    expect(await store.remove(SID)).toBe(true);
    expect(await readdir(home)).toStrictEqual([]);
  });

  it.each(["../ses_abc", "bad", "ses_a/../x"])(
    "remove(%j) of an invalid id returns false, logs a warning and touches nothing (incl. path-escape targets)",
    async (bad) => {
      // Seed every file a plain path-join of the bad id would reach.
      await seedFile(`${SID}.jsonl`);
      await seedFile("bad.jsonl");
      await seedFile("x.jsonl");
      const parent = join(dir(), "..");
      await writeFile(join(parent, "ses_abc.jsonl"), "escape target", "utf8");
      const listing = async () => ({ dir: (await readdir(dir())).sort(), parent: (await readdir(parent)).sort() });
      const before = await listing();
      expect(before).toStrictEqual({
        dir: ["bad.jsonl", `${SID}.jsonl`, "x.jsonl"].sort(),
        parent: ["permissions", "ses_abc.jsonl"],
      });

      const store = createPermissionStore({ homedir: () => home });
      expect(await store.remove(bad)).toBe(false);
      expect(await listing()).toStrictEqual(before);
      expect(logs.some((entry) => entry.level === "warn" && entry.message.includes("remove failed"))).toBe(true);
    }
  );

  it("an append queued BEFORE remove is removed too (remove runs after it on the per-file queue)", async () => {
    const store = createPermissionStore({ homedir: () => home });
    const pending = store.append(SID, hook("allow"));
    const removed = store.remove(SID);
    await Promise.all([pending, removed]);
    expect(await removed).toBe(true);
    expect(existsSync(file())).toBe(false);
    expect(existsSync(dir()) ? await readdir(dir()) : []).toStrictEqual([]);
  });

  it("an append AFTER remove recreates a fresh file with only the late line (accepted late-event caveat)", async () => {
    const store = createPermissionStore({ homedir: () => home });
    await store.append(SID, hook("allow"));
    await store.append(SID, hook("deny"));
    expect(await store.remove(SID)).toBe(true);
    const late = asked();
    await store.append(SID, late);
    expect(await readFile(file(), "utf8")).toBe(lineText(late));
    expect(await store.read(SID)).toStrictEqual([late]);
  });

  it("an injected rm failure returns false, never throws, logs a warning, keeps the file", async () => {
    await seedFile(`${SID}.jsonl`);
    const attempts: string[] = [];
    const store = createPermissionStore({
      homedir: () => home,
      fs: {
        rm: async (path) => {
          attempts.push(path);
          throw Object.assign(new Error("EACCES: rm"), { code: "EACCES" });
        },
      },
    });
    await expect(store.remove(SID)).resolves.toBe(false);
    expect(attempts).toStrictEqual([file()]);
    expect(existsSync(file())).toBe(true);
    expect(logs.some((entry) => entry.level === "warn" && entry.message === "permissions store: remove failed")).toBe(true);
  });

  it("remove waits behind a held append on the same file (order recorded outside the fake)", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const store = createPermissionStore({
      homedir: () => home,
      fs: {
        mkdir: async () => undefined,
        stat: async () => {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
        appendFile: async () => {
          order.push("append:start");
          await gate;
          order.push("append:end");
        },
        rm: async (path) => {
          order.push(path.endsWith(".tmp") ? "rm:tmp" : "rm:jsonl");
        },
      },
    });
    const appending = store.append(SID, hook("allow"));
    const removing = store.remove(SID);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toStrictEqual(["append:start"]);
    release();
    await appending;
    expect(await removing).toBe(true);
    expect(order).toStrictEqual(["append:start", "append:end", "rm:jsonl", "rm:tmp"]);
  });

  // ---------------------------------------------------------------- trim

  /** Regular store lines of ~150 bytes each. */
  function regularLine(index: number): string {
    return JSON.stringify({ ts: index, kind: "hook", sessionID: SID, callID: `c${index}`, action: "shell", resources: "r".repeat(80), effect: "allow" });
  }

  const OLD_MARKER = JSON.stringify({ ts: 1, kind: "trimmed", dropped: 11 });

  /** Seed a file of `targetBytes` or more: an earlier marker plus numbered regular lines. */
  async function seedBigFile(targetBytes: number): Promise<string[]> {
    const regular: string[] = [];
    let size = Buffer.byteLength(OLD_MARKER) + 1;
    while (size < targetBytes) {
      const line = regularLine(regular.length);
      regular.push(line);
      size += Buffer.byteLength(line) + 1;
    }
    await mkdir(dir(), { recursive: true });
    await writeFile(file(), `${[OLD_MARKER, ...regular].join("\n")}\n`, "utf8");
    return regular;
  }

  const NEW_LINE: StoreLine = { ts: 999_999, kind: "hook", sessionID: SID, callID: "newest", action: "shell", resources: "x", effect: "allow" };

  async function expectTrimmed(regular: string[]): Promise<void> {
    const content = await readFile(file(), "utf8");
    const lines = content.split("\n").filter((line) => line !== "");
    expect(lines[0]).toBe(OLD_MARKER);
    const marker = JSON.parse(lines[1]) as StoreLine;
    expect(marker.kind).toBe("trimmed");
    expect(marker.ts).toBe(4242);
    const kept = lines.slice(2, -1);
    expect(marker.dropped).toBe(regular.length - kept.length);
    expect(kept).toStrictEqual(regular.slice(regular.length - kept.length));
    expect(kept).not.toContain(regular[0]);
    expect(kept[kept.length - 1]).toBe(regular[regular.length - 1]);
    expect(lines[lines.length - 1]).toBe(JSON.stringify(NEW_LINE));
    const size = (await stat(file())).size;
    expect(size).toBeLessThanOrEqual(128 * 1024 + Buffer.byteLength(lineText(NEW_LINE)));
    expect(size).toBeGreaterThan(128 * 1024 - 1024);
    expect(existsSync(`${file()}.tmp`)).toBe(false);
  }

  it("trims a ~300 KiB file to ~128 KiB, keeps the old marker, writes one new marker", async () => {
    const regular = await seedBigFile(300 * 1024);
    const store = createPermissionStore({ homedir: () => home, now: () => 4242, retryDelayMs: 0 });
    await store.append(SID, NEW_LINE);
    await expectTrimmed(regular);
  });

  it("does NOT trim when the append lands exactly at 256 KiB", async () => {
    const appended = lineText(NEW_LINE);
    const target = 256 * 1024 - Buffer.byteLength(appended);
    const lines: string[] = [];
    let size = 0;
    while (size + 300 < target) {
      const line = regularLine(lines.length);
      lines.push(line);
      size += Buffer.byteLength(line) + 1;
    }
    const padBase = JSON.stringify({ ts: 0, kind: "hook", sessionID: SID, resources: "" });
    lines.push(JSON.stringify({ ts: 0, kind: "hook", sessionID: SID, resources: "p".repeat(target - size - Buffer.byteLength(padBase) - 1) }));
    const original = `${lines.join("\n")}\n`;
    expect(Buffer.byteLength(original)).toBe(target);
    await mkdir(dir(), { recursive: true });
    await writeFile(file(), original, "utf8");

    const store = createPermissionStore({ homedir: () => home, now: () => 4242 });
    await store.append(SID, NEW_LINE);
    expect(await readFile(file(), "utf8")).toBe(original + appended);
  });

  function failingRename(code: string, failures: number) {
    const attempts: string[] = [];
    const rename = async (from: string, to: string) => {
      attempts.push(code);
      if (attempts.length <= failures) throw Object.assign(new Error(`${code}: rename`), { code });
      await realRename(from, to);
    };
    return { attempts, rename };
  }

  it.each(["EPERM", "EBUSY"])("%s on rename: exactly 5 attempts, trim skipped, .tmp removed", async (code) => {
    await seedBigFile(300 * 1024);
    const original = await readFile(file(), "utf8");
    const { attempts, rename } = failingRename(code, Infinity);
    const store = createPermissionStore({ homedir: () => home, now: () => 4242, retryDelayMs: 0, fs: { rename } });
    await store.append(SID, NEW_LINE);
    expect(attempts).toHaveLength(5);
    expect(await readFile(file(), "utf8")).toBe(original + lineText(NEW_LINE));
    expect(existsSync(`${file()}.tmp`)).toBe(false);
    expect(logs.some((entry) => entry.level === "warn" && entry.message.includes("trim skipped"))).toBe(true);
  });

  it("a non-retryable rename error: 1 attempt, trim abandoned, line still appended", async () => {
    await seedBigFile(300 * 1024);
    const original = await readFile(file(), "utf8");
    const { attempts, rename } = failingRename("EACCES", Infinity);
    const store = createPermissionStore({ homedir: () => home, now: () => 4242, retryDelayMs: 0, fs: { rename } });
    await store.append(SID, NEW_LINE);
    expect(attempts).toHaveLength(1);
    expect(await readFile(file(), "utf8")).toBe(original + lineText(NEW_LINE));
    expect(existsSync(`${file()}.tmp`)).toBe(false);
    expect(logs.some((entry) => entry.level === "warn" && entry.message.includes("trim failed"))).toBe(true);
  });

  it("rename fails twice with EPERM then succeeds: 3 attempts, file trimmed", async () => {
    const regular = await seedBigFile(300 * 1024);
    const { attempts, rename } = failingRename("EPERM", 2);
    const store = createPermissionStore({ homedir: () => home, now: () => 4242, retryDelayMs: 0, fs: { rename } });
    await store.append(SID, NEW_LINE);
    expect(attempts).toHaveLength(3);
    await expectTrimmed(regular);
  });
});

// ================================================================== recorder

describe("permission recorder", () => {
  let root: string;
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let logs: LogEntry[];
  let logWaiters: Array<{ match: string; resolve: () => void }>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sm-perm-rec-"));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    logs = [];
    logWaiters = [];
    setLogSink((entry) => {
      logs.push(entry);
      logWaiters = logWaiters.filter((waiter) => {
        if (!entry.message.includes(waiter.match)) return true;
        waiter.resolve();
        return false;
      });
    });
  });

  afterEach(async () => {
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    resetLogger();
    await rm(root, { recursive: true, force: true });
  });

  /** Resolves when a log entry containing `match` arrives (or already arrived). */
  function logged(match: string): Promise<void> {
    if (logs.some((entry) => entry.message.includes(match))) return Promise.resolve();
    return new Promise<void>((resolve) => logWaiters.push({ match, resolve }));
  }

  const warned = (match: string) => logs.some((entry) => entry.level === "warn" && entry.message.includes(match));

  /** In-memory store: `append` records synchronously (before its first await); `remove` calls are recorded. */
  function memoryStore(): PermissionStore & { appended: Array<{ sessionID: string; line: StoreLine }>; removed: string[] } {
    const appended: Array<{ sessionID: string; line: StoreLine }> = [];
    const removed: string[] = [];
    return {
      appended,
      removed,
      filePath: (sessionID) => sessionID,
      append: async (sessionID, line) => {
        appended.push({ sessionID, line });
      },
      read: async () => [],
      remove: async (sessionID) => {
        removed.push(sessionID);
        return true;
      },
      flush: async () => undefined,
    };
  }

  function clock(start = 100, step = 10) {
    let value = start;
    return () => {
      value += step;
      return value;
    };
  }

  async function start(options: { event?: boolean; hook?: boolean } = { event: true, hook: true }) {
    const fake = createFakeContext({ directory: root, withEventSubscribe: options.event, withPermissionHook: options.hook });
    const store = memoryStore();
    const controller = new AbortController();
    const recorder = await startPermissionRecorder(fake.ctx, { signal: controller.signal, store, now: clock() });
    return { fake, store, controller, recorder };
  }

  const askedEvent = (sessionID: unknown) => ({
    type: "permission.asked",
    data: {
      id: "per_1",
      sessionID,
      action: "shell",
      resources: ["ls", "pwd"],
      source: { type: "tool", messageID: "msg_1", id: CALL },
      message: "Run ls?",
    },
  });
  const repliedEvent = (sessionID: unknown) => ({ type: "permission.replied", data: { sessionID, requestID: "per_1", reply: "once" } });

  it("records permission.asked / replied with a single start line per session", async () => {
    const { fake, store, controller, recorder } = await start();
    expect(fake.events!.subscribeCalls).toBe(1);
    fake.events!.push(askedEvent(SID));
    fake.events!.push(repliedEvent(SID));
    fake.events!.push({ type: "session.idle", data: { sessionID: SID } });
    fake.events!.push(repliedEvent(OTHER));
    await fake.events!.idle();
    controller.abort();
    await recorder.stop();

    // clock: startedAt 110, then one tick per appended line.
    expect(store.appended).toStrictEqual([
      { sessionID: SID, line: { ts: 120, kind: "start", sessionID: SID, startedAt: 110 } },
      {
        sessionID: SID,
        line: { ts: 130, kind: "asked", sessionID: SID, requestID: "per_1", callID: CALL, action: "shell", resources: "ls, pwd", message: "Run ls?" },
      },
      { sessionID: SID, line: { ts: 140, kind: "replied", sessionID: SID, requestID: "per_1", reply: "once" } },
      { sessionID: OTHER, line: { ts: 150, kind: "start", sessionID: OTHER, startedAt: 110 } },
      { sessionID: OTHER, line: { ts: 160, kind: "replied", sessionID: OTHER, requestID: "per_1", reply: "once" } },
    ]);
  });

  it("writes the start line exactly once per session across events and hook calls", async () => {
    const { fake, store, controller, recorder } = await start();
    fake.events!.push(askedEvent(SID));
    fake.events!.push(repliedEvent(SID));
    await fake.events!.idle();
    fake.hooks[0].callback({ sessionID: SID, action: "shell", resources: ["ls"], effect: "allow" });
    fake.events!.push(askedEvent(SID));
    await fake.events!.idle();
    controller.abort();
    await recorder.stop();
    expect(store.appended.filter(({ line }) => line.kind === "start")).toHaveLength(1);
    expect(store.appended.map(({ line }) => line.kind)).toStrictEqual(["start", "asked", "replied", "hook", "asked"]);
  });

  it("the evaluate hook is observe-only: the payload is unchanged and a hook line is recorded", async () => {
    const { fake, store, controller, recorder } = await start();
    expect(fake.hooks.map((entry) => entry.name)).toStrictEqual(["evaluate"]);
    const payload = {
      sessionID: SID,
      agent: "build",
      action: "shell",
      resources: ["ls"],
      source: { type: "tool", messageID: "msg_1", id: CALL },
      effect: "ask",
    };
    const copy = structuredClone(payload);
    const returned = fake.hooks[0].callback(payload);
    expect(returned).toBeUndefined();
    expect(payload).toStrictEqual(copy);
    expect(store.appended.map(({ line }) => line)).toStrictEqual([
      { ts: 120, kind: "start", sessionID: SID, startedAt: 110 },
      { ts: 130, kind: "hook", sessionID: SID, callID: CALL, action: "shell", resources: "ls", effect: "ask" },
    ]);
    controller.abort();
    await recorder.stop();
  });

  it("records a hook deny effect", async () => {
    const { fake, store, controller, recorder } = await start();
    fake.hooks[0].callback({ sessionID: SID, action: "shell", resources: ["rm -rf /"], effect: "deny" });
    expect(store.appended).toStrictEqual([
      { sessionID: SID, line: { ts: 120, kind: "start", sessionID: SID, startedAt: 110 } },
      { sessionID: SID, line: { ts: 130, kind: "hook", sessionID: SID, action: "shell", resources: "rm -rf /", effect: "deny" } },
    ]);
    controller.abort();
    await recorder.stop();
  });

  it("drops a permission.replied event with an unknown reply value", async () => {
    const { fake, store, controller, recorder } = await start();
    fake.events!.push(askedEvent(SID));
    fake.events!.push({ type: "permission.replied", data: { sessionID: SID, requestID: "per_1", reply: "maybe" } });
    await fake.events!.idle();
    controller.abort();
    await recorder.stop();
    expect(store.appended).toStrictEqual([
      { sessionID: SID, line: { ts: 120, kind: "start", sessionID: SID, startedAt: 110 } },
      {
        sessionID: SID,
        line: { ts: 130, kind: "asked", sessionID: SID, requestID: "per_1", callID: CALL, action: "shell", resources: "ls, pwd", message: "Run ls?" },
      },
    ]);
  });

  it("treats a source whose type is not 'tool' as no source (no callID) in hook and asked", async () => {
    const { fake, store, controller, recorder } = await start();
    const source = { type: "session", messageID: "msg_1", id: CALL };
    fake.hooks[0].callback({ sessionID: SID, action: "shell", resources: ["ls"], source, effect: "allow" });
    fake.events!.push({ type: "permission.asked", data: { id: "per_1", sessionID: SID, action: "shell", resources: ["ls"], source } });
    await fake.events!.idle();
    controller.abort();
    await recorder.stop();
    expect(store.appended).toStrictEqual([
      { sessionID: SID, line: { ts: 120, kind: "start", sessionID: SID, startedAt: 110 } },
      { sessionID: SID, line: { ts: 130, kind: "hook", sessionID: SID, action: "shell", resources: "ls", effect: "allow" } },
      { sessionID: SID, line: { ts: 140, kind: "asked", sessionID: SID, requestID: "per_1", action: "shell", resources: "ls" } },
    ]);
  });

  it("aborting the signal alone (no stop() call) disposes the hook exactly once", async () => {
    const { fake, controller } = await start();
    controller.abort();
    await Promise.resolve();
    await Promise.resolve();
    expect(fake.hooks[0].disposeCalls).toBe(1);
    await fake.events!.finished;
  });

  it("ignores events and hook calls with an invalid sessionID", async () => {
    const { fake, store, controller, recorder } = await start();
    for (const bad of ["ses_a/../x", "", "abc_1", undefined, 42]) {
      fake.events!.push(askedEvent(bad));
      fake.events!.push(repliedEvent(bad));
      fake.hooks[0].callback({ sessionID: bad, action: "shell", resources: ["ls"], effect: "allow" });
    }
    fake.events!.push("not an object");
    fake.events!.push({ type: "permission.asked" });
    await fake.events!.idle();
    controller.abort();
    await recorder.stop();
    expect(store.appended).toStrictEqual([]);
  });

  it("a stream that throws is logged and never rejects", async () => {
    const { fake, controller, recorder } = await start();
    fake.events!.fail(new Error("boom"));
    await fake.events!.finished;
    await logged("event stream failed");
    expect(warned("event stream failed")).toBe(true);
    controller.abort();
    await expect(recorder.stop()).resolves.toBeUndefined();
  });

  it("a stream that ends is logged, the hook keeps working", async () => {
    const { fake, store, controller, recorder } = await start();
    fake.events!.end();
    await logged("event stream ended");
    expect(warned("event stream ended")).toBe(true);
    fake.hooks[0].callback({ sessionID: SID, action: "shell", resources: ["ls"], effect: "allow" });
    expect(store.appended.map(({ line }) => line.kind)).toStrictEqual(["start", "hook"]);
    controller.abort();
    await recorder.stop();
  });

  it("stop() is idempotent: dispose runs exactly once after abort + stop + stop", async () => {
    const { fake, controller, recorder } = await start();
    controller.abort();
    await recorder.stop();
    await recorder.stop();
    await fake.events!.finished;
    expect(fake.hooks).toHaveLength(1);
    expect(fake.hooks[0].disposeCalls).toBe(1);
    expect(warned("event stream ended")).toBe(false);
  });

  it("tolerates a ctx without event and without permission", async () => {
    const store = memoryStore();
    const controller = new AbortController();
    const recorder = await startPermissionRecorder({}, { signal: controller.signal, store });
    expect(warned("ctx.event.subscribe is not available")).toBe(true);
    expect(warned("ctx.permission.hook is not available")).toBe(true);
    controller.abort();
    await expect(recorder.stop()).resolves.toBeUndefined();
    expect(store.appended).toStrictEqual([]);
  });

  it("tolerates a ctx with events but without permission.hook (events still recorded)", async () => {
    const { fake, store, controller, recorder } = await start({ event: true, hook: false });
    expect(warned("ctx.permission.hook is not available")).toBe(true);
    expect(warned("ctx.event.subscribe is not available")).toBe(false);
    fake.events!.push(askedEvent(SID));
    await fake.events!.idle();
    expect(store.appended.map(({ line }) => line.kind)).toStrictEqual(["start", "asked"]);
    controller.abort();
    await recorder.stop();
  });

  it("tolerates a ctx with permission.hook but without event (hook still recorded)", async () => {
    const { fake, store, controller, recorder } = await start({ event: false, hook: true });
    expect(fake.events).toBeUndefined();
    expect(warned("ctx.event.subscribe is not available")).toBe(true);
    expect(warned("ctx.permission.hook is not available")).toBe(false);
    fake.hooks[0].callback({ sessionID: SID, action: "shell", resources: ["ls"], effect: "allow" });
    expect(store.appended.map(({ line }) => line.kind)).toStrictEqual(["start", "hook"]);
    controller.abort();
    await recorder.stop();
    expect(fake.hooks[0].disposeCalls).toBe(1);
  });

  it("an already-aborted signal registers nothing", async () => {
    const fake = createFakeContext({ directory: root, withEventSubscribe: true, withPermissionHook: true });
    const controller = new AbortController();
    controller.abort();
    const recorder = await startPermissionRecorder(fake.ctx, { signal: controller.signal, store: memoryStore() });
    expect(fake.events!.subscribeCalls).toBe(0);
    expect(fake.hooks).toHaveLength(0);
    await expect(recorder.stop()).resolves.toBeUndefined();
  });
});
