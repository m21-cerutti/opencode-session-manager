# Tool Specification — opencode-session-manager

> **V1 Specification (stale).** Below the V2 summary, this document describes the V1 line only. For the V2 port (active branch `v2-migration`), see [README.md](../README.md#tools) and [ADR 0007](adr/0007_v2_session_manager_port.md) (design record). The V2 line has 11 tools: `session_get_current_id`, `session_read_transcript`, `session_export`, `session_handoff`, `session_delete`, `session_analyze`, `session_list`, `session_search`, `session_notify`, `session_rename`, `session_permissions`. The V1 specification below stays for reference; V2 contract updates are tracked in TODO.md I10.

**V2: settings location (applies to every V1 section below that names `session-manager.jsonc`).** The V1 settings file `session-manager.jsonc` is **no longer read** (no fallback, no warning). V2 settings are the `options` of this package's `plugins[]` entry in `opencode.jsonc`, read from four files, weakest first: the admin (managed) file (`%ProgramData%\opencode` on Windows, `/etc/opencode`, `/Library/Application Support/opencode`), global `~/.config/opencode/opencode.jsonc`, `<project>/opencode.jsonc`, `<project>/.opencode/opencode.jsonc`. Inside `options` two sections apply (ADR 0009, Proposed): `permissions` (defaults: later tier wins, a project file may grant, `receive.allowList` is unioned) and `policies` (floors: stricter wins across tiers, never loosened, `receive.blockList` is an absolute deny). Flat keys are deprecated for one release (admin or global file: read as `permissions`; project file: read as `policies`, tighten-only). `handoff.nonGitTargets` stays flat: grants from the admin or global file, a project value may only tighten. The default `handoff.send.otherProjects` is `deny`. `export.directory` must be relative and inside the project, from every tier, and `session_export` always writes into the **caller's** project. Details: [README, Configuration](../README.md#configuration-optional) and [Security](../README.md#security), [ADR 0009](adr/0009_project_receive_grants.md); the handoff / notify receiver policy: [handoff_permission_matrix.md](handoff_permission_matrix.md). Where a V1 section below says otherwise, the V2 rule wins.

**V2: `session_permissions`** (11th tool)
- **Input:** optional `sessionId` (validated against `^ses_[A-Za-z0-9]+$`; defaults to calling session)
- **Output contract:** `{sessionID, partial: bool, partialReasons: string[], records: [{timestamp (ms), tool, resource, decision ("allowed"|"asked"|"denied"|"interrupted"|"failed"), answer ("once"|"always"|"reject"|null), source ("event"|"transcript"), inferred?}]}`
- **Purpose:** Report permission decisions of a session, recorded from plugin-side event stream persisted to `~/.local/share/opencode/session-manager/permissions/<sessionID>.jsonl` and merged with transcript data (context window since last compaction). Resources stored plaintext, truncated to 200 chars. `partial: true` flags incomplete data (recorder late, file trimmed, call has no record); see [ADR 0008](adr/0008_session_permissions.md#decision) for all reasons. Failed rows are real tool failures, not permission denials. `session_delete` removes the session's `<sessionID>.jsonl` after the host delete succeeds; removal failures do not fail the delete.
- **Status:** UNVERIFIED live. Design: [ADR 0008](adr/0008_session_permissions.md).

---

## V1 Specification (archived, not in the V2 port)

11 tools, complete session lifecycle, single plugin, all implemented in
`src/plugin/index.ts`.

This document describes what the plugin **actually does** as of 2026-09-29
(`src/plugin/index.ts`). All 11 tools are implemented; where an *argument* is
accepted but not yet honoured, it says so (today: only `session_search`'s
`fuzzy`).

**Conventions used below:**

- Every tool returns a **JSON string** (pretty-printed, 2-space indent), not an object.
- Argument defaults are declared with zod `.default()`, which documents them for
  the model — but the host calls `execute()` **without running the schema**, so
  an omitted argument arrives as `undefined`. Every default a tool's behaviour
  depends on is therefore also resolved inside `execute()` with an explicit
  fallback; the value stated in this document is the one you get either way.
- Failures are returned, not thrown — see [Error handling](#error-handling).
- All timestamps in tool output are ISO 8601 strings, converted from the
  database's epoch-millisecond `time_*` columns.

---

## Project scope and settings

Tools are **scoped to the current project directory**. "Current" means the
directory of the **calling tool invocation** — `ToolContext.directory`, read
freshly on every call — never the directory the plugin was loaded in. This
matters on Desktop, where one server serves every project: two sessions in two
projects calling the same tool get two different answers, and everything derived
from the current directory (the project filter, the settings (V1: `session-manager.jsonc`; V2: `opencode.jsonc` `plugins[].options`) that
gate cross-project access, `session_export`'s target directory, the directory
named in a refusal) follows the caller. `session_handoff`'s new-session
directory follows the caller's **project**: it is that project's main
`project.worktree` (see [Behaviour change 2](#behaviour-change-2--the-sessionid-scoped-tools-refuse-foreign-sessions)).

**Linked git worktrees.** The current project is the one whose
`project.worktree` matches the calling directory, or, failing that, the one whose
`project.sandboxes` JSON array lists it (OpenCode records linked git worktrees
there). Both comparisons are path-normalized. A caller in a linked worktree
therefore gets **same-project** access to its project's sessions, with no
cross-project switch. Its settings and archive index are still read from its own
`.opencode/` directory. Conflicts: a `worktree` match beats a `sandboxes` match;
duplicate `worktree` rows take the most recently updated project, with a
warning; several projects listing the same directory in `sandboxes` are decided
by git (`git rev-parse --path-format=absolute --git-common-dir`, git >= 2.31), else the most recently updated one
wins, with a warning. An OpenCode without the `sandboxes` column falls back to
`worktree`-only matching. Rationale:
[ADR-0004, linked-worktrees correction](adr/0004_cross_project_permission_model.md#correction--linked-worktrees-2026-10-05).

Whether a tool may reach
sessions belonging to *other* projects is decided by the plugin settings
(V1: `session-manager.jsonc`; V2: `opencode.jsonc` `plugins[].options`, `src/runtime/settings.ts`), never by a tool argument. Two switches must both be
on: `crossProject.enabled` and that tool's own `crossProject.tools.<tool_name>`.
Both default to `false`, so cross-project access is **denied by default**; the
only per-tool flag that ships as `true` is `session_list_projects`, which still
needs `crossProject.enabled`.

When access is denied the tool reports the canonical message:

```
Cross-project access is disabled for <tool>. Enable "crossProject.enabled" and
"crossProject.tools.<tool>" in .opencode/session-manager.jsonc (or
~/.config/opencode/session-manager.jsonc).
```

(V1 message. The V2 message names `permissions.crossProject.enabled` and
`permissions.crossProject.tools.<tool>` in the global `~/.config/opencode/opencode.jsonc`
`plugins[].options` or the project `opencode.jsonc`, and notes that a `policies`
value set in any tier is never loosened.)

The same settings hold `export.directory` (default `.opencode/exports`), the target
directory `session_export` writes to. V1: relative paths resolve against the
project directory, absolute paths are used verbatim. **V2: the value must be
relative and inside the project, from every tier; an absolute, UNC, drive-letter
or `~` value is ignored with a warning.**

See [README — Configuration](../README.md#configuration-optional) for the V2 file
locations and the per-key rules (V1 merge rule: project wins per key,
`crossProject.tools` merges entry by entry; V2: `permissions` later tier wins,
`policies` stricter wins, see ADR 0009) and a fully commented example. The reasoning behind the
default-deny model, and the options rejected on the way to it, are recorded in
[ADR-0004](adr/0004_cross_project_permission_model.md).

### The `projectId` argument

Nine tools (`session_list`, `session_search`, `session_handoff`,
`session_archive`, `session_unarchive`, `session_export`, `session_analyze`,
`session_read_transcript`, `session_delete`) take an optional
`projectId: string`. It **selects** a project; it never **grants** access:

| `projectId` | Result |
| --- | --- |
| omitted | Scoped to the current project (the calling invocation's own directory). |
| equal to the current project's id | Always allowed. Not a cross-project call: `session_handoff` targets the project's **main `project.worktree`** (for the agent lookup, git checks and the new session), even when called from a linked worktree, and adds no cross-project note to its errors. |
| a different project's id | Allowed **only** when both switches are on for that tool; otherwise the canonical denial message above. |
| a different project's id that does not exist (and access is granted) | `Unknown project id: <id>` |

`session_get_current_id` and `session_list_projects` take no `projectId`:
the first is context-only, the second is cross-project by definition.

### Unresolvable current project — the fallback is not a permission

If the current project cannot be resolved — the directory is not indexed by
OpenCode yet, a symlinked or UNC path does not match `project.worktree`, a stale
`project` row, or the lookup itself fails — `resolveProjectScope` logs a warning
and returns the **unscoped fallback** (`projectId: null`) instead of failing
every call. That state is inducible, so what each tool class does with it
differs:

| Tool class | Behaviour under the fallback |
| --- | --- |
| `session_list`, `session_search` | Still run, unfiltered (every project). The response carries `"unscoped": true`. Wider visibility, no foreign write and no foreign session content by id. |
| `session_handoff` | Still runs. It reads no existing session, and without `projectId` it creates in the **current** directory, so there is nothing to refuse. The response carries `"unscoped": true`, and `projectId` is omitted. |
| `session_archive`, `session_unarchive`, `session_export`, `session_analyze`, `session_read_transcript`, `session_delete` | **Fail closed.** Any session that names an owning project is refused, including sessions of what *would* be the current project — under the fallback that ownership cannot be proven either way. |
| `session_list_projects` | Unaffected: it never had a current-project default and is fully gated on both switches. |

A session whose `project_id` is NULL is **not** refused, under any scope: it is
not attributable to a project, so it cannot be another project's data.

An explicit foreign `projectId` is still gated in this state — and it is the way
out of it, when both switches for that tool are on.

The refusal message (returned as `{ success: false, error: … }`) is:

```
Refusing <tool> on session <sessionId>: the current project could not be resolved
from <directory>, so this session's owning project <sessionProjectId> cannot be
confirmed as the current one. Run the tool from a directory OpenCode has indexed
as a project, or target the session explicitly with projectId: "<sessionProjectId>"
— that is a cross-project call and needs crossProject.enabled plus
crossProject.tools.<tool> in .opencode/session-manager.jsonc.   (V1 text; V2: permissions.crossProject in opencode.jsonc plugins[].options)
```

**The `unscoped` response field.** Emitted as `"unscoped": true` by
`session_list`, `session_search` and `session_handoff`, **only** in this state.
When the current project resolves, the key is absent (never `false`). It is a
diagnostic, not data: a caller that sees it is looking at unfiltered results and
should expect every `sessionId`-scoped tool to refuse.

### Behaviour change 1 — `session_list` / `session_search` default to the current project

Both tools used to return sessions from **every** project. They now filter to
the current project unless an allowed `projectId` says otherwise. To get the
old behaviour for another project, enable `crossProject.enabled` plus that
tool's flag and pass `projectId` explicitly.

### Behaviour change 2 — the `sessionId`-scoped tools refuse foreign sessions

`session_archive`, `session_unarchive`, `session_export`, `session_analyze`,
`session_read_transcript` and `session_delete` load the session first, then
refuse it when it belongs to a project other than the resolved scope. The exact
message is:

```
Session <sessionId> belongs to project <sessionProjectId>, not the resolved scope
<scopeProjectId>. Pass projectId: "<sessionProjectId>" to target it explicitly
(requires crossProject.enabled and crossProject.tools.<tool> in
.opencode/session-manager.jsonc when it differs from the current project).
(V1 text; V2: permissions.crossProject in opencode.jsonc plugins[].options)
```

It is returned as `{ success: false, error: … }`, like every other failure of
those tools. One case never blocks: a session whose own `project_id` is NULL in
the database. The unscoped fallback does **not** pass — it refuses with its own
message, see [Unresolvable current project](#unresolvable-current-project--the-fallback-is-not-a-permission).

`session_handoff` is scoped the same way, but has no session to check: whenever the
scope resolves to a project, it creates the new session **in that project's main
`project.worktree` directory** (the SDK's `session.create` has no `projectId`
parameter, only `query.directory`). That holds for an allowed `projectId` of a
different project **and** for the caller's own project: a same-project handoff
made from a linked worktree still creates the child in the main worktree, never in
the caller's worktree or branch (linked-worktree directories can be stale or
deleted). "Different" is decided by project **id**, never by comparing paths, so
the stored `worktree` spelling (case, separators) does not matter. When the call's
own directory already **is** the main worktree (equal up to case and separators),
the caller's spelling is kept as the target; only a different directory switches to
the stored path. The call fails, and nothing is created, when the project has an
empty `worktree`, when the `worktree` is a filesystem root (OpenCode's `global`
project is `/`), or when the main `worktree` path does not exist on disk — see the
error table (`Project worktree not found on disk: ...`). A session is never created
in a missing directory. Only the unscoped fallback (the caller's directory belongs
to no project) keeps the call's own directory.

**Status:** implemented in Phase 3a (V1). Was covered by
`tests/tools/project-scope.test.ts`, `tests/runtime/db-projects.test.ts`,
`tests/runtime/settings.test.ts` (the loader, merge order and fail-closed
parsing) and `tests/runtime/db-schema.test.ts` (a live, read-only drift alarm
over the `session`/`message`/`part`/`project` tables, skipped when no database
is present). Of these only `tests/runtime/settings.test.ts` still exists; the
V1 test files were removed in the V2 port (TODO.md I3).

---

## Tool 1: session_list

**Purpose:** List sessions with optional filters.

**Args:**

| Name       | Type                                | Default     | Meaning                                                      |
| ---------- | ----------------------------------- | ----------- | ------------------------------------------------------------ |
| `archived` | `boolean?`                          | —           | `true` = archived only, `false` = active only, omitted = all |
| `limit`    | `int > 0`                           | `20`        | Maximum rows                                                 |
| `offset`   | `int >= 0`                          | `0`         | Rows to skip                                                 |
| `sortBy`   | `"created" \| "updated" \| "title"` | `"updated"` | Sort field                                                   |
| `order`    | `"asc" \| "desc"`                   | `"desc"`    | Sort direction                                               |
| `projectId`| `string?`                           | current project | Project to scope to. A foreign project needs both cross-project switches — see [The `projectId` argument](#the-projectid-argument) |
| `createdAfter`  | `string?` (ISO 8601)           | —           | Keep sessions created **at or after** this instant — see [Date-range filtering](#date-range-filtering) |
| `createdBefore` | `string?` (ISO 8601)           | —           | Keep sessions created **at or before** this instant |
| `updatedAfter`  | `string?` (ISO 8601)           | —           | Keep sessions updated **at or after** this instant |
| `updatedBefore` | `string?` (ISO 8601)           | —           | Keep sessions updated **at or before** this instant |

There is **no** role / message-author filter, on this tool or any other — see
[Not provided: role / message-author filtering](#not-provided-role--message-author-filtering).

**Returns:**
```jsonc
{
  "sessions": [
    {
      "id": "ses_abc123",
      "title": "Nightly execution plan",
      "created": "2026-09-15T10:30:00.000Z",
      "updated": "2026-09-15T14:45:00.000Z",
      "archived": false,
      "messageCount": 47,
      "tokens": 12500,   // tokens_input + tokens_output + tokens_reasoning
      "cost": "1.2345"   // string, session.cost.toFixed(4); omitted when NULL
    }
  ],
  "total": 2781,                       // total matching rows, before limit/offset
  "truncated": true,                   // offset + limit < total
  "unscoped": true                     // present ONLY when the current project
                                       // could not be resolved: no project
                                       // filter was applied at all
}
```

**Behaviour:**

1. Read the plugin's archive index (`listArchivedSessionIds()`).
2. Resolve the project scope (`projectId` or the current project) and add
   `s.project_id = ?` to the query. **This is a behaviour change** — see
   [Behaviour change 1](#behaviour-change-1--session_list--session_search-default-to-the-current-project).
3. Query the `session` table. "Archived" means `session.time_archived IS NOT NULL`
   **or** the id is in the plugin index — the SQL applies the index ids as an
   `IN (…)` / `NOT IN (…)` clause so both notions of archived filter correctly.
4. `messageCount` is a correlated `COUNT(*)` over `message`.
5. The date bounds are applied as extra `AND` terms on the **same** `WHERE`
   clause the `COUNT(*)` uses, so `total` — and therefore `truncated` — count
   the **date-filtered** rows, not the whole project.
6. On any database error, on a rejected date bound, and on a denied
   `projectId`, the tool returns `{ error, sessions: [], total: 0 }`.

### Date-range filtering

`createdAfter` / `createdBefore` filter `session.time_created`;
`updatedAfter` / `updatedBefore` filter `session.time_updated`. Both columns
are epoch **milliseconds**. `session_list` and `session_search` accept the same
four arguments with identical semantics.

| Rule | Behaviour |
| --- | --- |
| **Inclusive** | `*After` is `>=`, `*Before` is `<=`. A session whose timestamp equals the bound is **returned**. |
| **Accepted syntax** | ISO 8601 only: `YYYY-MM-DD`, optionally `T` + `HH:MM`, optional `:SS`, optional fractional seconds, optional `Z` / `z` / `±HH:MM`, and the `YYYY-MM-DD` must name a calendar date that exists (`"2026-02-30"` and `"2026-04-31"` are rejected, not rolled into the next month). |
| **No timezone means UTC** | `"2026-09-01"` is `2026-09-01T00:00:00Z`, and `"2026-09-01T10:00:00"` is `2026-09-01T10:00:00Z`. The host's timezone never changes a result. |
| **Explicit offsets are honoured** | `"2026-09-01T10:00:00+02:00"` is `08:00:00Z`, i.e. a genuinely different boundary from the bare form. |
| **Space separator is REJECTED** | `"2026-09-01 10:00:00"` is an error, not a date. |
| **Independent** | The four bounds combine as a plain `AND`. A creation window and an update window can be applied at once. |
| **Inverted range is not an error** | `createdAfter` later than `createdBefore` simply matches nothing: an empty result, no `error` key. |
| **Composes** | The bounds are `AND`ed onto the existing project scope, `archived` filter and `LIMIT`/`OFFSET`. A date window can never widen the project scope. |

**Why a space is rejected rather than repaired.** `Date.parse` is only
specified to anchor to UTC for the ECMA-262 Date Time String Format. For
anything else it falls back to an implementation-defined parser that reads the
value as **local** time — on V8 that silently accepts `"2026-09-01 10:00:00"`,
`"2026/09/01"` and `"Sep 1 2026"`, each landing on a different instant per
host. Normalizing only the space-separated form would leave the rest of that
class open, so the argument is validated against a strict ISO 8601 shape and
everything outside it is refused with the error below. The value is parsed
**before any query runs**, so a bad bound never reaches the database.

### Not provided: role / message-author filtering

Filtering by who wrote a message (`user` vs `assistant`) is **not implemented**
and is not planned — it was dropped deliberately when the date half shipped.
There is no `role` argument on any tool. The transcript tools
(`session_read_transcript`, `session_export`) expose each message's `role` in
their output, so filtering by author is something a caller does downstream, not
something this plugin's queries do.

---

## Tool 2: session_search

**Purpose:** Find sessions whose title or text content matches a query.

**Args:**

| Name    | Type                             | Default  | Meaning                                                                                                                |
| ------- | -------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `query` | `string`                         | —        | Search string, or regex pattern when `regex: true`                                                                     |
| `regex` | `boolean`                        | `false`  | When `true`, `query` is compiled as a JS `RegExp` and tested against title/content in JS instead of SQL `LIKE` (IMPL4) |
| `fuzzy` | `boolean`                        | `true`   | **Accepted but not yet implemented**                                                                                   |
| `scope` | `"title" \| "content" \| "both"` | `"both"` | Restrict the match target: session title only, text parts only, or both (IMPL4)                                        |
| `limit` | `int > 0`                        | `50`     | Maximum sessions returned. Applied by `execute()` itself: the search driver's own default is 100, so an omitted `limit` used to return up to 100 — it now returns at most 50 |
| `projectId` | `string?`                    | current project | Project to scope to. A foreign project needs both cross-project switches — see [The `projectId` argument](#the-projectid-argument) |
| `createdAfter`  | `string?` (ISO 8601)     | —        | Keep sessions created **at or after** this instant — see [Date-range filtering](#date-range-filtering) |
| `createdBefore` | `string?` (ISO 8601)     | —        | Keep sessions created **at or before** this instant |
| `updatedAfter`  | `string?` (ISO 8601)     | —        | Keep sessions updated **at or after** this instant |
| `updatedBefore` | `string?` (ISO 8601)     | —        | Keep sessions updated **at or before** this instant |

There is **no** role / message-author filter — see
[Not provided: role / message-author filtering](#not-provided-role--message-author-filtering).

**Returns:**
```jsonc
{
  "sessions": [
    {
      "id": "ses_abc123",
      "title": "Nightly execution plan",
      "created": "…", "updated": "…",
      "archived": false,
      "messageCount": 47,
      "matchCount": 2          // number of matching *text parts* in that session
    }
  ],
  "totalSessions": 1,
  "query": "sqlite",
  "unscoped": true             // present ONLY when the current project could
                               // not be resolved: every project was searched
}
```

**Behaviour:** when `regex` is `false` (default), a single SQL pass matches
`session.title` and/or the text of every part where
`json_extract(part.data,'$.type') = 'text'` with `LIKE`, restricted to `scope`
(`title` drops the content clause, `content` drops the title clause, `both`
keeps the original combined `OR` — identical to the pre-IMPL4 query). There is
no SQLite FTS table in OpenCode's schema, so `LIKE` over the indexed `part`
table is the implementation for the non-regex path.

When `regex` is `true`, `query` is compiled with `new RegExp(query)`. SQLite has
no portable `REGEXP` operator and this plugin must run on `better-sqlite3`,
`bun:sqlite` and the `node:sqlite` fallback, so instead of a custom SQL function the plugin
fetches candidate sessions (using only the `archived`/`projectId` filters),
then tests the regex in JS against `title` and/or part text per `scope`. An
invalid pattern throws and is returned as `{ error, sessions: [], query }`.

Both paths are restricted to the resolved project scope, which now defaults to
the **current project** — see
[Behaviour change 1](#behaviour-change-1--session_list--session_search-default-to-the-current-project).

The four date bounds are applied on **both** paths: they are extra `AND` terms
on the `WHERE` clause that selects candidates, so the `LIKE` query and the
regex pre-filter narrow identically. Semantics and accepted syntax are the same
as `session_list`'s — see [Date-range filtering](#date-range-filtering). Because
the date terms run in SQL, the regex path also scans fewer rows when a window is
given.

`matchCount` counts matching **parts** (0 when `scope: "title"`, since content
isn't searched), so one session can contribute several matches. Errors, a
rejected date bound and a denied `projectId` all return
`{ error, sessions: [], query }`.

---

## Tool 3: session_handoff

**Purpose:** Create a fresh, empty session with a title you choose, **and send
your prompt in it** so the work starts there immediately.

> **BREAKING CHANGE (Phase 4a).** `goal` is replaced by **two** required args:
> `title` (the created session's title) and `prompt` (the text that is sent).
> There is no alias — a call with `goal` is missing both required args.
> **`files` is removed entirely**, with no replacement: put `@file` references
> inside `prompt` yourself. The plugin no longer generates any template text
> ("Continuing work on", "Files to load", "Next steps" are gone), and the
> response no longer contains `goal` or `files`.

> **BREAKING CHANGE (Phase 4b).** The prompt is now **SENT**, not drafted. The
> tool creates the session and then calls `session.promptAsync` on it, so the
> new session starts working on its own. The response key **`draft` is gone**,
> replaced by **`sentPrompt`** (what was actually sent) plus **`model`** (the
> `"provider/model"` it was sent on), and there is a new optional **`model`**
> argument.

> **CONTRACT CHANGE (Phase 11a).** Handoff chains are now **capped**. Because
> the handed-off session inherits the same tools and the same config, it can
> hand off again — an unbounded, billable fan-out. Every sent prompt therefore
> ends with a **hop marker**, `[session-manager:hop=<N>/<MAX>]`, and the next
> handoff in the chain reads the highest `<N>` back out of the calling session's
> history and refuses past `handoff.maxHops` (default **3**). Two visible
> consequences: **`sentPrompt` now carries that trailing marker** (diff it if
> you were comparing it byte for byte), and the response gained **`hop`** and
> **`maxHops`**. A failed `session.messages` lookup is now a **hard error even
> when `model` was passed explicitly**, because the depth would be unknown.

### The hop cap (Phase 11a)

**Why.** `session_handoff` creates a session *and* sends its prompt. The new
session runs with the same plugin, the same settings (V1: `session-manager.jsonc`; V2: `opencode.jsonc` `plugins[].options`) and the same
tool list, so nothing in the mechanism itself stops it from calling
`session_handoff` again, and again. The cap bounds the chain depth.

**The setting.** `handoff.maxHops` in the plugin settings (V1: `session-manager.jsonc`;
V2: `opencode.jsonc` `plugins[].options`, `permissions.handoff.maxHops` with a `policies.handoff.maxHops` floor that no tier raises) — see
[Configuration](#configuration). Default `3`. `0` disables `session_handoff`
outright. The cap that applies is always the **CALLING** project's, even on a
cross-project handoff: the caller is what pays, and the caller is what is being
contained.

**The marker.** Appended to the sent prompt, **last**, after the optional
base-branch line:

```
[session-manager:hop=<N>/<MAX>]
```

`<N>` is this handoff's hop number, `<MAX>` is the cap in force when it was
stamped. `<MAX>` is **informational only** — the enforced limit is always the
**current** `handoff.maxHops`, never the number baked into an old marker. So
lowering the setting immediately tightens existing chains, and a marker claiming
`1/99` does not buy 99 hops.

**The scan.** `scanHighestHop` walks every message of the calling session's
history, and inside each message every part with `type === "text"` and a string
`text`, collecting **every** `[session-manager:hop=N/MAX]` match and keeping the
**maximum** `N`. Parts of any other type, and text parts whose `text` is not a
string, are skipped without error. No marker found means depth `0`. The next hop
is `max + 1`, refused when it exceeds `handoff.maxHops`.

**Known weakness, and its direction.** The marker travels inside the
conversation, so a model that echoes it back in its own output inflates the
count, and a model that rewrites or summarises the prompt can lose it. Inflation
fails **more** restrictively, which is the safe direction and is deliberately
not defended against. Loss is the unsafe direction and is the reason
`TODO.md`'s **HANDOFF-HOPS** item exists: move the depth out of band (a
plugin-owned index file, or `parentID` plus a `session.parent_id` walk) and give
`sentPrompt` its byte-verbatim contract back.

**Args:**

| Name         | Type        | Default | Meaning                                                                                                                                             |
| ------------ | ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`      | `string`    | —       | **Required.** Title of the created session. Passed as `session.create`'s `body.title`; never derived from `prompt`.                                   |
| `prompt`     | `string`    | —       | **Required.** The text that is sent, used **verbatim** — see below.                                                                                  |
| `model`      | `string?`   | the calling session's current model | The model the new session runs on, as `"provider/model"`. Split on the **first** `/`, both halves must be non-empty — see below. |
| `agent`      | `string?`   | the calling session's current agent | The agent the new session runs as. A non-empty agent name; must be a valid handoff target (not a subagent, not hidden) in the target project's agent list, checked before the session is created. Subagents and hidden agents are not valid targets, so a subagent caller must pass a primary agent explicitly — see below. |
| `baseBranch` | `string?`   | the main worktree's current branch | A branch that must **already exist** locally. Validated, never created and never checked out. A missing branch is a hard error. |
| `projectId`  | `string?`   | current project | Project the NEW session is created in. A foreign project needs both cross-project switches — see [The `projectId` argument](#the-projectid-argument) |

Both `title` and `prompt` are plain required strings in the tool's zod schema:
OpenCode rejects the call before `execute` runs when either is missing. `model`
and `agent` are optional strings in the schema — the `"provider/model"` **shape**
and the agent's validity are not zod rules but runtime hard errors (below). Unknown keys (such as the removed
`goal` / `files`) are **stripped** by zod's default object behaviour, so a stale
caller is not hard-failed — the values are simply dropped and never reach the
tool.

**Model resolution.**

| `model` | Result |
| --- | --- |
| given, shape valid | Used as-is. Split on the **first** `/` only, so a `modelID` may itself contain slashes: `"openrouter/meta-llama/llama-3"` → provider `openrouter`, model `meta-llama/llama-3` |
| given, shape invalid (`"noslash"`, `"/leading"`, `"trailing/"`, `""`) | **Hard error**, see the error strings below. Nothing is created and nothing is sent |
| omitted | The **calling** session's current model, read out of the history **already fetched for the hop scan**, scanned **backwards** for the newest `role: "assistant"` message, reading its `providerID` / `modelID`. No second SDK call |
| omitted, and no assistant message exists (or the newest one lacks those fields) | **Hard error**, see below. Nothing is created and nothing is sent |

`session.messages({ path: { id: context.sessionID } })` is called **exactly once
per handoff, always** — the hop scan needs it even when `model` was given. A
failed or rejected lookup is therefore a hard error in **both** cases (Phase
11a): without the history the handoff depth is unknown, and fork-bomb
containment outranks the convenience of proceeding on an explicit model.

**Agent resolution.** Both **model** and **agent** are inherited by default.
`agent` resolves like `model`, then is checked against the agent list (design
record: [ADR-0005](adr/0005_handoff_agent_inheritance.md)):

| `agent` | Result |
| --- | --- |
| given, non-empty | Trimmed and used. Checked below |
| given, empty or whitespace-only | **Hard error** `Invalid agent "<value>": expected a non-empty agent name`. Never falls back to the caller's agent |
| omitted | The calling session's own agent, `ToolContext.agent` (trimmed). Checked below |
| omitted, and `ToolContext.agent` is empty or absent | **Hard error** `Could not resolve the calling session's current agent. Pass agent: "<name>" explicitly.` |

These pure input checks run right after the `handoff.maxHops === 0` check and
**before** the message history is read, so bad input costs nothing.

The resolved agent is then checked against
`client.app.agents({ query: { directory: targetDirectory } })` — the agent list of
the project the new session lives in — **before** `session.create`. A **valid
handoff target** is a fetched entry with `mode !== "subagent"` and
`hidden !== true`; `primary`, `all` and an unset `mode` are valid. The rule is the
same for an inherited and an explicit agent: **subagent and hidden agents are
never valid handoff targets**. Consequence: a caller that is itself a subagent
(an executor or researcher) and omits `agent` gets a hard error, and must pass a
primary agent explicitly.

| Agent lookup outcome | Result |
| --- | --- |
| throws, rejects, or answers `{ error }` | **Hard error, fail closed:** `Could not verify agent "<agent>": agent lookup failed (<detail>).` Nothing is created |
| list fetched, agent is a valid target | Proceeds |
| list empty (`[]`) | Retried: 8 lookups, 500 ms apart (sleep only between attempts: at most 7 waits, 3.5 s added). A cold location, e.g. a fresh git worktree, loads in stages and returns no error: first an empty list, then a partial list of built-ins (`build, plan`), then the full list with global agents such as `orchestrator` (measured live, 2026-11-20: 1st lookup `build, plan`, 2nd lookup about 3.4 s later the full list; 3.4 s is an upper bound). Still empty after the 8th lookup: **Hard error** `Could not verify agent "<agent>": the agent list for <targetDirectory> is empty after 8 attempts. The location may not be loaded yet; retry the handoff in a few seconds.` Nothing is created. A thrown lookup error is not retried |
| list non-empty but without the agent (id or name) | Retried like the empty list (8 lookups, 500 ms apart, 3.5 s added at most), because a partial list of built-ins is a loading stage. Once the agent is listed, even as subagent or hidden, there is no retry. Still absent after the 8th lookup: the **Hard error** in the next row, unchanged. A genuine typo therefore waits up to 3.5 s before it is rejected |
| list fetched, agent not listed | **Hard error** `Unknown agent "<agent>". Available agents: <list>` (plus the suffixes below) |
| list fetched, agent listed but a subagent or hidden | **Hard error** `Agent "<agent>" cannot be used for a handoff: it is a subagent or hidden agent.[ Subagents only run inside a parent session: hand off to a primary agent instead.] Available agents: <list>` (plus the suffixes below; the bracketed sentence appears only for `mode: "subagent"`) |
| client has no `app.agents` | Validation **skipped** (fail open), `debug` log. The agent is sent unvalidated |
| response `data` is not an array | Validation **skipped** (fail open), `warn` log. The agent is sent unvalidated |

`<list>` holds only valid targets, comma-separated, and reads `(none)` when there
is none (a fetched list with no valid target rejects every agent). An empty list
is retried first; see the row above. Entries without a string
`name` are ignored. Two suffixes may follow the list, always in this order:

1. ` (checked against the agents of <targetDirectory>)`, only when the target is a
   **genuinely different project** (its id differs from the caller's). An explicit
   `projectId` equal to the caller's own project adds no note and looks the agent
   up in the project's main `project.worktree`, like every scoped handoff.
2. `. Pass agent: "<name>" explicitly.` (note the period before it), only when
   the agent was **inherited** rather than passed **and** at least one valid agent
   exists. With `(none)` the hint is omitted: there is nothing to pass.

Examples: `Unknown agent "x". Available agents: build, plan` (explicit, same
project); `Unknown agent "x". Available agents: build, plan. Pass agent: "<name>"
explicitly.` (inherited); `... Available agents: build (checked against the agents
of D:\other). Pass agent: "<name>" explicitly.` (inherited, cross-project);
`... Available agents: (none)` (nothing valid, no hint).

**No orphan session from a rejected agent — when the list was fetched.** The
check runs before `session.create`, so an agent the list rejects creates nothing.
The two fail-open cases send an unvalidated agent instead: there the guarantee
does not hold, and a server-side rejection after `session.create` would leave the
created session behind (error path of step (h)).

**Verified against a live server** (opt-in live suite, probe L6, opencode
1.18.31): `session.promptAsync` with an **unknown** agent answers HTTP `204` with
no synchronous error and records **no message**; the failure surfaces only later,
as a `session.error` event (`Agent not found: "<name>". Available agents: …`).
The server therefore gives the caller no signal at send time, which is why the
agent is validated **before** `session.create`. See ADR-0005 for the observed
`app.agents` field names (`name`, `mode`, `hidden`, `native`).

The agent is sent as `body.agent` on `session.promptAsync` and echoed as `agent`
in the response.

**The sent prompt is the prompt, verbatim — plus two appended suffixes.**

```
sentPrompt = prompt                                        // no base branch resolved
           + "\n\nBase branch: " + branch                  // only when one resolved
           + "\n\n[session-manager:hop=" + hop + "/" + maxHops + "]"   // always (Phase 11a)
```

The `prompt` itself is never added to, removed from, trimmed, re-indented or
reflowed. Leading and trailing whitespace, blank lines, tabs and markdown survive
byte for byte, and `sentPrompt` always **starts with** `prompt`. The only text
the plugin ever appends is those two suffixes, in that order, with the hop marker
**always last** so it is trivial to find and strip.

**`baseBranch` resolution.** Every git call is read-only
(`src/runtime/git.ts`): `git rev-parse`, `git worktree list --porcelain`,
`git branch --show-current`. Nothing is ever created, switched, fetched or
mutated.

| `baseBranch` | Directory / repo state | Result |
| --- | --- | --- |
| given | branch exists in the target directory's repo | `sentPrompt` gets `\n\nBase branch: <branch>`, response `baseBranch: "<branch>"` |
| given | repo reachable, branch **does not** exist | **Hard error:** `Branch "<branch>" does not exist in <directory>` — no session is created |
| given | directory is **not** a git repository | **Hard error:** `Cannot validate baseBranch "<branch>": <directory> is not a git repository, or git is not installed` — no session is created |
| given | `git` binary missing / not on PATH / timing out | Same hard error as above: the helper reports `false` for both, so the message names the two possible causes together |
| omitted | main worktree has a branch checked out | That branch is appended, exactly as if it had been passed |
| omitted | main worktree HEAD is **detached** | **Silent skip:** `sentPrompt` is the bare prompt, `baseBranch: null`, no error, one `debug` log line |
| omitted | not a git repository, or `git` unavailable, or the worktree listing cannot be parsed | **Silent skip**, same as detached HEAD |

The asymmetry is intentional: an explicit `baseBranch` is a caller promise worth
failing on, while the default is a convenience worth degrading quietly. The
`debug` line is `session_handoff: base branch unresolved (not a git repo, git
unavailable, or detached HEAD); sent prompt will not include one`.

Resolution always runs against the **target** directory — the resolved project's
main `worktree` (the current project's, or the foreign project's when an allowed
`projectId` is given; the call's own directory only in the unscoped fallback) —
and, when `baseBranch` is omitted, against that repo's **main** worktree, not a
linked one.

**Returns:**
```jsonc
{
  "instruction": "STOP NOW",
  "message": "New session ses_abc123 created on model anthropic/claude-opus-5; the prompt has been sent and work continues in that session.",
  "sessionId": "ses_abc123",          // the real id from session.create
  "sentPrompt": "Complete the authentication refactor in @src/auth/login.ts\n\nBase branch: main\n\n[session-manager:hop=1/3]",
  "title": "Auth refactor",           // echo of the `title` arg
  "model": "anthropic/claude-opus-5", // the resolved "provider/model" it was sent on
  "agent": "executor-haiku",          // the resolved agent name it was sent as
  "baseBranch": "main",               // string, or null when none resolved
  "hop": 1,                           // this handoff's hop number (Phase 11a)
  "maxHops": 3,                       // the cap in force: handoff.maxHops
  "projectId": "prj_abc",             // present only when a project scope resolved
  "unscoped": true                    // the mutually exclusive other case: the
                                      // current project could not be resolved
}
```

`projectId` is omitted from the response in the unscoped fallback, which reports
`unscoped: true` instead — the session is then created in the current directory
(see [Unresolvable current project](#unresolvable-current-project--the-fallback-is-not-a-permission)).
Errors return `{ error }` and nothing else.

**Behaviour** — each step aborts the whole call with `{ error }` and leaves the
steps after it unexecuted:

1. **(a) Project scope.** A denied or unknown `projectId` fails the call before
   any settings, history, model, git or SDK work happens — a denied scope must
   never read a history or spend anything. Whenever the scope resolves to a
   project (no `projectId`, the caller's own, or an **allowed** one of a
   **different** project, decided by id, see above), that project's main
   `project.worktree` becomes the target directory (the SDK has no `projectId`
   parameter on `session.create`; `query.directory` is the only scoping
   mechanism), also when called from a linked worktree (the caller's own spelling
   is kept when it already is the main worktree). An empty `worktree`, a
   filesystem-root `worktree` or a main worktree missing on disk is a hard error
   (see the error table) and nothing is created. In the unscoped fallback the
   call's directory is kept.
2. **(b) Hop cap.** `loadSettings(<caller's directory>)` → `handoff.maxHops`.
   The **caller's** cap, even for a cross-project handoff.
   `handoff.maxHops === 0` refuses **here**, before any history is read, so a
   disabled handoff costs nothing at all.
3. **(b2) Agent input.** `agent` is trimmed, or the caller's agent is read from
   `ToolContext.agent`. An empty/whitespace-only explicit value and an
   unresolvable caller agent are hard errors. Pure input check, no SDK call, and
   it runs **before** the history read.
4. **(c) History.** `session.messages({ path: { id: context.sessionID } })`,
   read **once** and reused by both (d) and (e). A throw or an `{ error }`
   payload is a hard error — always, `model` argument or not.
5. **(d) Hop check.** `scanHighestHop(messages)` → `currentHop`;
   `newHop = currentHop + 1`; refused when `newHop > maxHops`. Nothing has been
   created or sent at this point, and git has not been touched.
6. **(e) Model.** `model` is validated, or the caller's model is resolved from
   the history fetched in (c), per the table above. An unresolvable model is a
   hard error: nothing is created.
7. **(e2) Agent validation.** The agent is checked against
   `client.app.agents({ query: { directory: targetDirectory } })`, per the
   **Agent resolution** tables above. It must be a valid handoff target (listed,
   not a subagent, not hidden), for an inherited agent as well as an explicit one.
   A lookup that throws or answers `{ error }` **fails closed** with a hard error.
   Validation is skipped (fail open) only when the client has no `app.agents` or
   the response carries no agent list. Nothing is created at this point.
8. **(f) `baseBranch`.** Resolved per the table above, against the **target**
   directory. A hard error here creates nothing and sends nothing.
9. **(g) `session.create({ body: { title }, query: { directory } })`** — a real,
   brand-new, EMPTY session. No `parentID`; never `session.fork`, which would
   copy this session's history.
10. **(h) `session.promptAsync({ path: { id }, body: { model, agent, parts: [{ type: "text", text: sentPrompt }] }, query: { directory } })`**
    — sends the prompt, hop marker included. `POST /session/{id}/prompt_async`
    answers `204` with no body and returns immediately, so this tool does not
    block for the new session's turn. `query.directory` repeats the value used in
    step (g): it is the same instance selector, so on a cross-project handoff a
    missing directory would address the prompt at the wrong project. Both `model`
    and `agent` are sent: the new session runs on the resolved model and agent.
11. If step (h) fails, the created session is reported and **not** deleted: the
    error names its id and states the prompt was not sent. No success keys are
    returned alongside it.

**Status:** implemented (Phase 4a, prompt sending 4b, hop cap 11a). Covered by
`tests/tools/session-handoff.test.ts` (schema, verbatim sent prompt, model
resolution, agent resolution and validation (inheritance, explicit override,
subagent / hidden rejection, fail-closed lookup, the two fail-open cases, the
error-string suffix order), the order of operations, `promptAsync` failures, the whole
`baseBranch` table against a mocked `runtime/git`, scoping, and the whole hop
cap: the depth walk, the marker scan, `maxHops` 0 / 1 / 5 / 10, a malformed
config, unusable `maxHops` values, and the cross-project caller-cap rule),
`tests/runtime/settings.test.ts` (`handoff.maxHops` merge and fallbacks) and
`tests/runtime/git.test.ts` (the git helpers against throwaway repositories).
(V1 note: `tests/tools/session-handoff.test.ts` and `tests/live/**` were removed in
the V2 port, TODO.md I3; the V2 handoff tests are `tests/v2/tools-handoff.test.ts`
and `tests/runtime/handoff-policy*.test.ts`.)
The agent behaviour was additionally exercised against a **real** `opencode serve`
by the opt-in live suite, `tests/live/session-handoff.test.ts`
(`OPENCODE_LIVE=1 pnpm test:live`; not part of `pnpm test`): the `app.agents`
field shapes, a valid primary agent, an unknown agent, a subagent and a hidden
agent, inheritance from `ToolContext.agent`, and the `promptAsync` unknown-agent
probe.

---

## Tool 4: session_archive

**Purpose:** Mark a session archived, non-destructively.

**Args:** `sessionId: string`, `reason?: string`, `projectId?: string`
(current project by default — see
[The `projectId` argument](#the-projectid-argument)).

**Returns:** `{ success: true, sessionId, archivedAt, message }`.

**Behaviour:**

1. `getSession(sessionId)` — unknown id → `Session not found: <id>`.
2. Project check — a session of another project is refused, see
   [Behaviour change 2](#behaviour-change-2--the-sessionid-scoped-tools-refuse-foreign-sessions).
3. Write a record into the plugin's JSON index, **not** into `opencode.db`
   (the database is opened read-only; see ADR-0002, D2).
4. Re-archiving an already-indexed session → `Session is already archived: <id>`.
5. A session OpenCode itself flagged (`time_archived` set) →
   `Session is already archived by OpenCode: <id>`.

**Index file:** `<project>/.opencode/session-archive.json` — `records` is a map
keyed by session id, so lookups are O(1):
```jsonc
{
  "version": 1,
  "records": {
    "ses_abc123": {
      "sessionId": "ses_abc123",
      "archivedAt": "2026-09-16T08:00:00.000Z",
      "reason": "Feature shipped"
    }
  }
}
```

The path is resolved **per call** from `ToolContext.directory`, so the index
always belongs to the project the call was made in. A **cross-project** call
(one passing `projectId`) is no exception: it still writes the calling
project's index, because the index is plugin-owned bookkeeping rather than
OpenCode session data, and `session_list` reads it the same way. Until 0.4.0
the path was pinned once at plugin init, which on Desktop funnelled every
project's archive metadata into the server's launch project.

The path can be overridden with `SESSION_MANAGER_ARCHIVE_INDEX`, which wins
over the per-call resolution.

---

## Tool 5: session_unarchive

**Purpose:** Restore a session archived by this plugin.

**Args:** `sessionId: string`, `projectId?: string` (current project by default
— see [The `projectId` argument](#the-projectid-argument)).

**Returns:** `{ success: true, sessionId, restoredAt, message }`.

**Behaviour:** unknown id → `Session not found: <id>`; a session of another
project → refused, see
[Behaviour change 2](#behaviour-change-2--the-sessionid-scoped-tools-refuse-foreign-sessions);
not archived →
`Session is not archived: <id>`; archived by OpenCode itself →
`Session was archived by OpenCode, not by this plugin: <id>. opencode.db is
read-only here, so it cannot be restored by the plugin.` Otherwise the record is
removed from the index.

---

## Tool 6: session_export

**Purpose:** Write a session transcript to disk as Markdown or JSON, and return
it.

**Args:**

| Name              | Type                   | Default      | Meaning                  |
| ----------------- | ---------------------- | ------------ | ------------------------ |
| `sessionId`       | `string`               | —            | Session to export        |
| `format`          | `"markdown" \| "json"` | `"markdown"` | Output format            |
| `includeMetadata` | `boolean`              | `true`       | Prepend session metadata |
| `projectId`       | `string?`              | current project | Project to scope to; a session of another project is refused — see [The `projectId` argument](#the-projectid-argument) |

**Returns:** `{ success: true, sessionId, format, path, content }` — `content` is
the rendered document as a string, `path` the **absolute** path of the file just
written. The bytes on disk are exactly `content`, UTF-8.

### Where it writes (Phase 5a)

The directory is `resolveExportDirectory(loadSettings(<projectDir>), <projectDir>)`:

| Input | Value |
| --- | --- |
| Setting | `export.directory` in the plugin settings (V1: `session-manager.jsonc`; V2: `opencode.jsonc` `plugins[].options`), default `.opencode/exports` |
| Relative setting | Resolved against `<projectDir>`, never against the process cwd |
| Absolute setting | V1: used verbatim. **V2: ignored with a warning (from every tier); the value must be relative and inside the project** |
| `<projectDir>` | V1: the current project's directory — **or**, when an allowed cross-project `projectId` is passed, that project's own `worktree`, whose `.opencode/session-manager.jsonc` was consulted. **V2: always the caller's project and the caller's settings, also for a session of another project; the write refuses a symlink or junction below the project root.** |

The directory is created **recursively** if it does not exist. The plugin never
touches `.gitignore` — see [README — Configuration](../README.md#configuration-optional).

### Filename

```
<sanitizedSessionId>-<YYYYMMDDTHHmmssZ>.<md|json>
```

- `sanitizedSessionId` — every character outside `[A-Za-z0-9._-]` is replaced by
  `_`. This is the **path-traversal guard**: `/`, `\` and `:` cannot survive, so
  the name has no path separator and the file can never land outside the export
  directory, whatever the session id contains.
- The timestamp is UTC, second resolution.
- **Collisions never overwrite.** Two exports inside the same second — or two
  different session ids that sanitize to the same string — take `-1`, `-2`, …
  before the extension (`ses_abc-20260928T101500Z-1.md`). The file is opened
  with `wx`, so the check and the create are the same syscall. After 100
  attempts the write fails instead of clobbering.

### Failure modes

All are returned as `{ success: false, error }`, with no `path` and no `content`:

| Cause | Message |
| --- | --- |
| Unknown session | `Session not found: <id>` |
| Session of another project | The scope message in [Behaviour change 2](#behaviour-change-2--the-sessionid-scoped-tools-refuse-foreign-sessions) — checked **before** any directory or file is created |
| Project directory unresolvable | `Project directory unavailable for export` |
| Directory cannot be created | `Failed to create export directory <dir>: <reason>` |
| File cannot be written | `Failed to write export to <path>: <reason>` — including the 100th `-N` collision attempt |

A failed export leaves nothing behind: the write is a single `writeFileSync`, so
there is no partial file, and a failed `mkdir` creates no directory.

**Markdown shape:**

```markdown
---
# Nightly execution plan
**Session ID:** `ses_abc123`
**Created:** 2026-09-15T10:30:00.000Z
**Updated:** 2026-09-15T14:45:00.000Z
**Messages:** 47
**Tokens:** 12500
---

**User**

Please implement the sqlite driver

**Assistant**

Done: driver added
with a node:sqlite fallback
```

With `includeMetadata: false` the output starts directly at `**User**`.

**JSON shape:**

```jsonc
{
  "metadata": { "id", "title", "created", "updated", "archived", "messageCount", "tokens" },
  "messages": [ { "role": "user", "content": "…", "created": "…" } ]
}
```

Cost is only included when the internal `includeCost` option is set; the tool
does not expose it yet.

---

## Tool 7: session_analyze

**Purpose:** Report session metrics.

**Args:** `sessionId: string`, `projectId?: string` (current project by default;
a session of another project is refused — see
[The `projectId` argument](#the-projectid-argument)).

**Returns:**

```jsonc
{
  "success": true,
  "sessionId": "ses_abc123",
  "totalMessages": 47,
  "tokens": {
    "total": 350,        // input + output + reasoning
    "input": 100,
    "output": 200,
    "reasoning": 50,
    "cacheRead": 10,
    "cacheWrite": 5
  },
  "cost": "$1.2345",
  "toolCalls": 2,
  "toolsUsed": ["bash", "edit"],          // sorted, distinct
  "parts": { "text": 3, "tool": 2, "reasoning": 1 },
  "durationMs": 60000,                    // last message time - first message time
  "formattedReport": "…human-readable block…"
}
```

**Behaviour:** every number is **read**, never estimated. Cost and token counts
come straight from the `session` row (`cost`, `tokens_input`, `tokens_output`,
`tokens_reasoning`, `tokens_cache_read`, `tokens_cache_write`). Tool calls are
the parts whose `$.type` is `tool`; `toolsUsed` reads `$.tool` from those parts.
`parts` is the full `$.type` histogram. There is no price table in this plugin.

---

## Tool 8: session_read_transcript

**Purpose:** Fetch a linear transcript for an agent to review.

**Args:**

| Name        | Type       | Default | Meaning                                    |
| ----------- | ---------- | ------- | ------------------------------------------ |
| `sessionId` | `string`   | —       | Session to read                            |
| `offset`    | `int >= 0` | —       | 0-based index of the first message to return. Its presence switches what `limit` means (see below). |
| `limit`     | `int > 0`  | —       | Window size                                |
| `projectId` | `string?`  | current project | Project to scope to; a session of another project is refused — see [The `projectId` argument](#the-projectid-argument) |

Neither `offset` nor `limit` has a default: "omitted" is a distinct, meaningful
state. `offset` rejects negative and fractional values, `limit` rejects `0` and
below — zod refuses the call before `execute` runs.

**Returns:**
`{ success: true, sessionId, totalMessages, offset, messageCount, transcript }`.

| Field | Meaning |
| --- | --- |
| `totalMessages` | The session's message count **before** slicing — the same number in every mode, so a caller can page without a second call |
| `offset` | The offset actually applied; `0` when the argument was omitted |
| `messageCount` | Messages in `transcript` (after slicing) |

### The two pagination modes (Phase 5a)

| Call | Returned slice |
| --- | --- |
| no `offset`, no `limit` | everything |
| no `offset`, `limit: N` | the **LAST** N messages (`slice(-N)`) — the legacy behaviour, unchanged |
| `offset: K`, no `limit` | messages `K` to the end (`slice(K)`) |
| `offset: K`, `limit: N` | exactly `slice(K, K + N)` — the next N from `K` |

So `limit: 2` alone is the tail, `offset: 0, limit: 2` is the head. Passing
`offset` is the only thing that switches modes; there is no flag.

An out-of-range `offset` (equal to or greater than `totalMessages`) is **not** an
error: the call returns `success: true`, `messageCount: 0`, `transcript: ""`, the
correct `totalMessages`, and echoes the `offset` it was given. A window running
past the end is clamped by `Array.slice` and returns what remains.

The transcript is messages joined by `\n\n---\n\n`, each rendered as
`[USER]\n<text>` / `[ASSISTANT]\n<text>`. A message's text is the `\n`-joined
text parts of that message, in `part.id` order.

---

## Tool 9: session_delete

**Purpose:** Permanently remove a session.

**Args:** `sessionId: string`, `force: boolean` (default `false`),
`projectId?: string` (current project by default; a session of another project
is refused — see [The `projectId` argument](#the-projectid-argument)).

**Returns:** `{ success: true, sessionId, message }` — `message` is
`Session <sessionId> deleted`.

**Status: implemented.** The deletion is real and irreversible. `opencode.db`
stays **read-only** in this plugin (ADR-0002, D2), so the row is not deleted
here: the tool calls the SDK's `client.session.delete({ path: { id } })` and lets
OpenCode itself perform the write.

**Behaviour, in order:**

1. `getSession(sessionId)` — unknown id → `Session not found: <id>`.
2. Project scope, then the foreign-session check — see
   [Behaviour change 2](#behaviour-change-2--the-sessionid-scoped-tools-refuse-foreign-sessions).
3. **`force` is enforced.** Anything other than `force: true` aborts with
   `Refusing to delete <id>: pass force:true to confirm permanent deletion`,
   before any SDK call. The default is `false`, so a bare
   `session_delete(sessionId)` never deletes.
4. `SDK client unavailable: the plugin was not initialised` when no client was
   captured at init.
5. The SDK result is checked twice: a non-null `result.error` →
   `Delete rejected by OpenCode: <message>`; a `result.data` that is not exactly
   `true` → `OpenCode did not delete session <id>`. Only a literal `true`
   counts as success.
6. Success is logged at **`warn`** with the session id — deliberately, as the
   plugin's only destructive operation leaves an audit line.

---

## Tool 10: session_get_current_id

**Purpose:** Return the session ID of the session the agent is currently
running in.

**Args:** none.

**Returns:**
```jsonc
{
  "sessionId": "ses_abc123"
}
```

**Behaviour:** the ID comes straight from the SDK's `ToolContext` — the second
argument every tool's `execute` receives (`context.sessionID`) — never from an
environment variable and never from a separate SDK call. Confirmed from
`@opencode-ai/plugin`'s `dist/tool.d.ts`. Errors return `{ error }`, matching
the file's convention, though this tool can basically never fail.

**Status:** implemented (IMPL3).

---

## Tool 11: session_list_projects

**Purpose:** List every project OpenCode knows about, with each project's last
activity — the lookup table for the `projectId` argument of the other tools.

**Args:** there is deliberately no `projectId` — the tool is cross-project by
definition — but it does page and filter:

| Name | Type | Default | Meaning |
| --- | --- | --- | --- |
| `limit` | `int > 0` | `50` | Maximum projects returned |
| `offset` | `int >= 0` | `0` | Projects to skip, for pagination |
| `pathContains` | `string?` | — | Case-insensitive **substring** match against the project path (`project.worktree`) |

The page defaults exist because an unpaged listing is a real hazard: a
long-lived install accumulates a project row per directory OpenCode ever opened,
including throwaway temp worktrees, and a live call returned 663 projects
(~86 KB), which blows the tool-output budget. Use `pathContains` to cut the
noise, then `limit`/`offset` to walk what is left.

**Gating:** fully gated, with no "current project" fallback. It returns data
only when **both** `crossProject.enabled` **and**
`crossProject.tools.session_list_projects` are `true`, read from the **calling**
project's `session-manager.jsonc` (V1; this tool is dropped in V2). Its per-tool flag is the only one that ships
as `true` (see `DEFAULT_TOOL_FLAGS` in `src/runtime/settings.ts`), so in practice
turning on `crossProject.enabled` is enough — but either switch alone denies.

**Returns:**

```jsonc
{
  "success": true,
  "projects": [
    {
      "id": "prj_abc123",
      "path": "C:\\Projects\\AI\\opencode-session-manager", // project.worktree
      "lastActivity": 1758000000000                         // epoch ms, or null
    }
  ],
  "total": 63,                       // projects MATCHING pathContains, before limit/offset
  "truncated": true,                 // offset + limit < total: more pages remain
  "currentProjectId": "prj_abc123"   // null when the calling directory matches no project
}
```

**Behaviour:**

1. `listProjects({ limit, offset, pathContains })` — two read-only queries
   sharing one `WHERE` clause: a `SELECT COUNT(*) FROM project p` for `total`,
   then the page,
   `SELECT p.id, p.worktree, MAX(s.time_updated) AS last_activity FROM project p
   LEFT JOIN session s ON s.project_id = p.id WHERE … GROUP BY p.id
   ORDER BY last_activity DESC LIMIT ? OFFSET ?`.
2. `total` counts the rows matching `pathContains` (or every project when it is
   omitted) **before** `limit`/`offset`, so it does not change as you page.
   `truncated` is `offset + limit < total`.
3. `pathContains` is matched in SQL as
   `LOWER(p.worktree) LIKE LOWER(?) ESCAPE '\'`, with the value passed as a
   **bound parameter** — never interpolated. It is therefore injection-safe and
   wildcard-safe: a literal `%`, `_` or `\` in the value matches itself.
   Backslashes (the escape character) are doubled **before** `%` / `_` are
   escaped, so a Windows path such as `Projects\My_App` matches unmodified.
4. Ordering is **most recently active first**. `project` has no last-activity
   column of its own, so it is derived from the project's sessions. A project
   with no sessions gets `lastActivity: null` and sorts **last** (SQLite already
   puts NULLs last under `DESC`).
5. `path` is `project.worktree` verbatim, exactly as OpenCode stored it.
6. `currentProjectId` is resolved by matching the **calling invocation's**
   directory against `project.worktree`, then against `project.sandboxes`
   (linked git worktrees), path-normalized (absolute, trailing separator
   stripped, case-insensitive) so Windows separator/case differences do not
   cause a miss. See [Linked git worktrees](#project-scope-and-settings).

**Error shape:** `{ success: false, error }`, with no `projects` key. When the
gate refuses, `error` is the canonical denial message:

```
Cross-project access is disabled for session_list_projects. Enable
"crossProject.enabled" and "crossProject.tools.session_list_projects" in
.opencode/session-manager.jsonc (or ~/.config/opencode/session-manager.jsonc).
```

(V1 text; `session_list_projects` is dropped in V2.)

**Status:** implemented in V1 (Phase 3a); not part of the V2 port.

---

## Error handling

Tools return errors as JSON rather than throwing:

- `session_list` → `{ error, sessions: [], total: 0 }`
- `session_search` → `{ error, sessions: [], query }`
- `session_handoff` → `{ error }`
- `session_get_current_id` → `{ error }`
- all others (including `session_list_projects`) → `{ success: false, error }`

`error` is a human-readable message string; there is no error-code enum. Common
messages:

| Message                                                                                                         | Cause                                       |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `Session not found: <id>`                                                                                       | Unknown session id                          |
| `Session is already archived: <id>`                                                                             | Already in the plugin index                 |
| `Session is already archived by OpenCode: <id>`                                                                 | `time_archived` set in the DB               |
| `Session is not archived: <id>`                                                                                 | Unarchive on an active session              |
| `OpenCode database not found. Tried: …`                                                                         | Every probe path missing; set `OPENCODE_DB` |
| `OpenCode database schema at <path> is not compatible with this plugin (missing tables: …; missing columns: …)` | The drift guard fired at init               |
| `Failed to <action>: <sqlite message>`                                                                          | Any query error, also logged at `error`     |
| `Invalid <arg> "<value>": expected an ISO 8601 date or date-time string naming a REAL calendar date (e.g. "2026-09-01", "2026-09-01T10:00:00Z" or "2026-09-01T10:00:00+02:00"). The date and the time must be separated by "T", never a space, a value with no timezone designator is read as UTC, and an out-of-range calendar date such as "2026-02-30" or "2026-04-31" is rejected, never rolled into the next month.` | A `createdAfter` / `createdBefore` / `updatedAfter` / `updatedBefore` value that is not strict ISO 8601, or whose calendar date does not exist (`session_list`, `session_search`). Raised **before** any query — see [Date-range filtering](#date-range-filtering) |
| `Cross-project access is disabled for <tool>. Enable "crossProject.enabled" and "crossProject.tools.<tool>" …`   | A foreign `projectId`, or `session_list_projects`, with the gate closed |
| `Unknown project id: <id>`                                                                                      | Access granted, but no `project` row has that id |
| `Failed to verify project id <id>: <message>`                                                                   | Access granted, but the `project` lookup itself failed |
| `Refusing to delete <id>: pass force:true to confirm permanent deletion`                                        | `session_delete` called without `force: true` |
| `Delete rejected by OpenCode: <message>` / `OpenCode did not delete session <id>`                               | The SDK refused the delete, or did not confirm it with `true` |
| `Refusing session_handoff: project <id> has no worktree recorded in OpenCode's project table.` | `session_handoff` when the resolved project's `project` row exists but its `worktree` is empty. Same step and guarantees as the missing-directory error below — nothing is created. (A project id with no row at all stays `Unknown project id: <id>`.) |
| `Refusing session_handoff: project <id> has no repository worktree (resolved to filesystem root <path>).` | `session_handoff` when the resolved project's `worktree` is a filesystem root (`/`, `C:\`), e.g. OpenCode's `global` project. Same step and guarantees — nothing is created |
| `Project worktree not found on disk: <path> (project <id>); refusing to create a session in a missing directory.` | `session_handoff` when the resolved project's main `project.worktree` does not exist (or is not a directory) on disk. Raised in step (a), before the hop cap, history, git or any SDK call — nothing is created |
| `Session creation rejected by OpenCode: <message>` / `OpenCode did not return a new session id`                 | `session_handoff`'s `session.create` failed |
| `SDK client unavailable: the plugin was not initialised`                                                        | `session_delete` / `session_handoff` with no SDK client captured at init |
| `Session <id> belongs to project <a>, not the resolved scope <b>. …`                                            | A `sessionId`-scoped tool got a session from another project |
| `Refusing <tool> on session <id>: the current project could not be resolved from <directory>, …`                | A `sessionId`-scoped tool ran while the current project was unresolvable — it fails closed on any session that names an owning project |
| `Branch "<branch>" does not exist in <directory>`                                                               | `session_handoff` with a `baseBranch` that is not a local branch |
| `Cannot validate baseBranch "<branch>": <directory> is not a git repository, or git is not installed`            | `session_handoff` with a `baseBranch` in a non-repo directory, or without git |
| `Invalid model "<value>": expected "provider/model" (e.g. "anthropic/claude-opus-5"), with a non-empty provider and model on either side of the first "/"` | `session_handoff` with a `model` that is not `provider/model` — nothing is created |
| `Could not resolve the calling session's current model: no assistant message was found in this session's history (or its provider/model fields were missing). Pass model: "provider/model" explicitly (e.g. "anthropic/claude-opus-5").` | `session_handoff` without `model`, when the caller's model cannot be read — nothing is created |
| `Invalid agent "<value>": expected a non-empty agent name` | `session_handoff` with an explicit `agent` that is empty or whitespace-only — nothing is created |
| `Could not resolve the calling session's current agent. Pass agent: "<name>" explicitly.` | `session_handoff` without `agent`, when the caller's agent cannot be read from `ToolContext.agent` — nothing is created |
| `Unknown agent "<name>". Available agents: <list>[ (checked against the agents of <targetDirectory>)][. Pass agent: "<name>" explicitly.]` | `session_handoff` with an agent (explicit or inherited) that is not in the target project's agent list — nothing is created. Fires only when the list was fetched. `<list>` names valid targets only, or `(none)`. The bracketed suffixes appear in this order: the cross-project note only when the target project's id differs from the caller's, then the hint (with a period before it) only when the agent was inherited and `<list>` is not `(none)` |
| `Agent "<name>" cannot be used for a handoff: it is a subagent or hidden agent.[ Subagents only run inside a parent session: hand off to a primary agent instead.] Available agents: <list>[ (checked against the agents of <targetDirectory>)][. Pass agent: "<name>" explicitly.]` | `session_handoff` with an agent (explicit or inherited) that is listed but has `mode: "subagent"` or `hidden: true` — nothing is created. The bracketed sentence after the reason appears only for `mode: "subagent"`. Same list and suffix rules as `Unknown agent` |
| `Could not verify agent "<name>": agent lookup failed (<detail>).` | `session_handoff`'s `client.app.agents` lookup threw, rejected, or answered `{ error }` — fail closed, nothing is created. Not raised when the client has no `app.agents` or the response has no agent list (validation is skipped there) |
| `Could not verify agent "<name>": the agent list for <targetDirectory> is empty after 8 attempts. The location may not be loaded yet; retry the handoff in a few seconds.` | `session_handoff`'s agent list stayed empty after 8 lookups, 500 ms apart (a cold location loads in stages; at most 3.5 s added). A list that is non-empty but lacks the agent is retried the same way and then gives `Unknown agent` above, so a typo costs up to 3.5 s. Nothing is created. A thrown lookup error is not retried and gives the row above instead |
| `Session <id> was created, but sending the prompt failed: <detail>`                                              | `session_handoff`'s `session.promptAsync` threw. The session exists and is **not** deleted |
| `Session <id> was created, but the prompt was rejected by OpenCode: <detail>`                                    | `session_handoff`'s `session.promptAsync` answered with an error. The session exists and is **not** deleted |
| `Refusing session_handoff: handoff is disabled because handoff.maxHops is 0 in session-manager.jsonc.` (V2 text: `... in the opencode.jsonc plugins[].options.`) | `handoff.maxHops` is `0` (Phase 11a). Raised in step (b), **before** any history is read — nothing is read, created or sent |
| `Refusing session_handoff: this session is already <currentHop> handoff hop(s) deep and handoff.maxHops is <maxHops>. Raise handoff.maxHops in .opencode/session-manager.jsonc (or the global ~/.config/opencode/session-manager.jsonc) if a longer chain is intentional.` (V2 text: `... Raise handoff.maxHops in the opencode.jsonc plugins[].options ...`) | The hop cap fired in step (d): the highest marker in the caller's history is `<currentHop>` and one more hop would exceed the cap. Nothing is created or sent, git is not touched |
| `Refusing session_handoff: could not read this session's message history to determine the handoff depth: <detail>` | `session.messages` **threw** in step (c). Fatal even with an explicit `model`, because the hop depth would be unknown |
| `Refusing session_handoff: OpenCode rejected the message-history lookup needed to determine the handoff depth: <detail>` | `session.messages` answered with an `{ error }` payload in step (c) (`<detail>` via `describeSdkError`). Fatal even with an explicit `model`, for the same reason |

Every failure is also emitted through the logger (below) before being returned.

---

## Configuration

### `.opencode/session-manager.jsonc` (V1 only)

> **V2:** this file is no longer read. The same keys now live in `opencode.jsonc`
> under `plugins[]` → `opencode-session-manager` → `options`, in the `permissions`
> and `policies` sections, read from the admin file, the global file and two
> project files (ADR 0009). `logLevel`
> and `logFile` are read from the same files in V2. See
> [README — Configuration](../README.md#configuration-optional). The rest of this
> section describes V1.

Optional, read at plugin init from the project directory. JSONC (comments
allowed). Unknown keys are ignored; a malformed file is ignored rather than fatal.

`logLevel` and `logFile` are read by the logger (`readLoggerConfig` in
`src/runtime/logger.ts`), which consults the **project** file only — unlike
`crossProject` / `export` / `handoff`, they are **not** merged from
`~/.config/opencode/session-manager.jsonc`. Use `SESSION_MANAGER_LOG_LEVEL` for a
machine-wide level.

`handoff.maxHops` caps how deep a `session_handoff` chain may go:

```jsonc
{
  "handoff": {
    // Maximum handoff chain DEPTH. A non-negative integer.
    // 3 (the default) allows A -> B -> C -> D and refuses the next one.
    // 0 disables session_handoff entirely, refusing before it reads anything.
    // The CALLING project's value is the one enforced, even on a cross-project
    // handoff. An out-of-range value (negative, fractional) or a non-number is
    // discarded and the default 3 applies — a broken value can never widen the
    // cap, and never means "no cap".
    "maxHops": 3
  }
}
```

See [The hop cap (Phase 11a)](#the-hop-cap-phase-11a) for the marker format and
the scan.

```jsonc
{
  // Minimum level emitted. One of: "error" | "warn" | "info" | "debug".
  // Default: "info". An unrecognised value falls back to "info".
  "logLevel": "debug",

  // Optional extra append-only file sink. Off by default.
  // `true`   -> <home>/.local/share/opencode/log/session-manager.log
  // "<path>" -> used verbatim; `~` is NOT expanded, so give an absolute path.
  // Parent directories are created on first write.
  "logFile": true
}
```

The same file also carried the `crossProject` and `export` settings — see
[Project scope and settings](#project-scope-and-settings) above and
[README — Configuration](../README.md#configuration-optional) for the V2 rules. In V1 a global
`~/.config/opencode/session-manager.jsonc` was merged in as well, with the project
file winning per key (V2: `permissions` later tier wins, `policies` stricter wins).

### Environment variables

| Variable                        | Effect                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------ |
| `OPENCODE_DB`                   | V1 only, no effect in V2: first candidate in the DB path probe (ADR-0002, D4) |
| `XDG_DATA_HOME`                 | V1 only, no effect in V2: third candidate, `$XDG_DATA_HOME/opencode/opencode.db` |
| `SESSION_MANAGER_LOG_LEVEL`     | Overrides `logLevel`; env wins over the config file (V1 and V2)                |
| `SESSION_MANAGER_ARCHIVE_INDEX` | V1 only, no effect in V2: overrides the archive index path                     |

V2 reads none of `OPENCODE_DB`, `XDG_DATA_HOME` or
`SESSION_MANAGER_ARCHIVE_INDEX` (no database access, no archive tools); the V2
log path is `os.homedir()` based, see [README — Logs](../README.md#logs).

### Logging

The primary sink is OpenCode's own log, written through the plugin client:

```ts
client.app.log({ body: { service: "session-manager", level, message, extra } });
```

It is fire-and-forget — the plugin never awaits it and never fails because of it.
When no client is available (module init, tests) the logger falls back to
**stderr**, never stdout. Values in `message` and in string `extra` fields are
truncated to 200 characters; transcript bodies, tokens and credentials are never
logged.

To read the logs:

```bash
opencode --print-logs --log-level DEBUG          # stream to stderr
rg "service=session-manager" ~/.local/share/opencode/log/opencode.log
```

---

## Notes on implementation

1. **Search:** OpenCode's schema has no FTS table, so the default (non-regex)
   path is an indexed `LIKE` over `session.title` and `part` text, scoped by
   the `scope` arg (`title`/`content`/`both`, default `both`). `regex: true`
   switches to JS `RegExp` matching over fetched candidates instead of SQL
   `LIKE` (no portable SQLite `REGEXP` operator across `better-sqlite3`,
   `bun:sqlite` and `node:sqlite`) — see Tool 2 (IMPL4). `fuzzy` remains a reserved argument,
   not yet implemented.
2. **Metrics:** read from the `session` row. The plugin never estimates tokens
   from message length and never applies a price table.
3. **Archive metadata:** a single JSON file, `.opencode/session-archive.json`,
   not one file per session.
4. **Handoff:** no template and no LLM summarisation — the caller's `prompt` is
   the sent text, verbatim, plus at most one `Base branch:` line and always one
   trailing `[session-manager:hop=N/MAX]` marker. The session is
   really created (`session.create`) and the prompt is really sent
   (`session.promptAsync`, fire-and-forget: `204`, no body), on the resolved
   `model` and `agent`, both inherited from the caller unless passed (ADR-0005). Chain
   depth is capped by `handoff.maxHops` (default 3), enforced from the marker
   scanned out of the caller's history — see
   [The hop cap](#the-hop-cap-phase-11a).
5. **DB path:** probed, not branched on platform —
   `$OPENCODE_DB` → `~/.local/share/opencode/opencode.db` →
   `$XDG_DATA_HOME/opencode/opencode.db` → `%APPDATA%/ai.opencode.desktop/opencode.db`.
   The last candidate does not exist on a real Windows install; both the Windows
   CLI and Desktop use the second one.
