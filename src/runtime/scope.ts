/**
 * Project scoping for the `session_*` tools.
 *
 * Lives here, not in `src/plugin/index.ts`, on purpose: OpenCode's plugin
 * loader (1.18.x) calls EVERY named export of a plugin module as a plugin
 * factory, so the plugin entry must export `default` and nothing else. Do not
 * re-export these from the entry (tests/cli.test.ts guards the bundle's
 * export list).
 */

import { getProjectIdForDirectory, listProjects } from "./db";
import { logWarn } from "./logger";
import { crossProjectDeniedMessage, isCrossProjectAllowed, loadSettings } from "./settings";
import type { Session } from "./types";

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
 * project-scope.test.ts); the tools in src/plugin/index.ts are its only
 * production callers.
 *
 * `directory` is the CALLING tool invocation's own directory — `ToolContext.directory`
 * from `@opencode-ai/plugin`, never a plugin-init-time global (see Defect A /
 * the module header of src/plugin/index.ts). Every project decision this
 * function makes (current project id, cross-project settings) is scoped to
 * that one call.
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
