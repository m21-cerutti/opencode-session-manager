/**
 * Session permissions (ADR 0008): plugin-owned JSONL store, observe-only
 * recorder, transcript parser and the merge that backs `session_permissions`.
 *
 * Pieces, all in this module:
 * - types: `StoreLine` (one JSONL line) and the output contract
 *   (`PermissionsResult` / `PermissionRecordOut`).
 * - transcript parser: `parseTranscriptCalls` (tool parts of
 *   `ctx.session.context`) and `classifyCall` (the error-string mapping rows).
 * - store: `createPermissionStore`, one JSONL file per session under
 *   `<home>/.local/share/opencode/session-manager/permissions/<sessionID>.jsonl`,
 *   per-file serialized queue, trim at 256 KiB to ~128 KiB, atomic `.tmp` +
 *   rename, `start` and `trimmed` markers, `remove` for `session_delete`.
 *   Also holds the `handoff` / `notify` audit lines of the receiver-side
 *   handoff policy (one per composed decision, sender's file).
 *   Never throws: every fs failure is
 *   logged and swallowed (fail closed, like the metadata PoC).
 * - recorder: `startPermissionRecorder` subscribes to `permission.asked` /
 *   `permission.replied` and registers the `evaluate` hook. The hook is
 *   OBSERVE-ONLY: it never writes `effect`, never awaits file I/O, never throws.
 * - merge: `mergePermissions` (Merge rules, mapping table, partial rules).
 *
 * Everything that needs a live V2 host (event delivery, hook payloads, the
 * writable path) is UNVERIFIED (ADR 0008 Notes 1-10).
 *
 * The metadata PoC (`permission-store-metadata.ts`) is NOT used here.
 */

import {
  appendFile as fsAppendFile,
  mkdir as fsMkdir,
  readFile as fsReadFile,
  rename as fsRename,
  rm as fsRm,
  stat as fsStat,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import { dirname, join } from "node:path";

import { logDebug, logWarn } from "./logger";
import { errorMessage } from "./v2";

// ------------------------------------------------------------------ constants

/** A session id is validated against this before it is joined into a path. */
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;

/** `resources` and `message` are stored and compared truncated to this many characters. */
export const MAX_FIELD_CHARS = 200;

/** Trim when an append would push the file over this size. */
export const TRIM_THRESHOLD_BYTES = 256 * 1024;

/** A trim keeps the newest lines that fit under this size (half the threshold). */
export const TRIM_KEEP_BYTES = 128 * 1024;

const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_DELAY_MS = 25;

/** Room kept for the new `trimmed` marker line when sizing the kept tail. */
const MARKER_SLACK_BYTES = 128;

// ------------------------------------------------------------------ types

/**
 * `handoff` / `notify`: one audit line per composed receiver-policy decision
 * of `session_handoff` / `session_notify` (written by src/plugin/index.ts,
 * stored in the SENDER's file). `mergePermissions` ignores them.
 */
export type StoreLineKind = "hook" | "asked" | "replied" | "start" | "trimmed" | "handoff" | "notify";

export type PermissionReply = "once" | "always" | "reject";

/** One JSONL line of the store (all payload fields optional: lines are read defensively). */
export interface StoreLine {
  /** Receipt time in the plugin (`Date.now()`), not the host's event time. */
  ts: number;
  kind: StoreLineKind;
  sessionID?: string;
  requestID?: string;
  /** `source.id` of the permission request: the tool call id. */
  callID?: string;
  action?: string;
  /** `resources.join(", ")`, truncated to 200 characters. */
  resources?: string;
  /** Hook effect as seen at decision time (`allow`, `deny` or `ask`). */
  effect?: string;
  /** `asked` message, truncated to 200 characters. */
  message?: string;
  reply?: string;
  /** `start` line: the time the recorder started (`setup()`). */
  startedAt?: number;
  /** `trimmed` line: number of lines removed by the trim. */
  dropped?: number;
  /** `handoff` / `notify`: the receiving session, when known. */
  targetSessionID?: string;
  /** `handoff` / `notify`: the sender's project id. */
  senderProjectID?: string;
  /** `handoff` / `notify`: the receiver's project id, when known. */
  receiverProjectID?: string;
  /** `handoff` / `notify`: the sender cell of the policy (`allow`, `ask` or `deny`). */
  senderEffect?: string;
  /** `handoff` / `notify`: the receiver cell of the policy after the blockList / allowList / policies-floor steps. */
  receiverEffect?: string;
  /** `handoff`: policy stage (1 before `session.create`, 2 after). */
  stage?: number;
  /** `handoff` / `notify`: ask outcome (`approved`, `rejected`, `timeout`, `unavailable`, `error`, `uncovered`). */
  outcome?: string;
  /** `handoff` / `notify`: short reason, truncated to 200 characters (never the prompt). */
  reason?: string;
  /** `handoff` / `notify`: sha256 hex of the full prompt text. */
  promptDigest?: string;
  /** `handoff` / `notify`: the full prompt text, ONLY when the log threshold is `debug`. */
  prompt?: string;
}

/**
 * `failed` = the tool call was permitted and ran, then the tool errored (a
 * transcript error that is not a decline, rule deny, feedback reject or
 * interruption). Only a transcript-only call produces it (ADR 0008).
 */
export type PermissionDecision = "allowed" | "asked" | "denied" | "interrupted" | "failed";

export interface PermissionRecordOut {
  timestamp: number;
  tool: string;
  resource: string;
  decision: PermissionDecision;
  answer: PermissionReply | null;
  source: "event" | "transcript";
  inferred?: boolean;
}

export interface PermissionsResult {
  sessionID: string;
  partial: boolean;
  partialReasons: string[];
  records: PermissionRecordOut[];
}

// ------------------------------------------------------------------ small helpers

export function isValidSessionID(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

/** Truncate to `MAX_FIELD_CHARS` characters (no ellipsis: both sides of every comparison use this). */
export function clip(value: string): string {
  return value.length <= MAX_FIELD_CHARS ? value : value.slice(0, MAX_FIELD_CHARS);
}

/** `resources.join(", ")` truncated, the single stored and compared form. */
export function joinResources(resources: unknown): string {
  if (Array.isArray(resources)) return clip(resources.map((item) => String(item)).join(", "));
  return typeof resources === "string" ? clip(resources) : "";
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isReply(value: unknown): value is PermissionReply {
  return value === "once" || value === "always" || value === "reject";
}

// ------------------------------------------------------------------ transcript parser

export type CallKind =
  /** `completed`. */
  | "completed"
  /** `The user declined this tool call` (plain reject). */
  | "declined"
  /** `permission.rejected` with `Permission denied:` (rule deny). */
  | "ruleDeny"
  /** `permission.rejected` with any other message (reject with feedback, or a custom deny reason). */
  | "feedbackReject"
  /** `Tool execution interrupted` or `Interaction cancelled because the location shut down`. */
  | "interrupted"
  /** `streaming` or `running`: not terminal. */
  | "pending"
  /** Any other error: the tool ran, so permission was not what stopped it (decision `failed` when transcript-only). */
  | "failed";

/** One tool part of the transcript window. */
export interface TranscriptCall {
  /** Tool part `id` = the permission `source.id`. */
  callID: string;
  name: string;
  status: string;
  errorType?: string;
  errorMessage?: string;
  /** `time.created` of the part (message time when the part has none); 0 when unknown. */
  created: number;
  input: unknown;
}

const DECLINED_MESSAGE = "The user declined this tool call";
const RULE_DENY_PREFIX = "Permission denied:";
const INTERRUPTED_MESSAGES = ["Tool execution interrupted", "Interaction cancelled because the location shut down"];

/** Tool parts of the assistant messages of `ctx.session.context`, in transcript order. */
export function parseTranscriptCalls(messages: readonly unknown[]): TranscriptCall[] {
  const calls: TranscriptCall[] = [];
  for (const raw of messages) {
    if (!isRecord(raw) || raw.type !== "assistant" || !Array.isArray(raw.content)) continue;
    const messageTime = isRecord(raw.time) && typeof raw.time.created === "number" ? raw.time.created : 0;
    for (const part of raw.content) {
      if (!isRecord(part) || part.type !== "tool") continue;
      const callID = str(part.id);
      if (callID === undefined || callID === "") continue;
      const state = isRecord(part.state) ? part.state : {};
      const error = isRecord(state.error) ? state.error : undefined;
      const created = isRecord(part.time) && typeof part.time.created === "number" ? part.time.created : messageTime;
      calls.push({
        callID,
        name: str(part.name) ?? "tool",
        status: str(state.status) ?? "unknown",
        ...(error && str(error.type) !== undefined ? { errorType: str(error.type) } : {}),
        ...(error && str(error.message) !== undefined ? { errorMessage: str(error.message) } : {}),
        created,
        input: state.input,
      });
    }
  }
  return calls;
}

/** Apply the transcript rows of the ADR mapping table to one tool call. */
export function classifyCall(call: TranscriptCall): CallKind {
  if (call.status === "completed") return "completed";
  if (call.status === "error") {
    const message = call.errorMessage ?? "";
    if (message.startsWith(DECLINED_MESSAGE)) return "declined";
    if (INTERRUPTED_MESSAGES.some((text) => message.startsWith(text))) return "interrupted";
    if (call.errorType === "permission.rejected") {
      return message.startsWith(RULE_DENY_PREFIX) ? "ruleDeny" : "feedbackReject";
    }
    return "failed";
  }
  return "pending";
}

const INPUT_RESOURCE_KEYS = ["command", "filePath", "file_path", "path", "pattern", "url", "query", "description"];

/** Best-effort `resource` of a transcript-only record, from the tool input. */
export function resourceFromInput(input: unknown): string {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return clip(input as string);
    }
  }
  if (!isRecord(value)) return "";
  for (const key of INPUT_RESOURCE_KEYS) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate !== "") return clip(candidate);
  }
  if (Object.keys(value).length === 0) return "";
  try {
    return clip(JSON.stringify(value));
  } catch {
    return "";
  }
}

// ------------------------------------------------------------------ store

/** The fs calls the store uses; tests may inject a fake. */
export interface PermissionFs {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  appendFile(path: string, data: string): Promise<void>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  stat(path: string): Promise<{ size: number }>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string): Promise<void>;
}

const realFs: PermissionFs = {
  mkdir: (path, options) => fsMkdir(path, options),
  appendFile: (path, data) => fsAppendFile(path, data, "utf8"),
  readFile: (path) => fsReadFile(path, "utf8"),
  writeFile: (path, data) => fsWriteFile(path, data, "utf8"),
  stat: (path) => fsStat(path),
  rename: (from, to) => fsRename(from, to),
  rm: (path) => fsRm(path, { force: true }),
};

export interface PermissionStoreOptions {
  /** Partial fs override (default: `node:fs/promises`). */
  fs?: Partial<PermissionFs>;
  /** Home directory lookup, called per use (default: `os.homedir`). */
  homedir?: () => string;
  /** Clock for the `trimmed` marker (default: `Date.now`). */
  now?: () => number;
  /** Delay between rename retries in ms, multiplied by the attempt number (default 25). */
  retryDelayMs?: number;
}

export interface PermissionStore {
  /** Absolute path of a session's file. Throws when the session id is invalid. */
  filePath(sessionID: string): string;
  /** Queue one line. Never throws: failures are logged and the line is dropped. */
  append(sessionID: string, line: StoreLine): Promise<void>;
  /** Every well-formed line, after pending appends of this process. Never throws (returns `[]`). */
  read(sessionID: string): Promise<StoreLine[]>;
  /**
   * Delete a session's file and a leftover `<file>.tmp` (used by `session_delete`), after the
   * pending writes of this process on that file. A missing file is fine. Never throws.
   * `true` = both files are gone; `false` = invalid session id (nothing touched) or an fs failure.
   * A late event for the deleted session may recreate the file (ADR 0008, accepted).
   */
  remove(sessionID: string): Promise<boolean>;
  /** Resolve once every queued write of this process has finished (shutdown). Never throws. */
  flush(): Promise<void>;
}

/** Directory of the store under a home directory. */
export function permissionsDirectory(home: string): string {
  return join(home, ".local", "share", "opencode", "session-manager", "permissions");
}

// Per-file serialization (module level: every store instance shares it).
const chains = new Map<string, Promise<unknown>>();

/** Run `task` after every earlier task of the same file; one failure never poisons the chain. */
function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

function isTrimmedMarker(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && parsed.kind === "trimmed";
  } catch {
    return false;
  }
}

const LINE_KINDS: readonly string[] = ["hook", "asked", "replied", "start", "trimmed", "handoff", "notify"];

const STRING_FIELDS = [
  "sessionID",
  "requestID",
  "callID",
  "action",
  "resources",
  "effect",
  "message",
  "reply",
  "targetSessionID",
  "senderProjectID",
  "receiverProjectID",
  "senderEffect",
  "receiverEffect",
  "outcome",
  "reason",
  "promptDigest",
  "prompt",
] as const;

/** Parse JSONL text; malformed lines and lines with an unknown shape are skipped. */
export function parseStoreLines(text: string): StoreLine[] {
  const lines: StoreLine[] = [];
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) continue;
    if (typeof parsed.kind !== "string" || !LINE_KINDS.includes(parsed.kind)) continue;
    const line: StoreLine = { ts: parsed.ts, kind: parsed.kind as StoreLineKind };
    for (const key of STRING_FIELDS) {
      const value = str(parsed[key]);
      if (value !== undefined) line[key] = value;
    }
    for (const key of ["startedAt", "dropped", "stage"] as const) {
      const value = parsed[key];
      if (typeof value === "number" && Number.isFinite(value)) line[key] = value;
    }
    lines.push(line);
  }
  return lines;
}

export function createPermissionStore(options: PermissionStoreOptions = {}): PermissionStore {
  const fs: PermissionFs = { ...realFs, ...(options.fs ?? {}) };
  const homedir = options.homedir ?? osHomedir;
  const now = options.now ?? Date.now;
  const retryDelayMs = options.retryDelayMs ?? RENAME_RETRY_DELAY_MS;

  function filePath(sessionID: string): string {
    if (!isValidSessionID(sessionID)) {
      throw new Error(`Invalid session id "${String(sessionID).slice(0, 80)}": expected ${SESSION_ID_PATTERN}`);
    }
    return join(permissionsDirectory(homedir()), `${sessionID}.jsonl`);
  }

  async function sleep(ms: number): Promise<void> {
    if (ms > 0) await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  /** Rename with retries on `EPERM` / `EBUSY` (Windows). `false` when every attempt failed. */
  async function renameWithRetry(from: string, to: string): Promise<boolean> {
    for (let attempt = 1; attempt <= RENAME_ATTEMPTS; attempt += 1) {
      try {
        await fs.rename(from, to);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EPERM" && code !== "EBUSY") throw error;
        if (attempt < RENAME_ATTEMPTS) await sleep(retryDelayMs * attempt);
      }
    }
    return false;
  }

  /** Keep the newest lines under ~128 KiB, one new marker, earlier markers kept. Throws on failure. */
  async function trim(file: string): Promise<void> {
    const content = await fs.readFile(file);
    const all = content.split("\n").filter((line) => line.trim() !== "");
    const markers: string[] = [];
    const regular: string[] = [];
    for (const line of all) (isTrimmedMarker(line) ? markers : regular).push(line);

    const markerBytes = markers.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    const budget = TRIM_KEEP_BYTES - markerBytes - MARKER_SLACK_BYTES;
    const kept: string[] = [];
    let used = 0;
    for (let index = regular.length - 1; index >= 0; index -= 1) {
      const size = Buffer.byteLength(regular[index]) + 1;
      if (used + size > budget) break;
      used += size;
      kept.unshift(regular[index]);
    }
    const dropped = regular.length - kept.length;
    if (dropped === 0) return;

    const marker = JSON.stringify({ ts: now(), kind: "trimmed", dropped });
    const output = `${[...markers, marker, ...kept].join("\n")}\n`;
    const tmp = `${file}.tmp`;
    try {
      await fs.writeFile(tmp, output);
      if (!(await renameWithRetry(tmp, file))) {
        logWarn("permissions store: trim skipped, rename kept failing (EPERM/EBUSY)", { file });
        await fs.rm(tmp).catch(() => undefined);
      }
    } catch (error) {
      await fs.rm(tmp).catch(() => undefined);
      throw error;
    }
  }

  async function appendUnlocked(file: string, text: string): Promise<void> {
    await fs.mkdir(dirname(file), { recursive: true });
    let size = 0;
    try {
      size = (await fs.stat(file)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    if (size + Buffer.byteLength(text) > TRIM_THRESHOLD_BYTES) {
      try {
        await trim(file);
      } catch (error) {
        logWarn("permissions store: trim failed", { file, error: errorMessage(error) });
      }
    }
    await fs.appendFile(file, text);
  }

  return {
    filePath,

    async flush() {
      // Writes queued while waiting are covered by looping; the cap guards a source that never stops.
      for (let round = 0; round < 10 && chains.size > 0; round += 1) {
        await Promise.all([...chains.values()]);
      }
    },

    async append(sessionID, line) {
      try {
        const file = filePath(sessionID);
        const text = `${JSON.stringify(line)}\n`;
        await enqueue(file, () => appendUnlocked(file, text));
      } catch (error) {
        logWarn("permissions store: append failed", { sessionID, kind: line?.kind, error: errorMessage(error) });
      }
    },

    async remove(sessionID) {
      try {
        const file = filePath(sessionID); // throws on an invalid id: caught below, nothing touched
        await enqueue(file, async () => {
          for (const target of [file, `${file}.tmp`]) {
            try {
              await fs.rm(target);
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
            }
          }
        });
        return true;
      } catch (error) {
        logWarn("permissions store: remove failed", { sessionID, error: errorMessage(error) });
        return false;
      }
    },

    async read(sessionID) {
      try {
        const file = filePath(sessionID);
        const content = await enqueue(file, async () => {
          try {
            return await fs.readFile(file);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "";
            throw error;
          }
        });
        return parseStoreLines(content).filter((line) => line.sessionID === undefined || line.sessionID === sessionID);
      } catch (error) {
        logWarn("permissions store: read failed", { sessionID, error: errorMessage(error) });
        return [];
      }
    },
  };
}

// ------------------------------------------------------------------ recorder

/** Structural view of the parts of the plugin context the recorder uses (absent parts are tolerated). */
export interface RecorderContext {
  event?: { subscribe?: (options?: { signal?: AbortSignal }) => AsyncIterable<unknown> };
  permission?: {
    hook?: (name: "evaluate", callback: (input: any) => void) => Promise<{ dispose: () => Promise<void> }>;
  };
}

export interface RecorderOptions {
  /** Aborted on shutdown: ends the subscription and disposes the hook. */
  signal: AbortSignal;
  /** Store to write to (default: a new store with the default options). */
  store?: PermissionStore;
  /** Clock for `ts` and `startedAt` (default `Date.now`). */
  now?: () => number;
}

export interface PermissionRecorder {
  /** Dispose the hook registration (also done when the signal aborts). Never throws. */
  stop(): Promise<void>;
}

/** `source.id` when the request comes from a tool call. */
function callIdOf(source: unknown): string | undefined {
  if (!isRecord(source)) return undefined;
  if (source.type !== undefined && source.type !== "tool") return undefined;
  const id = str(source.id);
  return id !== undefined && id !== "" ? id : undefined;
}

/**
 * Start the recorder: event subscription plus the observe-only `evaluate`
 * hook. Fails closed: every failure is logged and swallowed, nothing here
 * throws into the host and nothing changes a permission outcome.
 *
 * Long-lived and cross-session (ADR 0008 exception to "no background work"),
 * ends when `signal` aborts. A stream that ends on its own is logged and not
 * resubscribed (no timers). UNVERIFIED live: Notes 1, 2, 6, 7.
 */
export async function startPermissionRecorder(
  ctx: RecorderContext,
  options: RecorderOptions
): Promise<PermissionRecorder> {
  const { signal } = options;
  const store = options.store ?? createPermissionStore();
  const now = options.now ?? Date.now;
  const startedAt = now();
  const startedSessions = new Set<string>();
  let registration: { dispose: () => Promise<void> } | undefined;
  let stopping: Promise<void> | undefined;

  const recorder: PermissionRecorder = {
    // Memoized: the abort listener and an explicit call share one dispose, and both await it.
    stop() {
      stopping ??= (async () => {
        const current = registration;
        registration = undefined;
        try {
          await current?.dispose();
        } catch (error) {
          logWarn("permissions recorder: hook dispose failed", { error: errorMessage(error) });
        }
      })();
      return stopping;
    },
  };

  if (signal.aborted) return recorder;

  /** Queue one line (plus the `start` marker the first time a session is seen). Never throws, never awaits. */
  function record(sessionID: string, line: Omit<StoreLine, "ts" | "sessionID">): void {
    try {
      if (!startedSessions.has(sessionID)) {
        startedSessions.add(sessionID);
        void store.append(sessionID, { ts: now(), kind: "start", sessionID, startedAt });
      }
      void store.append(sessionID, { ts: now(), sessionID, ...line });
    } catch (error) {
      logWarn("permissions recorder: enqueue failed", { error: errorMessage(error) });
    }
  }

  function onEvent(event: unknown): void {
    if (!isRecord(event)) return;
    const data = event.data;
    if (!isRecord(data)) return;
    if (event.type === "permission.asked") {
      const sessionID = data.sessionID;
      if (!isValidSessionID(sessionID)) return;
      const message = str(data.message);
      record(sessionID, {
        kind: "asked",
        ...(str(data.id) !== undefined ? { requestID: str(data.id) } : {}),
        ...(callIdOf(data.source) !== undefined ? { callID: callIdOf(data.source) } : {}),
        action: str(data.action) ?? "",
        resources: joinResources(data.resources),
        ...(message !== undefined ? { message: clip(message) } : {}),
      });
    } else if (event.type === "permission.replied") {
      const sessionID = data.sessionID;
      if (!isValidSessionID(sessionID) || !isReply(data.reply)) return;
      record(sessionID, {
        kind: "replied",
        ...(str(data.requestID) !== undefined ? { requestID: str(data.requestID) } : {}),
        reply: data.reply,
      });
    }
  }

  function onEvaluate(input: unknown): void {
    // OBSERVE ONLY: read the payload, never assign `effect` (or anything else).
    if (!isRecord(input)) return;
    const sessionID = input.sessionID;
    if (!isValidSessionID(sessionID)) return;
    const effect = str(input.effect);
    record(sessionID, {
      kind: "hook",
      ...(callIdOf(input.source) !== undefined ? { callID: callIdOf(input.source) } : {}),
      action: str(input.action) ?? "",
      resources: joinResources(input.resources),
      ...(effect !== undefined ? { effect } : {}),
    });
  }

  // Event subscription (background loop).
  try {
    const subscribe = ctx.event?.subscribe;
    if (typeof subscribe !== "function") {
      logWarn("permissions recorder: ctx.event.subscribe is not available; asked/replied events are not recorded");
    } else {
      const stream = subscribe.call(ctx.event, { signal });
      void (async () => {
        try {
          for await (const event of stream) {
            if (signal.aborted) break;
            try {
              onEvent(event);
            } catch (error) {
              logWarn("permissions recorder: event handler failed", { error: errorMessage(error) });
            }
          }
          if (!signal.aborted) logWarn("permissions recorder: the event stream ended; events are no longer recorded");
        } catch (error) {
          if (!signal.aborted) {
            logWarn("permissions recorder: the event stream failed; events are no longer recorded", {
              error: errorMessage(error),
            });
          }
        }
      })();
    }
  } catch (error) {
    logWarn("permissions recorder: could not subscribe to events", { error: errorMessage(error) });
  }

  // Observe-only evaluate hook.
  try {
    const hook = ctx.permission?.hook;
    if (typeof hook !== "function") {
      logWarn("permissions recorder: ctx.permission.hook is not available; decisions are not recorded");
    } else {
      registration = await hook.call(ctx.permission, "evaluate", (input) => {
        try {
          onEvaluate(input);
        } catch (error) {
          logWarn("permissions recorder: hook callback failed", { error: errorMessage(error) });
        }
      });
    }
  } catch (error) {
    logWarn("permissions recorder: could not register the evaluate hook", { error: errorMessage(error) });
  }

  signal.addEventListener("abort", () => void recorder.stop(), { once: true });
  if (signal.aborted) await recorder.stop();
  logDebug("permissions recorder started", { startedAt });
  return recorder;
}

// ------------------------------------------------------------------ merge

export interface MergeWindow {
  sessionID: string;
  /** The transcript window starts at a compaction (older history is not visible). */
  compacted: boolean;
}

/** One recorded record after the hook / asked / replied lines are collapsed. */
interface Recorded {
  ts: number;
  callID?: string;
  action: string;
  resource: string;
  kind: "allow" | "deny" | "ask";
  reply?: PermissionReply;
  hookPaired: boolean;
}

/** Collapse the recorded lines into records (Merge rules, Collapse). */
function collapse(lines: readonly StoreLine[]): Recorded[] {
  const replies = new Map<string, PermissionReply>();
  for (const line of lines) {
    if (line.kind === "replied" && line.requestID !== undefined && isReply(line.reply) && !replies.has(line.requestID)) {
      replies.set(line.requestID, line.reply);
    }
  }

  const recs: Recorded[] = [];
  const asked: Recorded[] = [];
  for (const line of lines) {
    if (line.kind !== "asked") continue;
    const rec: Recorded = {
      ts: line.ts,
      ...(line.callID !== undefined ? { callID: line.callID } : {}),
      action: line.action ?? "",
      resource: clip(line.resources ?? ""),
      kind: "ask",
      ...(line.requestID !== undefined && replies.has(line.requestID) ? { reply: replies.get(line.requestID) } : {}),
      hookPaired: false,
    };
    asked.push(rec);
    recs.push(rec);
  }

  for (const line of lines) {
    if (line.kind !== "hook") continue;
    const action = line.action ?? "";
    const resource = clip(line.resources ?? "");
    if (line.effect === "allow" || line.effect === "deny") {
      // One record per hook line: a call can carry several permissions (an allow and a deny).
      recs.push({
        ts: line.ts,
        ...(line.callID !== undefined ? { callID: line.callID } : {}),
        action,
        resource,
        kind: line.effect,
        hookPaired: false,
      });
    } else if (line.effect === "ask") {
      const twin = asked.find(
        (rec) => !rec.hookPaired && rec.callID === line.callID && rec.action === action && rec.resource === resource
      );
      if (twin) {
        twin.hookPaired = true;
        twin.ts = Math.min(twin.ts, line.ts);
      } else {
        recs.push({
          ts: line.ts,
          ...(line.callID !== undefined ? { callID: line.callID } : {}),
          action,
          resource,
          kind: "ask",
          hookPaired: false,
        });
      }
    }
  }
  return recs;
}

/** Output fields of a recorded record that has a `replied`, or none (the No `replied` rows). */
function decideRecorded(
  rec: Recorded,
  call: TranscriptCall | undefined
): Pick<PermissionRecordOut, "decision" | "answer" | "inferred"> {
  if (rec.kind === "allow") return { decision: "allowed", answer: null };
  if (rec.kind === "deny") return { decision: "denied", answer: null };
  const kind = call ? classifyCall(call) : undefined;

  if (rec.reply !== undefined) {
    // The transcript `interrupted` state wins over a recorded `reject`.
    if (rec.reply === "reject") {
      if (kind === "interrupted") return { decision: "interrupted", answer: null };
      return { decision: "denied", answer: "reject" };
    }
    return { decision: "asked", answer: rec.reply };
  }

  switch (kind) {
    case "completed":
    case "failed": // the tool ran: the ask was released (an `always` reply)
      return { decision: "asked", answer: "always", inferred: true };
    case "declined":
    case "feedbackReject":
      return { decision: "denied", answer: "reject", inferred: true };
    case "ruleDeny":
      return { decision: "denied", answer: null, inferred: true };
    case "interrupted":
      return { decision: "interrupted", answer: null, inferred: true };
    default: // pending, or no matched part
      return { decision: "asked", answer: null, inferred: true };
  }
}

/** Output fields of a transcript-only call, or `null` when the transcript shows no permission outcome. */
function decideTranscriptOnly(
  call: TranscriptCall
): Pick<PermissionRecordOut, "decision" | "answer" | "inferred"> | null {
  switch (classifyCall(call)) {
    case "declined":
      return { decision: "denied", answer: "reject" };
    case "ruleDeny":
      return { decision: "denied", answer: null };
    case "feedbackReject":
      return { decision: "denied", answer: "reject", inferred: true };
    case "interrupted":
      return { decision: "interrupted", answer: null };
    case "completed":
      return { decision: "allowed", answer: null, inferred: true };
    case "failed": // permitted and ran, then the tool errored
      return { decision: "failed", answer: null };
    default: // pending (streaming or running): no permission outcome yet
      return null;
  }
}

/**
 * Merge the recorded lines with the transcript calls (ADR 0008: Merge rules,
 * mapping table, Partial flag). Pure: no I/O, no clock.
 */
export function mergePermissions(
  lines: readonly StoreLine[],
  calls: readonly TranscriptCall[],
  window: MergeWindow
): PermissionsResult {
  const own = lines.filter((line) => line.sessionID === undefined || line.sessionID === window.sessionID);
  const recs = collapse(own);

  const byCall = new Map<string, TranscriptCall>();
  for (const call of calls) if (!byCall.has(call.callID)) byCall.set(call.callID, call);

  const out: Array<PermissionRecordOut & { order: number }> = [];
  const matched = new Set<string>();

  for (const rec of recs) {
    const call = rec.callID !== undefined ? byCall.get(rec.callID) : undefined;
    if (call) matched.add(call.callID);
    const decided = decideRecorded(rec, call);
    out.push({
      order: out.length,
      timestamp: rec.ts,
      tool: call ? call.name : rec.action,
      resource: rec.resource,
      decision: decided.decision,
      answer: decided.answer,
      source: "event",
      ...(decided.inferred ? { inferred: true } : {}),
    });
  }

  // A matched part that ended declined / rule deny / feedback reject must show as denied. When no
  // recorded record of that call is itself `denied` (for example only a hook `allow` of another
  // permission of the same call), the transcript row is emitted too, so the allow does not hide it.
  const deniedCalls = new Set<string>();
  out.forEach((record, index) => {
    const callID = recs[index]?.callID;
    if (callID !== undefined && record.decision === "denied") deniedCalls.add(callID);
  });

  for (const call of calls) {
    if (byCall.get(call.callID) !== call) continue;
    if (matched.has(call.callID)) {
      const kind = classifyCall(call);
      const denial = kind === "declined" || kind === "ruleDeny" || kind === "feedbackReject";
      if (!denial || deniedCalls.has(call.callID)) continue;
    }
    const decided = decideTranscriptOnly(call);
    if (!decided) continue;
    out.push({
      order: out.length,
      timestamp: call.created,
      tool: call.name,
      resource: resourceFromInput(call.input),
      decision: decided.decision,
      answer: decided.answer,
      source: "transcript",
      ...(decided.inferred ? { inferred: true } : {}),
    });
  }

  out.sort((a, b) => a.timestamp - b.timestamp || a.order - b.order);
  const records: PermissionRecordOut[] = out.map(({ order: _order, ...record }) => record);

  // ---- partial flag
  const reasons: string[] = [];

  // Rule (a): a completed or failed call ran, so it was permitted; with no recorded record an approved ask may be missing.
  const unrecordedRan = calls.filter((call) => {
    const kind = classifyCall(call);
    return (kind === "completed" || kind === "failed") && !matched.has(call.callID) && byCall.get(call.callID) === call;
  });
  if (unrecordedRan.length > 0) {
    reasons.push(
      `${unrecordedRan.length} completed or failed tool call(s) have no recorded permission record (an approved ask may be missing)`
    );
  }

  if (window.compacted) {
    reasons.push("the transcript window is cut by a compaction (older tool calls are not visible)");
  }

  if (calls.length > 0) {
    const starts = own
      .filter((line) => line.kind === "start" && typeof line.startedAt === "number")
      .map((line) => line.startedAt as number);
    if (starts.length === 0) {
      reasons.push(
        "the recorder start marker is missing (the recorder was not running, or the session started before the plugin loaded)"
      );
    } else {
      const times = calls.map((call) => call.created).filter((time) => time > 0);
      if (times.length === 0) {
        // Fail closed: the start marker cannot be compared with the first call.
        reasons.push("call times unknown (no tool call has a time.created), so the recorder start marker cannot be checked");
      } else if (Math.min(...starts) > Math.min(...times)) {
        reasons.push("the recorder started after the first tool call of the session (earlier permission events were not recorded)");
      }
    }
  }

  const trims = own.filter((line) => line.kind === "trimmed");
  if (trims.length > 0) {
    const dropped = trims.reduce((sum, line) => sum + (typeof line.dropped === "number" ? line.dropped : 0), 0);
    reasons.push(`the permission store was trimmed (${dropped} older line(s) dropped)`);
  }

  return {
    sessionID: window.sessionID,
    partial: reasons.length > 0,
    partialReasons: reasons,
    records,
  };
}
