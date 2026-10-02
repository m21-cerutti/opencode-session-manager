/**
 * opencode-session-manager plugin
 *
 * Complete session lifecycle management:
 * 1. session_handoff — prepare new session for future work
 * 2. session_search — find sessions by keyword/regex/fuzzy
 * 3. session_list — list all sessions with filters
 * 4. session_archive — move session to archive (non-destructive)
 * 5. session_unarchive — restore archived session
 * 6. session_delete — permanently delete session
 * 7. session_export — export as Markdown or JSON
 * 8. session_analyze — get metrics (tokens, cost, tools, skills)
 * 9. session_read_transcript — full transcript for agents
 * 10. session_get_current_id — current session's own ID
 * 11. session_list_projects — list known projects (id, path, last activity)
 *
 * Every tool above also accepts an optional `projectId` (except
 * session_get_current_id and session_list_projects, which don't need one).
 * See `resolveProjectScope` below for the scoping rules.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Plugin, ToolContext } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import {
  getProjectIdForDirectory,
  getSession,
  getSessionMessages,
  listProjects,
  listSessions,
  parseDateBoundary,
} from "../runtime/db";
import { exportAsMarkdown, exportAsJSON, generateHandoffSummary } from "../runtime/transcript";
import { branchExists, getMainWorktreeBranch, isGitRepo } from "../runtime/git";
import { analyzeSession, formatMetrics } from "../runtime/metrics";
import {
  archiveSession,
  unarchiveSession,
  isSessionArchived,
  listArchivedSessionIds,
} from "../runtime/archive";
import {
  configureLoggerForDirectory,
  logDebug,
  logError,
  logInfo,
  logWarn,
  setLogClient,
  truncate,
  type LogClient,
} from "../runtime/logger";
import { searchSessions as searchSessionsFilter } from "../runtime/search-filter";
import {
  crossProjectDeniedMessage,
  isCrossProjectAllowed,
  loadSettings,
  resolveExportDirectory,
} from "../runtime/settings";
import type { Session } from "../runtime/types";

/**
 * Wrap a tool so every invocation is logged with its duration, and every
 * failure is logged before it propagates. Logging never alters the result.
 */
function withLogging<T extends { execute: (...callArgs: never[]) => Promise<unknown> }>(
  name: string,
  definition: T
): T {
  const original = definition.execute.bind(definition) as (
    ...callArgs: unknown[]
  ) => Promise<unknown>;

  const execute = async (...callArgs: unknown[]): Promise<unknown> => {
    // Re-apply the log level/file for the CALLING tool's own directory
    // before anything else runs (Defect D): the level must never lag behind
    // whichever project the call actually belongs to.
    const context = callArgs[1] as { directory?: unknown } | undefined;
    if (typeof context?.directory === "string") {
      configureLoggerForDirectory(context.directory);
    }

    const started = Date.now();
    logDebug(`tool ${name} invoked`, { args: truncate(callArgs[0]) });

    try {
      const result = await original(...callArgs);
      logInfo(`tool ${name} completed`, { durationMs: Date.now() - started });
      return result;
    } catch (error) {
      logError(`tool ${name} failed`, {
        durationMs: Date.now() - started,
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  return { ...definition, execute } as unknown as T;
}

/**
 * Tool 1: List sessions with filters
 */
const session_list = tool({
  description:
    "List all OpenCode sessions with optional filters (archived, created/updated date range, " +
    "project scope)",
  args: {
    archived: tool.schema
      .boolean()
      .optional()
      .describe(
        "If true, show only archived sessions; if false, only active; if omitted, show all"
      ),
    limit: tool.schema
      .number()
      .int()
      .positive()
      .optional()
      .default(20)
      .describe("Maximum number of sessions to return (default 20)"),
    offset: tool.schema
      .number()
      .int()
      .nonnegative()
      .optional()
      .default(0)
      .describe("Number of sessions to skip (for pagination)"),
    sortBy: tool.schema
      .enum(["created", "updated", "title"])
      .optional()
      .default("updated")
      .describe("Sort field (default: updated)"),
    order: tool.schema
      .enum(["asc", "desc"])
      .optional()
      .default("desc")
      .describe("Sort order (default: descending)"),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
    createdAfter: tool.schema
      .string()
      .optional()
      .describe(
        "Only include sessions created at or after this ISO 8601 date or date-time " +
          "(inclusive; no timezone means UTC)"
      ),
    createdBefore: tool.schema
      .string()
      .optional()
      .describe(
        "Only include sessions created at or before this ISO 8601 date or date-time " +
          "(inclusive; no timezone means UTC)"
      ),
    updatedAfter: tool.schema
      .string()
      .optional()
      .describe(
        "Only include sessions updated at or after this ISO 8601 date or date-time " +
          "(inclusive; no timezone means UTC)"
      ),
    updatedBefore: tool.schema
      .string()
      .optional()
      .describe(
        "Only include sessions updated at or before this ISO 8601 date or date-time " +
          "(inclusive; no timezone means UTC)"
      ),
  },

  async execute(args, context) {
    try {
      // Zod `.default()` is declared for documentation/typing, but the host
      // calls `execute` without running the schema — resolve the effective
      // values explicitly (see Defect B) so `truncated` below is never
      // computed against `undefined`.
      const limit = args.limit ?? 20;
      const offset = args.offset ?? 0;

      const createdAfter =
        args.createdAfter !== undefined
          ? parseDateBoundary("createdAfter", args.createdAfter)
          : undefined;
      const createdBefore =
        args.createdBefore !== undefined
          ? parseDateBoundary("createdBefore", args.createdBefore)
          : undefined;
      const updatedAfter =
        args.updatedAfter !== undefined
          ? parseDateBoundary("updatedAfter", args.updatedAfter)
          : undefined;
      const updatedBefore =
        args.updatedBefore !== undefined
          ? parseDateBoundary("updatedBefore", args.updatedBefore)
          : undefined;

      const scope = resolveProjectScope("session_list", context.directory, args.projectId);
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      // Sessions archived by this plugin live in a local index, not in the DB.
      const archivedIds = listArchivedSessionIds(context.directory);

      const { sessions, total } = listSessions({
        archived: args.archived,
        projectId: scope.projectId ?? undefined,
        limit,
        offset,
        orderBy: args.sortBy as "created" | "updated" | "title",
        order: args.order as "asc" | "desc",
        archivedIds,
        createdAfter,
        createdBefore,
        updatedAfter,
        updatedBefore,
      });

      return JSON.stringify(
        {
          sessions: sessions.map((s) => ({
            id: s.id,
            title: s.title,
            created: s.created,
            updated: s.updated,
            archived: s.archived || archivedIds.includes(s.id),
            messageCount: s.messageCount,
            tokens: s.tokens,
            cost: s.cost?.toFixed(4),
          })),
          total,
          truncated: offset + limit < total,
          // The current project could not be resolved, so this list spans
          // EVERY project. Aggregate tools keep that fallback (a visibility
          // annoyance, not a breach) but say so — see ADR-0004.
          ...(scope.unscoped === true ? { unscoped: true } : {}),
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          error: error instanceof Error ? error.message : String(error),
          sessions: [],
          total: 0,
        },
        null,
        2
      );
    }
  },
});

/**
 * Tool 2: Search sessions by keyword/regex/fuzzy
 */
const session_search = tool({
  description:
    "Search sessions by keyword, regex, or fuzzy matching across all projects",
  args: {
    query: tool.schema.string().describe("Search query (keyword, regex, or fuzzy pattern)"),
    regex: tool.schema
      .boolean()
      .optional()
      .default(false)
      .describe("Treat query as regex pattern (default: false)"),
    fuzzy: tool.schema
      .boolean()
      .optional()
      .default(true)
      .describe("Use fuzzy matching (default: true)"),
    scope: tool.schema
      .enum(["title", "content", "both"])
      .optional()
      .default("both")
      .describe("Restrict the match target: title, content, or both (default: both)"),
    limit: tool.schema
      .number()
      .int()
      .positive()
      .optional()
      .default(50)
      .describe("Maximum results (default: 50)"),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
    createdAfter: tool.schema
      .string()
      .optional()
      .describe(
        "Only include sessions created at or after this ISO 8601 date or date-time " +
          "(inclusive; no timezone means UTC)"
      ),
    createdBefore: tool.schema
      .string()
      .optional()
      .describe(
        "Only include sessions created at or before this ISO 8601 date or date-time " +
          "(inclusive; no timezone means UTC)"
      ),
    updatedAfter: tool.schema
      .string()
      .optional()
      .describe(
        "Only include sessions updated at or after this ISO 8601 date or date-time " +
          "(inclusive; no timezone means UTC)"
      ),
    updatedBefore: tool.schema
      .string()
      .optional()
      .describe(
        "Only include sessions updated at or before this ISO 8601 date or date-time " +
          "(inclusive; no timezone means UTC)"
      ),
  },

  async execute(args, context) {
    try {
      // `searchSessions`'s own runtime default (100) does not match this
      // tool's declared schema default (50); since the host skips the zod
      // schema, an omitted `limit` would silently fall through to the wrong
      // one. Resolve it explicitly (see Defect B).
      const limit = args.limit ?? 50;

      const createdAfter =
        args.createdAfter !== undefined
          ? parseDateBoundary("createdAfter", args.createdAfter)
          : undefined;
      const createdBefore =
        args.createdBefore !== undefined
          ? parseDateBoundary("createdBefore", args.createdBefore)
          : undefined;
      const updatedAfter =
        args.updatedAfter !== undefined
          ? parseDateBoundary("updatedAfter", args.updatedAfter)
          : undefined;
      const updatedBefore =
        args.updatedBefore !== undefined
          ? parseDateBoundary("updatedBefore", args.updatedBefore)
          : undefined;

      const scope = resolveProjectScope("session_search", context.directory, args.projectId);
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      const { sessions, matchCount } = searchSessionsFilter(args.query, {
        limit,
        regex: args.regex,
        scope: args.scope,
        projectId: scope.projectId ?? undefined,
        createdAfter,
        createdBefore,
        updatedAfter,
        updatedBefore,
      });

      return JSON.stringify(
        {
          sessions: sessions.map((s) => ({
            id: s.id,
            title: s.title,
            created: s.created,
            updated: s.updated,
            archived: s.archived,
            messageCount: s.messageCount,
            matchCount: matchCount.get(s.id) || 0,
          })),
          totalSessions: sessions.length,
          query: args.query,
          // As in session_list: results span every project, and say so.
          ...(scope.unscoped === true ? { unscoped: true } : {}),
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          error: error instanceof Error ? error.message : String(error),
          sessions: [],
          query: args.query,
        },
        null,
        2
      );
    }
  },
});

/**
 * Tool 3: Handoff — prepare new session for future work
 */
const session_handoff = tool({
  description:
    "Prepare a new session for future work: create it and send the handoff prompt in it",
  args: {
    title: tool.schema.string().describe("Title for the created session"),
    prompt: tool.schema
      .string()
      .describe("Handoff prompt, used verbatim (plus an optional base-branch line) as the sent prompt"),
    model: tool.schema
      .string()
      .optional()
      .describe(
        "The model the new session should run on, as provider/model (defaults to the model " +
          "the calling session is using)"
      ),
    agent: tool.schema
      .string()
      .optional()
      .describe(
        "The agent the new session should run as (defaults to the agent the calling session is " +
          "using). Subagents and hidden agents are not valid targets: a subagent caller must pass " +
          "a primary agent explicitly."
      ),
    baseBranch: tool.schema
      .string()
      .optional()
      .describe(
        "Base branch to record in the sent prompt. When given, it must already exist locally " +
          "(validated, never created or checked out). When omitted, the branch currently " +
          "checked out in the project's main worktree is used instead."
      ),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
  },

  async execute(args, context) {
    try {
      if (!sessionClient) {
        throw new Error("SDK client unavailable: the plugin was not initialised");
      }

      if (!context.directory) {
        throw new Error("project directory unavailable: cannot scope new session");
      }

      // (a) project scope resolution — unchanged, still first: a denied
      // scope must never read history or spend anything.
      const scope = resolveProjectScope("session_handoff", context.directory, args.projectId);
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      // The SDK has no `projectId` param on session.create (only
      // `query.directory`), so an explicit target project is mapped to its
      // `worktree` path first. No arg / same-as-current keeps using the
      // CALL's directory as before. "Same as current" is decided by PROJECT ID
      // (scope.crossProject, set by resolveProjectScope), never by comparing
      // paths: the stored worktree may differ from the call's directory in
      // case/separators, or the call may come from a linked worktree.
      const crossProject = scope.crossProject === true;
      let targetDirectory = context.directory;
      if (crossProject) {
        const target = listProjects().projects.find((project) => project.id === scope.projectId);
        if (!target) {
          throw new Error(`Unknown project id: ${scope.projectId}`);
        }
        targetDirectory = target.path;
      }

      // (b) hop cap — read from the CALLER's project settings. The cap that
      // applies is always the caller's, never the target project's, even on
      // a cross-project handoff. maxHops === 0 disables handoff outright,
      // before any history is read (no cost incurred).
      const { handoff } = loadSettings(context.directory);
      const maxHops = handoff.maxHops;
      if (maxHops === 0) {
        throw new Error(
          "Refusing session_handoff: handoff is disabled because handoff.maxHops is 0 in " +
            "session-manager.jsonc."
        );
      }

      // (b2) agent resolution (pure, no RPC) — hard error on failure, nothing
      // read or created yet. Runs before the history read so bad input costs
      // nothing. Explicit args.agent wins; otherwise inherit the calling
      // session's agent from `context.agent`. An explicit but
      // empty/whitespace-only value is invalid (never silently falls back to
      // the caller's agent). Validation against the agent list is (e2) below.
      const agentInherited = args.agent === undefined;
      let agent: string;
      if (!agentInherited) {
        agent = (args.agent as string).trim();
        if (agent === "") {
          throw new Error(`Invalid agent "${args.agent}": expected a non-empty agent name`);
        }
      } else {
        agent = typeof context.agent === "string" ? context.agent.trim() : "";
        if (agent === "") {
          throw new Error(
            "Could not resolve the calling session's current agent. " +
              'Pass agent: "<name>" explicitly.'
          );
        }
      }

      // (c) read the calling session's message history ONCE — reused below
      // for both the hop scan (d) and, when args.model is omitted, model
      // resolution (e). A failed/rejected lookup is now ALWAYS a hard
      // error, even when args.model was passed explicitly: without the
      // history the handoff depth is unknown, and fork-bomb containment
      // outranks convenience here.
      let historyResponse;
      try {
        historyResponse = await sessionClient.session.messages({ path: { id: context.sessionID } });
      } catch (error) {
        throw new Error(
          "Refusing session_handoff: could not read this session's message history to " +
            `determine the handoff depth: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (historyResponse?.error !== undefined && historyResponse.error !== null) {
        throw new Error(
          "Refusing session_handoff: OpenCode rejected the message-history lookup needed to " +
            `determine the handoff depth: ${describeSdkError(historyResponse.error)}`
        );
      }
      const historyMessages = historyResponse?.data ?? [];

      // (d) hop check — scan every text part of every message for the
      // `[session-manager:hop=<N>/<MAX>]` marker this same tool appends to
      // its own sent prompts (see the marker append below). The <MAX> half
      // is informational only: the enforced limit is always the CURRENT
      // `maxHops` setting, never the number baked into an old marker. An
      // agent that echoes the marker back in its own output can only
      // inflate the count (fail more restrictively) — that direction is
      // safe and not defended against.
      const currentHop = scanHighestHop(historyMessages);
      const newHop = currentHop + 1;
      if (newHop > maxHops) {
        throw new Error(
          `Refusing session_handoff: this session is already ${currentHop} handoff hop(s) deep ` +
            `and handoff.maxHops is ${maxHops}. Raise handoff.maxHops in ` +
            ".opencode/session-manager.jsonc (or the global ~/.config/opencode/session-manager.jsonc) " +
            "if a longer chain is intentional."
        );
      }

      // (e) model resolution — hard error on failure, nothing created yet.
      // Explicit args.model must already be "provider/model"; otherwise fall
      // back to the calling session's newest assistant message, read from
      // the history already fetched in (c) above (no second SDK call).
      let model: { providerID: string; modelID: string };
      if (args.model !== undefined) {
        const parsed = parseProviderModel(args.model);
        if (!parsed) {
          throw new Error(
            `Invalid model "${args.model}": expected "provider/model" (e.g. ` +
              `"anthropic/claude-opus-5"), with a non-empty provider and model on either side ` +
              "of the first \"/\""
          );
        }
        model = parsed;
      } else {
        const resolved = extractModelFromMessages(historyMessages);
        if (!resolved) {
          throw new Error(
            "Could not resolve the calling session's current model: no assistant message was " +
              "found in this session's history (or its provider/model fields were missing). " +
              'Pass model: "provider/model" explicitly (e.g. "anthropic/claude-opus-5").'
          );
        }
        model = resolved;
      }
      const modelString = `${model.providerID}/${model.modelID}`;

      // (e2) agent validation against the target project's agent list (the
      // instance the new session will live in), before session.create.
      // - no `app.agents` on the client: skipped (debug log), fail open;
      // - lookup throws or answers `{ error }`: hard error (fail closed);
      // - `data` not an array: skipped with a warning, fail open;
      // - otherwise the agent must be a valid handoff target: listed, not a
      //   subagent, not hidden. Malformed entries are ignored.
      if (sessionClient.app?.agents) {
        let agentsResponse;
        try {
          agentsResponse = await sessionClient.app.agents({
            query: { directory: targetDirectory },
          });
        } catch (error) {
          throw new Error(
            `Could not verify agent "${agent}": agent lookup failed (${
              error instanceof Error ? error.message : String(error)
            }).`
          );
        }
        if (agentsResponse?.error !== undefined && agentsResponse.error !== null) {
          throw new Error(
            `Could not verify agent "${agent}": agent lookup failed (${describeSdkError(
              agentsResponse.error
            )}).`
          );
        }

        if (!Array.isArray(agentsResponse?.data)) {
          logWarn("session_handoff: agent list unavailable, skipping agent validation", {
            agent,
            directory: targetDirectory,
            detail: "response carried no agent list",
          });
        } else {
          const entries = (agentsResponse.data as unknown[]).filter(
            (entry): entry is HandoffAgentEntry =>
              typeof entry === "object" &&
              entry !== null &&
              typeof (entry as { name?: unknown }).name === "string"
          );
          const validNames = entries
            .filter((entry) => entry.mode !== "subagent" && entry.hidden !== true)
            .map((entry) => entry.name);

          if (!validNames.includes(agent)) {
            const available = validNames.length > 0 ? validNames.join(", ") : "(none)";
            const reason = entries.some((entry) => entry.name === agent)
              ? `Agent "${agent}" cannot be used for a handoff: it is a subagent or hidden agent.`
              : `Unknown agent "${agent}".`;
            // Fixed suffix order: cross-project note, then the inherited hint.
            // The hint is omitted when no valid agent exists to pass.
            const crossProjectNote = crossProject
              ? ` (checked against the agents of ${targetDirectory})`
              : "";
            const inheritedHint =
              agentInherited && validNames.length > 0 ? '. Pass agent: "<name>" explicitly.' : "";
            throw new Error(
              `${reason} Available agents: ${available}${crossProjectNote}${inheritedHint}`
            );
          }
        }
      } else {
        logDebug("session_handoff: client has no app.agents, skipping agent validation", {
          agent,
        });
      }

      // (f) baseBranch resolution — unchanged. An explicit branch must
      // already exist (validated, never created/switched); omitted means
      // "whatever the project's main worktree currently has checked out".
      // Both git helpers are read-only and never throw — see runtime/git.ts.
      let resolvedBaseBranch: string | null;
      if (args.baseBranch !== undefined) {
        if (!isGitRepo(targetDirectory)) {
          throw new Error(
            `Cannot validate baseBranch "${args.baseBranch}": ${targetDirectory} is not a git ` +
              "repository, or git is not installed"
          );
        }
        if (!branchExists(targetDirectory, args.baseBranch)) {
          throw new Error(`Branch "${args.baseBranch}" does not exist in ${targetDirectory}`);
        }
        resolvedBaseBranch = args.baseBranch;
      } else {
        resolvedBaseBranch = getMainWorktreeBranch(targetDirectory);
        if (resolvedBaseBranch === null) {
          logDebug(
            "session_handoff: base branch unresolved (not a git repo, git unavailable, or " +
              "detached HEAD); sent prompt will not include one",
            { directory: targetDirectory }
          );
        }
      }

      // The caller's prompt text stays byte-verbatim; only these two
      // suffixes are added, in this order: the optional base-branch line,
      // then the hop marker (d) reads back on the next handoff in this
      // chain, always last so it's easy to find.
      const sentPrompt =
        args.prompt +
        (resolvedBaseBranch !== null ? `\n\nBase branch: ${resolvedBaseBranch}` : "") +
        `\n\n[session-manager:hop=${newHop}/${maxHops}]`;

      // (g) A brand-new, empty session scoped to the target project's
      // directory. No `parentID` is sent: OpenCode nests a session under a
      // parent when one is given, but never copies its messages, so "no fork
      // of context" here simply means never using `session.fork` (copies
      // history) — only `session.create`, followed by an explicit prompt.
      const result = await sessionClient.session.create({
        body: { title: args.title },
        query: { directory: targetDirectory },
      });

      if (result?.error !== undefined && result.error !== null) {
        throw new Error(`Session creation rejected by OpenCode: ${describeSdkError(result.error)}`);
      }

      if (!result?.data?.id) {
        throw new Error("OpenCode did not return a new session id");
      }

      const sessionId = result.data.id;

      // (h) Send the prompt in the new session, on the resolved model and agent.
      // `session.promptAsync()` (POST /session/{id}/prompt_async) is
      // documented as returning immediately ("start if needed and return
      // immediately", sdk.gen.d.ts:180-182) and its 204 response carries no
      // body (types.gen.d.ts:2366-2371) — unlike `session.prompt()` (POST
      // /session/{id}/message), whose 200 response IS the finished
      // `AssistantMessage` and would block this tool call for as long as the
      // new session's turn takes. `promptAsync`'s body accepts the same
      // `model: { providerID, modelID }` field as `prompt`
      // (types.gen.d.ts:2332-2335), so it is a drop-in swap here. The same
      // body also takes `agent?: string` (types.gen.d.ts:2336), which we always
      // send: the new session runs as the resolved agent (the caller's by
      // default), not OpenCode's default agent.
      //
      // `query.directory` MUST repeat the one `session.create` used
      // (`SessionPromptAsyncData.query.directory`, types.gen.d.ts:2349-2352):
      // it is the same instance selector, so on a cross-project handoff a
      // missing directory would address the prompt at the CURRENT project
      // instead of the one that owns the brand-new session.
      let promptResult;
      try {
        promptResult = await sessionClient.session.promptAsync({
          path: { id: sessionId },
          body: {
            model: { providerID: model.providerID, modelID: model.modelID },
            agent,
            parts: [{ type: "text", text: sentPrompt }],
          },
          query: { directory: targetDirectory },
        });
      } catch (error) {
        throw new Error(
          `Session ${sessionId} was created, but sending the prompt failed: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }

      if (promptResult?.error !== undefined && promptResult.error !== null) {
        throw new Error(
          `Session ${sessionId} was created, but the prompt was rejected by OpenCode: ${describeSdkError(
            promptResult.error
          )}`
        );
      }

      return JSON.stringify(
        {
          instruction: "STOP NOW",
          message: `New session ${sessionId} created on model ${modelString}; the prompt has been sent and work continues in that session.`,
          sessionId,
          sentPrompt,
          title: args.title,
          model: modelString,
          agent,
          baseBranch: resolvedBaseBranch,
          hop: newHop,
          maxHops,
          ...(scope.projectId !== null ? { projectId: scope.projectId } : {}),
          // Nothing to fail closed on here (handoff reads no existing session,
          // and without an explicit projectId it creates in the CURRENT
          // directory), but the caller still learns the project is unknown.
          ...(scope.unscoped === true ? { unscoped: true } : {}),
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      );
    }
  },
});

/**
 * Tool 4: Archive session
 */
const session_archive = tool({
  description: "Move a session to archive (non-destructive grouping)",
  args: {
    sessionId: tool.schema.string().describe("Session ID to archive"),
    reason: tool.schema
      .string()
      .optional()
      .describe("Reason for archiving"),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
  },

  async execute(args, context) {
    try {
      const session = getSession(args.sessionId);
      if (!session) {
        throw new Error(`Session not found: ${args.sessionId}`);
      }

      const scope = resolveProjectScope("session_archive", context.directory, args.projectId);
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      const mismatch = checkSessionInScope("session_archive", context.directory, session, scope);
      if (mismatch) {
        throw new Error(mismatch);
      }

      const result = archiveSession(context.directory, args.sessionId, args.reason);

      return JSON.stringify(
        {
          success: true,
          sessionId: result.sessionId,
          archivedAt: result.archivedAt,
          message: "Session archived successfully",
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      );
    }
  },
});

/**
 * Tool 5: Unarchive session
 */
const session_unarchive = tool({
  description: "Restore an archived session",
  args: {
    sessionId: tool.schema.string().describe("Session ID to restore"),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
  },

  async execute(args, context) {
    try {
      const session = getSession(args.sessionId);
      if (!session) {
        throw new Error(`Session not found: ${args.sessionId}`);
      }

      const scope = resolveProjectScope("session_unarchive", context.directory, args.projectId);
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      const mismatch = checkSessionInScope("session_unarchive", context.directory, session, scope);
      if (mismatch) {
        throw new Error(mismatch);
      }

      if (!isSessionArchived(context.directory, args.sessionId)) {
        throw new Error(`Session is not archived: ${args.sessionId}`);
      }

      const result = unarchiveSession(context.directory, args.sessionId);

      return JSON.stringify(
        {
          success: true,
          sessionId: result.sessionId,
          restoredAt: result.restoredAt,
          message: "Session restored successfully",
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      );
    }
  },
});

/**
 * How many `-1`, `-2`, … suffixes `session_export` tries before giving up on
 * finding a free filename (see the write loop below).
 */
const MAX_EXPORT_NAME_ATTEMPTS = 100;

/**
 * Sanitize a sessionId for use in a filesystem path: keep only alphanumeric,
 * dot, underscore, and hyphen; replace anything else with underscore.
 *
 * This is the path-traversal guard: `/`, `\` and `:` all become `_`, so the
 * result can never contain a path separator and `join(exportDir, name)` can
 * never escape `exportDir`.
 */
function sanitizeSessionIdForFilename(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Generate a filesystem-safe UTC timestamp in compact format: YYYYMMDDTHHmmssZ.
 */
function generateTimestamp(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  const hours = String(now.getUTCHours()).padStart(2, "0");
  const minutes = String(now.getUTCMinutes()).padStart(2, "0");
  const seconds = String(now.getUTCSeconds()).padStart(2, "0");
  return `${year}${month}${day}T${hours}${minutes}${seconds}Z`;
}

/**
 * Tool 6: Export session
 */
const session_export = tool({
  description:
    "Export a session as Markdown or JSON and WRITE it to a file under <project>/.opencode/exports/<sessionId>-<timestamp>.<ext> (also returns the content). Not read-only: it creates a file in the project.",
  args: {
    sessionId: tool.schema.string().describe("Session ID to export"),
    format: tool.schema
      .enum(["markdown", "json"])
      .optional()
      .default("markdown")
      .describe("Export format (default: markdown)"),
    includeMetadata: tool.schema
      .boolean()
      .optional()
      .default(true)
      .describe("Include session metadata (default: true)"),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
  },

  async execute(args, context) {
    try {
      // `args.format`'s declared default ("markdown") is never applied by the
      // host — resolve it explicitly (Defect B) so the response's `format`
      // field never echoes back `undefined`.
      const format = args.format ?? "markdown";

      const session = getSession(args.sessionId);
      if (!session) {
        throw new Error(`Session not found: ${args.sessionId}`);
      }

      const scope = resolveProjectScope("session_export", context.directory, args.projectId);
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      const mismatch = checkSessionInScope("session_export", context.directory, session, scope);
      if (mismatch) {
        throw new Error(mismatch);
      }

      const exportData =
        format === "json"
          ? exportAsJSON(args.sessionId, { includeMetadata: args.includeMetadata })
          : exportAsMarkdown(args.sessionId, { includeMetadata: args.includeMetadata });

      // Determine target directory: use the resolved project's directory if
      // projectId was explicitly passed and differs from current, otherwise use
      // the CALL's directory.
      let targetProjectDirectory = context.directory;
      if (args.projectId !== undefined && scope.projectId !== null) {
        const target = listProjects().projects.find((project) => project.id === scope.projectId);
        if (target) {
          targetProjectDirectory = target.path;
        }
      }

      if (!targetProjectDirectory) {
        throw new Error("Project directory unavailable for export");
      }

      const settings = loadSettings(targetProjectDirectory);
      const exportDir = resolveExportDirectory(settings, targetProjectDirectory);

      // Create export directory recursively if missing.
      try {
        mkdirSync(exportDir, { recursive: true });
      } catch (error) {
        throw new Error(
          `Failed to create export directory ${exportDir}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }

      // Generate filename: <sanitized-sessionId>-<timestamp>.<ext>
      const ext = format === "json" ? "json" : "md";
      const sanitized = sanitizeSessionIdForFilename(args.sessionId);
      const timestamp = generateTimestamp();
      const base = `${sanitized}-${timestamp}`;

      // Write file synchronously, UTF-8. The timestamp only has second
      // resolution, so two exports of the same session inside one second would
      // otherwise land on the same name: write with "wx" (fail when the file
      // already exists) and fall back to `<base>-1`, `<base>-2`, … so an export
      // never clobbers an earlier one.
      let filepath = join(exportDir, `${base}.${ext}`);
      for (let attempt = 1; ; attempt += 1) {
        try {
          writeFileSync(filepath, exportData.content, { encoding: "utf8", flag: "wx" });
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EEXIST" && attempt <= MAX_EXPORT_NAME_ATTEMPTS) {
            filepath = join(exportDir, `${base}-${attempt}.${ext}`);
            continue;
          }
          throw new Error(
            `Failed to write export to ${filepath}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }

      return JSON.stringify(
        {
          success: true,
          sessionId: args.sessionId,
          format,
          path: filepath,
          content: exportData.content,
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      );
    }
  },
});

/**
 * Tool 7: Analyze session
 */
const session_analyze = tool({
  description: "Analyze session metrics (tokens, cost, tool usage)",
  args: {
    sessionId: tool.schema.string().describe("Session ID to analyze"),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
  },

  async execute(args, context) {
    try {
      const session = getSession(args.sessionId);
      if (!session) {
        throw new Error(`Session not found: ${args.sessionId}`);
      }

      const scope = resolveProjectScope("session_analyze", context.directory, args.projectId);
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      const mismatch = checkSessionInScope("session_analyze", context.directory, session, scope);
      if (mismatch) {
        throw new Error(mismatch);
      }

      const metrics = analyzeSession(args.sessionId);

      return JSON.stringify(
        {
          success: true,
          sessionId: metrics.sessionId,
          totalMessages: metrics.totalMessages,
          tokens: {
            total: metrics.totalTokens,
            input: metrics.inputTokens,
            output: metrics.outputTokens,
            reasoning: metrics.reasoningTokens,
            cacheRead: metrics.cacheReadTokens,
            cacheWrite: metrics.cacheWriteTokens,
          },
          cost: `$${metrics.cost.toFixed(4)}`,
          toolCalls: metrics.toolCalls,
          toolsUsed: metrics.toolsUsed,
          parts: metrics.partCounts,
          durationMs: metrics.duration,
          formattedReport: formatMetrics(metrics),
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      );
    }
  },
});

/**
 * Tool 8: Read transcript (for agents)
 */
const session_read_transcript = tool({
  description: "Read full transcript of a session (for agents to review history)",
  args: {
    sessionId: tool.schema.string().describe("Session ID to read"),
    offset: tool.schema
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "0-based index of the first message to return. When omitted, limit means the last N messages (backward-compatible). When provided, limit means the next N messages starting at offset."
      ),
    limit: tool.schema
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "When offset is omitted: return the last N messages (default: all). When offset is provided: return the next N messages starting at offset (default: all remaining)."
      ),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
  },

  async execute(args, context) {
    try {
      const session = getSession(args.sessionId);
      if (!session) {
        throw new Error(`Session not found: ${args.sessionId}`);
      }

      const scope = resolveProjectScope(
        "session_read_transcript",
        context.directory,
        args.projectId
      );
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      const mismatch = checkSessionInScope(
        "session_read_transcript",
        context.directory,
        session,
        scope
      );
      if (mismatch) {
        throw new Error(mismatch);
      }

      let allMessages = getSessionMessages(args.sessionId);
      const totalMessages = allMessages.length;

      let messages = allMessages;

      // Pagination logic:
      // - offset omitted: limit means "last N messages" (backward-compatible)
      // - offset provided: limit means "next N messages starting at offset"
      if (args.offset !== undefined) {
        // offset provided: slice from offset to offset+limit
        const end = args.limit ? args.offset + args.limit : undefined;
        messages = allMessages.slice(args.offset, end);
      } else if (args.limit && args.limit > 0) {
        // offset omitted, limit provided: last N messages
        messages = allMessages.slice(-args.limit);
      }

      const transcript = messages
        .map((m) => `[${m.role.toUpperCase()}]\n${m.content}`)
        .join("\n\n---\n\n");

      return JSON.stringify(
        {
          success: true,
          sessionId: args.sessionId,
          totalMessages,
          offset: args.offset ?? 0,
          messageCount: messages.length,
          transcript,
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      );
    }
  },
});

/**
 * Minimal structural view of the SDK client — only what `session_delete` and
 * `session_handoff` use. Declared locally so this module never imports SDK
 * types (same idiom as `LogClient` in ../runtime/logger.ts).
 *
 * Verified against `@opencode-ai/sdk` 1.18.31's generated types
 * (`dist/gen/sdk.gen.d.ts` class `Session`, `dist/gen/types.gen.d.ts`
 * `SessionCreateData`/`SessionCreateResponses`/`Session`/`SessionMessagesData`/
 * `SessionMessagesResponses`/`SessionPromptAsyncData`/`SessionPromptAsyncResponses`):
 *   create<ThrowOnError extends boolean = false>(options?: Options<SessionCreateData, ThrowOnError>):
 *     RequestResult<SessionCreateResponses, SessionCreateErrors, ThrowOnError, "fields">
 *   type SessionCreateData = { body?: { parentID?: string; title?: string }; query?: { directory?: string } }
 *   type SessionCreateResponses = { 200: Session }  // Session has at least `id: string`
 *   messages<ThrowOnError extends boolean = false>(options: Options<SessionMessagesData, ThrowOnError>):
 *     RequestResult<SessionMessagesResponses, SessionMessagesErrors, ThrowOnError, "fields">
 *   type SessionMessagesData = { path: { id: string }; query?: { directory?: string; limit?: number } }
 *   type SessionMessagesResponses = { 200: Array<{ info: Message; parts: Array<Part> }> }  // types.gen.d.ts:2234-2242
 *   // `Message = UserMessage | AssistantMessage`; only `AssistantMessage` carries
 *   // `role: "assistant"`, `providerID: string`, `modelID: string` (types.gen.d.ts:98-110).
 *   // `Part` is a union (types.gen.d.ts:345-...); only `TextPart` matters here:
 *   // `type TextPart = { id, sessionID, messageID, type: "text", text: string, ... }`
 *   // (types.gen.d.ts:142-157) — the hop-marker scan reads `parts[].type === "text"` /
 *   // `parts[].text`, ignoring every other part type (reasoning, file, tool, ...).
 *   promptAsync<ThrowOnError extends boolean = false>(options: Options<SessionPromptAsyncData, ThrowOnError>):
 *     RequestResult<SessionPromptAsyncResponses, SessionPromptAsyncErrors, ThrowOnError, "fields">
 *   type SessionPromptAsyncData = { path: { id: string }; body?: { model?: { providerID: string; modelID: string };
 *     agent?: string; parts: Array<TextPartInput | ...> }; query?: { directory?: string } }
 *     // url: "/session/{id}/prompt_async" (types.gen.d.ts:2329-2353)
 *   type SessionPromptAsyncResponses = { 204: void }  // "Prompt accepted" — no data payload (types.gen.d.ts:2366-2371)
 *   // Chosen over the sibling `prompt` (POST /session/{id}/message): sdk.gen.d.ts's own doc comment for
 *   // `promptAsync` says "start if needed and return immediately" (sdk.gen.d.ts:180-182); `prompt`'s doc
 *   // comment omits that qualifier (sdk.gen.d.ts:172-174) and its 200 response is the FINISHED
 *   // `AssistantMessage` (types.gen.d.ts:2281-2289), i.e. it blocks until the turn completes — unsuitable here.
 *
 * The real call is a hey-api `RequestResult` with `responseStyle: "fields"` and
 * `throwOnError: false`, i.e. it resolves to `{ data, error, request, response }`
 * where exactly one of `data` / `error` is set. Only `data` and `error` matter.
 */
interface SessionClient {
  session: {
    delete: (options: { path: { id: string } }) => Promise<{
      data?: boolean;
      error?: unknown;
    }>;
    create: (options: {
      body?: { parentID?: string; title?: string };
      query?: { directory?: string };
    }) => Promise<{
      data?: { id: string; projectID: string; directory: string; title: string };
      error?: unknown;
    }>;
    messages: (options: { path: { id: string } }) => Promise<{
      data?: Array<{
        info: { role?: string; providerID?: string; modelID?: string };
        parts?: Array<{ type?: string; text?: string }>;
      }>;
      error?: unknown;
    }>;
    promptAsync: (options: {
      path: { id: string };
      body: {
        model?: { providerID: string; modelID: string };
        agent?: string;
        parts: Array<{ type: "text"; text: string }>;
      };
      query?: { directory?: string };
    }) => Promise<{
      data?: void;
      error?: unknown;
    }>;
  };
  // `client.app.agents()` (GET /agent): lists the agents configured for the
  // instance selected by `query.directory`. Optional: only used by
  // `session_handoff` to validate `agent`, and skipped when absent.
  app?: {
    agents: (options?: { query?: { directory?: string } }) => Promise<{
      data?: HandoffAgentEntry[];
      error?: unknown;
    }>;
  };
}

/**
 * One `client.app.agents` entry, reduced to what `session_handoff` reads.
 * A valid handoff target has `mode !== "subagent"` and `hidden !== true`;
 * missing fields count as valid ("primary"/"all" are valid too).
 */
interface HandoffAgentEntry {
  name: string;
  mode?: string;
  hidden?: boolean;
}

/** Set once, inside the plugin factory — the only place the SDK client exists. */
let sessionClient: SessionClient | null = null;

/** Attach the SDK client once plugin input is available. */
function setSessionClient(client: SessionClient | null): void {
  sessionClient = client;
}

/**
 * Validate a `session_handoff` `model` argument: a single string, split on
 * the FIRST "/", with both halves non-empty. Returns `null` when the shape is
 * invalid (empty provider, empty model, or no "/" at all).
 */
function parseProviderModel(value: string): { providerID: string; modelID: string } | null {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) {
    return null;
  }
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
}

/** A single message from `SessionClient.session.messages`'s response array. */
type SessionHistoryMessage = {
  info: { role?: string; providerID?: string; modelID?: string };
  parts?: Array<{ type?: string; text?: string }>;
};

/**
 * Extract the CALLING session's current model out of its already-fetched
 * message history by scanning backwards for the newest assistant message's
 * `providerID`/`modelID` (mirrors `opencode-git-worktree`'s
 * `resolveCallerAgentAndModel`; the agent half comes from `ToolContext.agent`
 * instead — see docs/adr/0005_handoff_agent_inheritance.md). Returns `null`
 * when no assistant message is found, or the newest one is missing those fields, so
 * `session_handoff` can hard-error instead of silently defaulting.
 */
function extractModelFromMessages(
  messages: SessionHistoryMessage[]
): { providerID: string; modelID: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info;
    if (info?.role !== "assistant") continue;
    if (info.providerID && info.modelID) {
      return { providerID: info.providerID, modelID: info.modelID };
    }
    return null;
  }
  return null;
}

/** Matches the hop marker `session_handoff` appends to every sent prompt. */
const HOP_MARKER_PATTERN = /\[session-manager:hop=(\d+)\/(\d+)\]/g;

/**
 * Scan every text part of every message in an already-fetched history for
 * the `[session-manager:hop=<N>/<MAX>]` marker, returning the MAXIMUM `<N>`
 * found (0 when no marker is present). `<MAX>` is not read here — the caller
 * always enforces its own, current `maxHops` setting instead of whatever was
 * baked into an old marker.
 */
function scanHighestHop(messages: SessionHistoryMessage[]): number {
  let highest = 0;
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.type !== "text" || typeof part.text !== "string") continue;
      for (const match of part.text.matchAll(HOP_MARKER_PATTERN)) {
        const value = Number(match[1]);
        if (value > highest) {
          highest = value;
        }
      }
    }
  }
  return highest;
}

export type ProjectScopeResult =
  | { ok: true; projectId: string | null; unscoped?: true; crossProject?: true }
  | { ok: false; error: string };

/**
 * Resolve which project a tool call is scoped to.
 *
 * - No `requestedProjectId`: scope to the current project (this CALL's own
 *   `ToolContext.directory`, never a plugin-init-time global — see Defect A).
 *   If the current project can't be resolved (not indexed by OpenCode yet,
 *   unusual directory, DB error, ...), return the
 *   unscoped fallback (`projectId: null`, `unscoped: true`) instead of failing
 *   the tool, and log a warning. `unscoped: true` is the marker every caller
 *   must react to: the aggregate tools (`session_list`, `session_search`) and
 *   `session_handoff` stamp it on their response, and `checkSessionInScope`
 *   FAILS CLOSED on it — the fallback is not a permission (see ADR-0004).
 * - `requestedProjectId` equal to the current project: always allowed.
 * - `requestedProjectId` different from the current project: allowed only
 *   when `isCrossProjectAllowed(toolName, ...)` — i.e. the tool's
 *   `crossProject.tools.<toolName>` flag is on in session-manager.jsonc AND
 *   `crossProject.enabled` is on. Such a grant is marked `crossProject: true`,
 *   so callers can tell it from the current project by id, not by path.
 * - Unknown/nonexistent `requestedProjectId`: a clear "unknown project" error.
 *
 * Exported so the scoping rules can be unit-tested directly (tests/tools/
 * project-scope.test.ts); the tools below are its only production callers.
 *
 * `directory` is the CALLING tool invocation's own directory — `ToolContext.directory`
 * from `@opencode-ai/plugin`, never a plugin-init-time global (see Defect A /
 * the module header). Every project decision this function makes (current
 * project id, cross-project settings) is scoped to that one call.
 */
export function resolveProjectScope(
  toolName: string,
  directory: string,
  requestedProjectId?: string
): ProjectScopeResult {
  let currentProjectId: string | null = null;
  try {
    currentProjectId = getProjectIdForDirectory(directory);
  } catch (error) {
    logWarn("failed to resolve current project id; falling back to unscoped behaviour", {
      tool: toolName,
      directory,
      detail: error instanceof Error ? error.message : String(error),
    });
    currentProjectId = null;
  }

  if (requestedProjectId === undefined) {
    if (currentProjectId === null) {
      logWarn("current project id unresolved; falling back to unscoped behaviour", {
        tool: toolName,
        directory,
      });
      return { ok: true, projectId: null, unscoped: true };
    }
    return { ok: true, projectId: currentProjectId };
  }

  if (requestedProjectId === currentProjectId) {
    return { ok: true, projectId: requestedProjectId };
  }

  const settings = loadSettings(directory);
  if (!isCrossProjectAllowed(toolName, settings)) {
    return { ok: false, error: crossProjectDeniedMessage(toolName) };
  }

  try {
    const known = listProjects().projects;
    if (!known.some((project) => project.id === requestedProjectId)) {
      return { ok: false, error: `Unknown project id: ${requestedProjectId}` };
    }
  } catch (error) {
    return {
      ok: false,
      error: `Failed to verify project id ${requestedProjectId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }

  return { ok: true, projectId: requestedProjectId, crossProject: true };
}

/**
 * Clear, actionable message for a `sessionId`-scoped tool whose target
 * session belongs to a different project than the resolved scope.
 */
function sessionProjectMismatchMessage(
  toolName: string,
  sessionId: string,
  sessionProjectId: string,
  scopeProjectId: string
): string {
  return (
    `Session ${sessionId} belongs to project ${sessionProjectId}, not the resolved scope ` +
    `${scopeProjectId}. Pass projectId: "${sessionProjectId}" to target it explicitly ` +
    `(requires crossProject.enabled and crossProject.tools.${toolName} in ` +
    `.opencode/session-manager.jsonc when it differs from the current project).`
  );
}

/**
 * Clear, actionable message for a `sessionId`-scoped tool called while the
 * current project could not be resolved (the unscoped fallback). Deliberately
 * different from `sessionProjectMismatchMessage`: the cause is the unresolvable
 * directory, not a missing switch, so the message leads with that and offers
 * both ways forward.
 */
function unresolvedProjectRefusalMessage(
  toolName: string,
  sessionId: string,
  sessionProjectId: string,
  directory: string | null
): string {
  return (
    `Refusing ${toolName} on session ${sessionId}: the current project could not be resolved ` +
    `from ${directory ?? "(unknown directory)"}, so this session's owning project ` +
    `${sessionProjectId} cannot be confirmed as the current one. Run the tool from a directory ` +
    `OpenCode has indexed as a project, or target the session explicitly with ` +
    `projectId: "${sessionProjectId}" — that is a cross-project call and needs ` +
    `crossProject.enabled plus crossProject.tools.${toolName} in ` +
    `.opencode/session-manager.jsonc.`
  );
}

/**
 * Fail-closed guard for `sessionId`-scoped tools: refuses when the loaded
 * session cannot be proven to belong to the resolved scope.
 *
 * Three cases:
 * - Scope resolved, session's project differs -> refuse (mismatch message).
 * - Scope UNRESOLVED (`projectId: null`, the unscoped fallback) and the session
 *   names an owning project -> refuse. The fallback is inducible (un-indexed
 *   worktree, symlinked or UNC path, stale `project` row), so treating it as
 *   permission would let any project's session through with neither switch set.
 * - Session with no `project_id` at all -> never blocks, under any scope: it is
 *   not attributable to a project, so it cannot be "another project's" data.
 *
 * Exported for the same reason as `resolveProjectScope` (unit tests).
 *
 * `directory` is the CALLING tool invocation's own directory (see
 * `resolveProjectScope`'s doc comment) — only used to name it in the refusal
 * message when `scope.projectId` is the unscoped fallback.
 */
export function checkSessionInScope(
  toolName: string,
  directory: string,
  session: Session,
  scope: { projectId: string | null }
): string | null {
  if (session.projectId === undefined) {
    return null;
  }
  if (scope.projectId === null) {
    return unresolvedProjectRefusalMessage(toolName, session.id, session.projectId, directory);
  }
  if (session.projectId === scope.projectId) {
    return null;
  }
  return sessionProjectMismatchMessage(toolName, session.id, session.projectId, scope.projectId);
}

/** Best-effort human message out of a 400 `BadRequestError` / 404 `NotFoundError`. */
function describeSdkError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === "object") {
    const data = (error as { data?: unknown }).data;
    if (data && typeof data === "object") {
      const message = (data as { message?: unknown }).message;
      if (typeof message === "string" && message.length > 0) {
        return message;
      }
    }
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

/**
 * Tool 9: Delete session, permanently, through the SDK.
 *
 * opencode.db stays read-only (ADR 0002, D2): the deletion is performed by
 * OpenCode itself via `client.session.delete`, never by a DELETE statement here.
 */
const session_delete = tool({
  description: "Delete a session permanently",
  args: {
    sessionId: tool.schema.string().describe("Session ID to delete"),
    force: tool.schema
      .boolean()
      .optional()
      .default(false)
      .describe("Must be true to confirm permanent, irreversible deletion"),
    projectId: tool.schema
      .string()
      .optional()
      .describe("Project ID to scope to (defaults to the current project)"),
  },

  async execute(args, context) {
    try {
      const session = getSession(args.sessionId);
      if (!session) {
        throw new Error(`Session not found: ${args.sessionId}`);
      }

      const scope = resolveProjectScope("session_delete", context.directory, args.projectId);
      if (!scope.ok) {
        throw new Error(scope.error);
      }

      const mismatch = checkSessionInScope("session_delete", context.directory, session, scope);
      if (mismatch) {
        throw new Error(mismatch);
      }

      // Deletion is permanent and irreversible: never act on an unconfirmed call.
      if (args.force !== true) {
        throw new Error(
          `Refusing to delete ${args.sessionId}: pass force:true to confirm permanent deletion`
        );
      }

      if (!sessionClient) {
        throw new Error("SDK client unavailable: the plugin was not initialised");
      }

      const result = await sessionClient.session.delete({ path: { id: args.sessionId } });

      if (result?.error !== undefined && result.error !== null) {
        throw new Error(
          `Delete rejected by OpenCode: ${describeSdkError(result.error)}`
        );
      }

      if (result?.data !== true) {
        throw new Error(`OpenCode did not delete session ${args.sessionId}`);
      }

      // Audit trail: the only destructive operation in the plugin.
      logWarn("session deleted (permanent)", { sessionId: args.sessionId });

      return JSON.stringify(
        {
          success: true,
          message: `Session ${args.sessionId} deleted`,
          sessionId: args.sessionId,
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
          sessionId: args.sessionId,
        },
        null,
        2
      );
    }
  },
});

/**
 * Tool 10: Get the current session's own ID.
 *
 * The ID comes straight from the SDK's `ToolContext` (the second argument
 * every tool's `execute` receives), never from an env var or a separate SDK
 * call — see `@opencode-ai/plugin`'s `tool.d.ts`: `ToolContext.sessionID`.
 */
const session_get_current_id = tool({
  description: "Get the session ID of the session currently running this tool",
  args: {},

  async execute(_args, context) {
    try {
      return JSON.stringify({ sessionId: context.sessionID }, null, 2);
    } catch (error) {
      return JSON.stringify(
        {
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      );
    }
  },
});

/**
 * Tool 11: List OpenCode projects (id, path, last activity).
 *
 * Cross-project by nature — it necessarily returns data about every project,
 * not just the current one — so unlike every other tool here it has no
 * "current project" default: it is fully gated on its own cross-project flag,
 * which defaults to `true` (see `DEFAULT_TOOL_FLAGS` in runtime/settings.ts)
 * while every other tool's flag defaults to `false`.
 */
const session_list_projects = tool({
  description: "List OpenCode projects (id, path, last activity)",
  args: {
    limit: tool.schema
      .number()
      .int()
      .positive()
      .optional()
      .default(50)
      .describe("Maximum number of projects to return (default 50)"),
    offset: tool.schema
      .number()
      .int()
      .nonnegative()
      .optional()
      .default(0)
      .describe("Number of projects to skip (for pagination)"),
    pathContains: tool.schema
      .string()
      .optional()
      .describe("Case-insensitive substring match against the project path"),
  },

  async execute(args, context) {
    try {
      // Zod `.default()` is not applied by the host — resolve explicitly
      // (see Defect B).
      const limit = args.limit ?? 50;
      const offset = args.offset ?? 0;

      const settings = loadSettings(context.directory);
      if (!isCrossProjectAllowed("session_list_projects", settings)) {
        throw new Error(crossProjectDeniedMessage("session_list_projects"));
      }

      const { projects, total } = listProjects({
        limit,
        offset,
        pathContains: args.pathContains,
      });
      const currentProjectId = getProjectIdForDirectory(context.directory);

      return JSON.stringify(
        {
          success: true,
          projects,
          total,
          truncated: offset + limit < total,
          currentProjectId,
        },
        null,
        2
      );
    } catch (error) {
      return JSON.stringify(
        {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      );
    }
  },
});

// Export the plugin with all 11 tools
const plugin: Plugin = async ({ client, directory }) => {
  // Logs go to OpenCode's own server log via client.app.log. Only the client
  // is registered here: `directory` is the plugin HOST's launch directory
  // (see the comment below), not any given call's project, so the log
  // level/file are re-resolved from EACH call's own `ToolContext.directory`
  // by `withLogging` -> `configureLoggerForDirectory` instead (Defect D).
  setLogClient(client as unknown as LogClient);

  // Archive metadata is plugin-owned and lives beside the project, never in
  // opencode.db (D2). Like the logger above, the index path is resolved per
  // call from `ToolContext.directory` (`archiveSession` et al.), not here.

  // session_delete and session_handoff are the only tools that write, and they
  // write through OpenCode itself — never against opencode.db (D2).
  setSessionClient(client as unknown as SessionClient);

  // `directory` here is only the plugin HOST's launch directory (the
  // Desktop server's cwd, or the CLI's cwd at plugin load time) — it is NOT
  // "the current project" for any given tool call. Every tool below reads
  // its own call's directory off `ToolContext.directory` instead (Defect A);
  // this init hook keeps no mutable module-level copy of it.
  logInfo("plugin initialised", { directory });

  return {
    tool: {
      session_list: withLogging("session_list", session_list),
      session_search: withLogging("session_search", session_search),
      session_handoff: withLogging("session_handoff", session_handoff),
      session_archive: withLogging("session_archive", session_archive),
      session_unarchive: withLogging("session_unarchive", session_unarchive),
      session_export: withLogging("session_export", session_export),
      session_analyze: withLogging("session_analyze", session_analyze),
      session_read_transcript: withLogging(
        "session_read_transcript",
        session_read_transcript
      ),
      session_delete: withLogging("session_delete", session_delete),
      session_get_current_id: withLogging("session_get_current_id", session_get_current_id),
      session_list_projects: withLogging("session_list_projects", session_list_projects),
    },
  };
};

export default plugin;
