---
id: 0007_v2_session_manager_port
title: Port session-manager to a ctx-only OpenCode V2 plugin with 10 tools
status: Proposed
date: 2026-10-18
tags: [v2-migration, plugin-api, permissions, handoff]
---

# ADR - V2 session-manager port

The plugin becomes a V2-only, ctx-only plugin (`Plugin.define`, no SDK client,
no SQLite reader) with 10 tools; what the 2.0.32 plugin API lacks is reported
as a gap at runtime and fails closed.

## Context

- OpenCode V2 plugins get a `Plugin.Context` and no SDK client or server URL.
  V1 tools read OpenCode's LEGACY SQLite tables (`session`, `message`, `part`,
  `project`); V2 stores sessions in `session_v2` / `session_message`, so the
  V1 reader cannot be ported (plan Epic SM, report 22).
- Owner decisions: V2-only, no dual export (owner Q5); ctx-only, no
  `Service.discover()` fallback (OQ-L); N2 scope = 10 tools, archive and
  export `full` deferred (plan SM.1 "N2 SM scope"); `move_directory` dropped
  for native `session.move` (OQ-W); `session_notify` with a
  `session-manager.jsonc` setting (OQ-M); `session_delete` gated by
  `ctx.permission.assert`, `force` still required (OQ-Q).
- Installed API: `@opencode/plugin` 2.0.32, exact pin, dev + peer, same as
  the opencode-git-worktree port (its ADR 0010, A.2 outcome).

## Decision

- Entry `src/plugin/index.ts` default-exports
  `Plugin.define({id: "opencode-session-manager", setup})`. Tools register
  through `ctx.tool.transform` + `editor.add` with plain JSON Schema input and
  `options: {codemode: false}`. Results are `{content, metadata: {ok}}`;
  `content` keeps the V1 JSON-string shape with `success` and `error`.
- Project scope: the current project is the CALLING session's `projectID`
  (`ctx.session.get` on the tool context `sessionID`). Another project needs
  `crossProject.enabled` plus the tool flag (ADR 0004 model kept). An
  unreadable caller session refuses the call (fail closed).
- Tools and their V2 route:

| Tool | Route | Status |
| --- | --- | --- |
| `session_get_current_id` | tool context `sessionID` + `session.get` | implemented |
| `session_read_transcript` | `session.context` (window since the latest compaction), `filter`, `offset`/`limit` | implemented; `full` = gap |
| `session_export` | `session.context`, Markdown or JSON, file in `<project>/.opencode/exports/` | implemented; no `full` mode |
| `session_handoff` | `session.get`, `session.context` (legacy hop marker), `agent.list`, `session.create` (no `parentID`, hop in metadata), `session.prompt`; `permission.assert` for a cross-agent handoff only | implemented |
| `session_delete` | `force` + ancestor guard + child count via `session.list` + `permission.assert` + `session.remove` | implemented; fails closed without `session.list` (gap) |
| `session_analyze` | `Session.Info` cost, tokens, outcome, time + `session.context` counts | implemented |
| `session_list` | `session.list` (runtime feature check) | gap on 2.0.32 (reports it) |
| `session_search` | `session.list({search})`, title only | gap on 2.0.32 (reports it) |
| `session_notify` | `permission.assert` + `session.prompt` on an existing session | implemented |
| `session_rename` | `session.update({title})`; own session without prompt, other session with `permission.assert` | implemented |

- See also: ADR 0008 scopes an 11th tool, `session_permissions` (read-only
  permission history for the `session-retro` agent). The tool count goes
  from 10 to 11 with ADR 0008, which the owner accepted on 2026-10-29.

- Handoff: agent = explicit, else the tool context agent, validated with
  `ctx.agent.list` at the target (no subagent, no hidden agent, ADR 0005);
  model = explicit `provider/model`, else the caller's `Session.Info.model`
  (variant kept). Target directory = explicit absolute `directory`, else the
  main worktree of the caller's repository (Epic F2), else the caller's
  directory. Hop depth = max of `metadata["session-manager"].hop` and the
  legacy `[session-manager:hop=N/MAX]` marker; the marker is still appended.
  The marker is read only when the metadata hop is 0, and only from `user`
  entries (a marker quoted in tool output must not inflate the count).
  Without cross-project access an explicit `directory` must lie inside the
  caller's directory or its main worktree (checked before create). A new
  session that still resolves to another project is removed (backstop); a
  failed prompt removes the orphan session; a failed removal is named in the
  error. Same-agent handoff asks nothing (unattended); a handoff to another
  agent calls `permission.assert` (action `session_handoff`, resource = the
  target agent id).
- Mutations: `session_delete`, `session_notify` and renaming ANOTHER session
  call `ctx.permission.assert` (action = tool name, resource = session id,
  tool call as `source`). A rejection is rethrown untouched, so V2 ends the
  step. Renaming the calling session needs no prompt (the "(done)" rule of
  the global AGENTS.md runs unattended). The `session_notify` request carries
  `from` (caller id), `length` and a 500-character `preview` of the text, and
  the prompt text is prefixed `[from session <callerID>] `, is sent with `delivery: "queue"` and
  `metadata["session-manager"] = {from, via: "session_notify"}`.
- Logging: no `client.app.log` in V2. The primary sink writes JSON lines to
  `~/.local/share/opencode/log/session-manager.log`, or to the project
  `logFile` path when it is a string under that log directory or under
  `<project>/.opencode/` (anything else is ignored with a warning). The
  `prompt` and `text` arguments are never logged, only their length.
- Tests: `tests/v2/**` (real `setup()` against a fake plugin context)
  replaces the plan's "keep `tests/tools/*` for kept tools" (SM.2). Deviation:
  every `tests/tools/*` suite drove the V1 SQLite fixture DB and the V1 SDK
  client, so none could run against the V2 code unchanged.
- Dependencies: `@opencode-ai/plugin`, `@opencode-ai/sdk`, `better-sqlite3`
  and `@types/better-sqlite3` removed; `@opencode/plugin` 2.0.32 dev + peer.
  tsup keeps `@opencode/*` and `effect` external.
- Settings *(option shape and tier rules superseded by ADR 0009, see the
  amendment 2026-11-04 at the end of this record)*: `crossProject.tools` keys are now `session_list`,
  `session_search`, `session_handoff`, `session_export`, `session_analyze`,
  `session_read_transcript`, `session_delete`, `session_rename`,
  `session_notify`, all default `false`. The retired
  `session_list_projects`, `session_archive`, `session_unarchive` keys are
  warned about and ignored.

## Options Considered

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| ctx-only plugin, gaps reported at runtime | public, versioned API; no server authority in tools; works where the plugin loads | no enumeration, no full history on 2.0.32 | Chosen (OQ-G, OQ-L) |
| `Service.discover()` client fallback | list, export, full history today | full server authority, client/server drift | Rejected (OQ-L) |
| Read-only `bun:sqlite` on `session_v2` | content search, full history | internal schema churn, bypasses ctx scoping | Rejected (OD-8) |
| `session_delete` without a child count on 2.0.32 | tool usable today | recursive scope unknown when the user is asked | Rejected: fail closed |
| `permission.assert` on every handoff and own rename | uniform gate | blocks unattended handoff and the "(done)" rule | Rejected (only cross-agent handoff asks) |

## Research

Facts read from the installed typings (`node_modules/@opencode/plugin`
2.0.32 and its `@opencode/client` 2.0.32 dependency):

- `promise/plugin.d.ts`: `Context` has `location`, `agent`, `session`,
  `permission`, `tool`, `event`, `storage`, `worktree`, but no project
  domain.
- `promise/session.d.ts`: `SessionDomain = Pick<SessionApi, "create" | "get"
  | "remove" | "switchAgent" | "switchModel" | "prompt" | "generate" |
  "command" | "compact" | "synthetic" | "interrupt" | "update" | "move" |
  "wait" | "context">`: no `list`, no `export`, no message list.
- Client `SessionApi` has `list(SessionListInput) -> SessionsResponse`,
  `export` and `stats`, but they are not picked into the plugin domain.
- `promise/permission.d.ts`: `assert(AssertInput)`; a deny or a rejection
  rejects, "rethrow it rather than returning it as tool output".
  `AssertInput` = `sessionID`, `agent?`, `action`, `resources`, `save?`,
  `metadata?`, `source?` (no free-text message field).
- `@opencode/schema` `tool.d.ts`: `Options.codemode`, `Options.permission`;
  `Result` = `{output?, content?, metadata?}`.
- `SessionInfo`: `id`, `parentID?`, `projectID`, `agent?`, `model?`, `cost`,
  `tokens`, `outcome?`, `time {created, updated, archived?}`, `title?`,
  `metadata?`, `location {directory}`.
- Client `SessionPromptInput` accepts `text`, `files?`, `agents?`,
  `skills?`, `metadata?`, `delivery?: "steer" | "queue"`, `resume?`.
- Context-window premise (not in the typings): `ctx.session.context`
  returns the messages since the latest completed compaction. Source:
  opencode-assistant `PLAN_opencode_v2_migration.md` SM.1 and report 22,
  citing V2 `packages/core/src/session/history.ts:83-90` (v2.0.26 clone).

## Consequences

- Positive: no SQLite dependency, no native module, no V1 SDK; one code path
  for CLI, TUI and desktop.
- Positive: every mutation is gated or fails closed.
- Handoff to the SAME agent stays unprompted (unattended runs keep
  working); a cross-agent handoff asks the user first, because the target
  agent may carry wider permissions.
- Negative: without cross-project access, a handoff into a worktree that
  lives outside the project directory (for example a plugin-made worktree
  under the OpenCode data dir) is refused before create.
- Negative: on 2.0.32, `session_list`, `session_search` and `session_delete`
  only report the gap; transcripts and exports cover the context window only.
- Negative: date filters, regex/fuzzy and content search, sort by title,
  pagination by offset and the archived filter of V1 `session_list` /
  `session_search` are gone.
- Follow-up: archive tools (TODO(SM.archive)), `full` mode after Epic U.1,
  `session.list` adoption check, V2 live suite, deletion of the retired V1
  files (TODO(SM.cleanup)), docs in phase B.2.

## Notes

UNVERIFIED (needs a live V2 2.0.32 host; nightly N2 is offline):

1. The plugin loads in the V2 CLI service and in desktop; tools appear under
   their plain names with `codemode: false`.
2. V2 does not validate tool input against the JSON Schema or apply defaults
   (the code validates by hand either way).
3. `ctx.permission.assert` prompts for the actions `session_delete`,
   `session_notify`, `session_rename`, and how agent `permissions` rules on
   those action names apply.
4. A thrown error from `execute` (rethrown assert rejection) ends the step
   as documented.
5. `ctx.session.context` includes the compaction message when the window
   starts at a compaction (`compacted` flag relies on it).
6. `ctx.session.create` with `location` + `agent` + `model` + `metadata`
   creates a top-level session in that directory, and `projectID` is resolved
   from the directory (cross-project removal relies on it).
7. `ctx.session.prompt` on another project's session runs in that session's
   own location.
8. `ctx.session.update({title})` keeps the existing metadata.
9. `session.list` input `project` means the project id, and the method
   reaches the plugin context with the client signature (PR #56264).
10. `os.homedir()` log path inside the V2 service matches the user's home.
11. `ctx.session.prompt` without `resume` (and with the default delivery for
    handoff) starts the agent loop in the created session and returns
    without waiting for the turn; `delivery: "queue"` on `session_notify`
    waits for a running turn instead of steering it.
12. `ctx.session.remove` deletes the child sessions recursively (the delete
    prompt and the "no parentID" handoff rule rely on it).
13. `session.list({parentID})` is not scoped by default to the plugin's
    location or project; the `session_delete` child count relies on it.
    **Partly resolved (2026-10-20):** a live check on host 2.1.0 through the
    HTTP API `GET /api/session` showed that an unfiltered list crosses
    projects and that a `cursor` overrides the `project` filter. Verified via
    the HTTP API only, NOT via the plugin ctx: still UNVERIFIED for
    `ctx.session.list`. `session_list` / `session_search` now post-filter by
    project (ADR 0004 amendment 2026-10-20).
14. `ctx.permission.assert` prompts for the cross-project `session_export` and
    `session_handoff` assertions (ADR 0004 amendment 2026-10-20).

## Amendment 2026-11-04 — option shape and tier rules

[ADR 0009](0009_project_receive_grants.md) (Proposed) supersedes the flat
settings shape this record assumed (`session-manager.jsonc` style keys, grants
from the global file only). The plugin options inside `plugins[]` now have two
sections: `permissions` (defaults, later tier wins, a project file may grant)
and `policies` (floors, stricter wins, never loosened), read from an admin
(managed), the global and two project files. `receive.blockList` is an absolute
deny. Flat keys are accepted for one release with a warning. The tool list, the
routes and the UNVERIFIED notes above are unchanged; ADR 0009 adds its own
UNVERIFIED notes (admin tier). Not rewritten: the history above stays as
written.
