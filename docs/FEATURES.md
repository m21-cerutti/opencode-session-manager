# Session Management Features — Comparison Matrix

> **V1 Feature Matrix (stale).** This document rates the V1 line and the public ecosystem as of 2026-09. The V2 port updates are tracked in TODO.md I10. For current V2 feature coverage, see [README.md § Feature coverage](../README.md#feature-coverage).

Detailed breakdown of what each public solution provides. See `research_opencode_session_management.md` for full analysis (stars, forks, downloads, gaps).

**V2: `session_permissions` (new feature)**
- Report permission decisions (allowed, asked, denied, interrupted, failed) within the transcript window since the last compaction; streaming and running transcript-only calls produce no record
- Read from a hybrid recorder (plugin-side event stream persisted to JSONL) and transcript data; consumers should treat failed rows as real tool failures, not permission denials
- Flag incomplete data with `partial: true` and reasons (recorder late/missing, file trimmed, call has no record, compaction cut window, times unknown)
- Resources stored plaintext (200 chars truncated); `sessionId` validated `^ses_[A-Za-z0-9]+$`
- Cross-project access opt-in: `crossProject.tools.session_permissions` (default false)
- See [ADR 0008](adr/0008_session_permissions.md#decision) for partial flag reasons and merge rules

## Features Wanted — Coverage Matrix

| Feature | opencode-handoff | opencode-history-search | opencode-convodump | opencode-chat-export | opencode-telemetry | Archive-Session-Manager | OpenCode Session Manager (GUI) | @enerjizeit/opencode-session-manager | opencode-mcp | opencode-telescope | opencode-obsidian-export |
|---------|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **Prepare session for later work** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ |
| **Read/search sessions** (keyword, regex, fuzzy) | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ | ✅ | ❌ | ✅ | ✅ | ❌ |
| **Export transcripts** (Markdown, JSON, formatted) | ✅* | ❌ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ |
| **Archive sessions** (move to archive, restore) | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ |
| **Delete sessions** (permanent removal) | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ |
| **Analyze old sessions** (tokens, cost, tool calls) | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ |
| **Date/role filtering** | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ |
| **Global cross-project view** | ❌ | ✅ | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ | ❌ | ❌ |
| **Zero-config auto-export** | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **CLI interface** | ❌ | ✅ | ❌ | ✅ | ✅ | ✅ | ❌ | ❌ | ✅ | ❌ | ❌ |
| **Web/GUI interface** | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ❌ | ❌ | ❌ | ❌ |
| **Natural-language tools** | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ✅ | ❌ | ❌ |

`*` = via `read_session` tool; `--` = not applicable

**This plugin is not a column above** — the matrix rates the *public ecosystem*.
Its own coverage is in [README.md § Feature coverage](../README.md#feature-coverage).
One row needs splitting when read against this plugin: **"Date/role filtering"**
bundles two features that shipped separately here. Date filtering is
implemented; **message-author (role) filtering is not provided** — see
[Date filtering](#date-filtering) and
[Message-author (role) filtering](#message-author-role-filtering) below.

---

## This plugin — project scoping (Phase 3a, V1 line)

> V1 description. For V2 the settings moved from `session-manager.jsonc` to `opencode.jsonc` `plugins[].options` (`permissions` defaults and `policies` floors, plus an admin tier), `session_list_projects` is dropped, and `session_handoff` / `session_notify` gained a receiver-side policy: see [README, Configuration](../README.md#configuration-optional), [Security](../README.md#security) and [handoff_permission_matrix.md](handoff_permission_matrix.md).

The matrix above rates "Global cross-project view" as a binary. In practice the
ecosystem splits into two camps: tools that only ever see the current project,
and tools that silently see **everything** (Archive-Session-Manager,
opencode-history-search, the GUI). Neither is what you want when an agent is
driving: the first cannot answer "what did I do in the other repo?", the second
lets a stray `session_delete` hit a project you were not working in.

This plugin implements a third option — **scoped by default, cross-project on
explicit opt-in, per tool**:

| Aspect | Behaviour |
|---|---|
| Default scope | The current project — the directory of the **calling tool invocation** (`ToolContext.directory`, read per call, never the directory the plugin was loaded in), resolved by matching it against `project.worktree`, then against `project.sandboxes`, so a linked git worktree resolves to its repository's project and gets same-project access ([ADR-0004](adr/0004_cross_project_permission_model.md#correction--linked-worktrees-2026-10-05)) |
| Selecting another project | The optional `projectId` argument on 9 tools |
| Granting another project | `crossProject.enabled` **and** `crossProject.tools.<tool>`; both default to `false`. V1: in `session-manager.jsonc`. **V2: in `permissions.crossProject` inside the `options` of this package's `plugins[]` entry in `opencode.jsonc` (admin, global or project file; the later tier wins, so a committed project file can grant itself); a `policies.crossProject` value in any tier is a floor that is never loosened** ([README, Configuration](../README.md#configuration-optional), [ADR 0009](adr/0009_project_receive_grants.md)) |
| Refusal | Fail-closed, with a message naming the project and both switches to flip |
| Unresolvable current project | Warns, then splits: `session_list` / `session_search` / `session_handoff` still run and mark the response `unscoped: true`; the `sessionId`-scoped tools fail closed, since no project can be proven to be the current one. The fallback is not a permission — see [ADR-0004](adr/0004_cross_project_permission_model.md#correction--the-fallback-was-fail-open-2026-09-28) |

So `session_search` no longer leaks another repo's conversations by accident,
and `session_delete` cannot reach outside the current project unless you turned
its flag on yourself.

### New tool: `session_list_projects`

The discovery half of the feature: it returns the projects OpenCode knows about
as `{ id, path, lastActivity }`, most recently active first (projects with no
sessions last, `lastActivity: null`), plus `currentProjectId`, `total` and
`truncated`. It is the source of the ids every `projectId` argument expects.

It **pages**, at 50 projects by default (`limit` / `offset`), and takes an
optional `pathContains` substring filter: a machine that has opened hundreds of
directories has a project row for each, temp worktrees included, and one live
call returned 663 projects (~86 KB), over the tool-output budget. `total` is the
count of matching projects *before* pagination, so it stays stable while you
page.

Because it is cross-project by definition it has no "current project" fallback:
it is gated outright, and its per-tool flag is the only one that ships as
`true` — so enabling `crossProject.enabled` is enough to turn it on, and either
switch alone still denies.

Full argument tables, response shapes and exact error strings:
[TOOL_SPEC.md](TOOL_SPEC.md#project-scope-and-settings). The decision itself,
including the four alternatives that were rejected:
[ADR-0004](adr/0004_cross_project_permission_model.md).

---

## Solution Profiles

### opencode-handoff (joshuadavidthomas) — 167★ / 1,511 dl/mo

**Best for:** Preparing a session for later work

- **Handoff:** `/handoff <goal>` analyzes conversation, generates continuation prompt, opens NEW session with editable draft
- **Transcript read:** ships `read_session` tool; new session can fetch full transcript of source
- **Requires:** OpenCode v1.2.15+
- **Install:** `"opencode-handoff@0.5.0"` in plugin array
- **Pros:** directly solves primary use case; lightweight; one-way cost (no archive overhead)
- **Cons:** one-way only; prompt quality depends on summarizer model; no archive/delete

### opencode-history-search (joeyism) — 118★ / 772 dl/mo

**Best for:** Searching and filtering sessions

- **Search:** keyword, regex, fuzzy, multi-term AND across all projects or current repo
- **Filters:** date ("today", "last 7 days", "2024-01"), role (user vs assistant), file-modification tracking
- **Perf:** single-term ~500ms, multi-term AND ~1s on 100k+ parts
- **Install:** plugin `"opencode-history-search"` or `npx opencode-history-search` (copies to `~/.opencode/tool/`)
- **Supports:** OpenCode v1.2+ (SQLite) and v1.1.x (JSON files)
- **Pros:** comprehensive filtering; fast; supports legacy format
- **Cons:** read-only; no export/archive; no UI, results via agent

### opencode-convodump (intellectronica) — 19★ / 196 dl/mo

**Best for:** Automatic zero-config transcript export

- **Export:** on `session.idle` writes `convos/YYYY-MM-DD-HH-mm-ss-<id>.md` with frontmatter + body
- **Format:** compact Markdown with metadata
- **Install:** `{"plugin": ["opencode-convodump"]}`
- **License:** CC0-1.0
- **Pros:** zero-config; fire-and-forget; no bulk backfill needed
- **Cons:** export-only; no filtering; no bulk backfill documented

### opencode-chat-export (jjserenity) — 9★ / PyPI

**Best for:** On-demand transcript export with rich formatting

- **Tools:** `export_current_session`, `export_session` (ID/slug), `export_recent` (default 5), `list_sessions` (default 20)
- **Format:** chronological interleaved, tool calls as `<details>`, reasoning as blockquotes, syntax-highlighted patches
- **Output dir:** `~/opencode-exports/` (configurable)
- **Install:** MCP via `pip install opencode-chat-export`; register under `mcp.*`
- **CLI:** `opencode-chat-export list | export <id> | export-all -o <dir>`
- **Pros:** rich formatting; on-demand; CLI available
- **Cons:** export-only; MCP-based; small project (12 commits)

### opencode-telemetry (agostinilabsrl) — 6★ / 307 dl/mo

**Best for:** Analyzing tokens, cost, tool usage per session

- **Tracking:** passive SQLite log (tokens, tool calls, skills, per-turn cost)
- **Aggregation:** cost rollup across orchestrator→child chains
- **Reporting:** `octm` CLI produces reports without spending model tokens
- **Privacy:** zero cloud, no message bodies stored
- **Install:** plugin `"opencode-telemetry"`
- **Pros:** passive, zero-cost reporting, cross-chain rollups
- **Cons:** analytics-only; no archive/delete/export; very new/low adoption

### Archive-Session-Manager (OllyJohnston) — 2★

**Best for:** Archive/unarchive/delete operations

- **Commands:** `/archive_list`, `/archive_search <query>`, `/archive_view <id>`, `/archive_unarchive <id> --confirm`, `/archive_delete <id> --confirm`
- **Scope:** global view across all workspaces
- **Implementation:** Python bridge + direct SQLite (10s busy timeout)
- **Install:** register folder path in plugin array
- **Requirements:** Python in PATH, **TUI build only** (not Desktop), **CMD not PowerShell on Windows**
- **Pros:** only tool with full archive CRUD
- **Cons:** TUI-only; requires Python; PowerShell issues on Windows; low adoption (2★)

### OpenCode Session Manager GUI (WillyWillsMedia) — 2★

**Best for:** Visual session management (archive, delete, search)

- **Interface:** web UI at `http://localhost:8765`
- **Features:** browse/rename/delete, drag & drop between projects, Ctrl+Z undo, global + preview search, Check&Repair, Orphan Scanner
- **Themes:** 4 options (Default, Glitch, Midnight, Forest)
- **Install:** `uvx --from git+https://github.com/Wil363666/OpenCode-Session-Manager opencode-session-manager` (no clone needed)
- **Pros:** visual, separate from agent loop, drag & drop
- **Cons:** web server on `:8765`, outside agent workflow, 11 commits only

### @enerjizeit/opencode-session-manager — 0★ / 269 dl/mo

**Best for:** Natural-language session management with auto-cleanup

- **Tools:** natural-language `sm_*` tools (no slash commands)
- **Features:** pin/unpin, Pinned Guarantee (auto-restore on recovery), backup (one or all pinned), restore, auto-cleanup, retention config
- **Hooks:** `session.idle` (auto-cleanup + retention, 1h debounce), `session.deleted` (clean pinned list)
- **CLI:** CLI-first, no direct SQL
- **Install:** npm `@enerjizeit/opencode-session-manager`
- **Upgrades:** requires `rm -rf ~/.cache/opencode/packages/@enerjizeit/opencode-session-manager*` then restart
- **Pros:** natural language, auto-cleanup with guarantees, versioning, pairs with opencode-mem
- **Cons:** 0★ (unproven), requires manual cache clear, no export

### opencode-mcp (AlaeddineMessadi) — 130★ / 89,608 dl/mo

**Best for:** Comprehensive session management from any MCP client

- **Scale:** 80 tools / 10 resources / 6 prompts; **20 session tools** (create, list, fork, share, abort, revert, permissions)
- **Scope:** works from Claude Desktop, Cursor, Zed, VS Code Copilot, Cline, etc.
- **Multi-project:** every tool accepts optional `directory` param
- **Server:** requires `opencode serve --port 4096` or `OPENCODE_AUTO_SERVE=true`
- **SDK coupling:** tested with `@opencode-ai/sdk 1.18.31`
- **Install:** `"command": ["npx", "-y", "opencode-mcp@latest"]` in mcp block
- **Pros:** largest surface; multi-client support; complete feature coverage
- **Cons:** needs running server; cannot use in same session; 89,608 downloads inflated by `npx -y` invocation

### opencode-telescope (bojackduy) — n/v★ / 1,054 dl/mo

**Best for:** Semantic search over chat history (TUI)

- **Search:** Telescope.nvim-style fuzzy **and semantic** finder
- **Scopes:** user asks, assistant replies, thoughts, patches
- **UX:** jump back to session instantly
- **Install:** plugin (TUI-only)
- **Pros:** semantic + fuzzy; fast; Telescope UX
- **Cons:** TUI-only; overlaps with opencode-history-search; stars not verified

### opencode-obsidian-export — n/v★ / 217 dl/mo

**Best for:** Export to Obsidian vault with auto-generated summaries

- **Export:** each session → `.md` with agent-generated summary (goal, highlights, files touched)
- **Trigger:** manual export tool + optional auto-export
- **Destination:** Obsidian vault folder
- **Pros:** Obsidian integration; auto-summary; manual control
- **Cons:** Obsidian required; single-purpose; stars not verified

---

## Recommended Stacks

### Minimal (npm-only, prepare + search + export)

```jsonc
{
  "plugin": [
    "opencode-handoff@0.5.0",
    "opencode-history-search",
    "opencode-convodump"
  ]
}
```

**Coverage:** 5/12 features (prepare, read, export)  
**Install time:** ~7 min  
**External deps:** none

### Full coverage (add analytics + archive)

```jsonc
{
  "plugin": [
    "opencode-handoff@0.5.0",
    "opencode-history-search",
    "opencode-convodump",
    "opencode-telemetry",
    "OpenCode-Archive-Session-Manager"
  ]
}
```

**Coverage:** 8/12 features (everything except GUI + semantic search)  
**Install time:** ~22 min  
**External deps:** Python, TUI build, CMD shell (Windows)

### Single comprehensive (opencode-mcp)

```jsonc
{
  "mcp": {
    "opencode-mcp": {
      "enabled": true,
      "command": "npx",
      "args": ["-y", "opencode-mcp@latest"]
    }
  }
}
```

**Coverage:** 7/12 features (all except auto-export, semantic search, GUI)  
**Install time:** ~10 min  
**External deps:** running `opencode serve --port 4096` in separate terminal/session  
**Caveat:** cannot use in the same OpenCode session where server is running

---

## Feature explanations

### Prepare session for later work
Open a new session and hand it a prompt to work on. Useful for: continuing work on a fresh context window, delegating a scoped task to another model.

**In this plugin (`session_handoff`, Phase 4a; sending added in 4b; hop cap in
11a):** you pass a
`title` (the new session's name) and a `prompt`, and the prompt **is** the text
that gets sent — reproduced verbatim, whitespace and markdown included, no
generated template and no LLM summarisation. `@file` references go in the prompt
itself (there is no separate `files` argument). Two suffixes are appended, in
this order: one `Base branch: <branch>` line — either the `baseBranch` you pass
(validated to already exist — never created, never checked out) or the branch
currently checked out in the project's main worktree, left out entirely outside a
git repo or on a detached HEAD — and then the hop marker described below.

The session is really created (empty, no forked history) **and the prompt is
really sent in it**, so the new session starts working immediately while this one
stops. The optional `model` argument (`"provider/model"`, e.g.
`"anthropic/claude-opus-5"`, split on the first `/`) chooses what it runs on;
omitted, the calling session's own current model is reused, read back from its
message history. The optional `agent` argument chooses what agent it runs as;
omitted, the calling session's own agent is reused. Both are checked before the
session is created — an unusable `model`, an unreadable caller model, an
unresolvable caller agent, an agent missing from the target project's list, or a
subagent or hidden agent all abort the call before anything is created. The agent
lookup **fails closed**: an error there refuses the handoff, and validation is
skipped only when the client has no agent endpoint or the answer has no agent list
(then an unvalidated agent is sent). A subagent caller that omits `agent` gets a
hard error and must pass a primary agent explicitly. A rejected agent's error
lists the valid ones (`Available agents: a, b`, or `(none)`); for an inherited
agent it ends with a hint to pass `agent` explicitly (omitted when nothing valid
exists), and it names the target directory (`checked against the agents of …`)
only when the target is a genuinely different project, decided by project id, so
an explicit `projectId` equal to the caller's own adds no such note. An empty agent
list (a cold location still loading) is retried first: up to 8 lookups, 500 ms
apart (at most 7 waits, 3.5 s added; a thrown lookup error is not retried). A cold
location, e.g. a fresh git worktree, loads in stages (measured live, 2026-11-20):
first an empty list, then a partial list of built-ins (`build, plan`), then the
full list with global agents such as `orchestrator`; the 2nd lookup, about 3.4 s
after the 1st, gave the full list (3.4 s is an upper bound). So a non-empty list
that lacks the agent is retried the same way (once the agent is listed, even as
subagent or hidden, there is no retry), and a genuine typo waits up to 3.5 s before
the unchanged `Unknown agent` error. If the list stays
empty, the handoff fails with `Could not verify agent "<agent>": the agent list for <dir> is empty after 8 attempts. The location may not be loaded yet; retry the handoff in a few seconds.` The new
session is created in the project's main worktree (`project.worktree`), also when
the handoff is made from a linked git worktree; a main worktree missing on disk
is refused before anything is created. The response
reports `sentPrompt`, `model`, and `agent`; if the send fails after the session
exists, the error says so and names the session instead of silently claiming
success. Design record: [ADR-0005](adr/0005_handoff_agent_inheritance.md).
The agent behaviour is also checked against a real `opencode serve` by the
opt-in live suite (`OPENCODE_LIVE=1 pnpm test:live`, `tests/live/`).

**The chain is bounded (Phase 11a).** Because the handed-off session inherits the
same tools and the same config, it can hand off again — unbounded and billable.
Every sent prompt therefore ends with `[session-manager:hop=<N>/<MAX>]`, and the
next handoff scans the calling session's history for the highest `<N>` and refuses
once one more hop would exceed **`handoff.maxHops`** (default `3`; `0` disables
handoff outright, before it reads or spends anything). The cap enforced is always
the **calling** project's, even for a cross-project handoff, and it is always the
*current* setting — the `<MAX>` inside an old marker is informational. The
response adds `hop` and `maxHops`. No competing tool in the matrix above has any
equivalent: they all hand off without a depth bound.

### Read/search sessions
Find sessions by keyword, date, role, or content. Useful for: locating a past conversation, reviewing what you did last week.

**In this plugin (`session_read_transcript`, Phase 5a):** transcripts are
paginated from either end, which is what makes a long session readable inside a
context window. `limit` alone still means the **last** N messages (the old
behaviour, untouched); adding `offset` switches it to "the next N from here", so
`offset: 0, limit: 20` walks a session forward from its start. The response
reports `totalMessages` (counted before slicing) and the applied `offset`, so an
agent can page to the end without a probe call; an offset past the end returns an
empty transcript, not an error.

Of the four axes named above, **keyword, content and date** are all supported by
`session_search` / `session_list`; **role is not** — see
[Message-author (role) filtering](#message-author-role-filtering).

### Export transcripts
Save a session's conversation to a structured file (Markdown, JSON). Useful for: archiving, sharing, analyzing outside OpenCode.

**In this plugin (`session_export`, Phase 5a):** the tool now **writes the
file**, it no longer only renders it. The document goes to `export.directory`
(default `<project>/.opencode/exports/`, created recursively; V1: an allowed
cross-project `projectId` resolved it against that project's worktree instead;
**V2: always the caller's project, and `export.directory` must be relative and
inside the project**), under `<sanitizedSessionId>-<YYYYMMDDTHHmmssZ>.<md|json>`. The absolute `path`
comes back in the response next to the unchanged `content`. Two rules matter:
the session id is sanitized into the filename, so no id can write outside the
export directory; and an existing name is never overwritten — `-1`, `-2`, … is
appended instead. No `.gitignore` entry is added on your behalf; adding
`.opencode/exports/` is left to you, deliberately.

### Archive sessions
Move sessions to an "archive" area (logical grouping, usually in the DB). Useful for: organizing, reducing clutter, keeping production sessions clean.

**In this plugin (`session_archive` / `session_unarchive`):** the archive state
lives in the plugin's own JSON index (`.opencode/session-archive.json`), never in
`opencode.db`, which is opened read-only. `session_list` treats both notions of
archived as one, so a session OpenCode itself flagged still filters correctly —
but it cannot be *un*archived by this plugin, and the tool says so instead of
failing silently. The index belongs to the project the call was made in and is
resolved per call, so two projects never share archive state; a cross-project
call writes the **calling** project's index (see `docs/TOOL_SPEC.md`).

### Delete sessions
Permanently remove a session. Useful for: cleanup, removing failed experiments, freeing storage.

**In this plugin (`session_delete`):** real, irreversible deletion, performed by
OpenCode through the SDK (`client.session.delete`) rather than by a SQL statement
— the database stays read-only here. Three guards apply: the call is refused
unless `force: true` is passed explicitly, a session outside the current project
is refused unless `crossProject.tools.session_delete` is turned on, and every
successful deletion leaves a `warn` line in the log as an audit trail.

### Analyze metrics
Report on tokens, cost, tool calls per session or across chains. Useful for: cost tracking, identifying expensive patterns, debugging model behavior.

### Date filtering
Narrow searches to a date range. Useful for: finding that bug-fix session from "last Tuesday".

**In this plugin (`session_list` / `session_search`):** four optional arguments
on both tools — `createdAfter`, `createdBefore` (on `session.time_created`) and
`updatedAfter`, `updatedBefore` (on `session.time_updated`). Bounds are
**inclusive** (`>=` / `<=`), values are **ISO 8601** (`"2026-09-01"`,
`"2026-09-01T10:00:00Z"`, `"2026-09-01T10:00:00+02:00"`), and a value carrying
**no timezone designator is read as UTC** so the same argument selects the same
sessions on every machine. A space instead of the `T` separator is **rejected**,
not reinterpreted — that is the one spelling `Date.parse` would silently have
read as host-local time. An inverted range returns an empty result rather than
an error, the bounds `AND` onto the existing project scope / `archived` filter /
pagination, and `session_list`'s `total` counts the filtered rows. Both search
paths honour them: the terms go into SQL, so the `LIKE` query and the regex
pre-filter narrow identically.

### Message-author (role) filtering
Narrow results by who initiated the message (user vs assistant). Useful for: pulling all assistant-generated messages.

**Not provided in this plugin.** It was bundled with date filtering in the
original "Date/role filtering" item and then **dropped deliberately** — not
deferred — when the date half shipped. No tool takes a `role` argument, and
none is planned. What the plugin does give you is the raw material:
`session_read_transcript` and `session_export` report each message's `role`, so
an author filter is applied to their output rather than to the query.

### Global cross-project view
See and operate on sessions from all projects, not just the current one. Useful for: fleet management, archiving across projects.

### Zero-config auto-export
Export transcripts automatically on `session.idle` without any user action. Useful for: passive audit trails, vault integration (Obsidian, Logseq).

**Not implemented in this plugin.** It registers no `session.idle` hook:
`session_export` is on-demand only. The V1 line registered no event hooks at
all; the V2 port subscribes only to permission events, for the
`session_permissions` recorder ([ADR 0008](adr/0008_session_permissions.md)),
never to session lifecycle events. Listed here because the matrix above rates
the ecosystem on it.

### CLI interface
Command-line tools or shell commands (not just agent-facing tools). Useful for: automation, scripting, headless environments.

### Web/GUI interface
Browser-based or graphical interface (not text/agent-only). Useful for: visual navigation, non-technical users.

### Natural-language tools
Agent-facing tools that understand conversational instructions. Useful for: AI-driven workflows (handoff, archive, search via prompt).
