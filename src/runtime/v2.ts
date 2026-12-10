/**
 * OpenCode V2 plugin API surface used by this plugin.
 *
 * Every type here is DERIVED from the installed `@opencode/plugin` 2.0.32
 * typings (`dist/promise/plugin.d.ts` `Context`, `dist/promise/session.d.ts`
 * `SessionDomain`), never hand-invented, except `SessionListFn` below, which
 * mirrors a method the 2.0.32 plugin context does NOT expose (see its doc).
 */

import type { Plugin } from "@opencode/plugin";

export type PluginContext = Plugin.Context;

/** `Session.Info` as returned by `ctx.session.get` (client `SessionInfo`). */
export type SessionInfo = Awaited<ReturnType<PluginContext["session"]["get"]>>;

/** One entry of `ctx.session.context` (client `SessionMessageInfo` union). */
export type SessionMessage = Awaited<ReturnType<PluginContext["session"]["context"]>>[number];

/** One `ctx.agent.list` entry (client `AgentInfo`). */
export type AgentInfo = Awaited<ReturnType<PluginContext["agent"]["list"]>>["data"][number];

/** The V2 tool `execute` context (`@opencode/plugin` `ToolContext`), only the fields read here. */
export interface ToolCallContext {
  readonly sessionID: string;
  readonly agent?: string;
  readonly messageID?: string;
  readonly id?: string;
}

/**
 * Input of `session.list`, copied field for field from the installed client
 * typings (`@opencode/client` 2.0.32 `dist/promise/generated/types.d.ts`
 * `SessionListInput`).
 */
export interface SessionListInput {
  readonly limit?: number;
  readonly order?: "asc" | "desc";
  readonly search?: string;
  readonly parentID?: string | null;
  /** `@opencode/client` 2.5.1 `SessionListInput.archived`: boolean (true = archived only, false = unarchived only, omitted = both). */
  readonly archived?: boolean;
  readonly directory?: string;
  readonly project?: string;
  readonly subpath?: string;
  readonly cursor?: string;
}

/** Output of `session.list` (client 2.0.32 `SessionsResponse`, cursor = `SessionsCursor` = string). */
export interface SessionListPage {
  data: SessionInfo[];
  cursor: { previous?: string | null; next?: string | null };
}

export type SessionListFn = (input?: SessionListInput) => Promise<SessionListPage>;

/**
 * TODO(SM.gap): `ctx.session.list` is NOT part of the 2.0.32 plugin
 * `SessionDomain` (`Pick<SessionApi, "create" | "get" | "remove" | ... |
 * "context">`, no "list"). Upstream PR #56264 (merged to `dev`, unreleased)
 * adds `"list"` to that Pick with the client `SessionApi.list` signature
 * mirrored above. This runtime feature check turns `session_list`,
 * `session_search` and the child count of `session_delete` on as soon as a
 * host provides it; until then those paths report the gap and fail closed.
 */
export function getSessionList(ctx: PluginContext): SessionListFn | null {
  const candidate = (ctx.session as unknown as { list?: unknown }).list;
  if (typeof candidate !== "function") {
    return null;
  }
  return (input) => (candidate as SessionListFn).call(ctx.session, input);
}

export const SESSION_LIST_GAP_MESSAGE =
  "ctx.session.list is not available in this OpenCode V2 version (@opencode/plugin 2.0.32 has no " +
  "session enumeration for plugins; upstream PR #56264 adds it). Use the TUI /sessions list or " +
  "`opencode session list` meanwhile.";

/** Plain-text message of any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) {
      return message;
    }
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}
