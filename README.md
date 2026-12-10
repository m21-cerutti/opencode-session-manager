# opencode-session-manager

> **Work in progress. V2-only port, not merged, not yet run on a live OpenCode V2 host.**
> OpenCode plugin for session lifecycle management: hand work off to a new session, read, export and analyze sessions, rename, archive and unarchive, notify, delete, list and search, and report permission decisions. Thirteen tools, one runtime dependency set, no server, no database access.

This build targets **OpenCode V2 only** (`@opencode/plugin` **2.5.1**, exact pin). It is a thin, ctx-only plugin: every tool goes through the V2 plugin context (`ctx.session.*`, `ctx.agent.list`, `ctx.permission.assert`), with one exception: `session_permissions` (ADR 0008, Accepted) uses a plugin-owned JSONL store and a long-lived permission event subscription. There is no SDK client and no SQLite reader. What the 2.5.1 plugin API does not offer is reported at runtime as a **gap** and the tool fails closed.

Everything that depends on a live V2 host is marked **UNVERIFIED**. The offline suite (fake plugin context) passes; no live V2 run has happened yet. The list is in [Unverified on a live V2 host](#unverified-on-a-live-v2-host).

Design records: [ADR 0007](docs/adr/0007_v2_session_manager_port.md) (V2 port), [ADR 0008](docs/adr/0008_session_permissions.md) (permission recorder), [ADR 0009](docs/adr/0009_project_receive_grants.md) (project receive grants, `permissions` / `policies`, admin tier; Proposed), [ADR 0010](docs/adr/0010_plugin_pin_2_5_1_and_native_archive.md) (2.5.1 pin and the native archive tools; Proposed). The V1 line (SQLite based, 11 tools) stays available at the git tag `pre-v2-migration`.

Security model (who may grant what, receiver-side handoff policy, known limits): [Security](#security) and [docs/handoff_permission_matrix.md](docs/handoff_permission_matrix.md).

## Breaking changes in the V2 port

These ship in the next release (the version is not set yet; `package.json` still reads 0.3.0). Details and the commit trail: [CHANGELOG.md](CHANGELOG.md#unreleased).

| Change | What you must do |
|---|---|
| **V1 is no longer supported.** No dual export; the bundle default-exports a V2 `Plugin.define` object only. | Stay on the `pre-v2-migration` tag for OpenCode V1. |
| **13 tools, a different set than V1's 11.** `session_list_projects` is dropped (the V2 plugin context has no project domain). `session_archive` and `session_unarchive` stay, now on the native `session.update` route (ADR 0010). New: `session_notify`, `session_rename`, `session_permissions`. | Stop calling `session_list_projects`; its `crossProject.tools` key is warned about and ignored. |
| **The archive tools changed.** There is no index file and no database write. `session_archive` and `session_unarchive` take only an optional `sessionId` (no `archived` parameter), ask the user for another session, refuse to archive a busy other session, and are off cross-project by default. `session_list` and `session_search` gain an `archived` parameter (default: hide archived sessions). | See [Archive](#tools). |
| **No SQLite, no DB path.** `better-sqlite3`, `bun:sqlite`, `node:sqlite` and the `OPENCODE_DB` probe are gone. | Nothing; remove `OPENCODE_DB` from your environment. |
| **`projectId` is gone from `session_handoff`.** It takes `directory` (absolute path) instead. `session_list`, `session_search`, `session_delete` keep project scoping by the calling session's project. | Pass `directory` to hand off into another project. |
| **`session_list` and `session_search` are title-only and cursor-paged.** No date windows, no regex, no fuzzy, no content search, no `sortBy`, no `offset`. Archived sessions are hidden by default; `archived: "only"` or `"include"` shows them. | Use `cursor` / `nextCursor`; search titles only. Pass `archived: "include"` to see archived sessions too. |
| **`session_read_transcript` and `session_export` cover the context window only**: the messages since the latest compaction. There is no `full` mode. They gain a `filter` option (entry kinds). | Expect `compacted: true` in the result when older history is missing. |
| **Hop depth moved to session metadata** (`metadata["session-manager"].hop`). The text marker `[session-manager:hop=N/MAX]` is still appended and still read, so V1 chains keep counting. | Nothing. |
| **Logs go to an own file**, not to `client.app.log`. | See [Logs](#logs). |
| **The settings file `session-manager.jsonc` is no longer read.** Settings live only in `opencode.jsonc`, under `plugins[]` → this package's entry → `options`. There is no fallback and no warning: an old `session-manager.jsonc` is silently ignored. | Move its contents, see [Migrating from `session-manager.jsonc`](#migrating-from-session-managerjsonc). |
| **Options are split into two sections, `permissions` and `policies`** (ADR 0009, Proposed). `permissions` are defaults: the later tier wins (code default < admin < global < project root < project `.opencode`), and a project file **may grant** there (receive cells, `handoff.receive.allowList`, `crossProject`). `policies` are floors: never loosened by any tier, so a project `policies` value can only tighten. New `policies.handoff.receive.blockList` (absolute deny). A new admin (managed) tier is read too. | Put grants in `permissions`, floors in `policies`. See [Permissions, policies and precedence](#permissions-policies-and-precedence). |
| **Flat option keys are deprecated for one release.** `crossProject`, `handoff.*` (except `nonGitTargets`) and `logLevel` directly under `options` still work with a warning: in the admin or global file they are read as `permissions`; in a project file they are read as that file's `policies` (tighten-only, as before). | Move them into `permissions` / `policies`. |
| **A committed project file can now grant (self-grant risk).** A cloned repository can ship an `opencode.jsonc` that grants itself inbound handoffs or `crossProject`. | Set a `policies` floor in the global or admin file for what must never be allowed, use the `blockList`, and keep grant files out of git. See [Security](#security). |
| **`handoff.send.otherProjects` now defaults to `deny`** (was `ask`). A handoff or notify from this project into another project is refused unless the sender's tiers set `permissions.handoff.send.otherProjects` to `ask` or `allow`. | Set it where you need cross-project handoffs. |
| **`export.directory` must be relative and inside the project**, from every tier (the global one too). Absolute, UNC, drive-letter and `~` values are ignored with a warning. | Use a relative folder, for example `.opencode/exports`. |
| **`session_handoff` and `session_notify` have a receiver-side policy.** By default a handoff or notify into **another** project is refused (`handoff.receive.otherProjects` is `deny`), and a handoff may now prompt (see [Handoff](#tools)). | Grant it with `permissions.handoff.receive.otherProjects` or a `receive.allowList` entry in the receiving project's tiers: [Security](#security). |
| **`logLevel` and `logFile` are read from every tier** (V1 read the project file only). A project `permissions.logLevel` may be more verbose; a `policies.logLevel` floor in the global or admin file keeps a hostile repository from forcing `debug`. A flat project `logLevel` is read as a policy (less verbose only). | See [Logs](#logs). |

### Known gaps on OpenCode 2.5.1

| Gap | Effect | Tracked as |
|---|---|---|
| `ctx.session.list` is **present on 2.5.1**; its live behaviour is **UNVERIFIED** (earlier hosts lacked it) | `session_list`, `session_search` and the child count of `session_delete` use it through a runtime feature check. On a host that lacks the method, `session_list` and `session_search` return an error that names the gap and `session_delete` **refuses**. | TODO.md I4; ADR 0010 Note 2 |
| `ctx.session.context` returns only the messages **since the latest compaction** | `session_read_transcript`, `session_export` and the counts in `session_analyze` see the context window, not the whole history. No `full: true` option. | TODO.md I5; waits for Epic U.1 of the V2 migration plan |
| **No project list** in the plugin context | No `session_list_projects`. Another project is addressed by its project id (`projectId`, gated) or by directory (handoff). An upstream request is a sub-task of the owner live check OSM-221. | dropped in the port |
| The busy signal (`time.busy`, `time.idle`) used by `session_archive` has an UNVERIFIED meaning | See [Archive](#tools). | ADR 0010 Note 1 |
| The log path is `os.homedir()` based | See [Logs](#logs). | UNVERIFIED, ADR 0007 Note 10 |

## Breaking changes in 0.2.0 and 0.3.0 (V1 line)

Kept for history. They describe the V1 line; where the V2 port above changes a point (`projectId` on handoff, `session_export` arguments, the DB), the V2 port wins. Upgrading from 0.1.0 changed behaviour you may depend on:

| Release | Change | What you must do |
|---|---|---|
| 0.2.0 | `session_handoff` **sends** the prompt instead of returning a draft | Read `sentPrompt`, not `draft`. Delete any code that sends the draft itself — it now sends twice. |
| 0.2.0 | `session_handoff` args: `goal` → `title`, `files` **removed**, `prompt` required | Rename `goal` → `title`, add `prompt`, inline your `@file` references into it. |
| 0.2.0 | `session_list` / `session_search` default to the **current project** | Pass `projectId` (plus both cross-project switches) per project. There is **no** all-projects option any more. |
| 0.2.0 | `sessionId`-scoped tools **refuse** another project's session | Pass `projectId` plus both cross-project switches (V2: only on tools that take `projectId`). |
| 0.2.0 | Scoped tools **fail closed** when the project is unresolvable | In V2: the calling session must be readable. |
| 0.2.0 | `session_export` now **writes a file** | Add `.opencode/exports/` to `.gitignore`, or set `export.directory`. |
| 0.3.0 | `session_handoff` chains are **capped** at `handoff.maxHops` (default 3), and `sentPrompt` ends with a `[session-manager:hop=N/MAX]` marker | Nothing, unless you compared `sentPrompt` byte for byte (strip the trailing marker) or intended chains deeper than 3 (raise `handoff.maxHops`). |
| 0.3.0 | `session_handoff` reads the calling session's history **on every call**, and a failed lookup is fatal | Nothing, unless you relied on an explicit `model` skipping that call. |

> **Silent failure mode.** Stale `session_handoff` arguments are **stripped, not
> rejected** by hosts that do not validate the input schema: a call passing
> `title` + `prompt` *and* the old `goal` / `files` can succeed, with `files`
> quietly doing nothing. Whether V2 validates tool input against the JSON Schema
> is UNVERIFIED (ADR 0007 Note 2); the code validates the arguments it reads by
> hand either way. Grep your callers.

## Problem statement

OpenCode sessions are powerful but lack integrated session management affordances:

1. **Hand work off** — open a new session on a chosen agent and model and send it a prompt
2. **Read and export** — transcript for agent context, Markdown/JSON export written to a file on disk
3. **Analyze metrics** — token/cost/outcome per session
4. **Rename and mark done** — set a session title, or append `(done)`
5. **Notify** — send a prompt to an existing session
6. **Archive and unarchive** — hide a finished session or bring it back, on the native route
7. **Delete** — permanent removal with confirmation
8. **List and search** — by title, through `ctx.session.list` (present on 2.5.1, live behaviour UNVERIFIED)
9. **Cross-project view** — operate on a session from another project, on explicit opt-in

The V1 date filtering and regex/content search are not part of the V2 port.

**Message-kind filtering.** The transcript tools take `filter`, a list of entry kinds. Assistant tool calls are the separate kind `tool`. Each entry reports its `role`. Time-window filtering and message-author filtering of `session_list` / `session_search` are not provided.

## Status

| Phase | Goal | Status |
|---|---|---|
| 1 — Research | Document all public session-management plugins; identify gaps | **done** (`docs/research_opencode_session_management.md`) |
| 2 — Design | Spec the tools and runtime | **done** for V1 (`docs/TOOL_SPEC.md`, ADR 0001–0006; both still describe V1); V2 design in [ADR 0007](docs/adr/0007_v2_session_manager_port.md) (status Proposed) |
| 3 — Build | V2 thin port, 13 tools | **done offline** (branch `v2-migration`, not merged) |
| 4 — Testing | Offline suite with a fake V2 context | **done**: 1267 tests pass, 2 skipped, in 15 files (`pnpm run test:vitest`, run when this section was updated). Live V2 suite not written ([TODO.md](TODO.md) I7); live checks open (I8) |
| 5 — Publish | npm release + global config integration | not started |

The retired V1 source and test files were removed from the tree (TODO.md I3, commit 595652f). `docs/TOOL_SPEC.md` and `docs/FEATURES.md` still describe the V1 line (each says so at the top) and are due for a rewrite (TODO.md I10).

See [TODO.md](TODO.md) for item-level tracking.

**Verify a checkout:**
```bash
pnpm install
pnpm typecheck
pnpm test:vitest   # offline suite, fake V2 context
pnpm build
```
`pnpm test` also runs `test:desktop` (`tests/verify-desktop.ps1`): its static half loads the built bundle under Node and checks the V2 default export. Its live half still queries a V1 route and is not meaningful on V2 (TODO.md I7).

## Installation

Requires OpenCode **2.5.1** (V2) and Node.js >= 22.5.0 to build. Not published to npm yet.

### Recommended installation (end users)

Build and copy the single bundle into the global plugins folder:

```bash
git clone https://github.com/m21-cerutti/opencode-session-manager.git
cd opencode-session-manager
git checkout v2-migration
pnpm install
pnpm build
cp dist/session-manager.js ~/.config/opencode/plugins/session-manager.js
```

No `opencode.jsonc` change is needed for the defaults: OpenCode V2 scans `~/.config/opencode/plugins/` and imports every file there. **Do not** list the package under the V1 `plugin` key (an npm spec that fails for an unpublished version).

To set options you add a `plugins[]` entry for the package, see [Configuration](#configuration-optional). The plugin reads that entry from the config file itself, so it does not depend on how the host loaded the bundle. UNVERIFIED: whether such a `plugins[]` entry makes the host load the package a second time next to the `plugins/` bundle (TODO.md J1, "dev-shim `plugins[]` gap"). If a live check shows a double load, report it before relying on options.

`zod` and `jsonc-parser` are bundled into `dist/session-manager.js`. `@opencode/*` and `effect` stay external: the V2 host provides them, and a plugin that bundles its own copy is rejected. The peer dependency is `@opencode/plugin` **2.5.1**, exact pin (`pnpm-workspace.yaml` carries a `minimumReleaseAgeExclude` entry for the six `@opencode/*@2.5.1` packages, see [ADR 0010](docs/adr/0010_plugin_pin_2_5_1_and_native_archive.md)). Re-copy the file after each rebuild, then fully quit and relaunch OpenCode (service/CLI/Desktop); `opencode reload` may keep the old bundle cached.

UNVERIFIED: that V2 loads the bundle from `plugins/` and exposes the tools under their plain names, in the CLI service and in Desktop (ADR 0007 Note 1).

## Tools

Thirteen tools, all registered with `codemode: false` so they stay native tools (a subagent whose Code Mode `execute` is denied still sees them). Results are `{content, metadata: {ok}}`; `content` is a JSON string with `success` and, on failure, `error`.

| Tool | Purpose | V2 status |
|------|---------|-----------|
| `session_get_current_id()` | The session ID, project ID and directory of the session running the call | works |
| `session_read_transcript(sessionId, offset?, limit?, filter?)` | Transcript as text, paginated from either end, optional entry-kind `filter` | context window only |
| `session_export(sessionId, format?, includeMetadata?, filter?)` | Write the transcript (Markdown or JSON) to the export directory and return it plus its `path` | context window only; no `full` mode |
| `session_handoff(title, prompt, agent?, model?, directory?, baseBranch?)` | Create a new top-level session titled `title` and **send** `prompt` in it (prefixed `[from session <callerID>] `), then stop | works (UNVERIFIED live) |
| `session_delete(sessionId, force)` | Permanent, recursive removal; refused unless `force: true`; refused for an archived session (unarchive it first with `session_unarchive`), checked before the prompt; asks the user | needs `ctx.session.list` for the child count: present on 2.5.1, live UNVERIFIED; refuses on a host without it |
| `session_analyze(sessionId)` | Cost, tokens, outcome, duration from the session record, plus message and tool counts of the context window | works |
| `session_list(limit?, order?, cursor?, parentId?, archived?, projectId?)` | List sessions of the current project, cursor-paged. `archived`: `exclude` (default, hides archived sessions), `only` or `include`; an invalid value is refused. Pages can be short or empty; follow `nextCursor`. Output adds `archivedFilteredOut` when above 0 | needs `ctx.session.list`: present on 2.5.1, live UNVERIFIED; reports the gap on a host without it |
| `session_search(query, limit?, archived?, projectId?)` | Search session titles (substring); content is not searched. `archived`: `exclude` (default), `only` or `include`; an invalid value is refused. Output adds `archivedFilteredOut` when above 0 | needs `ctx.session.list`: present on 2.5.1, live UNVERIFIED; reports the gap on a host without it |
| `session_notify(sessionId, text, projectId?)` | Send a prompt to an existing session other than the caller, prefixed `[from session <callerID>] `; asks the user | works (UNVERIFIED live) |
| `session_rename(sessionId?, title?, appendDone?)` | Set a session title, or append `(done)`; defaults to the calling session | works (UNVERIFIED live) |
| `session_archive(sessionId?)` | Archive a session through the native `ctx.session.update({ sessionID, archived: true })` route; the title is not changed. Defaults to the calling session; idempotent; asks the user for another session; refused while another session is busy | works offline (UNVERIFIED live, ADR 0010) |
| `session_unarchive(sessionId?)` | Unarchive a session through the same route (`archived: false`). Defaults to the calling session; idempotent; asks the user for another session; no busy refusal | works offline (UNVERIFIED live, ADR 0010) |
| `session_permissions(sessionId?)` | Return the permission decisions of a session (allowed, asked, denied, interrupted, failed) from a hybrid recorder and transcript; `partial: true` when data may be incomplete | UNVERIFIED live; see ADR 0008 Partial flag for all reasons |

**Not provided:** `session_list_projects` (dropped); `move_directory` (dropped, native `session.move`); export / transcript `full` mode (deferred, Epic U.1).

**Permission recorder.** The plugin subscribes to permission events and records decisions to a JSONL store at `~/.local/share/opencode/session-manager/permissions/<sessionID>.jsonl` (256 KiB trim threshold, kept tail ~128 KiB). The store survives restarts (UNVERIFIED) and is merged with transcript data; `partial: true` flags when any of these hold: (a) a completed or failed transcript call of a permission-evaluated tool has no recorded permission record (an approved ask may be missing); (b) the transcript window is cut by a compaction; (c) the recorder start marker is missing or later than the first transcript call (recorder not running when session started); (d) the file was trimmed; (e) call times unknown. See ADR 0008 for the full set. Resources (bash commands, file paths) are stored in plaintext (200 chars truncated); secrets in commands persist on disk. `sessionId` is validated against `^ses_[A-Za-z0-9]+$` to prevent path escape. Design: [ADR 0008](docs/adr/0008_session_permissions.md). Opt-in probe: set `SESSION_MANAGER_PROBE=1` to enable the temporary `session_permissions_probe` tool (not a public tool; decision pending in TODO.md H3).

**Handoff.** `title` names the new session, `prompt` **is** the text that gets sent. The plugin prepends `[from session <callerID>] ` to the prompt, then appends a `Base branch: <branch>` line (the `baseBranch` you pass, which must exist locally, else the branch checked out in the main worktree; left out outside a git repo or on a detached HEAD) and a trailing `[session-manager:hop=<N>/<MAX>]` marker. The new session is a **top-level** session (no `parentID`, so deleting the caller never deletes it). It is created with the resolved `agent`, `model` and `location`, then the prompt is sent, and the response says `STOP NOW` and reports `sentPrompt`, `model`, `agent`, `directory`, `hop` and `maxHops`.

- **Agent:** the explicit `agent`, else the calling agent (from the tool context, else the caller session's agent). It is validated with `ctx.agent.list` at the **target** directory before anything is created: unknown, subagent and hidden agents are hard errors that list the valid ones. A subagent caller (executor, researcher) that omits `agent` gets that error: pass a primary agent explicitly. Design record: [ADR-0005](docs/adr/0005_handoff_agent_inheritance.md).
- **Model:** the explicit `provider/model`, else the caller session's model (variant kept). Both unresolvable is a hard error.
- **Directory:** the explicit absolute `directory`, else the main worktree of the caller's repository (also when called from a linked worktree), else the caller's directory. A filesystem root or a directory missing on disk is a hard error. An explicit directory must be a safe local absolute path (UNC, device and NT-namespace paths, and links to them, are refused) and must resolve to a project root: a git repository, or a [directory without git](#directories-without-git).
- **Cross-project:** the project of the new session is known only after it is created. If it differs from the caller's project and `crossProject` does not allow `session_handoff`, the new session is **removed again** and the call fails. A failed prompt also removes the orphan session.
- **Hop cap:** `handoff.maxHops` (default 3, `0` disables the tool). Depth is the highest of `metadata["session-manager"].hop` and the legacy text marker. A history that cannot be read is fatal: depth unknown means no handoff.
- **Receiver-side policy and prompts:** every handoff is checked against the sender and receiver policy cells (`handoff.send.*`, `handoff.receive.*`, `handoff.nonGitTargets`); see [Handoff and notify policy](#handoff-and-notify-policy). A policy `deny` at Stage 1 (before `ctx.session.create`) creates nothing; a `deny` at Stage 2 (after create, with the real project id) removes the just-created session again. At most **one** permission prompt is shown per attempt: it merges the cross-agent prompt (a different `agent` than the caller's), the cross-project prompt and a policy `ask`. A same-project, same-agent handoff with all cells `allow` stays unprompted. The prompt goes to the **sender** session; there is no prompt on the receiver and no client is attached to the target.

UNVERIFIED live: `session.create` with `location` + `agent` + `model` + `metadata` creates a top-level session in that directory and resolves its project (ADR 0007 Note 6); `session.prompt` runs in the new session's own location (Note 7).

**Rename.** `session_rename` needs `title`, `appendDone: true`, or both. `appendDone` appends ` (done)` unless the title already ends with it. Renaming the **calling** session needs no prompt, so agents can mark finished work unattended (the "(done)" rule of the global `AGENTS.md`). Renaming **another** session asks the user (`ctx.permission.assert`, action `session_rename`) and is project-scoped. UNVERIFIED: that `session.update({title})` keeps the existing metadata (Note 8).

**Archive.** `session_archive` and `session_unarchive` take an optional `sessionId` (default: the calling session) and call `ctx.session.update({ sessionID, archived })` on the native route. There is no index file, no database write and no HTTP call, and neither tool sends or changes a title: `session_rename` never archives and the archive tools never rename. Behaviour:

- **Scope and permission.** The target is project-scoped like the other `sessionId` tools; another project needs `crossProject.enabled` **and** `crossProject.tools.session_archive` or `session_unarchive` (both default `false`). Archiving or unarchiving ANOTHER session asks the user (`ctx.permission.assert`, actions `session_archive` / `session_unarchive`). The calling session needs no prompt, so an agent can archive its own finished session unattended.
- **Idempotent.** A session already in the requested state returns success with a message and makes no update call. "Archived" means `time.archived` is set.
- **Busy rule (`session_archive` only).** Archiving ANOTHER session is refused while it is busy: `time.busy` is set and (`time.idle` is absent or `time.busy` is later than `time.idle`). The calling session is exempt, because it is busy while the tool runs. `session_unarchive` has no busy refusal. UNVERIFIED: the meaning of `time.busy` and `time.idle` comes from the 2.5.1 type documentation (ADR 0010 Note 1).
- **Read-back.** After the update the session is read again with `ctx.session.get`; if `time.archived` does not match the requested state the call returns an error, never a false success.
- **Output.** `{ success, sessionId, title, archived, archivedAt }`, with `archivedAt` an ISO timestamp or `null`.

Archiving at the end of a session is the job of the `/finish` command in the global configuration, not of this plugin. Design record: [ADR 0010](docs/adr/0010_plugin_pin_2_5_1_and_native_archive.md).

**Notify.** `session_notify` sends `text` to an existing session other than the caller, after `ctx.permission.assert` (action `session_notify`). The delivered prompt is `[from session <callerID>] <text>`, so the receiver always sees the sender. Another project needs `crossProject.tools.session_notify`. The receiver-side policy applies too: a composed `deny` is thrown **before** the mandatory `ctx.permission.assert`; `allow` and `ask` both keep that assert, so the user always sees a notify. See [Handoff and notify policy](#handoff-and-notify-policy).

**Delete.** `session_delete` needs `force: true`, never deletes the calling session or one of its parents, counts every descendant (V2 removes recursively), asks the user (`ctx.permission.assert`, action `session_delete`, the descendant count in the metadata), then removes. Without `ctx.session.list` it refuses before asking, because the recursive scope is unknown. A permission rejection is rethrown untouched so V2 ends the step. Warning: the delete is permanent and recursive. The session's permission store file `<sessionID>.jsonl` is removed after the host delete succeeds; removal failures do not fail the delete, and the success output carries a `permissionsRemoved` flag. Child sessions' files are not removed.

**Export.** `session_export` **writes a file** and returns its absolute `path` alongside the rendered `content`. Exports land in **`<project>/.opencode/exports/`** by default (`export.directory`, see [Configuration](#configuration-optional)); the directory is created for you. The directory is always the **caller's** project, from the caller's settings, also for a session of another project (a cross-project export asks the user first). The write refuses any symlink or junction below the project root, checked before and after the folder is created. The filename is `<sessionId>-<YYYYMMDDTHHmmssZ>.<md|json>`, with a `-1`, `-2`, … suffix rather than an overwrite when that name is taken. The session id is sanitized into the filename, so an exotic id can never write outside the export directory. The result reports `scope: "context"` and `compacted`.

> **Add `.opencode/exports/` to your `.gitignore` if you do not want transcripts
> committed.** The plugin deliberately **does not** edit your `.gitignore`.

**Transcript pagination.** `session_read_transcript` takes `offset` and `limit`. Without `offset`, `limit` means the **last** N entries. With `offset`, it means the **next** N starting there. The response carries `totalEntries`, `offset`, `entryCount`, `compacted`.

**Project scope.** The current project is the **calling session's** `projectID`, read per call with `ctx.session.get` on the tool context's `sessionID`. An unreadable caller session refuses the call (fail closed). A session of another project is reachable only when `crossProject.enabled` **and** the tool's own flag are on (ADR-0004 model, kept). `session_list`, `session_search` and `session_notify` take `projectId`; `session_read_transcript`, `session_export`, `session_analyze`, `session_delete`, `session_rename`, `session_archive`, `session_unarchive` and `session_permissions` take a `sessionId` and check that session's project.

## Unverified on a live V2 host

Nothing below has run against a real OpenCode V2 host (the unattended run was offline; the current pin is 2.5.1). Source: [ADR 0007 Notes](docs/adr/0007_v2_session_manager_port.md#notes), [ADR 0008 Notes](docs/adr/0008_session_permissions.md#notes) and [ADR 0010 Notes](docs/adr/0010_plugin_pin_2_5_1_and_native_archive.md#notes), tracked as TODO.md I8 and the owner live check OSM-221 (after a full OpenCode restart).

1. The plugin loads in the V2 CLI service and in Desktop; tools appear under their plain names with `codemode: false`.
2. V2 does not validate tool input against the JSON Schema or apply defaults (the code validates by hand).
3. `ctx.permission.assert` prompts for the actions `session_delete`, `session_notify`, `session_rename`, `session_archive`, `session_unarchive`, `session_handoff` (cross-agent, cross-project or policy `ask` only), and how agent `permissions` rules apply to those action names.
4. A thrown error from `execute` (the rethrown assert rejection) ends the step as documented.
5. `ctx.session.context` includes the compaction message when the window starts at a compaction (the `compacted` flag relies on it).
6. `ctx.session.create` with `location` + `agent` + `model` + `metadata` creates a top-level session in that directory and resolves `projectID`.
7. `ctx.session.prompt` on another project's session runs in that session's own location.
8. `ctx.session.update({title})` keeps the existing metadata.
9. `session.list` input `project` means the project id, and the method reaches the plugin context with the client signature (PR #56264).
10. `os.homedir()` inside the V2 service matches the user's home (log path).

**ADR 0008 (permission recorder, UNVERIFIED):**

11. `permission.asked` and `permission.replied` are delivered to a plugin through `ctx.event.subscribe` with the data shape and join by `requestID`.
12. `ctx.permission.hook('evaluate')` is called for allowed, denied and asked decisions, and its payload carries usable call ids (`source`).
13. `source.id` is present for a tool call made inside a Code Mode `execute` call, and equals the tool part `id` in `ctx.session.context`.
14. `session.update({metadata})` merges or replaces, and what size it tolerates (decides the fate of the metadata PoC, TODO.md H3).
15. The JSONL path `~/.local/share/opencode/session-manager/permissions/` is writable inside the V2 service, and `os.homedir()` there matches the user's home.
16. `setup()` runs once per host process, so there is a single recorder (two recorders would write duplicate lines).
17. Hook ordering: when the recorder's `evaluate` hook runs relative to other hooks, and whether the `effect` it reads is already final.
18. A `reject` reply publishes a `permission.replied` event for each pending request, or only for the one answered.
19. `evaluate` fires for tools that have no `permission` option (decides which tools count as "permission-evaluated" in partial rule a).
20. Closing the location (`close()`) publishes a `permission.replied` event for each pending request, or none.

**Settings and receiver-side handoff policy (UNVERIFIED):**

21. A `plugins[]` entry with `options` for this package, next to the `plugins/` bundle, does not make the host load the package a second time (TODO.md J1).
22. `ctx.session.create` / `ctx.session.get` report the project id and `location.directory` the policy binds (the Stage 1 binding cache and the Stage 2 decision rely on them).
23. The host project id of a directory without git on a live host (possibly one shared id for all of them).
24. `ctx.permission.assert` rejects on a human reject, and how a host "no UI" failure differs from it; whether a late answer after the plugin's own timeout is harmless on the host side.
25. Whether `tool.use` policies (managed tier) also apply to the checks `ctx.permission.assert` makes for this plugin's actions, and that the managed-tier steps in [Security](#hardening-host-policies-and-the-managed-tier) work as written (not run).
26. The behaviour of client `--auto` against a receiver `ask` (simulated offline only).
27. The admin tier (ADR 0009): that the managed directory path the plugin reads is the one the host uses, that managed config may carry plugin `options` at all, and how the host itself merges plugin options across tiers. On Windows the directory comes from the `ProgramData` environment variable (see [Admin tier](#admin-managed-tier)).

**Archive tools and the 2.5.1 pin (ADR 0010, UNVERIFIED):**

28. Busy signal: that `time.busy` and `time.idle` mean "start of the latest execution" and "end of the latest completed one", so the rule `time.busy` set and (`time.idle` absent or `time.busy` later than `time.idle`) marks exactly the running sessions.
29. `ctx.session.list` on 2.5.1: that the method reaches the plugin context, that its `project` input means the project id, and that `session_list`, `session_search` and the `session_delete` child count work (supersedes item 9 for the 2.5.1 pin).
30. The bundle loads on a 2.5.1 host (CLI service and Desktop), with the plain tool names.
31. `ctx.session.update({ sessionID, archived })` keeps the existing metadata and title, and a following `ctx.session.get` already shows `time.archived` (the read-back relies on it).
32. `ctx.permission.assert` prompts for the actions `session_archive` and `session_unarchive` on another session.
33. The version of the Desktop app itself: the installed Desktop bundles CLI 2.5.1, the app version is not verified (the owner noted 2.3.x).
34. `archived` filter of `ctx.session.list` on 2.5.1: that `archived: true` (only) and `archived: false` (unarchived only) return the matching sessions, and that the host cursor carries the first page's filter (the plugin sends `archived` on the first page only and post-filters every page on `time.archived`). The offline suite uses a fake V2 context only.
35. `session_delete` refuses an archived target on a live host, before the permission prompt, and archived child sessions are still counted in the recursive delete.

## Feature coverage

| Feature | Support |
|---------|:---:|
| **Prepare session for later (handoff)** | ✅ offline, UNVERIFIED live |
| **Read transcript / export** | ⚠️ context window since the last compaction |
| **Analyze metrics** | ✅ offline, UNVERIFIED live |
| **Rename / mark `(done)`** | ✅ offline, UNVERIFIED live |
| **Notify another session** | ✅ offline, UNVERIFIED live |
| **Archive / unarchive sessions** | ✅ offline, UNVERIFIED live (native route, [ADR 0010](docs/adr/0010_plugin_pin_2_5_1_and_native_archive.md)) |
| **Delete sessions** | ⚠️ needs `ctx.session.list` for the child count: present on 2.5.1, live UNVERIFIED |
| **List / search (title only)** | ⚠️ needs `ctx.session.list`: present on 2.5.1, live UNVERIFIED |
| **Cross-project view** | ✅ opt-in, per tool, granted in `permissions` (a `policies` floor in any tier overrides a grant) |
| **Receiver-side handoff / notify policy** | ✅ offline, UNVERIFIED live ([Security](#security)) |
| **Permission decisions** | ✅ offline, UNVERIFIED live |
| **Whole-history transcript / export (`full`)** | ❌ deferred (Epic U.1) |
| **Date filtering, regex, content search** | ❌ not in the V2 port |
| *Auto-export on idle* | ❌ not implemented — subscribes only to permission events (ADR 0008 recorder); export is on-demand only |

## Platform support

Pure Node code (Windows, macOS, Linux), built for `node22`. It reads and writes **no OpenCode database**: all session data comes from the V2 plugin context. The files it touches itself are the export folder, the log file, the permission store `~/.local/share/opencode/session-manager/permissions/<sessionID>.jsonl` (ADR 0008, Accepted; it also holds the handoff and notify audit lines), and, read-only, up to four `opencode.jsonc` / `opencode.json` files for its settings: the admin (managed) file, the global file and two project files (see [Configuration](#configuration-optional)). The receiver policy also reads the `opencode.jsonc` / `.opencode/opencode.jsonc` files of the **target** project's root (see [Known limitations](#known-limitations-and-residual-risks)). The admin tier is the managed-settings directory (`%ProgramData%\opencode`, `/etc/opencode`, `/Library/Application Support/opencode`), read-only; the macOS MDM plist is not read. Once `handoff.nonGitTargets` is granted, a handoff target such as `%ProgramData%\opencode` (or any other sensitive directory without git) is accepted as a non-git project root, and its `opencode.jsonc` is then read as that target's project tier (see [Known limitations](#known-limitations-and-residual-risks)). Read-only `git` calls support the handoff base branch, the main-worktree lookup and the receiver policy's project-root resolution. UNVERIFIED on a live V2 host (CLI and Desktop).

## Configuration (optional)

Everything works with no config. Settings are the **`options` of this package's entry in the `plugins` array of `opencode.jsonc`** (JSONC, comments allowed):

```jsonc
{
  "plugins": [
    {
      "package": "opencode-session-manager", // or "opencode-session-manager@<version>"
      "options": {
        // ...the keys below...
      }
    }
  ]
}
```

The first `plugins[]` entry whose `package` is `opencode-session-manager` or `opencode-session-manager@<version>` is used. No such entry means no options from that file. The plugin reads each file **itself and on its own** (never through the host's merged options), so every value keeps its origin. Inside `options` there are two sections (ADR 0009, Proposed):

- **`permissions`**: defaults. The later tier wins per key. A project file **may override** a value, grants included.
- **`policies`**: floors. A policy that is not set is not applied. Set values from every tier combine by "stricter wins", so a project `policies` value can only tighten. The effective value is the stricter of the effective `permissions` value and the combined `policies` value; nothing loosens a set policy.

Four files, weakest first:

| Tier | File | Role |
|---|---|---|
| admin (managed) | `%ProgramData%\opencode` (Windows), `/etc/opencode` (Linux), `/Library/Application Support/opencode` (macOS) | trusted, read like the global file; its `permissions` are org-wide defaults, its `policies` are the floor. See [Admin tier](#admin-managed-tier) |
| global | `~/.config/opencode/opencode.jsonc` (`%USERPROFILE%\.config\opencode\` on Windows) | trusted |
| project | `<project>/opencode.jsonc` | not trusted: a cloned repository can ship it |
| project, `.opencode` | `<project>/.opencode/opencode.jsonc` (overrides the previous project file) | not trusted |

Order for `permissions`: code default < admin < global < project root < project `.opencode`. In each location `opencode.jsonc` is read when it exists, else `opencode.json`. Never ancestor directories, never the macOS MDM plist. `<project>` is the project directory of the calling session (for the receiver policy: of the target's project root).

Config shape (every mirrored key may appear in both sections; values shown are the defaults except where a list or a floor is illustrated):

```jsonc
{
  "plugins": [{
    "package": "opencode-session-manager",
    "options": {
      "permissions": {                       // defaults; a project file may override any key
        "crossProject": { "enabled": false, "tools": { "session_list": false } },
        "handoff": {
          "send": { "sameProject": "allow", "otherProjects": "deny" },
          "receive": { "sameProject": "allow", "otherProjects": "deny", "allowList": [] },
          "maxHops": 3,
          "askTimeoutMs": 300000
        },
        "export": { "directory": ".opencode/exports" },
        "logLevel": "info"
      },
      "policies": {                          // floors; unset = not applied; a project can only tighten
        "crossProject": { "enabled": false },
        "handoff": {
          "send": { "otherProjects": "deny" },
          "receive": { "otherProjects": "deny", "blockList": ["<project id>"] },
          "maxHops": 1
        },
        "logLevel": "warn"
      }
    }
  }]
}
```

A missing file is normal. A file with a syntax error is **ignored as a whole** for this plugin's options, with a warning: its `permissions` and its `policies` are both lost, so a broken **global** or project file loses its floors too (the code defaults and the other tiers still apply; keep the global file valid). The one exception is a broken **admin** file, which fails closed (see [Admin tier](#admin-managed-tier)). Options that are not a JSON object, and unknown option keys, are ignored with a warning (only this plugin's `options` are checked, never the rest of the host config; `$schema` is allowed).

Key classes. Every key is mirrored in both sections except the rows marked otherwise:

| Key | Default | In `permissions` | In `policies` (floor) | Across tiers |
|---|---|---|---|---|
| `crossProject.enabled`, `crossProject.tools.<tool>` | `false` | `true` grants | `false` over `true` | later wins / stricter wins |
| `handoff.maxHops` | `3` | the cap (integer, 0 or more) | lower is stricter | later wins / stricter wins |
| `handoff.askTimeoutMs` | `300000` | positive integer | lower is stricter | later wins / stricter wins |
| `handoff.send.sameProject` / `.otherProjects` | `allow` / `deny` | `allow`, `ask`, `deny` | `deny` > `ask` > `allow` | later wins / stricter wins |
| `handoff.receive.sameProject` / `.otherProjects` | `allow` / `deny` | `allow`, `ask`, `deny` | `deny` > `ask` > `allow` | later wins / stricter wins |
| `logLevel` | `info` | `error`, `warn`, `info`, `debug` | less verbose is stricter | later wins / stricter wins |
| `handoff.receive.allowList` (`permissions` only) | `[]` (project ids) | trusted senders | not in `policies` | union of all tiers |
| `handoff.receive.blockList` (`policies` only) | `[]` (project ids) | not in `permissions` | blocked senders, **absolute deny** | union of all tiers; no tier can remove an entry |
| `handoff.nonGitTargets` (flat only, unchanged) | `deny` | any of `allow`, `ask`, `deny` from a non-project file | a project value applies only when as strict or stricter | unchanged ladder; TODO: move into the sections |
| `export.directory` (`permissions` only) | `.opencode/exports` | relative and inside the project only, from every tier | not in `policies` | the strongest tier with a valid value wins; an absolute, UNC / device, drive-letter or `~` value, or one resolving outside the project, is ignored with a warning naming the tier |
| `logFile` (`permissions` only) | the default log file | a string or `true` | not in `policies` | strongest tier wins, but the effective path is bounded, see [Logs](#logs) |

`export.directory` and `logFile` are path values with no "stricter" order, so only `permissions` carries them and their path validation is unchanged.

**Invalid values fail closed.** An invalid value in a `policies` section (wrong type, unknown word, or a non-object on its path), in **every** tier including a project file, reads as the strictest value of its class (`deny`; `maxHops` 0; `askTimeoutMs` 1; `false`; `error`), so a broken floor never disappears (in a project tier that can only tighten). An invalid project `logLevel` therefore fails closed to `error`, which also silences deny audit lines. In a `permissions` section of a **non-project** tier (admin, global), an invalid `allow` / `ask` / `deny` value (or a `handoff`, `send` or `receive` that is not an object) becomes `deny`; other invalid `permissions` values (for example `maxHops`) are ignored and the code default or an earlier tier stays, with any policy still bounding it. In a project `permissions` section an invalid value is ignored. Sender lists that are not arrays of non-empty strings are ignored with a warning (no list entry is ever invented).

**Flat keys are deprecated for one release.** `crossProject`, `handoff.*` (except `nonGitTargets`) and `logLevel` directly under `options` still work and log a deprecation warning. In the admin or global file a flat key is read as `permissions`. In a project file a flat key is read as that file's `policies` (tighten-only, as before): a flat project value looser than the effective one is ignored and a flat project `handoff.receive.allowList` is ignored, both with a warning; use `permissions` in a project file to override a default. In `permissions` the section value of the same file overrides its flat value. Flat `export` and `logFile` are read as `permissions` from every tier, without a warning.

**Caching.** Settings are cached per directory and rebuilt when a tier file's existence, modification time or size changes (see [Known limitations](#known-limitations-and-residual-risks)).

Annotated example (global file; the defaults are shown):

```jsonc
{
  "plugins": [
    {
      "package": "opencode-session-manager",
      "options": {
        // ── Defaults: a project file may override any key here ─────────────
        "permissions": {
          // Cross-project access. Tools are scoped to the calling session's
          // project. Reaching sessions of *other* projects requires BOTH
          // switches below.
          "crossProject": {
            // Master switch. Default: false.
            "enabled": false,
            // Per-tool opt-in, only consulted when "enabled" is true.
            // Values below are the defaults.
            "tools": {
              "session_list": false,
              "session_search": false,
              "session_handoff": false,
              "session_export": false,
              "session_analyze": false,
              "session_read_transcript": false,
              "session_delete": false,
              "session_rename": false,
              "session_archive": false,
              "session_unarchive": false,
              "session_notify": false,
              "session_permissions": false
            }
          },

          // Export (relative, inside the project, from every tier).
          "export": {
            // Where `session_export` writes, relative to the project directory.
            // Created recursively on first export. Default: ".opencode/exports"
            "directory": ".opencode/exports"
          },

          "handoff": {
            // Maximum DEPTH of a session_handoff chain. A non-negative integer.
            // 3 allows A -> B -> C -> D and refuses the next hop; 0 disables it.
            "maxHops": 3,

            // Sender side: what THIS project may do. allow | ask | deny.
            // BREAKING: otherProjects now defaults to deny (was ask).
            "send": { "sameProject": "allow", "otherProjects": "deny" },

            // Receiver side: what THIS project accepts. allow | ask | deny.
            "receive": {
              "sameProject": "allow",
              "otherProjects": "deny",
              // Project ids of trusted senders (unioned over all tiers). A
              // listed sender turns otherProjects into allow, but never
              // loosens a `policies` value, and a blockList hit still denies.
              "allowList": []
            },

            // Milliseconds an `ask` prompt waits before it counts as a denial.
            "askTimeoutMs": 300000
          },

          // "error" | "warn" | "info" | "debug", default "info". "debug" also
          // stores full handoff / notify prompts in the audit lines.
          "logLevel": "info"
          // A string replaces the default log file path; true = the default.
          // Bounded, see "Logs". Omit it to use the default.
          // "logFile": ".opencode/session-manager.log"
        },

        // ── Floors: unset = not applied; no tier loosens a set value ───────
        // Every mirrored key above may appear here too (same shape). Only
        // the values you want to FORCE go here.
        "policies": {
          "handoff": {
            "receive": {
              // Receiver cell no allowList or project file can loosen.
              "otherProjects": "deny",
              // Sender project ids that are always denied: no prompt, also
              // under client --auto. Unioned over all tiers.
              "blockList": []
            }
          },
          // Less verbose is stricter: this keeps a cloned repository from
          // forcing "debug".
          "logLevel": "warn"
        },

        // ── Receiver cell for ANOTHER project whose root is a directory
        // without git. allow | ask | deny. Default: "deny". Flat only
        // (unchanged): grants from the admin or global file, a project file
        // may only tighten it.
        "handoff": { "nonGitTargets": "deny" }
      }
    }
  ]
}
```

The retired tool name `session_list_projects` inside `crossProject.tools` is an unknown key: it is reported with a warning and ignored. `session_archive` and `session_unarchive` are valid keys again (default `false`, like `session_delete` and `session_rename`).

### Migrating from `session-manager.jsonc`

**Breaking change.** The legacy `session-manager.jsonc` (global `~/.config/opencode/session-manager.jsonc` and project `.opencode/session-manager.jsonc`) is **never read**. There is no fallback and no warning: the file is silently ignored, so after an upgrade your `crossProject` grants, `export.directory`, `handoff.maxHops` and log settings are gone and the defaults apply (cross-project access off). A one-time warning for a leftover file is a follow-up that is still open.

> **Warning: dropped restrictions fail OPEN until you move them.** Losing a
> grant fails closed (access off), but losing a restriction loosens things:
>
> - an old `handoff.maxHops: 0` (handoff disabled) is gone, so handoff is
>   enabled again with the default cap `3`;
> - a project-lowered `handoff.maxHops` returns to `3` (or the global value);
> - a V1 project `crossProject` `false` that narrowed a global grant is lost:
>   once you re-create the grant in the global file, it applies to that
>   project too, unless you also add the `false` to that project's
>   `opencode.jsonc` `plugins[].options`.
>
> Migrate the **restrictions first** (each project's `maxHops` and `false`
> switches into its own `opencode.jsonc` `policies`, or the global file's
> `policies` for a machine-wide floor), then the grants.

> **Warning: log keys in an old GLOBAL file become live.** V1 read `logLevel`
> and `logFile` from the project file only, so values in an old global
> `session-manager.jsonc` were inert. Copied into the global `opencode.jsonc`
> they take effect for every project; a `"debug"` there stores the **full**
> handoff and notify prompts in the audit lines. Check the value before you
> copy it.

If you had `session-manager.jsonc`, move its contents to `opencode.jsonc`'s `plugins[].options`.

Before, `~/.config/opencode/session-manager.jsonc`:

```jsonc
{
  "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
  "export": { "directory": ".opencode/exports" },
  "handoff": { "maxHops": 2 },
  "logLevel": "warn"
}
```

After, `~/.config/opencode/opencode.jsonc` (add the entry to your existing `plugins` array, do not replace other plugins):

```jsonc
{
  "plugins": [
    {
      "package": "opencode-session-manager",
      "options": {
        "permissions": {
          "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
          "export": { "directory": ".opencode/exports" },
          "handoff": { "maxHops": 2 },
          "logLevel": "warn"
        }
      }
    }
  ]
}
```

Flat keys (without the `permissions` wrapper) still work for one release with a deprecation warning, see [Configuration](#configuration-optional).

Then check these points:

- **Keys move unchanged into the sections.** `crossProject.enabled`, `crossProject.tools.<tool>`, `export.directory`, `handoff.maxHops`, `logLevel` and `logFile` keep their names, under `permissions` (and, except `export.directory` and `logFile`, also under `policies`). The new keys are `handoff.send`, `handoff.receive` (`sameProject`, `otherProjects`, `allowList`, `blockList`), `handoff.askTimeoutMs` and `handoff.nonGitTargets`.
- **A grant in a project file works again, in `permissions`.** If your old `.opencode/session-manager.jsonc` held `crossProject` switches set to `true`, you can put them in that project's `permissions.crossProject`; a global grant applies to **every project on this machine** (including projects you create later), a project grant only to that project. A project grant is as trustworthy as the file: see the self-grant risk in [Security](#security). A `policies.crossProject` `false` in any tier stops the grant everywhere that tier applies.
- **Cross-project handoff and notify need both sides too.** `crossProject.tools.session_handoff: true` is no longer enough: the default `handoff.send.otherProjects` is `deny` (BREAKING, was `ask`) and the default `handoff.receive.otherProjects` is `deny`. See [Handoff and notify policy](#handoff-and-notify-policy).
- **`export.directory` must be relative and inside the project.** An absolute path that worked before is ignored with a warning, and the default applies.
- **`logLevel` / `logFile` now also work in the global file.**
- Delete the old `session-manager.jsonc` once moved, so nobody mistakes it for live config. (This plugin never deletes it for you.)

**`handoff.maxHops` caps handoff chain depth.** `session_handoff` creates a session *and* sends its prompt in it, and that new session runs with the same tools and the same config — so it can hand off again, without limit, at your expense. `maxHops` bounds the chain. The **calling** project's value is the one enforced, even when the handoff targets another project, and the `<MAX>` inside an old marker is informational only — lowering the setting tightens chains that are already running. The effective cap is the stricter of the `permissions` value (later tier wins) and the `policies` value (lowest wins), so a `policies.handoff.maxHops` in the global or admin file is a cap no project can raise. A negative, fractional or non-numeric value is never read as "no cap": in a `permissions` section it is ignored with a warning and the previous value stays; in a `policies` section it fails closed to `0` (handoff disabled).

> **A global `permissions.crossProject` block arms EVERY project on this machine.**
> `~/.config/opencode/opencode.jsonc` is read for every project OpenCode
> opens. Setting `crossProject.enabled: true` and a tool flag there grants that
> access in each and every project, permanently, including projects you create
> later. Any agent in any of them can then use that tool against any other
> project's sessions; with `crossProject.tools.session_delete` that means
> permanently deleting another project's sessions, and with
> `crossProject.tools.session_handoff` it means creating and prompting billable
> sessions inside another project's directory. A project file's `permissions`
> can override this default in either direction (a project `false` is not a
> floor), and a committed project file can grant itself; only a `policies`
> value is never loosened (see
> [Permissions, policies and precedence](#permissions-policies-and-precedence)
> and the self-grant risk in [Security](#security)). Grant only the tools you
> need, and leave `session_delete` off.

**Cross-project access is denied by default.** A tool may touch sessions outside the current project only when `crossProject.enabled` is `true` **and** that tool's own flag in `crossProject.tools` is `true`. Either switch alone denies. The flags do **not** change what a tool does inside your own project; they only decide whether the tool accepts a session or `projectId` of another project. `session_delete` is the one destructive flag; leave it off unless you mean it.

Unknown top-level keys, and unknown tool names inside `crossProject.tools`, are ignored with a warning naming the offending key — a typo cannot silently grant or revoke access.

Environment override:

| Variable | Effect |
|----------|--------|
| `SESSION_MANAGER_LOG_LEVEL` | Beats `logLevel` from the config file |

`OPENCODE_DB` and `SESSION_MANAGER_ARCHIVE_INDEX` belong to the retired V1 code and have no effect.

## Security

Everything here was written offline against a fake V2 context; whatever needs a live OpenCode V2 host is marked **UNVERIFIED**.

**Trust model.** The agent (which a prompt injection can steer) and a cloned repository (whose `opencode.jsonc` and `.opencode/` files you did not write) are untrusted. Your global `~/.config/opencode/opencode.jsonc` and the admin (managed) file are trusted. Since ADR 0009 a project file **can grant** in its `permissions` section, so the boundary that holds against an untrusted project file is a **`policies` floor** in the global or admin file (plus the `blockList` and host policies), not the project tier itself. The plugin cannot protect the global file from being edited, so [host policies](#hardening-host-policies-and-the-managed-tier) are the last and strictest tier on top.

The matrix, the tier table and the two-stage flow, with examples: [docs/handoff_permission_matrix.md](docs/handoff_permission_matrix.md).

### Permissions, policies and precedence

The full design is [ADR 0009](docs/adr/0009_project_receive_grants.md) (Proposed). The key-class table and the tier files are in [Configuration](#configuration-optional). In short:

- **`permissions` are defaults.** Later tier wins per key: code default < admin < global < project root < project `.opencode`. A project file may override any value, grants included (`crossProject`, the `send.*` and `receive.*` cells, `receive.allowList`).
- **`policies` are floors.** A policy that is not set is not applied. Set values from every tier (admin, global, project) combine by "stricter wins" (`deny` > `ask` > `allow`; the lower number; the less verbose log level; `false` over `true`). A project `policies` value can only tighten. The effective value is the stricter of the effective `permissions` value and the combined policies.
- **Lists are unioned** over all tiers: `receive.allowList` (`permissions`) and `receive.blockList` (`policies`). No tier removes an entry of another tier.
- **`blockList` is absolute.** A sender project id in the merged `blockList` is denied before any other rule, with no prompt, also under client `--auto`.
- **Policy always wins.** A global or admin `policies.handoff.receive.otherProjects: "deny"` plus a project `allowList` containing the sender is still `deny`; with a policy of `ask` the result is `ask`, never `allow`. Only a `blockList` hit is stronger (always `deny`).
- **Flat keys** (deprecated for one release): global or admin = `permissions`, project = that file's `policies`. Details in [Configuration](#configuration-optional).
- **`handoff.nonGitTargets`** is unchanged (flat only): grants come from the admin or global file, a project value applies only when as strict or stricter, and a looser one is an ignored grant with a warning that names the key and both file paths.

Other keys follow their own bounded rules:

- `handoff.maxHops` and `handoff.askTimeoutMs`: a project `policies` value can only lower them; a project `permissions` value overrides the default (and is still bounded by any floor).
- `logLevel`: `debug` stores full handoff and notify prompts in the audit lines, and a hostile repository must not be able to force that retention. A project `permissions.logLevel: "debug"` DOES override the default, so set `policies.logLevel` (for example `warn`) in the global or admin file as the floor. A flat project `logLevel` is read as a policy (less verbose only). An invalid project `logLevel` fails closed to `error`.
- `export.directory`: **relative and inside the project, from every tier**, the global one included. An absolute, UNC / device, drive-letter or `~` value, or one that resolves outside the project (`..`) or holds a reserved name or alternate data stream, is ignored with a warning naming the tier. The `session_export` write additionally refuses any symlink or junction below the project root, before and after creating the folder.
- `logFile`: the strongest tier wins, but the path must lie under the default log directory or under `<project>/.opencode` (see [Logs](#logs)).

**Stage 2 of a handoff can only tighten Stage 1.** The decision made before `session.create` can never be loosened by the one made after it (details below).

**Cloned repository and forged id: a committed project file can self-grant.** A cloned repository can commit any `opencode.jsonc` or `.opencode/opencode.jsonc`. Such a file can set `permissions.handoff.receive.otherProjects: "allow"`, a `receive.allowList` with public or forged project ids (a clone keeps the project id of its origin; ids are not secret), or `permissions.crossProject.enabled: true`. Simply opening an untrusted repository can therefore grant that repository inbound handoffs and notifies from the listed senders and cross-project reach for the tools it enables. The earlier "tighten-only" project tier and the project "pin" did not stop a hostile repository from this either (they only blocked loosening a value the global file had set), so this release states the risk instead of hiding it. The plugin no longer checks that a granting project file is untracked and git-ignored: that proves nothing about who wrote the file and needs a git call against repository-controlled config.

The real boundaries are:

1. **A `policies` floor in the global or admin file** for what must never be allowed on this machine (for example `policies.handoff.receive.otherProjects: "deny"`, `policies.crossProject.enabled: false`, `policies.logLevel: "warn"`). A floor is machine-wide: it also blocks a legitimate project grant.
2. **The `blockList`** (`policies.handoff.receive.blockList`, absolute, no prompt).
3. **Host policies** (the managed tier, see [Hardening](#hardening-host-policies-and-the-managed-tier)).

**Advice for project files.** Keep a project file that grants (a `receive.allowList`, a `permissions.handoff.receive` cell, `permissions.crossProject`) out of any repository you do not control: add `opencode.jsonc` / `.opencode/opencode.jsonc` to your global git ignore or the repository's `.gitignore` when the file is personal, and review the file in a shared repository like code. Ping-pong between two projects needs **each side to list the other**: with one side listing only, the ping passes and the pong is refused.

### Handoff and notify policy

`session_handoff` and `session_notify` check a **sender** cell against a **receiver** cell. Keys and defaults:

| Key | Default | Meaning |
|---|---|---|
| `handoff.send.sameProject` | `allow` | the sender's cell when the target is the caller's own project |
| `handoff.send.otherProjects` | `deny` | the sender's cell for any other project (BREAKING: was `ask`) |
| `handoff.receive.sameProject` | `allow` | the target project's cell when the sender is its own project |
| `handoff.receive.otherProjects` | `deny` | the target project's cell for any other sender |
| `handoff.receive.allowList` | `[]` | project ids of trusted senders (`permissions`; a project file may add entries; unioned over all tiers) |
| `handoff.receive.blockList` | `[]` | project ids of senders that are always denied (`policies`; unioned; absolute) |
| `handoff.nonGitTargets` | `deny` | extra receiver cell for another project that is a [directory without git](#directories-without-git) |
| `handoff.askTimeoutMs` | `300000` | how long an `ask` prompt waits before it counts as denied |

The sender cell comes from the **sender's** settings. The receiver cell comes from the **target** project's settings, read at the host-resolved project root of the target (the main worktree of the host-reported directory, or the non-git directory), never from the directory string the agent passed.

**Receiver order** (the target's merged settings): (1) a sender id in the `blockList` is `deny`, before anything else and without a prompt; (2) the same project uses the `permissions` value of `receive.sameProject`, another project is `allow` when the sender id is in the `allowList`, else the `permissions` value of `receive.otherProjects`; (3) the result is then made the stricter of itself and the combined `policies` value of that cell, when one is set (an allowList hit never loosens it); (4) `nonGitTargets` applies as described below. Without a resolvable target root the receiver policy fails closed: per cell the stricter of the code default and the effective admin + global cell (its `permissions` value and `policies` floor), the admin + global `blockList` still applies, and the `allowList` is never used.

**Composition (the 3x3 table is in the matrix doc):** `deny` wins; else `ask` if either side asks; else `allow`.

**Same project** means: the project ids are equal **and** the target root resolves **and** the sender's own host-resolved root is canonically equal to it. An unknown sender root, an unresolvable target root or different roots all count as another project. The plugin never classifies by the directory string.

**Two stages for `session_handoff` (summary; the step-by-step flow, the pre-create prompt, the ask timeout, `--auto` and the audit fields are in [docs/handoff_permission_matrix.md, Two-stage evaluation](docs/handoff_permission_matrix.md#two-stage-evaluation-session_handoff)):**

- **Stage 1, before `ctx.session.create`:** decides from a host-recorded binding, else a pessimistic provisional decision. A `deny` creates nothing.
- **Stage 2, after create, with the real `created.projectID`:** authoritative and tighten-only against Stage 1. A `deny` removes the just-created session again.
- **One merged prompt per attempt, on the sender session** (cross-agent, cross-project and policy `ask` merged; no prompt on the receiver). It normally comes after create. It comes **before** create only when Stage 1 already has a host-recorded binding that says the target is the sender's own project id **and** a prompt is needed (another agent, or a policy `ask`); a provisional decision never prompts before create, and a pre-create answer that Stage 2 does not confirm denies the handoff (no second prompt).
- **`session_notify`** has one stage; a composed `deny` is thrown before the mandatory `ctx.permission.assert`.

**The allowList and policies.** A sender id in the target's merged `receive.allowList` (any tier, a project file included) turns the receiver's `otherProjects` cell into `allow`, but never loosens a `policies` value, and a `blockList` hit denies first. The old "project pin" rule is gone: a project `permissions.handoff.receive.otherProjects: "deny"` together with a listed sender now means "deny except the listed senders". Ping-pong needs each side to list the other: with one side listing only, the ping passes and the pong is refused. Without a resolvable target root the list is never used.

**Ask timeout, `--auto`, audit (summary; details in the [matrix doc](docs/handoff_permission_matrix.md#two-stage-evaluation-session_handoff)).** A prompt waits at most `handoff.askTimeoutMs`; unanswered means denied, never auto-allowed. Three outcomes deny with an error that carries the **full, untruncated prompt**: a timeout, a missing `ctx.permission.assert`, and `error` (a failure inside the prompt step that did not come from `ctx.permission.assert` itself). Every error thrown by `ctx.permission.assert` itself (human reject, host "no UI" failure, anything else) is rethrown untouched, without the prompt text. A client `--auto` cannot bypass a `deny` (a `blockList` hit is a `deny` that never prompts), but it turns an `ask` into allow. Each decision appends an audit line (kind `handoff` / `notify`) to the sender session's permission store, with the full prompt only at log level `debug`.

### Directories without git

A target directory without a git repository is accepted as **its own project root** when all gates pass:

- the path is a safe local absolute path (no UNC, device, NT-namespace or relative path, no NUL, no leading `-`),
- every link on it and its ancestors is local and not dangling or looping,
- **no `.git` entry exists on the directory or any ancestor** (a hostile or broken `.git` still refuses; so does a `.git` that git cannot resolve),
- it exists and is a directory, and its canonical path passes the same gates,
- it is not a filesystem root and not the user's home directory.

Refused: filesystem roots, the home directory, UNC / device / NT paths, missing paths, files, and a hostile or broken `.git`. When a gate refuses, the handoff error names the gate.

`handoff.nonGitTargets` (default `deny`) governs **another** project whose root is such a directory: the receiver cell is then the stricter of the normal receiver cell (allowList included) and `nonGitTargets`. To approve a non-git target, **both** must permit it. A handoff within the caller's own non-git directory is the same project and unaffected. A **subdirectory** of it is another project, with its own root. A caller that itself works in a non-git directory whose root cannot be resolved (for example the home directory) has no sender root, so every target counts as another project. Grants for `nonGitTargets` come from the admin or global file only; a project file may only tighten.

UNVERIFIED on a live host: which project id the host gives a non-git directory (it may be one shared id for all of them). The plugin therefore requires equal canonical roots **and** equal project ids for "same project": two different non-git directories are always another project.

### Known limitations and residual risks

Not exhaustive; these are the ones known:

- **Project ids can be forged or shared** (a clone keeps the same id), and **a committed project file can self-grant** (receive cells, `allowList` with public or forged ids, `crossProject`). Hard boundaries are a global or admin `policies` floor (for example `policies.handoff.receive.otherProjects: "deny"`) and the `blockList`; project-tier receive rules are not, and neither is a project `policies` value against a forged id. See [Permissions, policies and precedence](#permissions-policies-and-precedence).
- **`nonGitTargets: "deny"` alone is not a hard boundary.** A target directory can be turned into a git repository (`git init`); it then resolves as a git root and only `receive.otherProjects` applies. Use it together with a global or admin `policies.handoff.receive.otherProjects: "deny"`.
- **Sensitive non-git directories are accepted as roots** once `nonGitTargets` is granted in the admin or global file. Only filesystem roots and the home directory are refused; for example `~/.config/opencode`, `~/.ssh`, `%ProgramData%\opencode`, `C:\Users` and `C:\Windows` are not. The plugin then reads that directory's `opencode.jsonc` / `.opencode/opencode.jsonc` as the target's project tier and creates a session there. Do not grant `nonGitTargets` lightly.
- **Settings cache fingerprint is mtime plus size** (plus existence) of the candidate files (admin, global and project), one `stat` each per call. Settings are reloaded when any of them changes; a rewrite that preserves both mtime and size keeps the cached policy until the process restarts. The directory-to-project binding cache lives as long as the process.
- **`loadSettings(<target root>)` runs before `ctx.session.create`**, on a root resolved from the agent-supplied directory, and its stat and read **follow links**: a symlinked `<root>/opencode.jsonc` or `<root>/.opencode` may point at a UNC path (an SMB connection on Windows). Only the root itself passed the link scan. The host reads the same files itself.
- **Reading the project-tier config of an agent-chosen directory** is part of the design: the target's own `opencode.jsonc` files are parsed to decide.
- **Git itself reads repository-controlled paths** that are not gated: `include.path` / `includeIf`, `core.worktree`, the `gitdir` file of each `worktrees/<name>` entry, and a directory that looks like a bare repository. A hostile repository can point those at a UNC path (an NTLM hash leak on Windows). Link-valued files inside the git dir (`config`, `HEAD`, `packed-refs`, `refs/*`) are not inspected either. Mitigations kept: the pre-flight on links, `.git` gitfiles and `commondir`, hardened git flags (no fsmonitor, hooks path set to the null device, no optional locks, no prompts, inherited `GIT_DIR` and similar dropped, no shell), and the host already runs git in project directories.
- **Check-then-use gaps:** the pre-flight checks a path, then git or the filesystem use it; a swap in between is not caught.
- **A mapped network drive or a `subst` drive letter** passes the lexical gate as a drive-letter path although it may reach a network share.
- **Order of work:** the agent lookup on the target and the base-branch read run before the Stage 1 `deny`, so they can touch a target that is then refused. A Stage 1 binding also carries its root kind; a stale kind can be looser than Stage 2, which then corrects it.
- **Shared repository ancestor:** git discovery climbs to the nearest ancestor repository, so two unrelated non-git directories below one git ancestor (for example a dotfiles repository in the home directory) resolve to the same root and count as one project when the host also gives them the same id.
- **Without git installed**, a directory that merely looks like a bare repository falls back to a non-git root (only `.git` entries are checked).
- **A Stage 2 `deny` happens after the session exists.** It is removed again right away; if the removal fails the error says so.
- **`ctx.permission.assert` cannot tell a human reject from a no-UI failure** (UNVERIFIED live), and a prompt that timed out stays open in the host.
- **Client `--auto`** turns an `ask` into `allow` (see above).
- **A broken global or project file loses its own floors** (the whole file reads as empty, see [Configuration](#configuration-optional)); only a broken admin file fails closed.
- **The admin directory on Windows comes from the `ProgramData` environment variable** (see [Admin tier](#admin-managed-tier)).

### Admin (managed) tier

The plugin also reads an **admin** config file, the weakest file tier for `permissions` and a floor source for `policies` (ADR 0009, Proposed). It is read like the global file (trusted, flat keys read as `permissions`, same per-key validation):

| OS | Directory (file `opencode.jsonc`, else `opencode.json`) |
|---|---|
| Windows | `%ProgramData%\opencode` (`C:\ProgramData\opencode` when the variable is unset or not a local absolute path) |
| Linux | `/etc/opencode` |
| macOS | `/Library/Application Support/opencode` (the MDM plist is **not** read) |

- Its `permissions` are org-wide defaults that a global or project file may override. Its `policies` are the floor no lower tier can loosen; its `blockList` entries cannot be removed by a lower tier.
- A **missing** admin file changes nothing (one debug line). A **broken** admin file (unreadable, a syntax error, not an object, or non-object plugin options) **fails closed**: it reads as a `policies` floor with the strictest value of every mirrored access key (`deny`; `maxHops` 0; `askTimeoutMs` 1; `false`). `logLevel` is excluded on purpose, so the broken-file warning and deny audit lines still reach the log.
- **Residual risk (environment):** on Windows the directory comes from the process environment variable `ProgramData`. A user who can change the environment of the host or service process can redirect the plugin to another directory or drop the admin tier. The tier is a boundary only against users who cannot change that environment. Linux and macOS use fixed paths.
- **UNVERIFIED live:** that the host exposes this path to plugins, that managed config may carry plugin `options` at all, and how the host itself merges plugin options across tiers (the plugin reads the file on its own). Secure the directory (owner and ACL) as in the steps below.

### Hardening: host policies and the managed tier

The plugin's checks protect you only as far as your global `opencode.jsonc` (and the admin file) stay out of the agent's hands. Host-level policy is the **last, strictest tier** on top of the plugin settings. It is a recommendation, not a prerequisite: the plugin works and enforces its own rules without it.

**Granting receiver permissions from the GLOBAL file is supported but NOT recommended.** Every global grant (`crossProject`, `receive.otherProjects`, `allowList`, `nonGitTargets`) widens a boundary for every project on the machine, and that boundary then rests on the global file staying unmodified. Prefer to keep the defaults (`deny`), grant narrowly (one `allowList` entry in the receiving project's own `permissions`, one tool flag) only when needed, and put what must never be allowed in a `policies` floor. Host policies (OpenCode's own `policies`, the managed tier) do **not** replace grants: they never grant. What host policies do is **protect** the global, admin and project config files from agent edits, as the last and strictest tier; if you grant at all, add them.

The OpenCode V2 docs describe `policies` (https://opencode.ai/v2/docs/policies/): a `tool.use` statement hard-denies a permission check, its `resource` is `<action>:<value>`, `*` matches zero or more characters, and policies never grant. Only statements in managed (system) configuration outrank user and project files (the global `~/.config/opencode/opencode.jsonc` is an ordinary user file; precedence as stated by those docs, UNVERIFIED offline), and the system directory is `%ProgramData%\opencode` on Windows, `/etc/opencode` on Linux and `/Library/Application Support/opencode` on macOS (https://opencode.ai/v2/docs/config/). A sketch that blocks OpenCode's own `edit` action (the action of `edit`, `write` and `patch`) on config, `.opencode` and `AGENTS.md` files:

```jsonc
{
  "policies": [
    { "action": "tool.use", "resource": "edit:*opencode.jsonc", "effect": "deny" },
    { "action": "tool.use", "resource": "edit:*opencode.json", "effect": "deny" },
    { "action": "tool.use", "resource": "edit:*.opencode/*", "effect": "deny" },
    { "action": "tool.use", "resource": "edit:*AGENTS.md", "effect": "deny" }
  ]
}
```

The patterns start with `*` because the docs do not say whether the `edit` resource is a relative or an absolute path. This blocks the agent's edit tools in **every** project, including legitimate edits of those files; narrow the patterns if that is too broad. It does not make the files read-only for a `shell` command or another process (the docs call shell directory inference best effort), so also protect `~/.config/opencode/opencode.jsonc` with normal file permissions. UNVERIFIED: that these exact patterns match on a live host, and whether `tool.use` policies also apply to the `ctx.permission.assert` checks of this plugin's own actions (`session_handoff`, `session_notify`, `session_delete`, `session_rename`, `session_archive`, `session_unarchive`).

**Managed tier, manual operator steps (Windows).** **UNVERIFIED operator guidance: none of these commands was run or tested here.** The location is taken from the OpenCode config docs; the commands are standard Windows administration. The plugin only reads `%ProgramData%\opencode\opencode.jsonc` (the admin tier above), read-only. **Review each command, and run it in an elevated PowerShell 7 session only after you have read it.** Run the steps one by one, not as a script, and stop at the first unexpected result.

Why the order matters: under the default `%ProgramData%` ACL, `BUILTIN\Users` may create subfolders and `CREATOR OWNER` gets full control of what it creates. A non-admin process may therefore have pre-created `%ProgramData%\opencode`, owning it and able to change any file you put there. Ownership and the ACL must be fixed **before** any file is written.

1. **Check that the directory does not exist yet:** `Test-Path -LiteralPath "$env:ProgramData\opencode"`. If it returns `True`, **do not continue blindly**: inspect the owner and the ACL (`Get-Acl -LiteralPath "$env:ProgramData\opencode" | Format-List Owner, AccessToString`, `icacls "$env:ProgramData\opencode"`) and its contents (`Get-ChildItem -LiteralPath "$env:ProgramData\opencode" -Force -Recurse`). If you did not create it, or anything there is unexpected, investigate before you go on.
2. **Create the directory** (only when step 1 returned `False`): `New-Item -ItemType Directory -Path "$env:ProgramData\opencode"`
3. **First set the owner to Administrators** (well-known SID, so it works on any Windows language): `icacls "$env:ProgramData\opencode" /setowner "*S-1-5-32-544" /T`
4. **Then restrict the ACL, still before writing any file:** remove inheritance; full control for SYSTEM and Administrators; read and execute for Users; `(OI)(CI)` so files and subfolders created later inherit it: `icacls "$env:ProgramData\opencode" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX"`
5. **Only now write** `$env:ProgramData\opencode\opencode.jsonc` with the OpenCode `policies` block above. To use the plugin's admin tier, add the `plugins[]` entry with `options` (`permissions` / `policies`) to the same file: UNVERIFIED that the host accepts plugin `options` in managed config; the plugin reads the file itself either way.
6. **Verify:** owner and ACL (`icacls "$env:ProgramData\opencode"`, `icacls "$env:ProgramData\opencode\opencode.jsonc"`, `Get-Acl -LiteralPath "$env:ProgramData\opencode" | Format-List Owner, AccessToString`). Check that no unexpected child files exist (`Get-ChildItem -LiteralPath "$env:ProgramData\opencode" -Force -Recurse` shows only `opencode.jsonc`), and that a non-elevated user cannot modify the file.
7. **Fully restart OpenCode, then read the server log.** The docs say a statement that fails validation is dropped with a warning there, so check the log after every edit of a `deny`. A blocked check fails with `Blocked by configuration policy`.

**Rollback** (also elevated, also reviewed first): remove only the file you created, `Remove-Item -LiteralPath "$env:ProgramData\opencode\opencode.jsonc"`, then restore inheritance with `icacls "$env:ProgramData\opencode" /inheritance:e`. If step 2 created the directory and it is now empty, remove it with `Remove-Item -LiteralPath "$env:ProgramData\opencode"`. Never delete files there that you did not create.

## Logs

OpenCode V2 gives plugins no `client.app.log`, so the plugin writes its own JSON lines (service `session-manager`) to:

```
~/.local/share/opencode/log/session-manager.log
```

or to the path in the `logFile` option when it is a string (relative paths resolve against the project directory). The effective path is bounded **regardless of tier**: it must lie under `~/.local/share/opencode/log` or under `<project>/.opencode` (itself refused if it is a symlink or junction leaving the project); anything else is ignored with a warning and the default file is used. `logLevel` comes from the plugin options (`permissions.logLevel`, later tier wins; the effective level is the less verbose of it and any `policies.logLevel` floor, so set a floor in the global or admin file; a flat project `logLevel` is a policy and an invalid project value fails closed to `error`); the `SESSION_MANAGER_LOG_LEVEL` environment variable and an explicit level option still win. The directory is created on demand. Logging never fails a tool call. Messages and string fields are truncated to 200 characters, and transcript bodies, tokens and credentials are never logged. UNVERIFIED: that `os.homedir()` inside the V2 service matches your home (ADR 0007 Note 10).

## Architecture

All 13 tools are defined **inline** in `src/plugin/index.ts` and registered through `ctx.tool.transform` + `editor.add` (plain JSON Schema input, `codemode: false`). The runtime lives one level up, in `src/runtime/`.

```
src/
├── plugin/
│   └── index.ts              # Plugin.define({id: "opencode-session-manager"}); the 13 tools
└── runtime/
    ├── v2.ts                 # types derived from @opencode/plugin 2.5.1; session.list feature check
    ├── git.ts                # read-only git helpers (handoff baseBranch, main worktree)
    ├── logger.ts             # JSON-lines file sink
    ├── metrics.ts            # session_analyze aggregation
    ├── scope.ts              # cross-project access check
    ├── settings.ts           # opencode.jsonc plugins[].options loader (admin + global + 2 project files), permissions / policies merge, path gates
    ├── handoff-policy.ts     # receiver-side handoff / notify policy: root rule, binding cache, Stage 1 / Stage 2
    ├── transcript.ts         # context entries, filter, Markdown/JSON/text rendering
    ├── permissions.ts        # session_permissions tool and recorder logic
    └── permission-store-metadata.ts # temporary metadata-store PoC (TODO.md H3)
docs/
├── adr/                      # 0001-0006 V1 decisions (0004 permissions model and 0005 handoff
│                             # agent still apply), 0007 V2 port, 0008 session_permissions,
│                             # 0009 project receive grants, 0010 2.5.1 pin and archive tools
├── FEATURES.md               # V1 feature list (stale, updated with V2 section, TODO.md I10)
├── TOOL_SPEC.md              # V1 tool contract (stale, updated with V2 section, TODO.md I10)
├── handoff_permission_matrix.md # sender x receiver matrix, tiers, two-stage flow, examples
└── research_opencode_session_management.md
tests/
├── v2/                       # offline suite: fake-context.ts, tools-read, tools-mutate, tools-archive, tools-handoff, tools-permissions
├── runtime/                  # git, logger, settings (+ links), handoff-policy (+ non-git), permissions, permission-store-metadata
├── cli.test.ts               # build + load of the bundle (Bun/CLI side)
├── desktop.test.ts           # bundle shape for Node/Electron
├── load-plugin.mjs           # runtime-agnostic load probe (LOAD_OK / LOAD_FAIL)
└── verify-desktop.ps1        # test:desktop
```

The retired V1 files (`src/runtime/{archive,config,db,search-filter,sqlite,types}.ts`, `tests/tools/**`, `tests/live/**`, the V1 DB tests) were removed in TODO.md I3 (commit 595652f).

## Developer installation (contributors)

### Build locally

```bash
git clone https://github.com/m21-cerutti/opencode-session-manager.git
cd opencode-session-manager
git checkout v2-migration
pnpm install
pnpm build
```

### Wire the dev build: junction + plugins re-export

```bash
pnpm setup:dev
```

`setup:dev` (`scripts/setup-dev.ts`, OpenCode V2) performs, idempotently:

1. creates a junction `~/.config/opencode/node_modules/opencode-session-manager` pointing at this checkout (the layout `npm link` produces, without the global hop and without pruning sibling links)
2. writes `~/.config/opencode/plugins/opencode-session-manager.js`, containing `export { default } from "opencode-session-manager"`. V2 scans `plugins/` and imports the file; the bare import resolves through the junction
3. reads `opencode.json(c)` and, if it mentions the package in `plugin` or `plugins`, prints what to remove. The config is never written. This warning predates the `plugins[]` options entry: with the dev shim, an entry that only carries `options` is also flagged, and whether the host loads the package twice then is UNVERIFIED (TODO.md J1)

Do not list the package under the V1 `plugin` key: it is an npm spec that fails for an unpublished version. A `plugins[]` entry is needed only to set options (see [Configuration](#configuration-optional)); whether it makes the host load the package a second time next to the dev shim is UNVERIFIED (TODO.md J1). See [ADR 0003](docs/adr/0003_development_plugin_wiring.md) for the V1 rationale.

Flags and variants:

- `pnpm setup:dev:dry` (`--dry-run`): print the plan, write nothing
- `pnpm setup:dev:uninstall` (`--uninstall`): remove the junction and the re-export file, only if they belong to this checkout
- `OPENCODE_CONFIG_DIR=<dir>`: target another config dir (tests)

The bundle now has the V2 export shape, so the earlier "Plugin must export a default definition" message no longer applies. UNVERIFIED: that the V2 loader accepts the shim and the junction (ADR 0007 Note 1).

When you edit `src/`, run `pnpm build`, then fully quit and relaunch OpenCode (service/CLI/Desktop; `opencode reload` may keep the old bundle cached). A global link left by an older `npm link` run can be removed with `npm unlink --global opencode-session-manager`.

### Verify tools load

```bash
pnpm test:cli       # vitest, build + bundle shape (tests/cli.test.ts)
pnpm test:desktop   # PowerShell 7+: static load under Electron/Node; its live half is V1 and not meaningful on V2
```

### Live tests

The V1 opt-in live suite (`tests/live/**`, `pnpm test:live`) is retired together with the V1 SDK client, and the `test:live` script is gone. A V2 live suite (`OPENCODE_LIVE=1` against a V2 service) is planned but not written (TODO.md I7); until it exists every UNVERIFIED item above stays open.

## Roadmap

Item-level tracking lives in [TODO.md](TODO.md).

- [ ] Live V2 verification of the UNVERIFIED list (TODO.md I8) and a V2 live suite (I7)
- [ ] Live check of `session_list` / `session_search` / `session_delete` (`ctx.session.list` is present on 2.5.1; I4) and of `session_archive` / `session_unarchive` (ADR 0010; owner live check OSM-221)
- [ ] `full` transcript and export after Epic U.1 (I5)
- [ ] Rewrite `docs/TOOL_SPEC.md` and `docs/FEATURES.md` for V2 (I10)
- [ ] Warn once about a leftover `session-manager.jsonc` (today it is silently ignored)
- [ ] npm package finalization and release version (`npm pack` dry run, then `npm publish --access public`)

## FAQ

### Why build this instead of recommending existing plugins?

We tried the modular approach: handoff + history-search + convodump + telemetry + Archive-Session-Manager. Problems:

1. **Platform fragility:** Archive-Session-Manager needs Python + TUI-only; opencode-mcp needs a running server
2. **Hook conflicts:** Multiple plugins hook `session.idle`; no compatibility matrix documented
3. **Windows path issue:** Some tools hardcode POSIX paths; Windows users face silent failures
4. **Context bloat:** Agents need to know which tool does what; unclear error messages when a tool isn't installed

A single, self-contained plugin eliminates all four.

### Why not use opencode-mcp?

opencode-mcp (AlaeddineMessadi) is comprehensive but requires `opencode serve --port 4096` running in a separate terminal. You can't use it in the same session where you're working. This plugin works in-session.

### Why is there no database access any more?

OpenCode V2 stores sessions in event-sourced tables (`session_v2`, `session_message`) that are internal schema, not an API. The V1 reader could not be ported and a new one would bypass the plugin context's scoping. The port is ctx-only on purpose (ADR 0007, owner decisions OQ-G and OQ-L).

### What if I only need handoff?

Call `session_handoff` with a `title` and a `prompt` — e.g. title `"Auth refactor"`, prompt `"Finish the auth refactor in @src/auth/login.ts, tests first."` — and ignore the other 12 tools. The new session is created and the prompt is sent in it right away, as the calling agent and on the calling session's model unless you pass `agent` / `model: "provider/model"`. The plugin is lightweight; unused tools cost nothing.

### Does this plugin require OpenCode CLI or Desktop?

It targets the OpenCode V2 plugin host, which serves both. No live check has been run on either (UNVERIFIED).

## AI-Assisted Development

This repository uses [OpenCode](https://opencode.ai) for development. See [AGENTS.md](AGENTS.md) for contributor rules.

## Disclaimer

This project is not built by the OpenCode team and is not affiliated with [OpenCode](https://github.com/sst/opencode) in any way.

## Contributing

Issues and pull requests welcome at https://github.com/m21-cerutti/opencode-session-manager.

## License

MIT
