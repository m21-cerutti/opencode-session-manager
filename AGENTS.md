# AGENTS.md

You are an assistant for OpenCode session management plugin development.

## Project facts (high signal)

- **Type:** Comprehensive OpenCode plugin for complete session lifecycle management.
- **Scope:** 9 features (handoff, search, list, archive, unarchive, delete, export, analyze, read_transcript) in a single, self-contained plugin.
- **Constraints:** Minimal external dependencies (`better-sqlite3` only, with a `node:sqlite` fallback), no server, works on both CLI (Bun) and Desktop (Electron/Node), DB path probed at runtime.
- **Status:** Research complete; Design phase in progress.
- **Tech stack:** TypeScript + Node.js ≥ 22.5.0, tsup, pnpm. SQLite via `@opencode-ai/sdk`.
- **Key files:**
  - `README.md` — feature overview, installation, tools reference
  - `docs/research_opencode_session_management.md` — why we built this (vs. ecosystem approach)
  - `TODO.md` — phase tracking (Design → Runtime → Tools → Testing → Publish)
  - `IDEA.md` — future directions (templates, health checks, session merge, etc.)

## Mandatory Instructions

- **Never hardcode paths.** Probe the DB path at runtime, first existing wins: `$OPENCODE_DB` → `~/.local/share/opencode/opencode.db` (the real path on every OS) → `$XDG_DATA_HOME/opencode/opencode.db` → `%APPDATA%/ai.opencode.desktop/opencode.db` (kept last for future-proofing; it does not exist today).
- **Test both runtimes:** CLI (Bun) and Desktop (Electron/Node) before commit. Use `pnpm test` (runs `test:desktop`, which loads the built bundle under Electron/Node and queries the running Desktop server, then `test:vitest`).
- **Minimal external dependencies.** No Python, no servers, no other plugins. Runtime deps: `@opencode-ai/plugin`, `zod`, `jsonc-parser`, plus `better-sqlite3` (falls back to the built-in `node:sqlite` when the native module cannot load). Adding anything else needs a new ADR.
- **No schema mutations.** Read from OpenCode's `session`/`message`/`part` tables; never modify them. Archive metadata is separate.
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
```

`pnpm test:desktop` requires PowerShell 7+ and a **running** OpenCode Desktop for
its live check. Skip the live half with:

```bash
pwsh -NoProfile -File tests/verify-desktop.ps1 -SkipLive
```

Optional manual greps — diagnostics, not gates (`rg` exits 1 when clean, so they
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
│   │   └── index.ts            # Entry: all 10 session_* tools, defined inline
│   └── runtime/
│       ├── archive.ts          # Plugin-owned archive index
│       ├── config.ts
│       ├── db.ts               # DB path probing + queries (read-only)
│       ├── logger.ts
│       ├── metrics.ts          # session_analyze aggregation
│       ├── search-filter.ts
│       ├── sqlite.ts           # better-sqlite3, falls back to node:sqlite
│       ├── transcript.ts
│       └── types.ts
├── docs/
│   ├── FEATURES.md
│   ├── TOOL_SPEC.md
│   ├── research_opencode_session_management.md
│   └── adr/                    # 0001 plugin, 0002 sqlite-vs-cli-vs-api, 0003 dev wiring
├── tests/
│   ├── cli.test.ts
│   ├── desktop.test.ts
│   ├── load-plugin.mjs         # runtime-agnostic load probe (LOAD_OK / LOAD_FAIL)
│   ├── verify-desktop.ps1      # test:desktop — static load + live Desktop tool-list check
│   ├── test-utils.ts
│   ├── runtime/logger.test.ts
│   └── tools/                  # fixture.ts + session-list / session-tools suites
├── scripts/
│   ├── setup-dev.ts            # npm link wiring, preserves sibling plugin links
│   └── lint_markdown.ps1
├── templates/adr.md
├── .opencode/                  # session-archive.json (written by session_archive)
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
