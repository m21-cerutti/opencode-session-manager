/**
 * opencode-session-manager - OpenCode V2 plugin (thin ctx-only port, Epic SM).
 *
 * V2-only (`Plugin.define`, no V1 half, owner Q5). Every tool goes through
 * the V2 plugin context (`ctx.session.*`, `ctx.agent.list`,
 * `ctx.permission.assert`); there is no SDK client and no SQLite reader.
 *
 * Thirteen tools, all registered with `codemode: false` so they stay native
 * tools (subagents with Code Mode `execute` denied still see them):
 *  1. session_get_current_id   6. session_analyze
 *  2. session_read_transcript  7. session_list    (needs ctx.session.list)
 *  3. session_export           8. session_search  (needs ctx.session.list)
 *  4. session_handoff          9. session_notify  (permission.assert)
 *  5. session_delete           10. session_rename (permission.assert for other sessions)
 *     (force + permission.assert; needs ctx.session.list for the child count)
 *                              11. session_archive   (native route; permission.assert for other sessions)
 *                              12. session_unarchive (native route; permission.assert for other sessions)
 *                              13. session_permissions (read-only; ADR 0008)
 *
 * The opt-in `session_permissions_probe` (env SESSION_MANAGER_PROBE=1, temporary
 * PoC) is not one of the thirteen.
 *
 * Permission recorder (ADR 0008): `setup` also starts a long-lived, observe-only
 * recorder (permission events + `evaluate` hook) that feeds `session_permissions`
 * through a plugin-owned JSONL store. `setup` returns a cleanup function that
 * aborts it, disposes the hook and flushes queued writes; whether the host calls that cleanup on shutdown is UNVERIFIED live.
 *
 * Deferred:
 * - TODO(SM.gap): export/transcript `full` mode (whole history across
 *   compactions) needs upstream Epic U.1; `ctx.session.context` only returns
 *   the messages since the latest compaction.
 * - TODO(SM.gap): `ctx.session.list` is missing from the 2.0.32 plugin
 *   context (src/runtime/v2.ts `getSessionList`).
 * - `session_list_projects` is dropped: the V2 plugin context has no project
 *   domain. `move_directory` is dropped: native `session.move` (OQ-W).
 *
 * Tool results: `{content, metadata: {ok}}`, `content` is a JSON string as in
 * V1. Expected failures return `{success: false, error}`; a rejected
 * `ctx.permission.assert` is rethrown so V2 ends the step itself.
 */

import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Plugin } from "@opencode/plugin";

import { branchExists, getMainWorktreeBranch, getMainWorktreePath, isGitRepo } from "../runtime/git";
import {
  explainProjectRoot,
  promptDigest,
  recordBinding,
  resolvePolicyRoot,
  resolveStage1ByDirectory,
  resolveStage2ByProjectId,
  type PolicyDecision,
  type PolicySender,
} from "../runtime/handoff-policy";
import {
  configureLogger,
  createFileSink,
  defaultLogFilePath,
  logDebug,
  logError,
  logInfo,
  logWarn,
  readLoggerConfig,
  shouldLog,
  truncate,
} from "../runtime/logger";
import { analyzeSession, formatMetrics } from "../runtime/metrics";
import { runPermissionMetadataProbe } from "../runtime/permission-store-metadata";
import {
  createPermissionStore,
  isValidSessionID,
  mergePermissions,
  parseTranscriptCalls,
  SESSION_ID_PATTERN,
  startPermissionRecorder,
  type PermissionRecorder,
  type RecorderContext,
  type StoreLine,
} from "../runtime/permissions";
import { checkProjectAccess, sessionNotAccessibleMessage, type CallerScope } from "../runtime/scope";
import {
  assertNoLinksBelow,
  isCrossProjectAllowed,
  isProjectSubdirectoryTrusted,
  isSafeLocalAbsolutePath,
  isWithinDirectory,
  isWithinProjectSubdirectory,
  loadSettings,
  pathLinksAreLocal,
  resolveExportDirectory,
  type SessionManagerSettings,
} from "../runtime/settings";
import {
  ENTRY_KINDS,
  exportJson,
  exportMarkdown,
  filterEntries,
  hasCompaction,
  parseFilter,
  renderText,
  toEntries,
} from "../runtime/transcript";
import {
  errorMessage,
  getSessionList,
  SESSION_LIST_GAP_MESSAGE,
  type PluginContext,
  type SessionInfo,
  type SessionListFn,
  type ToolCallContext,
} from "../runtime/v2";

const PLUGIN_ID = "opencode-session-manager";

/** Key of this plugin's entry in `Session.Info.metadata`. */
const METADATA_KEY = "session-manager";

/** Legacy hop marker appended to every handoff prompt (still read for V1-made chains). */
const HOP_MARKER_PATTERN = /\[session-manager:hop=(\d+)\/(\d+)\]/g;

/** How many `-1`, `-2`, ... suffixes `session_export` tries before giving up. */
const MAX_EXPORT_NAME_ATTEMPTS = 100;

/** Upper bound for the parent walk in `session_delete` (ancestor guard). */
const MAX_ANCESTOR_DEPTH = 64;

/** Upper bound for child-count paging in `session_delete`. */
const MAX_CHILD_PAGES = 50;

/**
 * `session_handoff` agent lookups before giving up on a cold location. A cold
 * location loads in stages: an empty list, then a partial list (built-in
 * agents only), then the full list (global agents included).
 */
const AGENT_LIST_ATTEMPTS = 8;

/** Wait between agent lookups, none after the last (at most 7 waits = 3.5 s). */
const AGENT_LIST_RETRY_DELAY_MS = 500;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Args = Record<string, unknown>;

interface ToolResult {
  content: string;
  metadata: { ok: boolean };
}

interface ToolDefinition {
  name: string;
  description: string;
  input: Record<string, unknown>;
  execute: (args: Args, toolCtx: ToolCallContext) => Promise<ToolResult>;
}

/** Wraps a rejected `ctx.permission.assert` so the tool rethrows it untouched. */
class PermissionRejected extends Error {
  constructor(readonly original: unknown) {
    super(errorMessage(original));
  }
}

/**
 * Cheap build stamp for the plugin-initialised log line: the mtime (ISO) of
 * the running module file (the bundle in production), so a stale process
 * that kept an old bundle is visible in the log. `"unknown"` when it cannot
 * be derived. Reads file metadata only.
 */
function buildStamp(): string {
  try {
    return statSync(fileURLToPath(import.meta.url)).mtime.toISOString();
  } catch {
    return "unknown";
  }
}

/** The refusal text of a composed `deny` (receiver-side handoff policy, Epic K). */
function policyDenyMessage(
  toolName: string,
  senderProjectID: string,
  decision: {
    senderEffect: string;
    receiverEffect: string;
    sameProject: boolean;
    targetProjectID: string;
    nonGitTarget?: boolean;
    nonGitTargetsEffect?: string | null;
  }
): string {
  const nonGit =
    decision.nonGitTarget === true
      ? `; the target is a directory without a git repository: handoff.nonGitTargets ${decision.nonGitTargetsEffect ?? "deny"}`
      : "";
  return (
    `Refusing ${toolName}: the handoff policy denies it (${decision.sameProject ? "same project" : "another project"} ` +
    `${senderProjectID} -> ${decision.targetProjectID}: sender cell ${decision.senderEffect}, receiver cell ` +
    `${decision.receiverEffect}${nonGit}). Grants come from "permissions" (handoff.send / handoff.receive, ` +
    "receive.allowList) in the admin, global or project opencode.jsonc plugins[].options, bounded by " +
    `"policies" from any tier${decision.nonGitTarget === true ? "; the flat handoff.nonGitTargets is granted only in the admin or global file (a project file may only tighten it)" : ""}` +
    "; a receive.blockList entry always denies"
  );
}

function result(ok: boolean, payload: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify(payload, null, 2), metadata: { ok } };
}

function success(payload: Record<string, unknown>): ToolResult {
  return result(true, { success: true, ...payload });
}

function failure(error: unknown, extra: Record<string, unknown> = {}): ToolResult {
  if (error instanceof PermissionRejected) {
    throw error.original;
  }
  return result(false, { success: false, error: errorMessage(error), ...extra });
}

// ------------------------------------------------------------------ input helpers

function requireString(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing or empty "${key}": expected a non-empty string`);
  }
  return value;
}

function optionalString(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`Invalid "${key}": expected a string`);
  return value;
}

function optionalInt(args: Args, key: string, min: number, fallback?: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`Invalid "${key}": expected an integer >= ${min}`);
  }
  return value;
}

function optionalBoolean(args: Args, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") throw new Error(`Invalid "${key}": expected a boolean`);
  return value;
}

function optionalOrder(args: Args): "asc" | "desc" {
  const value = args.order ?? "desc";
  if (value !== "asc" && value !== "desc") throw new Error('Invalid "order": expected "asc" or "desc"');
  return value;
}

type ArchivedMode = "exclude" | "only" | "include";

const ARCHIVED_PROPERTY = {
  type: "string",
  enum: ["exclude", "only", "include"],
  description: "Archived sessions: exclude (default), only, or include (both)",
} as const;

function optionalArchived(args: Args): ArchivedMode {
  const value = args.archived ?? "exclude";
  if (value !== "exclude" && value !== "only" && value !== "include") {
    throw new Error('Invalid "archived": expected "exclude", "only" or "include"');
  }
  return value;
}

/** Host `archived` filter for the first page (cursor pages carry their own filters). */
function archivedForHost(mode: ArchivedMode, cursor: string | undefined): { archived?: boolean } {
  if (cursor || mode === "include") return {};
  return { archived: mode === "only" };
}

/** Archived when `time.archived` is neither undefined nor null (fails closed for delete). */
function isArchived(session: SessionInfo): boolean {
  return session.time?.archived !== undefined && session.time.archived !== null;
}

/** Client post-filter on every page: the session's `archived` flag is the guarantee. */
function keepArchived(
  data: SessionInfo[],
  mode: ArchivedMode
): { kept: SessionInfo[]; archivedFilteredOut: number } {
  if (mode === "include") return { kept: data, archivedFilteredOut: 0 };
  const kept = data.filter((session) => isArchived(session) === (mode === "only"));
  return { kept, archivedFilteredOut: data.length - kept.length };
}

/** `"provider/model"` (split on the first "/"), both halves non-empty. */
function parseProviderModel(value: string): { providerID: string; id: string } | null {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { providerID: value.slice(0, slash), id: value.slice(slash + 1) };
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** `true` when `child` equals `parent` or lies below it (case-insensitive on Windows). */
function isInsideDirectory(child: string, parent: string): boolean {
  const normalize = (path: string) => {
    const resolved = resolve(path);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const from = normalize(parent);
  const to = normalize(child);
  if (to === from) return true;
  const rel = relative(from, to);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function isFilesystemRoot(path: string): boolean {
  const resolved = resolve(path);
  return dirname(resolved) === resolved;
}

/** `/`, `\` and `:` become `_`: an export file name can never escape its directory. */
function sanitizeForFilename(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function compactTimestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function iso(ms: number | undefined): string | null {
  return typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null;
}

function summarizeSession(session: SessionInfo): Record<string, unknown> {
  return {
    id: session.id,
    title: session.title ?? null,
    projectId: session.projectID,
    directory: session.location?.directory ?? null,
    parentId: session.parentID ?? null,
    created: iso(session.time?.created),
    updated: iso(session.time?.updated),
    archived: isArchived(session),
    cost: typeof session.cost === "number" ? session.cost.toFixed(4) : null,
    tokens: session.tokens
      ? session.tokens.input + session.tokens.output + session.tokens.reasoning
      : null,
  };
}

/** Highest hop recorded in `metadata["session-manager"].hop` (0 when absent). */
function metadataHop(session: SessionInfo): number {
  const entry = (session.metadata as Record<string, unknown> | undefined)?.[METADATA_KEY];
  const hop = (entry as { hop?: unknown } | undefined)?.hop;
  return typeof hop === "number" && Number.isInteger(hop) && hop > 0 ? hop : 0;
}

/** Highest `[session-manager:hop=N/MAX]` marker in any text of the given entries (V1 chains). */
function scanMarkerHop(texts: string[]): number {
  let highest = 0;
  for (const text of texts) {
    for (const match of text.matchAll(HOP_MARKER_PATTERN)) {
      const value = Number(match[1]);
      if (value > highest) highest = value;
    }
  }
  return highest;
}

// ------------------------------------------------------------------ schemas

const SESSION_ID_PROPERTY = { type: "string", description: "Session ID" } as const;

const FILTER_PROPERTY = {
  type: "array",
  items: { type: "string", enum: [...ENTRY_KINDS] },
  description:
    "Only keep these entry kinds (default: all). Assistant tool calls are the separate kind \"tool\".",
} as const;

const PROJECT_ID_PROPERTY = {
  type: "string",
  description:
    "Project ID to scope to (defaults to the calling session's project). Another project needs " +
    "crossProject.enabled plus the tool's crossProject.tools flag in permissions.crossProject of the admin, global or project opencode.jsonc plugins[].options, floored by policies.crossProject. " +
    "Sessions outside the resolved project are always dropped from the result.",
} as const;

// ------------------------------------------------------------------ plugin

async function setup(ctx: PluginContext): Promise<() => Promise<void>> {
  const pluginDirectory = ctx.location.directory;

  // No client.app.log in V2: own JSON-lines file (plan SM.2). A string
  // `logFile` in the project config replaces the default path, but only
  // under the default log directory or `<project>/.opencode/`: a project
  // file must not make the plugin append to arbitrary paths.
  const loggerConfig = readLoggerConfig(pluginDirectory);
  const defaultPath = defaultLogFilePath();
  const projectLogRoot = join(pluginDirectory, ".opencode");
  let logPath = defaultPath;
  let rejectedLogFile: string | null = null;
  let projectLogRootTrusted = true;
  if (typeof loggerConfig.logFile === "string" && loggerConfig.logFile.length > 0) {
    const requested = resolve(pluginDirectory, loggerConfig.logFile);
    // Canonical (symlink/junction-resolved) paths on both sides. `.opencode`
    // is project-controlled: a cloned repo can commit it as a junction to
    // `~/.config/opencode`, so it is only a trusted root when it lies inside
    // the canonical project directory, and the requested path must itself
    // lie inside the canonical project directory (not merely inside a
    // canonicalised `.opencode`). The default log directory is user-owned.
    projectLogRootTrusted = isProjectSubdirectoryTrusted(pluginDirectory, ".opencode");
    if (
      isWithinDirectory(requested, dirname(defaultPath), false) ||
      isWithinProjectSubdirectory(requested, pluginDirectory, ".opencode")
    ) {
      logPath = requested;
    } else {
      rejectedLogFile = requested;
    }
  }
  configureLogger({ directory: pluginDirectory, sink: createFileSink(logPath), logFile: false });
  // configureLogger reads the tier files BEFORE the sink is attached (their
  // warnings, e.g. a broken admin file, go to stderr only). Build the
  // settings once now so those warnings land in the plugin log.
  loadSettings(pluginDirectory);
  if (rejectedLogFile !== null) {
    logWarn("Ignoring logFile outside the allowed log directories; using the default log file", {
      logFile: rejectedLogFile,
      allowed: `${dirname(defaultPath)} or ${projectLogRoot}`,
      ...(projectLogRootTrusted
        ? {}
        : { reason: `${projectLogRoot} is a symlink or junction that resolves outside the project directory` }),
    });
  }

  /** The calling session, read fresh per call. Throws (fail closed) when unreadable. */
  async function loadCaller(toolCtx: ToolCallContext, toolName: string): Promise<SessionInfo & { scope: CallerScope }> {
    const sessionID = toolCtx?.sessionID;
    if (typeof sessionID !== "string" || sessionID === "") {
      throw new Error(`Refusing ${toolName}: the tool context carries no session id`);
    }
    let caller: SessionInfo;
    try {
      caller = await ctx.session.get({ sessionID });
    } catch (error) {
      throw new Error(
        `Refusing ${toolName}: could not read the calling session ${sessionID} to resolve the ` +
          `current project: ${errorMessage(error)}`
      );
    }
    return {
      ...caller,
      scope: {
        sessionID: caller.id,
        projectID: caller.projectID,
        directory: caller.location?.directory ?? pluginDirectory,
      },
    };
  }

  /**
   * Load a target session and enforce the cross-project rule against the
   * caller. "Missing", "unreadable" and "another project, not allowed" all
   * give the same message (no existence oracle, ADR 0004 amendment).
   */
  async function loadScopedSession(
    toolName: string,
    caller: { scope: CallerScope },
    sessionID: string
  ): Promise<SessionInfo> {
    let session: SessionInfo;
    try {
      session = await ctx.session.get({ sessionID });
    } catch (error) {
      logDebug(`${toolName}: session.get failed for the target`, { sessionID, error: errorMessage(error) });
      throw new Error(sessionNotAccessibleMessage(toolName, caller.scope, sessionID));
    }
    if (checkProjectAccess(toolName, caller.scope, session.projectID, `Session ${sessionID}`) !== null) {
      throw new Error(sessionNotAccessibleMessage(toolName, caller.scope, sessionID));
    }
    return session;
  }

  /** Permission prompt for a cross-project export or handoff (ADR 0004 amendment 2026-10-20). */
  async function assertCrossProject(
    toolCtx: ToolCallContext,
    action: "session_export" | "session_handoff",
    callerProjectID: string,
    targetProjectID: string,
    sessionID: string,
    extra: Record<string, unknown>
  ): Promise<void> {
    await assertPermission(toolCtx, action, [`${callerProjectID} -> ${targetProjectID}:${sessionID}`], {
      callerProjectID,
      targetProjectID,
      sessionID,
      crossProject: true,
      ...extra,
    });
  }

  /** `ctx.permission.assert`, with the tool call as source. A rejection is rethrown untouched. */
  async function assertPermission(
    toolCtx: ToolCallContext,
    action: string,
    resources: string[],
    metadata: Record<string, unknown>
  ): Promise<void> {
    try {
      await ctx.permission.assert({
        sessionID: toolCtx.sessionID,
        ...(toolCtx.agent ? { agent: toolCtx.agent } : {}),
        action,
        resources,
        metadata,
        ...(toolCtx.messageID && toolCtx.id
          ? { source: { type: "tool" as const, messageID: toolCtx.messageID, id: toolCtx.id } }
          : {}),
      });
    } catch (error) {
      logWarn(`${action} refused by permission`, { resources: resources.join(","), error: errorMessage(error) });
      throw new PermissionRejected(error);
    }
  }

  /**
   * Shared body of `session_archive` / `session_unarchive`: the native
   * `ctx.session.update({ sessionID, archived })` route, nothing else (no
   * index file, no database, no HTTP). Neither tool touches the title.
   * Idempotent: a session already in the requested state returns success
   * without an update call. After the update the session is read back and a
   * state mismatch is an error, not a success.
   */
  async function setArchived(
    toolName: "session_archive" | "session_unarchive",
    archived: boolean,
    args: Args,
    toolCtx: ToolCallContext
  ): Promise<ToolResult> {
    try {
      const caller = await loadCaller(toolCtx, toolName);
      const sessionId = optionalString(args, "sessionId") ?? caller.id;
      const own = sessionId === caller.id;
      const target = own ? caller : await loadScopedSession(toolName, caller, sessionId);

      const archivedAt = (session: SessionInfo): string | null =>
        isArchived(session) ? iso(session.time?.archived) : null;

      if (isArchived(target) === archived) {
        return success({
          message: archived ? "Session is already archived" : "Session is not archived",
          sessionId,
          title: target.title ?? null,
          archived,
          archivedAt: archivedAt(target),
        });
      }

      // Busy refusal applies to archive of ANOTHER session only. The calling
      // session is exempt (it is busy while this tool runs); unarchive has no
      // busy refusal. UNVERIFIED on a live host: the meaning of `time.busy` /
      // `time.idle` (busy = start of the latest execution, idle = end of the
      // latest completed one) is taken from the 2.5.1 type docs (ADR 0010).
      if (archived && !own) {
        const busy = target.time?.busy;
        const idle = target.time?.idle;
        if (typeof busy === "number" && (typeof idle !== "number" || busy > idle)) {
          throw new Error(`Refusing ${toolName}: session ${sessionId} is busy; wait until it is idle`);
        }
      }

      // Own session: no prompt (agents archive finished work unattended).
      if (!own) {
        await assertPermission(toolCtx, toolName, [sessionId], {
          title: target.title ?? null,
          archived,
          projectID: target.projectID,
        });
      }

      await ctx.session.update({ sessionID: sessionId, archived });

      const after = await ctx.session.get({ sessionID: sessionId });
      if (isArchived(after) !== archived) {
        throw new Error(
          `${toolName} did not take effect: session ${sessionId} is ${isArchived(after) ? "archived" : "not archived"} ` +
            `after the update, expected ${archived ? "archived" : "not archived"}`
        );
      }
      return success({
        sessionId,
        title: after.title ?? null,
        archived,
        archivedAt: archivedAt(after),
      });
    } catch (error) {
      return failure(error);
    }
  }

  function requireList(): SessionListFn {
    const list = getSessionList(ctx);
    if (!list) throw new Error(SESSION_LIST_GAP_MESSAGE);
    return list;
  }

  /** Resolve the project a list/search call targets, enforcing cross-project access. */
  function resolveListProject(toolName: string, caller: { scope: CallerScope }, args: Args): string {
    const requested = optionalString(args, "projectId");
    const project = requested ?? caller.scope.projectID;
    const denied = checkProjectAccess(toolName, caller.scope, project, `Project ${project}`);
    if (denied) throw new Error(denied);
    return project;
  }

  async function readEntries(sessionID: string) {
    const messages = await ctx.session.context({ sessionID });
    return { messages, entries: toEntries(messages) };
  }

  // ---------------------------------------------------------------- tools

  /** JSONL store of the permission recorder (ADR 0008); read by `session_permissions`. */
  const permissionStore = createPermissionStore();

  // ------------------------------------------------ receiver-side handoff policy (Epic K)

  /**
   * The sender side of the policy: host-resolved projectID, the root from
   * the shared root rule on the HOST directory of the calling session, and
   * the caller's settings. Also binds the caller's own host directory to its
   * projectID (host-authoritative, so Stage 1 can decide for it).
   */
  function policySender(
    caller: SessionInfo & { scope: CallerScope },
    settings: SessionManagerSettings
  ): PolicySender {
    const hostDirectory = caller.location?.directory;
    if (typeof hostDirectory === "string" && hostDirectory.length > 0) {
      recordBinding(hostDirectory, caller.projectID);
    }
    return { projectID: caller.scope.projectID, root: resolvePolicyRoot(caller.scope.directory)?.root ?? null, settings };
  }

  /**
   * Append ONE audit line (kind `handoff` / `notify`) to the SENDER's
   * ADR-0008 store file. The full prompt is stored only when the log
   * threshold is `debug`; otherwise only its sha256. Fail-soft and
   * non-blocking: never throws, never awaited.
   */
  function auditPolicy(
    kind: "handoff" | "notify",
    senderSessionID: string,
    prompt: string,
    fields: Omit<StoreLine, "ts" | "kind" | "sessionID" | "promptDigest" | "prompt" | "senderEffect" | "receiverEffect"> &
      PolicyEffects
  ): void {
    try {
      const line: StoreLine = {
        ts: Date.now(),
        kind,
        sessionID: senderSessionID,
        ...fields,
        ...(fields.reason !== undefined ? { reason: truncate(fields.reason) } : {}),
        promptDigest: promptDigest(prompt),
        ...(shouldLog("debug") ? { prompt } : {}),
      };
      void permissionStore.append(senderSessionID, line).catch((error: unknown) => {
        logWarn(`${kind} audit: store append failed`, { sessionId: senderSessionID, error: errorMessage(error) });
      });
    } catch (error) {
      logWarn(`${kind} audit: could not queue the audit line`, { sessionId: senderSessionID, error: errorMessage(error) });
    }
  }

  /**
   * The two policy cells every `handoff` / `notify` audit line carries
   * (required by `auditPolicy`), plus the receiver list hits (additive JSONL
   * fields; readers read lines defensively).
   */
  type PolicyEffects = Required<Pick<StoreLine, "senderEffect" | "receiverEffect">> & {
    blockListHit: boolean;
    allowListHit: boolean;
  };
  function policyEffects(decision: PolicyDecision): PolicyEffects {
    return {
      senderEffect: decision.senderEffect,
      receiverEffect: decision.receiverEffect,
      blockListHit: decision.blockListHit,
      allowListHit: decision.allowListHit,
    };
  }

  /** Policy fields shared by the audit lines and the prompt metadata. */
  function policyFields(decision: PolicyDecision): Record<string, unknown> {
    return {
      decision: decision.decision,
      sameProject: decision.sameProject,
      senderEffect: decision.senderEffect,
      receiverEffect: decision.receiverEffect,
      blockListHit: decision.blockListHit,
      allowListHit: decision.allowListHit,
      allowListBlockedByPin: decision.allowListBlockedByPin,
      allowListIgnoredNoRoot: decision.allowListIgnoredNoRoot,
      policyEffect: decision.policyEffect,
      nonGitTarget: decision.nonGitTarget,
      targetProjectID: decision.targetProjectID,
    };
  }

  type AskResult =
    | { outcome: "approved" }
    | { outcome: "rejected"; error: PermissionRejected }
    | { outcome: "timeout" | "unavailable" | "error"; reason: string };

  /**
   * Run one permission prompt under an application-level timeout
   * (`handoff.askTimeoutMs`). `ctx.permission.assert` has no cancel handle
   * and no host timeout: after the timer fires the host prompt stays open
   * (it cannot be cancelled) and a late approval is IGNORED (the result is
   * already "timeout"). A host rejection (`PermissionRejected`) is reported
   * as "rejected" and must be rethrown untouched; the 2.0.32 plugin API gives
   * no way to tell a human reject from a host "no UI" failure, so every
   * error out of `ctx.permission.assert` counts as a rejection (UNVERIFIED
   * live). A missing `ctx.permission.assert` is "unavailable"; any other
   * failure is "error". Neither ever auto-allows.
   *
   * Known limitation: a client-side `--auto` turns an `ask` into allow, so a
   * receiver `ask` is not a hard gate under `--auto`; a receiver `deny` is
   * (it is thrown before this runs).
   */
  async function boundedAsk(timeoutMs: number, ask: () => Promise<void>): Promise<AskResult> {
    if (typeof (ctx.permission as { assert?: unknown } | undefined)?.assert !== "function") {
      return { outcome: "unavailable", reason: "no permission prompt is available (ctx.permission.assert is missing)" };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = ask();
      // A late settle after the timeout must neither surface nor count.
      pending.catch(() => undefined);
      const timeout = new Promise<"timeout">((resolve) => {
        // setTimeout fires at once above 2^31-1 ms: clamp a huge configured value.
        timer = setTimeout(() => resolve("timeout"), Math.min(timeoutMs, 2_147_483_647));
      });
      const winner = await Promise.race([pending.then(() => "approved" as const), timeout]);
      return winner === "timeout"
        ? { outcome: "timeout", reason: `no answer within handoff.askTimeoutMs (${timeoutMs} ms)` }
        : { outcome: "approved" };
    } catch (error) {
      if (error instanceof PermissionRejected) return { outcome: "rejected", error };
      return { outcome: "error", reason: errorMessage(error) };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * The DENY error for a timed-out, unavailable or failed prompt: it carries
   * the FULL, untruncated prompt text so the sender can read exactly what
   * was asked. Never log this message above `debug` (log the digest).
   */
  function askDeniedError(toolName: string, reason: string, fullPrompt: string, suffix = ""): Error {
    return new Error(
      `Refusing ${toolName}: the permission prompt was not answered (${reason}); denied, never auto-allowed${suffix}. ` +
        `Full prompt that was NOT sent:\n${fullPrompt}`
    );
  }

  const tools: ToolDefinition[] = [
    {
      name: "session_get_current_id",
      description: "Get the session ID (plus project ID and directory) of the session running this tool",
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute(_args, toolCtx) {
        const sessionId = toolCtx?.sessionID;
        if (typeof sessionId !== "string" || sessionId === "") {
          return failure(new Error("The tool context carries no session id"));
        }
        try {
          const session = await ctx.session.get({ sessionID: sessionId });
          return success({
            sessionId,
            projectId: session.projectID,
            directory: session.location?.directory ?? null,
          });
        } catch (error) {
          // The id itself comes from the tool context and is always known.
          logDebug("session_get_current_id: session.get failed", { error: errorMessage(error) });
          return success({ sessionId, projectId: null, directory: null });
        }
      },
    },

    {
      name: "session_read_transcript",
      description:
        "Read a session's transcript for agents. Covers the context window only (messages since the " +
        "latest compaction; see `compacted`).",
      input: {
        type: "object",
        properties: {
          sessionId: SESSION_ID_PROPERTY,
          offset: {
            type: "integer",
            minimum: 0,
            description:
              "0-based index of the first entry. When omitted, limit means the last N entries; when given, the next N from offset.",
          },
          limit: { type: "integer", minimum: 1, description: "Maximum entries to return (default: all)" },
          filter: FILTER_PROPERTY,
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const sessionId = requireString(args, "sessionId");
          const offset = optionalInt(args, "offset", 0);
          const limit = optionalInt(args, "limit", 1);
          const filter = parseFilter(args.filter);
          if (!filter.ok) throw new Error(filter.error);

          const caller = await loadCaller(toolCtx, "session_read_transcript");
          await loadScopedSession("session_read_transcript", caller, sessionId);
          const { messages, entries } = await readEntries(sessionId);
          const all = filterEntries(entries, filter.kinds);

          let selected = all;
          if (offset !== undefined) {
            selected = all.slice(offset, limit !== undefined ? offset + limit : undefined);
          } else if (limit !== undefined) {
            selected = all.slice(-limit);
          }

          return success({
            sessionId,
            scope: "context",
            compacted: hasCompaction(messages),
            totalEntries: all.length,
            offset: offset ?? Math.max(0, all.length - selected.length),
            entryCount: selected.length,
            transcript: renderText(selected),
          });
        } catch (error) {
          return failure(error);
        }
      },
    },

    {
      name: "session_export",
      description:
        "Export a session as Markdown or JSON and WRITE it to <project>/.opencode/exports/<sessionId>-<timestamp>.<ext> " +
        "of the CALLING session's project (also returns the content). Covers the context window only (messages since " +
        "the latest compaction). Another project's session needs the user's permission.",
      input: {
        type: "object",
        properties: {
          sessionId: SESSION_ID_PROPERTY,
          format: { type: "string", enum: ["markdown", "json"], description: "Export format (default: markdown)" },
          includeMetadata: { type: "boolean", description: "Include session metadata (default: true)" },
          filter: FILTER_PROPERTY,
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const sessionId = requireString(args, "sessionId");
          const format = args.format ?? "markdown";
          if (format !== "markdown" && format !== "json") {
            throw new Error('Invalid "format": expected "markdown" or "json"');
          }
          const includeMetadata = optionalBoolean(args, "includeMetadata", true);
          const filter = parseFilter(args.filter);
          if (!filter.ok) throw new Error(filter.error);

          const caller = await loadCaller(toolCtx, "session_export");
          const session = await loadScopedSession("session_export", caller, sessionId);

          // Always the CALLER's export directory, from the caller's settings:
          // a cross-project export never writes into the target's tree nor
          // follows the target's export.directory.
          const exportSettings = loadSettings(caller.scope.directory);
          const exportDir = resolveExportDirectory(exportSettings, caller.scope.directory);

          // Cross-project export copies another project's transcript to disk:
          // ask first. Same project stays unprompted.
          if (session.projectID !== caller.scope.projectID) {
            await assertCrossProject(toolCtx, "session_export", caller.scope.projectID, session.projectID, sessionId, {
              title: session.title ?? null,
              exportDirectory: exportDir,
              description:
                `Export session ${sessionId} of project ${session.projectID} into the export directory ` +
                `of project ${caller.scope.projectID}`,
            });
          }

          const { messages, entries } = await readEntries(sessionId);
          const selected = filterEntries(entries, filter.kinds);
          const content =
            format === "json"
              ? exportJson(session, selected, includeMetadata)
              : exportMarkdown(session, selected, includeMetadata);

          // Write-time containment check (not only at settings load), for
          // EVERY tier and the default: a cloned repo can commit any folder on
          // the way (`.opencode`, `.opencode/exports`, ...) as a symlink or
          // junction. Checked before mkdir and again after it, before the write.
          const assertExportDirectory = (mustExist: boolean): void => {
            try {
              assertNoLinksBelow(caller.scope.directory, exportDir, mustExist);
            } catch (error) {
              throw new Error(
                `Refusing to export: the export directory ${exportDir} is not a plain folder inside the project ` +
                  `directory ${caller.scope.directory}: ${errorMessage(error)}. A path below the project that ` +
                  `contains a symlink/junction is never written to; remove the link or set export.directory to a ` +
                  `plain relative folder inside the project.`
              );
            }
          };
          assertExportDirectory(false);

          try {
            mkdirSync(exportDir, { recursive: true });
          } catch (error) {
            throw new Error(`Failed to create export directory ${exportDir}: ${errorMessage(error)}`);
          }
          assertExportDirectory(true);

          const ext = format === "json" ? "json" : "md";
          const base = `${sanitizeForFilename(sessionId)}-${compactTimestamp()}`;
          let filepath = join(exportDir, `${base}.${ext}`);
          for (let attempt = 1; ; attempt += 1) {
            try {
              writeFileSync(filepath, content, { encoding: "utf8", flag: "wx" });
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "EEXIST" && attempt <= MAX_EXPORT_NAME_ATTEMPTS) {
                filepath = join(exportDir, `${base}-${attempt}.${ext}`);
                continue;
              }
              throw new Error(`Failed to write export to ${filepath}: ${errorMessage(error)}`);
            }
          }

          return success({
            sessionId,
            format,
            scope: "context",
            compacted: hasCompaction(messages),
            path: filepath,
            content,
          });
        } catch (error) {
          return failure(error);
        }
      },
    },

    {
      name: "session_handoff",
      description:
        "Hand work off to a NEW top-level session: create it and send the prompt there, then STOP. " +
        "Agent and model default to the calling session's.",
      input: {
        type: "object",
        properties: {
          title: { type: "string", description: "Title for the created session" },
          prompt: { type: "string", description: "Handoff prompt, sent verbatim (plus a \"[from session <callerID>] \" prefix, a base-branch line and a hop marker)" },
          agent: {
            type: "string",
            description:
              "Agent for the new session (default: the calling agent). Subagents and hidden agents are not valid targets.",
          },
          model: { type: "string", description: 'Model as "provider/model" (default: the calling session\'s model)' },
          directory: {
            type: "string",
            description:
              "Absolute directory for the new session (for example a worktree). Default: the main worktree of the calling session's repository, else its directory.",
          },
          baseBranch: {
            type: "string",
            description: "Base branch to record in the prompt; must exist locally. Default: the main worktree's current branch.",
          },
        },
        required: ["title", "prompt"],
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const title = requireString(args, "title");
          const prompt = requireString(args, "prompt");
          const explicitAgent = optionalString(args, "agent");
          const explicitModel = optionalString(args, "model");
          const explicitDirectory = optionalString(args, "directory");
          const explicitBaseBranch = optionalString(args, "baseBranch");

          const caller = await loadCaller(toolCtx, "session_handoff");

          // Hop cap, from the CALLER's settings. 0 disables handoff.
          const maxHops = loadSettings(caller.scope.directory).handoff.maxHops;
          if (maxHops === 0) {
            throw new Error(
              "Refusing session_handoff: handoff is disabled because handoff.maxHops is 0 in the opencode.jsonc plugins[].options."
            );
          }

          // Agent: explicit wins, else the calling agent (ADR 0005).
          const agentInherited = explicitAgent === undefined;
          const agentName = (explicitAgent ?? toolCtx.agent ?? caller.agent ?? "").trim();
          if (agentName === "") {
            throw new Error(
              agentInherited
                ? 'Could not resolve the calling session\'s agent. Pass agent: "<name>" explicitly.'
                : `Invalid agent "${explicitAgent}": expected a non-empty agent name`
            );
          }

          // Hop depth: session metadata (V2) first. Only a session without a
          // metadata hop (a V1-made chain) falls back to the legacy marker,
          // read from USER entries only: tool output or assistant text that
          // quotes a marker must not inflate the count. An unreadable history
          // is then a hard error: depth unknown = no handoff.
          const metaHop = metadataHop(caller);
          let markerHop = 0;
          if (metaHop === 0) {
            try {
              const { entries } = await readEntries(caller.id);
              markerHop = scanMarkerHop(entries.filter((entry) => entry.kind === "user").map((entry) => entry.text));
            } catch (error) {
              throw new Error(
                "Refusing session_handoff: could not read this session's messages to determine the " +
                  `handoff depth: ${errorMessage(error)}`
              );
            }
          }
          const currentHop = Math.max(metaHop, markerHop);
          const newHop = currentHop + 1;
          if (newHop > maxHops) {
            throw new Error(
              `Refusing session_handoff: this session is already ${currentHop} handoff hop(s) deep and ` +
                `handoff.maxHops is ${maxHops}. Raise handoff.maxHops in the opencode.jsonc plugins[].options if a longer chain is intentional.`
            );
          }

          // Model: explicit "provider/model" wins, else the caller's model.
          let model: { id: string; providerID: string; variant?: string };
          if (explicitModel !== undefined) {
            const parsed = parseProviderModel(explicitModel);
            if (!parsed) {
              throw new Error(
                `Invalid model "${explicitModel}": expected "provider/model" with a non-empty provider and model`
              );
            }
            model = parsed;
          } else if (caller.model) {
            model = {
              id: caller.model.id,
              providerID: caller.model.providerID,
              ...(caller.model.variant ? { variant: caller.model.variant } : {}),
            };
          } else {
            throw new Error(
              'Could not resolve the calling session\'s model. Pass model: "provider/model" explicitly.'
            );
          }
          const modelString = `${model.providerID}/${model.id}`;

          // Target directory: explicit, else the main worktree (Epic F2), else the caller's directory.
          // An explicit (agent-supplied) directory is gated lexically
          // (`isSafeLocalAbsolutePath`: no UNC, device or relative path) and
          // by the link scan (`pathLinksAreLocal`: lstat/readlink only)
          // BEFORE any other filesystem or git call touches it; its project
          // root (`explainProjectRoot`) is required before git or the host
          // sees it (below, after the reach gate). Fail closed: throw, no
          // session created.
          let targetDirectory: string;
          if (explicitDirectory !== undefined) {
            if (!isAbsolute(explicitDirectory)) {
              throw new Error(`Invalid directory "${explicitDirectory}": expected an absolute path`);
            }
            if (!isSafeLocalAbsolutePath(explicitDirectory) || !pathLinksAreLocal(resolve(explicitDirectory))) {
              throw new Error(
                `Refusing session_handoff: directory "${explicitDirectory}" is not a safe local absolute path ` +
                  "(UNC, device and NT-namespace paths, and links to them, are refused)"
              );
            }
            targetDirectory = resolve(explicitDirectory);
          } else {
            const main = getMainWorktreePath(caller.scope.directory);
            targetDirectory = resolve(main ?? caller.scope.directory);
          }
          if (isFilesystemRoot(targetDirectory)) {
            throw new Error(`Refusing session_handoff: target directory ${targetDirectory} is a filesystem root`);
          }
          if (!isExistingDirectory(targetDirectory)) {
            throw new Error(`Refusing session_handoff: target directory not found on disk: ${targetDirectory}`);
          }

          // Pre-create guard: without cross-project access, an explicit
          // directory must stay inside the caller's directory or its main
          // worktree. The post-create projectID check below stays as backstop.
          if (
            explicitDirectory !== undefined &&
            !isCrossProjectAllowed("session_handoff", loadSettings(caller.scope.directory))
          ) {
            const roots = [caller.scope.directory, getMainWorktreePath(caller.scope.directory)].filter(
              (root): root is string => typeof root === "string" && root.length > 0
            );
            if (!roots.some((root) => isInsideDirectory(targetDirectory, root))) {
              throw new Error(
                `Refusing session_handoff: ${targetDirectory} is outside the current project ` +
                  `(${roots.map((root) => resolve(root)).join(" or ")}). ` +
                  "Cross-project handoff needs crossProject.enabled and crossProject.tools.session_handoff in the global " +
                  "~/.config/opencode/opencode.jsonc plugins[].options."
              );
            }
          }

          // An explicit directory needs a project root (the shared root
          // rule, `explainProjectRoot`: a git root or the non-git directory
          // fallback root) before git or the host sees it. Refused only when
          // a gate fails (unsafe path, pre-flight, hostile/broken .git,
          // filesystem root, home directory, not a directory); the error
          // names the gate. A non-git target is then up to the policy
          // (handoff.nonGitTargets).
          if (explicitDirectory !== undefined) {
            const rootCheck = explainProjectRoot(targetDirectory);
            if (!rootCheck.ok) {
              throw new Error(
                `Refusing session_handoff: no safe project root could be resolved for ${targetDirectory}: ${rootCheck.gate}`
              );
            }
          }

          // Agent validation against the target location, before create.
          // A cold location loads lazily in stages and returns no error: first
          // an EMPTY list, then a PARTIAL list (built-ins only, e.g. build and
          // plan), then the full list with global agents. Measured live: the
          // full list was there by the 2nd lookup, about 3.4 s after the 1st.
          // Retry while the list is empty or does not contain the agent (any
          // mode or hidden flag: once listed, even as a subagent, stop). A
          // thrown error is not retried.
          const listAgents = async () => {
            try {
              const agentList = await ctx.agent.list({ location: { directory: targetDirectory } });
              return Array.isArray(agentList?.data) ? agentList.data : [];
            } catch (error) {
              throw new Error(`Could not verify agent "${agentName}": agent lookup failed (${errorMessage(error)}).`);
            }
          };
          const hasAgent = (list: Awaited<ReturnType<typeof listAgents>>) =>
            list.some((entry) => entry.id === agentName || entry.name === agentName);
          let agents = await listAgents();
          for (let attempt = 2; !hasAgent(agents) && attempt <= AGENT_LIST_ATTEMPTS; attempt++) {
            await sleep(AGENT_LIST_RETRY_DELAY_MS);
            agents = await listAgents();
          }
          if (agents.length === 0) {
            throw new Error(
              `Could not verify agent "${agentName}": the agent list for ${targetDirectory} is empty after ${AGENT_LIST_ATTEMPTS} attempts. The location may not be loaded yet; retry the handoff in a few seconds.`
            );
          }
          const valid = agents.filter((entry) => entry.mode !== "subagent" && entry.hidden !== true);
          const match = valid.find((entry) => entry.id === agentName || entry.name === agentName);
          if (!match) {
            const known = agents.find((entry) => entry.id === agentName || entry.name === agentName);
            const available = valid.length > 0 ? valid.map((entry) => entry.id).join(", ") : "(none)";
            const subagentHint =
              known?.mode === "subagent"
                ? " Subagents only run inside a parent session: hand off to a primary agent instead."
                : "";
            const reason = known
              ? `Agent "${agentName}" cannot be used for a handoff: it is a subagent or hidden agent.${subagentHint}`
              : `Unknown agent "${agentName}".`;
            const hint = agentInherited && valid.length > 0 ? '. Pass agent: "<name>" explicitly.' : "";
            throw new Error(`${reason} Available agents: ${available} (checked in ${targetDirectory})${hint}`);
          }
          const agentID = match.id;

          // Base branch (read-only git). Resolved before any prompt so the
          // full prompt text is known to the policy, the audit and the
          // deny error.
          let baseBranch: string | null;
          if (explicitBaseBranch !== undefined) {
            if (!isGitRepo(targetDirectory)) {
              throw new Error(
                `Cannot validate baseBranch "${explicitBaseBranch}": ${targetDirectory} is not a git repository, or git is not installed`
              );
            }
            if (!branchExists(targetDirectory, explicitBaseBranch)) {
              throw new Error(`Branch "${explicitBaseBranch}" does not exist in ${targetDirectory}`);
            }
            baseBranch = explicitBaseBranch;
          } else {
            baseBranch = getMainWorktreeBranch(targetDirectory);
          }

          const sentPrompt =
            `[from session ${caller.id}] ` +
            prompt +
            (baseBranch !== null ? `\n\nBase branch: ${baseBranch}` : "") +
            `\n\n[session-manager:hop=${newHop}/${maxHops}]`;

          // Receiver-side handoff policy (Epic K): decision = sender cell
          // composed with receiver cell (deny > ask > allow). A deny is a HARD
          // pre-condition thrown BEFORE any ctx.permission.assert, so a
          // client-side `--auto` (ask -> allow) can never bypass it. At most
          // ONE prompt per attempt: the cross-agent prompt (same agent stays
          // unprompted, ADR 0006), the cross-project prompt (ADR 0004
          // amendment) and a policy `ask` are merged into one.
          const senderSettings = loadSettings(caller.scope.directory);
          const sender = policySender(caller, senderSettings);
          const askTimeoutMs = senderSettings.handoff.askTimeoutMs;
          const callerAgent = toolCtx.agent ?? caller.agent;
          const crossAgent = agentID !== callerAgent;
          const digest = promptDigest(sentPrompt);
          const senderProjectID = caller.scope.projectID;

          // Stage 1 (pre-create): a host-recorded binding decides with its
          // projectID; an unknown directory gets a PROVISIONAL, pessimistic
          // decision (classified by canonical root: own root = same project,
          // anything else = another project). Deny = nothing is created and
          // no prompt is shown.
          const stage1 = resolveStage1ByDirectory({ sender, targetDirectory });
          if (stage1.decision === "deny") {
            auditPolicy("handoff", caller.id, sentPrompt, {
              stage: 1,
              effect: "deny",
              ...policyEffects(stage1),
              senderProjectID,
              ...(stage1.provisional === true && !stage1.sameProject ? {} : { receiverProjectID: stage1.targetProjectID }),
              ...(stage1.provisional === true ? { reason: "no host-recorded binding: provisional pre-create decision" } : {}),
            });
            logInfo("session_handoff: denied by the handoff policy (stage 1)", { sessionId: caller.id, promptDigest: digest });
            throw new Error(`${policyDenyMessage("session_handoff", senderProjectID, stage1)}; nothing was created`);
          }

          /** Prompt metadata shared by both prompt points. */
          const promptMetadata = (decision: PolicyDecision, target: string): Record<string, unknown> => ({
            from: callerAgent ?? null,
            to: agentID,
            directory: targetDirectory,
            policy: policyFields(decision),
            description:
              `Hand off from session ${caller.id} (agent ${callerAgent ?? "unknown"}) of project ${senderProjectID} ` +
              `to ${target} (agent ${agentID}) in project ${decision.targetProjectID}, directory ${targetDirectory}`,
          });

          // Pre-create prompt: only when Stage 1 already knows (host-recorded
          // binding, never a provisional decision) the target is the caller's
          // own projectID AND a prompt is needed (another agent, or a policy
          // ask). Otherwise the single prompt comes after create.
          let preConsent: PolicyDecision | null = null;
          if (
            stage1.decision !== "defer" &&
            stage1.provisional !== true &&
            stage1.targetProjectID === senderProjectID &&
            (crossAgent || stage1.decision === "ask")
          ) {
            const decided = stage1;
            const ask = await boundedAsk(askTimeoutMs, () =>
              assertPermission(
                toolCtx,
                "session_handoff",
                crossAgent ? [agentID] : [`${senderProjectID} -> ${decided.targetProjectID}`],
                promptMetadata(decided, "a new session")
              )
            );
            auditPolicy("handoff", caller.id, sentPrompt, {
              stage: 1,
              effect: decided.decision,
              ...policyEffects(decided),
              outcome: ask.outcome,
              senderProjectID,
              receiverProjectID: decided.targetProjectID,
              ...(ask.outcome === "timeout" || ask.outcome === "unavailable" || ask.outcome === "error"
                ? { reason: ask.reason }
                : {}),
            });
            if (ask.outcome === "rejected") throw ask.error;
            if (ask.outcome !== "approved") {
              logWarn("session_handoff: permission prompt not answered; denied", {
                sessionId: caller.id,
                outcome: ask.outcome,
                promptDigest: digest,
              });
              throw askDeniedError("session_handoff", ask.reason, sentPrompt, "; nothing was created");
            }
            preConsent = decided;
          }

          // A new TOP-LEVEL session: no parentID. With one, V2 ignores
          // `location` (report 22 section 4.3, V2 host.ts:544-550 read at
          // v2.0.26; UNVERIFIED on 2.0.32) and deleting the caller would
          // delete the handoff too (UNVERIFIED, ADR 0007 note 12).
          const created = await ctx.session.create({
            title,
            agent: agentID,
            model,
            location: { directory: targetDirectory },
            metadata: { [METADATA_KEY]: { hop: newHop, maxHops, from: caller.id } },
          });
          const sessionId = created.id;

          /** Remove the new session; returns a suffix for the error text. */
          const discard = async (why: string): Promise<string> => {
            try {
              await ctx.session.remove({ sessionID: sessionId });
              return `; session ${sessionId} was removed again`;
            } catch (error) {
              logWarn("session_handoff: could not remove the discarded session", {
                sessionId,
                why,
                error: errorMessage(error),
              });
              return `; WARNING: session ${sessionId} could not be removed (${errorMessage(error)}), delete it by hand`;
            }
          };

          // The project is only known after create (V2 resolves it from the
          // directory; UNVERIFIED, ADR 0007 note 6).
          if (created.projectID !== caller.scope.projectID) {
            if (!isCrossProjectAllowed("session_handoff", loadSettings(caller.scope.directory))) {
              const removal = await discard("cross-project");
              throw new Error(
                (checkProjectAccess("session_handoff", caller.scope, created.projectID, `Target directory ${targetDirectory}`) ??
                  "Cross-project handoff refused") + removal
              );
            }
          }

          // Stage 2 (post-create, AUTHORITATIVE): the real created.projectID
          // and the host-reported directory (never the agent string; a
          // missing one resolves to no root = fail-closed policy).
          // Tighten-only versus Stage 1. Bindings come only from host values.
          const createdDirectory = created.location?.directory ?? "";
          if (createdDirectory !== "") {
            recordBinding(createdDirectory, created.projectID);
          }
          const stage2 = resolveStage2ByProjectId({
            sender,
            targetProjectID: created.projectID,
            targetDirectory: createdDirectory,
            stage1,
          });
          auditPolicy("handoff", caller.id, sentPrompt, {
            stage: 2,
            effect: stage2.decision,
            ...policyEffects(stage2),
            targetSessionID: sessionId,
            senderProjectID,
            receiverProjectID: created.projectID,
            ...(stage2.bindingMismatch ? { reason: "stage 1 binding projectID differs from created.projectID" } : {}),
          });
          if (stage2.decision === "deny") {
            const removal = await discard("handoff policy deny");
            logInfo("session_handoff: denied by the handoff policy (stage 2)", {
              sessionId: caller.id,
              targetSessionId: sessionId,
              promptDigest: digest,
            });
            throw new Error(policyDenyMessage("session_handoff", senderProjectID, stage2) + removal);
          }

          // The single prompt of this attempt. Another projectID (allowed by
          // the global reach settings) still needs the user's OK (ADR 0004
          // amendment 2026-10-20); another agent asks (ADR 0005/0006); a
          // policy `ask` asks. Same-project, same-agent `allow` stays
          // unprompted (ADR 0006).
          const crossProjectID = created.projectID !== senderProjectID;
          if (stage2.decision === "ask" || crossProjectID || crossAgent) {
            if (preConsent !== null) {
              // Already asked once before create: never ask a second time. The
              // earlier answer only counts when Stage 2 confirms what was asked.
              const covered = !stage2.bindingMismatch && !crossProjectID && stage2.decision === preConsent.decision;
              if (!covered) {
                auditPolicy("handoff", caller.id, sentPrompt, {
                  stage: 2,
                  effect: stage2.decision,
                  ...policyEffects(stage2),
                  outcome: "uncovered",
                  targetSessionID: sessionId,
                  senderProjectID,
                  receiverProjectID: created.projectID,
                  reason: "the pre-create permission does not cover the host-resolved target",
                });
                const removal = await discard("pre-create permission does not cover the target");
                throw new Error(
                  "Refusing session_handoff: the permission given before the session was created does not cover " +
                    `the target the host resolved (project ${created.projectID}, policy ${stage2.decision}); ` +
                    `a second prompt is not allowed, so the handoff is denied${removal}`
                );
              }
            } else {
              const ask = await boundedAsk(askTimeoutMs, () =>
                crossProjectID
                  ? assertCrossProject(toolCtx, "session_handoff", senderProjectID, created.projectID, sessionId, {
                      ...promptMetadata(stage2, `new session ${sessionId}`),
                      from: caller.id,
                      agent: agentID,
                      fromAgent: callerAgent ?? null,
                    })
                  : assertPermission(
                      toolCtx,
                      "session_handoff",
                      crossAgent ? [agentID] : [`${senderProjectID} -> ${created.projectID}:${sessionId}`],
                      promptMetadata(stage2, `new session ${sessionId}`)
                    )
              );
              auditPolicy("handoff", caller.id, sentPrompt, {
                stage: 2,
                effect: stage2.decision,
                ...policyEffects(stage2),
                outcome: ask.outcome,
                targetSessionID: sessionId,
                senderProjectID,
                receiverProjectID: created.projectID,
                ...(ask.outcome === "timeout" || ask.outcome === "unavailable" || ask.outcome === "error"
                  ? { reason: ask.reason }
                  : {}),
              });
              if (ask.outcome === "rejected") {
                // Rejected: remove the new session, then rethrow untouched.
                await discard("permission rejected");
                throw ask.error;
              }
              if (ask.outcome !== "approved") {
                const removal = await discard(`permission prompt ${ask.outcome}`);
                logWarn("session_handoff: permission prompt not answered; denied", {
                  sessionId: caller.id,
                  targetSessionId: sessionId,
                  outcome: ask.outcome,
                  promptDigest: digest,
                });
                throw askDeniedError("session_handoff", ask.reason, sentPrompt, removal);
              }
            }
          }

          // Starts the new session's agent loop and returns without waiting
          // for the turn (UNVERIFIED, ADR 0007 note 11).
          try {
            await ctx.session.prompt({ sessionID: sessionId, text: sentPrompt });
          } catch (error) {
            const removal = await discard("prompt failed");
            throw new Error(
              `Session ${sessionId} was created but sending the prompt failed: ${errorMessage(error)}${removal}`
            );
          }

          return success({
            instruction: "STOP NOW",
            message: `New session ${sessionId} created on model ${modelString}; the prompt has been sent and work continues in that session.`,
            sessionId,
            title,
            agent: agentID,
            model: modelString,
            directory: targetDirectory,
            projectId: created.projectID,
            baseBranch,
            hop: newHop,
            maxHops,
            sentPrompt,
          });
        } catch (error) {
          return failure(error);
        }
      },
    },

    {
      name: "session_delete",
      description:
        "Delete a session PERMANENTLY, with all its child sessions. Needs force:true and the user's permission; " +
        "never deletes the calling session, one of its parents, or an archived session (unarchive it first).",
      input: {
        type: "object",
        properties: {
          sessionId: SESSION_ID_PROPERTY,
          force: { type: "boolean", description: "Must be true to confirm permanent, irreversible deletion" },
        },
        required: ["sessionId", "force"],
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        const sessionId = typeof args.sessionId === "string" ? args.sessionId : undefined;
        try {
          const target = requireString(args, "sessionId");
          if (args.force !== true) {
            throw new Error(`Refusing to delete ${target}: pass force:true to confirm permanent deletion`);
          }

          const caller = await loadCaller(toolCtx, "session_delete");
          if (target === caller.id) {
            throw new Error("Refusing to delete the calling session itself");
          }

          // V2 removes recursively: deleting an ancestor would delete the caller.
          let parentID = caller.parentID;
          for (let depth = 0; parentID && depth < MAX_ANCESTOR_DEPTH; depth += 1) {
            if (parentID === target) {
              throw new Error(`Refusing to delete ${target}: it is a parent of the calling session`);
            }
            let parent: SessionInfo;
            try {
              parent = await ctx.session.get({ sessionID: parentID });
            } catch (error) {
              throw new Error(
                `Refusing to delete ${target}: could not verify the calling session's parents (${errorMessage(error)})`
              );
            }
            parentID = parent.parentID;
          }
          if (parentID) {
            throw new Error(`Refusing to delete ${target}: the calling session's parent chain is too deep to verify`);
          }

          const session = await loadScopedSession("session_delete", caller, target);
          if (isArchived(session)) {
            throw new Error(`Refusing to delete ${target}: it is archived. Unarchive it first with session_unarchive`);
          }

          // TODO(SM.gap): the child count needs ctx.session.list. Without it the
          // recursive scope of the delete is unknown, so refuse (fail closed).
          const list = getSessionList(ctx);
          if (!list) {
            throw new Error(
              `Refusing to delete ${target}: its child sessions (deleted recursively) cannot be counted. ${SESSION_LIST_GAP_MESSAGE}`
            );
          }
          const children = await countDescendants(list, target);

          await assertPermission(toolCtx, "session_delete", [target], {
            title: session.title ?? null,
            projectID: session.projectID,
            childSessions: children,
            recursive: true,
          });

          // Removes the children too (UNVERIFIED, ADR 0007 note 12).
          await ctx.session.remove({ sessionID: target });
          logWarn("session deleted (permanent)", { sessionId: target, childSessions: children });

          // Only now (host delete succeeded): drop the permission store file of the target (ADR 0008).
          // Best effort: remove() never throws and its result never changes the delete outcome.
          // Child sessions are not listed by id here, so their store files are not removed.
          let permissionsRemoved = false;
          try {
            permissionsRemoved = await permissionStore.remove(target);
          } catch (error) {
            logWarn("session_delete: permission store removal failed", { sessionId: target, error: errorMessage(error) });
          }

          return success({
            message: `Session ${target} deleted with ${children} child session(s)`,
            sessionId: target,
            childSessionsDeleted: children,
            permissionsRemoved,
          });
        } catch (error) {
          return failure(error, sessionId ? { sessionId } : {});
        }
      },
    },

    {
      name: "session_analyze",
      description: "Analyze a session: cost, tokens, outcome, duration, plus message and tool counts of the context window",
      input: {
        type: "object",
        properties: { sessionId: SESSION_ID_PROPERTY },
        required: ["sessionId"],
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const sessionId = requireString(args, "sessionId");
          const caller = await loadCaller(toolCtx, "session_analyze");
          const session = await loadScopedSession("session_analyze", caller, sessionId);
          const messages = await ctx.session.context({ sessionID: sessionId });
          const metrics = analyzeSession(session, messages);
          return success({
            ...metrics,
            cost: `$${metrics.cost.toFixed(4)}`,
            formattedReport: formatMetrics(metrics),
          });
        } catch (error) {
          return failure(error);
        }
      },
    },

    {
      name: "session_list",
      description:
        "List sessions of the current project, newest first by default. Archived sessions are hidden unless " +
        "archived is \"only\" or \"include\" (a page can be short or empty after the filter: follow nextCursor). " +
        "Needs a host with ctx.session.list " +
        "(not in OpenCode 2.0.32: the tool then reports the gap).",
      input: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, description: "Maximum sessions per page (default 20)" },
          order: { type: "string", enum: ["asc", "desc"], description: "Sort order (default desc)" },
          cursor: { type: "string", description: "Cursor from a previous page's nextCursor" },
          parentId: { type: "string", description: "Only the child sessions of this session" },
          archived: ARCHIVED_PROPERTY,
          projectId: PROJECT_ID_PROPERTY,
        },
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const limit = optionalInt(args, "limit", 1, 20) as number;
          const order = optionalOrder(args);
          const cursor = optionalString(args, "cursor");
          const parentID = optionalString(args, "parentId");
          const archived = optionalArchived(args);
          const caller = await loadCaller(toolCtx, "session_list");
          const project = resolveListProject("session_list", caller, args);
          const list = requireList();
          const page = await list({
            limit,
            order,
            project,
            ...archivedForHost(archived, cursor),
            ...(cursor ? { cursor } : {}),
            ...(parentID ? { parentID } : {}),
          });
          const scoped = keepProject(page?.data, project);
          const { kept, archivedFilteredOut } = keepArchived(scoped.kept, archived);
          const filteredOut = scoped.filteredOut;
          return success({
            projectId: project,
            sessions: kept.map(summarizeSession),
            count: kept.length,
            ...(filteredOut > 0 ? { filteredOut } : {}),
            ...(archivedFilteredOut > 0 ? { archivedFilteredOut } : {}),
            nextCursor: page?.cursor?.next ?? null,
          });
        } catch (error) {
          return failure(error, { sessions: [] });
        }
      },
    },

    {
      name: "session_search",
      description:
        "Search sessions of the current project by TITLE (substring match; message content is not searched). " +
        "Archived sessions are hidden unless archived is \"only\" or \"include\". " +
        "Needs a host with ctx.session.list (not in OpenCode 2.0.32: the tool then reports the gap).",
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "Text to find in session titles" },
          limit: { type: "integer", minimum: 1, description: "Maximum results (default 50)" },
          archived: ARCHIVED_PROPERTY,
          projectId: PROJECT_ID_PROPERTY,
        },
        required: ["query"],
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const query = requireString(args, "query");
          const limit = optionalInt(args, "limit", 1, 50) as number;
          const archived = optionalArchived(args);
          const caller = await loadCaller(toolCtx, "session_search");
          const project = resolveListProject("session_search", caller, args);
          const list = requireList();
          const page = await list({ search: query, limit, project, ...archivedForHost(archived, undefined) });
          const scoped = keepProject(page?.data, project);
          const { kept, archivedFilteredOut } = keepArchived(scoped.kept, archived);
          const filteredOut = scoped.filteredOut;
          return success({
            query,
            searched: "title",
            projectId: project,
            sessions: kept.map(summarizeSession),
            count: kept.length,
            ...(filteredOut > 0 ? { filteredOut } : {}),
            ...(archivedFilteredOut > 0 ? { archivedFilteredOut } : {}),
          });
        } catch (error) {
          return failure(error, { sessions: [] });
        }
      },
    },

    {
      name: "session_notify",
      description:
        "Send a prompt to an EXISTING session (not the calling one), prefixed with \"[from session <callerID>] \". " +
        "Needs the user's permission; another project additionally needs crossProject.tools.session_notify in permissions.crossProject of the admin, global or project opencode.jsonc plugins[].options, floored by policies.crossProject.",
      input: {
        type: "object",
        properties: {
          sessionId: SESSION_ID_PROPERTY,
          text: { type: "string", description: "Prompt text to send" },
          projectId: {
            type: "string",
            description: "Optional guard: the project the target session must belong to (defaults to the current project rules)",
          },
        },
        required: ["sessionId", "text"],
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const sessionId = requireString(args, "sessionId");
          const text = requireString(args, "text");
          const expectedProject = optionalString(args, "projectId");
          const caller = await loadCaller(toolCtx, "session_notify");
          if (sessionId === caller.id) {
            throw new Error("Refusing session_notify: the target is the calling session itself");
          }
          // Scope first: the project guard below may name the target's
          // project only once the caller is allowed to reach it.
          const target = await loadScopedSession("session_notify", caller, sessionId);
          if (expectedProject !== undefined && target.projectID !== expectedProject) {
            throw new Error(`Session ${sessionId} belongs to project ${target.projectID}, not ${expectedProject}`);
          }

          const sentText = `[from session ${caller.id}] ${text}`;
          const digest = promptDigest(sentText);

          // Receiver-side handoff policy (Epic K), one stage: the target
          // exists, so its projectID and directory are host-authoritative
          // (ctx.session.get). A composed deny is thrown BEFORE the mandatory
          // assert below (a client `--auto` cannot bypass it); allow and ask
          // both keep that assert unchanged (the human always sees a notify).
          const senderSettings = loadSettings(caller.scope.directory);
          const sender = policySender(caller, senderSettings);
          const targetDirectory = target.location?.directory ?? "";
          if (targetDirectory !== "") {
            recordBinding(targetDirectory, target.projectID);
          }
          const decision = resolveStage2ByProjectId({ sender, targetProjectID: target.projectID, targetDirectory });
          auditPolicy("notify", caller.id, sentText, {
            effect: decision.decision,
            ...policyEffects(decision),
            targetSessionID: sessionId,
            senderProjectID: caller.scope.projectID,
            receiverProjectID: target.projectID,
          });
          if (decision.decision === "deny") {
            logInfo("session_notify: denied by the handoff policy", {
              sessionId: caller.id,
              targetSessionId: sessionId,
              promptDigest: digest,
            });
            throw new Error(policyDenyMessage("session_notify", caller.scope.projectID, decision));
          }

          // The user sees who sends what before the prompt reaches the session.
          // Bounded by handoff.askTimeoutMs: a rejection is rethrown
          // untouched; a timeout, a missing prompt or another error denies.
          const ask = await boundedAsk(senderSettings.handoff.askTimeoutMs, () =>
            assertPermission(toolCtx, "session_notify", [sessionId], {
              title: target.title ?? null,
              projectID: target.projectID,
              from: caller.id,
              length: text.length,
              preview: truncate(text, 500),
            })
          );
          if (ask.outcome !== "approved") {
            auditPolicy("notify", caller.id, sentText, {
              effect: decision.decision,
              ...policyEffects(decision),
              outcome: ask.outcome,
              targetSessionID: sessionId,
              senderProjectID: caller.scope.projectID,
              receiverProjectID: target.projectID,
              ...(ask.outcome === "rejected" ? {} : { reason: ask.reason }),
            });
            if (ask.outcome === "rejected") throw ask.error;
            logWarn("session_notify: permission prompt not answered; denied", {
              sessionId: caller.id,
              targetSessionId: sessionId,
              outcome: ask.outcome,
              promptDigest: digest,
            });
            throw askDeniedError("session_notify", ask.reason, sentText, "; nothing was sent");
          }
          auditPolicy("notify", caller.id, sentText, {
            effect: decision.decision,
            ...policyEffects(decision),
            outcome: "approved",
            targetSessionID: sessionId,
            senderProjectID: caller.scope.projectID,
            receiverProjectID: target.projectID,
          });

          // `delivery` and `metadata` are fields of the installed client
          // `SessionPromptInput` (2.0.32). "queue" waits for the running turn
          // instead of steering it (UNVERIFIED, ADR 0007 note 11).
          const inbox = await ctx.session.prompt({
            sessionID: sessionId,
            text: sentText,
            delivery: "queue",
            metadata: { [METADATA_KEY]: { from: caller.id, via: "session_notify" } },
          });
          return success({
            message: `Prompt sent to session ${sessionId}`,
            sessionId,
            projectId: target.projectID,
            messageId: inbox?.id ?? null,
          });
        } catch (error) {
          return failure(error);
        }
      },
    },

    {
      name: "session_rename",
      description:
        "Set a session's title, or append \"(done)\" to it. Defaults to the calling session. Renaming another " +
        "session needs the user's permission.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID (default: the calling session)" },
          title: { type: "string", description: "New title (default: keep the current title)" },
          appendDone: { type: "boolean", description: 'Append " (done)" unless the title already ends with it' },
        },
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const explicitTitle = optionalString(args, "title");
          const appendDone = optionalBoolean(args, "appendDone", false);
          if (explicitTitle === undefined && !appendDone) {
            throw new Error('Nothing to do: pass "title", "appendDone": true, or both');
          }
          const caller = await loadCaller(toolCtx, "session_rename");
          const sessionId = optionalString(args, "sessionId") ?? caller.id;
          const own = sessionId === caller.id;
          const target = own ? caller : await loadScopedSession("session_rename", caller, sessionId);

          let title = (explicitTitle ?? target.title ?? "").trim();
          if (appendDone && !/\(done\)$/.test(title)) {
            title = `${title} (done)`.trim();
          }
          if (title === "") {
            throw new Error("Refusing session_rename: the resulting title is empty");
          }

          // Own session: no prompt (agents mark finished work unattended).
          if (!own) {
            await assertPermission(toolCtx, "session_rename", [sessionId], {
              from: target.title ?? null,
              to: title,
              projectID: target.projectID,
            });
          }

          await ctx.session.update({ sessionID: sessionId, title });
          return success({ sessionId, previousTitle: target.title ?? null, title });
        } catch (error) {
          return failure(error);
        }
      },
    },

    {
      name: "session_archive",
      description:
        "Archive a session (native route, the title is not changed). Defaults to the calling session. Archiving " +
        "another session needs the user's permission and is refused while that session is busy. Idempotent.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID (default: the calling session)" },
        },
        additionalProperties: false,
      },
      execute: (args, toolCtx) => setArchived("session_archive", true, args, toolCtx),
    },

    {
      name: "session_unarchive",
      description:
        "Unarchive a session (native route, the title is not changed). Defaults to the calling session. " +
        "Unarchiving another session needs the user's permission. Idempotent.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID (default: the calling session)" },
        },
        additionalProperties: false,
      },
      execute: (args, toolCtx) => setArchived("session_unarchive", false, args, toolCtx),
    },

    {
      name: "session_permissions",
      description:
        "Read-only: per-call permission decisions of a session (allowed, asked, denied, interrupted, failed, with the " +
        "user's answer when known), merged from a plugin-recorded JSONL store and the transcript. Defaults to the " +
        "calling session. `partial` is true (with `partialReasons`) when the data may be incomplete: compaction cut " +
        "the transcript, the recorder was not running, the store was trimmed, or a completed or failed call has no " +
        "recorded record. The recorder (events + evaluate hook) is UNVERIFIED on a live host (ADR 0008).",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID (default: the calling session)" },
        },
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const explicit = optionalString(args, "sessionId");
          if (explicit !== undefined && !isValidSessionID(explicit)) {
            throw new Error(`Invalid "sessionId": expected a session id matching ${SESSION_ID_PATTERN}`);
          }
          const caller = await loadCaller(toolCtx, "session_permissions");
          const sessionId = explicit ?? caller.id;
          if (!isValidSessionID(sessionId)) {
            throw new Error(`Invalid session id "${sessionId}": expected a session id matching ${SESSION_ID_PATTERN}`);
          }
          if (sessionId !== caller.id) {
            await loadScopedSession("session_permissions", caller, sessionId);
          }
          const { messages } = await readEntries(sessionId);
          const lines = await permissionStore.read(sessionId);
          const merged = mergePermissions(lines, parseTranscriptCalls(messages), {
            sessionID: sessionId,
            compacted: hasCompaction(messages),
          });
          return success({ ...merged });
        } catch (error) {
          return failure(error);
        }
      },
    },
  ];

  // Temporary PoC tool (opt-in via SESSION_MANAGER_PROBE=1, not one of the 13 public tools):
  // remove or keep per ADR 0008. Not in TOOL_NAMES, so cross-project use stays default-deny.
  if (process.env.SESSION_MANAGER_PROBE === "1") {
    tools.push({
      name: "session_permissions_probe",
      description:
        "TEMPORARY PoC: probe whether session metadata can persist permission records (merge vs replace, " +
        "size limits). Rewrites then restores the target session's metadata. Run on a THROWAWAY session only " +
        "(default target is the calling session, no prompt). On a replace-style host it temporarily drops other " +
        "metadata keys such as the handoff hop key until cleanup. Defaults to the calling session; another session " +
        "needs the user's permission.",
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Session ID (default: the calling session)" },
        },
        additionalProperties: false,
      },
      async execute(args, toolCtx) {
        try {
          const caller = await loadCaller(toolCtx, "session_permissions_probe");
          const sessionId = optionalString(args, "sessionId") ?? caller.id;
          if (sessionId !== caller.id) {
            const target = await loadScopedSession("session_permissions_probe", caller, sessionId);
            await assertPermission(toolCtx, "session_permissions_probe", [sessionId], {
              projectID: target.projectID,
              title: target.title ?? null,
            });
          }
          const report = await runPermissionMetadataProbe(ctx, sessionId);
          return success({ sessionId, report });
        } catch (error) {
          return failure(error);
        }
      },
    });
  }

  await ctx.tool.transform((editor) => {
    for (const definition of tools) {
      editor.add({
        name: definition.name,
        description: definition.description,
        input: definition.input,
        options: { codemode: false },
        execute: (input: unknown, toolCtx: ToolCallContext) =>
          withLogging(definition, (input ?? {}) as Args, toolCtx),
      });
    }
  });

  // Permission recorder (ADR 0008): observe-only, long-lived. A start failure is
  // non-fatal: the tool then falls back to the transcript and reports `partial`.
  // The returned cleanup aborts it; the host calling that cleanup on shutdown is
  // UNVERIFIED live (if it never does, the process exit ends the subscription).
  const recorderAbort = new AbortController();
  let recorder: PermissionRecorder | undefined;
  try {
    recorder = await startPermissionRecorder(ctx as unknown as RecorderContext, {
      signal: recorderAbort.signal,
      store: permissionStore,
    });
  } catch (error) {
    logWarn("permission recorder failed to start (session_permissions stays transcript-only)", {
      error: errorMessage(error),
    });
  }

  logInfo("plugin initialised", { directory: pluginDirectory, tools: tools.length, pid: process.pid, build: buildStamp() });

  // Shutdown: stop new events, dispose the hook, then let queued writes finish. Never throws.
  return async () => {
    recorderAbort.abort();
    try {
      await recorder?.stop();
      await permissionStore.flush();
    } catch (error) {
      logWarn("permission recorder cleanup failed", { error: errorMessage(error) });
    }
  };
}

/**
 * Drop every listed session outside `project`. The host `project` filter is
 * not a guarantee: a live check on 2.1.0 (HTTP API) showed a `cursor`
 * overriding it, and `cursor` / `parentId` are LLM-supplied. This post-filter
 * is the scope guarantee (ADR 0004 amendment 2026-10-20).
 */
function keepProject(data: SessionInfo[] | undefined, project: string): { kept: SessionInfo[]; filteredOut: number } {
  const all = Array.isArray(data) ? data : [];
  const kept = all.filter((session) => session.projectID === project);
  if (kept.length < all.length) {
    logWarn("Dropped listed sessions outside the resolved project", { project, filteredOut: all.length - kept.length });
  }
  return { kept, filteredOut: all.length - kept.length };
}

/**
 * Count every descendant of `sessionID` through `parentID` listing (breadth
 * first). Not project post-filtered on purpose: `sessionID` is the already
 * scoped delete target and the cursor comes from the host, not the LLM; the
 * recursive delete removes every child, so the permission prompt must count
 * them all (only a number is exposed).
 */
async function countDescendants(list: SessionListFn, sessionID: string): Promise<number> {
  let count = 0;
  let pages = 0;
  const queue = [sessionID];
  while (queue.length > 0) {
    const parentID = queue.shift() as string;
    let cursor: string | undefined;
    do {
      if (++pages > MAX_CHILD_PAGES) {
        throw new Error(`Refusing to delete ${sessionID}: too many child sessions to count safely`);
      }
      const page = await list({ parentID, limit: 100, ...(cursor ? { cursor } : {}) });
      const data = Array.isArray(page?.data) ? page.data : [];
      for (const child of data) {
        count += 1;
        queue.push(child.id);
      }
      cursor = page?.cursor?.next ?? undefined;
    } while (cursor);
  }
  return count;
}

/** Free-text arguments never reach the log: only their length does. */
const REDACTED_ARGS = ["prompt", "text"];

function redactArgs(args: Args): Args {
  const copy: Args = { ...args };
  for (const key of REDACTED_ARGS) {
    if (key in copy) {
      const value = copy[key];
      delete copy[key];
      copy[`${key}Length`] = typeof value === "string" ? value.length : null;
    }
  }
  return copy;
}

/** Log every call with its duration; failures are logged before they propagate. */
async function withLogging(definition: ToolDefinition, args: Args, toolCtx: ToolCallContext): Promise<ToolResult> {
  const started = Date.now();
  logDebug(`tool ${definition.name} invoked`, { args: truncate(redactArgs(args)) });
  try {
    const outcome = await definition.execute(args, toolCtx);
    logInfo(`tool ${definition.name} completed`, { durationMs: Date.now() - started, ok: outcome.metadata.ok });
    return outcome;
  } catch (error) {
    logError(`tool ${definition.name} failed`, { durationMs: Date.now() - started, detail: errorMessage(error) });
    throw error;
  }
}

const SessionManagerPlugin = Plugin.define({ id: PLUGIN_ID, setup });

export default SessionManagerPlugin;
