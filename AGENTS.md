# AGENTS.md

You are an assistant for OpenCode session management plugin development.

## Project facts (high signal)

- **Type:** OpenCode **V2-only** plugin for session lifecycle management (branch `v2-migration`, not merged). The V1 line (SQLite, 11 tools) is the git tag `pre-v2-migration`.
- **Scope:** 11 tools: `session_get_current_id`, `session_read_transcript`, `session_export` (no `full`), `session_handoff`, `session_delete`, `session_analyze`, `session_list`, `session_search`, `session_notify`, `session_rename`, `session_permissions`. Deferred: `session_archive` / `session_unarchive` (TODO(SM.archive), after upstream PR #53759) and export/transcript `full` (Epic U.1). Dropped: `session_list_projects`, `move_directory`.
- **Constraints:** ctx-only plugin (`Plugin.define`, ADR 0007): every operation goes through the V2 plugin context. No SDK client, no SQLite, no server, no `Service.discover()` fallback. Exact pin `@opencode/plugin` 2.0.32 (dev + peer); `@opencode/*` and `effect` stay external in the bundle.
- **Known gaps on 2.0.32:** no `ctx.session.list` (so `session_list` / `session_search` report the gap and `session_delete` refuses; upstream PR #56264 unreleased); `ctx.session.context` returns only the messages since the latest compaction; no project list; no archive route.
- **ADR 0008 (Accepted)** adds a plugin-owned JSONL store and a long-lived event subscription; exception approved by the owner on 2026-10-29.
- **Status:** V2 port written offline: 402 tests pass (`pnpm test:vitest`), `pnpm typecheck` clean. **Everything that needs a live V2 host is UNVERIFIED** (ADR 0007 Notes 1-10, ADR 0008 Notes 1-10, TODO.md I8). Docs: README, AGENTS.md, CHANGELOG, FEATURES.md, TOOL_SPEC.md updated; `docs/TOOL_SPEC.md` and `docs/FEATURES.md` carry V1 sections (TODO.md I10). Publish Epic B open.
- **Tech stack:** TypeScript + Node.js ≥ 22.5.0, tsup, pnpm, vitest. Runtime deps bundled: `zod`, `jsonc-parser`.
- **Key files:**
  - `README.md` - feature overview, installation, tools reference, known gaps, UNVERIFIED list
  - `docs/adr/0007_v2_session_manager_port.md` - the V2 design record (tool routes, gaps, UNVERIFIED notes)
  - `docs/TOOL_SPEC.md` - V1 tool contract (stale for V2)
  - `docs/research_opencode_session_management.md` - why we built this (vs. ecosystem approach)
  - `TODO.md` - Epic/Phase table (Epic I tracks the V2 port and its gaps)
  - `IDEA.md` - future directions (templates, health checks, session merge, etc.)

## Mandatory Instructions

- **Never hardcode paths.** Derive the project from the calling session (`ctx.session.get` on the tool context `sessionID`, then `projectID` and `location.directory`); the log file defaults to `~/.local/share/opencode/log/session-manager.log` via `os.homedir()`.
- **Test before commit:** `pnpm typecheck` and `pnpm test:vitest` (offline suite with a fake V2 context, `tests/v2/**`). `pnpm test` also runs `test:desktop` (PowerShell 7+); its static half loads the built bundle, its live half is V1 and not meaningful on V2 (TODO.md I7). No live V2 suite exists yet: never report a live behaviour as verified.
- **Mark live-dependent claims UNVERIFIED.** Anything that needs a real OpenCode V2 host (plugin load, `permission.assert` prompts, `session.create` with `location`, `session.update` keeping metadata, the log path) stays UNVERIFIED until a live check passes; the list is ADR 0007 Notes 1-10.
- **Minimal external dependencies.** No Python, no servers, no other plugins. Bundled runtime deps: `zod`, `jsonc-parser`. Peer: `@opencode/plugin` 2.0.32 exact. Do not add `@opencode-ai/*` (V1), an SDK client, or SQLite again. Adding anything else needs a new ADR.
- **No database access.** The plugin never reads or writes OpenCode's database; it only uses the V2 plugin context. A missing context method is a reported gap that fails closed (see `getSessionList` in `src/runtime/v2.ts`), never a reason to open the database.
- **Mutations are gated.** `session_delete`, `session_notify` and renaming ANOTHER session call `ctx.permission.assert` and rethrow a rejection untouched. `session_handoff` and renaming the calling session do not prompt (they must run unattended).
- **Cross-project access is default-deny (ADR-0004).** Tools are scoped to the calling session's project; reaching another one needs `crossProject.enabled` **and** that tool's flag in `session-manager.jsonc`. A new tool must be added to `TOOL_NAMES`/`DEFAULT_TOOL_FLAGS` in `src/runtime/settings.ts`, or it can never be granted cross-project access.
- **In-process, synchronous.** All operations complete in the same session, no background servers.
- **Archive tools are deferred, not forgotten.** Do not re-add `session_archive` / `session_unarchive` or an index-file fallback before upstream PR #53759 ships (TODO(SM.archive), TODO.md I6).
- **All changes to this file require user approval before commit.**

## Agent Behavior

- **Session start (caveman):** Terse, technical, fragment-based. Skip articles and filler unless compression risks misreading.
- **Resilience:** Repeat actions if explicitly requested, even if done before.
- **Git discipline:** Only commit when asked; stage carefully; never force-push shared branches.
- **Tool usage:** Always propose file edits before committing.

## Behavioral Principles

- **Think before coding.** List interpretations if a requirement is ambiguous. Push back if scope is unclear.
- **Keep it simple.** Don't abstract one-off code. Don't improve unrelated files.
- **Make surgical changes.** Only modify what is necessary.
- **Goal-driven execution.** Turn imperative instructions into verifiable goals.

## Do NOT

- Do NOT commit secrets, `.env` files, keys, or tokens.
- Do NOT mark a todo completed before verification passes.
- Do NOT widen scope or refactor unrelated files without being asked.

## Core conventions

- **Truth source:** executable configs (`opencode.jsonc`, scripts) > prose docs
- **Windows DB path:** Always mention as a potential blocker when recommending DB-reading plugins
- **Feature vs gap:** Distinguish between "this plugin solves it" (feature) and "no plugin solves this yet" (gap)

## Model selection

- **Routine work:** local models (Qwen 9B, Ornith 35B)
- **Complex:** Anthropic Sonnet/Opus (architecture, multi-file refactors, LLM output judgment)

## How to Build & Test

### Install

```bash
pnpm install
```

### Build

```bash
pnpm build
```

### Typecheck

```bash
pnpm typecheck
```

### Test

```bash
pnpm test          # test:desktop && test:vitest
pnpm test:desktop  # PowerShell 7+: load dist/ under Electron/Node (static half); the live half is V1 and not meaningful on V2
pnpm test:vitest   # offline suite: tests/v2/** (fake V2 context), tests/runtime/{git,logger,settings,permissions,permission-store-metadata}, cli, desktop (402 tests, 11 files)
pnpm test:cli      # vitest, tests/cli.test.ts only
pnpm test:watch    # vitest in watch mode
```

QA agents (qa-*) can run only `pnpm run typecheck`, `pnpm run test:vitest`, `pwsh scripts/lint_markdown.ps1` (short forms `pnpm typecheck`, `pnpm test:vitest` and `pwsh -NoProfile -File scripts/lint_markdown.ps1` are denied by their allow list).

There is no `test:live` script any more: the V1 live suite (`tests/live/**`) is
retired and a V2 live suite (`OPENCODE_LIVE=1`) is not written yet (TODO.md I7).

`pnpm test:desktop` requires PowerShell 7+. Skip the live half with:

```bash
pwsh -NoProfile -File tests/verify-desktop.ps1 -SkipLive
```

Optional manual greps - diagnostics, not gates (`rg` exits 1 when clean, so they
are deliberately kept out of `pnpm test`):

```bash
pnpm check:bun             # Bun-only APIs outside the retired sqlite adapter (legacy check)
pnpm check:desktop-syntax  # TS parameter properties (Electron strips types, it does not compile them)
```

Markdown lint of the ADRs: `pwsh -NoProfile -File scripts/lint_markdown.ps1`.

### Validate config

```bash
python ~/.config/opencode/skills/opencode-lint/scripts/validate_opencode.py . --json
```

## Error Handling & Recovery

- **Build fails:** check `dist/` is clean; remove `tsconfig.tsbuildinfo` if stale.
- **Test:cli fails:** verify `pnpm build` succeeded; check `~/.config/opencode/plugins/` for stale copies.
- **Test:desktop fails, static 1a/1b `LOAD_FAIL`:** the bundle has an import Node's ESM loader cannot resolve, or the default export is not a V2 plugin object. Check `@opencode/plugin` is the exact 2.0.32 pin, that `@opencode/*` and `effect` stay external in `tsup.config.ts`, and re-run `pnpm build`.
- **Test:desktop reports the npm link is missing:** run `pnpm setup:dev`.
- **Tool reports "ctx.session.list is not available":** expected on OpenCode 2.0.32 for `session_list`, `session_search` and `session_delete` (TODO.md I4). Not a bug in the plugin; do not work around it with the database.
- **Plugin does not load on V2, or the tools are missing:** UNVERIFIED territory (ADR 0007 Note 1). Check the log `~/.local/share/opencode/log/session-manager.log` and the OpenCode service log, and that the package is not also listed in the config `plugin` / `plugins`.

## Project structure

```
opencode-session-manager/
├── src/
│   ├── plugin/
│   │   └── index.ts            # Entry: Plugin.define, all 11 tools defined inline
│   └── runtime/
│       ├── v2.ts               # types from @opencode/plugin 2.0.32; getSessionList feature check
│       ├── git.ts              # Read-only git helpers (session_handoff baseBranch, main worktree)
│       ├── logger.ts           # JSON-lines file sink
│       ├── metrics.ts          # session_analyze aggregation
│       ├── scope.ts            # cross-project access check (checkProjectAccess)
│       ├── settings.ts         # session-manager.jsonc loader (global + project)
│       ├── transcript.ts       # context entries, filter, rendering
│       ├── permissions.ts      # session_permissions tool and recorder logic
│       ├── permission-store-metadata.ts # temporary metadata-store PoC (TODO.md H3)
│       └── (retired V1, excluded from build, delete pending TODO.md I3:
│            archive.ts, config.ts, db.ts, search-filter.ts, sqlite.ts, types.ts)
├── docs/
│   ├── FEATURES.md             # V1 (stale, updated with V2 session_permissions section, TODO.md I10)
│   ├── TOOL_SPEC.md            # V1 (stale, updated with V2 session_permissions section, TODO.md I10)
│   ├── research_opencode_session_management.md
│   └── adr/                    # 0001 plugin, 0002 sqlite-vs-cli-vs-api (V1),
│                               # 0003 dev wiring, 0004 cross-project permissions,
│                               # 0005 handoff agent inheritance,
│                               # 0006 handoff auto approval,
│                               # 0007 V2 session-manager port,
│                               # 0008 session_permissions tool and recorder
├── tests/
│   ├── cli.test.ts
│   ├── desktop.test.ts
│   ├── load-plugin.mjs         # runtime-agnostic load probe (LOAD_OK / LOAD_FAIL)
│   ├── verify-desktop.ps1      # test:desktop - static load (live half is V1)
│   ├── test-utils.ts
│   ├── v2/                     # offline suite: fake-context.ts, tools-read, tools-mutate, tools-handoff, tools-permissions
│   ├── runtime/                # git, logger, settings, permissions, permission-store-metadata (+ retired db-projects, db-schema)
│   ├── live/                   # retired V1 live suite, excluded (TODO.md I3)
│   └── tools/                  # retired V1 tool suites, excluded (TODO.md I3)
├── scripts/
│   ├── setup-dev.ts            # V2 dev wiring: junction + plugins/ re-export (--dry-run, --uninstall)
│   └── lint_markdown.ps1
├── templates/adr.md
├── .opencode/                  # exports/ (session_export), optional session-manager.jsonc;
│                               # package.json still holds a V1 dep (TODO.md I11)
├── tmp/                        # gitignored scratch
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.json
├── tsup.config.ts
├── vitest.config.ts
├── opencode.jsonc
├── README.md
├── AGENTS.md
├── TODO.md
├── IDEA.md
├── .gitignore
└── LICENSE
```
