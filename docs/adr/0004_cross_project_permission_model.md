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

  **Amended again (2026-10-05):** "matches no `project.worktree`" now reads
  "matches neither a `project.worktree` nor an entry of `project.sandboxes`", so a
  linked git worktree resolves to its project and no longer lands in this
  fallback; see the [linked-worktrees
  correction](#correction--linked-worktrees-2026-10-05).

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

## Correction — linked worktrees (2026-10-05)

This ADR resolved the current project by matching the calling directory against
`project.worktree` only. OpenCode keeps one `project` row per repository: the
main checkout is its `worktree`, and each linked git worktree
(`git worktree add`) is listed in the row's `project.sandboxes` JSON array
instead. OpenCode adds a directory there when an instance boots in it, and prunes
paths that no longer exist on the next boot of that project. A caller in a linked
worktree therefore matched no project and fell into the unscoped fallback:
`session_list` and `session_search` returned every project's sessions, and every
`sessionId`-scoped tool refused even the project's own sessions.

**Decision.** `getProjectIdForDirectory` (`src/runtime/db.ts`) matches the
normalized calling directory against `project.worktree` first, then against each
entry of `project.sandboxes`:

- Rows are read `ORDER BY time_updated DESC, id`, so the same database always
  yields the same answer.
- A `worktree` match beats a `sandboxes` match.
- Several projects sharing the same `worktree` (duplicate rows): the first by
  that order wins, and a warning is logged. This closes former `TODO.md` item C4.
- Several distinct projects listing the directory only in `sandboxes`: git
  breaks the tie. `getGitCommonDir` (`src/runtime/git.ts`) runs
  `git rev-parse --path-format=absolute --git-common-dir` (needs git >= 2.31),
  and the candidate whose `worktree` equals the parent of that common dir wins.
  When git cannot decide (not a repository, git missing or too old, no candidate
  matches), the first candidate wins and a warning is logged.
- `sandboxes` is parsed tolerantly: NULL, malformed JSON and non-array values
  count as empty, and non-string entries are ignored.
- `sandboxes` is optional. Older OpenCode versions lack the column; the lookup
  then matches `worktree` only, and the schema drift guard (`REQUIRED_COLUMNS`
  in `src/runtime/config.ts`) does not require it.

**Consequence: a linked worktree gets same-project access.** A caller in a linked
worktree now resolves to its project and is scoped exactly like the main
checkout. `session_list` and `session_search` filter to that project (previously
unscoped: every project), and the `sessionId`-scoped tools serve the project's
own sessions (previously refused), without any `crossProject` switch. This is
intended: a linked worktree is the same repository. Nothing is granted across
projects; the default-deny gate is unchanged.

**Handoff directory.** With the scope resolved, `session_handoff` creates the new
session in the project's main `project.worktree`, also when called from a linked
worktree. The caller's spelling is kept when its directory already is the main
worktree (equal up to case and separators). This supersedes the earlier
behaviour, where a same-project handoff was created in the caller's own
directory: `TODO.md` Epic F found handoffs from worktree sessions creating
sessions in stale or deleted worktree directories. The rule is checked before
the hop cap, the history read, git and any SDK call; the call fails, and nothing
is created, with the first of these that applies:

1. `Unknown project id: <id>`
2. `Refusing session_handoff: project <id> has no worktree recorded in OpenCode's project table.`
3. `Refusing session_handoff: project <id> has no repository worktree (resolved to filesystem root <path>).`
4. `Project worktree not found on disk: <path> (project <id>); refusing to create a session in a missing directory.`

An unscoped call (the directory belongs to no project) keeps the call's own
directory. The agent lookup follows the target directory; see the
[ADR-0005](0005_handoff_agent_inheritance.md) Notes.

**Settings and archive stay keyed by the calling directory.** The project-level
`session-manager.jsonc` and the archive index (`.opencode/session-archive.json`)
are read from the calling directory's `.opencode/`, not the main worktree's. A
linked worktree therefore uses its own project file (merged with the global file
as usual) and its own archive index; when they are absent, the defaults apply
and the index is empty. Intended, and documented rather than changed.

**Known limitation (out of scope).** `normalizePathForCompare` lowercases paths
on every OS, so on a case-sensitive filesystem (typically Linux) two directories
that differ only in case compare equal. This correction does not change that.

**Alternatives rejected:**

- **Spawn git on every call** to find the main worktree: one process per tool
  call, and it fails for a deleted directory. Git is used only as the tie-break
  for the rare sandbox-only conflict.
- **Compute the project id** the way OpenCode does (remote hash, the cached
  `<git-common-dir>/opencode` file, or the root commit): fragile and
  version-dependent.
- **Look up `session.directory` to `project_id`**: ambiguous (one directory can
  carry sessions of several projects over time) and unindexed, so a full scan on
  a large database.

**Revisit trigger.** Newer OpenCode versions have a `project_directory` table
(strategy `git_worktree`) that may replace `sandboxes`. If the `sandboxes` column
disappears, the lookup degrades to `worktree`-only matching and linked worktrees
fall back to unscoped again; track that and add the new table as a source.

Implemented in commits `34c7fc5`, `fc31c84` and `a474c69`; tests in `eae1469`:
`tests/runtime/db-projects.test.ts`, `tests/tools/project-scope.test.ts`,
`tests/tools/session-handoff.test.ts`, and live probe L8 in
`tests/live/session-handoff.test.ts` (a real `git worktree add`, asserting that
the new session's directory is the main worktree).

## Amendment 2026-10-20 — global-only grants, prompts, caller exports, post-filter

Background: `docs/research_project_list_and_cross_project_guards.md` sections
5-7 (risks R1-R4, R6, R7). Applies to the V2 port (ADR 0007).

- **Global-only grants.** *(Superseded by ADR 0009, see the amendment
  2026-11-04 at the end of this record.)* Only the global
  `~/.config/opencode/session-manager.jsonc` can set `crossProject.enabled: true`
  or `crossProject.tools.<tool>: true`. The project file
  `<dir>/.opencode/session-manager.jsonc` can only narrow (`false`). A `true`
  there is ignored (the global or default value stays) and logged as a warning:
  "cross-project access is only honored from the global file". Reason: a cloned
  or hostile repo, or an agent writing that file, could grant itself
  cross-project reads (R1). Other keys (`export.directory`, `handoff.maxHops`)
  still merge with project-wins. Fail-closed parsing and the per-directory
  cache are unchanged.
- **Prompt on cross-project handoff and export.** `session_handoff` and
  `session_export` call `ctx.permission.assert` when the target project differs
  from the caller's, after the settings gate allowed it. The resource is
  `<callerProject> -> <targetProject>:<sessionId>`; the metadata names both
  projects, the session id and a description. A rejection is rethrown untouched.
  For handoff the target project is only known after `session.create`, so the
  new session is removed again before the rethrow and no prompt is sent.
  Same-project handoff and export stay unprompted (ADR 0006 intact) (R2).
- **Exports land in the caller's directory.** A cross-project export resolves
  the export directory from the CALLER's settings and directory, never from the
  target project's tree or its `export.directory` (R3, R4). `.opencode/exports/`
  is now in `.gitignore`.
- **Cursor overrides the project filter (live finding).** Checked on host
  2.1.0 through the HTTP API `GET /api/session` (not through the plugin ctx): an
  unfiltered list crosses projects, and a `cursor` overrides the `project`
  filter (a cursor from an unfiltered query used with `project=X` returned all
  projects; a cursor from a project-A query used with `project=B` returned
  project A). The LLM supplies `cursor` and `parentId`, so the host filter is not
  a scope guarantee (R6).
- **Post-filter.** `session_list` and `session_search` drop every returned
  session whose `projectID` differs from the resolved project, and report a
  `filteredOut` count when they drop any. This post-filter is the guarantee.
  `session_delete`'s child count is not post-filtered: its `parentID` is the
  already scoped target, its cursor comes from the host, and it only exposes a
  number that must cover every child the recursive delete removes.
- **One not-found message.** Every `sessionId` lookup refuses "does not exist",
  "unreadable" and "another project, not allowed" with the same text:
  `Session <id> not found or not accessible.` The owning project id is never
  echoed. When the tool has no cross-project grant, the canonical denial text
  (pointing at the global file only) is appended; it depends only on the
  caller's settings, so it is identical in every case. `session_notify` checks
  scope before its optional `projectId` guard.
- **Residual risk change.** The existence oracle accepted above (RISK1) is
  closed for `sessionId` lookups. Still open: anything with write access to the
  global file (deny agent edits there in the host permission config); settings
  are cached per directory, so a change needs a restart; the prompts and the
  `ctx.session.list` cursor behaviour are UNVERIFIED on a live V2 host through
  the plugin context (ADR 0007 Notes 3, 13).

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
  **Amended (2026-10-05):** the same normalized comparison now also runs
  against each entry of `project.sandboxes` (linked git worktrees); see
  the [linked-worktrees correction](#correction--linked-worktrees-2026-10-05).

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

## Amendment 2026-11-04 — grants move to `permissions`, bounded by `policies`

[ADR 0009](0009_project_receive_grants.md) (Proposed) supersedes the
"Global-only grants" bullet of the amendment 2026-10-20. Not rewritten: the
history above stays as written.

- **Grants.** `crossProject.enabled` and `crossProject.tools.<tool>` are set in
  the `permissions` section of the plugin options in the admin, global or a
  project `opencode.jsonc`; the later tier wins (code default < admin < global
  < project root < project `.opencode`). A project file can therefore grant. The
  default stays deny, both switches are still required, and the fail-closed
  parsing, the scope fallback and the post-filter of this record are unchanged.
- **Bound.** A `policies.crossProject` value in any tier is a floor that no
  tier loosens (a project policy can only tighten). That floor in the global or
  admin file is the real boundary against a hostile or cloned repository, which
  can self-grant through its own project file (R1 is therefore accepted and
  documented, not closed).
- **Related, receive side.** `policies.handoff.receive.blockList` is an absolute
  deny, unioned over all tiers. The settings now live in the plugin `options`
  of `opencode.jsonc`; `session-manager.jsonc` is no longer read (README,
  "Migrating from `session-manager.jsonc`").
