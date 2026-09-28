---
id: 0004_cross_project_permission_model
title: Gate cross-project session access behind a default-deny settings file
status: Accepted
date: 2026-09-28
tags: [security, permissions, settings, cross-project]
---

# ADR - Cross-project permission model

Session tools are scoped to the current project by default, and reaching another
project's sessions requires two switches in a `session-manager.jsonc` settings
file — a master `crossProject.enabled` plus a per-tool
`crossProject.tools.<tool_name>` — both of which default to `false`.

## Context

Until Phase 3a every tool in this plugin was **globally unscoped**. `session_list`
and `session_search` queried the whole `session` table, and the
`sessionId`-scoped tools accepted any id they could find, regardless of which
project it belonged to. OpenCode's schema makes the boundary available:
`session.project_id` references a `project` row whose `worktree` column holds the
project's directory.

Three forces made the unscoped default untenable:

1. **An agent picks the ids, not a human.** The tools are agent-facing. A model
   that just read a session id out of a search result has no way of knowing it
   belongs to a different repository, and nothing in the old error surface told
   it.
2. **One of the tools is destructive.** `session_delete` performs a real,
   irreversible deletion through the SDK (ADR-0002, D2, keeps `opencode.db`
   read-only, but `client.session.delete` still removes the session). An
   unscoped destructive tool driven by a model is a foot-gun with no guard.
3. **Cross-project reach is still genuinely useful.** "What did I do in the other
   repo?" is a real question, and the ecosystem's answer (Archive-Session-Manager,
   opencode-history-search) is to see *everything*, always — see
   `../FEATURES.md`. Removing the capability is not an option; making it explicit
   is.

The sibling plugin `opencode-git-worktree` already had the shape for the
mechanism: a `worktree.jsonc` loader with a global file and a project file,
merged, project winning. Reusing it meant no new dependency — `jsonc-parser` and
`zod` were already runtime deps for the logger config and the tool schemas.

The project's own rule ("adding a dependency needs a new ADR") does not trigger
here. This record exists for the other reason: it introduces a **security
boundary with a default**, and defaults are the part nobody re-reads.

## Decision

Cross-project access is **default-deny**, decided by configuration, never by a
tool argument.

- **Settings file:** `session-manager.jsonc`, loaded by `src/runtime/settings.ts`
  from two optional locations — `~/.config/opencode/` (global) and
  `<project>/.opencode/` (project). Both are read and merged; the project file
  wins per scalar key, and `crossProject.tools` merges entry by entry so a
  project file enabling one tool does not reset the global entries for the others.
- **Two switches, both required.** `isCrossProjectAllowed(tool, settings)` returns
  `true` only when `crossProject.enabled === true` **and**
  `crossProject.tools[tool] === true`. Defaults: `enabled: false`, every per-tool
  flag `false` except `session_list_projects`, which ships `true` because it
  exposes nothing but project ids and paths — and which still needs `enabled`.
- **`projectId` selects, it never grants.** Nine tools take an optional
  `projectId`. Omitted or equal to the current project: always allowed. A
  different project: allowed only when both switches are on, otherwise the single
  canonical message from `crossProjectDeniedMessage()`, which names both switches
  and both file locations.
- **Fail-closed parsing.** A missing file is normal. An unreadable file, a JSONC
  syntax error, a non-object root, or a merged object that fails zod validation
  all collapse to the schema defaults with a warning. `jsonc-parser` is
  error-tolerant and would happily return a partial value for
  `{ "crossProject": { "enabled": true, ]]]`, so `readJsoncFile` collects
  `ParseError`s explicitly and discards the whole file when there are any. A
  broken config can never widen access.
- **Unknown keys warn, never guess.** Unknown top-level keys and unknown tool
  names inside `crossProject.tools` are ignored with a warning naming the
  offending key, so a typo cannot silently grant or revoke access.
- **Unresolvable current project degrades, not fails.** When the plugin's
  directory matches no `project.worktree`, `resolveProjectScope` logs a warning
  and falls back to the historical unscoped behaviour (`projectId: null`) rather
  than breaking every tool. An explicit *foreign* `projectId` is still gated in
  that state.

## Options Considered

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| Settings file, master switch + per-tool flags, default deny | Not reachable by the model; per-project; granular enough to allow `session_list` while keeping `session_delete` closed; reuses the sibling plugin's proven loader | Two switches to explain and to document in four files; a new config surface to keep in sync | **Chosen** |
| A `crossProject: true` tool argument | Zero config, self-documenting in the schema | The agent controls its own permission — the exact thing being guarded against | Rejected |
| An environment variable (`SESSION_MANAGER_CROSS_PROJECT=1`) | Trivial to implement, no parser | Per-process, not per-project; invisible in review; all-or-nothing, so `session_delete` rides along with `session_list` | Rejected |
| One global boolean, no per-tool flags | Simplest possible mental model | Enabling a cross-project *search* would also enable cross-project *deletion*; the destructive tool needs its own opt-in | Rejected |
| Keep everything unscoped (status quo) | No breaking change, no new code | Leaks other repositories' conversations into search results; leaves the destructive tool unguarded | Rejected |

## Research

- OpenCode schema, verified against v1.18.31: `session.project_id` and
  `project.worktree` exist and are populated; `REQUIRED_COLUMNS` in
  `src/runtime/config.ts` now asserts both, and `tests/runtime/db-schema.test.ts`
  checks them against the live database when one is present.
- `project` has no last-activity column, so `listProjects()` derives it as
  `MAX(session.time_updated)` per project — the ordering
  `session_list_projects` returns.
- Prior art for the loader: `opencode-git-worktree`'s `worktree.jsonc`
  (global + project, project wins). Same two-location pattern, same
  `jsonc-parser` + `zod` pairing, so the decision added **no** dependency.
- Path matching for "is this the current project" is normalized (absolute,
  trailing separator stripped, case-insensitive) because Windows reports
  separators and drive-letter case inconsistently; without it the current
  project silently resolves to `null` and every tool falls back to unscoped.

## Consequences

- **Breaking:** `session_list` and `session_search` return only the current
  project's sessions unless told otherwise. Callers that relied on the global view
  must enable both switches and pass `projectId`.
- **Breaking:** `session_archive`, `session_unarchive`, `session_export`,
  `session_analyze`, `session_read_transcript` and `session_delete` refuse a
  session belonging to another project, with a message naming that project and
  both switches.
- The destructive tool is now guarded twice over: `crossProject.tools.session_delete`
  for reach, and its own `force: true` for intent.
- **Accepted residual risk (existence oracle):** the `sessionId`-scoped tools call
  `getSession()` *before* the scope check, so `Session not found: <id>` versus the
  mismatch message reveals whether an id exists in some other project, and the
  mismatch message names the owning project id. No session content leaks. Checking
  scope first would cost the precise "not found" diagnostic; tracked as RISK1 in
  `TODO.md`.
- A new config surface to keep documented in `README.md`, `docs/TOOL_SPEC.md` and
  `docs/FEATURES.md`. Any new tool must also be added to `TOOL_NAMES` /
  `DEFAULT_TOOL_FLAGS` in `src/runtime/settings.ts` or it can never be granted
  cross-project access.
- `logLevel` and `logFile` live in the same file but are read by
  `logger.ts::readLoggerConfig`, which only looks at the **project** file and
  still uses the error-tolerant parse. The two loaders therefore disagree on
  strictness and on scope; harmless (neither key affects access) but tracked as
  RISK2 in `TODO.md`.
- No new dependency, no server, no schema mutation: the constraints in
  `AGENTS.md` and ADR-0002 hold.

## Notes

- Canonical denial text and the full `projectId` truth table:
  `../TOOL_SPEC.md#project-scope-and-settings`.
- Commented example config and the merge rule:
  `../../README.md#configuration-optional`.
- Revisit trigger: if OpenCode ever adds a `projectId`/`directory` parameter to
  `session.create`, `session_handoff`'s worktree-directory workaround in
  `src/plugin/index.ts` can be replaced by it.
