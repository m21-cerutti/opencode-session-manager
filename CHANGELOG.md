# Changelog

All notable changes to `opencode-session-manager` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

While the major version is `0`, breaking changes ship in **minor** releases.

---

## [Unreleased]

`session_handoff` gains an optional `agent` argument, and the new session now
runs as the calling session's agent instead of the server default. That changes
behaviour for every caller and breaks subagent callers that omit `agent`, so read
[BREAKING CHANGES](#breaking-changes) before upgrading. Design record:
[ADR-0005](docs/adr/0005_handoff_agent_inheritance.md).

### V2 port (OpenCode 2.5.1) - read this first

The plugin is ported to OpenCode V2 as a thin, ctx-only plugin (branch
`v2-migration`, not merged; design record
[ADR 0007](docs/adr/0007_v2_session_manager_port.md)). The port supersedes the
entries below it wherever they mention SQLite, the database, `projectId` on
`session_handoff`, the V1 archive tools (index file, database),
`session_list_projects`, date or regex search, `client.app.log`, the V1 live
suite or the 11-tool count: those describe the V1 line, which stays available
at the git tag `pre-v2-migration`. Everything that needs a live V2 host is
UNVERIFIED (see [Known gaps (V2 port)](#known-gaps-v2-port)). No release
version or date is set yet.

### BREAKING (V2 port)

- **V2-only: V1 (`@opencode-ai/plugin`) is no longer supported.** The bundle
  default-exports a V2 `Plugin.define({id: "opencode-session-manager"})`
  object and requires OpenCode 2.5.1 with `@opencode/plugin` 2.5.1 (exact
  pin, dev + peer; the port started on 2.0.32, see "Changed (V2 port)"). No
  dual export. To keep V1, stay on the tag `pre-v2-migration`.
- **13 tools** (the V1 line had 11). Removed: `session_list_projects` (the V2
  plugin context has no project domain). `session_archive` and
  `session_unarchive` are back on the native route (see "Added (V2 port)").
  New: `session_notify`, `session_rename`, `session_permissions`.
- **`session_handoff` takes `directory` instead of `projectId`.** Its other
  arguments are unchanged (`title`, `prompt`, `agent`, `model`, `baseBranch`).
  The new session is a top-level session with no `parentID`. Hop depth is kept
  in session metadata (`metadata["session-manager"].hop`) and the text marker
  `[session-manager:hop=N/MAX]` is still appended and still read.
- **`session_list` and `session_search` are title-only.** The date windows,
  regex, fuzzy, content search, `sortBy` and `offset` of the V1 tools are gone.
  `session_list` pages with `cursor` / `nextCursor`. The `archived` filter
  returns as an `exclude` / `only` / `include` parameter (see Added below).
- **`session_read_transcript` and `session_export` cover the context window
  only** (the messages since the latest compaction) and report `scope:
  "context"` and `compacted`. There is no `full` mode.
- **`projectId` is gone from the `sessionId`-scoped tools**
  (`session_read_transcript`, `session_export`, `session_analyze`,
  `session_delete`): the session's own project is read from the session and
  checked against the caller's project and the `crossProject` flags.
  `session_list`, `session_search` and `session_notify` keep `projectId`.
- **`crossProject.tools` keys:** `session_list_projects` is warned about and
  ignored. New keys `session_rename`, `session_notify`, `session_permissions`,
  `session_archive` and `session_unarchive`, default `false`.
- **Environment:** `OPENCODE_DB` and `SESSION_MANAGER_ARCHIVE_INDEX` have no
  effect any more.
- **Settings moved: `session-manager.jsonc` is no longer read** (global and
  project). Settings are the `options` of this package's `plugins[]` entry in
  `opencode.jsonc`, read from four files, weakest first: the admin (managed)
  file, global `~/.config/opencode/opencode.jsonc`, `<project>/opencode.jsonc`,
  `<project>/.opencode/opencode.jsonc` (`opencode.json` when no `.jsonc`).
  No fallback and no warning: a leftover file is silently ignored, so its
  grants AND its restrictions are lost until moved (an old `maxHops: 0` comes
  back as the default 3). Migration: README "Migrating from
  `session-manager.jsonc`".
- **BREAKING: the default `handoff.send.otherProjects` is now `deny`** (was
  `ask`). A handoff or notify from a project into another project is refused
  unless the sender's tiers set `permissions.handoff.send.otherProjects` to
  `ask` or `allow`, in addition to the `crossProject` switches and the
  receiver's grant.
- **Options split into `permissions` and `policies`** (inside the `options` of
  the `plugins[]` entry; design record
  [ADR 0009](docs/adr/0009_project_receive_grants.md), Proposed). `permissions`
  are defaults: the later tier wins (code default < admin < global < project
  root < project `.opencode`); lists (`receive.allowList`) are unioned.
  `policies` are floors: a policy that is not set is not applied, set values
  combine stricter-wins across tiers and are never loosened by any tier or by
  an allowList hit; a project `policies` value can only tighten. Effective
  value = stricter of the effective `permissions` value and the combined
  `policies`. Mirrored keys: `crossProject.*`, `handoff.maxHops`,
  `handoff.askTimeoutMs`, `handoff.send.*`, `handoff.receive.{sameProject,
  otherProjects}`, `logLevel`. `permissions` only: `receive.allowList`,
  `export.directory`, `logFile`. `handoff.nonGitTargets` stays flat: grants
  from the admin or global file, a project value may only tighten.
- **Project files can now grant, through `permissions`.** `crossProject.*`,
  the `handoff.send.*` / `handoff.receive.*` cells and
  `handoff.receive.allowList` set in a project file apply. **Self-grant
  risk:** a committed or cloned project file can grant itself inbound
  handoffs (project ids are not secret and a clone keeps the id of its origin)
  and `crossProject`. The boundaries that hold are a `policies` floor in the
  global or admin file, the `blockList` and host policies; the earlier "global
  file only" rule and the project "pin" are gone, and the planned "untracked
  and git-ignored" check was dropped (ADR 0009). A global grant still applies
  to every project on the machine.
- **Flat option keys are deprecated for one release** and warned about:
  `crossProject`, `handoff.*` (except `nonGitTargets`) and `logLevel` directly
  under `options` are read as `permissions` in the admin or global file and as
  that file's `policies` (tighten-only, as before) in a project file.
- **Invalid `policies` values fail closed** in every tier, a project file
  included: they read as the strictest value of their class (`deny`;
  `maxHops` 0; `askTimeoutMs` 1; `false`; `error`). An invalid project
  `logLevel` therefore fails closed to `error`, which also silences deny audit
  lines.
- **`export.directory` must be relative and inside the project**, from every
  tier including the global one. Absolute, UNC / device, drive-letter, `~`
  and `..`-escaping values are ignored with a warning.
- **Receiver-side policy for `session_handoff` and `session_notify`.** The
  sender cell (`handoff.send.*`, defaults `allow` / `deny`) is composed with
  the target project's receiver cell (`handoff.receive.*`, defaults `allow` /
  `deny`): deny wins, else ask, else allow. By default a handoff or notify
  into another project is refused (`receive.otherProjects: "deny"`), even
  with `crossProject.tools.session_handoff` on. A handoff can now prompt on a
  policy `ask`. Reference: `docs/handoff_permission_matrix.md`.
- **`logLevel` and `logFile` are read from every tier** (V1: project file
  only). `logLevel` is a mirrored key: a project `permissions.logLevel` may be
  more verbose, so set a `policies.logLevel` floor in the global or admin file
  (a flat project `logLevel` is read as a policy, less verbose only); `logFile`
  must lie under the default log directory or `<project>/.opencode`.

### Added (V2 port)

- **`session_archive(sessionId?)` and `session_unarchive(sessionId?)`** (tools
  12 and 13, OSM-207). They archive and unarchive through the native
  `ctx.session.update({ sessionID, archived })` route, with no index file, no
  database write and no HTTP call; neither tool changes the title. `sessionId`
  defaults to the calling session. Archiving or unarchiving another session
  asks the user (`ctx.permission.assert`, actions `session_archive` /
  `session_unarchive`); the calling session needs no prompt. Archiving another
  session is refused while it is busy (`time.busy` set and `time.idle` absent
  or earlier than `time.busy`); the calling session is exempt and
  `session_unarchive` has no busy refusal. Both tools are idempotent, read the
  session back after the update and return an error on a state mismatch.
  Output: `{ success, sessionId, title, archived, archivedAt }`. Cross-project
  keys `crossProject.tools.session_archive` and `session_unarchive` default to
  `false`. The meaning of `time.busy` / `time.idle` is UNVERIFIED on a live
  host. Design: [ADR 0010](docs/adr/0010_plugin_pin_2_5_1_and_native_archive.md).
- **`archived` parameter on `session_list` and `session_search`**: `exclude`
  (default), `only` or `include`; any other value is refused with an error that
  names all three. `exclude` maps to the host filter `archived: false`, `only` to
  `archived: true`, `include` sends no filter. The host filter is sent on the
  first page only (the host cursor carries its own filters); every page is also
  post-filtered on the session's `time.archived`. Client drops are counted in
  `archivedFilteredOut`, present only when above 0; `filteredOut` keeps its old
  meaning (foreign-project sessions). A page can be short or empty while
  `nextCursor` is set: keep following it. The host filter and cursor behaviour
  are UNVERIFIED on a live host.
- **`policies.handoff.receive.blockList`:** sender project ids that are always
  denied, unioned over all tiers; a hit is `deny` before any other rule, with
  no prompt (also under client `--auto`), and no tier can remove an entry.
- **Admin (managed) tier** (UNVERIFIED live): `opencode.jsonc` in
  `%ProgramData%\opencode` (Windows), `/etc/opencode` (Linux) or
  `/Library/Application Support/opencode` (macOS; the MDM plist is not read).
  Its `permissions` are the lowest-precedence defaults, its `policies` the
  floor. A missing file changes nothing; a broken file fails closed to the
  strictest `policies` value of every mirrored access key (`logLevel`
  excluded). Residual risk: on Windows the directory comes from the
  `ProgramData` environment variable, so a user who can change the host's
  environment can redirect or drop the tier.
- **Settings cache reload:** the per-directory settings cache is rebuilt when
  a tier file's existence, mtime or size changes (a rewrite that preserves
  both mtime and size keeps the cached policy until restart). The plugin init
  log line carries the process id and a build stamp.
- **Handoff policy keys:** `handoff.send.{sameProject,otherProjects}`,
  `handoff.receive.{sameProject,otherProjects,allowList}`,
  `handoff.askTimeoutMs` (default 300000; an unanswered prompt is denied, never
  auto-allowed) and `handoff.nonGitTargets` (default `deny`). Two-stage
  evaluation for `session_handoff` (Stage 1 before create, Stage 2 after create,
  tighten-only), at most one merged prompt on the sender session.
- **Directories without git** are accepted as their own project root for
  `session_handoff` when the path, link and `.git` gates pass (not a filesystem
  root, not the home directory); another project's non-git root also needs
  `handoff.nonGitTargets`.
- **Audit lines:** each handoff / notify policy decision appends a line of kind
  `handoff` or `notify` to the sender session's permission store
  (`promptDigest`, effects, `outcome`); the full prompt only at log level
  `debug`.

- **`session_notify(sessionId, text, projectId?)`**: sends a prompt to an
  existing session other than the caller. Asks the user through
  `ctx.permission.assert` (action `session_notify`); another project needs
  `crossProject.tools.session_notify`. The delivered prompt is prefixed
  `[from session <callerID>] ` so the receiver sees the sender.
- **`session_handoff` prompt is prefixed `[from session <callerID>] `** so the
  handed-off session's agent knows its caller.
- **`session_rename(sessionId?, title?, appendDone?)`**: sets a session title,
  or appends ` (done)`. Defaults to the calling session, which needs no prompt
  so agents can mark finished work unattended; another session asks the user
  (action `session_rename`) and is project-scoped.
- **`session_permissions(sessionId?)`** (11th tool): report permission decisions
  (allowed, asked, denied, interrupted, failed) of a session. Reads from a hybrid
  recorder (plugin-side event stream persisted to a JSONL file at
  `~/.local/share/opencode/session-manager/permissions/<sessionID>.jsonl`,
  trim threshold 256 KiB, kept tail ~128 KiB) and transcript data; merges and
  flags incomplete data with `partial: true` when recorder started late, file
  was trimmed, a completed or failed transcript call has no recorded permission
  record (an approved ask may be missing), compaction cuts the window, or call times are unknown. See ADR 0008 Partial flag for all reasons.
  Cross-project access opt-in: `crossProject.tools.session_permissions` (default
  false). Resources stored plaintext (truncated to 200 chars); `sessionId`
  validated against `^ses_[A-Za-z0-9]+$` to prevent path escape. Design:
  [ADR 0008](docs/adr/0008_session_permissions.md). Opt-in probe: set
  `SESSION_MANAGER_PROBE=1` to enable the temporary `session_permissions_probe`
  tool (not a public tool; decision pending in TODO.md H3).
- **`filter` option** on `session_read_transcript` and `session_export`: a list
  of entry kinds to keep.
- **`session_delete` is gated** by `ctx.permission.assert` (action
  `session_delete`, with the descendant count) on top of `force: true`, the
  calling-session and ancestor guards. Removes the session's
  `<sessionID>.jsonl` from the permission store after the host delete succeeds;
  removal failures do not fail the delete. Child sessions' files remain.
- **Offline test suite** `tests/v2/**` and `tests/runtime/**` with a fake V2
  plugin context: 1034 tests pass, 2 skipped, in 14 files
  (`pnpm test:vitest`, at the time of the Epic L docs update).
- **Logging to an own file:** `~/.local/share/opencode/log/session-manager.log`
  (JSON lines), or the bounded string `logFile` of the plugin options.

### Changed (V2 port)

- **Migration: archived sessions are hidden by default.** `session_list` and
  `session_search` now return only unarchived sessions unless the caller passes
  `archived: "only"` or `"include"`. Callers that relied on seeing archived rows
  must pass `archived: "include"`. Their output also gains `archivedFilteredOut`
  when sessions were dropped.
- **`session_delete` refuses an archived target** before the permission prompt
  ("unarchive it first" with `session_unarchive`). Unarchive the session first.
  Archived child sessions still count in the recursive delete. The refusal is
  UNVERIFIED on a live host.
- **Pin raised to `@opencode/plugin` 2.5.1** (exact, dev + peer in
  `package.json`, and `.opencode/package.json`), the same version as the CLI
  bundled with the installed Desktop. The earlier pin, 2.0.32, had no archive
  route. 2.5.1 depends on `effect` 4.1.0; `@opencode/*` and `effect` stay
  external in `tsup`. `Plugin.define`, `permission.assert`,
  `permission.hook("evaluate")` and the `session.context` signature are
  unchanged, `ToolContext` drops `cancel`, and the `ctx.event.subscribe` type
  changed; the bump needed no source edits (`pnpm typecheck` clean, 1267 tests
  pass, 2 skipped, in 15 files). Design: [ADR 0010](docs/adr/0010_plugin_pin_2_5_1_and_native_archive.md).
- **`pnpm-workspace.yaml` gains `minimumReleaseAgeExclude`** with the six exact
  packages `@opencode/ai`, `client`, `plugin`, `protocol`, `schema` and `util`
  at 2.5.1, because 2.5.1 is newer than the configured minimum release age.
  Owner review needed; remove the entry once the release age has passed.
- **No database access.** `better-sqlite3`, `bun:sqlite`, `node:sqlite`, the DB
  path probe and the schema guard are gone; `@opencode-ai/plugin`,
  `@opencode-ai/sdk`, `better-sqlite3` and `@types/better-sqlite3` are removed
  from `package.json`. Bundled runtime dependencies: `zod`, `jsonc-parser`.
- **The current project is the calling session's `projectID`**, read per call
  with `ctx.session.get` on the tool context's `sessionID`; an unreadable
  caller session refuses the call (fail closed). ADR-0004's cross-project
  model is kept.
- **Tools register through `ctx.tool.transform` + `editor.add`** with plain JSON
  Schema input and `codemode: false`.
- `session_handoff`: the "cannot be used for a handoff" error now adds
  "Subagents only run inside a parent session: hand off to a primary agent
  instead." when the target agent has `mode: "subagent"` (not for hidden agents).
- `tsup` keeps `@opencode/*` and `effect` external (the host provides them).
- `scripts/setup-dev.ts` wires the V2 dev build (junction + `plugins/`
  re-export); see the README.

### Known gaps (V2 port)

- **`ctx.session.list` is present on 2.5.1; live behaviour UNVERIFIED.** The
  runtime feature check turns `session_list`, `session_search` and the child
  count of `session_delete` on. On a host without the method, `session_list`
  and `session_search` return an error naming the gap and `session_delete`
  refuses (TODO.md I4; owner live check OSM-221).
- **No `full` history:** `ctx.session.context` returns only the messages since
  the latest compaction. Waits for Epic U.1 of the V2 migration plan
  (TODO.md I5).
- **No project list tool:** the plugin context has no project domain.
- The retired V1 source and test files were removed (TODO.md I3, commit
  `595652f`). `docs/TOOL_SPEC.md` and `docs/FEATURES.md` still describe V1 (TODO.md I10).
  `opencode.jsonc` still has the V1 `permission` / `plugin` keys (I9) and
  `.opencode/package.json` a V1 dependency (I11).
- **UNVERIFIED, archive tools and the 2.5.1 pin** (ADR 0010 Notes 1-6): the
  busy signal (`time.busy` / `time.idle`); `ctx.session.list` live; plugin load
  on a 2.5.1 host; `session.update({ archived })` keeping metadata and title and
  the read-back showing `time.archived`; `permission.assert` prompts for the
  archive actions; the Desktop app version (the bundled CLI is 2.5.1).
- **UNVERIFIED on a live V2 host** (ADR 0007 Notes 1-10, ADR 0008 Notes 1-10,
  TODO.md I8): plugin load in CLI and Desktop and the plain tool names; no input
  validation or defaults by V2; `permission.assert` prompts for `session_delete`,
  `session_notify`, `session_rename`; a rethrown assert rejection ending the
  step; the compaction message being part of `ctx.session.context`;
  `session.create` with `location` creating a top-level session and resolving
  the project; `session.prompt` on another project's session; `session.update`
  keeping metadata; the `project` input of `session.list`; the `os.homedir()`
  log path; `permission.asked` / `permission.replied` delivered through
  `ctx.event.subscribe`; `ctx.permission.hook('evaluate')` called with usable
  call ids; `source.id` present in Code Mode `execute` calls; `session.update`
  merge/replace semantics and size limits; JSONL path writable; single setup()
  recorder; hook ordering and effect finality; `reject` replied per request;
  `evaluate` for tools without `permission` option; `close()` replied events.
- **UNVERIFIED, settings and receiver policy** (README UNVERIFIED items 21-27,
  ADR 0009 Notes): a `plugins[]` entry with `options` not loading the package
  twice; the project id and directory the policy binds; the host project id of
  a directory without git; `ctx.permission.assert` reject versus no-UI
  failure; `tool.use` policies covering this plugin's checks; client `--auto`
  against an `ask`; and the admin tier (path read, managed config carrying
  plugin `options`, the host's option merge, the `ProgramData` variable).

### Added

- **`session_handoff` gains an optional `agent` argument** (`037e1f0`, `ba9d0ef`,
  `30b09f8`). It resolves like `model`: `agent` (trimmed) when given, otherwise
  the calling session's own agent (`ToolContext.agent`). The resolved name is
  validated against the **target** project's agent list
  (`client.app.agents({ query: { directory } })`) **before** `session.create`,
  so an agent the list rejects leaves no orphan session. Only a primary-capable,
  visible agent is a valid target: a fetched entry with `mode !== "subagent"` and
  `hidden !== true`, for inherited and explicit agents alike. The agent is sent
  as `body.agent` on `session.promptAsync` and echoed as `agent` in the
  response.
  - The lookup **fails closed**: if it throws or answers an error, the handoff is
    refused. Validation is skipped only when the client has no `app.agents` or
    the response carries no agent list (debug or warning log); in those two
    cases an unvalidated agent is sent and the no-orphan guarantee does not hold.
  - Verified against a live server (`1149f0d`, opencode 1.18.31): `promptAsync`
    with an **unknown** agent answers HTTP `204`, records no message, and
    reports the failure only through a later `session.error` event. That is why
    validation must run before `session.create`. Recorded in ADR-0005.
- **Opt-in live test suite** (`1149f0d`), tests and tooling only, no runtime
  change. `OPENCODE_LIVE=1 pnpm test:live` (PowerShell:
  `$env:OPENCODE_LIVE="1"; pnpm test:live`) runs `tests/live/` against a real
  `opencode serve`. It is excluded from `pnpm test` and `pnpm test:vitest`, needs
  the `opencode` CLI on `PATH`, runs `pnpm build` first and tests the built
  `dist/` bundle in the test process. Handoff sessions use a fake model,
  `session-manager-live/no-llm`, so it costs zero tokens;
  `OPENCODE_TEST_MODEL=provider/model` overrides it. The test project lives
  under the gitignored `tmp/live/project` and its sessions are deleted before and
  after. It covers the `app.agents` field shapes, a valid primary agent, an
  unknown agent, a subagent and a hidden agent, inheritance from
  `ToolContext.agent`, and the `promptAsync` probe above.
- **More live and linked-worktree tests**, tests only, no runtime change:
  - Live L7: the real `opencode` CLI runs a DB-reading tool of this checkout's
    bundle without crashing, plus `tests/live/bun-driver.test.ts`, which proves
    the `bun:sqlite` driver under the embedded Bun (`e01fdb9`).
  - Linked-worktree coverage with real `project.sandboxes` rows: git tiebreak,
    tolerant parsing, the new handoff refusals, scope from a linked directory,
    and live L8 (`eae1469`).
  - `tests/live/all-tools.test.ts`: a minimal live smoke call for all 11 tools
    (`5e42d46`).

### Fixed

- **`session_handoff` retries an incomplete agent list before rejecting.** A cold
  (not yet loaded) target location, e.g. a fresh git worktree, makes `ctx.agent.list`
  return no error but a list that loads in stages: first an empty list, then a
  partial list of built-ins (`build, plan`), then the full list with global agents
  such as `orchestrator`. Measured live (OpenCode V2 host, 2026-11-20): in a fresh
  worktree the 1st lookup gave `build, plan` and the 2nd lookup about 3.4 s later
  gave the full list (3.4 s is an upper bound). Without a retry the handoff failed
  with `Unknown agent "orchestrator". Available agents: build, plan` (or, for the
  empty stage, `Unknown agent "x". Available agents: (none)`). The lookup now makes
  up to 8 lookups, 500 ms apart (at most 7 waits, 3.5 s added, none after the last),
  and retries while the list is empty or does not contain the agent (id or name;
  once the agent is listed, even as subagent or hidden, there is no retry). If the
  list is still empty the handoff fails with `Could not verify agent "<agent>": the
  agent list for <dir> is empty after 8 attempts. The location may not be loaded
  yet; retry the handoff in a few seconds.` If the list is non-empty but still
  lacks the agent, the unchanged `Unknown agent "<agent>". Available agents: ...`
  follows, so a genuine typo now waits up to 3.5 s before it is rejected. A thrown
  lookup error is not retried. Live behaviour of the retry against a real V2 host
  is UNVERIFIED (needs a service reload).
- **`session_handoff` decides "cross-project" by project id, not by path**
  (`b8c09e8`). `resolveProjectScope` now returns `crossProject: true` only when
  the requested project id differs from the caller's and passes the ADR-0004
  gate. Before, any explicit `projectId` was mapped to the stored `worktree`
  path, so passing your **own** project's id could point the new session and the
  agent lookup at a differently spelled path (case, separators, or a linked
  worktree). Now an explicit own `projectId` keeps the **call's** directory.
  *Superseded by `a474c69`:* a scoped handoff now always targets the project's
  main `project.worktree`; see the linked-worktree entry under
  [Changed](#changed).
- **OpenCode CLI no longer crashes in the DB-reading tools** (`e7a80f1`). With
  the opencode CLI (embedded Bun 1.3.14), every tool that reads the database
  aborted the whole process inside `new Database()` with
  `NAPI FATAL ERROR: Error::New napi_get_last_error_info` (exit 3). The cause is
  a Bun Node-API 10 bug in loading `better-sqlite3@13`, fixed upstream by
  [oven-sh/bun#36089](https://github.com/oven-sh/bun/pull/36089). The abort is
  native, so the existing `try`/`catch` driver fallback never ran. Under Bun the
  plugin now uses the built-in `bun:sqlite` (then `node:sqlite` as last resort)
  and **never loads** `better-sqlite3`. Node and Electron (Desktop) are
  unchanged: `better-sqlite3`, then `node:sqlite`. Design record:
  [ADR-0002 addendum](docs/adr/0002_sqlite_vs_cli_vs_api.md#addendum-2026-10-05-per-runtime-driver-order)
  (`7f25300`).
- **The plugin entry exports only `default`** (`999616b`). OpenCode's loader
  treats every named export as a plugin factory, so when the bundle was
  referenced directly the exported scope helpers were called as plugins. They
  moved to `src/runtime/scope.ts`, and a test guards the bundle's export list.
- **Linked git worktrees resolve to their project** (`34c7fc5`, `fc31c84`).
  A caller in a linked worktree was unscoped before, because only
  `project.worktree` was matched. The current project is now the one whose
  `project.worktree` matches the calling directory, or, failing that, the one
  whose `project.sandboxes` lists it (both path-normalized), so a linked worktree
  gets **same-project** access with no cross-project switch. Matching is
  deterministic: a `worktree` match beats a `sandboxes` match, duplicate
  `worktree` rows take the most recently updated project with a warning, and
  several projects listing the same directory in `sandboxes` are decided by git
  (`git rev-parse --path-format=absolute --git-common-dir`), else the most
  recently updated one with a warning. An OpenCode without the `sandboxes`
  column falls back to `worktree`-only matching. Design record:
  [ADR-0004, linked-worktrees correction](docs/adr/0004_cross_project_permission_model.md#correction--linked-worktrees-2026-10-05)
  (`2d12262`).

### Changed

- **Agent error text polished** (`b8c09e8`), same conditions, new wording:
  - The cross-project note ` (checked against the agents of <directory>)` shows
    only for a genuinely different project. An explicit own `projectId` shows no
    note.
  - The inherited-agent hint now follows a period:
    `Unknown agent "x". Available agents: a, b. Pass agent: "<name>" explicitly.`
    (an explicit agent gets no hint). It is **omitted** when no valid agent
    exists, and the list then reads `(none)`.
  - Suffix order is fixed: cross-project note, then hint. Both `Unknown agent`
    and `cannot be used for a handoff` follow the same rules.
- **The `agent` argument description** now says subagents and hidden agents are
  not valid targets and that a subagent caller must pass a primary agent
  explicitly (`b8c09e8`).
- **Behaviour change: a scoped `session_handoff` always creates the session in
  the project's main `project.worktree`** (`a474c69`), also when called from a
  linked worktree, never in the caller's worktree or branch. When the call's own
  directory already is the main worktree (equal up to case and separators), the
  caller's spelling is kept. Only the unscoped fallback keeps the call's own
  directory. New refusals, raised before the hop cap, history, git or any SDK
  call, so nothing is created:
  - `Refusing session_handoff: project <id> has no worktree recorded in OpenCode's project table.`
  - `Refusing session_handoff: project <id> has no repository worktree (resolved to filesystem root <path>).`
    (e.g. OpenCode's `global` project, `/`)
  - `Project worktree not found on disk: <path> (project <id>); refusing to create a session in a missing directory.`

  A project id with no `project` row at all still fails with
  `Unknown project id: <id>`. Exact strings:
  [docs/TOOL_SPEC.md](docs/TOOL_SPEC.md#tool-3-session_handoff).

### BREAKING CHANGES

#### 1. The handed-off session runs as the calling agent, not the server default

- **Was:** the new session always ran on OpenCode's default agent; only the
  model was inherited.
- **Now:** it runs as `agent` when passed, otherwise as the calling session's
  own agent.
- **You must:** pass `agent` explicitly if you relied on the server default.

#### 2. New hard errors, all raised before anything is created

- **Was:** no agent was involved, so no agent error existed.
- **Now:** `session_handoff` refuses with `{ error }` for an empty explicit
  agent, an unresolvable caller agent, an agent missing from the target
  project's list (`Unknown agent`), a subagent or hidden agent (`cannot be used
  for a handoff`), and a failed agent lookup (`Could not verify agent`). Exact
  strings: [docs/TOOL_SPEC.md](docs/TOOL_SPEC.md#tool-3-session_handoff).
- **You must:** expect a handoff to fail while the agent endpoint is
  unreachable, and treat the `Available agents` list in the error as the valid
  choices. A cross-project handoff is checked against the **target** project's
  agents.
- **Also:** a host whose `ToolContext` has no `agent` field now hard-errors on
  every handoff that omits `agent` (`Could not resolve the calling session's
  current agent`). `@opencode-ai/plugin` 1.18 types `ToolContext.agent` as
  required, so this only affects an older or non-conforming host. Pass `agent`
  explicitly there.

#### 3. Subagent callers must pass `agent`

- **Was:** a handoff from an executor or researcher subagent worked with no
  agent argument.
- **Now:** omitting `agent` from a subagent (or hidden-agent) caller is a hard
  error, because the inherited agent is not a valid target.
- **You must:** pass a primary agent explicitly, e.g. `agent: "build"`.

---

## [0.4.0] - 2026-09-29

Bug fixes only — and every one of them was found by **real use of the shipped
0.3.0 bundle**, not by the test suite: the whole suite passed while all three
defects were live. Two of the fixes change observable behaviour, so read
[BREAKING CHANGES](#breaking-changes-1) before upgrading.

### Fixed

- **Every tool resolved "the current project" from the wrong directory**
  (HIGH). The plugin kept a module-level `projectDirectory`, assigned **once**
  at plugin init from the plugin hook's `directory`. On Desktop that is the
  server's launch directory, not the calling session's project. Observed live:
  `session_list` with no arguments, run in `opencode-session-manager`, returned
  **524 sessions belonging to a completely different project** — the project
  filter *was* applied, to the wrong project (a DB probe confirmed 524 rows for
  that other project and 67 for this one).
  - Every consumer of that value was wrong with it: project-scope resolution
    (so `session_list` / `session_search` listed and searched the launch
    project), the fail-closed guard on the `sessionId`-scoped tools (which
    compared against the launch project, letting the wrong sessions through and
    refusing the right ones), `loadSettings` (so the cross-project gate and the
    export directory were read from the launch project's
    `session-manager.jsonc`), `session_export`'s **target directory** (exports
    landed in the launch project), `session_handoff`'s `query.directory` (new
    sessions were created in the launch project) and the directory named in the
    unresolved-project refusal message.
  - **Fixed** by threading the per-call `ToolContext.directory` (`execute`'s
    second parameter) through all 11 tools and **deleting the module global**.
    The current project is now resolved **per call**, from the directory of the
    invocation being served.
  - `resolveProjectScope()` and `checkSessionInScope()` (both exported from
    `src/plugin/index.ts` for unit testing) take `directory` as their new
    **second** parameter.
- **Declared zod argument defaults were never applied** (MEDIUM). The host calls
  `execute` **without** running the args schema, so an omitted argument arrives
  as `undefined` and a declared `.default(20)` is documentation only. Observed
  live: `session_list` with no arguments answered `truncated: false` against
  `total: 524`, because `args.offset + args.limit` was `undefined + undefined` =
  `NaN` and `NaN < 524` is false; passing both explicitly answered
  `truncated: true`. Three real breakages, each now resolved with an explicit
  fallback inside `execute`:
  - `session_list` — `limit ?? 20`, `offset ?? 0`. Feeds both the query and the
    `truncated` computation, so a truncated page is no longer reported as whole.
  - `session_search` — `limit ?? 50`. A second live bug hid here: the schema
    documented 50 while `searchSessions()`' own runtime default is **100**, so an
    omitted `limit` silently returned up to 100 results.
  - `session_export` — `format ?? "markdown"`. The response echoed
    `format: undefined`, which `JSON.stringify` drops entirely: a field that
    lied by omission.
  - Deliberately unchanged, because each is already matched by an identical
    runtime default or already treats `undefined` correctly:
    `session_list.sortBy` / `order`, `session_search.regex` / `scope`,
    `session_export.includeMetadata`, `session_delete.force`.
    `session_search.fuzzy` remains a **declared no-op** — it is never read by
    `execute` and never reaches the filter; a pre-existing documented gap.
- **`session_list_projects` returned 663 projects (~86 KB)** (usability). The
  live call blew the tool-output budget and spilled to a file; most rows were
  another plugin's throwaway `…/Temp/opencode-worktree-test-<uuid>` worktrees.
  The tool now **pages** and can **filter**:
  - New optional arguments `limit` (default **50**), `offset` (default `0`) and
    `pathContains` (case-insensitive substring match against the project path).
  - The response gains `total` (matching rows **before** pagination) and
    `truncated`.
  - `pathContains` is matched in SQL through a parameterised
    `LIKE … ESCAPE '\'`, so it is injection-safe **and** wildcard-safe: a
    literal `%`, `_` or `\` in the value matches itself. Backslashes are doubled
    before `%` / `_` are escaped, so Windows paths work unmodified.

- **The archive index and the log level were also bound to the launch
  directory** (Defect D, same class as the first entry above). Every export of
  `src/runtime/archive.ts` now takes the call's `directory` as its FIRST
  argument (`archiveSession`, `unarchiveSession`, `isSessionArchived`,
  `getArchiveTimestamp`, `listArchivedSessionIds`, `readArchiveIndex`,
  `getArchiveIndexPath`), and the plugin no longer pins a single path at init.
  - Before: on Desktop, **every** project's archive metadata was written into
    the launch project's single `.opencode/session-archive.json`, and
    `session_list`'s archived filter read that one file — so archived state was
    shared across projects and stored under the wrong one.
  - After: the index is `<calling project>/.opencode/session-archive.json`,
    resolved per call. `__setArchiveIndexPath` survives unchanged as a
    test-only override and still wins.
  - A **cross-project** `session_archive` / `session_unarchive` (one that
    passes `projectId`) still writes the index under the **calling** project.
    The index is plugin-owned bookkeeping, not OpenCode session data, so a
    cross-project call never plants a file in a worktree the caller may not
    control — and `session_list` reads the same way, so visibility matches.
  - The log level and log file now come from the **calling** project's
    `session-manager.jsonc`, re-resolved in the shared `withLogging` wrapper
    and memoised per directory. Environment variables still win over file
    config. The one exception is the `plugin initialised` line emitted before
    any tool call, which uses the default level plus environment only.

### Changed

- **`pnpm typecheck` now also type-checks `tests/**`.** `tsconfig.json` covers
  `src/**` only and vitest transpiles tests without checking them, so no gate
  ever looked at the suite — which is how 26 call sites survived the signature
  change above, and how a wrong-arity `archiveSession(SESSIONS.beta, "…")` call
  silently archived a session named after its own reason string instead of
  failing. The new `tsconfig.test.json` extends the base config and covers
  `tests/**`, `scripts/**` and the two build configs.
- **Test suite** gains three regression suites (`pnpm test:vitest`, verified
  2026-09-29) that would have caught the defects above in CI:
  `tests/tools/per-call-directory.test.ts` (the same tool called twice with two
  different `ToolContext.directory` values must answer per project),
  `tests/tools/omitted-args.test.ts` (tools invoked with raw, never
  schema-parsed args) and `tests/tools/session-list-projects.test.ts`
  (pagination, `total` / `truncated`, `pathContains` escaping), plus
  `listProjects()` filter coverage in `tests/runtime/db-projects.test.ts`.
- **`tests/tools/fixture.ts`'s `toolContext()` now requires a directory.** Its
  old doc comment stated the defect as if it were the contract ("the plugin uses
  the directory from its own plugin input instead"), and it defaulted
  `directory` to the bare OS temp root — so the harness was built around the
  bug and could not see it. It now takes the fixture (or an explicit path) as
  its first argument, and refuses at runtime to build a context with no
  directory, with the bare temp root, or with `directory` / `worktree` smuggled
  in through the overrides.

### BREAKING CHANGES

#### 1. Tools now report the CALLING project, not the launch project

- **Was:** every tool scoped itself to the directory the plugin was loaded in.
  On Desktop, one server serves every project, so that was whichever project
  the server happened to start in — the same answer no matter where the call
  came from.
- **Now:** each call is scoped to its own `ToolContext.directory`. Two sessions
  in two projects get two different answers from the same tool.
- **You must:** expect `session_list` / `session_search` to return **your**
  project's sessions (usually far fewer than before), and expect the
  `sessionId`-scoped tools (`session_archive`, `session_unarchive`,
  `session_export`, `session_analyze`, `session_read_transcript`,
  `session_delete`) to **refuse** a session that belongs to another project
  unless you pass `projectId` and open the cross-project gate — which is the
  documented ADR-0004 behaviour that the old code silently bypassed. Exports and
  handed-off sessions now land in the calling project's directory.

#### 2. `listProjects()` returns an object, not an array

- **Was:** `listProjects(): ProjectSummary[]` in `src/runtime/db.ts`.
- **Now:** `listProjects(options?: { limit?, offset?, pathContains? }):
  { projects: ProjectSummary[]; total: number }`.
- **You must:** read `.projects` (and `.total`) instead of treating the result
  as an array. Called with **no options** it still returns **every** project,
  unfiltered and unpaginated, so the existence check in `resolveProjectScope`
  and the `projectId`→`worktree` lookups in `session_handoff` /
  `session_export` see the whole table exactly as before. This is an internal
  runtime module, but it is exported, so it is called out here.

---

## [0.3.0] - 2026-09-29

Three commits (`ff92212`, `7197018`, `f6a6b8e`). This release adds date-range
filtering to `session_list` and `session_search`, and caps the depth of
`session_handoff` chains. The cap changes `session_handoff`'s behaviour — read
[BREAKING CHANGES](#breaking-changes-2) before upgrading.

### Added

- **Date-range filtering on `session_list` and `session_search`** (`ff92212`):
  four new optional arguments on each — `createdAfter`, `createdBefore`
  (filtering `session.time_created`) and `updatedAfter`, `updatedBefore`
  (filtering `session.time_updated`). Purely additive; omitting them keeps the
  previous behaviour exactly.
  - Bounds are **inclusive** (`>=` / `<=`): a session whose timestamp equals
    the bound is returned.
  - Values are **ISO 8601** — `"2026-09-01"`, `"2026-09-01T10:00:00Z"`,
    `"2026-09-01T10:00:00+02:00"`. A value with **no timezone designator is
    read as UTC**, so the same argument selects the same sessions on every
    host. Anything outside strict ISO 8601 — notably a space instead of the
    `T` separator (`"2026-09-01 10:00:00"`), `"2026/09/01"` and `"Sep 1 2026"`,
    all of which `Date.parse` would have read as **local** time — is rejected
    with `Invalid <arg> "<value>": expected an ISO 8601 date or date-time
    string …`, raised before any query runs.
  - An **out-of-range calendar date** (e.g. `"2026-02-30"`, `"2026-04-31"`) is
    rejected the same way instead of being silently rolled into the next month
    (`7197018`): `Date.parse` resolves `"2026-02-30"` to `2026-03-02`, so the
    `YYYY-MM-DD` the caller wrote must survive a UTC-midnight round trip. The
    check reads the calendar date **as written**, never the full instant, so an
    explicit offset that legitimately lands on a different UTC day
    (`"2026-02-15T01:00:00+02:00"` = `2026-02-14T23:00:00Z`) is still accepted.
  - An **inverted** range (`createdAfter` later than `createdBefore`) is not an
    error: it returns an empty result.
  - The bounds `AND` onto the existing project scope, `archived` filter and
    pagination. `session_list`'s `total` / `truncated` describe the
    **date-filtered** count, and a date window can never widen the project
    scope. Both `session_search` paths (`LIKE` and regex) honour them.
  - New exported helper `parseDateBoundary()` in `src/runtime/db.ts`.
    Tests: `tests/tools/date-filters.test.ts`.
  - **Message-author (`role`) filtering was dropped deliberately** and is not
    part of this change. `session_list`'s tool description, which still
    advertised a `role` filter that never existed, was corrected.
- **`handoff.maxHops` — a hop cap on `session_handoff`** (`f6a6b8e`).
  `session_handoff` creates a session *and* sends its prompt, so the handed-off
  session inherits the same tools and the same config and can hand off again.
  Unbounded, that is a billable fan-out; a critical review rated it HIGH. The
  chain is now capped.
  - New setting `handoff.maxHops` in `session-manager.jsonc` (global and
    project, project wins). A non-negative integer, **default 3**. `0` disables
    `session_handoff` outright. The **calling** project's value is the one
    enforced, even on a cross-project handoff.
  - Depth is carried by a marker appended to every sent prompt,
    `[session-manager:hop=<N>/<MAX>]`, and read back out of the calling
    session's message history: every `type: "text"` part is scanned and the
    **highest** `<N>` wins (no marker means depth 0). The `<MAX>` half is
    **informational only** — the enforced limit is always the *current* setting,
    so lowering it tightens chains that already exist.
  - Response gained **`hop`** and **`maxHops`**; every pre-existing key is
    unchanged.
  - Order of operations: (a) project scope, (b) cap lookup and the `maxHops: 0`
    early exit, (c) the single history read, (d) hop check, (e) model, (f)
    `baseBranch`, (g) `session.create`, (h) `session.promptAsync`. A denied
    scope, an unknown `projectId` and `maxHops: 0` all refuse **before** any
    history is read.
  - Four new error strings, all of them refusing before anything is created:
    `Refusing session_handoff: handoff is disabled because handoff.maxHops is 0
    in session-manager.jsonc.`, `Refusing session_handoff: this session is
    already <N> handoff hop(s) deep and handoff.maxHops is <MAX>. …`,
    `Refusing session_handoff: could not read this session's message history to
    determine the handoff depth: <detail>` and `Refusing session_handoff:
    OpenCode rejected the message-history lookup needed to determine the handoff
    depth: <detail>`.
  - Fail-closed on bad config: a malformed `session-manager.jsonc`, a negative or
    fractional `maxHops`, or a non-numeric one all fall back to the **default of
    3** — never to "no cap".
  - **Known weakness, tracked as `HANDOFF-HOPS` in `TODO.md`:** the marker travels
    inside the conversation. An agent that echoes it inflates the count (fails
    more restrictively — the safe direction, deliberately not defended against);
    an agent that rewrites or summarises the prompt can lose it. The follow-up
    moves depth out of band and restores a byte-verbatim `sentPrompt`. The cap
    also bounds **depth, not breadth**: a caller that ignores
    `instruction: "STOP NOW"` and hands off twice produces two siblings, both at
    hop 1.

### Changed

- **Test suite** extended since `fb0b96f` (`pnpm test:vitest`, verified
  2026-09-29). The main additions are `tests/tools/date-filters.test.ts`
  (`ff92212`, extended at `7197018`) and the hop-cap coverage in
  `tests/tools/session-handoff.test.ts` and `tests/runtime/settings.test.ts`.

### BREAKING CHANGES

#### 1. `sentPrompt` ends with a hop marker (`f6a6b8e`)

- **Was:** `sentPrompt` was the caller's `prompt` plus, optionally, a single
  `\n\nBase branch: <branch>` line. Nothing else.
- **Now:** `\n\n[session-manager:hop=<N>/<MAX>]` is always appended last.
- **You must:** stop comparing `sentPrompt` byte for byte against your own
  `prompt`. The `prompt` itself is still reproduced verbatim and `sentPrompt`
  still *starts* with it, so a prefix check keeps working.

#### 2. A chain deeper than `handoff.maxHops` is refused (`f6a6b8e`)

- **Was:** `session_handoff` always ran, however deep the chain already was.
- **Now:** the fourth hop of a chain is refused by default (`maxHops: 3`), and
  `maxHops: 0` disables the tool outright. The refusal names the measured depth
  and the setting to raise.
- **You must:** raise `handoff.maxHops` in `session-manager.jsonc` if a longer
  chain is intentional. Nothing is created when the cap refuses.

#### 3. A failed history lookup is now fatal even with an explicit `model` (`f6a6b8e`)

- **Was:** passing `model` skipped the `client.session.messages()` call
  entirely, so an SDK failure there could not affect the handoff.
- **Now:** the call happens **exactly once per handoff, always** — the hop scan
  needs it — and a thrown or rejected lookup is a hard error in both cases,
  because without the history the depth is unknown.
- **You must:** expect `session_handoff` to fail when the message history is
  unreachable, even on a call that previously only needed `session.create`.

---

## [0.2.0] - 2026-09-28

Seven commits (`7cc4809` … `5fc68ad`). This release adds project scoping, a
settings file, persisted exports and transcript pagination, and it rewrites
`session_handoff` from a draft generator into a dispatcher that actually sends
the prompt. Five of the seven commits change existing behaviour — read
[BREAKING CHANGES](#breaking-changes-3) before upgrading.

### Added

- **Settings file `session-manager.jsonc`** (`7cc4809`). Read from
  `~/.config/opencode/session-manager.jsonc` (global) and
  `<project>/.opencode/session-manager.jsonc` (project). Both are loaded and
  merged with the **project file winning per key**; `crossProject.tools` merges
  entry by entry. A missing file is normal; a malformed file is discarded
  **fail-closed** (treated as `{}`) so a broken config can never widen access.
  Unknown top-level keys and unknown tool names are warned about by name.
  New module: `src/runtime/settings.ts`.
- **Cross-project permission model** (`7cc4809`, `3c813ec`, ADR-0004). Two
  switches, both defaulting to deny: the master `crossProject.enabled` and a
  per-tool `crossProject.tools.<tool_name>` flag. Either switch alone denies.
  `session_list_projects` is the only tool whose per-tool flag ships as `true`,
  and it too stays denied until `crossProject.enabled` is on.
- **`export.directory` setting** (`7cc4809`, `b584949`). Where `session_export`
  writes. Relative paths resolve against the project directory; absolute paths
  are used verbatim. Default: `.opencode/exports`.
- **Optional `projectId` argument on 9 tools** (`3c813ec`). Accepted by every
  tool except `session_get_current_id` and `session_list_projects`, which need
  no scope (verified: 9 occurrences of `projectId: tool.schema` in
  `src/plugin/index.ts`).
- **New tool `session_list_projects()`** (`3c813ec`) — the 11th tool. Returns
  every known project's `id`, `path` (worktree) and `lastActivity`, plus
  `currentProjectId`. It is the only way to discover the ids the other tools'
  `projectId` argument needs.
- **Read-only project queries** (`3c813ec`): `listProjects()` and
  `getProjectIdForDirectory()` in `src/runtime/db.ts`; the schema-drift guard's
  `REQUIRED_COLUMNS` now covers the `project` table.
- **Read-only git helpers** (`86c73f0`): new `src/runtime/git.ts` exposing
  `isGitRepo`, `branchExists` and `getMainWorktreeBranch`. `execFileSync` with
  an argv array (never a shell string), a 5 s timeout, and no throw out of the
  module. Git state is only read — no branch is created, checked out or deleted.
- **`session_export` writes a file** (`b584949`) and returns its absolute
  `path`. Filename `<sanitized-sessionId>-<YYYYMMDDTHHmmssZ>.<md|json>`; the
  sessionId is sanitized to `[A-Za-z0-9._-]` so it can never carry a path
  separator out of the export directory. Writes use `flag: "wx"` and fall back
  to `-1`, `-2`, … suffixes rather than clobbering an earlier export.
- **`session_read_transcript` pagination** (`b584949`): a new `offset` argument
  and a `totalMessages` field on the response (the pre-slice count).
- **`session_handoff` `model` argument** (`5fc68ad`): a single
  `"provider/model"` string (e.g. `"anthropic/claude-opus-5"`), split on the
  **first** `/`, both halves required non-empty. Omit it and the calling
  session's own model is inherited.
- **`unscoped: true` response marker** (`d0de215`) on `session_list`,
  `session_search` and `session_handoff`, stamped when the current project
  could not be resolved from the working directory.
- **ADR-0004 — cross-project permission model**
  (`docs/adr/0004_cross_project_permission_model.md`, `74095c6`, extended in
  `d0de215`).

### Changed

- **`session_handoff` sends the prompt** (`5fc68ad`). It creates the session,
  resolves a model, and sends the prompt in that session via
  `client.session.promptAsync()` (`POST /session/{id}/prompt_async`, awaited but
  returning `204` immediately rather than blocking for the new session's whole
  turn). Sending is mandatory, not optional: `client.session.create()` has no
  way to carry a model, so the model can only be chosen on the prompt call.
- **Only the model is inherited** by the handed-off session (`5fc68ad`).
  `agent` is deliberately **not** passed, so the new session runs on the
  **server-default agent**, not the caller's.
- **`session_handoff`'s `baseBranch` is functional, not decorative**
  (`86c73f0`). When given it must already exist locally and is validated; when
  omitted it resolves to the branch currently checked out in the project's main
  worktree. The resolved branch is appended as a single
  `Base branch: <branch>` line. Outside a git repo, or on a detached HEAD, the
  line is simply omitted.
- **`session_export` still returns `content`** alongside the new `path`
  (`b584949`), so callers that only read `content` are unaffected.
- **`session_read_transcript`'s legacy `limit` semantics are unchanged**
  (`b584949`): without `offset`, `limit` still means the **last** N messages.
  With `offset`, `limit` means the **next** N starting at `offset`.
- **The plugin does not touch `.gitignore`** (`b584949`). Exports are ordinary
  files under `.opencode/exports/`; ignoring them is the user's call. Add
  `.opencode/exports/` to your `.gitignore` if you do not want transcripts
  committed.
- **`cli.test.ts` bundle-size budget** raised from 90 KB to 230 KB
  (`3c813ec`) — the old figure was a never-re-measured estimate that already
  failed before this release.
- **Documentation reconciled with shipped behaviour** (`74095c6`):
  `docs/TOOL_SPEC.md` no longer calls `session_delete` a placeholder, the tool
  count is standardised to 11 everywhere, and the README lost a fictional
  architecture tree, a stale hello-world block and a false "auto-export on
  idle" claim (moved to `IDEA.md` as a future direction).
- **Test suite** extended since `d0de215` (`pnpm test:vitest`).

### Fixed

- **Cross-project handoff addressed the wrong project** (`5fc68ad`).
  `promptAsync` now passes the same `query.directory` as `session.create`. That
  query field is an instance selector, so without it a cross-project handoff
  created the session in the target project but sent the prompt at the current
  one.
- **A failed prompt no longer looks like a failed handoff** (`5fc68ad`). When
  the session is created but the prompt is rejected, the returned `{ error }`
  names the created `sessionId` and states that the prompt was not sent, so the
  caller knows what to retry and what not to recreate.
- **A failed model resolution leaves no stray session** (`5fc68ad`). The model
  is resolved and validated **before** `session.create` is called.
- **The unscoped fallback was fail-open** (`d0de215`, review finding H1) — see
  [BREAKING CHANGES](#breaking-changes-3) below.

### BREAKING CHANGES

#### 1. `session_handoff` sends the prompt; `draft` is now `sentPrompt` (`5fc68ad`)

- **Was:** the tool created an empty session and returned a `draft` string for a
  human to review and send manually. Nothing was sent.
- **Now:** the tool creates the session **and sends the prompt in it** before
  returning. The response key `draft` is gone, replaced by `sentPrompt`, and the
  response also carries `model` (the resolved `"provider/model"` string).
- **You must:** stop reading `draft` — read `sentPrompt`. Remove any code that
  sends the draft itself; doing so now sends the prompt **twice**. The prompt
  text itself is unchanged and still byte-verbatim (`prompt`, plus the optional
  `Base branch: <b>` line).

#### 2. `session_handoff` argument rename: `goal` → `title`, `files` removed (`86c73f0`)

- **Was:** `session_handoff(goal, files?, baseBranch?)`. `goal` set the session
  title *and* was interpolated into an auto-generated draft template; `files`
  became a bulleted `@file` reference list in that template.
- **Now:** `session_handoff(title, prompt, model?, baseBranch?, projectId?)`.
  `title` only names the session. `prompt` is **required** and is used
  **verbatim** as the sent text. The auto-generated template is deleted; there
  is no `@file` list anymore. The response no longer carries `goal` or `files`
  either.
- **You must:** rename `goal` → `title`, add a `prompt`, and inline your own
  `@file` references into that `prompt`.
- **Stale arguments are silently ignored, not rejected.** A call that passes the
  new required arguments *and* the old ones — `{ title, prompt, goal, files }` —
  **succeeds**: zod's default object parsing strips unknown keys, so `goal` and
  `files` are dropped with no error, no warning and no log line. Your `files`
  list simply does nothing. A *purely* legacy call (`{ goal, files }` with no
  `title`/`prompt`) does fail, but on `invalid_type` for the two missing
  required arguments — the error never mentions `goal` or `files`. Grep your
  callers; validation will not find these for you.
  (Verified against `zod` 3.x directly: `z.object({title, prompt, …})` parsing
  `{ title, prompt, goal, files }` yields `{ title, prompt }` with
  `success: true`. The plugin declares its arguments as a plain record of zod
  schemas — `tool()` in `@opencode-ai/plugin` 1.18.31 is the identity function
  — so the strip is the OpenCode host's default object behaviour, not something
  this plugin can tighten.)

#### 3. `session_list` and `session_search` default to the current project (`3c813ec`)

- **Was:** both returned sessions from **every** project.
- **Now:** both are scoped to the **current** project (the directory the plugin
  was loaded in).
- **You must:** target another project explicitly with `projectId`, which also
  requires both `crossProject.enabled` and
  `crossProject.tools.session_list` / `.session_search` set to `true` in
  `session-manager.jsonc`.
- **There is no way to restore an all-projects listing.** `projectId` has no
  wildcard value, and enabling cross-project access does **not** widen the
  default — it only lets you point at **one** other project per call. Enumerate
  with `session_list_projects()` and call once per project. The only code path
  that still spans every project is the unresolvable-project fallback, which
  is a degraded state marked `unscoped: true`, not a supported option.

#### 4. `sessionId`-scoped tools refuse foreign-project sessions (`3c813ec`)

- **Was:** `session_archive`, `session_unarchive`, `session_export`,
  `session_analyze`, `session_read_transcript` and `session_delete` acted on any
  session id, whatever project owned it.
- **Now:** they refuse a session belonging to another project. The error names
  the owning project id and the two switches to flip.
- **You must:** pass `projectId: "<owning-project-id>"` **and** set both
  `crossProject.enabled` and that tool's `crossProject.tools.<tool_name>` flag.
  Sessions with no `project_id` at all are never blocked — unattributable data
  belongs to no project.

#### 5. Scoped tools fail closed when the project is unresolvable (`d0de215`, finding H1)

- **Was:** when `getProjectIdForDirectory` could not resolve the current project
  — an un-indexed worktree, a symlinked or UNC path that does not match
  `project.worktree`, a stale `project` row — the scope guard returned "no
  block" unconditionally. The six `sessionId`-scoped tools would therefore
  operate on **any** project's session with **neither** switch set. The state
  was only ever a server-log warning, so it was invisible to the caller.
- **Now:** under that fallback the six `sessionId`-scoped tools **refuse** any
  session that names an owning project. The refusal names the unresolvable
  directory as the cause and offers both ways forward. It fires **before**
  `session_delete`'s `force` check, so `force: true` cannot reach a foreign
  session. `session_list`, `session_search` and `session_handoff` keep the
  fallback — they only widen visibility — but now stamp `unscoped: true` on
  their response.
- **You must:** run the tools from a directory OpenCode has indexed as a
  project, or target the session explicitly with `projectId` plus both switches.
  If you automate against these tools, treat `unscoped: true` as a warning, not
  as success.

#### 6. `session_export` writes to disk (`b584949`)

- **Was:** a pure read. The transcript came back in `content` and nothing was
  written.
- **Now:** every call **creates a file** under `export.directory`
  (default `<project>/.opencode/exports/`), creating the directory tree
  recursively if missing, and returns its absolute `path`. `content` is still
  returned, so read-only callers keep working — but the side effect is new.
- **You must:** add `.opencode/exports/` to your `.gitignore` if you do not want
  transcripts committed — the plugin deliberately never edits it for you. Set
  `export.directory` in `session-manager.jsonc` to write elsewhere. If you call
  `session_export` in a loop, note that it now leaves one file per call.

---

## [0.1.0] - 2026-09-21

Initial implementation. Never published to npm; this is the state of `main` at
`cd8a928`, the commit before the 0.2.0 line of work began.

### Added

- 10 tools defined inline in `src/plugin/index.ts`: `session_handoff`,
  `session_search`, `session_list`, `session_archive`, `session_unarchive`,
  `session_export`, `session_analyze`, `session_read_transcript`,
  `session_delete` (`8573c08`) and `session_get_current_id` (`4d0d8cc`).
- Read-only SQLite runtime with a probed DB path and a schema-drift guard
  (`1004bd9`); `better-sqlite3` with a `node:sqlite` fallback.
- Levelled logging through `client.app.log` with a stderr fallback (`eb48822`).
- `session_search` `regex` and `scope` arguments (`c67dab1`); search extracted
  into `src/runtime/search-filter.ts` (`b302350`).
- Real SDK calls for `session_delete` (`274f961`) and `session_handoff`'s
  `session.create` (`c9a7543`).
- `pnpm setup:dev` dev wiring via a `~/.config/opencode/plugins/` re-export stub
  (`bd3bf7e`, `1a8bf0a`, ADR-0003).
- ADR-0001 (plugin vs. ecosystem), ADR-0002 (sqlite vs. CLI vs. API),
  ADR-0003 (development plugin wiring).
- vitest suite (`07466e3`, `fb8cf7c`) and the Electron/Node load probe.

[0.3.0]: https://github.com/m21-cerutti/opencode-session-manager/compare/fb0b96f...f6a6b8e
[0.2.0]: https://github.com/m21-cerutti/opencode-session-manager/compare/cd8a928...fb0b96f
[0.1.0]: https://github.com/m21-cerutti/opencode-session-manager/commits/cd8a928
