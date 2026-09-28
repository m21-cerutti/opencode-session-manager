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
- **Unresolvable current project degrades per tool class, and never grants.**
  When the plugin's directory matches no `project.worktree`, `resolveProjectScope`
  logs a warning and returns the unscoped fallback (`projectId: null`,
  `unscoped: true`) rather than breaking every tool — but the fallback is not a
  permission:
  - `session_list` / `session_search` keep the historical unscoped behaviour and
    stamp `unscoped: true` on the response. They only widen visibility.
  - `session_handoff` keeps working too (it reads no existing session, and
    without `projectId` it creates in the current directory) and stamps
    `unscoped: true`.
  - Every `sessionId`-scoped tool **fails closed**: it refuses any session that
    names an owning project, because under the fallback no project id can be
    proven to be the current one — not even the one that really is.
  - A session with a NULL `project_id` is never refused: unattributable data
    cannot be another project's.
  - An explicit *foreign* `projectId` is still gated in that state, and is the
    documented way out of it.

  This bullet is an **amendment**; see [Correction — the fallback was
  fail-open](#correction--the-fallback-was-fail-open-2026-09-28) for what it
  originally said and why it changed.

## Correction — the fallback was fail-open (2026-09-28)

This ADR originally recorded the unresolvable-current-project case as a plain
degradation:

> **Unresolvable current project degrades, not fails.** When the plugin's
> directory matches no `project.worktree`, `resolveProjectScope` logs a warning
> and falls back to the historical unscoped behaviour (`projectId: null`) rather
> than breaking every tool. An explicit *foreign* `projectId` is still gated in
> that state.

That was written as an availability decision, and the availability reasoning was
sound for the aggregate tools. It was **wrong for the `sessionId`-scoped tools**:
`checkSessionInScope` returned `null` (no block) unconditionally whenever
`scope.projectId === null`, so in a directory OpenCode had not indexed, every
`sessionId`-scoped tool — `session_export` and the irreversible `session_delete`
included — would act on **any** project's session with neither
`crossProject.enabled` nor the per-tool flag set. The default-deny model this ADR
exists to establish was bypassed, not by a config error but by a state the user
can walk into: a fresh worktree, a symlinked or UNC path that does not match
`project.worktree`, a stale `project` row, or a failing lookup.

Two properties made it worse than an ordinary edge case. It is **inducible** —
anything that perturbs the directory-to-project match reaches it — and it is
**silent**: a `logWarn` in the server log, nothing in the tool response.

The correction keeps the availability benefit exactly where the risk is only
visibility, and refuses where data is actually reached: aggregate tools stay
unscoped and now declare it via `unscoped: true`; `sessionId`-scoped tools fail
closed with their own message, which names the unresolvable directory as the
cause rather than blaming a switch. The *reason* for the original decision (never
break every tool in an un-indexed directory) survives intact — `session_list`,
`session_search` and `session_handoff` still work there.

Sessions with a NULL `project_id` were, and remain, allowed. They belong to no
project, so refusing them would protect nobody, and the resolved-scope path has
always let them through — keeping the two paths symmetric.

The alternative considered and rejected: fail closed on **all** tools under the
fallback. It is more uniform, but it breaks legitimate, non-disclosing work
(listing or handing off from an un-indexed worktree) for no security gain, and a
tool that refuses everything in a state the user cannot diagnose from the
response invites disabling the plugin.

## Options Considered

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| Settings file, master switch + per-tool flags, default deny | Not reachable by the model; per-project; granular enough to allow `session_list` while keeping `session_delete` closed; reuses the sibling plugin's proven loader | Two switches to explain and to document in four files; a new config surface to keep in sync | **Chosen** |
| A `crossProject: true` tool argument | Zero config, self-documenting in the schema | The agent controls its own permission — the exact thing being guarded against | Rejected |
| An environment variable (`SESSION_MANAGER_CROSS_PROJECT=1`) | Trivial to implement, no parser | Per-process, not per-project; invisible in review; all-or-nothing, so `session_delete` rides along with `session_list` | Rejected |
| One global boolean, no per-tool flags | Simplest possible mental model | Enabling a cross-project *search* would also enable cross-project *deletion*; the destructive tool needs its own opt-in | Rejected |
| Keep everything unscoped (status quo) | No breaking change, no new code | Leaks other repositories' conversations into search results; leaves the destructive tool unguarded | Rejected |
| Unresolvable current project: let every tool through (as first shipped) | Never breaks a tool in an un-indexed directory | The gate is bypassable by walking into the fallback; `session_delete` / `session_export` reach any project | **Rejected on review (finding H1)** |
| Unresolvable current project: refuse every tool | One rule, no exceptions | Breaks listing and handoff in an un-indexed worktree, which disclose nothing; pushes users to disable the plugin | Rejected |
| Unresolvable current project: hybrid — aggregates continue (stamped `unscoped`), `sessionId`-scoped tools fail closed | Refuses exactly where another project's data is reached; keeps the availability the fallback existed for; the marker makes the state visible in the response | Two behaviours to document per tool class | **Chosen (amendment)** |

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
  for reach, and its own `force: true` for intent. Under the unscoped fallback the
  reach check refuses **before** the `force` check, so `force: true` cannot reach
  a foreign session there.
- **Breaking (amendment):** in a directory whose project cannot be resolved, the
  six `sessionId`-scoped tools now refuse sessions they used to serve. The way
  forward is to run from an indexed project directory, or to pass `projectId`
  with both switches on. `session_list`, `session_search` and `session_handoff`
  are unchanged there, except that their response now carries `unscoped: true`.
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
