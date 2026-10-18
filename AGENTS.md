# AGENTS.md

You are an assistant for OpenCode session management plugin development.

## Project facts (high signal)

- **Type:** Comprehensive OpenCode plugin for complete session lifecycle management.
- **Scope:** 11 tools (handoff, search, list, archive, unarchive, delete, export, analyze, read_transcript, get_current_id, list_projects) in a single, self-contained plugin.
- **Constraints:** Minimal external dependencies (`better-sqlite3` only, with a `node:sqlite` fallback), no server, works on both CLI (Bun) and Desktop (Electron/Node), DB path probed at runtime.
- **Status:** All 11 tools implemented. Publish Epic B (B1-B6) open.
- **Tech stack:** TypeScript + Node.js ≥ 22.5.0, tsup, pnpm. SQLite read-only via `better-sqlite3` / `node:sqlite` (`bun:sqlite` first under Bun); session writes (create, delete) via the SDK client from `@opencode-ai/plugin`.
- **Key files:**
  - `README.md` - feature overview, installation, tools reference
  - `docs/TOOL_SPEC.md` - the detailed tool contract (args, returns, exact error strings)
  - `docs/research_opencode_session_management.md` - why we built this (vs. ecosystem approach)
  - `TODO.md` - Epic/Phase table (Testing, Publish, Quality & Risk, Design Decisions, Dev Setup)
  - `IDEA.md` - future directions (templates, health checks, session merge, etc.)

## Mandatory Instructions

- **Never hardcode paths.** Probe the DB path at runtime, first existing wins: `$OPENCODE_DB` → `~/.local/share/opencode/opencode.db` (the real path on every OS) → `$XDG_DATA_HOME/opencode/opencode.db` → `%APPDATA%/ai.opencode.desktop/opencode.db` (kept last for future-proofing; it does not exist today).
- **Test both runtimes:** CLI (Bun) and Desktop (Electron/Node) before commit. Use `pnpm test` (runs `test:desktop`, which loads the built bundle under Electron/Node and queries the running Desktop server, then `test:vitest`).
- **Minimal external dependencies.** No Python, no servers, no other plugins. Runtime deps: `@opencode-ai/plugin`, `zod`, `jsonc-parser`, plus `better-sqlite3` (falls back to the built-in `node:sqlite` when the native module cannot load; under Bun the built-in `bun:sqlite` is used instead and `better-sqlite3` is never loaded, see ADR-0002 addendum). Adding anything else needs a new ADR.
- **No schema mutations.** Read from OpenCode's `session`/`message`/`part`/`project` tables; never modify them. Archive metadata is separate.
- **Cross-project access is default-deny (ADR-0004).** Tools are scoped to the current project; reaching another one needs `crossProject.enabled` **and** that tool's flag in `session-manager.jsonc`. A new tool must be added to `TOOL_NAMES`/`DEFAULT_TOOL_FLAGS` in `src/runtime/settings.ts`, or it can never be granted cross-project access.
- **In-process, synchronous.** All operations complete in the same session, no background servers.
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

### Test (both runtimes)

```bash
pnpm test          # the full gate: test:desktop && test:vitest
pnpm test:desktop  # PowerShell: load dist/ under Electron/Node, then query the running Desktop server
pnpm test:vitest   # full vitest suite
pnpm test:cli      # vitest, tests/cli.test.ts only
pnpm test:watch    # vitest in watch mode
pnpm test:live     # opt-in live suite against a real `opencode serve`; needs OPENCODE_LIVE=1 (not part of `pnpm test`)
```

`pnpm test:desktop` requires PowerShell 7+ and a **running** OpenCode Desktop for
its live check. Skip the live half with:

```bash
pwsh -NoProfile -File tests/verify-desktop.ps1 -SkipLive
```

Optional manual greps - diagnostics, not gates (`rg` exits 1 when clean, so they
are deliberately kept out of `pnpm test`):

```bash
pnpm check:bun             # Bun-only APIs outside the sqlite adapter
pnpm check:desktop-syntax  # TS parameter properties (Electron strips types, it does not compile them)
```

### Validate config

```bash
python ~/.config/opencode/skills/opencode-lint/scripts/validate_opencode.py . --json
```

## Error Handling & Recovery

- **Build fails:** check `dist/` is clean; remove `tsconfig.tsbuildinfo` if stale.
- **Test:cli fails:** verify `pnpm build` succeeded; check `~/.config/opencode/plugins/` for stale copies.
- **Test:desktop fails, static 1a/1b `LOAD_FAIL`:** the bundle has an import Node's ESM loader cannot resolve. Check `@opencode-ai/plugin` is `>= 1.18` (0.15 shipped an extensionless re-export that only Bun tolerates) and re-run `pnpm build`.
- **Test:desktop reports the npm link is missing:** run `pnpm setup:dev`.
- **Test:desktop fails live with zero `session_*` tools:** Desktop was started before the plugin was linked. Restart Desktop.
- **DB path errors:** validate with `sqlite3 <path> "SELECT COUNT(*) FROM session"` before assuming path blocker.

## Project structure

```
opencode-session-manager/
├── src/
│   ├── plugin/
│   │   └── index.ts            # Entry: all 11 session_* tools, defined inline
│   └── runtime/
│       ├── archive.ts          # Plugin-owned archive index
│       ├── config.ts           # DB path probe + schema drift guard
│       ├── db.ts               # DB path probing + queries (read-only)
│       ├── git.ts              # Read-only git helpers (session_handoff baseBranch)
│       ├── logger.ts
│       ├── metrics.ts          # session_analyze aggregation
│       ├── scope.ts            # project scoping (resolveProjectScope, checkSessionInScope)
│       ├── search-filter.ts
│       ├── settings.ts         # session-manager.jsonc loader (global + project)
│       ├── sqlite.ts           # bun:sqlite (Bun) or better-sqlite3 (Node), falls back to node:sqlite
│       ├── transcript.ts
│       └── types.ts
├── docs/
│   ├── FEATURES.md
│   ├── TOOL_SPEC.md
│   ├── research_opencode_session_management.md
│   └── adr/                    # 0001 plugin, 0002 sqlite-vs-cli-vs-api,
│                               # 0003 dev wiring, 0004 cross-project permissions,
│                               # 0005 handoff agent inheritance,
│                               # 0006 handoff auto approval
├── tests/
│   ├── cli.test.ts
│   ├── desktop.test.ts
│   ├── load-plugin.mjs         # runtime-agnostic load probe (LOAD_OK / LOAD_FAIL)
│   ├── verify-desktop.ps1      # test:desktop - static load + live Desktop tool-list check
│   ├── test-utils.ts
│   ├── live/                   # opt-in (OPENCODE_LIVE=1) live-server suite: global-setup.ts,
│   │                           # helpers/live-server.ts, session-handoff.test.ts
│   ├── runtime/                # db-projects, db-schema, git, logger, settings
│   └── tools/                  # fixture.ts + project-scope, session-export-write,
│                               # session-handoff, session-list,
│                               # session-read-transcript, session-tools
├── scripts/
│   ├── setup-dev.ts            # V2 dev wiring: junction + plugins/ re-export (--dry-run, --uninstall)
│   └── lint_markdown.ps1
├── templates/adr.md
├── .opencode/                  # session-archive.json (session_archive), exports/
│                               # (session_export), optional session-manager.jsonc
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
