/**
 * Project scoping for the `session_*` tools (V2).
 *
 * V2 gives every session a `projectID` (`Session.Info.projectID`), so the
 * V1 path matching against OpenCode's `project` table is gone. The current
 * project is the CALLING session's `projectID`, read with `ctx.session.get`
 * on the tool context's `sessionID`. A target session is in scope when its
 * `projectID` equals the caller's; any other project needs
 * `crossProject.enabled` plus the tool's `crossProject.tools.<tool>` flag,
 * set in `permissions.crossProject` of the admin, global or project
 * `opencode.jsonc` plugin options and floored by `policies.crossProject`
 * (ADR-0004 model; grant sources and floors per ADR 0009).
 *
 * Fail closed: when the caller session cannot be read, nothing is in scope.
 */

import { crossProjectDeniedMessage, isCrossProjectAllowed, loadSettings } from "./settings";

export interface CallerScope {
  sessionID: string;
  projectID: string;
  directory: string;
}

/**
 * `null` when `targetProjectID` may be used by `toolName` from `caller`,
 * otherwise the refusal message. Settings are read from the CALLER's own
 * directory (the project the agent works in).
 */
export function checkProjectAccess(
  toolName: string,
  caller: CallerScope,
  targetProjectID: string,
  subject: string
): string | null {
  if (targetProjectID === caller.projectID) {
    return null;
  }
  const settings = loadSettings(caller.directory);
  if (isCrossProjectAllowed(toolName, settings)) {
    return null;
  }
  // `subject` is caller-supplied (a project id or a directory); the target
  // project id is not echoed back.
  return `${subject} is not in the current project ${caller.projectID}. ${crossProjectDeniedMessage(toolName)}`;
}

/**
 * The ONE refusal for a session id lookup, whether the session does not
 * exist, cannot be read, or belongs to a project the caller may not reach.
 * No existence oracle and no owning project id. The cross-project hint
 * depends only on the CALLER's settings, so it is identical in every case.
 */
export function sessionNotAccessibleMessage(toolName: string, caller: CallerScope, sessionID: string): string {
  const base = `Session ${sessionID} not found or not accessible.`;
  if (isCrossProjectAllowed(toolName, loadSettings(caller.directory))) {
    return base;
  }
  return `${base} ${crossProjectDeniedMessage(toolName)}`;
}
